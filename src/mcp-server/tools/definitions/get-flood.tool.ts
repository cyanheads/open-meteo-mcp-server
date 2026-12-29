/**
 * @fileoverview Tool: openmeteo_get_flood — GloFAS daily river discharge (m³/s), as a
 * forecast outlook or a date range. A range is accepted from 1984-01-01, but discharge
 * begins 1997-01-01 (`FLOOD_DISCHARGE_START_DATE`). Omitting `models` reads upstream's
 * `seamless_v4`, which stitches `consolidated_v4` reanalysis to `forecast_v4` run data at
 * a fixed switch date, so a date range is reanalysis only up to that date; a `models`
 * selection pins the source. Coordinate-based — discharge comes from the GloFAS 0.05° grid
 * cell nearest the point, which is not reliably the cell on the river intended;
 * `compare_cells: true` ranks the 3×3 neighborhood of 0.05° cells around the answering cell
 * in one extra multi-location call and returns `nearby_cells` whole. `ensemble` adds the 50
 * GloFAS members of river_discharge per model, counted into `member_count` by the reader
 * `openmeteo_get_ensemble` uses. Wide ranges spill to DataCanvas when canvas is enabled,
 * and return a bounded preview with truncated: true when it is not.
 * @module mcp-server/tools/definitions/get-flood
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { CanvasIdSchema } from '@cyanheads/mcp-ts-core/canvas';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { getCanvas } from '@/services/canvas-accessor.js';
import { getOpenMeteoService } from '@/services/open-meteo/open-meteo-service.js';
import { type FloodCellEnvelope, toUnitsMap } from '@/services/open-meteo/types.js';
import { CalendarDateSchema } from '../date-input.js';
import { applyInstantOffsets } from '../instant-offsets.js';
import { countMembers, describeModelColumns, membersByModel } from '../member-columns.js';
import {
  DEFAULT_FLOOD_MODEL,
  FLOOD_CONSOLIDATED_END_DATE,
  FLOOD_DISCHARGE_START_DATE,
  FLOOD_MODEL_LIST,
  FLOOD_MODEL_NAMES,
  FLOOD_SEAMLESS_SWITCH_DATE,
} from '../model-catalog.js';
import { describeMoonlessRows } from '../moon-events.js';
import { cleanNames, delimiterOnlyError, nameList, noteOverFormerCap } from '../name-input.js';
import { readPolarDays, withBothSunEvents } from '../polar-days.js';
import { formatRecord, formatUnits, reshapeColumnar } from '../reshape-utils.js';
import {
  byEnsembleVariable,
  composeNotice,
  describeInstantOffsets,
  describeNullValues,
  describePolarDays,
  renderNotice,
} from '../response-notice.js';
import {
  boundedPreview,
  CANVAS_PREVIEW_CHARS,
  canvasPointerLine,
  exceedsInlineBudget,
  inlineBudget,
  narrowingWithModels,
  noCanvasLine,
  noCanvasNotice,
  stagedPreviewSkipNotice,
  stageInlineIfRequested,
  stageOnCanvas,
} from '../spill-utils.js';
import {
  dailyDateShiftNotice,
  frameInvalidTimezoneMessage,
  isInvalidTimezoneReason,
  resolveTimezoneInput,
} from '../timezone-input.js';
import {
  API_KEY_REJECTED_ERROR,
  coverageGapContract,
  frameInvalidVariableMessage,
  frameRequestTooLargeMessage,
  isDateOutOfRangeReason,
  isRequestTooLargeReason,
  PLAN_QUOTA_EXHAUSTED_ERROR,
  RATE_LIMITED_ERROR,
  REQUEST_TOO_LONG_ERROR,
  UPSTREAM_REJECTED_ERROR,
  UPSTREAM_TIMEOUT_ERROR,
  UPSTREAM_UNAVAILABLE_ERROR,
  variableOrModelRecovery,
} from '../upstream-error.js';
import { undefinedUnitColumns } from '../variable-cadence.js';

/**
 * The inputs that shrink this tool's payload, named wherever a response has to tell the
 * caller how to ask for less: the upstream too-much-data rejection, and the no-canvas
 * preview notice on both response surfaces.
 */
const PAYLOAD_NARROWING = 'a shorter start_date–end_date range, or fewer daily_variables';

/**
 * {@link PAYLOAD_NARROWING} for the call: the levers of a response or request that carries
 * ensemble members, whose 50 columns per model beside river_discharge make the days and
 * the members what sizes it, not the statistics; otherwise the plain levers, with fewer
 * models wherever several were sent.
 */
function payloadNarrowing(models: readonly string[] | undefined, members: boolean): string {
  if (!members) return narrowingWithModels(PAYLOAD_NARROWING, models);
  const fewerModels = models && models.length > 1 ? 'fewer models, ' : '';
  return `fewer forecast_days or a shorter start_date–end_date range, ${fewerModels}or ensemble: false`;
}

/** Narrowing levers for a secondary `getFloodCells` `request_too_large` failure. */
const COMPARE_CELLS_NARROWING =
  'fewer forecast_days or a shorter start_date–end_date range, or compare_cells: false';

const GRID_STEP = 0.05;
const GRID_OFFSETS = [-1, 0, 1] as const;

/** GloFAS 0.05° grid latitude bounds (`-59.975°` to `+89.975°`); latitudes outside return `latitude: null`. */
const GLOFAS_MIN_LAT = -60;
const GLOFAS_MAX_LAT = 90;

/**
 * Upstream snaps 179.925°–180° back to 179.92502° (the easternmost GloFAS column), so
 * stepping +0.05° east from `>= 179.90°` lands on the same column instead of crossing the
 * antimeridian. Targeting `-179.975°` hits the adjacent western-hemisphere column directly.
 */
const EAST_WRAP_THRESHOLD = 179.9;
const EAST_WRAP_TARGET = -179.975;

const NearbyCellSchema = z
  .object({
    latitude: z.number().describe('Snapped latitude of the GloFAS 0.05° grid cell'),
    longitude: z.number().describe('Snapped longitude of the GloFAS 0.05° grid cell'),
    river_discharge_mean: z
      .number()
      .nullable()
      .describe(
        'Mean of daily river_discharge (m³/s) across non-null days in the requested window, rounded to 2 decimal places — a window summary of daily river_discharge, not the daily ensemble-statistic variable river_discharge_mean. Null when every day in the window is null (e.g., ocean or no-data cell).',
      ),
    river_discharge_max: z
      .number()
      .nullable()
      .describe(
        'Maximum daily river_discharge (m³/s) observed in the requested window — a window summary of daily river_discharge, not the daily ensemble-statistic variable river_discharge_max. Null when every day in the window is null.',
      ),
    max_date: z
      .string()
      .nullable()
      .describe(
        'Date (YYYY-MM-DD, in the response timezone) on which river_discharge_max first occurred (earliest date on ties). Null when every day in the window is null.',
      ),
  })
  .describe('Window summary of daily river_discharge for one GloFAS 0.05° grid cell');

type NearbyCell = z.infer<typeof NearbyCellSchema>;

/** Round a stepped coordinate to 6 decimal places (~0.1 m) to avoid IEEE-754 noise. */
function roundCoord(value: number): number {
  const rounded = Math.round(value * 1e6) / 1e6;
  return rounded === 0 ? 0 : rounded;
}

/** Step a snapped longitude by -0.05°, 0°, or +0.05°, wrapping cleanly across ±180°. */
function stepLongitude(centerLon: number, step: -1 | 0 | 1): number {
  if (step === 0) return centerLon;
  if (step === 1 && centerLon >= EAST_WRAP_THRESHOLD) return EAST_WRAP_TARGET;
  let lon = roundCoord(centerLon + step * GRID_STEP);
  if (lon > 180) lon = roundCoord(lon - 360);
  else if (lon < -180) lon = roundCoord(lon + 360);
  return lon;
}

/**
 * Build the 3×3 neighborhood coordinates around the main response's snapped grid cell.
 * Drops latitudes outside GloFAS's `[-60°, 90°]` grid and wraps longitudes into `[-180, 180]`.
 * When `includeCenter` is false, omits `(0, 0)` because the answering cell's series is reused
 * from the main call.
 */
function buildNeighborhoodCoords(
  centerLat: number,
  centerLon: number,
  includeCenter: boolean,
): { latitudes: number[]; longitudes: number[] } {
  const latitudes: number[] = [];
  const longitudes: number[] = [];
  for (const dLat of GRID_OFFSETS) {
    const lat = dLat === 0 ? centerLat : roundCoord(centerLat + dLat * GRID_STEP);
    if (lat < GLOFAS_MIN_LAT || lat > GLOFAS_MAX_LAT) continue;
    for (const dLon of GRID_OFFSETS) {
      if (!includeCenter && dLat === 0 && dLon === 0) continue;
      latitudes.push(lat);
      longitudes.push(stepLongitude(centerLon, dLon));
    }
  }
  return { latitudes, longitudes };
}

/** Summarize one cell's daily `river_discharge` series over the requested window. */
function summarizeFloodCell(
  latitude: number,
  longitude: number,
  time: readonly string[] | undefined,
  values: readonly (number | string | null)[] | undefined,
): NearbyCell {
  let sum = 0;
  let count = 0;
  let max: number | null = null;
  let maxDate: string | null = null;
  if (time && values) {
    const len = Math.min(time.length, values.length);
    for (let i = 0; i < len; i++) {
      const v = values[i];
      if (typeof v !== 'number' || !Number.isFinite(v)) continue;
      sum += v;
      count += 1;
      if (max === null || v > max) {
        max = v;
        maxDate = time[i] ?? null;
      }
    }
  }
  if (count === 0) {
    return {
      latitude,
      longitude,
      river_discharge_mean: null,
      river_discharge_max: null,
      max_date: null,
    };
  }
  const rawMean = Math.round((sum / count) * 100) / 100;
  return {
    latitude,
    longitude,
    river_discharge_mean: rawMean === 0 ? 0 : rawMean,
    river_discharge_max: max,
    max_date: maxDate,
  };
}

function compareNullableDesc(a: number | null, b: number | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return b - a;
}

/** Rank cells by mean desc (nulls last), max desc (nulls last), latitude desc, longitude asc. */
function compareNearbyCells(a: NearbyCell, b: NearbyCell): number {
  return (
    compareNullableDesc(a.river_discharge_mean, b.river_discharge_mean) ||
    compareNullableDesc(a.river_discharge_max, b.river_discharge_max) ||
    b.latitude - a.latitude ||
    a.longitude - b.longitude
  );
}

/**
 * Filter out-of-grid elements (`latitude == null || longitude == null`), deduplicate by
 * snapped `(latitude, longitude)`, merge any reused center cell, and sort by discharge.
 */
function assembleNearbyCells(
  cells: readonly FloodCellEnvelope[],
  reusedCenter?: NearbyCell,
): NearbyCell[] {
  const byCoord = new Map<string, NearbyCell>();
  if (reusedCenter) {
    byCoord.set(`${reusedCenter.latitude},${reusedCenter.longitude}`, reusedCenter);
  }
  for (const cell of cells) {
    if (cell.latitude == null || cell.longitude == null) continue;
    const key = `${cell.latitude},${cell.longitude}`;
    if (byCoord.has(key)) continue;
    byCoord.set(
      key,
      summarizeFloodCell(
        cell.latitude,
        cell.longitude,
        cell.daily?.time,
        cell.daily?.river_discharge,
      ),
    );
  }
  return [...byCoord.values()].sort(compareNearbyCells);
}

/** The variable half of the `invalid_variable` recovery; see {@link variableOrModelRecovery}. */
const VARIABLE_RECOVERY =
  'Valid variables: river_discharge, river_discharge_mean, river_discharge_min, river_discharge_max, river_discharge_median, river_discharge_p25, river_discharge_p75. A member column such as river_discharge_member01 is not requested by name: set ensemble: true to get river_discharge_member01 … river_discharge_member50 beside river_discharge.';

const DEFAULT_TIMEZONE = 'GMT';
const FORMER_VARIABLE_CAP = 20;
const FORMER_MODEL_CAP = 6;

/** Where the statistics carry spread and where they only repeat river_discharge. */
const STATISTICS_SPANS = `on forecast-run days — the forecast_days outlook, and date-range days from ${FLOOD_SEAMLESS_SWITCH_DATE} under seamless_v4 or forecast_v4. On reanalysis days (seamless_v4 before ${FLOOD_SEAMLESS_SWITCH_DATE}, consolidated_v4 through ${FLOOD_CONSOLIDATED_END_DATE}) they repeat river_discharge and are not uncertainty estimates`;

/** The one variable GloFAS fans out into `_memberNN` columns under `ensemble: true`. */
const MEMBER_VARIABLE = 'river_discharge';

/** Said when {@link MEMBER_VARIABLE} was added to a request that left it out. */
const MEMBER_VARIABLE_ADDED = `${MEMBER_VARIABLE} was added to daily_variables: GloFAS fans ensemble members out from ${MEMBER_VARIABLE} alone (${MEMBER_VARIABLE}_member01 … ${MEMBER_VARIABLE}_member50), never from its statistics, and ${MEMBER_VARIABLE} is their control run.`;

/**
 * What the members of a date range hold, measured upstream: no outlook spread before the
 * current run. Reanalysis days carry no members at all — every member column is null
 * while river_discharge has values, which the coverage analysis groups away — and past
 * forecast-run days carry each run's first lead day, within about 1% of river_discharge.
 * Static, like {@link STATISTICS_SPANS}: no date arithmetic against today.
 */
const RANGE_MEMBERS_NOTICE = `A date range with ensemble: true carries outlook spread only on the days of the current GloFAS run, the days forecast_days returns. On earlier days the members carry none: they are null on reanalysis days (seamless_v4 before ${FLOOD_SEAMLESS_SWITCH_DATE}, consolidated_v4 through ${FLOOD_CONSOLIDATED_END_DATE}) and track river_discharge closely on past forecast-run days, so they give no exceedance odds there.`;

export const openmeteoGetFloodTool = tool('openmeteo_get_flood', {
  description: `GloFAS (Global Flood Awareness System) daily river discharge (m³/s) from the GloFAS 0.05° grid cell nearest the given coordinates — no river ID needed. The response's latitude and longitude name that cell. It is not reliably on the river intended: a point near a confluence, a pair of parallel channels, or a bank can resolve to a cell with little flow. When the value is far below what the named river carries, set compare_cells: true to rank the 3×3 neighborhood of 0.05° cells around the answering cell by daily river_discharge in one extra multi-location call (carrying 8× or 9× a single-cell call's quota weight, scaling with window length), then re-query the river cell's coordinates for its full series. One mode per call: forecast_days for the outlook, or start_date and end_date together for a date range. A date range accepts dates from 1984-01-01, but GloFAS discharge begins ${FLOOD_DISCHARGE_START_DATE} — every model returns null before it. The two modes are mutually exclusive, and a date range needs both ends — a lone start_date or end_date is rejected. forecast_days accepts up to 210, but the current GloFAS run sets how far the data reaches (about six months ahead); later days come back null and the notice names where the data ends. What a date range holds depends on the model. Omitting models reads seamless_v4: consolidated_v4 reanalysis before ${FLOOD_SEAMLESS_SWITCH_DATE}, then forecast-run discharge from ${FLOOD_SEAMLESS_SWITCH_DATE} on, so a range crossing that date changes source mid-series. Set models to pin a source: ${FLOOD_MODEL_LIST}. consolidated_v4 is the only way to read reanalysis for ${FLOOD_SEAMLESS_SWITCH_DATE} through ${FLOOD_CONSOLIDATED_END_DATE}. With 2+ models every daily column is suffixed with the model name (river_discharge_consolidated_v4). Available daily variables: "river_discharge" (the daily discharge value; the mean across ensemble members is "river_discharge_mean"), and the ensemble statistics "river_discharge_mean", "river_discharge_median", "river_discharge_min", "river_discharge_max", "river_discharge_p25" (25th percentile), and "river_discharge_p75" (75th percentile). The statistics carry spread across ensemble members ${STATISTICS_SPANS}. For the odds of crossing a threshold the fixed statistics cannot answer, set ensemble: true: every model then also returns its 50 members as river_discharge_member01 … river_discharge_member50 beside river_discharge, their control run, and member_count gives the total. Members carry outlook spread only on the days of the current GloFAS run, so read them with forecast_days. Returns null for coordinates far from any river or in areas without GloFAS coverage. A wide date range produces thousands of daily records and spills to a DataCanvas when canvas is enabled, returning canvas_id and table_name with truncated: true — inspect the staged columns with openmeteo_dataframe_describe, then query the full set with openmeteo_dataframe_query. Pass stage: true or an existing canvas_id to stage smaller inline-sized results on a canvas too (returning all rows with truncated: false alongside canvas_id and table_name). With canvas disabled, oversized results return a bounded preview instead.`,
  annotations: { readOnlyHint: true, idempotentHint: true },

  errors: [
    {
      reason: 'no_variables_requested',
      code: JsonRpcErrorCode.ValidationError,
      when: 'daily_variables named no variable — omitted, empty, or holding only blank or whitespace-only entries.',
      recovery:
        'Provide daily_variables with at least one discharge variable (e.g., ["river_discharge", "river_discharge_p25", "river_discharge_p75"]).',
      retryable: false,
    },
    {
      reason: 'date_range_incomplete',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Only one of start_date / end_date was provided — GloFAS requires the pair together.',
      recovery:
        'Provide both start_date and end_date to pull a historical range, or omit both and use forecast_days for the forecast outlook.',
      retryable: false,
    },
    {
      reason: 'forecast_days_conflict',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A start_date or end_date range was combined with a forecast_days value.',
      recovery:
        'Drop forecast_days to pull the historical range, or drop start_date and end_date to pull the forecast — GloFAS accepts one mode per call, never both.',
      retryable: false,
    },
    {
      reason: 'date_order_invalid',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The end_date value is earlier than the start_date value.',
      recovery: 'Ensure end_date is on or after start_date.',
      retryable: false,
    },
    {
      reason: 'date_out_of_range',
      code: JsonRpcErrorCode.ValidationError,
      when: 'start_date predates 1984-01-01, the earliest date GloFAS accepts, or end_date falls after the last date it accepts, which upstream rejects with a message naming that date.',
      recovery: `Keep start_date on or after 1984-01-01 — the earliest date GloFAS accepts — and end_date on or before the last date it accepts, named in the message when end_date was the one rejected, then retry. Discharge begins ${FLOOD_DISCHARGE_START_DATE}, so a range opening earlier returns null rows until then.`,
      retryable: false,
    },
    {
      reason: 'invalid_variable',
      code: JsonRpcErrorCode.ValidationError,
      when: 'An unknown discharge variable or model name was requested.',
      recovery: variableOrModelRecovery(VARIABLE_RECOVERY, FLOOD_MODEL_NAMES),
      retryable: false,
    },
    {
      reason: 'invalid_timezone',
      code: JsonRpcErrorCode.ValidationError,
      when: 'timezone contained only whitespace, or upstream did not recognize the requested time zone.',
      recovery:
        'Set timezone to "GMT", "auto", or an exact IANA time-zone name such as "America/Los_Angeles", or omit it entirely to use the "GMT" default.',
      retryable: false,
    },
    {
      reason: 'request_too_large',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Open-Meteo refused the request as asking for too much data in one call.',
      recovery: `Narrow the request and retry: ${PAYLOAD_NARROWING}, or fewer models when several were requested; with ensemble: true, fewer forecast_days or ensemble: false; when the compare_cells neighborhood request fails, set compare_cells: false. Every requested name is valid and the dates are in range — the size of the request is what was rejected.`,
      retryable: false,
    },
    coverageGapContract('flood'),
    RATE_LIMITED_ERROR,
    UPSTREAM_UNAVAILABLE_ERROR,
    UPSTREAM_TIMEOUT_ERROR,
    UPSTREAM_REJECTED_ERROR,
    API_KEY_REJECTED_ERROR,
    PLAN_QUOTA_EXHAUSTED_ERROR,
    REQUEST_TOO_LONG_ERROR,
  ],

  // Open-Meteo's own parameter name for the variable list.
  inputAliases: { daily: 'daily_variables' },

  input: z.object({
    latitude: z
      .number()
      .min(-90)
      .max(90)
      .describe(
        'Latitude in decimal degrees. Discharge is returned for the GloFAS 0.05° grid cell nearest this point — no river ID required, and that cell is not reliably on the river intended. When the value is far below what the named river carries, set compare_cells: true to rank the 3×3 surrounding 0.05° cells in one extra call (8× or 9× a single-cell call’s quota weight). Use openmeteo_search_locations to resolve a place name.',
      ),
    longitude: z
      .number()
      .min(-180)
      .max(180)
      .describe(
        'Longitude in decimal degrees. With latitude it selects the nearest GloFAS 0.05° grid cell, which is not reliably on the river intended.',
      ),
    daily_variables: nameList(FORMER_VARIABLE_CAP).describe(
      `Daily discharge variables to fetch (e.g., ["river_discharge", "river_discharge_p25", "river_discharge_p75", "river_discharge_min", "river_discharge_max"]). Required. river_discharge is the daily discharge value; the _mean, _median, _min, _max, _p25, and _p75 statistics span the ensemble members ${STATISTICS_SPANS}. Member columns are not named here — set ensemble: true.`,
    ),
    forecast_days: z
      .number()
      .int()
      .min(1)
      .max(210)
      .optional()
      .describe(
        'Number of forecast days ahead (1–210). The API accepts up to 210, but the current GloFAS run sets how far the data reaches (about six months); later days come back null. consolidated_v4 serves no forecast days — with it every row is null. Mutually exclusive with start_date/end_date — omit it entirely when pulling a date range.',
      ),
    start_date: CalendarDateSchema.optional().describe(
      `Start of a date range (YYYY-MM-DD, e.g., "2023-01-01"). The earliest date accepted is 1984-01-01, but GloFAS discharge begins ${FLOOD_DISCHARGE_START_DATE}, so earlier days come back null. Under the default seamless_v4 a range holds consolidated_v4 reanalysis before ${FLOOD_SEAMLESS_SWITCH_DATE} and forecast-run discharge from ${FLOOD_SEAMLESS_SWITCH_DATE} on; request models: ["consolidated_v4"] for reanalysis through ${FLOOD_CONSOLIDATED_END_DATE}. Requires end_date — the pair must be sent together, and neither combines with forecast_days.`,
    ),
    end_date: CalendarDateSchema.optional().describe(
      `End of the date range (YYYY-MM-DD, inclusive). Must be on or after start_date. Days from ${FLOOD_SEAMLESS_SWITCH_DATE} are forecast-run discharge under the default seamless_v4; consolidated_v4 reanalysis ends ${FLOOD_CONSOLIDATED_END_DATE} and answers later days with null. Requires start_date — the pair must be sent together, and neither combines with forecast_days.`,
    ),
    // Former cap matched the six selectors the GloFAS docs page lists (three v4 + three v3).
    models: nameList(FORMER_MODEL_CAP).describe(
      `GloFAS models to read from: ${FLOOD_MODEL_LIST}. Omit to use Open-Meteo's seamless_v4 default. With 2+ models each daily column and unit key is suffixed with the model name (river_discharge_consolidated_v4); one model keeps plain names. A model with no data for the requested days answers with null values rather than an error, and the notice names those columns. A name outside this list (the GloFAS v3 selectors included) is sent upstream rather than rejected here.`,
    ),
    ensemble: z
      .boolean()
      .default(false)
      .describe(
        `Also return the GloFAS ensemble members: 50 per model, as ${MEMBER_VARIABLE}_member01 … ${MEMBER_VARIABLE}_member50 (river_discharge_member01_forecast_v4 with 2+ models) beside ${MEMBER_VARIABLE}, their control run — river_discharge_mean averages the control run and the members. Use them for the odds of an arbitrary discharge threshold, which the fixed statistics cannot answer: count the members above it per day. Only ${MEMBER_VARIABLE} fans out, so it is added to daily_variables when missing, and the notice says so. Members carry outlook spread only on the days of the current GloFAS run (the forecast_days outlook); on earlier days of a date range they are null on reanalysis days and track ${MEMBER_VARIABLE} closely on past forecast-run days. Wide member pulls spill to a DataCanvas, where openmeteo_dataframe_query counts members per row. Default false.`,
      ),
    compare_cells: z
      .boolean()
      .default(false)
      .describe(
        'Also compare daily river_discharge across the 3×3 GloFAS 0.05° neighborhood centered on the answering grid cell and return nearby_cells ranked largest mean first, while keeping daily from the answering cell only. Useful when the answering cell sits off a river channel and returns far less flow than expected. Sends one extra multi-location Flood API request for the surrounding cells (8 cells when river_discharge is already in this call — including via ensemble: true — or 9 cells otherwise; 5 or 6 at the north pole or -60° south grid edge), carrying 8× or 9× a single-cell call’s quota weight (scaling with window length). Uses the same window, the first requested model (or seamless_v4 when omitted), and the answering cell’s resolved timezone. Default false.',
      ),
    timezone: z
      .string()
      .default(DEFAULT_TIMEZONE)
      .describe(
        'IANA timezone, "GMT", or "auto". Default "GMT" (preserves original daily model dates; a positive UTC offset labels each daily model value one day after its model date).',
      ),
    canvas_id: CanvasIdSchema.optional().describe(
      'DataCanvas token to stage this response onto. When supplied, stages the full daily rows onto that canvas at any size — both when a wide result spills (truncated: true) and when a smaller result fits inline (truncated: false), so multiple queries can be joined in SQL via openmeteo_dataframe_query. Omit to create a fresh canvas when a result spills or stage: true is set. An unknown or expired canvas_id gets a fresh canvas too, and the notice says so.',
    ),
    stage: z
      .boolean()
      .default(false)
      .describe(
        'Stage the full daily rows on a DataCanvas even when the response fits inline (truncated: false), so you can query them with openmeteo_dataframe_query. Pass canvas_id alongside it to add a table to an existing canvas, or omit canvas_id to create a fresh one. Ignored when DataCanvas is disabled — the notice says so. Default false.',
      ),
  }),

  output: z.object({
    latitude: z
      .number()
      .describe('Snapped latitude — the GloFAS grid cell the discharge comes from'),
    longitude: z
      .number()
      .describe('Snapped longitude — the GloFAS grid cell the discharge comes from'),
    timezone: z.string().describe('Resolved IANA timezone'),
    models: z
      .array(z.string())
      .optional()
      .describe(
        `GloFAS models requested — echoes the models parameter. Absent when models was omitted, which means the data came from seamless_v4: consolidated_v4 reanalysis before ${FLOOD_SEAMLESS_SWITCH_DATE}, forecast_v4 runs from ${FLOOD_SEAMLESS_SWITCH_DATE} on.`,
      ),
    member_count: z
      .number()
      .optional()
      .describe(
        `Number of distinct ensemble members in the response, counted from the _memberNN in the column names — 50 per model, summed across models, with the notice giving each model its own count when several answered. The ${MEMBER_VARIABLE} control run is not counted, and a member column counts whether or not it carries values. Present only when ensemble was true and the response carried member columns.`,
      ),
    record_count: z
      .number()
      .describe(
        'Total number of daily discharge records — the full staged count when truncated is true, not the length of the daily preview.',
      ),
    daily: z
      .array(z.record(z.string(), z.unknown()))
      .describe(
        'Per-day records with "time" (YYYY-MM-DD) + one key per requested variable containing discharge in m³/s — per model, suffixed with the model name (river_discharge_consolidated_v4), when 2+ models were requested — or null for coordinates outside GloFAS coverage and days the selected model does not serve. With ensemble: true, also river_discharge_member01 … river_discharge_member50 per model. sunrise, sunset, moonrise, and moonset, when requested, carry the UTC offset their instant observes in timezone, e.g. "2026-07-08T05:20-07:00"; a null moonrise or moonset means that event did not happen in the 24 hours that row covers. When truncated, contains only a preview — query canvas_id for the full dataset when one is present.',
      ),
    daily_units: z
      .record(z.string(), z.string())
      .optional()
      .describe(
        'Variable → unit string for daily data (e.g., {"river_discharge": "m³/s"}), model-suffixed like the records when 2+ models were requested.',
      ),
    nearby_cells: z
      .array(NearbyCellSchema)
      .optional()
      .describe(
        'Present only when compare_cells is true. Summary of daily river_discharge (m³/s) across the answering GloFAS 0.05° cell and its surrounding 3×3 grid neighbors for the requested window and primary model (the first entry of models, or seamless_v4 when omitted), in the answering cell’s resolved timezone. Ranked by river_discharge_mean descending (nulls last), then river_discharge_max descending, latitude descending, longitude ascending. Out-of-grid neighbors (south of -60° or at ±90°) are omitted; deduplicated by snapped coordinates; ocean and no-data cells inside the grid remain with null figures. Always returned whole (not staged to DataCanvas).',
      ),
    canvas_id: z
      .string()
      .optional()
      .describe(
        'DataCanvas token for the staged full dataset. Present when DataCanvas is enabled (CANVAS_PROVIDER_TYPE=duckdb) and either the response spilled (truncated: true) or staging was explicitly requested (stage: true or canvas_id) with daily rows to stage — absent otherwise. Pass to openmeteo_dataframe_describe to list the staged table and its columns, then to openmeteo_dataframe_query to run SQL against it.',
      ),
    table_name: z
      .string()
      .optional()
      .describe(
        'DuckDB table name for the staged data — use as the FROM target in openmeteo_dataframe_query SQL; openmeteo_dataframe_describe lists its columns. Present only alongside canvas_id.',
      ),
    truncated: z
      .boolean()
      .describe(
        'True when the response was too large to return inline, so daily carries a bounded preview rather than the full set. With DataCanvas enabled the complete data is staged at canvas_id. With it disabled there is no canvas_id, and the omitted rows are reached only by narrowing the request.',
      ),
  }),

  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        `Everything this response needs to say beyond the data, composed into one advisory: when the response uses a positive UTC offset (utc_offset_seconds > 0), that each daily model value is labelled one day after its model date and that timezone: "GMT" keeps the original model dates; with ensemble: true, how the member columns of several models are named and how many members each returned, ${MEMBER_VARIABLE} when it was added to daily_variables for its members, and, on a date range, that the members carry no outlook spread before the current GloFAS run; columns GloFAS returned with the unit "undefined" (a name it parsed but does not serve); recognized columns that come back null for requested days — days before GloFAS discharge begins on ${FLOOD_DISCHARGE_START_DATE}, days outside the selected model's span, or a cell GloFAS carries no discharge for — with the dates that do carry values; the dates the sun stays up or stays down, on which sunrise and sunset are both 00:00 at the UTC offset Open-Meteo applied, not events, per model where models differ; the dates whose moonrise or moonset is null because that event did not happen in the 24 hours that row covers, from 00:00 at the UTC offset Open-Meteo applied, per model where models differ; that every sun and moon event is given at that one offset when this server cannot resolve the echoed time zone, or when its time-zone data gives that zone another offset at the moment Open-Meteo answered; and, when staged on a canvas (on spill or explicit stage / canvas_id), the canvas and table holding the full row set plus the two dataframe tools that read it — plus, when a truncated staged preview skipped leading rows without model data, the first shown date and skipped count — that the canvas_id supplied was unknown or expired, so the rows went to a new canvas without the old one’s tables; or, when an explicit inline stage could not run (DataCanvas disabled, or no daily rows) or a spilled result had DataCanvas disabled, why nothing was staged and how to proceed.`,
      ),
  },

  enrichmentTrailer: { notice: { render: renderNotice } },

  async handler(input, ctx) {
    const requested = cleanNames(input.daily_variables);
    const models = cleanNames(input.models);
    if (!requested) {
      throw ctx.fail(
        'no_variables_requested',
        'Provide daily_variables with at least one discharge variable — blank or whitespace-only entries do not count.',
      );
    }

    const modelsErr = delimiterOnlyError('models', input.models, models);
    if (modelsErr) {
      throw ctx.fail('invalid_variable', modelsErr.message, {
        recovery: { hint: modelsErr.hint },
      });
    }

    /*
     * GloFAS fans members out from river_discharge alone: ensemble=true beside the
     * statistics only returns no member column at all. A member request has one reading,
     * so the variable is added rather than the call refused, and the notice says so.
     */
    const addsMemberVariable = input.ensemble && !requested.includes(MEMBER_VARIABLE);
    const dailyVariables = addsMemberVariable ? [...requested, MEMBER_VARIABLE] : requested;

    /**
     * GloFAS takes the forecast window or a historical range, never both, and rejects
     * a half-specified range. Guarding here rather than letting upstream reject keeps
     * both cases off the post-call branches, which would answer them with date-range or
     * unknown-name advice — advice that fixes neither.
     */
    const hasStart = input.start_date !== undefined;
    const hasEnd = input.end_date !== undefined;

    // Mode conflict outranks pairing: when forecast_days arrives with a half-specified
    // range, both faults are present, but only this one names the caller's actual
    // choice. Reporting the pair first would answer "or omit both and use
    // forecast_days" to a caller who already did exactly that.
    if (input.forecast_days !== undefined && (hasStart || hasEnd)) {
      throw ctx.fail(
        'forecast_days_conflict',
        'forecast_days cannot be combined with start_date/end_date — GloFAS serves either the forecast window or a historical range, not both.',
      );
    }

    if (hasStart !== hasEnd) {
      throw ctx.fail(
        'date_range_incomplete',
        `GloFAS needs start_date and end_date together — only ${hasStart ? 'start_date' : 'end_date'} was provided.`,
      );
    }

    if (input.start_date && input.end_date && input.end_date < input.start_date) {
      throw ctx.fail(
        'date_order_invalid',
        `end_date (${input.end_date}) is before start_date (${input.start_date}).`,
      );
    }

    if (input.start_date && input.start_date < '1984-01-01') {
      throw ctx.fail(
        'date_out_of_range',
        `start_date ${input.start_date} predates 1984-01-01, the earliest date GloFAS accepts.`,
      );
    }

    const tz = resolveTimezoneInput(input.timezone, DEFAULT_TIMEZONE);
    if (!tz.ok) throw ctx.fail('invalid_timezone', tz.message);

    noteOverFormerCap(
      ctx,
      'openmeteo_get_flood',
      'daily_variables',
      requested,
      FORMER_VARIABLE_CAP,
    );
    noteOverFormerCap(ctx, 'openmeteo_get_flood', 'models', models, FORMER_MODEL_CAP);

    const { daily: upstreamDaily, addedSunEvent } = withBothSunEvents(dailyVariables);

    const service = getOpenMeteoService();
    const response = await service.getFlood(
      input.latitude,
      input.longitude,
      {
        daily: upstreamDaily,
        models,
        ensemble: input.ensemble,
        forecast_days: input.forecast_days,
        start_date: input.start_date,
        end_date: input.end_date,
        timezone: tz.timezone,
      },
      ctx,
    );

    function throwFloodEnvelopeError(
      rawReason: string | undefined,
      narrowing: string,
      tailoredRecovery = false,
    ): never {
      const reason = rawReason ?? '';
      if (isInvalidTimezoneReason(rawReason)) {
        throw ctx.fail(
          'invalid_timezone',
          frameInvalidTimezoneMessage(rawReason, DEFAULT_TIMEZONE),
        );
      }
      /*
       * Volume, not vocabulary: upstream refuses an over-wide request through the same
       * envelope an unknown name arrives in, and the unknown-name framing would send
       * the caller to check spelling that is already correct. Checked ahead of the date
       * branch so a future rewording that happens to mention a date cannot claim it.
       */
      if (isRequestTooLargeReason(reason)) {
        throw ctx.fail(
          'request_too_large',
          frameRequestTooLargeMessage(reason, narrowing),
          tailoredRecovery
            ? {
                recovery: {
                  hint: `Narrow the request and retry: ${narrowing}. Every requested name is valid and the dates are in range — the size of the request is what was rejected.`,
                },
              }
            : undefined,
        );
      }
      if (isDateOutOfRangeReason(reason)) {
        throw ctx.fail('date_out_of_range', reason);
      }
      /*
       * An unknown model arrives through the same envelope as an unknown variable
       * ("Cannot initialize MultiDomains from invalid String value <name>"), so a call that
       * sent models gets the variable-or-model label the other model tools use; the raw
       * upstream text in the parenthetical keeps the type name that tells the two apart.
       * The models list goes out with a literal comma, so upstream names only the offender.
       * With no models sent, the hint drops the model list along with the model label.
       */
      throw ctx.fail(
        'invalid_variable',
        frameInvalidVariableMessage(
          rawReason,
          models ? 'discharge variable or model' : 'discharge variable',
        ),
        models ? undefined : { recovery: { hint: VARIABLE_RECOVERY } },
      );
    }

    if (response.error) {
      throwFloodEnvelopeError(
        response.reason,
        payloadNarrowing(models, input.ensemble),
        input.compare_cells,
      );
    }

    /*
     * Upstream renders sunrise, sunset, moonrise, and moonset at the request-time offset;
     * give each its own before anything reads the block. The rows themselves are the
     * model's fixed days, which no local midnight bounds. Polar dates are read off
     * upstream's own strings first, where the sun event added for that is dropped.
     */
    const { data: requestedData, polarDays } = readPolarDays(response, addedSunEvent);
    const { data, offsets } = applyInstantOffsets(requestedData, 'model-day');

    let nearbyCells: NearbyCell[] | undefined;
    if (input.compare_cells) {
      const centerColumn =
        models && models.length > 1 ? `river_discharge_${models[0]}` : 'river_discharge';
      const centerTime = data.daily?.time;
      const centerValues = data.daily?.[centerColumn];
      const reusedCenter =
        Array.isArray(centerTime) && Array.isArray(centerValues)
          ? summarizeFloodCell(data.latitude, data.longitude, centerTime, centerValues)
          : undefined;
      const { latitudes, longitudes } = buildNeighborhoodCoords(
        data.latitude,
        data.longitude,
        reusedCenter === undefined,
      );
      const cellsResponse = await service.getFloodCells(
        latitudes,
        longitudes,
        {
          daily: ['river_discharge'],
          models: models?.[0] ? [models[0]] : undefined,
          forecast_days: input.forecast_days,
          start_date: input.start_date,
          end_date: input.end_date,
          timezone: data.timezone,
        },
        ctx,
      );
      if (!Array.isArray(cellsResponse)) {
        throwFloodEnvelopeError(cellsResponse.reason, COMPARE_CELLS_NARROWING, true);
      }
      nearbyCells = assembleNearbyCells(cellsResponse, reusedCenter);
    }

    const dailyUnits = toUnitsMap(data.daily_units as Record<string, unknown> | undefined);

    // One notice, composed — ctx.enrich.notice is last-write-wins on a single key.
    const notice = composeNotice(ctx);
    notice.add(
      dailyDateShiftNotice(data.utc_offset_seconds, data.timezone, Object.keys(data.daily ?? {})),
    );

    /*
     * Members, counted from the column names as openmeteo_get_ensemble counts them: the
     * envelope carries no member metadata, and with several models every column ends in
     * its model's name, which the shared reader strips before counting. Only an ensemble
     * call is read — a multi-model response without members would otherwise report each
     * model with zero.
     */
    const members = input.ensemble ? membersByModel(models ?? [], data.daily) : undefined;
    const memberCount = members && countMembers(members);
    if (members) notice.add(describeModelColumns(members, models ?? [], data.daily));
    if (addsMemberVariable) notice.add(MEMBER_VARIABLE_ADDED);
    if (input.ensemble && input.start_date) notice.add(RANGE_MEMBERS_NOTICE);

    /*
     * Backstop for a name GloFAS parses but does not serve: it shares the forecast
     * API's variable parser, so a weather name such as precipitation_sum comes back as
     * HTTP 200 with an all-null column whose unit is the literal string "undefined".
     * Only a name the parser cannot resolve at all draws a 400. Left unsaid, a null
     * column reads as a coordinate outside GloFAS coverage.
     */
    const emptyColumns = undefinedUnitColumns(dailyUnits);
    if (emptyColumns.length > 0) {
      notice.add(
        `${emptyColumns.join(', ')} returned no data — Open-Meteo reported the unit as "undefined", which means GloFAS does not serve that name. Use a river-discharge variable (river_discharge, river_discharge_mean, river_discharge_max, river_discharge_min); weather variables belong in openmeteo_get_forecast.`,
      );
    }

    /*
     * Temporal coverage, the case the check above cannot see: a range opening before
     * GloFAS discharge begins, or reaching past the selected model's span
     * (consolidated_v4 after its end date or on any forecast_days call, forecast_v4
     * before its first run), comes back null with the real m³/s unit, which the null
     * column alone cannot distinguish from a coordinate outside GloFAS coverage
     * entirely. GloFAS never drops a requested model — one with nothing for the window
     * still returns its suffixed column, null — so the per-column gap names it, and no
     * dropped-model notice is needed here.
     *
     * Member columns group back to river_discharge, per model, and are judged with it: a
     * run's horizon is named once rather than once per member, and members that are null
     * where river_discharge carries values — every reanalysis day — are no gap at all.
     * Columns without a member token group as themselves, so a call without ensemble is
     * analysed exactly as before.
     */
    notice.add(
      describeNullValues(
        { daily: data.daily, dailyUnits, utcOffsetSeconds: data.utc_offset_seconds },
        {
          defaultModel: DEFAULT_FLOOD_MODEL.name,
          models,
          unattributed: true,
          variables: dailyVariables,
        },
        byEnsembleVariable,
      ),
    );
    // Dates whose sunrise and sunset are day boundaries: the sun crosses no horizon on them.
    notice.add(describePolarDays(polarDays, models));
    // Rows with no moonrise or moonset, whose null is the answer rather than missing data.
    notice.add(describeMoonlessRows(data, models));
    // Sun and moon events left at the request-time offset, when this server cannot place them.
    notice.add(describeInstantOffsets(offsets));

    const dailyRecords = data.daily ? reshapeColumnar(data.daily) : [];

    // What the rows can take once the unit map, nearby_cells, and notice are charged, so after the notice is composed.
    const { rowBudget } = inlineBudget(
      { extra: nearbyCells, noticeChars: notice.chars },
      dailyUnits,
    );

    // DataCanvas spillover for payloads too large to return inline
    if (exceedsInlineBudget(dailyRecords, rowBudget)) {
      const canvas = getCanvas();
      if (canvas) {
        const staged = await stageOnCanvas({
          canvas,
          canvasId: input.canvas_id,
          ctx,
          notice,
          records: dailyRecords,
        });
        notice.add(stagedPreviewSkipNotice({ daily: dailyRecords }));

        return {
          latitude: data.latitude,
          longitude: data.longitude,
          timezone: data.timezone,
          models,
          member_count: memberCount,
          record_count: staged.rowCount,
          /*
           * The canvas preview budget, since every row is staged: the leading rows, starting
           * at the first one carrying data, which a range opening before GloFAS discharge
           * begins needs.
           */
          daily: boundedPreview(dailyRecords, CANVAS_PREVIEW_CHARS),
          daily_units: dailyUnits,
          ...(nearbyCells !== undefined && { nearby_cells: nearbyCells }),
          canvas_id: staged.canvasId,
          table_name: staged.tableName,
          truncated: true,
        };
      }

      /*
       * No canvas (CANVAS_PROVIDER_TYPE=none): bound the preview anyway.
       * Falling through to the full inline return would report truncated: false on a
       * multi-decade pull. The preview takes the whole row budget, not the canvas
       * preview's: here it is everything the caller gets.
       *
       * The full disclosure is composed into `notice`, for the reason the canvas pointer
       * is: a structuredContent-only client reads one surface, and on this branch the
       * omitted rows are behind no canvas at all. The notice trailer carries it into
       * content[] as well, so format() renders only the short line.
       */
      notice.add(noCanvasNotice(payloadNarrowing(models, memberCount !== undefined)));
      return {
        latitude: data.latitude,
        longitude: data.longitude,
        timezone: data.timezone,
        models,
        member_count: memberCount,
        record_count: dailyRecords.length,
        daily: boundedPreview(dailyRecords, rowBudget),
        daily_units: dailyUnits,
        ...(nearbyCells !== undefined && { nearby_cells: nearbyCells }),
        canvas_id: undefined,
        table_name: undefined,
        truncated: true,
      };
    }

    const staged = await stageInlineIfRequested({
      cadenceLabel: 'daily',
      canvas: getCanvas(),
      canvasId: input.canvas_id,
      ctx,
      notice,
      records: dailyRecords,
      stage: input.stage,
    });

    return {
      latitude: data.latitude,
      longitude: data.longitude,
      timezone: data.timezone,
      models,
      member_count: memberCount,
      record_count: staged?.rowCount ?? dailyRecords.length,
      daily: dailyRecords,
      daily_units: dailyUnits,
      ...(nearbyCells !== undefined && { nearby_cells: nearbyCells }),
      canvas_id: staged?.canvasId,
      table_name: staged?.tableName,
      truncated: false,
    };
  },

  format: (result) => {
    const modelLine = result.models
      ? `**${result.models.length > 1 ? 'Models' : 'Model'}:** ${result.models.join(', ')}`
      : `**Model:** ${DEFAULT_FLOOD_MODEL.name} (${DEFAULT_FLOOD_MODEL.note})`;
    const lines = [
      '## GloFAS river discharge',
      // The response carries no mode, and a seamless_v4 date range is itself mixed
      // provenance, so the model line — not the heading — says where the data came from.
      result.member_count === undefined
        ? modelLine
        : `${modelLine} | **Members:** ${result.member_count}`,
      `**Location:** ${result.latitude}, ${result.longitude} | **Timezone:** ${result.timezone}`,
      `**Records:** ${result.record_count} | **Truncated:** ${result.truncated}`,
    ];

    if (result.canvas_id) {
      lines.push(
        `\n${canvasPointerLine(result.canvas_id, result.table_name ?? '', result.truncated)}`,
      );
    } else if (result.truncated) {
      lines.push(
        `\n${noCanvasLine(payloadNarrowing(result.models, result.member_count !== undefined))}`,
      );
    }

    if (result.daily_units) lines.push('', `**Daily units:** ${formatUnits(result.daily_units)}`);

    if (result.nearby_cells !== undefined) {
      const nearbyHeading =
        result.models && result.models.length > 1
          ? `### Nearby cells (${result.nearby_cells.length}, ${result.models[0]})`
          : `### Nearby cells (${result.nearby_cells.length})`;
      lines.push('', nearbyHeading);
      if (result.nearby_cells.length > 0) {
        lines.push('| Latitude | Longitude | Mean (m³/s) | Max (m³/s) | Max date |');
        lines.push('| --- | --- | --- | --- | --- |');
        for (const cell of result.nearby_cells) {
          lines.push(
            `| ${cell.latitude} | ${cell.longitude} | ${cell.river_discharge_mean ?? 'null'} | ${cell.river_discharge_max ?? 'null'} | ${cell.max_date ?? 'null'} |`,
          );
        }
      } else {
        lines.push('_No nearby cells within the GloFAS grid._');
      }
    }

    if (result.daily.length > 0) {
      // When truncated, result.daily is the preview array — render all of it so
      // content[] matches structuredContent.daily; the heading references
      // record_count (the full upstream total), not the preview length. "on canvas"
      // only when one exists — with canvas disabled nothing holds the omitted rows.
      lines.push(
        '',
        result.truncated
          ? `### Daily discharge (preview — ${result.daily.length} shown of ${result.record_count} total rows${result.canvas_id ? ' on canvas' : ''})`
          : `### Daily discharge (${result.daily.length} records)`,
      );
      for (const rec of result.daily) lines.push(formatRecord(rec));
    } else {
      lines.push('', '_No discharge data returned — coordinates may be outside GloFAS coverage._');
    }

    lines.push('', '_Weather data by Open-Meteo.com_');
    return [{ type: 'text', text: lines.join('\n') }];
  },
});

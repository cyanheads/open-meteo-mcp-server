/**
 * @fileoverview Tool: openmeteo_get_marine — marine wave and ocean forecast plus archive,
 * with an optional current-conditions block. Reshapes columnar response into per-timestamp
 * records. Serves either the forecast window (forecast_days + past_days) or an archive
 * range (start_date + end_date), which upstream treats as mutually exclusive. Omitting
 * `models` reads Open-Meteo's best_match blend, whose wave data stops after about 9 of
 * the 16 forecast days; a `models` selection reaches further or compares wave models,
 * each column suffixed with its model once two or more are requested. A wide window
 * reaches the same payload class as the other spill-capable tools, so it carries the
 * shared spillover pattern: spill to DataCanvas when canvas is enabled, bounded preview
 * with truncated: true when it is not.
 * @module mcp-server/tools/definitions/get-marine
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { CanvasIdSchema } from '@cyanheads/mcp-ts-core/canvas';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { getCanvas } from '@/services/canvas-accessor.js';
import { MARINE_NAME_A_MODEL, MARINE_NO_WAVE_DATA } from '@/services/open-meteo/coverage-gap.js';
import {
  getOpenMeteoService,
  type MarineParams,
} from '@/services/open-meteo/open-meteo-service.js';
import { toUnitsMap } from '@/services/open-meteo/types.js';
import { currentMultiModelMessage } from '../current-input.js';
import { CalendarDateSchema } from '../date-input.js';
import { applyInstantOffsets } from '../instant-offsets.js';
import { MARINE_MODEL_LIST, MARINE_MODEL_NAMES } from '../model-catalog.js';
import { columnModel } from '../model-columns.js';
import { describeMoonlessRows } from '../moon-events.js';
import { cleanNames, findDelimiterOnlyError, nameList, noteOverFormerCap } from '../name-input.js';
import { readPolarDays, withBothSunEvents } from '../polar-days.js';
import { formatCurrent, formatRecord, formatUnits, reshapeColumnar } from '../reshape-utils.js';
import {
  composeNotice,
  describeAnsweringModel,
  describeDroppedModels,
  describeInstantOffsets,
  describeModelUnserved,
  describeNullValues,
  describePolarDays,
  renderNotice,
} from '../response-notice.js';
import {
  boundedPreviewByCadence,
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
import {
  describeCadenceMismatches,
  findCadenceMismatches,
  MARINE_CADENCE,
  undefinedUnitColumns,
} from '../variable-cadence.js';

/**
 * The inputs that shrink this tool's payload, named wherever a response has to tell the
 * caller how to ask for less: the upstream too-much-data rejection, and the no-canvas
 * preview notice on both response surfaces.
 */
const PAYLOAD_NARROWING =
  'fewer past_days / forecast_days or a shorter start_date–end_date range, or fewer current_variables / hourly_variables / daily_variables';

/** The variable half of the `invalid_variable` recovery; see {@link variableOrModelRecovery}. */
const VARIABLE_RECOVERY =
  'Check variable names against Open-Meteo marine docs. Common: wave_height, wave_direction, wave_period, wind_wave_height, swell_wave_height, wave_height_max.';

const DEFAULT_TIMEZONE = 'auto';
const FORMER_VARIABLE_CAP = 50;
const FORMER_MODEL_CAP = 10;

/**
 * The marine all-null wording: no model has wave data on land or under sea ice (every
 * global model is all-null at −90, 0), and the default blend has gaps a single model fills
 * (all-null at −60, 0, where ecmwf_wam returns values) — so neither claims a model covers
 * the point. With no models sent, land is the likelier cause, so it leads.
 */
const MARINE_ALL_NULL_WORDING = {
  unselected: `the default blend has no data for this location or window. ${MARINE_NO_WAVE_DATA} ${MARINE_NAME_A_MODEL}`,
  noSource: MARINE_NO_WAVE_DATA,
};

/** What to check a name the marine endpoint answered with the unit "undefined" against. */
const MARINE_NAME_CHECK =
  'Check it against the marine variable list (wave_height, wave_period, swell_wave_height, sea_surface_temperature, …); weather variables belong in openmeteo_get_forecast.';

/**
 * The sentence for the plain-named columns upstream reported with the unit "undefined",
 * or `undefined` when there are none. The marine endpoint shares the forecast API's
 * variable parser, so a weather or air-quality name it does not serve comes back that
 * way rather than rejected. Once `models` was sent, the model that answered is the other
 * cause: `ecmwf_wam` answers `ocean_current_velocity` so, and `meteofrance_currents` every
 * wave variable. A plain column on a 2+-model call comes from the one model upstream kept,
 * which the response does not name. Omitting `models` reads best_match, so it is offered
 * only when best_match was not requested: one that was either answered this call or was
 * left out of the response for having no data at the coordinate.
 */
function describeUnservedNames(
  columns: readonly string[],
  models: readonly string[] | undefined,
): string | undefined {
  if (columns.length === 0) return;
  const named = columns.join(', ');
  if (!models) {
    return `${named} returned no data — Open-Meteo reported the unit as "undefined", which means the marine endpoint does not serve that name. ${MARINE_NAME_CHECK}`;
  }
  const requested = [...new Set(models)];
  const answered = describeAnsweringModel(requested);
  const orOmit = requested.includes('best_match') ? '' : ', or omit models';
  return `${named} returned no data — Open-Meteo reported the unit as "undefined", which means the marine endpoint does not serve that name, or ${answered} does not serve it. ${MARINE_NAME_CHECK} Read a marine name that model does not serve from another model${orOmit}.`;
}

export const openmeteoGetMarineTool = tool('openmeteo_get_marine', {
  description:
    'Marine wave and ocean conditions for a coastal or ocean coordinate: wave height, wave period, wave direction, wind-wave height, swell height, sea-surface temperature. Forecast horizon up to 16 days, with optional past_days (up to 92) for recent history — or start_date and end_date together for an archive range, which returns real wave values back to at least 2022. One window per call: a date range is mutually exclusive with forecast_days and past_days, and needs both ends — a lone start_date or end_date is rejected. With models omitted the data is Open-Meteo\'s best_match blend, whose wave data runs about 9 days — later days come back null and the notice says where the data ends. Set models to reach further (ncep_gfswave025 runs 16 days, ecmwf_wam about 15) or to compare wave models side by side; with 2+ models every hourly and daily key carries the model name as a suffix (wave_height_ecmwf_wam). Returns per-timestamp records — each entry contains a "time" field plus one key per requested variable. Best for open-ocean and coastal exposed points — sheltered water such as a sound or bay returns near-zero wave values, and a land point well inland returns null values, which the notice reports. A land point near the coast is answered from a nearby sea cell with real values and no notice, so check the response latitude and longitude is the water you meant. Common hourly variables: wave_height, wave_direction, wave_period, wind_wave_height, wind_wave_direction, wind_wave_period, swell_wave_height, swell_wave_direction, swell_wave_period. Common daily: wave_height_max, wave_direction_dominant, wave_period_max. Note: ocean_current_velocity is null for non-open-ocean coordinates. Set current_variables for conditions at this instant — Open-Meteo serves those from 15-minute model data, and the response carries a current object plus a current_units map, alongside either window. length_unit "imperial" returns heights in ft, wind_speed_unit sets the ocean_current_velocity unit, and temperature_unit the sea_surface_temperature unit — converted upstream, with every unit read from the *_units maps. A wide window — a large past_days or date range plus many variables — produces thousands of records; these spill to a DataCanvas when canvas is enabled, returning canvas_id and table_name with truncated: true — inspect the staged columns with openmeteo_dataframe_describe, then query the full set with openmeteo_dataframe_query. Pass stage: true or an existing canvas_id to stage smaller inline-sized results on a canvas too (returning all rows with truncated: false alongside canvas_id and table_name). With canvas disabled, oversized results return a bounded preview instead. At least one of current_variables, hourly_variables, or daily_variables is required.',
  annotations: { readOnlyHint: true, idempotentHint: true },

  errors: [
    {
      reason: 'invalid_variable',
      code: JsonRpcErrorCode.ValidationError,
      when: 'An unknown marine variable name or marine model was requested.',
      recovery: variableOrModelRecovery(VARIABLE_RECOVERY, MARINE_MODEL_NAMES),
      retryable: false,
    },
    {
      reason: 'current_multi_model',
      code: JsonRpcErrorCode.ValidationError,
      when: 'current_variables was combined with two or more models — Open-Meteo answers current conditions from a single model in one unsuffixed block, so the values could not be attributed — caught before the request is sent.',
      recovery:
        'Send current_variables with at most one model, and compare models through hourly_variables or daily_variables, whose columns carry a per-model suffix.',
      retryable: false,
    },
    {
      reason: 'variable_wrong_cadence',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A variable sat in a field Open-Meteo does not document it under — for example wave_height in daily_variables, or wave_height_max in hourly_variables or current_variables — caught before the request is sent.',
      recovery:
        'Move each variable the message names to the field the message names, or drop it — hourly_variables and current_variables take the hourly marine variable set, daily_variables the daily one, and the message lists the same-cadence alternatives when the endpoint publishes any.',
      retryable: false,
    },
    {
      reason: 'no_variables_requested',
      code: JsonRpcErrorCode.ValidationError,
      when: 'None of current_variables, hourly_variables, or daily_variables named a variable — blank or whitespace-only entries do not count.',
      recovery:
        'Provide at least one of current_variables (conditions right now), hourly_variables, or daily_variables.',
      retryable: false,
    },
    {
      reason: 'date_range_incomplete',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Only one of start_date / end_date was provided — the marine archive requires the pair together.',
      recovery:
        'Provide both start_date and end_date to pull an archive range, or omit both and use forecast_days / past_days for the forecast window.',
      retryable: false,
    },
    {
      reason: 'forecast_window_conflict',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A start_date or end_date range was combined with forecast_days or a non-zero past_days value.',
      recovery:
        'Drop forecast_days and past_days to pull the archive range, or drop start_date and end_date to pull the forecast window — the endpoint accepts one window per call, never both.',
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
      when: 'Upstream rejected start_date or end_date as outside the range the marine endpoint accepts; its message names that range.',
      recovery:
        'Move start_date and end_date inside the range the message names — from the first day the marine archive accepts to the last day of its forecast — and retry. Real wave values go back to at least 2022.',
      retryable: false,
    },
    {
      reason: 'invalid_timezone',
      code: JsonRpcErrorCode.ValidationError,
      when: 'timezone contained only whitespace, or upstream did not recognize the requested time zone.',
      recovery:
        'Set timezone to "auto" or an exact IANA time-zone name such as "America/Los_Angeles", or omit it entirely to use the "auto" default.',
      retryable: false,
    },
    {
      reason: 'request_too_large',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Open-Meteo refused the request as asking for too much data in one call.',
      recovery: `Narrow the request and retry: ${PAYLOAD_NARROWING}, or fewer models when several were requested. Every requested name is valid — the size of the request is what was rejected, so re-checking spelling will not help.`,
      retryable: false,
    },
    coverageGapContract('marine'),
    RATE_LIMITED_ERROR,
    UPSTREAM_UNAVAILABLE_ERROR,
    UPSTREAM_TIMEOUT_ERROR,
    UPSTREAM_REJECTED_ERROR,
    API_KEY_REJECTED_ERROR,
    PLAN_QUOTA_EXHAUSTED_ERROR,
    REQUEST_TOO_LONG_ERROR,
  ],

  // Open-Meteo's own parameter names for the three variable lists.
  inputAliases: {
    current: 'current_variables',
    hourly: 'hourly_variables',
    daily: 'daily_variables',
  },

  input: z.object({
    latitude: z
      .number()
      .min(-90)
      .max(90)
      .describe(
        'Latitude of a coastal or ocean point. Use openmeteo_search_locations to resolve a place name. Sheltered water returns near-zero wave values; a land point well inland returns null values, which the notice reports, while one near the coast is answered from a nearby sea cell with no notice — check the response latitude and longitude is the water you meant.',
      ),
    longitude: z.number().min(-180).max(180).describe('Longitude in decimal degrees.'),
    current_variables: nameList(FORMER_VARIABLE_CAP).describe(
      'Marine variables to return for the current instant (e.g., ["wave_height", "wave_period", "wave_direction", "sea_surface_temperature"]). Uses Open-Meteo\'s 15-minute current-conditions data, so it answers "what are the waves right now?" without requesting an hourly series and picking a row. Takes the hourly variable names — a daily aggregate such as wave_height_max belongs in daily_variables and is rejected here. Combines with past_days or a start_date/end_date range; the current block is always the present instant. Takes at most one model. Satisfies the variable requirement on its own.',
    ),
    hourly_variables: nameList(FORMER_VARIABLE_CAP).describe(
      'Hourly marine variables (e.g., ["wave_height", "wave_direction", "wave_period", "wind_wave_height", "swell_wave_height"]). Hourly names only — a daily aggregate such as wave_height_max or wave_direction_dominant belongs in daily_variables and is rejected here. At least one of current_variables, hourly_variables, or daily_variables is required.',
    ),
    daily_variables: nameList(FORMER_VARIABLE_CAP).describe(
      'Daily marine summary variables (e.g., ["wave_height_max", "wave_direction_dominant", "wave_period_max"]). Daily names only — an hourly name such as wave_height belongs in hourly_variables and is rejected here; for a daily summary use its published aggregate (wave_height_max). moonrise, moonset, and moon_phase are daily names too; moon_phase runs from 0 to 1, where 0 and 1 are the new moon, 0.25 first quarter, 0.5 full, and 0.75 last quarter. At least one of current_variables, hourly_variables, or daily_variables is required.',
    ),
    models: nameList(FORMER_MODEL_CAP).describe(
      `Marine models to read from — to reach past the default blend's horizon of about 9 days, or to compare wave models side by side. Documented: ${MARINE_MODEL_LIST}. Omit to use Open-Meteo's best_match blend. With 2+ models every hourly and daily column and unit key is suffixed with the model name (wave_height_ecmwf_wam, and best_match's as wave_height_marine_best_match); one model keeps plain names. A regional model serves only its own domain: when every requested model misses the coordinate the call fails as coverage_gap, and when only some do, Open-Meteo drops those and the notice names them, or, when one model is left with unsuffixed columns, says the values cannot be attributed to a model. current_variables takes at most one model. Works with either window. A name outside this list is sent upstream rather than rejected here.`,
    ),
    forecast_days: z
      .number()
      .int()
      .min(1)
      .max(16)
      .optional()
      .describe(
        "Forecast horizon in days (1–16). Omit for the upstream default of 7. The default blend's wave data runs about 9 days, so later days come back null and the notice says where the data ends — set models to a model that runs longer, such as ncep_gfswave025 (16 days). Mutually exclusive with start_date/end_date — omit it entirely when pulling an archive range.",
      ),
    past_days: z
      .number()
      .int()
      .min(0)
      .max(92)
      .default(0)
      .describe(
        'Include this many days of past data before today (0–92). Use for recent history instead of a start_date/end_date range. Default 0. Must stay 0 when start_date/end_date are used.',
      ),
    start_date: CalendarDateSchema.optional().describe(
      'Start date for the archive range (YYYY-MM-DD, e.g., "2024-07-01"). Real wave values go back to at least 2022. Requires end_date — the pair must be sent together, and neither combines with forecast_days or past_days.',
    ),
    end_date: CalendarDateSchema.optional().describe(
      'End date for the archive range (YYYY-MM-DD, inclusive). Must be on or after start_date. Requires start_date — the pair must be sent together, and neither combines with forecast_days or past_days.',
    ),
    length_unit: z
      .enum(['metric', 'imperial'])
      .default('metric')
      .describe(
        'Unit for wave, wind-wave, and swell heights and sea_level_height_msl: "metric" (m) or "imperial" (ft). Periods stay in seconds and directions in degrees. Default "metric".',
      ),
    wind_speed_unit: z
      .enum(['kmh', 'mph', 'ms', 'kn'])
      .default('kmh')
      .describe(
        'Unit for ocean_current_velocity: "kmh" (km/h), "mph" (labelled "mp/h" in the units maps), "ms" (m/s), or "kn" (knots). Default "kmh".',
      ),
    temperature_unit: z
      .enum(['celsius', 'fahrenheit'])
      .default('celsius')
      .describe('Unit for sea_surface_temperature: "celsius" or "fahrenheit". Default "celsius".'),
    timezone: z
      .string()
      .default(DEFAULT_TIMEZONE)
      .describe('IANA timezone or "auto". Default "auto".'),
    canvas_id: CanvasIdSchema.optional().describe(
      'DataCanvas token to stage this response onto. When supplied, stages the full hourly/daily rows onto that canvas at any size — both when a wide result spills (truncated: true) and when a smaller result fits inline (truncated: false), so multiple queries can be joined in SQL via openmeteo_dataframe_query. Omit to create a fresh canvas when a result spills or stage: true is set. An unknown or expired canvas_id gets a fresh canvas too, and the notice says so.',
    ),
    stage: z
      .boolean()
      .default(false)
      .describe(
        'Stage the full hourly/daily rows on a DataCanvas even when the response fits inline (truncated: false), so you can query them with openmeteo_dataframe_query. Pass canvas_id alongside it to add a table to an existing canvas, or omit canvas_id to create a fresh one. Ignored when there are no hourly or daily rows (a current_variables-only call) or when DataCanvas is disabled — the notice says so. Default false.',
      ),
  }),

  output: z.object({
    latitude: z
      .number()
      .describe(
        'Latitude of the grid cell that answered — with models set, on the grid of the first listed model that covers the coordinate',
      ),
    longitude: z
      .number()
      .describe(
        'Longitude of the grid cell that answered (with models set, on the grid of the first listed model that covers the coordinate)',
      ),
    timezone: z.string().describe('Resolved IANA timezone'),
    utc_offset_seconds: z
      .number()
      .describe(
        "UTC offset in seconds that Open-Meteo applied when it answered (the zone's offset at request time). It bounds the requested window and each daily row; every timestamp carries the offset of its own instant in its suffix, unless the notice says every time is given at this offset.",
      ),
    models: z
      .array(z.string())
      .optional()
      .describe(
        "Marine models requested — echoes the models input. Absent when models was omitted, which means the data came from Open-Meteo's best_match blend.",
      ),
    record_count: z
      .number()
      .describe(
        'Total number of records (hourly + daily rows) — the full upstream total when truncated is true, not the combined length of the hourly and daily previews.',
      ),
    current: z
      .object({
        time: z
          .string()
          .describe(
            'Timestamp of these values (ISO 8601 with the UTC offset that instant observes in the resolved timezone, e.g. "2026-11-29T14:15-08:00")',
          ),
        interval: z
          .number()
          .describe(
            'Aggregation interval of the current block, in seconds (900 = 15 minutes on this endpoint) — metadata, not a requested variable. The marine variables are instantaneous, so each value is valid at current.time',
          ),
      })
      .catchall(z.union([z.string(), z.number(), z.null()]))
      .optional()
      .describe(
        'Conditions at a single instant: one key per requested current variable alongside time and interval. Units are in the current_units map. Absent when current_variables was not requested.',
      ),
    hourly: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe(
        'Per-hour records with "time" (ISO 8601 with the UTC offset that instant observes in timezone, e.g. "2024-03-10T03:00-07:00"; "+00:00" for GMT) + one key per requested variable (e.g., wave_height, wave_direction, wave_period) — one key per variable per model, suffixed with the model name (wave_height_ecmwf_wam), when 2+ models were requested. Units are in the hourly_units map: heights follow length_unit, ocean_current_velocity follows wind_speed_unit, sea_surface_temperature follows temperature_unit. Absent when only daily_variables were requested. When truncated, contains only a preview — query canvas_id for the full dataset when one is present.',
      ),
    daily: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe(
        'Per-day summary records with "time" (YYYY-MM-DD) + variable keys (e.g., wave_height_max, wave_direction_dominant, wave_period_max) — per model, suffixed with the model name, when 2+ models were requested; sunrise, sunset, moonrise, and moonset carry the UTC offset their instant observes, like hourly "time", and a null moonrise or moonset means that event did not happen in the 24 hours that row covers. Units are in the daily_units map; heights follow length_unit. Absent when only hourly_variables were requested. When truncated, contains only a preview — query canvas_id for the full dataset when one is present.',
      ),
    current_units: z
      .record(z.string(), z.string())
      .optional()
      .describe(
        'Key → unit string for the current block, covering time and interval as well as each requested variable (e.g., {"interval": "seconds", "wave_height": "ft"}). Absent when no current_variables were requested.',
      ),
    hourly_units: z
      .record(z.string(), z.string())
      .optional()
      .describe(
        'Variable → unit string for hourly data, as Open-Meteo labels it (e.g., {"wave_height": "ft", "wave_period": "s"} under length_unit "imperial"), keyed by the same model-suffixed names as the records when 2+ models were requested. Absent when no hourly_variables were requested.',
      ),
    daily_units: z
      .record(z.string(), z.string())
      .optional()
      .describe(
        'Variable → unit string for daily data, model-suffixed like the records when 2+ models were requested. Absent when no daily_variables were requested.',
      ),
    canvas_id: z
      .string()
      .optional()
      .describe(
        'DataCanvas token for the staged full dataset. Present when DataCanvas is enabled (CANVAS_PROVIDER_TYPE=duckdb) and either the response spilled (truncated: true) or staging was explicitly requested (stage: true or canvas_id) with hourly/daily rows to stage — absent otherwise. Pass to openmeteo_dataframe_describe to list the staged table and its columns, then to openmeteo_dataframe_query to run SQL against it.',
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
        'True when the response was too large to return inline, so hourly and daily carry a bounded preview rather than the full set. With DataCanvas enabled the complete data is staged at canvas_id — every hourly and daily row, including any column the preview omits. With it disabled there is no canvas_id, and the omitted rows are reached only by narrowing the request.',
      ),
  }),

  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Everything this response needs to say beyond the data, composed into one advisory: columns the endpoint returned with the unit "undefined" (a name it parsed but does not serve, or — on a model-suffixed column, or the plain column of a call that sent models — a variable that model does not serve); requested models Open-Meteo left out for having no data at this coordinate, or the plain-named columns a multi-model request cannot attribute to one model; current values that are null under a real unit (no coverage at this location, such as a point well inland); recognized variables whose requested window or location falls outside the data\'s coverage (a point well inland returns nulls, and a forecast window past the model\'s horizon ends in nulls), with the timestamps that do carry values — a variable null across the whole window is attributed to the selected model that returned it empty when another selected model returned values for it; the dates the sun stays up or stays down, on which daily sunrise and sunset are both 00:00 at utc_offset_seconds rather than events, per model where models differ; the dates whose moonrise or moonset is null because that event did not happen in the 24 hours that row covers, from 00:00 at utc_offset_seconds, per model where models differ; the daily dates whose aggregates do not run midnight to midnight local time, because Open-Meteo bounds every daily row at utc_offset_seconds and those dates observe another offset; that every time is given at utc_offset_seconds when this server cannot resolve the echoed time zone, or when its time-zone data gives that zone another offset at the moment Open-Meteo answered; and, when staged on a canvas (on spill or explicit stage / canvas_id), the canvas and table holding the full row set plus the two dataframe tools that read it — plus, when a truncated staged preview skipped leading rows without model data, the first shown timestamp and skipped count — that the canvas_id supplied was unknown or expired, so the rows went to a new canvas without the old one’s tables; or, when an explicit inline stage could not run (DataCanvas disabled, or no hourly/daily rows) or a spilled result had DataCanvas disabled, why nothing was staged and how to proceed.',
      ),
  },

  enrichmentTrailer: { notice: { render: renderNotice } },

  async handler(args, ctx) {
    const input = {
      ...args,
      current_variables: cleanNames(args.current_variables),
      hourly_variables: cleanNames(args.hourly_variables),
      daily_variables: cleanNames(args.daily_variables),
      models: cleanNames(args.models),
    };
    const hasCurrent = (input.current_variables?.length ?? 0) > 0;
    const hasHourly = (input.hourly_variables?.length ?? 0) > 0;
    const hasDaily = (input.daily_variables?.length ?? 0) > 0;
    if (!hasCurrent && !hasHourly && !hasDaily) {
      throw ctx.fail(
        'no_variables_requested',
        'Provide at least one of current_variables, hourly_variables, or daily_variables — blank or whitespace-only entries do not count.',
      );
    }

    const delimiterErr = findDelimiterOnlyError([
      { field: 'current_variables', raw: args.current_variables, cleaned: input.current_variables },
      { field: 'hourly_variables', raw: args.hourly_variables, cleaned: input.hourly_variables },
      { field: 'daily_variables', raw: args.daily_variables, cleaned: input.daily_variables },
      { field: 'models', raw: args.models, cleaned: input.models },
    ]);
    if (delimiterErr) {
      throw ctx.fail('invalid_variable', delimiterErr.message, {
        recovery: { hint: delimiterErr.hint },
      });
    }

    // A current block comes from one model however many are sent, so it cannot sit beside a comparison.
    const multiModel = currentMultiModelMessage(input.current_variables, input.models);
    if (multiModel) throw ctx.fail('current_multi_model', multiModel);

    /*
     * Reject a confident misplacement before the call. Upstream rejects a wrong-bucket
     * marine variable — current_variables included, which takes the hourly names — as
     * an unknown one: it names the value but not the field it belongs in, nor a
     * same-cadence alternative. Unknown names are not misplacements and go upstream
     * untouched.
     */
    const mismatches = findCadenceMismatches(
      MARINE_CADENCE,
      input.hourly_variables,
      input.daily_variables,
      input.current_variables,
    );
    if (mismatches.length > 0) {
      throw ctx.fail('variable_wrong_cadence', describeCadenceMismatches(mismatches));
    }

    /**
     * The marine endpoint takes the forecast window or an archive range, never both,
     * and rejects a half-specified range. Guarding here rather than letting upstream
     * reject keeps both cases off the post-call invalid_variable branch, which frames
     * every rejection as an unknown variable name — advice that fixes neither.
     */
    const hasStart = input.start_date !== undefined;
    const hasEnd = input.end_date !== undefined;

    // Window conflict outranks pairing: when a forecast window arrives with a
    // half-specified range, both faults are present, but only this one names the
    // caller's actual choice. Reporting the pair first would answer "or omit both and
    // use forecast_days" to a caller who already did exactly that.
    if ((input.forecast_days !== undefined || input.past_days > 0) && (hasStart || hasEnd)) {
      throw ctx.fail(
        'forecast_window_conflict',
        'forecast_days/past_days cannot be combined with start_date/end_date — the marine endpoint serves either the forecast window or an archive range, not both.',
      );
    }

    if (hasStart !== hasEnd) {
      throw ctx.fail(
        'date_range_incomplete',
        `The marine archive needs start_date and end_date together — only ${hasStart ? 'start_date' : 'end_date'} was provided.`,
      );
    }

    // Ordering, last of the three range checks: upstream answers a reversed pair with a
    // bare `Bad Request` carrying no per-field detail, which the post-call branch frames
    // as an unknown variable name. A single-day range (start_date == end_date) is valid.
    if (input.start_date && input.end_date && input.end_date < input.start_date) {
      throw ctx.fail(
        'date_order_invalid',
        `end_date (${input.end_date}) is before start_date (${input.start_date}).`,
      );
    }

    // past_days: 0 is the schema default, not an opt-in — sending it alongside a date
    // range is exactly the combination upstream rejects, so the two windows are built
    // as disjoint parameter sets rather than merged.
    const window: MarineParams = hasStart
      ? { start_date: input.start_date, end_date: input.end_date }
      : { forecast_days: input.forecast_days, past_days: input.past_days };

    const tz = resolveTimezoneInput(input.timezone, DEFAULT_TIMEZONE);
    if (!tz.ok) throw ctx.fail('invalid_timezone', tz.message);

    noteOverFormerCap(
      ctx,
      'openmeteo_get_marine',
      'current_variables',
      input.current_variables,
      FORMER_VARIABLE_CAP,
    );
    noteOverFormerCap(
      ctx,
      'openmeteo_get_marine',
      'hourly_variables',
      input.hourly_variables,
      FORMER_VARIABLE_CAP,
    );
    noteOverFormerCap(
      ctx,
      'openmeteo_get_marine',
      'daily_variables',
      input.daily_variables,
      FORMER_VARIABLE_CAP,
    );
    noteOverFormerCap(ctx, 'openmeteo_get_marine', 'models', input.models, FORMER_MODEL_CAP);

    const { daily: upstreamDaily, addedSunEvent } = withBothSunEvents(input.daily_variables);

    const service = getOpenMeteoService();
    const response = await service.getMarine(
      input.latitude,
      input.longitude,
      {
        current: input.current_variables,
        hourly: input.hourly_variables,
        daily: upstreamDaily,
        models: input.models,
        ...window,
        /*
         * Each unit input defaults to the endpoint's own default, which goes out as no
         * parameter at all — so a call that leaves the units alone, or names the
         * defaults, sends the request it sent before these inputs existed.
         */
        length_unit: input.length_unit === 'metric' ? undefined : input.length_unit,
        wind_speed_unit: input.wind_speed_unit === 'kmh' ? undefined : input.wind_speed_unit,
        temperature_unit: input.temperature_unit === 'celsius' ? undefined : input.temperature_unit,
        timezone: tz.timezone,
      },
      ctx,
    );

    if (response.error) {
      if (isInvalidTimezoneReason(response.reason)) {
        throw ctx.fail('invalid_timezone', frameInvalidTimezoneMessage(response.reason));
      }
      /*
       * Volume, not vocabulary: upstream refuses an over-wide request through the same
       * envelope an unknown name arrives in, and the unknown-name framing would send
       * the caller to check spelling that is already correct.
       */
      if (isRequestTooLargeReason(response.reason)) {
        throw ctx.fail(
          'request_too_large',
          frameRequestTooLargeMessage(
            response.reason,
            narrowingWithModels(PAYLOAD_NARROWING, input.models),
          ),
        );
      }
      // An archive range outside what upstream accepts — its message names the range.
      if (isDateOutOfRangeReason(response.reason)) {
        throw ctx.fail('date_out_of_range', response.reason);
      }
      /*
       * An unknown model arrives through the same envelope as an unknown variable
       * ("Cannot initialize MultiDomains from invalid String value <name>"), and the
       * models list goes out with a literal comma, so upstream names only the offender.
       * With no models sent, the hint drops the model list along with the model label.
       */
      throw ctx.fail(
        'invalid_variable',
        frameInvalidVariableMessage(
          response.reason,
          input.models ? 'variable or model' : 'variable',
        ),
        input.models ? undefined : { recovery: { hint: VARIABLE_RECOVERY } },
      );
    }

    /*
     * Upstream labels every time at the zone's request-time offset; each now carries the
     * offset its own instant observes. Once, here, so the notices, the inline budget, the
     * records, and the staged rows below all read the same strings. Polar dates are read
     * off upstream's own strings first, where the sun event added for that is dropped.
     */
    const { data: requestedData, polarDays } = readPolarDays(response, addedSunEvent);
    const { data, offsets } = applyInstantOffsets(requestedData);

    const hourlyUnits = toUnitsMap(data.hourly_units as Record<string, unknown> | undefined);
    const dailyUnits = toUnitsMap(data.daily_units as Record<string, unknown> | undefined);
    const currentUnits = toUnitsMap(data.current_units as Record<string, unknown> | undefined);

    // One notice, composed — ctx.enrich.notice is last-write-wins on a single key.
    const notice = composeNotice(ctx);

    /*
     * Backstop for a name the catalog does not carry: a column Open-Meteo answered with
     * the unit "undefined" rather than a rejection, which left unsaid reads as a genuine
     * data gap. Only a name the parser cannot resolve at all is rejected upstream. On a
     * `<variable>_<model>` column the unit means that model does not serve the variable
     * (swell_wave_height_ecmwf_wam), which the marine-name advice would misdirect, so
     * those get their own sentence.
     */
    const selection = {
      defaultModel: 'best_match',
      models: input.models,
      variables: [...(input.hourly_variables ?? []), ...(input.daily_variables ?? [])],
      allNullWording: MARINE_ALL_NULL_WORDING,
    };
    const unservedColumns = undefinedUnitColumns(hourlyUnits, dailyUnits, currentUnits);
    notice.add(describeModelUnserved(unservedColumns, selection));
    notice.add(
      describeUnservedNames(
        unservedColumns.filter((column) => !columnModel(column, selection)),
        input.models,
      ),
    );

    // A model Open-Meteo dropped from a multi-model request for having no data here.
    notice.add(describeDroppedModels(selection, data.hourly, data.daily));

    /*
     * Coverage, the case the checks above cannot see: a served variable the wave model
     * carries nothing for at this coordinate — every wave variable at a land point,
     * ocean_current_velocity away from open ocean — or past its horizon comes back null
     * with its real unit intact. The selection decides whom an all-null column is put
     * on: ecmwf_wam returns wave_height empty over a 2024 range beside an era5_ocean
     * column with values.
     */
    notice.add(
      describeNullValues(
        {
          current: data.current,
          currentUnits,
          daily: data.daily,
          dailyUnits,
          hourly: data.hourly,
          hourlyUnits,
          utcOffsetSeconds: data.utc_offset_seconds,
        },
        selection,
      ),
    );
    // Dates whose sunrise and sunset are day boundaries: the sun crosses no horizon on them.
    notice.add(describePolarDays(polarDays, input.models));
    // Rows with no moonrise or moonset, whose null is the answer rather than missing data.
    notice.add(describeMoonlessRows(data, input.models));
    // Daily aggregates upstream bounded at the request-time offset, not local midnight.
    notice.add(describeInstantOffsets(offsets));

    const hourlyRecords = data.hourly ? reshapeColumnar(data.hourly) : undefined;
    const dailyRecords = data.daily ? reshapeColumnar(data.daily) : undefined;
    const allRecords = [...(hourlyRecords ?? []), ...(dailyRecords ?? [])];

    // What the rows can take once the current block, the unit maps, and the notice are charged, so after the notice is composed.
    const { rowBudget } = inlineBudget(
      { current: data.current, noticeChars: notice.chars },
      hourlyUnits,
      dailyUnits,
      currentUnits,
    );

    // DataCanvas spillover for payloads too large to return inline
    if (exceedsInlineBudget(allRecords, rowBudget)) {
      const canvas = getCanvas();
      if (canvas) {
        const staged = await stageOnCanvas({
          canvas,
          canvasId: input.canvas_id,
          ctx,
          notice,
          records: allRecords,
        });

        /*
         * Bound each cadence against its own share of the budget rather than splitting
         * spillover()'s previewRows: those are drained from the head of the concatenated
         * array, so a wide hourly window fills them before a single daily row and the
         * daily summary comes back empty. The staged table is unaffected — it holds
         * every row of both cadences, in chronological order. The budget is the canvas
         * preview's, not the row budget that decided the spill: every row is on the
         * canvas, so the preview only has to show the columns and the leading rows.
         */
        const preview = boundedPreviewByCadence(hourlyRecords, dailyRecords, CANVAS_PREVIEW_CHARS);
        notice.add(stagedPreviewSkipNotice({ hourly: hourlyRecords, daily: dailyRecords }));

        return {
          latitude: data.latitude,
          longitude: data.longitude,
          timezone: data.timezone,
          utc_offset_seconds: data.utc_offset_seconds,
          models: input.models,
          record_count: staged.rowCount,
          current: data.current,
          hourly: preview.hourly,
          daily: preview.daily,
          current_units: currentUnits,
          hourly_units: hourlyUnits,
          daily_units: dailyUnits,
          canvas_id: staged.canvasId,
          table_name: staged.tableName,
          truncated: true,
        };
      }

      /*
       * No canvas (CANVAS_PROVIDER_TYPE=none): bound the preview anyway.
       * Falling through to the full inline return would report truncated: false on a
       * 92-day hourly window. Same per-cadence selection the canvas branch uses, but
       * against the whole row budget: here the preview is everything the caller gets.
       *
       * The full disclosure is composed into `notice`, for the reason the canvas pointer
       * is: a structuredContent-only client reads one surface, and on this branch the
       * omitted rows are behind no canvas at all. The notice trailer carries it into
       * content[] as well, so format() renders only the short line.
       */
      notice.add(noCanvasNotice(narrowingWithModels(PAYLOAD_NARROWING, input.models)));
      const preview = boundedPreviewByCadence(hourlyRecords, dailyRecords, rowBudget);
      return {
        latitude: data.latitude,
        longitude: data.longitude,
        timezone: data.timezone,
        utc_offset_seconds: data.utc_offset_seconds,
        models: input.models,
        record_count: allRecords.length,
        current: data.current,
        hourly: preview.hourly,
        daily: preview.daily,
        current_units: currentUnits,
        hourly_units: hourlyUnits,
        daily_units: dailyUnits,
        canvas_id: undefined,
        table_name: undefined,
        truncated: true,
      };
    }

    const staged = await stageInlineIfRequested({
      canvas: getCanvas(),
      canvasId: input.canvas_id,
      ctx,
      notice,
      records: allRecords,
      stage: input.stage,
    });

    return {
      latitude: data.latitude,
      longitude: data.longitude,
      timezone: data.timezone,
      utc_offset_seconds: data.utc_offset_seconds,
      models: input.models,
      record_count: staged?.rowCount ?? allRecords.length,
      current: data.current,
      hourly: hourlyRecords,
      daily: dailyRecords,
      current_units: currentUnits,
      hourly_units: hourlyUnits,
      daily_units: dailyUnits,
      canvas_id: staged?.canvasId,
      table_name: staged?.tableName,
      truncated: false,
    };
  },

  format: (result) => {
    const lines = [
      '## Marine conditions',
      `**Location:** ${result.latitude}, ${result.longitude} | **Timezone:** ${result.timezone} | **utc_offset_seconds:** ${result.utc_offset_seconds}`,
    ];
    // Only when requested: an omitted models list is best_match, and renders as it always has.
    if (result.models) lines.push(`**Models:** ${result.models.join(', ')}`);
    lines.push(`**Records:** ${result.record_count} | **Truncated:** ${result.truncated}`, '');

    if (result.canvas_id) {
      lines.push(
        canvasPointerLine(result.canvas_id, result.table_name ?? '', result.truncated),
        '',
      );
    } else if (result.truncated) {
      lines.push(noCanvasLine(narrowingWithModels(PAYLOAD_NARROWING, result.models)), '');
    }

    if (result.current_units) {
      lines.push(`**Current units:** ${formatUnits(result.current_units)}`);
    }
    if (result.hourly_units) lines.push(`**Hourly units:** ${formatUnits(result.hourly_units)}`);
    if (result.daily_units) lines.push(`**Daily units:** ${formatUnits(result.daily_units)}`);

    // "on canvas" only when one exists — with canvas disabled the total is the
    // upstream row count and nothing holds the rows the preview omits.
    const totalRows = `${result.record_count} total rows${result.canvas_id ? ' on canvas' : ''}`;

    if (result.current) {
      // Its own section, and its own renderer: the block is one instant rather than a
      // series, and `interval` is its aggregation interval rather than a requested variable.
      lines.push('', '### Current conditions', formatCurrent(result.current));
    }

    if (result.daily && result.daily.length > 0) {
      // When truncated, result.daily is the preview array — render all of it so
      // content[] matches structuredContent.daily; the heading references
      // record_count (the full upstream total), not the preview length.
      lines.push(
        '',
        result.truncated
          ? `### Daily marine summary (preview — ${result.daily.length} shown of ${totalRows})`
          : '### Daily marine summary',
      );
      for (const rec of result.daily) lines.push(formatRecord(rec));
    }

    if (result.hourly && result.hourly.length > 0) {
      lines.push(
        '',
        result.truncated
          ? `### Hourly marine (preview — ${result.hourly.length} shown of ${totalRows})`
          : `### Hourly marine (${result.hourly.length} records)`,
      );
      for (const rec of result.hourly) lines.push(formatRecord(rec));
    }

    lines.push('', '_Weather data by Open-Meteo.com_');
    return [{ type: 'text', text: lines.join('\n') }];
  },
});

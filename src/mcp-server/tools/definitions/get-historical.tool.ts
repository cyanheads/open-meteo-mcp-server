/**
 * @fileoverview Tool: openmeteo_get_historical — Open-Meteo historical weather archive.
 * Reshapes columnar response into per-timestamp records. Omitting `models` reads the
 * Best Match blend (IFS HRES + ERA5 + ERA5-Land); a `models` selection pins the source.
 * Large date ranges (multi-year hourly) spill to DataCanvas when canvas is enabled,
 * and return a bounded preview with truncated: true when it is not.
 * @module mcp-server/tools/definitions/get-historical
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { CanvasIdSchema } from '@cyanheads/mcp-ts-core/canvas';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { getCanvas } from '@/services/canvas-accessor.js';
import { getOpenMeteoService } from '@/services/open-meteo/open-meteo-service.js';
import {
  hasSatelliteRadiationModel,
  isSatelliteRadiationModel,
  usesSatelliteRadiationHost,
} from '@/services/open-meteo/satellite-radiation.js';
import { toUnitsMap } from '@/services/open-meteo/types.js';
import { CalendarDateSchema } from '../date-input.js';
import { elevationInput, elevationOutput } from '../elevation-input.js';
import {
  describeWithheldEvapotranspiration,
  describeWithheldPreviewStart,
  hasNcepModel,
  maskEvapotranspiration,
  withFluxForEvapotranspiration,
  withheldSources,
} from '../evapotranspiration.js';
import { applyInstantOffsets } from '../instant-offsets.js';
import {
  ARCHIVE_MODEL_LIST,
  ARCHIVED_FORECAST_MODEL_LIST,
  HISTORICAL_MODEL_NAMES,
  SATELLITE_RADIATION_MODEL_LIST,
} from '../model-catalog.js';
import { columnSource, type RequestedColumns } from '../model-columns.js';
import { describeMoonlessRows } from '../moon-events.js';
import { cleanNames, findDelimiterOnlyError, nameList, noteOverFormerCap } from '../name-input.js';
import { readPolarDays, withBothSunEvents } from '../polar-days.js';
import { maskPrecipitationHours, withPrecipitationSumForHours } from '../precip-hours.js';
import { formatRecord, formatUnits, reshapeColumnar } from '../reshape-utils.js';
import {
  composeNotice,
  describeDroppedModels,
  describeHistoricalForecastRows,
  describeInstantOffsets,
  describeNullValues,
  describePolarDays,
  describeUnservedColumns,
  renderNotice,
} from '../response-notice.js';
import {
  boundedPreviewByCadence,
  CANVAS_PREVIEW_CHARS,
  canvasPointerLine,
  exceedsInlineBudget,
  inlineBudget,
  noCanvasLine,
  noCanvasNotice,
  stagedPreviewSkipNotice,
  stageInlineIfRequested,
  stageOnCanvas,
} from '../spill-utils.js';
import { azimuthInput, tiltInput, tiltNotice } from '../tilt-input.js';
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
  PLAN_REQUIRED_ERROR,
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
  HISTORICAL_CADENCE,
  undefinedUnitColumns,
} from '../variable-cadence.js';

/**
 * The inputs that shrink this tool's payload, named wherever a response has to tell the
 * caller how to ask for less: the upstream too-much-data rejection, and the no-canvas
 * preview notice on both response surfaces.
 */
const PAYLOAD_NARROWING =
  'a shorter start_date–end_date range, fewer hourly_variables / daily_variables, or fewer models';

/** The variable half of the `invalid_variable` recovery; see {@link variableOrModelRecovery}. */
const VARIABLE_RECOVERY =
  'Check the variable name against Open-Meteo docs. Common hourly: temperature_2m, precipitation, wind_speed_10m, relative_humidity_2m, cloud_cover. Common daily: temperature_2m_max, temperature_2m_min, precipitation_sum.';

const DEFAULT_TIMEZONE = 'auto';
const FORMER_VARIABLE_CAP = 50;
const FORMER_MODEL_CAP = 8;

/**
 * Notice when a request names a satellite radiation model alongside any model other than
 * `era5`: `getHistorical()` keeps such mixes on `archive-api` because `satellite-api` nulls
 * `ecmwf_ifs` temperature and diverges on `ncep_gfs_seamless`, while `archive-api` returns
 * nulls for `noaa_goes19` and recent satellite days.
 */
function describeMixedSatelliteModels(models: readonly string[] | undefined): string | undefined {
  if (!hasSatelliteRadiationModel(models) || usesSatelliteRadiationHost(models)) return;
  const unique = [...new Set(models)];
  const satellite = unique.filter(isSatelliteRadiationModel);
  const nonEra5 = unique.filter((model) => !isSatelliteRadiationModel(model) && model !== 'era5');
  return `This request stayed on the Open-Meteo archive host instead of routing to the Satellite Radiation API because it mixed satellite radiation ${satellite.length === 1 ? 'model' : 'models'} (${satellite.join(', ')}) with ${nonEra5.join(', ')} — the archive host returns nulls for noaa_goes19 and recent satellite days, while the Satellite Radiation API only serves satellite models alongside era5 cleanly. Request satellite radiation models separately, or pair them with era5 alone, to reach the Satellite Radiation API.`;
}

/**
 * Splits `"undefined"`-unit columns into those owned by a satellite radiation model (plain
 * columns when every requested model is a satellite model, or `<variable>_<satModel>`
 * suffixed columns) and all other columns, so the radiation-only notice and
 * {@link describeUnservedColumns} never report the same column twice.
 */
function partitionSatelliteUndefinedColumns(
  columns: readonly string[],
  selection: RequestedColumns,
): {
  readonly other: string[];
  readonly satellite: string[];
  readonly satelliteModels: string[];
} {
  const requested = selection.models ?? [];
  const allSatellite = requested.length > 0 && requested.every(isSatelliteRadiationModel);
  const satellite: string[] = [];
  const other: string[] = [];
  const attributedModels = new Set<string>();
  for (const column of columns) {
    const source = columnSource(column, selection);
    if (source !== undefined) {
      if (isSatelliteRadiationModel(source.model)) {
        satellite.push(column);
        attributedModels.add(source.model);
      } else {
        other.push(column);
      }
    } else if (allSatellite) {
      satellite.push(column);
    } else {
      other.push(column);
    }
  }
  const satelliteModels =
    attributedModels.size > 0
      ? [...attributedModels]
      : [...new Set(requested)].filter(isSatelliteRadiationModel);
  return { other, satellite, satelliteModels };
}

/**
 * Notice for satellite-owned `"undefined"`-unit columns: satellite radiation models carry
 * solar irradiance variables only, so non-radiation weather variables belong on a reanalysis
 * model rather than another tool.
 */
function describeSatelliteRadiationUnserved(
  columns: readonly string[],
  satelliteModels: readonly string[],
): string | undefined {
  if (columns.length === 0) return;
  const subject =
    satelliteModels.length === 1
      ? `the satellite radiation model (${satelliteModels[0]}) carries`
      : `satellite radiation models (${satelliteModels.join(', ')}) carry`;
  return `${columns.join(', ')} returned no data — Open-Meteo reported the unit as "undefined" because ${subject} solar radiation variables only (shortwave, direct, diffuse, DNI, tilted, terrestrial, sunshine_duration). For other weather variables, read them from a reanalysis model (era5, era5_seamless, or omit models for Best Match).`;
}

export const openmeteoGetHistoricalTool = tool('openmeteo_get_historical', {
  description: `Historical weather from the Open-Meteo archive (1940–present). Requires start_date and end_date (ISO 8601 date, e.g., "2024-07-01"). With models omitted the archive answers from Best Match, which blends IFS HRES, ERA5, and ERA5-Land seamlessly — so the source varies by date and no single update lag describes the response. Set models to pin a consistent source for a multi-decade series: the ERA5 family updates daily with about a week of delay, while IFS HRES has none, so for the last week either request models: ["ecmwf_ifs"] or use openmeteo_get_forecast with past_days. Reanalysis models: ${ARCHIVE_MODEL_LIST}. Archived forecast models (for forecast-only variables reanalysis lacks past 92 days, such as cape, visibility, uv_index, precipitation_probability, lifted_index, and freezing_level_height): ${ARCHIVED_FORECAST_MODEL_LIST}. Satellite radiation models (measured solar irradiance, radiation variables only, 1983–present — routes automatically to Open-Meteo's Satellite Radiation API when requested alone or paired with era5 alone; mixing with other models stays on the archive host): ${SATELLITE_RADIATION_MODEL_LIST}. Uses the same variable names as the forecast API for direct comparison. Large date ranges (multi-year hourly) produce thousands of records — these spill to a DataCanvas when canvas is enabled, returning canvas_id and table_name with truncated: true; inspect the staged columns with openmeteo_dataframe_describe, then query the full set with openmeteo_dataframe_query. Pass stage: true or an existing canvas_id to stage smaller inline-sized results on a canvas too (returning all rows with truncated: false alongside canvas_id and table_name). With canvas disabled, oversized results return a bounded preview instead. At least one of hourly_variables or daily_variables is required.`,
  annotations: { readOnlyHint: true, idempotentHint: true },

  errors: [
    {
      reason: 'date_out_of_range',
      code: JsonRpcErrorCode.ValidationError,
      when: 'start_date predates the endpoint floor (1940-01-01 on the reanalysis archive, or 1983-01-01 when routed to Open-Meteo’s Satellite Radiation API), or end_date falls after the last day the endpoint accepts (about today, whatever models selects), which upstream rejects with a message naming that day.',
      recovery:
        'Keep start_date on or after 1940-01-01 (or 1983-01-01 for satellite radiation models) and end_date on or before the last day the endpoint accepts — about today, and named in the message when end_date was the one rejected — then retry. For days after today, use openmeteo_get_forecast instead.',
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
      reason: 'no_variables_requested',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Neither hourly_variables nor daily_variables named a variable — blank or whitespace-only entries do not count.',
      recovery: 'Provide at least one of hourly_variables or daily_variables.',
      retryable: false,
    },
    {
      reason: 'invalid_variable',
      code: JsonRpcErrorCode.ValidationError,
      when: 'An unknown variable name or unsupported historical model was requested.',
      recovery: variableOrModelRecovery(VARIABLE_RECOVERY, HISTORICAL_MODEL_NAMES),
      retryable: false,
    },
    {
      reason: 'variable_wrong_cadence',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A variable sat in the cadence field Open-Meteo does not serve it under — for example cloud_cover in daily_variables, or precipitation_sum in hourly_variables — caught before the request is sent.',
      recovery:
        'Move each variable the message names to the field the message names, or drop it — hourly_variables and daily_variables take separate archive variable sets, and the message lists the same-cadence alternatives when the archive publishes any.',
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
      recovery: `Narrow the request and retry: ${PAYLOAD_NARROWING}. Every requested name is valid and the dates are in range — the size of the request is what was rejected.`,
      retryable: false,
    },
    coverageGapContract('historical'),
    RATE_LIMITED_ERROR,
    UPSTREAM_UNAVAILABLE_ERROR,
    UPSTREAM_TIMEOUT_ERROR,
    UPSTREAM_REJECTED_ERROR,
    API_KEY_REJECTED_ERROR,
    PLAN_REQUIRED_ERROR,
    PLAN_QUOTA_EXHAUSTED_ERROR,
    REQUEST_TOO_LONG_ERROR,
  ],

  // Open-Meteo's own parameter names for the two variable lists.
  inputAliases: { hourly: 'hourly_variables', daily: 'daily_variables' },

  input: z.object({
    latitude: z
      .number()
      .min(-90)
      .max(90)
      .describe(
        'Latitude in decimal degrees. Use openmeteo_search_locations to resolve a place name to coordinates.',
      ),
    longitude: z.number().min(-180).max(180).describe('Longitude in decimal degrees.'),
    elevation: elevationInput,
    start_date: CalendarDateSchema.describe(
      'Start date (YYYY-MM-DD, e.g., "2024-07-01"). The reanalysis archive covers from 1940-01-01 (satellite radiation models from 1983-01-01, archived forecast models from their listed start months); how close to today it reaches depends on the model — the ERA5 family runs about a week behind, IFS HRES is current.',
    ),
    end_date: CalendarDateSchema.describe(
      'End date (YYYY-MM-DD, inclusive). Must be on or after start_date. For the last few days, either request models: ["ecmwf_ifs"] or use openmeteo_get_forecast with past_days.',
    ),
    hourly_variables: nameList(FORMER_VARIABLE_CAP).describe(
      'Hourly archive variables (e.g., ["temperature_2m", "precipitation", "wind_speed_10m", "relative_humidity_2m", "cloud_cover", "soil_moisture_0_to_7cm"]). Hourly names only — a daily aggregate such as precipitation_sum or wind_speed_10m_max belongs in daily_variables and is rejected here. At least one of hourly_variables or daily_variables required.',
    ),
    daily_variables: nameList(FORMER_VARIABLE_CAP).describe(
      'Daily summary variables (e.g., ["temperature_2m_max", "temperature_2m_min", "precipitation_sum", "wind_speed_10m_max"]). Daily names only — an hourly name such as cloud_cover or temperature_2m belongs in hourly_variables and is rejected here; for a daily summary of an hourly variable use its published aggregate (cloud_cover_max, cloud_cover_mean, cloud_cover_min). moonrise, moonset, and moon_phase are daily names too; moon_phase runs from 0 to 1, where 0 and 1 are the new moon, 0.25 first quarter, 0.5 full, and 0.75 last quarter. At least one of hourly_variables or daily_variables required.',
    ),
    models: nameList(FORMER_MODEL_CAP).describe(
      `Models to read from. Omit to use Open-Meteo's Best Match default, which blends IFS HRES, ERA5, and ERA5-Land — pin a model instead when a consistent source matters across the range. Reanalysis models: ${ARCHIVE_MODEL_LIST}. Archived forecast models (for forecast-only variables reanalysis lacks past 92 days, such as cape, visibility, uv_index, precipitation_probability, lifted_index, and freezing_level_height): ${ARCHIVED_FORECAST_MODEL_LIST}. Satellite radiation models (measured solar irradiance, radiation variables only, 1983–present — routed to Open-Meteo's Satellite Radiation API when requested alone or paired with era5 alone; mixing with other models stays on the archive host): ${SATELLITE_RADIATION_MODEL_LIST}. With 2+ models each variable column is suffixed with the model name. Regional models (cerra, ncep_hrrr_conus, dwd_icon_d2, and the satellite models outside their footprints) are rejected as a coverage gap when requested alone outside their domain, and dropped beside a covering model with a notice. A name outside these lists is sent upstream rather than rejected here.`,
    ),
    temperature_unit: z
      .enum(['celsius', 'fahrenheit'])
      .default('celsius')
      .describe('Temperature unit. Default "celsius".'),
    wind_speed_unit: z
      .enum(['kmh', 'mph', 'ms', 'kn'])
      .default('kmh')
      .describe('Wind speed unit. Default "kmh".'),
    precipitation_unit: z
      .enum(['mm', 'inch'])
      .default('mm')
      .describe('Precipitation unit. Default "mm".'),
    cell_selection: z
      .enum(['land', 'sea', 'nearest'])
      .optional()
      .describe(
        'Which grid cell answers the coordinate. Omitted, Open-Meteo picks a land cell, so a point offshore reads conditions on shore. Set "sea" for a point on the water — wind for sailing, surf, or offshore wind — so a water cell answers; keep the default for a point on land, which "sea" moves onto the water. "nearest" takes the closest cell, land or water. The response latitude and longitude name the cell that answered.',
      ),
    tilt: tiltInput,
    azimuth: azimuthInput,
    timezone: z
      .string()
      .default(DEFAULT_TIMEZONE)
      .describe('IANA timezone or "auto". Default "auto".'),
    canvas_id: CanvasIdSchema.optional().describe(
      'DataCanvas token to stage this response onto. When supplied, stages the full hourly/daily rows onto that canvas at any size — both when a wide result spills (truncated: true) and when a smaller result fits inline (truncated: false), so multiple windows can be joined in SQL via openmeteo_dataframe_query. Omit to create a fresh canvas when a result spills or stage: true is set. An unknown or expired canvas_id gets a fresh canvas too, and the notice says so.',
    ),
    stage: z
      .boolean()
      .default(false)
      .describe(
        'Stage the full hourly/daily rows on a DataCanvas even when the response fits inline (truncated: false), so you can query them with openmeteo_dataframe_query. Pass canvas_id alongside it to add a table to an existing canvas, or omit canvas_id to create a fresh one. Ignored when DataCanvas is disabled — the notice says so. Default false.',
      ),
  }),

  output: z.object({
    latitude: z
      .number()
      .describe(
        'Latitude of the grid cell that answered, picked by cell_selection (a land cell when omitted)',
      ),
    longitude: z.number().describe('Longitude of the grid cell that answered'),
    elevation: elevationOutput,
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
        'Archive models requested — echoes the models parameter. Absent when models was omitted, which means the data came from Open-Meteo Best Match (IFS HRES + ERA5 + ERA5-Land) and the source varies by date.',
      ),
    date_range: z
      .object({
        start: z
          .string()
          .describe(
            'First timestamp of the returned rows (offset-suffixed ISO 8601) when hourly rows were returned, otherwise the first daily date (YYYY-MM-DD)',
          ),
        end: z
          .string()
          .describe(
            'Last timestamp of the returned rows (offset-suffixed ISO 8601) when hourly rows were returned, otherwise the last daily date (YYYY-MM-DD)',
          ),
      })
      .describe(
        'Span of the returned rows: hourly timestamps when hourly rows were returned, daily dates otherwise',
      ),
    record_count: z
      .number()
      .describe(
        'Total number of records (hourly + daily rows) — the full upstream total when truncated is true, not the combined length of the hourly and daily previews.',
      ),
    hourly: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe(
        'Per-hour records with "time" (ISO 8601 with the UTC offset that instant observes in timezone, e.g. "2024-03-10T03:00-07:00"; "+00:00" for GMT) + variable keys. Absent when only daily_variables were requested. When truncated, contains only a preview — query canvas_id for the full dataset when one is present.',
      ),
    daily: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe(
        'Per-day records with "time" (YYYY-MM-DD) + variable keys; sunrise, sunset, moonrise, and moonset carry the UTC offset their instant observes, like hourly "time", and a null moonrise or moonset means that event did not happen in the 24 hours that row covers. Absent when only hourly_variables were requested. When truncated, contains only a preview — query canvas_id for the full dataset when one is present.',
      ),
    hourly_units: z
      .record(z.string(), z.string())
      .optional()
      .describe(
        'Variable → unit string for hourly data (e.g., {"temperature_2m": "°C", "precipitation": "mm"}). Absent when no hourly_variables were requested.',
      ),
    daily_units: z
      .record(z.string(), z.string())
      .optional()
      .describe(
        'Variable → unit string for daily data. Absent when no daily_variables were requested.',
      ),
    canvas_id: z
      .string()
      .optional()
      .describe(
        'DataCanvas token for the staged full dataset. Present when DataCanvas is enabled (CANVAS_PROVIDER_TYPE=duckdb) and either the response spilled (truncated: true) or staging was explicitly requested (stage: true or canvas_id) with rows to stage — absent otherwise. Pass to openmeteo_dataframe_describe to list the staged table and its columns, then to openmeteo_dataframe_query to run SQL against it.',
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
        'Everything this response needs to say beyond the data, composed into one advisory: a mixed-model routing note when a satellite radiation model was paired with any model other than era5 (staying on the archive host instead of Open-Meteo’s Satellite Radiation API); satellite-owned columns returned with the unit "undefined" because satellite radiation models carry solar radiation variables only (pointing to reanalysis models); other columns the archive returned with the unit "undefined" (a name it parsed but does not serve, or — on a model-suffixed column — a variable that model does not serve); requested models the archive left out for having no data at this coordinate, or the plain-named columns a multi-model request cannot attribute to one model; recognized variables that came back null under a real unit, with the timestamps that do carry values — a variable null across the whole window is attributed to the selected model that returned it empty when another selected model returned values for it, and otherwise to the location, the window, or the selected models; a selected model Open-Meteo lists as discontinued, with that date, when its nulls run past its last data — in place of those causes when its data ended before the window; evapotranspiration values withheld as null because Open-Meteo reads NCEP models’ latent heat flux with the wrong sign, with how many and what to read instead, or left in place with a condensation caveat on named NCEP models; archive rows past the time Open-Meteo answered (or daily rows for the in-progress or future local day) that carry forecast values rather than historical observations; the plane Open-Meteo filled in for a requested global_tilted_irradiance or global_tilted_irradiance_instant (a horizontal surface when tilt was omitted, a south-facing panel when tilt was set without azimuth); the dates the sun stays up or stays down, on which daily sunrise and sunset are both 00:00 at utc_offset_seconds rather than events, per model where models differ; the dates whose moonrise or moonset is null because that event did not happen in the 24 hours that row covers, from 00:00 at utc_offset_seconds, per model where models differ; the daily dates whose aggregates do not run midnight to midnight local time, because Open-Meteo bounds every daily row at utc_offset_seconds and those dates observe another offset; that every time is given at utc_offset_seconds when this server cannot resolve the echoed time zone, or when its time-zone data gives that zone another offset at the moment Open-Meteo answered; and, when staged on a canvas (on spill or explicit stage / canvas_id), the canvas and table holding the full row set plus the two dataframe tools that read it — plus, when a truncated staged preview skipped leading rows without model data, the first shown timestamp and skipped count — that the canvas_id supplied was unknown or expired, so the rows went to a new canvas without the old one’s tables; or, when an explicit inline stage could not run (DataCanvas disabled, or no hourly/daily rows) or a spilled result had DataCanvas disabled, why nothing was staged and how to proceed.',
      ),
  },

  enrichmentTrailer: { notice: { render: renderNotice } },

  async handler(args, ctx) {
    const input = {
      ...args,
      hourly_variables: cleanNames(args.hourly_variables),
      daily_variables: cleanNames(args.daily_variables),
      models: cleanNames(args.models),
    };
    const hasHourly = (input.hourly_variables?.length ?? 0) > 0;
    const hasDaily = (input.daily_variables?.length ?? 0) > 0;
    if (!hasHourly && !hasDaily) {
      throw ctx.fail(
        'no_variables_requested',
        'Provide at least one of hourly_variables or daily_variables — blank or whitespace-only entries do not count.',
      );
    }

    const delimiterErr = findDelimiterOnlyError([
      { field: 'hourly_variables', raw: args.hourly_variables, cleaned: input.hourly_variables },
      { field: 'daily_variables', raw: args.daily_variables, cleaned: input.daily_variables },
      { field: 'models', raw: args.models, cleaned: input.models },
    ]);
    if (delimiterErr) {
      throw ctx.fail('invalid_variable', delimiterErr.message, {
        recovery: { hint: delimiterErr.hint },
      });
    }

    /*
     * Reject a confident misplacement before the call. The archive rejects a name filed
     * under the other cadence alone, in either direction, with a 400 that reads it as an
     * unknown name — naming the value but not the field it belongs in, nor a
     * same-cadence alternative. Unknown names are not misplacements and go upstream
     * untouched.
     */
    const mismatches = findCadenceMismatches(
      HISTORICAL_CADENCE,
      input.hourly_variables,
      input.daily_variables,
    );
    if (mismatches.length > 0) {
      throw ctx.fail('variable_wrong_cadence', describeCadenceMismatches(mismatches));
    }

    if (input.end_date < input.start_date) {
      throw ctx.fail(
        'date_order_invalid',
        `end_date (${input.end_date}) is before start_date (${input.start_date}).`,
      );
    }

    if (input.start_date < '1940-01-01') {
      throw ctx.fail(
        'date_out_of_range',
        `start_date ${input.start_date} predates the archive's coverage (1940-01-01).`,
      );
    }

    const tz = resolveTimezoneInput(input.timezone, DEFAULT_TIMEZONE);
    if (!tz.ok) throw ctx.fail('invalid_timezone', tz.message);

    noteOverFormerCap(
      ctx,
      'openmeteo_get_historical',
      'hourly_variables',
      input.hourly_variables,
      FORMER_VARIABLE_CAP,
    );
    noteOverFormerCap(
      ctx,
      'openmeteo_get_historical',
      'daily_variables',
      input.daily_variables,
      FORMER_VARIABLE_CAP,
    );
    noteOverFormerCap(ctx, 'openmeteo_get_historical', 'models', input.models, FORMER_MODEL_CAP);

    const { daily: dailyWithSum, addedSum } = withPrecipitationSumForHours(input.daily_variables);
    const { daily: upstreamDaily, addedSunEvent } = withBothSunEvents(dailyWithSum);
    // Core archive models serve neither evapotranspiration nor latent_heat_flux, so piggyback
    // the flux only when models names an NCEP forecast model whose sign is reversed.
    const upstreamHourly = hasNcepModel(input.models)
      ? withFluxForEvapotranspiration(input.hourly_variables)
      : { addedFlux: false, variables: input.hourly_variables };

    const service = getOpenMeteoService();
    const response = await service.getHistorical(
      input.latitude,
      input.longitude,
      {
        elevation: input.elevation,
        start_date: input.start_date,
        end_date: input.end_date,
        hourly: upstreamHourly.variables,
        daily: upstreamDaily,
        models: input.models,
        temperature_unit: input.temperature_unit,
        wind_speed_unit: input.wind_speed_unit,
        precipitation_unit: input.precipitation_unit,
        cell_selection: input.cell_selection,
        tilt: input.tilt,
        azimuth: input.azimuth,
        timezone: tz.timezone,
      },
      ctx,
    );

    if (response.error) {
      const reason = response.reason ?? '';
      if (isInvalidTimezoneReason(response.reason)) {
        throw ctx.fail('invalid_timezone', frameInvalidTimezoneMessage(response.reason));
      }
      /*
       * Volume, not vocabulary: upstream refuses an over-wide request through the same
       * envelope an unknown name arrives in, and the unknown-name framing would send
       * the caller to check spelling that is already correct. Checked ahead of the date
       * branch so a future rewording that happens to mention a date cannot claim it.
       */
      if (isRequestTooLargeReason(reason)) {
        throw ctx.fail('request_too_large', frameRequestTooLargeMessage(reason, PAYLOAD_NARROWING));
      }
      if (isDateOutOfRangeReason(reason)) {
        throw ctx.fail('date_out_of_range', reason);
      }
      /*
       * The models array goes out with a literal comma, so upstream parses it as a list
       * and its rejection names only the offending model rather than the whole request.
       * Reframing that message is all this needs — the same holds for a variable name.
       * With no models sent, the rejected name is a variable, so the hint drops the model list.
       */
      throw ctx.fail(
        'invalid_variable',
        frameInvalidVariableMessage(response.reason, 'variable or model'),
        input.models ? undefined : { recovery: { hint: VARIABLE_RECOVERY } },
      );
    }

    /*
     * Upstream renders every timestamp at the request-time offset; give each instant its
     * own before anything reads the blocks, so the notices, the inline budget, the
     * records, and the staged rows all carry the same strings. Polar dates are read off
     * upstream's own strings first, where the sun event added for that is dropped. Mask
     * precipitation_hours against precipitation_sum and evapotranspiration against
     * latent_heat_flux right after, before inlineBudget, notices, reshaping, or staging read
     * the blocks or their units. `covered` still holds the evapotranspiration withheld for its
     * sign, and only the coverage notice reads it.
     */
    const { data: requestedData, polarDays } = readPolarDays(response, addedSunEvent);
    const { data: offsetData, offsets } = applyInstantOffsets(requestedData);
    const { covered, data, withheld } = maskEvapotranspiration(
      maskPrecipitationHours(offsetData, addedSum),
      input.models,
      { hourly: upstreamHourly.addedFlux },
    );

    const hourlyUnits = toUnitsMap(data.hourly_units as Record<string, unknown> | undefined);
    const dailyUnits = toUnitsMap(data.daily_units as Record<string, unknown> | undefined);

    // One notice, composed — ctx.enrich.notice is last-write-wins on a single key.
    const notice = composeNotice(ctx);

    // Mixed satellite + non-era5 requests stay on archive-api; tell the caller how to reach satellite-api.
    notice.add(describeMixedSatelliteModels(input.models));

    /*
     * Backstop for a name the catalog does not carry: the archive parses some names it
     * does not serve at all — hourly=pm2_5, an air-quality name — and answers them with
     * HTTP 200 and an all-null column whose unit is the literal string "undefined".
     * Forecast-only names such as cape, visibility, and uv_index come back the same way
     * under reanalysis (Best Match / ERA5 / IFS), and non-radiation variables come back
     * the same way on satellite radiation models. Left unsaid that reads as a genuine data
     * gap. Partition satellite-owned columns from the rest so each column is reported once,
     * with the right remedy.
     */
    const selection = {
      defaultModel: 'best_match',
      models: input.models,
      variables: [...(input.hourly_variables ?? []), ...(input.daily_variables ?? [])],
      withheld: withheldSources(withheld),
    };
    const {
      other: nonSatelliteUndefined,
      satellite: satelliteUndefined,
      satelliteModels,
    } = partitionSatelliteUndefinedColumns(
      undefinedUnitColumns(hourlyUnits, dailyUnits),
      selection,
    );
    notice.add(describeSatelliteRadiationUnserved(satelliteUndefined, satelliteModels));
    notice.add(
      describeUnservedColumns(nonSatelliteUndefined, selection, {
        server: 'the archive',
        servedBy:
          'forecast-only variables (cape, visibility, uv_index, precipitation_probability, lifted_index, freezing_level_height, …) from archived forecast models in models here past 92 days (e.g. ncep_gfs_seamless, ukmo_seamless, dwd_icon_seamless, ecmwf_ifs025) or openmeteo_get_forecast (its past_days reaches 92 days back), historical uv_index also from openmeteo_get_air_quality with start_date/end_date (from August 2022, auto/cams_global), marine variables (wave_height, ocean_current_velocity, …) from openmeteo_get_marine, air-quality variables (pm2_5, ozone, …) from openmeteo_get_air_quality',
      }),
    );

    /*
     * A model the archive dropped from a multi-model request for having no data here —
     * cerra outside Europe beside era5 comes back as plain, unattributable columns.
     */
    notice.add(describeDroppedModels(selection, data.hourly, data.daily));

    /*
     * Temporal coverage, the case the check above cannot see: the archive leaves a
     * recognized variable null wherever the reanalysis carries nothing for the grid
     * point, with the unit intact — success and emptiness look identical without this.
     * A selected model that does not carry a variable answers the same way (era5_land
     * has no precipitation), so the selection decides whom an empty column is put on. The
     * archive also takes forecast model names, a discontinued one included.
     */
    notice.add(
      describeNullValues(
        {
          daily: covered.daily,
          dailyUnits,
          hourly: covered.hourly,
          hourlyUnits,
          utcOffsetSeconds: data.utc_offset_seconds,
        },
        selection,
      ),
    );
    // The nulls that are not missing data: evapotranspiration derived with the wrong sign.
    notice.add(
      describeWithheldEvapotranspiration(
        withheld,
        input.models,
        'dwd_icon_seamless (from November 2022 on)',
      ),
    );
    // Best Match and ecmwf_ifs fill hours after answeredAt (and in-progress/future local days) from forecast runs.
    notice.add(
      describeHistoricalForecastRows({
        answeredAt: data.answeredAt,
        utcOffsetSeconds: data.utc_offset_seconds,
        hourly: data.hourly,
        hourlyUnits,
        daily: data.daily,
        dailyUnits,
      }),
    );
    // A tilted variable computed on a plane upstream filled in, under a name that says otherwise.
    notice.add(tiltNotice(input, input.hourly_variables));
    // Dates whose sunrise and sunset are day boundaries: the sun crosses no horizon on them.
    notice.add(describePolarDays(polarDays, input.models));
    // Rows with no moonrise or moonset, whose null is the answer rather than missing data.
    notice.add(describeMoonlessRows(data, input.models));
    // Daily aggregates upstream bounded at the request-time offset, not local midnight.
    notice.add(describeInstantOffsets(offsets));

    const hourlyRecords = data.hourly ? reshapeColumnar(data.hourly) : undefined;
    const dailyRecords = data.daily ? reshapeColumnar(data.daily) : undefined;

    const records = hourlyRecords ?? dailyRecords;
    const allRecords = [...(hourlyRecords ?? []), ...(dailyRecords ?? [])];
    const dateRange = {
      start: (records?.[0]?.time as string) ?? input.start_date,
      end: (records?.[records.length - 1]?.time as string) ?? input.end_date,
    };

    // What the rows can take once the unit maps and the notice are charged, so after the notice is composed.
    const { rowBudget } = inlineBudget({ noticeChars: notice.chars }, hourlyUnits, dailyUnits);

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
        const withheldStart = describeWithheldPreviewStart(withheld, hourlyRecords, preview.hourly);
        notice.add(withheldStart);
        notice.add(
          stagedPreviewSkipNotice({
            hourly: withheldStart ? undefined : hourlyRecords,
            daily: dailyRecords,
          }),
        );

        return {
          latitude: data.latitude,
          longitude: data.longitude,
          elevation: data.elevation,
          timezone: data.timezone,
          utc_offset_seconds: data.utc_offset_seconds,
          models: input.models,
          date_range: dateRange,
          record_count: staged.rowCount,
          hourly: preview.hourly,
          daily: preview.daily,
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
       * multi-megabyte payload. Same per-cadence selection the canvas branch uses, but
       * against the whole row budget: here the preview is everything the caller gets.
       *
       * The full disclosure is composed into `notice`, for the reason the canvas pointer
       * is: a structuredContent-only client reads one surface, and on this branch the
       * omitted rows are behind no canvas at all. The notice trailer carries it into
       * content[] as well, so format() renders only the short line.
       */
      notice.add(noCanvasNotice(PAYLOAD_NARROWING));
      const preview = boundedPreviewByCadence(hourlyRecords, dailyRecords, rowBudget);
      notice.add(describeWithheldPreviewStart(withheld, hourlyRecords, preview.hourly));
      return {
        latitude: data.latitude,
        longitude: data.longitude,
        elevation: data.elevation,
        timezone: data.timezone,
        utc_offset_seconds: data.utc_offset_seconds,
        models: input.models,
        date_range: dateRange,
        record_count: allRecords.length,
        hourly: preview.hourly,
        daily: preview.daily,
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
      elevation: data.elevation,
      timezone: data.timezone,
      utc_offset_seconds: data.utc_offset_seconds,
      models: input.models,
      date_range: dateRange,
      record_count: staged?.rowCount ?? allRecords.length,
      hourly: hourlyRecords,
      daily: dailyRecords,
      hourly_units: hourlyUnits,
      daily_units: dailyUnits,
      canvas_id: staged?.canvasId,
      table_name: staged?.tableName,
      truncated: false,
    };
  },

  format: (result) => {
    const lines = [
      `## Historical weather`,
      `**Location:** ${result.latitude}, ${result.longitude} | **Elevation:** ${result.elevation}m | **Timezone:** ${result.timezone} | **utc_offset_seconds:** ${result.utc_offset_seconds}`,
      // An omitted models parameter is the Best Match blend, whose source varies by
      // date — naming the components is the only honest provenance line for it.
      `**Models:** ${result.models?.join(', ') ?? 'Best Match (IFS HRES + ERA5 + ERA5-Land)'}`,
      `**Date range:** ${result.date_range.start} → ${result.date_range.end} | **Records:** ${result.record_count} | **Truncated:** ${result.truncated}`,
    ];

    if (result.canvas_id) {
      lines.push(
        `\n${canvasPointerLine(result.canvas_id, result.table_name ?? '', result.truncated)}`,
      );
    } else if (result.truncated) {
      lines.push(`\n${noCanvasLine(PAYLOAD_NARROWING)}`);
    }

    if (result.hourly_units) lines.push(`\n**Hourly units:** ${formatUnits(result.hourly_units)}`);
    if (result.daily_units) lines.push(`**Daily units:** ${formatUnits(result.daily_units)}`);

    // "on canvas" only when one exists — with canvas disabled the total is the
    // upstream row count and nothing holds the rows the preview omits.
    const totalRows = `${result.record_count} total rows${result.canvas_id ? ' on canvas' : ''}`;

    if (result.daily && result.daily.length > 0) {
      // When truncated, result.daily is the preview array — render all of it so
      // content[] matches structuredContent.daily; the heading references
      // record_count (the full upstream total), not the preview length.
      lines.push(
        '',
        result.truncated
          ? `### Daily summary (preview — ${result.daily.length} shown of ${totalRows})`
          : `### Daily summary (${result.daily.length} records)`,
      );
      for (const rec of result.daily) lines.push(formatRecord(rec));
    }

    if (result.hourly && result.hourly.length > 0) {
      // When truncated, result.hourly is the preview array — render all of it so
      // content[] matches structuredContent.hourly; the heading references
      // record_count (the full upstream total), not the preview length.
      lines.push(
        '',
        result.truncated
          ? `### Hourly (preview — ${result.hourly.length} shown of ${totalRows})`
          : `### Hourly (${result.hourly.length} records)`,
      );
      for (const rec of result.hourly) lines.push(formatRecord(rec));
    }

    lines.push('', '_Weather data by Open-Meteo.com_');
    return [{ type: 'text', text: lines.join('\n') }];
  },
});

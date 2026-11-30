/**
 * @fileoverview Tool: openmeteo_get_forecast — weather forecast for coordinates.
 * Reshapes the columnar API response into per-timestamp records, each instant at the UTC
 * offset it observes rather than the one upstream answered at. Serves either the
 * forecast window (forecast_days + past_days) or a date range (start_date + end_date)
 * inside it, which upstream treats as mutually exclusive. Omitting `models` reads
 * Open-Meteo's best_match blend; a `models` selection compares deterministic models,
 * each column suffixed with its model once two or more are requested.
 * A wide window — past_days up to 92 alongside forecast_days up to 16, or a range
 * spanning the same days — reaches the same payload class as openmeteo_get_historical,
 * so it carries the shared spillover pattern: spill to DataCanvas when canvas is enabled,
 * bounded preview with truncated: true when it is not.
 * @module mcp-server/tools/definitions/get-forecast
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { CanvasIdSchema } from '@cyanheads/mcp-ts-core/canvas';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { getCanvas } from '@/services/canvas-accessor.js';
import {
  type ForecastParams,
  getOpenMeteoService,
} from '@/services/open-meteo/open-meteo-service.js';
import { toUnitsMap } from '@/services/open-meteo/types.js';
import { currentMultiModelMessage } from '../current-input.js';
import { CalendarDateSchema } from '../date-input.js';
import { applyInstantOffsets } from '../instant-offsets.js';
import { FORECAST_MODEL_NAMES, FORECAST_MODELS } from '../model-catalog.js';
import { cleanNames, nameList } from '../name-input.js';
import { formatCurrent, formatRecord, formatUnits, reshapeColumnar } from '../reshape-utils.js';
import {
  composeNotice,
  describeCoverageGaps,
  describeCurrentGaps,
  describeDroppedModels,
  describeInstantOffsets,
  describeUnservedColumns,
  findCoverageGaps,
  findCurrentGaps,
  renderNotice,
} from '../response-notice.js';
import {
  boundedPreviewByCadence,
  CANVAS_PREVIEW_CHARS,
  canvasPointerLine,
  canvasPointerNotice,
  exceedsInlineBudget,
  inlineBudget,
  narrowingWithModels,
  noCanvasLine,
  noCanvasNotice,
  stageSpill,
  unitsTrimmedNotice,
} from '../spill-utils.js';
import { azimuthInput, tiltInput, tiltNotice } from '../tilt-input.js';
import {
  BLANK_TIMEZONE_MESSAGE,
  frameInvalidTimezoneMessage,
  isInvalidTimezoneReason,
} from '../timezone-input.js';
import {
  coverageGapContract,
  frameInvalidVariableMessage,
  frameRequestTooLargeMessage,
  isDateOutOfRangeReason,
  isRequestTooLargeReason,
  RATE_LIMITED_ERROR,
  REQUEST_TOO_LONG_ERROR,
  UPSTREAM_REJECTED_ERROR,
  UPSTREAM_TIMEOUT_ERROR,
  UPSTREAM_UNAVAILABLE_ERROR,
  variableOrModelRecovery,
} from '../upstream-error.js';
import {
  describeCadenceMismatches,
  FORECAST_CADENCE,
  findCadenceMismatches,
  undefinedUnitColumns,
} from '../variable-cadence.js';

/**
 * The inputs that shrink this tool's payload, named wherever a response has to tell the
 * caller how to ask for less: the upstream too-much-data rejection, and the no-canvas
 * preview notice on both response surfaces. Per window, since each window's own inputs
 * are its only levers — a date range takes neither forecast_days nor past_days.
 */
const PAYLOAD_NARROWING =
  'fewer past_days / forecast_days, or fewer current_variables / hourly_variables / daily_variables';
const RANGE_PAYLOAD_NARROWING =
  'a shorter start_date–end_date range, or fewer current_variables / hourly_variables / daily_variables';

/** The narrowing levers of the window a call used: a date range when `start_date` was sent. */
const payloadNarrowing = (startDate: string | undefined): string =>
  startDate ? RANGE_PAYLOAD_NARROWING : PAYLOAD_NARROWING;

/**
 * The `request_too_large` recovery for one window's levers. The declared entry carries
 * the forecast window's; a date-range call sends its own as the hint.
 */
const tooLargeRecovery = (narrowing: string): string =>
  `Narrow the request and retry: ${narrowing}, or fewer models when several were requested. Every requested name is valid — the size of the request is what was rejected, so re-checking spelling will not help.`;

/** The variable half of the `invalid_variable` recovery; see {@link variableOrModelRecovery}. */
const VARIABLE_RECOVERY =
  'Check the variable name against Open-Meteo docs. Common hourly: temperature_2m, precipitation, wind_speed_10m, relative_humidity_2m, cloud_cover, uv_index. Common daily: temperature_2m_max, temperature_2m_min, precipitation_sum.';

export const openmeteoGetForecastTool = tool('openmeteo_get_forecast', {
  description:
    'Weather forecast for coordinates: hourly and/or daily variables for up to 16 days ahead, with optional past_days (up to 92) for recent history — or start_date and end_date together for specific dates inside that window, about 92 days back to 16 days ahead (a date outside it is rejected naming the window Open-Meteo serves today; older dates belong to openmeteo_get_historical). One window per call: a date range is mutually exclusive with forecast_days and a non-zero past_days, and needs both ends — a lone start_date or end_date is rejected. Use past_days or a date range instead of openmeteo_get_historical for dates within the last week, since the archive’s ERA5 components lag by about a week. Returns per-timestamp records — each hourly entry contains a "time" field (ISO 8601 with the UTC offset that instant observes, e.g. "2026-11-01T01:00-08:00") plus one key per requested variable; each daily entry contains a "time" field (YYYY-MM-DD) plus requested variables, with sunrise and sunset carrying an offset like hourly time. Common hourly variables: temperature_2m, precipitation, wind_speed_10m, relative_humidity_2m, cloud_cover, uv_index, apparent_temperature, precipitation_probability, weather_code, surface_pressure, visibility, wind_direction_10m, wind_gusts_10m, dew_point_2m. Common daily variables: temperature_2m_max, temperature_2m_min, precipitation_sum, wind_speed_10m_max, sunrise, sunset, uv_index_max, precipitation_hours, weather_code. Set current_variables for conditions at this instant — Open-Meteo serves those from 15-minute model data, which is more precise than picking the nearest hourly row, and the response carries a current object plus a current_units map, alongside either window. Set models to compare deterministic models side by side (e.g., ["ncep_gfs_seamless", "ecmwf_ifs025", "dwd_icon_seamless"]) — where they disagree, the forecast is uncertain. With 2+ models every hourly and daily key carries the model name as a suffix (temperature_2m_ecmwf_ifs025); with models omitted the data is Open-Meteo’s best_match blend. A wide window — a large past_days or date range plus many hourly variables — produces thousands of records; these spill to a DataCanvas when canvas is enabled, returning canvas_id and table_name with truncated: true — inspect the staged columns with openmeteo_dataframe_describe, then query the full set with openmeteo_dataframe_query. With canvas disabled they return a bounded preview instead. At least one of current_variables, hourly_variables, or daily_variables is required.',
  annotations: { readOnlyHint: true, idempotentHint: true },

  errors: [
    {
      reason: 'invalid_variable',
      code: JsonRpcErrorCode.ValidationError,
      when: 'An unknown variable name or forecast model was requested.',
      recovery: variableOrModelRecovery(VARIABLE_RECOVERY, FORECAST_MODEL_NAMES),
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
      when: 'A variable sat in a field Open-Meteo does not serve it under — for example cloud_cover in daily_variables, or precipitation_sum in hourly_variables or current_variables — caught before the request is sent.',
      recovery:
        'Move each variable the message names to the field the message names, or drop it — hourly_variables and current_variables take the hourly Open-Meteo variable set, daily_variables the daily one, and the message lists the same-cadence alternatives when the endpoint publishes any.',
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
      reason: 'invalid_timezone',
      code: JsonRpcErrorCode.ValidationError,
      when: 'timezone was blank, or upstream did not recognize the requested time zone.',
      recovery:
        'Set timezone to "auto" or an exact IANA time-zone name such as "America/Los_Angeles", or omit it entirely to use the "auto" default.',
      retryable: false,
    },
    {
      reason: 'request_too_large',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Open-Meteo refused the request as asking for too much data in one call.',
      recovery: tooLargeRecovery(PAYLOAD_NARROWING),
      retryable: false,
    },
    {
      reason: 'forecast_window_conflict',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A start_date or end_date was combined with forecast_days or a non-zero past_days value — caught before the request is sent.',
      recovery:
        'Drop forecast_days and past_days to pull the date range, or drop start_date and end_date to pull the forecast window — the endpoint accepts one window per call, never both.',
      retryable: false,
    },
    {
      reason: 'date_range_incomplete',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Only one of start_date / end_date was provided — a date range needs the pair together — caught before the request is sent.',
      recovery:
        'Provide both start_date and end_date for a date range, or omit both and use forecast_days / past_days for the forecast window.',
      retryable: false,
    },
    {
      reason: 'date_order_invalid',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The end_date value is earlier than the start_date value — caught before the request is sent.',
      recovery: 'Ensure end_date is on or after start_date.',
      retryable: false,
    },
    {
      reason: 'date_out_of_range',
      code: JsonRpcErrorCode.ValidationError,
      when: "Upstream rejected start_date or end_date as outside the window the forecast endpoint serves — about 92 days back to 16 days ahead, counted on Open-Meteo's clock; its message names that window.",
      recovery:
        'Move start_date and end_date inside the window the message names and retry. For dates before it, use openmeteo_get_historical, whose archive reaches back to 1940.',
      retryable: false,
    },
    coverageGapContract('forecast'),
    RATE_LIMITED_ERROR,
    UPSTREAM_UNAVAILABLE_ERROR,
    UPSTREAM_TIMEOUT_ERROR,
    UPSTREAM_REJECTED_ERROR,
    REQUEST_TOO_LONG_ERROR,
  ],

  // Open-Meteo's own names for the three variable lists, and days for forecast_days.
  inputAliases: {
    current: 'current_variables',
    hourly: 'hourly_variables',
    daily: 'daily_variables',
    days: 'forecast_days',
  },

  input: z.object({
    latitude: z
      .number()
      .min(-90)
      .max(90)
      .describe(
        'Latitude in decimal degrees (e.g., 47.6062 for Seattle). Use openmeteo_search_locations to resolve a place name to coordinates.',
      ),
    longitude: z
      .number()
      .min(-180)
      .max(180)
      .describe('Longitude in decimal degrees (e.g., -122.3321 for Seattle).'),
    current_variables: nameList(50).describe(
      'Variables to return for the current instant (e.g., ["temperature_2m", "precipitation", "wind_speed_10m", "weather_code"]). Uses Open-Meteo\'s 15-minute current-conditions data, so it answers "what is it doing right now?" without requesting an hourly series and picking a row. Takes the hourly variable names; a daily-only name such as precipitation_sum belongs in daily_variables and is rejected here. Satisfies the variable requirement on its own.',
    ),
    hourly_variables: nameList(50).describe(
      'Hourly variables to fetch (e.g., ["temperature_2m", "precipitation", "wind_speed_10m", "relative_humidity_2m", "cloud_cover", "uv_index", "apparent_temperature"]). Hourly names only — a daily aggregate such as precipitation_sum or wind_speed_10m_max belongs in daily_variables and is rejected here. At least one of current_variables, hourly_variables, or daily_variables is required.',
    ),
    daily_variables: nameList(50).describe(
      'Daily summary variables (e.g., ["temperature_2m_max", "temperature_2m_min", "precipitation_sum", "wind_speed_10m_max", "sunrise", "sunset", "uv_index_max"]). Daily names only — an hourly name such as cloud_cover or temperature_2m belongs in hourly_variables and is rejected here; for a daily summary of an hourly variable use its published aggregate (cloud_cover_max, cloud_cover_mean, cloud_cover_min). At least one of current_variables, hourly_variables, or daily_variables is required.',
    ),
    models: nameList(FORECAST_MODELS.length).describe(
      `Deterministic forecast models to read from, to compare modeling centers side by side. Documented: ${FORECAST_MODEL_NAMES}. Older spellings such as gfs_seamless, icon_seamless, icon_d2, and gfs_hrrr still resolve. Omit to use Open-Meteo's best_match blend. With 2+ models every hourly and daily column and unit key is suffixed with the model name (temperature_2m_max_ecmwf_ifs025); one model keeps plain names. Regional models serve only their own domain: when every requested model misses the coordinate the call fails as coverage_gap, and when only some do, Open-Meteo drops those and the notice names them, or, when one model is left with unsuffixed columns, says the values cannot be attributed to a model. current_variables takes at most one model. A name outside this list is sent upstream rather than rejected here.`,
    ),
    forecast_days: z
      .number()
      .int()
      .min(1)
      .max(16)
      .optional()
      .describe(
        'Number of forecast days (1–16). Omit for 7. Mutually exclusive with start_date/end_date — omit it entirely when sending a date range.',
      ),
    past_days: z
      .number()
      .int()
      .min(0)
      .max(92)
      .default(0)
      .describe(
        'Include this many days of past data before today (0–92). Use for recent history — the archive’s ERA5 components lag by about a week. Default 0. Must stay 0 when start_date/end_date are used.',
      ),
    start_date: CalendarDateSchema.optional().describe(
      'First day of a date range (YYYY-MM-DD, e.g., "2026-12-04"), for specific dates in place of forecast_days / past_days. Must fall inside the window the forecast endpoint serves — about 92 days back to 16 days ahead; older dates belong to openmeteo_get_historical. Requires end_date — the pair must be sent together, and neither combines with forecast_days or a non-zero past_days.',
    ),
    end_date: CalendarDateSchema.optional().describe(
      'Last day of the date range (YYYY-MM-DD, inclusive). Must be on or after start_date, inside the same window. Requires start_date — the pair must be sent together, and neither combines with forecast_days or a non-zero past_days.',
    ),
    temperature_unit: z
      .enum(['celsius', 'fahrenheit'])
      .default('celsius')
      .describe('Temperature unit. Default "celsius".'),
    wind_speed_unit: z
      .enum(['kmh', 'mph', 'ms', 'kn'])
      .default('kmh')
      .describe(
        'Wind speed unit: "kmh" (km/h), "mph", "ms" (m/s), or "kn" (knots). Default "kmh".',
      ),
    precipitation_unit: z
      .enum(['mm', 'inch'])
      .default('mm')
      .describe('Precipitation unit: "mm" or "inch". Default "mm".'),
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
      .default('auto')
      .describe(
        'IANA timezone (e.g., "America/Los_Angeles") or "auto" to use the location\'s local timezone. Default "auto". The timezone from openmeteo_search_locations is ideal to pass here.',
      ),
    canvas_id: CanvasIdSchema.optional().describe(
      'DataCanvas token for wide past_days, date-range, or multi-variable queries. When a result is too large to return inline — driven by total payload size, so a wide multi-variable pull can spill at any row count — it spills to this canvas: pass the returned token to openmeteo_dataframe_describe to list the staged table and its columns, then to openmeteo_dataframe_query to run SQL against it. Omit to create a fresh canvas.',
    ),
  }),

  output: z.object({
    latitude: z
      .number()
      .describe(
        'Latitude of the grid cell that answered, picked by cell_selection (a land cell when omitted) — with models set, on the grid of the first listed model that covers the coordinate',
      ),
    longitude: z
      .number()
      .describe(
        'Longitude of the grid cell that answered (with models set, on the grid of the first listed model that covers the coordinate)',
      ),
    elevation: z
      .number()
      .describe('Terrain elevation of the requested coordinate (meters), whichever cell answered'),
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
        "Forecast models requested — echoes the models parameter. Absent when models was omitted, which means the data came from Open-Meteo's best_match blend.",
      ),
    start_date: z
      .string()
      .optional()
      .describe(
        'First day of the date range requested (YYYY-MM-DD) — echoes start_date. Absent when no range was sent, which means the forecast_days / past_days window answered.',
      ),
    end_date: z
      .string()
      .optional()
      .describe(
        'Last day of the date range requested (YYYY-MM-DD, inclusive) — echoes end_date. Absent when no range was sent.',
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
            'Aggregation interval of the current block, in seconds (900 = 15 minutes) — metadata, not a requested variable. Summed or averaged values such as precipitation and sunshine_duration cover the preceding interval seconds ending at current.time; instantaneous values such as temperature_2m are valid at current.time',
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
        'Per-hour records. Each object has a "time" field (ISO 8601 with the UTC offset that instant observes in timezone, e.g. "2024-03-10T03:00-07:00"; "+00:00" for GMT) plus one key per requested variable with its value — one key per variable per model, suffixed with the model name (temperature_2m_ecmwf_ifs025), when 2+ models were requested. Units are in the hourly_units map. Absent when only daily_variables were requested. When truncated, contains only a preview — query canvas_id for the full dataset when one is present.',
      ),
    daily: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe(
        'Per-day records. Each object has a "time" field (YYYY-MM-DD) plus one key per requested variable with its value — per model, suffixed with the model name, when 2+ models were requested; sunrise and sunset carry the UTC offset their instant observes, like hourly "time". Units are in the daily_units map. Absent when only hourly_variables were requested. When truncated, contains only a preview — query canvas_id for the full dataset when one is present.',
      ),
    current_units: z
      .record(z.string(), z.string())
      .optional()
      .describe(
        'Map of key → unit string for the current block, covering time and interval as well as each requested variable (e.g., {"interval": "seconds", "temperature_2m": "°C"}). Absent when no current_variables were requested.',
      ),
    hourly_units: z
      .record(z.string(), z.string())
      .optional()
      .describe(
        'Map of variable name → unit string for hourly data (e.g., {"temperature_2m": "°C", "precipitation": "mm"}), keyed by the same model-suffixed names as the records when 2+ models were requested. Absent when no hourly_variables were requested.',
      ),
    daily_units: z
      .record(z.string(), z.string())
      .optional()
      .describe(
        'Map of variable name → unit string for daily data, model-suffixed like the records when 2+ models were requested. Absent when no daily_variables were requested.',
      ),
    canvas_id: z
      .string()
      .optional()
      .describe(
        'DataCanvas token for the staged full dataset. Present only when truncated is true AND DataCanvas is enabled (CANVAS_PROVIDER_TYPE=duckdb) — absent otherwise, in which case the preview is all this response carries. Pass to openmeteo_dataframe_describe to list the staged table and its columns, then to openmeteo_dataframe_query to run SQL against it.',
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
        'Everything this response needs to say beyond the data, composed into one advisory: columns the endpoint returned with the unit "undefined" (a name it parsed but does not serve, or — on a model-suffixed column — a variable that model does not serve); requested models Open-Meteo left out for having no data at this coordinate, or the plain-named columns a multi-model request cannot attribute to one model; current values that are null under a real unit (no coverage at this location and time); recognized variables that came back null under a real unit, with the timestamps that do carry values — a variable null across the whole window is attributed to the selected model that returned it empty when another selected model returned values for it, and otherwise to the location, the window, or the selected models; the plane Open-Meteo filled in for a requested global_tilted_irradiance or global_tilted_irradiance_instant (a horizontal surface when tilt was omitted, a south-facing panel when tilt was set without azimuth); the daily dates whose aggregates do not run midnight to midnight local time, because Open-Meteo bounds every daily row at utc_offset_seconds and those dates observe another offset; that every time is given at utc_offset_seconds when this server cannot resolve the echoed time zone, or when its time-zone data gives that zone another offset at the moment Open-Meteo answered; and, when the result spilled, either the canvas and table holding the full row set plus the two dataframe tools that read it, or — with DataCanvas disabled — why there is no canvas_id and how to reach the rows the preview omits.',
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

    // A current block comes from one model however many are sent, so it cannot sit beside a comparison.
    const multiModel = currentMultiModelMessage(input.current_variables, input.models);
    if (multiModel) throw ctx.fail('current_multi_model', multiModel);

    /*
     * Reject a confident misplacement before the call. Upstream rejects a name filed
     * under the other cadence alone — at hourly, at daily, and at current, which takes
     * the hourly names — with a 400 that reads it as an unknown name, naming neither the
     * field it belongs in nor a same-cadence alternative. Naming both is convergent.
     * Unknown names are not misplacements and go upstream untouched.
     */
    const mismatches = findCadenceMismatches(
      FORECAST_CADENCE,
      input.hourly_variables,
      input.daily_variables,
      input.current_variables,
    );
    if (mismatches.length > 0) {
      throw ctx.fail('variable_wrong_cadence', describeCadenceMismatches(mismatches));
    }

    /*
     * The endpoint takes the forecast window or a date range, never both. Upstream
     * rejects a lone date and a reversed pair with reasons the date predicate does not
     * claim, so leaving them to it would land both on the post-call invalid_variable
     * branch, which frames every rejection as an unknown variable name. The window's own
     * bounds are not checked here: upstream computes them on its clock, not the
     * location's, and its out-of-range rejection names them.
     */
    const hasStart = input.start_date !== undefined;
    const hasEnd = input.end_date !== undefined;

    /*
     * Window conflict outranks pairing: when a forecast window arrives with a
     * half-specified range, both faults are present, but only this one names the
     * caller's actual choice.
     */
    if ((input.forecast_days !== undefined || input.past_days > 0) && (hasStart || hasEnd)) {
      throw ctx.fail(
        'forecast_window_conflict',
        'forecast_days/past_days cannot be combined with start_date/end_date — the forecast endpoint serves either the forecast window or a date range, not both.',
      );
    }

    if (hasStart !== hasEnd) {
      throw ctx.fail(
        'date_range_incomplete',
        `A date range needs start_date and end_date together — only ${hasStart ? 'start_date' : 'end_date'} was provided.`,
      );
    }

    // A single-day range (start_date == end_date) is valid.
    if (input.start_date && input.end_date && input.end_date < input.start_date) {
      throw ctx.fail(
        'date_order_invalid',
        `end_date (${input.end_date}) is before start_date (${input.start_date}).`,
      );
    }

    /*
     * Disjoint parameter sets: past_days at its 0 default must not ride along with a
     * range. Without one, an omitted forecast_days still goes out as 7, the value its
     * schema default used to send, so the request a call without a range makes is the
     * one it always made.
     */
    const window: ForecastParams = hasStart
      ? { start_date: input.start_date, end_date: input.end_date }
      : { forecast_days: input.forecast_days ?? 7, past_days: input.past_days };
    const narrowing = narrowingWithModels(payloadNarrowing(input.start_date), input.models);

    /*
     * A blank timezone is omitted by the URL builder, so it reaches upstream as an
     * absent parameter and resolves to GMT rather than the documented "auto". Reject it
     * before the call — no documented workflow asks a caller to send one.
     */
    if (input.timezone.trim() === '') {
      throw ctx.fail('invalid_timezone', BLANK_TIMEZONE_MESSAGE);
    }

    const service = getOpenMeteoService();
    const response = await service.getForecast(
      input.latitude,
      input.longitude,
      {
        current: input.current_variables,
        hourly: input.hourly_variables,
        daily: input.daily_variables,
        models: input.models,
        ...window,
        temperature_unit: input.temperature_unit,
        wind_speed_unit: input.wind_speed_unit,
        precipitation_unit: input.precipitation_unit,
        cell_selection: input.cell_selection,
        tilt: input.tilt,
        azimuth: input.azimuth,
        timezone: input.timezone,
      },
      ctx,
    );

    // API returns error envelope for unknown variable names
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
          frameRequestTooLargeMessage(response.reason, narrowing),
          hasStart ? { recovery: { hint: tooLargeRecovery(RANGE_PAYLOAD_NARROWING) } } : undefined,
        );
      }
      // A range outside the window upstream serves today — its message names the window.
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
     * Upstream renders every timestamp at the request-time offset; give each instant its
     * own before anything reads the blocks, so the notices, the inline budget, the
     * records, and the staged rows all carry the same strings. answeredAt is when upstream
     * applied that offset, the instant this server's zone data is checked against it.
     */
    const { data, offsets } = applyInstantOffsets(response, { answeredAt: response.answeredAt });

    const rawHourlyUnits = toUnitsMap(data.hourly_units as Record<string, unknown> | undefined);
    const rawDailyUnits = toUnitsMap(data.daily_units as Record<string, unknown> | undefined);
    const rawCurrentUnits = toUnitsMap(data.current_units as Record<string, unknown> | undefined);

    /*
     * Split the inline ceiling between the unit maps and the preview rows before
     * anything is measured against it — the maps are part of the response, not free.
     * The raw maps stay in scope: they drive the analysis below, so an entry the
     * payload had to drop is still reported on.
     */
    const {
      units: [hourlyUnits, dailyUnits, currentUnits],
      omittedUnits,
      rowBudget,
    } = inlineBudget(data.current, rawHourlyUnits, rawDailyUnits, rawCurrentUnits);

    // One notice, composed — ctx.enrich.notice is last-write-wins on a single key.
    const notice = composeNotice(ctx);

    /*
     * Backstop for a name the catalog does not carry: the forecast endpoint parses some
     * names it does not serve at all — current=wave_height, a marine name, comes back
     * HTTP 200 with a null value — and labels them with the literal unit string
     * "undefined" — as it does hourly=pm2_5, an air-quality name. Left unsaid that reads as
     * a genuine data gap. On a model-suffixed column the same unit means that model does
     * not serve the variable, so the remedy is another model — that case gets its own
     * sentence.
     */
    const selection = {
      defaultModel: 'best_match',
      models: input.models,
      variables: [...(input.hourly_variables ?? []), ...(input.daily_variables ?? [])],
    };
    notice.add(
      describeUnservedColumns(
        undefinedUnitColumns(rawHourlyUnits, rawDailyUnits, rawCurrentUnits),
        selection,
        {
          server: 'the endpoint',
          servedBy:
            'marine variables (wave_height, sea_surface_temperature, …) from openmeteo_get_marine, air-quality variables (pm2_5, ozone, …) from openmeteo_get_air_quality',
        },
      ),
    );

    // A model Open-Meteo dropped from a multi-model request for having no data here.
    notice.add(describeDroppedModels(selection, data.hourly, data.daily));

    /*
     * Coverage, the case the check above cannot see: a recognized variable comes back
     * with a real unit and null values — lightning_potential where the model carries
     * none, or a past_days longer than the forecast archive holds, which opens with a
     * null head that is otherwise indistinguishable from a populated response. The
     * selection decides whom an all-null column is put on: dwd_icon_seamless returns
     * visibility empty under a real unit beside a ncep_hrrr_conus column with values.
     */
    notice.add(describeCurrentGaps(findCurrentGaps(data.current, rawCurrentUnits)));
    notice.add(
      describeCoverageGaps(
        findCoverageGaps('hourly', data.hourly, rawHourlyUnits, undefined, selection),
        findCoverageGaps('daily', data.daily, rawDailyUnits, undefined, selection),
      ),
    );
    // A tilted variable computed on a plane upstream filled in, under a name that says otherwise.
    notice.add(tiltNotice(input, input.hourly_variables, input.current_variables));
    // Daily aggregates upstream bounded at the request-time offset, not local midnight.
    notice.add(describeInstantOffsets(offsets));
    notice.add(
      unitsTrimmedNotice(
        omittedUnits,
        narrowingWithModels(
          'fewer current_variables / hourly_variables / daily_variables',
          input.models,
        ),
      ),
    );

    const hourlyRecords = data.hourly ? reshapeColumnar(data.hourly) : undefined;
    const dailyRecords = data.daily ? reshapeColumnar(data.daily) : undefined;
    const allRecords = [...(hourlyRecords ?? []), ...(dailyRecords ?? [])];

    // DataCanvas spillover for payloads too large to return inline
    if (exceedsInlineBudget(allRecords, rowBudget)) {
      const canvas = getCanvas();
      if (canvas) {
        const instance = await canvas.acquire(input.canvas_id, ctx);
        const handle = await stageSpill(instance, allRecords, ctx.signal);
        notice.add(canvasPointerNotice(handle.rowCount, handle.tableName, instance.canvasId));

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

        return {
          latitude: data.latitude,
          longitude: data.longitude,
          elevation: data.elevation,
          timezone: data.timezone,
          utc_offset_seconds: data.utc_offset_seconds,
          models: input.models,
          start_date: input.start_date,
          end_date: input.end_date,
          record_count: handle.rowCount,
          current: data.current,
          hourly: preview.hourly,
          daily: preview.daily,
          current_units: currentUnits,
          hourly_units: hourlyUnits,
          daily_units: dailyUnits,
          canvas_id: instance.canvasId,
          table_name: handle.tableName,
          truncated: true,
        };
      }

      /*
       * No canvas (CANVAS_PROVIDER_TYPE=none): bound the preview anyway.
       * Falling through to the full inline return would report truncated: false on a
       * 108-day hourly window. Same per-cadence selection the canvas branch uses, but
       * against the whole row budget: here the preview is everything the caller gets.
       *
       * The full disclosure is composed into `notice`, for the reason the canvas pointer
       * is: a structuredContent-only client reads one surface, and on this branch the
       * omitted rows are behind no canvas at all. The notice trailer carries it into
       * content[] as well, so format() renders only the short line.
       */
      notice.add(noCanvasNotice(narrowing));
      const preview = boundedPreviewByCadence(hourlyRecords, dailyRecords, rowBudget);
      return {
        latitude: data.latitude,
        longitude: data.longitude,
        elevation: data.elevation,
        timezone: data.timezone,
        utc_offset_seconds: data.utc_offset_seconds,
        models: input.models,
        start_date: input.start_date,
        end_date: input.end_date,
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

    return {
      latitude: data.latitude,
      longitude: data.longitude,
      elevation: data.elevation,
      timezone: data.timezone,
      utc_offset_seconds: data.utc_offset_seconds,
      models: input.models,
      start_date: input.start_date,
      end_date: input.end_date,
      record_count: allRecords.length,
      current: data.current,
      hourly: hourlyRecords,
      daily: dailyRecords,
      current_units: currentUnits,
      hourly_units: hourlyUnits,
      daily_units: dailyUnits,
      canvas_id: undefined,
      table_name: undefined,
      truncated: false,
    };
  },

  format: (result) => {
    const lines = [
      `## Weather forecast`,
      `**Location:** ${result.latitude}, ${result.longitude} | **Elevation:** ${result.elevation}m`,
      `**Timezone:** ${result.timezone} | **utc_offset_seconds:** ${result.utc_offset_seconds}`,
    ];
    // Only when requested: an omitted models list is best_match, and renders as it always has.
    if (result.models) lines.push(`**Models:** ${result.models.join(', ')}`);
    // Likewise a date range: without one the forecast window answered, as it always has.
    if (result.start_date || result.end_date) {
      lines.push(`**Date range:** ${result.start_date} to ${result.end_date}`);
    }
    lines.push(`**Records:** ${result.record_count} | **Truncated:** ${result.truncated}`, '');

    if (result.truncated && result.canvas_id) {
      lines.push(canvasPointerLine(result.canvas_id, result.table_name ?? ''), '');
    } else if (result.truncated) {
      lines.push(
        noCanvasLine(narrowingWithModels(payloadNarrowing(result.start_date), result.models)),
        '',
      );
    }

    if (result.current_units) {
      lines.push(`**Current units:** ${formatUnits(result.current_units)}`);
    }
    if (result.hourly_units) {
      lines.push(`**Hourly units:** ${formatUnits(result.hourly_units)}`);
    }
    if (result.daily_units) {
      lines.push(`**Daily units:** ${formatUnits(result.daily_units)}`);
    }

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

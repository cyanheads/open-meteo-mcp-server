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

import { type Context, tool, z } from '@cyanheads/mcp-ts-core';
import { CanvasIdSchema } from '@cyanheads/mcp-ts-core/canvas';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { getCanvas } from '@/services/canvas-accessor.js';
import {
  type ForecastParams,
  getOpenMeteoService,
  type OpenMeteoService,
} from '@/services/open-meteo/open-meteo-service.js';
import {
  hasPreviousDaySuffix,
  hasPreviousRunVariables,
} from '@/services/open-meteo/previous-runs.js';
import { type Answered, toUnitsMap, type WeatherEnvelope } from '@/services/open-meteo/types.js';
import { currentMultiModelMessage } from '../current-input.js';
import { CalendarDateSchema } from '../date-input.js';
import { elevationInput, elevationOutput } from '../elevation-input.js';
import {
  describeWithheldEvapotranspiration,
  describeWithheldPreviewStart,
  maskEvapotranspiration,
  withFluxForEvapotranspiration,
  withheldSources,
} from '../evapotranspiration.js';
import { applyInstantOffsets, type InstantOffsets } from '../instant-offsets.js';
import { FORECAST_MODEL_NAMES } from '../model-catalog.js';
import { describeMoonlessRows } from '../moon-events.js';
import { cleanNames, findDelimiterOnlyError, nameList, noteOverFormerCap } from '../name-input.js';
import { type PolarDays, readPolarDays, type SunEvent, withBothSunEvents } from '../polar-days.js';
import { maskPrecipitationHours, withPrecipitationSumForHours } from '../precip-hours.js';
import { formatCurrent, formatRecord, formatUnits, reshapeColumnar } from '../reshape-utils.js';
import {
  composeNotice,
  describeDroppedModels,
  describeInstantOffsets,
  describeNullValues,
  describePolarDays,
  describeUnservedColumns,
  type ModelSelection,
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
  'fewer past_days / forecast_days, or fewer current_variables / hourly_variables / minutely_15_variables / daily_variables';
const RANGE_PAYLOAD_NARROWING =
  'a shorter start_date–end_date range, or fewer current_variables / hourly_variables / minutely_15_variables / daily_variables';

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

const DEFAULT_TIMEZONE = 'auto';
const FORMER_VARIABLE_CAP = 50;
const FORMER_MODEL_CAP = 57;

/** Notice emitted whenever `openmeteo_get_forecast` routes to Open-Meteo's Previous Runs API. */
const PREVIOUS_RUNS_NOTICE =
  'Routed to the Open-Meteo Previous Runs API because the request includes _previous_day0–_previous_day7 variables: each row’s timestamp is the valid time, and _previous_dayN is the value predicted N days earlier for that valid time.';

const LEAD_DAY_0 = '_previous_day0';

/**
 * The name a requested variable's column comes back under. Open-Meteo returns lead day 0
 * under the plain variable name, in every block and with several models.
 */
const returnedName = (variable: string): string =>
  variable.endsWith(LEAD_DAY_0) ? variable.slice(0, -LEAD_DAY_0.length) : variable;

/**
 * Which column holds the first requested `_previous_day0` variable, or `undefined` when none
 * was requested: the name that was asked for appears nowhere in the response.
 */
function previousDay0Notice(
  models: readonly string[] | undefined,
  ...lists: readonly (readonly string[] | undefined)[]
): string | undefined {
  const name = lists.flatMap((list) => list ?? []).find((n) => n.endsWith(LEAD_DAY_0));
  if (name === undefined) return;
  return `Open-Meteo leaves _previous_day0 off the column name, so ${name} is the ${returnedName(name)} column${models && models.length > 1 ? ' of each model' : ''}.`;
}

/** Notice emitted whenever `openmeteo_get_forecast` returns `minutely_15` data. */
const MINUTELY_15_COVERAGE_NOTICE =
  'Open-Meteo serves native 15-minute values only in North America, Central Europe, and France for about 2 days ahead; outside those regions or further out, 15-minute rows are interpolated from hourly data (splitting hourly accumulations into four equal quarters).';

const SIBLING_ABORT = Symbol('forecast-sibling-abort');

/**
 * True when an error thrown on the 2-call path is a permanent input, configuration, or
 * non-retryable upstream refusal — preferred over a transient 5xx/timeout/rate-limit error
 * when both concurrent requests settle with failures.
 */
function isPermanentInputError(error: unknown): boolean {
  if (!(error instanceof McpError)) return false;
  return (
    error.code === JsonRpcErrorCode.ValidationError ||
    error.code === JsonRpcErrorCode.InvalidParams ||
    error.code === JsonRpcErrorCode.ConfigurationError ||
    error.code === JsonRpcErrorCode.Forbidden ||
    error.data?.retryable === false
  );
}

/**
 * Notice when the separate 15-minute and daily requests snapped to different grid cells, or
 * `undefined` when they answered the same coordinate.
 */
function coordinateMismatchNotice(
  daily: Pick<WeatherEnvelope, 'latitude' | 'longitude'>,
  minutely15: Pick<WeatherEnvelope, 'latitude' | 'longitude'>,
): string | undefined {
  if (daily.latitude === minutely15.latitude && daily.longitude === minutely15.longitude) return;
  return `The 15-minute request snapped to a different grid cell (${minutely15.latitude}, ${minutely15.longitude}) than the daily request (${daily.latitude}, ${daily.longitude}); the top-level coordinates report the daily cell.`;
}

type ForecastFetchResult =
  | { readonly errorResponse: WeatherEnvelope }
  | {
      readonly coordMismatchNotice?: string | undefined;
      readonly extraOffsetNotice?: string | undefined;
      readonly offsetData: Answered<WeatherEnvelope>;
      readonly offsets: InstantOffsets;
      readonly polarDays: PolarDays;
    };

/**
 * Runs the two concurrent forecast requests needed when `minutely_15_variables` and
 * `daily_variables` are requested together (combining them in one upstream call mutates
 * daily aggregates on both `best_match` and explicit models), cancels the sibling as soon
 * as either fails, applies `readPolarDays` and `applyInstantOffsets` to each response with
 * its own `utc_offset_seconds` and `answeredAt`, and merges them under the daily cell's
 * top-level metadata.
 */
async function fetchMinutely15AndDaily(
  service: OpenMeteoService,
  latitude: number,
  longitude: number,
  minutely15Params: ForecastParams,
  dailyParams: ForecastParams,
  addedSunEvent: SunEvent | undefined,
  ctx: Context,
): Promise<ForecastFetchResult> {
  const siblings = new AbortController();
  const childCtx: Context = {
    ...ctx,
    signal: AbortSignal.any([ctx.signal, siblings.signal]),
  };
  const isSiblingAbort = (err: unknown): boolean =>
    err === SIBLING_ABORT ||
    (siblings.signal.aborted &&
      !ctx.signal.aborted &&
      ((err instanceof Error && err.name === 'AbortError') ||
        (err instanceof McpError && err.code === JsonRpcErrorCode.RequestCancelled)));

  const run = async (
    params: ForecastParams,
  ): Promise<PromiseSettledResult<Answered<WeatherEnvelope>>> => {
    try {
      const value = await service.getForecast(latitude, longitude, params, childCtx);
      if (value.error) siblings.abort(SIBLING_ABORT);
      return { status: 'fulfilled', value };
    } catch (reason: unknown) {
      if (!isSiblingAbort(reason)) siblings.abort(SIBLING_ABORT);
      return { status: 'rejected', reason };
    }
  };

  let settledM15: PromiseSettledResult<Answered<WeatherEnvelope>>;
  let settledDaily: PromiseSettledResult<Answered<WeatherEnvelope>>;
  try {
    [settledM15, settledDaily] = await Promise.all([run(minutely15Params), run(dailyParams)]);
  } finally {
    siblings.abort(SIBLING_ABORT);
  }

  if (ctx.signal.aborted) {
    if (settledM15.status === 'rejected') throw settledM15.reason;
    if (settledDaily.status === 'rejected') throw settledDaily.reason;
  }

  const failures: (
    | { readonly kind: 'envelope'; readonly response: WeatherEnvelope }
    | { readonly error: unknown; readonly kind: 'thrown' }
  )[] = [];
  for (const settled of [settledM15, settledDaily]) {
    if (settled.status === 'rejected') {
      if (!isSiblingAbort(settled.reason)) {
        failures.push({ kind: 'thrown', error: settled.reason });
      }
    } else if (settled.value.error) {
      failures.push({ kind: 'envelope', response: settled.value });
    }
  }

  const [firstFailure] = failures;
  if (firstFailure !== undefined) {
    const chosen =
      failures.find((f) => f.kind === 'envelope' || isPermanentInputError(f.error)) ?? firstFailure;
    if (chosen.kind === 'envelope') return { errorResponse: chosen.response };
    throw chosen.error;
  }

  if (settledM15.status === 'rejected') throw settledM15.reason;
  if (settledDaily.status === 'rejected') throw settledDaily.reason;

  const m15Resp = settledM15.value;
  const dailyResp = settledDaily.value;
  const { data: requestedDaily, polarDays } = readPolarDays(dailyResp, addedSunEvent);
  const { data: offsetDaily, offsets } = applyInstantOffsets(requestedDaily);
  const { data: offsetM15, offsets: m15Offsets } = applyInstantOffsets(m15Resp);

  const dailyOffsetNotice = describeInstantOffsets(offsets);
  const m15OffsetNotice = describeInstantOffsets(m15Offsets);
  const extraOffsetNotice =
    m15OffsetNotice !== undefined && m15OffsetNotice !== dailyOffsetNotice
      ? m15OffsetNotice
      : undefined;
  const coordMismatchNotice = coordinateMismatchNotice(dailyResp, m15Resp);

  const offsetData: Answered<WeatherEnvelope> = {
    ...offsetDaily,
    ...(offsetM15.minutely_15 && { minutely_15: offsetM15.minutely_15 }),
    ...(offsetM15.minutely_15_units && { minutely_15_units: offsetM15.minutely_15_units }),
  };
  return { coordMismatchNotice, extraOffsetNotice, offsetData, offsets, polarDays };
}

export const openmeteoGetForecastTool = tool('openmeteo_get_forecast', {
  description:
    'Weather forecast for coordinates: hourly, 15-minute, and/or daily variables for up to 16 days ahead, with optional past_days (up to 92) for recent history — or start_date and end_date together for specific dates inside that window, about 92 days back to 16 days ahead (a date outside it is rejected naming the window Open-Meteo serves today; older observed weather belongs to openmeteo_get_historical). One window per call: a date range is mutually exclusive with forecast_days and a non-zero past_days, and needs both ends — a lone start_date or end_date is rejected. Use past_days or a date range instead of openmeteo_get_historical for dates within the last week, since the archive’s ERA5 components lag by about a week. Set minutely_15_variables (alias: minutely_15) for 15-minute steps: Open-Meteo serves native 15-minute values only in North America, Central Europe, and France for about 2 days ahead on best_match, ncep_gfs_seamless, ncep_hrrr_conus, dwd_icon_seamless, dwd_icon_d2, and meteofrance_seamless; elsewhere, further out, or on ecmwf_ifs, dwd_icon_eu, ncep_rrfs_conus, ncep_nbm_conus, and meteofrance_arome_france_hd, rows are hourly-interpolated (four equal quarters per hour). minutely_15_variables cannot be combined with hourly_variables or with _previous_dayN lead-suffixed variables (make two separate calls); it combines with daily_variables (sent as two concurrent requests so daily aggregates stay unmutated) and/or current_variables. For forecast verification against archived runs, append _previous_day0 through _previous_day7 to any hourly_variables or current_variables entry (e.g., "temperature_2m_previous_day1", "temperature_2m_previous_day3"): the call routes automatically to Open-Meteo’s Previous Runs API (most models archived from January 2024) in one request alongside any daily_variables, current_variables, models, and elevation, where each row’s timestamp is the valid time and _previous_dayN is the value predicted N days earlier (daily_variables does not support _previous_dayN). Returns per-timestamp records — each hourly or 15-minute entry contains a "time" field (ISO 8601 with the UTC offset that instant observes, e.g. "2026-11-01T01:15-08:00") plus one key per requested variable; each daily entry contains a "time" field (YYYY-MM-DD) plus requested variables, with sunrise, sunset, moonrise, and moonset carrying an offset like hourly time. Common hourly and 15-minute variables: temperature_2m, precipitation, wind_speed_10m, relative_humidity_2m, cloud_cover, uv_index, apparent_temperature, precipitation_probability, weather_code, surface_pressure, visibility, wind_direction_10m, wind_gusts_10m, dew_point_2m. Common daily variables: temperature_2m_max, temperature_2m_min, precipitation_sum, wind_speed_10m_max, sunrise, sunset, uv_index_max, precipitation_hours, weather_code. Set current_variables for conditions at this instant — Open-Meteo serves those from 15-minute model data, which is more precise than picking the nearest hourly row, and the response carries a current object plus a current_units map, alongside either window. Set models to compare deterministic models side by side (e.g., ["ncep_gfs_seamless", "ecmwf_ifs025", "dwd_icon_seamless"]) — where they disagree, the forecast is uncertain. With 2+ models every hourly, 15-minute, and daily key carries the model name as a suffix (temperature_2m_ecmwf_ifs025); with models omitted the data is Open-Meteo’s best_match blend. A wide window — a large past_days or date range plus many hourly or 15-minute variables — produces thousands of records; these spill to a DataCanvas when canvas is enabled, returning canvas_id and table_name with truncated: true — inspect the staged columns with openmeteo_dataframe_describe, then query the full set with openmeteo_dataframe_query. Pass stage: true or an existing canvas_id to stage smaller inline-sized results on a canvas too (returning all rows with truncated: false alongside canvas_id and table_name). With canvas disabled, oversized results return a bounded preview instead. At least one of current_variables, hourly_variables, minutely_15_variables, or daily_variables is required.',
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
        'Send current_variables with at most one model, and compare models through hourly_variables, minutely_15_variables, or daily_variables, whose columns carry a per-model suffix.',
      retryable: false,
    },
    {
      reason: 'minutely_15_conflict',
      code: JsonRpcErrorCode.ValidationError,
      when: 'minutely_15_variables was combined with hourly_variables, or with any _previous_dayN lead-suffixed variable in minutely_15_variables or current_variables — caught before any request is sent.',
      recovery:
        'Make two separate openmeteo_get_forecast calls: one with minutely_15_variables (optionally alongside daily_variables or non-lead current_variables) and another with hourly_variables or _previous_day0–_previous_day7 variables. Open-Meteo alters hourly values when minutely_15 is requested in the same call and has no native 15-minute Previous Runs archive.',
      retryable: false,
    },
    {
      reason: 'variable_wrong_cadence',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A variable sat in a field Open-Meteo does not serve it under — for example cloud_cover in daily_variables, or precipitation_sum in hourly_variables, minutely_15_variables, or current_variables — caught before the request is sent.',
      recovery:
        'Move each variable the message names to the field the message names, or drop it — hourly_variables, minutely_15_variables, and current_variables take the hourly Open-Meteo variable set, daily_variables the daily one, and the message lists the same-cadence alternatives when the endpoint publishes any.',
      retryable: false,
    },
    {
      reason: 'no_variables_requested',
      code: JsonRpcErrorCode.ValidationError,
      when: 'None of current_variables, hourly_variables, minutely_15_variables, or daily_variables named a variable — blank or whitespace-only entries do not count.',
      recovery:
        'Provide at least one of current_variables (conditions right now), hourly_variables, minutely_15_variables, or daily_variables.',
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
      when: 'Upstream rejected start_date or end_date as outside the window the endpoint serves — about 92 days back to 16 days ahead on the forecast endpoint, or from around January 2024 on the Previous Runs API when requesting lead-suffixed variables (e.g. temperature_2m_previous_day0 through temperature_2m_previous_day7); its message names that window.',
      recovery:
        'Move start_date and end_date inside the window the message names and retry. For observed history before the forecast window, use openmeteo_get_historical (archive from 1940); for archived forecast runs past 92 days back, request lead-suffixed variables (e.g. temperature_2m_previous_day0 through temperature_2m_previous_day7) on hourly_variables or current_variables (Previous Runs archive starts around January 2024 for most models).',
      retryable: false,
    },
    coverageGapContract('forecast'),
    RATE_LIMITED_ERROR,
    UPSTREAM_UNAVAILABLE_ERROR,
    UPSTREAM_TIMEOUT_ERROR,
    UPSTREAM_REJECTED_ERROR,
    API_KEY_REJECTED_ERROR,
    {
      ...PLAN_REQUIRED_ERROR,
      recovery:
        'The arguments are not at fault, and retrying the same call will not clear it. Lead-suffixed variables (e.g. temperature_2m_previous_day0 through temperature_2m_previous_day7) are what need the larger plan: without them in hourly_variables and current_variables, the call works. To read them, report it to whoever operates this server, who has to move its Open-Meteo plan up to one the message names.',
    },
    PLAN_QUOTA_EXHAUSTED_ERROR,
    REQUEST_TOO_LONG_ERROR,
  ],

  // Open-Meteo's own names for the four variable lists, and days for forecast_days.
  inputAliases: {
    current: 'current_variables',
    hourly: 'hourly_variables',
    minutely_15: 'minutely_15_variables',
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
    elevation: elevationInput,
    current_variables: nameList(FORMER_VARIABLE_CAP).describe(
      'Variables to return for the current instant (e.g., ["temperature_2m", "precipitation", "wind_speed_10m", "weather_code"]). Uses Open-Meteo\'s 15-minute current-conditions data, so it answers "what is it doing right now?" without requesting an hourly series and picking a row. Takes the hourly variable names; a daily-only name such as precipitation_sum belongs in daily_variables and is rejected here. Append _previous_day0 through _previous_day7 (e.g., "temperature_2m_previous_day1") to route the call to Open-Meteo\'s Previous Runs API and fetch what was predicted N days earlier. Satisfies the variable requirement on its own.',
    ),
    hourly_variables: nameList(FORMER_VARIABLE_CAP).describe(
      'Hourly variables to fetch (e.g., ["temperature_2m", "precipitation", "wind_speed_10m", "relative_humidity_2m", "cloud_cover", "uv_index", "apparent_temperature"]). Hourly names only — a daily aggregate such as precipitation_sum or wind_speed_10m_max belongs in daily_variables and is rejected here. Cannot be combined with minutely_15_variables in the same call. Append _previous_day0 through _previous_day7 (e.g., "temperature_2m_previous_day1", "temperature_2m_previous_day3") to route the call to Open-Meteo\'s Previous Runs API and compare archived forecast runs at the same valid time (most models archived from January 2024). At least one of current_variables, hourly_variables, minutely_15_variables, or daily_variables is required.',
    ),
    minutely_15_variables: nameList(FORMER_VARIABLE_CAP).describe(
      '15-minute variables to fetch (e.g., ["precipitation", "shortwave_radiation", "temperature_2m", "wind_speed_10m"]). Takes the hourly variable set — a daily aggregate such as precipitation_sum belongs in daily_variables and is rejected here. Native 15-minute values are served only in North America, Central Europe, and France for about 2 days ahead on best_match, ncep_gfs_seamless, ncep_hrrr_conus, dwd_icon_seamless, dwd_icon_d2, and meteofrance_seamless; elsewhere, further out, or on ecmwf_ifs, dwd_icon_eu, ncep_rrfs_conus, ncep_nbm_conus, and meteofrance_arome_france_hd, rows are interpolated from hourly data (four equal quarters per hour). Cannot be combined with hourly_variables (Open-Meteo alters hourly values when requested together, and both share ISO timestamps in one staged table) or with _previous_dayN lead-suffixed variables in minutely_15_variables or current_variables (no native 15-minute Previous Runs archive) — make two separate calls instead. Combines with daily_variables (fetched in two concurrent requests so daily aggregates stay unmutated) and/or current_variables. Satisfies the variable requirement on its own.',
    ),
    daily_variables: nameList(FORMER_VARIABLE_CAP).describe(
      'Daily summary variables (e.g., ["temperature_2m_max", "temperature_2m_min", "precipitation_sum", "wind_speed_10m_max", "sunrise", "sunset", "uv_index_max"]). Daily names only — an hourly name such as cloud_cover or temperature_2m belongs in hourly_variables and is rejected here; for a daily summary of an hourly variable use its published aggregate (cloud_cover_max, cloud_cover_mean, cloud_cover_min). moonrise, moonset, and moon_phase are daily names too; moon_phase runs from 0 to 1, where 0 and 1 are the new moon, 0.25 first quarter, 0.5 full, and 0.75 last quarter. Does not support _previous_dayN lead-time suffixes (rejected upstream with HTTP 400), though daily_variables can accompany _previous_day0–_previous_day7 hourly_variables or current_variables in the same Previous Runs request. At least one of current_variables, hourly_variables, minutely_15_variables, or daily_variables is required.',
    ),
    models: nameList(FORMER_MODEL_CAP).describe(
      `Deterministic forecast models to read from, to compare modeling centers side by side. Documented: ${FORECAST_MODEL_NAMES}. Older spellings such as gfs_seamless, icon_seamless, icon_d2, and gfs_hrrr still resolve. Omit to use Open-Meteo's best_match blend. With 2+ models every hourly, 15-minute, and daily column and unit key is suffixed with the model name (temperature_2m_max_ecmwf_ifs025); one model keeps plain names. Regional models serve only their own domain: when every requested model misses the coordinate the call fails as coverage_gap, and when only some do, Open-Meteo drops those and the notice names them, or, when one model is left with unsuffixed columns, says the values cannot be attributed to a model. current_variables takes at most one model. A name outside this list is sent upstream rather than rejected here.`,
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
      'First day of a date range (YYYY-MM-DD, e.g., "2026-12-04"), for specific dates in place of forecast_days / past_days. Must fall inside the window the endpoint serves — about 92 days back to 16 days ahead on standard forecast calls (older observed weather belongs to openmeteo_get_historical), or back to around January 2024 when hourly_variables or current_variables includes _previous_day0–_previous_day7 (Previous Runs API). Requires end_date — the pair must be sent together, and neither combines with forecast_days or a non-zero past_days.',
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
      .default(DEFAULT_TIMEZONE)
      .describe(
        'IANA timezone (e.g., "America/Los_Angeles") or "auto" to use the location\'s local timezone. Default "auto". The timezone from openmeteo_search_locations is ideal to pass here.',
      ),
    canvas_id: CanvasIdSchema.optional().describe(
      'DataCanvas token to stage this response onto. When supplied, stages the full hourly, 15-minute, and/or daily rows onto that canvas at any size — both when a wide result spills (truncated: true) and when a smaller result fits inline (truncated: false), so multiple queries can be joined in SQL via openmeteo_dataframe_query. Omit to create a fresh canvas when a result spills or stage: true is set. An unknown or expired canvas_id gets a fresh canvas too, and the notice says so.',
    ),
    stage: z
      .boolean()
      .default(false)
      .describe(
        'Stage the full hourly, 15-minute, and/or daily rows on a DataCanvas even when the response fits inline (truncated: false), so you can query them with openmeteo_dataframe_query. Pass canvas_id alongside it to add a table to an existing canvas, or omit canvas_id to create a fresh one. Ignored when there are no hourly, 15-minute, or daily rows (a current_variables-only call) or when DataCanvas is disabled — the notice says so. Default false.',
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
        'Total number of records (hourly or 15-minute + daily rows) — the full upstream total when truncated is true, not the combined length of the previews.',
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
        'Per-hour records. Each object has a "time" field (ISO 8601 with the UTC offset that instant observes in timezone, e.g. "2024-03-10T03:00-07:00"; "+00:00" for GMT) plus one key per requested variable with its value — one key per variable per model, suffixed with the model name (temperature_2m_ecmwf_ifs025), when 2+ models were requested. Units are in the hourly_units map. Absent when hourly_variables was not requested. When truncated, contains only a preview — query canvas_id for the full dataset when one is present.',
      ),
    minutely_15: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe(
        'Per-15-minute records. Each object has a "time" field (ISO 8601 with the UTC offset that instant observes in timezone, e.g. "2026-11-01T01:15-08:00"; "+00:00" for GMT) plus one key per requested variable with its value — one key per variable per model, suffixed with the model name (precipitation_dwd_icon_d2), when 2+ models were requested. Units are in the minutely_15_units map. Absent when minutely_15_variables was not requested. When truncated, contains only a preview — query canvas_id for the full dataset when one is present.',
      ),
    daily: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe(
        'Per-day records. Each object has a "time" field (YYYY-MM-DD) plus one key per requested variable with its value — per model, suffixed with the model name, when 2+ models were requested; sunrise, sunset, moonrise, and moonset carry the UTC offset their instant observes, like hourly "time", and a null moonrise or moonset means that event did not happen in the 24 hours that row covers. Units are in the daily_units map. Absent when daily_variables was not requested. When truncated, contains only a preview — query canvas_id for the full dataset when one is present.',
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
    minutely_15_units: z
      .record(z.string(), z.string())
      .optional()
      .describe(
        'Map of variable name → unit string for 15-minute data (e.g., {"time": "iso8601", "precipitation": "mm", "temperature_2m": "°C"}), keyed by the same model-suffixed names as the records when 2+ models were requested. Absent when no minutely_15_variables were requested.',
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
        'DataCanvas token for the staged full dataset. Present when DataCanvas is enabled (CANVAS_PROVIDER_TYPE=duckdb) and either the response spilled (truncated: true) or staging was explicitly requested (stage: true or canvas_id) with hourly, 15-minute, or daily rows to stage — absent otherwise. Pass to openmeteo_dataframe_describe to list the staged table and its columns, then to openmeteo_dataframe_query to run SQL against it.',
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
        'True when the response was too large to return inline, so hourly, minutely_15, and/or daily carry a bounded preview rather than the full set. With DataCanvas enabled the complete data is staged at canvas_id — every hourly, 15-minute, and daily row, including any column the preview omits. With it disabled there is no canvas_id, and the omitted rows are reached only by narrowing the request.',
      ),
  }),

  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Everything this response needs to say beyond the data, composed into one advisory: when minutely_15_variables was requested, that native 15-minute values are served only in North America, Central Europe, and France for about 2 days ahead and are hourly-interpolated elsewhere or further out, plus any snapped coordinate mismatch between the separate 15-minute and daily requests; when _previous_day0–_previous_day7 variables routed the call to Open-Meteo’s Previous Runs API, that each row’s timestamp is the valid time and _previous_dayN is the value predicted N days earlier, and which column holds a _previous_day0 variable; columns the endpoint returned with the unit "undefined" (a name it parsed but does not serve, or — on a model-suffixed column — a variable that model does not serve); requested models Open-Meteo left out for having no data at this coordinate, or the plain-named columns a multi-model request cannot attribute to one model; current values that are null under a real unit (no coverage at this location and time, lead-time limits on _previous_dayN columns, or a redirect to openmeteo_get_ensemble for ensemble-only mean models); recognized variables that came back null under a real unit, with the timestamps that do carry values — a variable null across the whole window is redirected to openmeteo_get_ensemble when an ensemble-only mean model was requested, attributed to the selected model that returned it empty when another selected model returned values for it, to forecast horizon / Previous Runs archive start (most models January 2024) / 0–7 day lead limits for unserved _previous_dayN columns, and otherwise to the location, the window, or the selected models; a selected model Open-Meteo lists as discontinued, with that date, when its nulls run past its last data — in place of those causes when its data ended before the window, and always for a null current value; evapotranspiration values withheld as null because Open-Meteo reads NCEP models’ latent heat flux (best_match’s included) with the wrong sign, with how many and what to read instead, or left in place with a condensation caveat on named NCEP models; the plane Open-Meteo filled in for a requested global_tilted_irradiance or global_tilted_irradiance_instant (a horizontal surface when tilt was omitted, a south-facing panel when tilt was set without azimuth); the dates the sun stays up or stays down, on which daily sunrise and sunset are both 00:00 at utc_offset_seconds rather than events, per model where models differ; the dates whose moonrise or moonset is null because that event did not happen in the 24 hours that row covers, from 00:00 at utc_offset_seconds, per model where models differ; the daily dates whose aggregates do not run midnight to midnight local time, because Open-Meteo bounds every daily row at utc_offset_seconds and those dates observe another offset; that every time is given at utc_offset_seconds when this server cannot resolve the echoed time zone, or when its time-zone data gives that zone another offset at the moment Open-Meteo answered; and, when staged on a canvas (on spill or explicit stage / canvas_id), the canvas and table holding the full row set plus the two dataframe tools that read it — plus, when a truncated staged preview skipped leading rows without model data, the first shown timestamp and skipped count — that the canvas_id supplied was unknown or expired, so the rows went to a new canvas without the old one’s tables; or, when an explicit inline stage could not run (DataCanvas disabled, or no hourly, 15-minute, or daily rows) or a spilled result had DataCanvas disabled, why nothing was staged and how to proceed.',
      ),
  },

  enrichmentTrailer: { notice: { render: renderNotice } },

  async handler(args, ctx) {
    const input = {
      ...args,
      current_variables: cleanNames(args.current_variables),
      hourly_variables: cleanNames(args.hourly_variables),
      minutely_15_variables: cleanNames(args.minutely_15_variables),
      daily_variables: cleanNames(args.daily_variables),
      models: cleanNames(args.models),
    };
    const hasCurrent = (input.current_variables?.length ?? 0) > 0;
    const hasHourly = (input.hourly_variables?.length ?? 0) > 0;
    const hasMinutely15 = (input.minutely_15_variables?.length ?? 0) > 0;
    const hasDaily = (input.daily_variables?.length ?? 0) > 0;
    if (!hasCurrent && !hasHourly && !hasMinutely15 && !hasDaily) {
      throw ctx.fail(
        'no_variables_requested',
        'Provide at least one of current_variables, hourly_variables, minutely_15_variables, or daily_variables — blank or whitespace-only entries do not count.',
      );
    }

    const delimiterErr = findDelimiterOnlyError([
      { field: 'current_variables', raw: args.current_variables, cleaned: input.current_variables },
      { field: 'hourly_variables', raw: args.hourly_variables, cleaned: input.hourly_variables },
      {
        field: 'minutely_15_variables',
        raw: args.minutely_15_variables,
        cleaned: input.minutely_15_variables,
      },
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

    // 15-minute data alters hourly values upstream and has no native Previous Runs archive.
    if (hasMinutely15) {
      if (hasHourly) {
        throw ctx.fail(
          'minutely_15_conflict',
          'minutely_15_variables cannot be combined with hourly_variables in one call: Open-Meteo alters hourly values when minutely_15 is requested alongside them, and both share ISO timestamps in a single staged table. Make two separate calls instead.',
        );
      }
      const previousRunOffender = [
        ...(input.minutely_15_variables ?? []),
        ...(input.current_variables ?? []),
      ].find(hasPreviousDaySuffix);
      if (previousRunOffender !== undefined) {
        throw ctx.fail(
          'minutely_15_conflict',
          `minutely_15_variables cannot be combined with _previous_dayN lead-suffixed variables (${previousRunOffender}): Open-Meteo has no native 15-minute Previous Runs archive. Make two separate calls instead.`,
        );
      }
    }

    /*
     * Reject a confident misplacement before the call. Upstream rejects a name filed
     * under the other cadence alone — at hourly, at daily, at current, and at minutely_15,
     * which take the hourly names — with a 400 that reads it as an unknown name, naming
     * neither the field it belongs in nor a same-cadence alternative. Naming both is
     * convergent. Unknown names are not misplacements and go upstream untouched.
     */
    const mismatches = findCadenceMismatches(
      FORECAST_CADENCE,
      input.hourly_variables,
      input.daily_variables,
      input.current_variables,
      input.minutely_15_variables,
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

    const tz = resolveTimezoneInput(input.timezone, DEFAULT_TIMEZONE);
    if (!tz.ok) throw ctx.fail('invalid_timezone', tz.message);

    noteOverFormerCap(
      ctx,
      'openmeteo_get_forecast',
      'current_variables',
      input.current_variables,
      FORMER_VARIABLE_CAP,
    );
    noteOverFormerCap(
      ctx,
      'openmeteo_get_forecast',
      'hourly_variables',
      input.hourly_variables,
      FORMER_VARIABLE_CAP,
    );
    noteOverFormerCap(
      ctx,
      'openmeteo_get_forecast',
      'minutely_15_variables',
      input.minutely_15_variables,
      FORMER_VARIABLE_CAP,
    );
    noteOverFormerCap(
      ctx,
      'openmeteo_get_forecast',
      'daily_variables',
      input.daily_variables,
      FORMER_VARIABLE_CAP,
    );
    noteOverFormerCap(ctx, 'openmeteo_get_forecast', 'models', input.models, FORMER_MODEL_CAP);

    const { daily: dailyWithSum, addedSum } = withPrecipitationSumForHours(input.daily_variables);
    const { daily: upstreamDaily, addedSunEvent } = withBothSunEvents(dailyWithSum);
    const upstreamHourly = withFluxForEvapotranspiration(input.hourly_variables);
    const upstreamMinutely15 = withFluxForEvapotranspiration(input.minutely_15_variables);
    const upstreamCurrent = withFluxForEvapotranspiration(input.current_variables);

    const sharedParams: ForecastParams = {
      elevation: input.elevation,
      models: input.models,
      ...window,
      temperature_unit: input.temperature_unit,
      wind_speed_unit: input.wind_speed_unit,
      precipitation_unit: input.precipitation_unit,
      cell_selection: input.cell_selection,
      tilt: input.tilt,
      azimuth: input.azimuth,
      timezone: tz.timezone,
    };

    const service = getOpenMeteoService();
    let fetched: ForecastFetchResult;
    if (hasMinutely15 && hasDaily) {
      fetched = await fetchMinutely15AndDaily(
        service,
        input.latitude,
        input.longitude,
        { ...sharedParams, minutely_15: upstreamMinutely15.variables },
        { ...sharedParams, current: upstreamCurrent.variables, daily: upstreamDaily },
        addedSunEvent,
        ctx,
      );
    } else {
      const response = await service.getForecast(
        input.latitude,
        input.longitude,
        {
          ...sharedParams,
          current: upstreamCurrent.variables,
          hourly: upstreamHourly.variables,
          ...(upstreamMinutely15.variables !== undefined && {
            minutely_15: upstreamMinutely15.variables,
          }),
          daily: upstreamDaily,
        },
        ctx,
      );
      if (response.error) {
        fetched = { errorResponse: response };
      } else {
        const { data: requestedData, polarDays } = readPolarDays(response, addedSunEvent);
        const { data: offsetData, offsets } = applyInstantOffsets(requestedData);
        fetched = { offsetData, offsets, polarDays };
      }
    }

    // API returns error envelope for unknown variable names
    if ('errorResponse' in fetched) {
      const { errorResponse } = fetched;
      if (isInvalidTimezoneReason(errorResponse.reason)) {
        throw ctx.fail('invalid_timezone', frameInvalidTimezoneMessage(errorResponse.reason));
      }
      /*
       * Volume, not vocabulary: upstream refuses an over-wide request through the same
       * envelope an unknown name arrives in, and the unknown-name framing would send
       * the caller to check spelling that is already correct.
       */
      if (isRequestTooLargeReason(errorResponse.reason)) {
        throw ctx.fail(
          'request_too_large',
          frameRequestTooLargeMessage(errorResponse.reason, narrowing),
          hasStart ? { recovery: { hint: tooLargeRecovery(RANGE_PAYLOAD_NARROWING) } } : undefined,
        );
      }
      // A range outside the window upstream serves today — its message names the window.
      if (isDateOutOfRangeReason(errorResponse.reason)) {
        throw ctx.fail('date_out_of_range', errorResponse.reason);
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
          errorResponse.reason,
          input.models ? 'variable or model' : 'variable',
        ),
        input.models ? undefined : { recovery: { hint: VARIABLE_RECOVERY } },
      );
    }

    /*
     * Polar dates and per-instant offsets have already run on each upstream response before
     * any merge. Mask precipitation_hours against precipitation_sum and evapotranspiration
     * against latent_heat_flux right after, before inlineBudget, notices, reshaping, or
     * staging read the blocks or their units. `covered` still holds the evapotranspiration
     * withheld for its sign, and only the coverage notice reads it.
     */
    const { coordMismatchNotice, extraOffsetNotice, offsetData, offsets, polarDays } = fetched;
    const { covered, data, withheld } = maskEvapotranspiration(
      maskPrecipitationHours(offsetData, addedSum),
      input.models,
      {
        current: upstreamCurrent.addedFlux,
        hourly: upstreamHourly.addedFlux,
        minutely_15: upstreamMinutely15.addedFlux,
      },
    );

    const hourlyUnits = toUnitsMap(data.hourly_units as Record<string, unknown> | undefined);
    const minutely15Units = toUnitsMap(
      data.minutely_15_units as Record<string, unknown> | undefined,
    );
    const dailyUnits = toUnitsMap(data.daily_units as Record<string, unknown> | undefined);
    const currentUnits = toUnitsMap(data.current_units as Record<string, unknown> | undefined);

    // One notice, composed — ctx.enrich.notice is last-write-wins on a single key.
    const notice = composeNotice(ctx);
    if (hasPreviousRunVariables(input.hourly_variables, input.current_variables)) {
      notice.add(PREVIOUS_RUNS_NOTICE);
      notice.add(previousDay0Notice(input.models, input.hourly_variables, input.current_variables));
    }

    /*
     * Backstop for a name the catalog does not carry: the forecast endpoint parses some
     * names it does not serve at all — current=wave_height, a marine name, comes back
     * HTTP 200 with a null value — and labels them with the literal unit string
     * "undefined" — as it does hourly=pm2_5, an air-quality name. Left unsaid that reads as
     * a genuine data gap. On a model-suffixed column the same unit means that model does
     * not serve the variable, so the remedy is another model — that case gets its own
     * sentence.
     */
    const selection: ModelSelection = {
      defaultModel: 'best_match',
      ensembleMeanRedirect: true,
      models: input.models,
      variables: [
        ...(input.hourly_variables ?? []),
        ...(input.minutely_15_variables ?? []),
        ...(input.daily_variables ?? []),
      ].map(returnedName),
      withheld: withheldSources(withheld),
    };
    notice.add(
      describeUnservedColumns(
        undefinedUnitColumns(hourlyUnits, minutely15Units, dailyUnits, currentUnits),
        selection,
        {
          server: 'the endpoint',
          servedBy:
            'marine variables (wave_height, sea_surface_temperature, …) from openmeteo_get_marine, air-quality variables (pm2_5, ozone, …) from openmeteo_get_air_quality',
        },
      ),
    );

    // A model Open-Meteo dropped from a multi-model request for having no data here.
    notice.add(describeDroppedModels(selection, data.hourly, data.minutely_15, data.daily));

    /*
     * Coverage, the case the check above cannot see: a recognized variable comes back
     * with a real unit and null values — lightning_potential where the model carries
     * none, or a past_days longer than the forecast archive holds, which opens with a
     * null head that is otherwise indistinguishable from a populated response. The
     * selection decides whom an all-null column is put on: dwd_icon_seamless returns
     * visibility empty under a real unit beside a ncep_hrrr_conus column with values, and
     * a model Open-Meteo has discontinued returns everything empty.
     */
    notice.add(
      describeNullValues(
        {
          current: covered.current,
          currentUnits,
          daily: covered.daily,
          dailyUnits,
          hourly: covered.hourly,
          hourlyUnits,
          minutely_15: covered.minutely_15,
          minutely15Units,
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
        'dwd_icon_seamless (about 7 days ahead)',
      ),
    );
    // A tilted variable computed on a plane upstream filled in, under a name that says otherwise.
    notice.add(
      tiltNotice(
        input,
        input.hourly_variables,
        input.minutely_15_variables,
        input.current_variables,
      ),
    );
    // Dates whose sunrise and sunset are day boundaries: the sun crosses no horizon on them.
    notice.add(describePolarDays(polarDays, input.models));
    // Rows with no moonrise or moonset, whose null is the answer rather than missing data.
    notice.add(describeMoonlessRows(data, input.models));
    // Daily aggregates upstream bounded at the request-time offset, not local midnight.
    notice.add(describeInstantOffsets(offsets));
    notice.add(extraOffsetNotice);
    // Snapped coordinate divergence when the separate 15-minute and daily requests differed.
    notice.add(coordMismatchNotice);
    // Native 15-minute regional and ~2-day horizon coverage advisory.
    if (data.minutely_15) notice.add(MINUTELY_15_COVERAGE_NOTICE);

    const hourlyRecords = data.hourly ? reshapeColumnar(data.hourly) : undefined;
    const minutely15Records = data.minutely_15 ? reshapeColumnar(data.minutely_15) : undefined;
    const dailyRecords = data.daily ? reshapeColumnar(data.daily) : undefined;
    const allRecords = [
      ...(hourlyRecords ?? []),
      ...(minutely15Records ?? []),
      ...(dailyRecords ?? []),
    ];

    // What the rows can take once the current block, the unit maps, and the notice are charged, so after the notice is composed.
    const { rowBudget } = inlineBudget(
      { current: data.current, noticeChars: notice.chars },
      hourlyUnits,
      minutely15Units,
      dailyUnits,
      currentUnits,
    );

    // DataCanvas spillover for payloads too large to return inline
    if (exceedsInlineBudget(allRecords, rowBudget)) {
      const canvas = getCanvas();
      const seriesRecords = hourlyRecords ?? minutely15Records;
      const seriesCadence = minutely15Records ? 'minutely_15' : 'hourly';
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
         * array, so a wide hourly or 15-minute window fills them before a single daily row
         * and the daily summary comes back empty. The staged table is unaffected — it holds
         * every row of both cadences, in chronological order. The budget is the canvas
         * preview's, not the row budget that decided the spill: every row is on the
         * canvas, so the preview only has to show the columns and the leading rows.
         */
        const preview = boundedPreviewByCadence(seriesRecords, dailyRecords, CANVAS_PREVIEW_CHARS);
        const previewHourly = hourlyRecords ? preview.hourly : undefined;
        const previewMinutely15 = minutely15Records ? preview.hourly : undefined;
        const withheldStart = describeWithheldPreviewStart(
          withheld,
          seriesRecords,
          preview.hourly,
          seriesCadence,
        );
        notice.add(withheldStart);
        notice.add(
          stagedPreviewSkipNotice({
            hourly: !withheldStart && hourlyRecords ? hourlyRecords : undefined,
            minutely_15: !withheldStart && minutely15Records ? minutely15Records : undefined,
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
          start_date: input.start_date,
          end_date: input.end_date,
          record_count: staged.rowCount,
          current: data.current,
          hourly: previewHourly,
          ...(previewMinutely15 !== undefined && { minutely_15: previewMinutely15 }),
          daily: preview.daily,
          current_units: currentUnits,
          hourly_units: hourlyUnits,
          ...(minutely15Units !== undefined && { minutely_15_units: minutely15Units }),
          daily_units: dailyUnits,
          canvas_id: staged.canvasId,
          table_name: staged.tableName,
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
      const preview = boundedPreviewByCadence(seriesRecords, dailyRecords, rowBudget);
      const previewHourly = hourlyRecords ? preview.hourly : undefined;
      const previewMinutely15 = minutely15Records ? preview.hourly : undefined;
      notice.add(
        describeWithheldPreviewStart(withheld, seriesRecords, preview.hourly, seriesCadence),
      );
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
        hourly: previewHourly,
        ...(previewMinutely15 !== undefined && { minutely_15: previewMinutely15 }),
        daily: preview.daily,
        current_units: currentUnits,
        hourly_units: hourlyUnits,
        ...(minutely15Units !== undefined && { minutely_15_units: minutely15Units }),
        daily_units: dailyUnits,
        canvas_id: undefined,
        table_name: undefined,
        truncated: true,
      };
    }

    const staged = await stageInlineIfRequested({
      cadenceLabel: 'hourly, 15-minute, or daily',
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
      start_date: input.start_date,
      end_date: input.end_date,
      record_count: staged?.rowCount ?? allRecords.length,
      current: data.current,
      hourly: hourlyRecords,
      ...(minutely15Records !== undefined && { minutely_15: minutely15Records }),
      daily: dailyRecords,
      current_units: currentUnits,
      hourly_units: hourlyUnits,
      ...(minutely15Units !== undefined && { minutely_15_units: minutely15Units }),
      daily_units: dailyUnits,
      canvas_id: staged?.canvasId,
      table_name: staged?.tableName,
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

    if (result.canvas_id) {
      lines.push(
        canvasPointerLine(result.canvas_id, result.table_name ?? '', result.truncated),
        '',
      );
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
    if (result.minutely_15_units) {
      lines.push(`**15-minute units:** ${formatUnits(result.minutely_15_units)}`);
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

    if (result.minutely_15 && result.minutely_15.length > 0) {
      lines.push(
        '',
        result.truncated
          ? `### 15-minute (preview — ${result.minutely_15.length} shown of ${totalRows})`
          : `### 15-minute (${result.minutely_15.length} records)`,
      );
      for (const rec of result.minutely_15) lines.push(formatRecord(rec));
    }

    lines.push('', '_Weather data by Open-Meteo.com_');
    return [{ type: 'text', text: lines.join('\n') }];
  },
});

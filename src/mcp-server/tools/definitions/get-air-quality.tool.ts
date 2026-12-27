/**
 * @fileoverview Tool: openmeteo_get_air_quality — CAMS air quality forecast and archive.
 * Reshapes columnar response into per-timestamp records. Serves either the forecast
 * window (forecast_days + past_days) or an archive range (start_date + end_date), which
 * upstream treats as mutually exclusive. A wide window reaches the same payload class as
 * the other spill-capable tools, so it carries the shared spillover pattern: spill to
 * DataCanvas when canvas is enabled, bounded preview with truncated: true when it is not.
 * @module mcp-server/tools/definitions/get-air-quality
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { CanvasIdSchema } from '@cyanheads/mcp-ts-core/canvas';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { getCanvas } from '@/services/canvas-accessor.js';
import {
  type AirQualityParams,
  getOpenMeteoService,
} from '@/services/open-meteo/open-meteo-service.js';
import { toUnitsMap } from '@/services/open-meteo/types.js';
import { CalendarDateSchema } from '../date-input.js';
import { applyInstantOffsets } from '../instant-offsets.js';
import { cleanNames, findDelimiterOnlyError, nameList, noteOverFormerCap } from '../name-input.js';
import { formatCurrent, formatRecord, formatUnits, reshapeColumnar } from '../reshape-utils.js';
import {
  type CoverageGap,
  composeNotice,
  describeCoverageGaps,
  describeCurrentGaps,
  describeInstantOffsets,
  findCoverageGaps,
  findCurrentGaps,
  renderNotice,
} from '../response-notice.js';
import {
  boundedPreview,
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
} from '../upstream-error.js';
import { undefinedUnitColumns } from '../variable-cadence.js';

/**
 * The inputs that shrink this tool's payload, named wherever a response has to tell the
 * caller how to ask for less: the upstream too-much-data rejection, and the no-canvas
 * preview notice on both response surfaces.
 */
const PAYLOAD_NARROWING =
  'fewer past_days / forecast_days or a shorter start_date–end_date range, or fewer current_variables / hourly_variables';

const DEFAULT_TIMEZONE = 'auto';
const FORMER_VARIABLE_CAP = 50;
const AIR_QUALITY_DOMAINS = ['auto', 'cams_global', 'cams_europe'] as const;

/**
 * Pollen variables are published only by `cams_europe` (`alder_pollen`, `birch_pollen`,
 * `grass_pollen`, `mugwort_pollen`, `olive_pollen`, `ragweed_pollen`). Matching the
 * `_pollen` suffix covers all six and any future pollen species without flagging
 * non-pollen air-quality variables.
 */
function isPollenVariable(name: string): boolean {
  return name.endsWith('_pollen');
}

function describeGlobalPollenCurrentGap(variables: readonly string[]): string | undefined {
  if (variables.length === 0) return;
  return `No current value for ${variables.join(', ')} under domains: "cams_global" — pollen variables are available only from cams_europe (Europe only). Set domains to "cams_europe" or omit domains to read pollen in Europe.`;
}

function describeGlobalPollenHourlyGap(
  variables: readonly string[],
  totalRows: number,
): string | undefined {
  if (variables.length === 0) return;
  return `No hourly data for ${variables.join(', ')} under domains: "cams_global" — all ${totalRows} values are null because pollen variables are available only from cams_europe (Europe only). Set domains to "cams_europe" or omit domains to read pollen in Europe.`;
}

export const openmeteoGetAirQualityTool = tool('openmeteo_get_air_quality', {
  description:
    'Modeled CAMS (Copernicus Atmosphere Monitoring Service) air quality: PM2.5, PM10, nitrogen dioxide, sulphur dioxide, ozone, carbon monoxide, dust, pollen, and European/US AQI indices. This is modeled grid data, not measured station readings — for measured data, use openaq-mcp-server. Forecast horizon up to 7 days, with optional past_days (up to 92) for recent history — or start_date and end_date together for an archive range; the cams_global archive begins in August 2022 (earlier dates return rows of nulls under cams_global), while cams_europe serves earlier European archive dates (e.g., 2021-07-01). Use domains ("auto", "cams_global", "cams_europe") to select a specific CAMS domain instead of automatic selection. One window per call: a date range is mutually exclusive with forecast_days and past_days, and needs both ends — a lone start_date or end_date is rejected. Common variables: pm2_5, pm10, carbon_monoxide, nitrogen_dioxide, sulphur_dioxide, ozone, dust, european_aqi, us_aqi, alder_pollen, birch_pollen, grass_pollen, mugwort_pollen, olive_pollen, ragweed_pollen. Pollen is modeled for Europe only (cams_europe), and only in pollen season — elsewhere or under cams_global the pollen values come back null, and the notice names them. Set current_variables for pollutant and AQI values at this instant — returned as a current object plus a current_units map, and enough on its own without hourly_variables; the block’s interval field is its aggregation interval in seconds (3600 on this endpoint). A wide window — a large past_days or date range plus many variables — produces thousands of records; these spill to a DataCanvas when canvas is enabled, returning canvas_id and table_name with truncated: true — inspect the staged columns with openmeteo_dataframe_describe, then query the full set with openmeteo_dataframe_query. Pass stage: true or an existing canvas_id to stage smaller inline-sized results on a canvas too (returning all rows with truncated: false alongside canvas_id and table_name). With canvas disabled, oversized results return a bounded preview instead.',
  annotations: { readOnlyHint: true, idempotentHint: true },

  errors: [
    {
      reason: 'invalid_variable',
      code: JsonRpcErrorCode.ValidationError,
      when: 'An unknown air quality variable name was requested.',
      recovery:
        'Check variable names. Common: pm2_5, pm10, ozone, nitrogen_dioxide, sulphur_dioxide, carbon_monoxide, european_aqi, us_aqi.',
      retryable: false,
    },
    {
      reason: 'no_variables_requested',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Neither current_variables nor hourly_variables named a variable — blank or whitespace-only entries do not count.',
      recovery:
        'Provide at least one air quality variable in current_variables (values right now) or hourly_variables (a time series).',
      retryable: false,
    },
    {
      reason: 'date_range_incomplete',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Only one of start_date / end_date was provided — the CAMS archive requires the pair together.',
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
      when: 'Upstream rejected start_date or end_date as outside the range the air-quality endpoint accepts; its message names that range.',
      recovery:
        'Move start_date and end_date inside the range the message names — from the first day the endpoint accepts to the last day of its forecast — and retry. The cams_global archive begins in August 2022 (earlier days return rows of nulls under cams_global), while cams_europe serves earlier European dates (e.g., 2021-07-01).',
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
      recovery: `Narrow the request and retry: ${PAYLOAD_NARROWING}. Every requested name is valid — the size of the request is what was rejected, so re-checking spelling will not help.`,
      retryable: false,
    },
    coverageGapContract('air-quality'),
    RATE_LIMITED_ERROR,
    UPSTREAM_UNAVAILABLE_ERROR,
    UPSTREAM_TIMEOUT_ERROR,
    UPSTREAM_REJECTED_ERROR,
    API_KEY_REJECTED_ERROR,
    PLAN_QUOTA_EXHAUSTED_ERROR,
    REQUEST_TOO_LONG_ERROR,
  ],

  // Open-Meteo's own parameter names for the two variable lists.
  inputAliases: { current: 'current_variables', hourly: 'hourly_variables' },

  input: z.object({
    latitude: z
      .number()
      .min(-90)
      .max(90)
      .describe(
        'Latitude in decimal degrees. Use openmeteo_search_locations to resolve a place name.',
      ),
    longitude: z.number().min(-180).max(180).describe('Longitude in decimal degrees.'),
    current_variables: nameList(FORMER_VARIABLE_CAP).describe(
      'Air quality variables to return for the current instant (e.g., ["pm2_5", "pm10", "european_aqi", "us_aqi"]). Uses Open-Meteo\'s current-conditions data, so it answers "what is the AQI now?" without requesting an hourly series and picking a row; the returned interval is the block\'s aggregation interval, 3600 seconds on this endpoint. Satisfies the variable requirement on its own.',
    ),
    hourly_variables: nameList(FORMER_VARIABLE_CAP).describe(
      'Hourly air quality variables (e.g., ["pm2_5", "pm10", "ozone", "nitrogen_dioxide", "european_aqi", "us_aqi"]). At least one of current_variables or hourly_variables is required.',
    ),
    forecast_days: z
      .number()
      .int()
      .min(1)
      .max(7)
      .optional()
      .describe(
        'Forecast horizon in days (1–7). Omit for the upstream default of 5. Mutually exclusive with start_date/end_date — omit it entirely when pulling an archive range.',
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
      'Start date for the archive range (YYYY-MM-DD, e.g., "2024-07-01"). The cams_global archive begins in August 2022 (earlier dates return rows of nulls under cams_global), while cams_europe serves earlier European archive dates (e.g., 2021-07-01); us_aqi starts a day later than the cams_global pollutant series (european_aqi starts with it). Requires end_date — the pair must be sent together, and neither combines with forecast_days or past_days.',
    ),
    end_date: CalendarDateSchema.optional().describe(
      'End date for the archive range (YYYY-MM-DD, inclusive). Must be on or after start_date. Requires start_date — the pair must be sent together, and neither combines with forecast_days or past_days.',
    ),
    domains: z
      .enum(AIR_QUALITY_DOMAINS)
      .optional()
      .describe(
        'CAMS domain to read from: "auto" (Open-Meteo selects cams_europe inside Europe and cams_global elsewhere), "cams_global" (global grid, archive from August 2022, no pollen), or "cams_europe" (European grid, includes pollen and earlier European archive dates such as 2021-07-01, fails as coverage_gap outside Europe). Omit for upstream\'s default domain selection; set "cams_global" to compare European and non-European locations on the same product.',
      ),
    timezone: z
      .string()
      .default(DEFAULT_TIMEZONE)
      .describe('IANA timezone or "auto". Default "auto".'),
    canvas_id: CanvasIdSchema.optional().describe(
      'DataCanvas token to stage this response onto. When supplied, stages the full hourly rows onto that canvas at any size — both when a wide result spills (truncated: true) and when a smaller result fits inline (truncated: false), so multiple queries can be joined in SQL via openmeteo_dataframe_query. Omit to create a fresh canvas when a result spills or stage: true is set. An unknown or expired canvas_id gets a fresh canvas too, and the notice says so.',
    ),
    stage: z
      .boolean()
      .default(false)
      .describe(
        'Stage the full hourly rows on a DataCanvas even when the response fits inline (truncated: false), so you can query them with openmeteo_dataframe_query. Pass canvas_id alongside it to add a table to an existing canvas, or omit canvas_id to create a fresh one. Ignored when there are no hourly rows (a current_variables-only call) or when DataCanvas is disabled — the notice says so. Default false.',
      ),
  }),

  output: z.object({
    latitude: z.number().describe('Snapped latitude'),
    longitude: z.number().describe('Snapped longitude'),
    timezone: z.string().describe('Resolved IANA timezone'),
    utc_offset_seconds: z
      .number()
      .describe(
        "UTC offset in seconds that Open-Meteo applied when it answered (the zone's offset at request time). It bounds the requested window; every timestamp carries the offset of its own instant in its suffix, unless the notice says every time is given at this offset.",
      ),
    record_count: z
      .number()
      .describe(
        'Total number of hourly records — the full upstream total when truncated is true, not the length of the hourly preview.',
      ),
    current: z
      .object({
        time: z
          .string()
          .describe(
            'Timestamp of these values (ISO 8601 with the UTC offset that instant observes in the resolved timezone, e.g. "2026-11-29T14:00-08:00")',
          ),
        interval: z
          .number()
          .describe(
            'Aggregation interval of the current block, in seconds (3600 on this endpoint) — metadata, not a requested variable. Pollutant concentrations are instantaneous at current.time; the AQI indices are computed over their own averaging windows, not over interval',
          ),
      })
      .catchall(z.union([z.string(), z.number(), z.null()]))
      .optional()
      .describe(
        'Pollutant and index values at a single instant: one key per requested current variable alongside time and interval. Units are in the current_units map. Absent when current_variables was not requested.',
      ),
    hourly: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe(
        'Per-hour records with "time" (ISO 8601 with the UTC offset that instant observes in timezone, e.g. "2024-03-10T03:00-07:00"; "+00:00" for GMT) + one key per requested variable. Units: pm2_5/pm10/dust in μg/m³, carbon_monoxide in μg/m³, nitrogen_dioxide/sulphur_dioxide/ozone in μg/m³, european_aqi/us_aqi as index values. When truncated, contains only a preview — query canvas_id for the full dataset when one is present.',
      ),
    current_units: z
      .record(z.string(), z.string())
      .optional()
      .describe(
        'Key → unit string for the current block, covering time and interval as well as each requested variable (e.g., {"interval": "seconds", "pm2_5": "μg/m³"}). Absent when no current_variables were requested.',
      ),
    hourly_units: z
      .record(z.string(), z.string())
      .optional()
      .describe(
        'Variable → unit string for hourly data (e.g., {"pm2_5": "μg/m³", "european_aqi": "EAQI"}).',
      ),
    data_source: z
      .literal('CAMS')
      .describe(
        'Data source identifier — this is modeled CAMS data, forecast or archive, not measured station data.',
      ),
    domains: z
      .enum(AIR_QUALITY_DOMAINS)
      .optional()
      .describe(
        'CAMS domain requested — echoes the domains parameter when supplied. Absent when domains was omitted; "auto" does not identify which underlying domain supplied the values.',
      ),
    canvas_id: z
      .string()
      .optional()
      .describe(
        'DataCanvas token for the staged full dataset. Present when DataCanvas is enabled (CANVAS_PROVIDER_TYPE=duckdb) and either the response spilled (truncated: true) or staging was explicitly requested (stage: true or canvas_id) with hourly rows to stage — absent otherwise. Pass to openmeteo_dataframe_describe to list the staged table and its columns, then to openmeteo_dataframe_query to run SQL against it.',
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
        'True when the response was too large to return inline, so hourly carries a bounded preview rather than the full set. With DataCanvas enabled the complete data is staged at canvas_id. With it disabled there is no canvas_id, and the omitted rows are reached only by narrowing the request.',
      ),
  }),

  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Everything this response needs to say beyond the data, composed into one advisory: columns the endpoint returned with the unit "undefined" (a name it parsed but does not serve); pollen variables that came back null under domains: "cams_global" (hourly or current), noting pollen is available only from cams_europe; other current values that are null under a real unit (no coverage at this location and time, such as pollen outside Europe); recognized variables whose requested window or location falls outside CAMS coverage (such as cams_global before August 2022), with the timestamps that do carry values; that every time is given at utc_offset_seconds when this server cannot resolve the echoed time zone, or when its time-zone data gives that zone another offset at the moment Open-Meteo answered; and, when staged on a canvas (on spill or explicit stage / canvas_id), the canvas and table holding the full row set plus the two dataframe tools that read it — plus, when a truncated staged preview skipped leading rows without model data, the first shown timestamp and skipped count — that the canvas_id supplied was unknown or expired, so the rows went to a new canvas without the old one’s tables; or, when an explicit inline stage could not run (DataCanvas disabled, or no hourly rows) or a spilled result had DataCanvas disabled, why nothing was staged and how to proceed.',
      ),
  },

  enrichmentTrailer: { notice: { render: renderNotice } },

  async handler(args, ctx) {
    const input = {
      ...args,
      current_variables: cleanNames(args.current_variables),
      hourly_variables: cleanNames(args.hourly_variables),
    };
    const hasCurrent = (input.current_variables?.length ?? 0) > 0;
    const hasHourly = (input.hourly_variables?.length ?? 0) > 0;
    if (!hasCurrent && !hasHourly) {
      throw ctx.fail(
        'no_variables_requested',
        'Provide at least one air quality variable in current_variables or hourly_variables — blank or whitespace-only entries do not count.',
      );
    }

    const delimiterErr = findDelimiterOnlyError([
      { field: 'current_variables', raw: args.current_variables, cleaned: input.current_variables },
      { field: 'hourly_variables', raw: args.hourly_variables, cleaned: input.hourly_variables },
    ]);
    if (delimiterErr) {
      throw ctx.fail('invalid_variable', delimiterErr.message, {
        recovery: { hint: delimiterErr.hint },
      });
    }

    /**
     * The air-quality endpoint takes the forecast window or an archive range, never
     * both, and rejects a half-specified range. Guarding here rather than letting
     * upstream reject keeps both cases off the post-call invalid_variable branch, which
     * frames every rejection as an unknown variable name — advice that fixes neither.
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
        'forecast_days/past_days cannot be combined with start_date/end_date — the air-quality endpoint serves either the forecast window or an archive range, not both.',
      );
    }

    if (hasStart !== hasEnd) {
      throw ctx.fail(
        'date_range_incomplete',
        `The CAMS archive needs start_date and end_date together — only ${hasStart ? 'start_date' : 'end_date'} was provided.`,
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
    const window: AirQualityParams = hasStart
      ? { start_date: input.start_date, end_date: input.end_date }
      : { forecast_days: input.forecast_days, past_days: input.past_days };

    const tz = resolveTimezoneInput(input.timezone, DEFAULT_TIMEZONE);
    if (!tz.ok) throw ctx.fail('invalid_timezone', tz.message);

    noteOverFormerCap(
      ctx,
      'openmeteo_get_air_quality',
      'current_variables',
      input.current_variables,
      FORMER_VARIABLE_CAP,
    );
    noteOverFormerCap(
      ctx,
      'openmeteo_get_air_quality',
      'hourly_variables',
      input.hourly_variables,
      FORMER_VARIABLE_CAP,
    );

    const service = getOpenMeteoService();
    const response = await service.getAirQuality(
      input.latitude,
      input.longitude,
      {
        current: input.current_variables,
        hourly: input.hourly_variables,
        domains: input.domains,
        ...window,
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
          frameRequestTooLargeMessage(response.reason, PAYLOAD_NARROWING),
        );
      }
      // An archive range outside what upstream accepts — its message names the range.
      if (isDateOutOfRangeReason(response.reason)) {
        throw ctx.fail('date_out_of_range', response.reason);
      }
      throw ctx.fail('invalid_variable', frameInvalidVariableMessage(response.reason));
    }

    /*
     * Upstream labels every time at the zone's request-time offset; each now carries the
     * offset its own instant observes. Once, here, so the notices, the inline budget, the
     * records, and the staged rows below all read the same strings.
     */
    const { data, offsets } = applyInstantOffsets(response);

    const hourlyUnits = toUnitsMap(data.hourly_units as Record<string, unknown> | undefined);
    const currentUnits = toUnitsMap(data.current_units as Record<string, unknown> | undefined);

    // One notice, composed — ctx.enrich.notice is last-write-wins on a single key.
    const notice = composeNotice(ctx);

    /*
     * The endpoint shares the forecast API's hourly variable parser, so it answers a
     * weather variable name it does not serve — temperature_2m_max, say — with HTTP
     * 200 and an all-null column whose unit is the literal string "undefined" rather
     * than an error. Left unsaid that reads as a genuine data gap.
     */
    const emptyColumns = undefinedUnitColumns(hourlyUnits, currentUnits);
    if (emptyColumns.length > 0) {
      notice.add(
        `${emptyColumns.join(', ')} returned no data — Open-Meteo reported the unit as "undefined", which means the air-quality endpoint does not serve that name. Check it against the air-quality variable list (pm2_5, pm10, ozone, nitrogen_dioxide, european_aqi, us_aqi, …); weather variables belong in openmeteo_get_forecast.`,
      );
    }

    /*
     * Coverage, the case the check above cannot see: pollen outside Europe, or an
     * archive range opening before CAMS begins, comes back with real units (grains/m³,
     * USAQI) and null values, so an all-null success is otherwise indistinguishable
     * from a populated one. Under domains: "cams_global", pollen variables are null
     * because pollen is published only by cams_europe, so those get domain-specific
     * wording while non-pollen nulls keep normal coverage wording.
     */
    const currentGaps = findCurrentGaps(data.current, currentUnits);
    const hourlyGaps = findCoverageGaps('hourly', data.hourly, hourlyUnits);
    if (input.domains === 'cams_global') {
      const pollenCurrent = currentGaps.filter(isPollenVariable);
      const otherCurrent = currentGaps.filter((name) => !isPollenVariable(name));
      notice.add(describeCurrentGaps(otherCurrent));
      notice.add(describeGlobalPollenCurrentGap(pollenCurrent));

      const nonPollenHourlyGaps: CoverageGap[] = [];
      for (const gap of hourlyGaps) {
        if (gap.kind !== 'all-null') {
          nonPollenHourlyGaps.push(gap);
          continue;
        }
        const pollenVars = gap.variables.filter(isPollenVariable);
        const otherVars = gap.variables.filter((name) => !isPollenVariable(name));
        if (otherVars.length > 0) nonPollenHourlyGaps.push({ ...gap, variables: otherVars });
        notice.add(describeGlobalPollenHourlyGap(pollenVars, gap.totalRows));
      }
      notice.add(describeCoverageGaps(nonPollenHourlyGaps));
    } else {
      notice.add(describeCurrentGaps(currentGaps));
      notice.add(describeCoverageGaps(hourlyGaps));
    }
    notice.add(describeInstantOffsets(offsets));

    const hourlyRecords = data.hourly ? reshapeColumnar(data.hourly) : undefined;

    // What the rows can take once the current block, the unit maps, and the notice are charged, so after the notice is composed.
    const { rowBudget } = inlineBudget(
      { current: data.current, noticeChars: notice.chars },
      hourlyUnits,
      currentUnits,
    );

    // DataCanvas spillover for payloads too large to return inline
    if (hourlyRecords && exceedsInlineBudget(hourlyRecords, rowBudget)) {
      const canvas = getCanvas();
      if (canvas) {
        const staged = await stageOnCanvas({
          canvas,
          canvasId: input.canvas_id,
          ctx,
          notice,
          records: hourlyRecords,
        });
        notice.add(stagedPreviewSkipNotice({ hourly: hourlyRecords }));

        return {
          latitude: data.latitude,
          longitude: data.longitude,
          timezone: data.timezone,
          utc_offset_seconds: data.utc_offset_seconds,
          record_count: staged.rowCount,
          current: data.current,
          /*
           * The canvas preview budget, since every row is staged: the leading rows, starting
           * at the first one carrying data, which an archive range opening before CAMS
           * coverage needs.
           */
          hourly: boundedPreview(hourlyRecords, CANVAS_PREVIEW_CHARS),
          current_units: currentUnits,
          hourly_units: hourlyUnits,
          data_source: 'CAMS' as const,
          ...(input.domains !== undefined && { domains: input.domains }),
          canvas_id: staged.canvasId,
          table_name: staged.tableName,
          truncated: true,
        };
      }

      /*
       * No canvas (CANVAS_PROVIDER_TYPE=none): bound the preview anyway.
       * Falling through to the full inline return would report truncated: false on a
       * 92-day hourly window. The preview takes the whole row budget, not the canvas
       * preview's: here it is everything the caller gets.
       *
       * The full disclosure is composed into `notice`, for the reason the canvas pointer
       * is: a structuredContent-only client reads one surface, and on this branch the
       * omitted rows are behind no canvas at all. The notice trailer carries it into
       * content[] as well, so format() renders only the short line.
       */
      notice.add(noCanvasNotice(PAYLOAD_NARROWING));
      return {
        latitude: data.latitude,
        longitude: data.longitude,
        timezone: data.timezone,
        utc_offset_seconds: data.utc_offset_seconds,
        record_count: hourlyRecords.length,
        current: data.current,
        hourly: boundedPreview(hourlyRecords, rowBudget),
        current_units: currentUnits,
        hourly_units: hourlyUnits,
        data_source: 'CAMS' as const,
        ...(input.domains !== undefined && { domains: input.domains }),
        canvas_id: undefined,
        table_name: undefined,
        truncated: true,
      };
    }

    const staged = await stageInlineIfRequested({
      cadenceLabel: 'hourly',
      canvas: getCanvas(),
      canvasId: input.canvas_id,
      ctx,
      notice,
      records: hourlyRecords ?? [],
      stage: input.stage,
    });

    return {
      latitude: data.latitude,
      longitude: data.longitude,
      timezone: data.timezone,
      utc_offset_seconds: data.utc_offset_seconds,
      record_count: staged?.rowCount ?? hourlyRecords?.length ?? 0,
      current: data.current,
      hourly: hourlyRecords,
      current_units: currentUnits,
      hourly_units: hourlyUnits,
      data_source: 'CAMS' as const,
      ...(input.domains !== undefined && { domains: input.domains }),
      canvas_id: staged?.canvasId,
      table_name: staged?.tableName,
      truncated: false,
    };
  },

  format: (result) => {
    const sourceLine = result.domains
      ? `**Source:** ${result.data_source} modeled data (not measured station data) | **Domains:** ${result.domains}`
      : `**Source:** ${result.data_source} modeled data (not measured station data)`;
    const lines = [
      '## CAMS air quality',
      `**Location:** ${result.latitude}, ${result.longitude} | **Timezone:** ${result.timezone} | **utc_offset_seconds:** ${result.utc_offset_seconds}`,
      sourceLine,
      `**Records:** ${result.record_count} | **Truncated:** ${result.truncated}`,
      '',
    ];

    if (result.canvas_id) {
      lines.push(
        canvasPointerLine(result.canvas_id, result.table_name ?? '', result.truncated),
        '',
      );
    } else if (result.truncated) {
      lines.push(noCanvasLine(PAYLOAD_NARROWING), '');
    }

    if (result.current_units) {
      lines.push(`**Current units:** ${formatUnits(result.current_units)}`);
    }
    if (result.hourly_units) lines.push(`**Hourly units:** ${formatUnits(result.hourly_units)}`);

    if (result.current) {
      // Its own section, and its own renderer: the block is one instant rather than a
      // series, and `interval` is its aggregation interval rather than a requested variable.
      lines.push('', '### Current conditions', formatCurrent(result.current));
    }

    if (result.hourly && result.hourly.length > 0) {
      // When truncated, result.hourly is the preview array — render all of it so
      // content[] matches structuredContent.hourly; the heading references
      // record_count (the full upstream total), not the preview length. "on canvas"
      // only when one exists — with canvas disabled nothing holds the omitted rows.
      lines.push(
        '',
        result.truncated
          ? `### Hourly air quality (preview — ${result.hourly.length} shown of ${result.record_count} total rows${result.canvas_id ? ' on canvas' : ''})`
          : `### Hourly air quality (${result.hourly.length} records)`,
      );
      for (const rec of result.hourly) lines.push(formatRecord(rec));
    }

    lines.push('', '_Weather data by Open-Meteo.com_');
    return [{ type: 'text', text: lines.join('\n') }];
  },
});

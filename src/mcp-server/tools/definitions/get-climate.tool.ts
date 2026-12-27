/**
 * @fileoverview Tool: openmeteo_get_climate — bias-corrected daily CMIP6 climate projections.
 * Covers 1950-01-01 to 2050-12-31 across up to seven high-resolution climate models.
 * Reshapes columnar response into per-date records. Multi-decade, multi-model pulls
 * spill to DataCanvas when canvas is enabled, and return a bounded preview with
 * truncated: true when it is not.
 * @module mcp-server/tools/definitions/get-climate
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { CanvasIdSchema } from '@cyanheads/mcp-ts-core/canvas';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { getCanvas } from '@/services/canvas-accessor.js';
import { getOpenMeteoService } from '@/services/open-meteo/open-meteo-service.js';
import { toUnitsMap } from '@/services/open-meteo/types.js';
import { CalendarDateSchema } from '../date-input.js';
import { elevationInput, elevationOutput } from '../elevation-input.js';
import { applyInstantOffsets } from '../instant-offsets.js';
import { CLIMATE_MODEL_LIST, CLIMATE_MODELS, DEFAULT_CLIMATE_MODEL } from '../model-catalog.js';
import { describeMoonlessRows } from '../moon-events.js';
import { cleanNames, delimiterOnlyError, nameList, noteOverFormerCap } from '../name-input.js';
import { readPolarDays, withBothSunEvents } from '../polar-days.js';
import { formatRecord, formatUnits, reshapeColumnar } from '../reshape-utils.js';
import {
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
import { undefinedUnitColumns } from '../variable-cadence.js';

/**
 * The inputs that shrink this tool's payload, named wherever a response has to tell the
 * caller how to ask for less: the upstream too-much-data rejection, and the no-canvas
 * preview notice on both response surfaces.
 */
const PAYLOAD_NARROWING =
  'a shorter start_date–end_date range, fewer daily_variables, or fewer models';

/** The variable half of the `invalid_variable` recovery; see {@link variableOrModelRecovery}. */
const VARIABLE_RECOVERY =
  'Check names against Open-Meteo Climate API docs. Common daily variables: temperature_2m_max, temperature_2m_min, temperature_2m_mean, precipitation_sum, rain_sum, snowfall_sum, wind_speed_10m_mean, wind_speed_10m_max, shortwave_radiation_sum, cloud_cover_mean.';

const DEFAULT_TIMEZONE = 'GMT';
const FORMER_VARIABLE_CAP = 50;
const FORMER_MODEL_CAP = 7;

export const openmeteoGetClimateTool = tool('openmeteo_get_climate', {
  description:
    'Long-range climate projections from bias-corrected daily CMIP6 models, covering ' +
    '1950-01-01 to 2050-12-31 at any coordinate. Answers "what will conditions look like ' +
    'through 2050?" — the future-projection counterpart to openmeteo_get_historical (the ' +
    `observed archive, what happened). Daily resolution only. Available models: ${CLIMATE_MODEL_LIST}. ` +
    'A model name outside that list is sent upstream rather than rejected here, so a model ' +
    'Open-Meteo adds later still works; if upstream rejects the request, the error names the ' +
    'offending model on its own rather than the whole requested list. ' +
    'With 2+ models each variable appears once per model with the model name as suffix ' +
    '(e.g. temperature_2m_max_CMCC_CM2_VHR4); a single or omitted model returns plain ' +
    'variable names. Not all models carry all variables — missing combinations return null. ' +
    'Multi-decade daily pulls across several models produce thousands of records and spill to a ' +
    'DataCanvas when canvas is enabled, returning canvas_id and table_name with truncated: true ' +
    '— inspect the staged columns with openmeteo_dataframe_describe, then query the full set ' +
    'with openmeteo_dataframe_query. Pass stage: true or an existing canvas_id to stage smaller ' +
    'inline-sized results on a canvas too (returning all rows with truncated: false alongside ' +
    'canvas_id and table_name). With canvas disabled, oversized results return a bounded preview instead.',
  annotations: { readOnlyHint: true, idempotentHint: true },

  errors: [
    {
      reason: 'date_out_of_range',
      code: JsonRpcErrorCode.ValidationError,
      when: 'start_date predates 1950-01-01 or end_date is after 2050-12-31.',
      recovery:
        'Keep start_date on or after 1950-01-01 and end_date on or before 2050-12-31 — the CMIP6 projection coverage. For observed history before 1950, use openmeteo_get_historical (the archive, from 1940).',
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
      when: 'daily_variables named no variable — omitted, empty, or holding only blank or whitespace-only entries.',
      recovery:
        'Provide daily_variables with at least one variable (e.g., ["temperature_2m_max", "precipitation_sum"]).',
      retryable: false,
    },
    {
      reason: 'invalid_variable',
      code: JsonRpcErrorCode.ValidationError,
      when: 'An unknown variable name or unsupported climate model was requested.',
      recovery: variableOrModelRecovery(VARIABLE_RECOVERY, CLIMATE_MODEL_LIST),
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
      recovery: `Narrow the request and retry: ${PAYLOAD_NARROWING}. Every requested name and model is valid and the dates are in range — the size of the request is what was rejected.`,
      retryable: false,
    },
    RATE_LIMITED_ERROR,
    UPSTREAM_UNAVAILABLE_ERROR,
    UPSTREAM_TIMEOUT_ERROR,
    UPSTREAM_REJECTED_ERROR,
    API_KEY_REJECTED_ERROR,
    PLAN_REQUIRED_ERROR,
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
        'Latitude in decimal degrees. Use openmeteo_search_locations to resolve a place name to coordinates.',
      ),
    longitude: z.number().min(-180).max(180).describe('Longitude in decimal degrees.'),
    elevation: elevationInput,
    start_date: CalendarDateSchema.describe(
      'Start date (YYYY-MM-DD, e.g., "2049-01-01"). CMIP6 projections cover 1950-01-01 to 2050-12-31.',
    ),
    end_date: CalendarDateSchema.describe(
      'End date (YYYY-MM-DD, inclusive, max 2050-12-31). Must be on or after start_date.',
    ),
    daily_variables: nameList(FORMER_VARIABLE_CAP).describe(
      'Daily climate variables to fetch (e.g., ["temperature_2m_max", "temperature_2m_min", "precipitation_sum", "wind_speed_10m_mean", "shortwave_radiation_sum"]). Required — the Climate API is daily-only.',
    ),
    models: nameList(FORMER_MODEL_CAP).describe(
      `CMIP6 models to include: ${CLIMATE_MODEL_LIST}. With 2+ models each variable column is suffixed with the model name (e.g. temperature_2m_max_MRI_AGCM3_2_S). Omit or leave blank to read ${DEFAULT_CLIMATE_MODEL} alone, with unsuffixed columns; one model is one projection, so the spread a projection needs comes from naming several. A name outside this list is sent upstream rather than rejected here.`,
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
        'Which grid cell answers the coordinate. Omitted, Open-Meteo picks a land cell, so a point offshore reads conditions on shore. Set "sea" for a point on the water so a water cell answers; keep the default for a point on land, which "sea" moves onto the water. "nearest" takes the closest cell, land or water. On this endpoint the response latitude and longitude can stay the same while the values change with this setting, so they do not show which cell answered.',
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
      .describe(
        'Grid latitude Open-Meteo reports for the request. It does not identify the cell whose values were returned: a different cell_selection can change the values while this stays the same',
      ),
    longitude: z
      .number()
      .describe(
        'Grid longitude Open-Meteo reports for the request — like latitude, it does not identify the cell whose values were returned',
      ),
    elevation: elevationOutput,
    timezone: z.string().describe('Resolved IANA timezone'),
    models: z
      .array(z.string())
      .describe(
        `Climate models the response was read from — the models parameter as sent, or ["${DEFAULT_CLIMATE_MODEL}"] when models was omitted or blank.`,
      ),
    date_range: z
      .object({
        start: z.string().describe('Actual start date of returned data'),
        end: z.string().describe('Actual end date of returned data'),
      })
      .describe('Date range of returned data'),
    record_count: z
      .number()
      .describe(
        'Total number of daily records — the full upstream total when truncated is true, not the length of the daily preview.',
      ),
    daily: z
      .array(z.record(z.string(), z.unknown()))
      .describe(
        'Per-day records with "time" (YYYY-MM-DD) + one key per requested variable — per-model suffixed keys when 2+ models were requested (e.g. temperature_2m_max_CMCC_CM2_VHR4). sunrise, sunset, moonrise, and moonset carry the UTC offset their instant observes in timezone, e.g. "2026-07-08T05:20-07:00". Null values mean the model does not carry that variable, except that a null moonrise or moonset means that event did not happen in the 24 hours that row covers. When truncated, contains only a preview — query canvas_id for the full dataset when one is present.',
      ),
    daily_units: z
      .record(z.string(), z.string())
      .optional()
      .describe(
        'Column → unit string for daily data (e.g., {"temperature_2m_max_CMCC_CM2_VHR4": "°C"}).',
      ),
    canvas_id: z
      .string()
      .optional()
      .describe(
        'DataCanvas token for the staged full dataset. Present when DataCanvas is enabled (CANVAS_PROVIDER_TYPE=duckdb) and either the response spilled (truncated: true) or staging was explicitly requested (stage: true or canvas_id) with daily rows to stage — absent otherwise. Pass to openmeteo_dataframe_describe to list the staged table and its per-model columns, then to openmeteo_dataframe_query to run SQL against it.',
      ),
    table_name: z
      .string()
      .optional()
      .describe(
        'DuckDB table name for the staged data — use as the FROM target in openmeteo_dataframe_query SQL; openmeteo_dataframe_describe lists its columns, which is the only way to learn the per-model suffixes this request produced. Present only alongside canvas_id.',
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
        'Everything this response needs to say beyond the data, composed into one advisory: when the response uses a positive UTC offset (utc_offset_seconds > 0), that each daily model value is labelled one day after its model date and that timezone: "GMT" keeps the original model dates; columns the endpoint returned with the unit "undefined" (a name it parsed but does not serve); recognized variables that came back null under a real unit, with the dates that do carry values — a variable null across the whole window is attributed to the selected model that returned it empty when another selected model returned values for it, and otherwise to the location, the window, or the selected models; the dates the sun stays up or stays down, on which sunrise and sunset are both 00:00 at the UTC offset Open-Meteo applied, not events, per model where models differ; the dates whose moonrise or moonset is null because that event did not happen in the 24 hours that row covers, from 00:00 at the UTC offset Open-Meteo applied, per model where models differ; that every sun and moon event is given at that one offset when this server cannot resolve the echoed time zone, or when its time-zone data gives that zone another offset at the moment Open-Meteo answered; and, when staged on a canvas (on spill or explicit stage / canvas_id), the canvas and table holding the full row set plus the two dataframe tools that read it — plus, when a truncated staged preview skipped leading rows without model data, the first shown date and skipped count — that the canvas_id supplied was unknown or expired, so the rows went to a new canvas without the old one’s tables; or, when an explicit inline stage could not run (DataCanvas disabled, or no daily rows) or a spilled result had DataCanvas disabled, why nothing was staged and how to proceed.',
      ),
  },

  enrichmentTrailer: { notice: { render: renderNotice } },

  async handler(args, ctx) {
    const input = {
      ...args,
      daily_variables: cleanNames(args.daily_variables),
      models: cleanNames(args.models),
    };
    /*
     * `input.models` is the caller's own choice; `models` is what the request sends and the
     * response echoes. The documented model goes out when the caller named none, but it is
     * not a selection: the invalid_variable hint and the coverage-gap attribution below keep
     * reading `input.models`, so an omitted call is never told to omit models or handed the
     * model list for a variable it misspelled.
     */
    const models = input.models ?? [DEFAULT_CLIMATE_MODEL];
    const dailyVariables = input.daily_variables;
    if (!dailyVariables) {
      throw ctx.fail(
        'no_variables_requested',
        'Provide daily_variables with at least one climate variable — blank or whitespace-only entries do not count.',
      );
    }

    const modelsErr = delimiterOnlyError('models', args.models, input.models);
    if (modelsErr) {
      throw ctx.fail('invalid_variable', modelsErr.message, {
        recovery: { hint: modelsErr.hint },
      });
    }

    if (input.end_date < input.start_date) {
      throw ctx.fail(
        'date_order_invalid',
        `end_date (${input.end_date}) is before start_date (${input.start_date}).`,
      );
    }

    if (input.start_date < '1950-01-01') {
      throw ctx.fail(
        'date_out_of_range',
        `start_date ${input.start_date} predates CMIP6 projection coverage (1950-01-01).`,
      );
    }

    if (input.end_date > '2050-12-31') {
      throw ctx.fail(
        'date_out_of_range',
        `end_date ${input.end_date} is after CMIP6 projection coverage (2050-12-31).`,
      );
    }

    const tz = resolveTimezoneInput(input.timezone, DEFAULT_TIMEZONE);
    if (!tz.ok) throw ctx.fail('invalid_timezone', tz.message);

    noteOverFormerCap(
      ctx,
      'openmeteo_get_climate',
      'daily_variables',
      dailyVariables,
      FORMER_VARIABLE_CAP,
    );
    noteOverFormerCap(ctx, 'openmeteo_get_climate', 'models', input.models, FORMER_MODEL_CAP);

    const { daily: upstreamDaily, addedSunEvent } = withBothSunEvents(dailyVariables);

    const service = getOpenMeteoService();
    const response = await service.getClimate(
      input.latitude,
      input.longitude,
      {
        elevation: input.elevation,
        start_date: input.start_date,
        end_date: input.end_date,
        daily: upstreamDaily,
        models,
        temperature_unit: input.temperature_unit,
        wind_speed_unit: input.wind_speed_unit,
        precipitation_unit: input.precipitation_unit,
        cell_selection: input.cell_selection,
        timezone: tz.timezone,
      },
      ctx,
    );

    if (response.error) {
      const reason = response.reason ?? '';
      if (isInvalidTimezoneReason(response.reason)) {
        throw ctx.fail(
          'invalid_timezone',
          frameInvalidTimezoneMessage(response.reason, DEFAULT_TIMEZONE),
        );
      }
      /*
       * Volume, not vocabulary: a 1950–2050 pull across every model is refused through
       * the same envelope an unknown name arrives in, and the unknown-name framing
       * would send the caller to check spelling that is already correct. Checked ahead
       * of the date branch so a future rewording mentioning a date cannot claim it.
       */
      if (isRequestTooLargeReason(reason)) {
        throw ctx.fail('request_too_large', frameRequestTooLargeMessage(reason, PAYLOAD_NARROWING));
      }
      if (isDateOutOfRangeReason(reason)) {
        throw ctx.fail('date_out_of_range', reason);
      }
      /*
       * The models array goes out with a literal comma, so upstream parses it as a list
       * and its rejection names only the offending model — a valid MRI_AGCM3_2_S sent
       * alongside a bad name is not echoed as a suspect. Reframing that message is all
       * this needs; reconstructing the offender from a local catalog would only re-derive
       * what upstream already stated, against a list that has to be refreshed to stay
       * correct. The same holds for a rejected variable name. When the caller named no
       * model, only the documented default went upstream and the rejected name is a
       * variable, so the hint drops the model list.
       */
      throw ctx.fail(
        'invalid_variable',
        frameInvalidVariableMessage(response.reason, 'variable or model'),
        input.models ? undefined : { recovery: { hint: VARIABLE_RECOVERY } },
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

    const dailyUnits = toUnitsMap(data.daily_units as Record<string, unknown> | undefined);

    // One notice, composed — ctx.enrich.notice is last-write-wins on a single key.
    const notice = composeNotice(ctx);
    notice.add(
      dailyDateShiftNotice(data.utc_offset_seconds, data.timezone, Object.keys(data.daily ?? {})),
    );

    /*
     * Backstop for a name the CMIP6 endpoint parses but does not serve: it shares the
     * forecast API's variable parser, so a name from another endpoint's vocabulary such
     * as river_discharge_max comes back as HTTP 200 with an all-null column whose unit
     * is the literal string "undefined". Only a name the parser cannot resolve at all
     * draws a 400.
     */
    const emptyColumns = undefinedUnitColumns(dailyUnits);
    if (emptyColumns.length > 0) {
      notice.add(
        `${emptyColumns.join(', ')} returned no data — Open-Meteo reported the unit as "undefined", which means the CMIP6 climate endpoint does not serve that name. Check it against the climate variable list (temperature_2m_max, temperature_2m_min, precipitation_sum, wind_speed_10m_max, …).`,
      );
    }

    /*
     * Temporal coverage, the case the check above cannot see: not all models carry all
     * variables, and the combination a model does not run comes back null under its
     * real unit rather than as an unserved name. The selection is what puts such a
     * column on its model — CMCC_CM2_VHR4 returns rain_sum empty beside an
     * MRI_AGCM3_2_S column with values — rather than on the location or the window.
     * The seven models are the whole set, so a call that named them all and got a
     * variable empty from each is not sent to try another.
     */
    const selection = {
      acceptedModels: CLIMATE_MODELS,
      defaultModel: DEFAULT_CLIMATE_MODEL,
      models: input.models,
      variables: dailyVariables,
    };
    notice.add(
      describeNullValues(
        { daily: data.daily, dailyUnits, utcOffsetSeconds: data.utc_offset_seconds },
        selection,
      ),
    );
    // Dates whose sunrise and sunset are day boundaries: the sun crosses no horizon on them.
    notice.add(describePolarDays(polarDays, input.models));
    // Rows with no moonrise or moonset, whose null is the answer rather than missing data.
    notice.add(describeMoonlessRows(data, input.models));
    // Sun and moon events left at the request-time offset, when this server cannot place them.
    notice.add(describeInstantOffsets(offsets));

    const dailyRecords = data.daily ? reshapeColumnar(data.daily) : [];
    const dateRange = {
      start: (dailyRecords[0]?.time as string) ?? input.start_date,
      end: (dailyRecords[dailyRecords.length - 1]?.time as string) ?? input.end_date,
    };

    // What the rows can take once the unit map and the notice are charged, so after the notice is composed.
    const { rowBudget } = inlineBudget({ noticeChars: notice.chars }, dailyUnits);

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
          elevation: data.elevation,
          timezone: data.timezone,
          models,
          date_range: dateRange,
          record_count: staged.rowCount,
          // The canvas preview budget, since every row is staged: the leading rows only.
          daily: boundedPreview(dailyRecords, CANVAS_PREVIEW_CHARS),
          daily_units: dailyUnits,
          canvas_id: staged.canvasId,
          table_name: staged.tableName,
          truncated: true,
        };
      }

      /*
       * No canvas (CANVAS_PROVIDER_TYPE=none): bound the preview anyway.
       * Falling through to the full inline return would report truncated: false on a
       * multi-decade, multi-model pull. The preview takes the whole row budget, not the
       * canvas preview's: here it is everything the caller gets.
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
        elevation: data.elevation,
        timezone: data.timezone,
        models,
        date_range: dateRange,
        record_count: dailyRecords.length,
        daily: boundedPreview(dailyRecords, rowBudget),
        daily_units: dailyUnits,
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
      elevation: data.elevation,
      timezone: data.timezone,
      models,
      date_range: dateRange,
      record_count: staged?.rowCount ?? dailyRecords.length,
      daily: dailyRecords,
      daily_units: dailyUnits,
      canvas_id: staged?.canvasId,
      table_name: staged?.tableName,
      truncated: false,
    };
  },

  format: (result) => {
    const lines = [
      '## Climate projections (CMIP6)',
      `**Location:** ${result.latitude}, ${result.longitude} | **Elevation:** ${result.elevation}m | **Timezone:** ${result.timezone}`,
      `**Models:** ${result.models.join(', ')}`,
      `**Date range:** ${result.date_range.start} → ${result.date_range.end} | **Records:** ${result.record_count} | **Truncated:** ${result.truncated}`,
    ];

    if (result.canvas_id) {
      lines.push(
        `\n${canvasPointerLine(result.canvas_id, result.table_name ?? '', result.truncated)}`,
      );
    } else if (result.truncated) {
      lines.push(`\n${noCanvasLine(PAYLOAD_NARROWING)}`);
    }

    if (result.daily_units) lines.push(`\n**Daily units:** ${formatUnits(result.daily_units)}`);

    if (result.daily.length > 0) {
      // When truncated, result.daily is the preview array — render all of it so
      // content[] matches structuredContent.daily; the heading references
      // record_count (the full upstream total), not the preview length. "on canvas"
      // only when one exists — with canvas disabled nothing holds the omitted rows.
      lines.push(
        '',
        result.truncated
          ? `### Daily projections (preview — ${result.daily.length} shown of ${result.record_count} total rows${result.canvas_id ? ' on canvas' : ''})`
          : `### Daily projections (${result.daily.length} records)`,
      );
      for (const rec of result.daily) lines.push(formatRecord(rec));
    }

    lines.push('', '_Weather data by Open-Meteo.com_');
    return [{ type: 'text', text: lines.join('\n') }];
  },
});

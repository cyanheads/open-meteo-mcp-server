/**
 * @fileoverview Tool: openmeteo_get_ensemble — probabilistic ensemble weather forecast.
 * Returns per-member hourly/daily time series from NWP ensemble models (up to 64 members,
 * up to 35 days ahead — most models end within 16, and the coverage notice names where a
 * model's data stops). `models` names one model or several; with several,
 * upstream ends every column in its model's name and silently leaves out a model with no
 * data at the coordinate, so the response says which models it carries, how many members
 * each returned, and which one it lost. Large multi-member pulls spill to DataCanvas when
 * canvas is enabled, and return a bounded preview with truncated: true when it is not.
 * @module mcp-server/tools/definitions/get-ensemble
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { CanvasIdSchema } from '@cyanheads/mcp-ts-core/canvas';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { getCanvas } from '@/services/canvas-accessor.js';
import { getOpenMeteoService } from '@/services/open-meteo/open-meteo-service.js';
import { toUnitsMap } from '@/services/open-meteo/types.js';
import { elevationInput, elevationOutput } from '../elevation-input.js';
import {
  describeWithheldEvapotranspiration,
  describeWithheldPreviewStart,
  maskEvapotranspiration,
  withFluxForEvapotranspiration,
  withheldSources,
} from '../evapotranspiration.js';
import { applyInstantOffsets } from '../instant-offsets.js';
import {
  countMembers,
  describeModelColumns,
  membersByModel,
  readColumn,
} from '../member-columns.js';
import {
  DEFAULT_ENSEMBLE_MODEL,
  ENSEMBLE_MEAN_MODEL_LIST,
  ENSEMBLE_MEAN_MODEL_NAMES,
  ENSEMBLE_MODEL_LIST,
  ENSEMBLE_MODEL_NAMES,
  ENSEMBLE_MODELS,
  ensembleMembers,
} from '../model-catalog.js';
import { describeMoonlessRows } from '../moon-events.js';
import { cleanNames, findDelimiterOnlyError, nameList, noteOverFormerCap } from '../name-input.js';
import { readPolarDays, withBothSunEvents } from '../polar-days.js';
import { maskPrecipitationHours, withPrecipitationSumForHours } from '../precip-hours.js';
import { formatRecord, formatUnits, reshapeColumnar } from '../reshape-utils.js';
import {
  byEnsembleVariable,
  composeNotice,
  describeDroppedModels,
  describeInstantOffsets,
  describeNullValues,
  describePolarDays,
  isEnsembleMeanModel,
  type ModelSelection,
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
  ENSEMBLE_CADENCE,
  findCadenceMismatches,
} from '../variable-cadence.js';

const DEFAULT_TIMEZONE = 'auto';
const FORMER_VARIABLE_CAP = 50;

/**
 * The models a cleaned `models` list names: a repeated name counts once — naming a model
 * twice still asks for one model. Falls back to the default model when none remain, since
 * the Ensemble API has no default of its own.
 */
function requestedModels(names: readonly string[] | undefined): string[] {
  return names ? [...new Set(names)] : [DEFAULT_ENSEMBLE_MODEL];
}

/**
 * The `models` lever for a response that has to tell the caller how to ask for less.
 * With several models it is fewer of them — each adds a full set of member columns. With
 * one it is a lighter model: the nearest smaller global model in the catalog and the
 * smallest one, ranked against the requested model's catalog member count — or, for a
 * model the catalog does not carry, against the members the response returned plus the
 * control run. Regional models are never offered, since one fails outside its domain.
 * Returns undefined when no global model is smaller, or the requested model's size is
 * unknown.
 */
function fewerMembersLever(
  models: readonly string[],
  memberCount: number | undefined,
): string | undefined {
  if (models.length > 1) return 'fewer models';
  const [model] = models;
  const members =
    (model === undefined ? undefined : ensembleMembers(model)) ??
    (memberCount === undefined ? undefined : memberCount + 1);
  if (members === undefined) return undefined;
  const smaller = ENSEMBLE_MODELS.filter((m) => !m.regional && m.members < members);
  if (smaller.length === 0) return undefined;
  const nearest = smaller.reduce((a, b) => (b.members > a.members ? b : a));
  const smallest = smaller.reduce((a, b) => (b.members < a.members ? b : a));
  const named =
    nearest === smallest
      ? `${nearest.name} has ${nearest.members}`
      : `${nearest.name} has ${nearest.members}, ${smallest.name} ${smallest.members}`;
  return `a models value with fewer members (${named})`;
}

/**
 * The inputs that shrink this tool's payload, named wherever a response has to tell the
 * caller how to ask for less: the upstream too-much-data rejection, and the no-canvas
 * preview notice on both response surfaces.
 */
function payloadNarrowing(modelsLever: string | undefined): string {
  return modelsLever
    ? `fewer forecast_days / past_days, fewer hourly_variables / daily_variables, or ${modelsLever}`
    : 'fewer forecast_days / past_days, or fewer hourly_variables / daily_variables';
}

const PERCENTILE_SUFFIXES = ['_p10', '_p25', '_p50', '_p75', '_p90'] as const;

const isSpreadVariable = (variable: string): boolean =>
  variable.length > '_spread'.length && variable.endsWith('_spread');

const isPercentileVariable = (variable: string): boolean =>
  PERCENTILE_SUFFIXES.some(
    (suffix) => variable.length > suffix.length && variable.endsWith(suffix),
  );

/**
 * The notice for the columns upstream reported with the unit `"undefined"`, read from the
 * response's unit maps: each variable named once however many members carry it, with the
 * model that does not serve it — the model its columns end in when several answered, the
 * requested model when there was one, and otherwise whichever of the requested models
 * upstream left in the response. `undefined` when there are none.
 *
 * The unit can be one model's: a name can come back as data under one requested model
 * and "undefined" under another. A name from another endpoint's family is "undefined" on
 * every model (hourly=pm2_5 on ecmwf_ifs025_ensemble and ncep_gefs025 alike), so another
 * model is offered only where this response shows one serving the name — another
 * requested model's columns for it under a real unit, with values the response does not
 * withhold as wrong — or where the name carries an ensemble-mean suffix (`_spread`,
 * `_p10`–`_p90`) that another ensemble mean model serves. Every other unserved name is
 * sent to the tool that serves its kind. A name sent under the wrong cadence draws HTTP
 * 400 instead.
 */
function describeUnserved(
  { models = [], withheld }: ModelSelection,
  ...unitMaps: (Record<string, string> | undefined)[]
): string | undefined {
  /** Model → the variables its columns carry under the unit "undefined". */
  const unserved = new Map<string | undefined, Set<string>>();
  /** Variable → the requested models whose columns for it carry a real unit. */
  const served = new Map<string, Set<string>>();
  /** Models whose response columns carry `_memberNN` suffixes (absent for mean models). */
  const hasMembers = new Set<string | undefined>();
  for (const units of unitMaps) {
    for (const [column, unit] of Object.entries(units ?? {})) {
      if (column === 'time') continue;
      const { member, model, variable } = readColumn(column, models);
      if (member !== undefined) hasMembers.add(model);
      if (unit === 'undefined') {
        unserved.set(model, (unserved.get(model) ?? new Set<string>()).add(variable));
      } else if (model !== undefined) {
        served.set(variable, (served.get(variable) ?? new Set<string>()).add(model));
      }
    }
  }
  if (unserved.size === 0) return;

  const answered =
    models.length > 1 ? `the one of ${models.join(', ')} that answered` : models.join(', ');
  const sentences = [...unserved].map(([model, variables]) => {
    const where = hasMembers.has(model)
      ? ` on any member${model === undefined ? '' : ` of ${model}`}`
      : model === undefined
        ? ''
        : ` from ${model}`;
    return `${[...variables].join(', ')} returned no data${where} — Open-Meteo reported the unit as "undefined", which means ${model ?? answered} does not serve ${variables.size === 1 ? 'that name' : 'those names'}.`;
  });

  const names = [...new Set([...unserved.values()].flatMap((set) => [...set]))];
  for (const variable of names) {
    const servers = [...(served.get(variable) ?? [])].filter(
      (model) => !withheld?.get(variable)?.has(model),
    );
    if (servers.length === 0) continue;
    const from = servers.length === 1 ? servers[0] : `one of ${servers.join(', ')}`;
    sentences.push(`Read ${variable} from ${from}.`);
  }
  const spreadRouted: string[] = [];
  const percentileRouted: string[] = [];
  const otherRouted: string[] = [];
  for (const variable of names) {
    if (served.has(variable)) continue;
    if (isSpreadVariable(variable)) spreadRouted.push(variable);
    else if (isPercentileVariable(variable)) percentileRouted.push(variable);
    else otherRouted.push(variable);
  }
  if (spreadRouted.length > 0) {
    const target = models.some(isEnsembleMeanModel)
      ? 'another ensemble mean model'
      : 'an ensemble mean model';
    sentences.push(
      `Request ${spreadRouted.join(', ')} from ${target} (google_weathernext3_ensemble_mean lacks precipitation_spread — use precipitation_p10–_p90 there), or drop ${spreadRouted.length === 1 ? 'it' : 'them'}.`,
    );
  }
  if (percentileRouted.length > 0) {
    sentences.push(
      models.includes('google_weathernext3_ensemble_mean')
        ? `Drop ${percentileRouted.join(', ')} — google_weathernext3_ensemble_mean is the only ensemble mean model serving _p10–_p90 percentiles and does not carry ${percentileRouted.length === 1 ? 'it' : 'them'}.`
        : `Request ${percentileRouted.join(', ')} from google_weathernext3_ensemble_mean (the only ensemble mean model serving _p10–_p90 percentiles), or drop ${percentileRouted.length === 1 ? 'it' : 'them'}.`,
    );
  }
  if (otherRouted.length > 0) {
    sentences.push(
      `Request ${otherRouted.join(', ')} from the tool that serves that kind of variable — air-quality variables (pm2_5, …) from openmeteo_get_air_quality, marine variables (wave_height, …) from openmeteo_get_marine — or drop ${otherRouted.length === 1 ? 'it' : 'them'}.`,
    );
  }
  return sentences.join(' ');
}

export const openmeteoGetEnsembleTool = tool('openmeteo_get_ensemble', {
  description: `Probabilistic ensemble weather forecast — up to 64 ensemble members or single-column ensemble mean models, up to 35 days ahead with optional past_days (0–92). Most models end within 16 days; a model's columns are null past its horizon, and the response notice names where its data ends. Per-member models return each member as a separate column named with a member suffix (e.g. temperature_2m_member01, temperature_2m_member02); use the spread across members to compute exceedance probabilities for arbitrary thresholds and build decision thresholds. Ensemble mean models return one column per variable with no individual members (member_count is omitted when only mean models are requested), avoiding large member fan-outs for uncertainty summaries: in hourly_variables, append _spread (standard deviation; temperature spreads stay in K even under temperature_unit: "fahrenheit") on mean models, or _p10, _p25, _p50, _p75, _p90 on google_weathernext3_ensemble_mean only (google_weathernext3_ensemble_mean has no precipitation_spread — it returns unit "undefined" and nulls; use precipitation_p10–_p90 instead). Plain daily_variables (e.g. temperature_2m_max, precipitation_sum) work on mean models without suffixes; suffixed daily names are rejected upstream. Fixed percentiles cannot give exceedance probabilities for an arbitrary threshold — those still require per-member models. Per-member models: ${ENSEMBLE_MODEL_LIST}. Ensemble mean models (one column per variable, no members): ${ENSEMBLE_MEAN_MODEL_LIST}. Omit models to use ${DEFAULT_ENSEMBLE_MODEL}. Name several models to compare them in one call: every column then also ends in its model's name (temperature_2m_member01_ncep_gefs025), and the notice gives each model's member count. A regional model returns no data outside the area it covers. Requested alone, that comes back as an input error naming the coverage gap, not a transient failure, so pick a global model or move the coordinate inside the region rather than retrying; requested beside a model that covers the coordinate, it is left out of the response and the notice says so. A model name this list does not carry is still sent upstream, so a newly added one keeps working. Large multi-member, multi-day pulls produce thousands of records and spill to a DataCanvas when canvas is enabled, returning canvas_id and table_name with truncated: true — inspect the staged columns with openmeteo_dataframe_describe, then query the full set with openmeteo_dataframe_query. Pass stage: true or an existing canvas_id to stage smaller inline-sized results on a canvas too (returning all rows with truncated: false alongside canvas_id and table_name). With canvas disabled, oversized results return a bounded preview instead. At least one of hourly_variables or daily_variables is required.`,
  annotations: { readOnlyHint: true, idempotentHint: true },

  errors: [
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
      when: 'An unknown variable name or unsupported model was requested.',
      recovery: variableOrModelRecovery(
        'Check the variable name against Open-Meteo ensemble docs. Common hourly: temperature_2m, precipitation, wind_speed_10m (on mean models, append _spread — or _p10/_p25/_p50/_p75/_p90 on google_weathernext3_ensemble_mean — in hourly_variables only). Common daily: temperature_2m_max, temperature_2m_min, precipitation_sum (plain names only; suffixed daily names are rejected).',
        `${ENSEMBLE_MODEL_NAMES}, ${ENSEMBLE_MEAN_MODEL_NAMES}`,
      ),
      retryable: false,
    },
    {
      reason: 'variable_wrong_cadence',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A variable sat in the cadence field the ensemble API does not serve it under — for example precipitation_sum in hourly_variables, or precipitation in daily_variables — caught before the request is sent.',
      recovery:
        'Move each variable the message names to the field the message names, or drop it — hourly_variables and daily_variables take separate ensemble variable sets, and the message lists the same-cadence alternatives when the endpoint publishes any.',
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
      recovery:
        'Narrow the request and retry: fewer forecast_days / past_days, fewer hourly_variables / daily_variables, fewer models when several were requested, or, with one model, a models value with fewer members where the message names one. Every requested name and model is valid — the size of the request is what was rejected.',
      retryable: false,
    },
    coverageGapContract('ensemble'),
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
    hourly_variables: nameList(FORMER_VARIABLE_CAP).describe(
      'Hourly variables to fetch across all ensemble members (e.g., ["temperature_2m", "precipitation", "wind_speed_10m"]). On per-member models, each variable appears as temperature_2m_member01, temperature_2m_member02, … in the output. On ensemble mean models, each variable returns one column without member suffixes, and hourly_variables also accepts _spread (standard deviation; temperature spreads stay in K even under temperature_unit: "fahrenheit") on mean models plus _p10, _p25, _p50, _p75, _p90 on google_weathernext3_ensemble_mean only (google_weathernext3_ensemble_mean has no precipitation_spread — it returns unit "undefined" and nulls; use precipitation_p10–_p90 instead). Fixed percentiles cannot give exceedance odds for an arbitrary threshold — use a per-member model for threshold exceedance probabilities. Hourly names only — a daily-only aggregate such as precipitation_sum or wind_speed_10m_max belongs in daily_variables and is rejected here; temperature_2m_max and temperature_2m_min are an exception, published here as 3-hourly aggregations as well as daily. At least one of hourly_variables or daily_variables required.',
    ),
    daily_variables: nameList(FORMER_VARIABLE_CAP).describe(
      'Daily variables to fetch across all ensemble members (e.g., ["temperature_2m_max", "temperature_2m_min", "precipitation_sum"]). On per-member models, each variable appears as temperature_2m_max_member01, … Plain daily variables also work on ensemble mean models as single columns without suffixes — _spread and _p10–_p90 suffixes are hourly only and are rejected upstream in daily_variables. Daily names only — an hourly name such as precipitation or temperature_2m belongs in hourly_variables and is rejected here; for a daily summary use its published aggregate (precipitation_sum, temperature_2m_max). moonrise, moonset, and moon_phase are daily names too; moon_phase runs from 0 to 1, where 0 and 1 are the new moon, 0.25 first quarter, 0.5 full, and 0.75 last quarter. At least one of hourly_variables or daily_variables required.',
    ),
    models: nameList().describe(
      `Ensemble models to use. Per-member models (member counts include the control run): ${ENSEMBLE_MODEL_LIST}. Ensemble mean models (one column per variable, no individual members): ${ENSEMBLE_MEAN_MODEL_LIST}. Omit or leave empty to use ${DEFAULT_ENSEMBLE_MODEL}. Name several (e.g. ["ecmwf_ifs025_ensemble", "ncep_gefs025"]) to compare them in one call: every column then ends in its model's name, and a regional model with no data at the coordinate is left out of the response, which the notice reports — when no named model covers the coordinate, the call fails as a coverage gap. Blank names are dropped and a repeated name counts once. A name outside this list is sent upstream rather than rejected here, so a model Open-Meteo adds later still works.`,
    ),
    forecast_days: z
      .number()
      .int()
      .min(1)
      .max(35)
      .default(7)
      .describe(
        "Forecast horizon in days (1–35). Default 7. Most ensemble models end within 16 days; past a model's horizon its columns come back null and the response notice names where its data ends.",
      ),
    past_days: z
      .number()
      .int()
      .min(0)
      .max(92)
      .default(0)
      .describe('Include this many days of past ensemble data before today (0–92). Default 0.'),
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
      .describe(
        'IANA timezone (e.g., "America/Los_Angeles") or "auto" to use the location\'s local timezone. Default "auto".',
      ),
    canvas_id: CanvasIdSchema.optional().describe(
      'DataCanvas token to stage this response onto. When supplied, stages the full hourly/daily rows onto that canvas at any size — both when a wide member fan-out spills (truncated: true) and when a smaller pull fits inline (truncated: false), so multiple queries can be joined or analyzed in SQL via openmeteo_dataframe_query. Omit to create a fresh canvas when a result spills or stage: true is set. An unknown or expired canvas_id gets a fresh canvas too, and the notice says so.',
    ),
    stage: z
      .boolean()
      .default(false)
      .describe(
        'Stage the full hourly/daily rows on a DataCanvas even when the response fits inline (truncated: false), so you can compute exceedance counts or spreads in SQL with openmeteo_dataframe_query. Pass canvas_id alongside it to add a table to an existing canvas, or omit canvas_id to create a fresh one. Ignored when DataCanvas is disabled — the notice says so. Default false.',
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
    model: z
      .string()
      .describe(
        `Ensemble model requested — the names in models with blank ones and repeats removed, or ${DEFAULT_ENSEMBLE_MODEL} when models was omitted or blank. Several models are listed comma-joined in the order sent; when the response left one out, the notice says so.`,
      ),
    member_count: z
      .number()
      .optional()
      .describe(
        'Number of distinct perturbed ensemble members in the response, counted from the _memberNN in the column names; with several models, the sum across them, and the notice gives each model its own count. A control-run column, the one without _memberNN, is not counted. Absent when no column carries individual members (such as ensemble mean models alone).',
      ),
    hourly: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe(
        'Per-hour records with "time" (ISO 8601 with the UTC offset that instant observes in timezone, e.g. "2024-03-10T03:00-07:00"; "+00:00" for GMT) + per-member columns for each requested variable (e.g., temperature_2m_member01, temperature_2m_member02). With several models each column also ends in its model\'s name (temperature_2m_ncep_gefs025, temperature_2m_member01_ncep_gefs025). Absent when only daily_variables were requested. When truncated, contains a preview only — query canvas_id for the full dataset when one is present.',
      ),
    daily: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe(
        'Per-day records with "time" (YYYY-MM-DD) + per-member columns (e.g., temperature_2m_max_member01). With several models each column also ends in its model\'s name (temperature_2m_max_member01_ncep_gefs025). sunrise, sunset, moonrise, and moonset come once per model rather than per member, each with the UTC offset its instant observes; a null moonrise or moonset means that event did not happen in the 24 hours that row covers. Absent when only hourly_variables were requested. When truncated, contains a preview only — query canvas_id for the full dataset when one is present.',
      ),
    hourly_units: z
      .record(z.string(), z.string())
      .optional()
      .describe(
        'Variable → unit string for hourly data (e.g., {"temperature_2m_member01": "°C"}). Absent when no hourly_variables were requested.',
      ),
    daily_units: z
      .record(z.string(), z.string())
      .optional()
      .describe(
        'Variable → unit string for daily data. Absent when no daily_variables were requested.',
      ),
    record_count: z
      .number()
      .describe(
        'Total number of records (hourly + daily rows) — the full upstream total when truncated is true, not the combined length of the hourly and daily previews.',
      ),
    canvas_id: z
      .string()
      .optional()
      .describe(
        'DataCanvas token for the staged full dataset. Present when DataCanvas is enabled (CANVAS_PROVIDER_TYPE=duckdb) and either the response spilled (truncated: true) or staging was explicitly requested (stage: true or canvas_id) with rows to stage — absent otherwise. Pass to openmeteo_dataframe_describe to list the staged table and its per-member columns, then to openmeteo_dataframe_query to run SQL against it.',
      ),
    table_name: z
      .string()
      .optional()
      .describe(
        'DuckDB table name for the staged data — use as the FROM target in openmeteo_dataframe_query SQL; openmeteo_dataframe_describe lists its columns, which is the only way to learn the per-member suffixes this request produced. Present only alongside canvas_id.',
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
        'Everything this response needs to say beyond the data, composed into one advisory: with several models, how the columns are named and how many members each model returned, and any requested model the response left out; variables the endpoint returned with the unit "undefined" (a name the selected model does not carry, with ensemble-mean hints for _spread and _p10–_p90 suffixes); recognized variables whose requested window runs past the model\'s horizon, with the timestamps that do carry values, per model when several answered; a selected model Open-Meteo lists as discontinued, with that date, when its nulls run past its last data; evapotranspiration values withheld as null because Open-Meteo reads NCEP models’ latent heat flux with the wrong sign, with how many and what to read instead, or left in place with a condensation caveat on named NCEP models; the plane Open-Meteo filled in for a requested global_tilted_irradiance or global_tilted_irradiance_instant (a horizontal surface when tilt was omitted, a south-facing panel when tilt was set without azimuth); the dates the sun stays up or stays down, on which daily sunrise and sunset are both 00:00 at utc_offset_seconds rather than events, per model where models differ; the dates whose moonrise or moonset is null because that event did not happen in the 24 hours that row covers, from 00:00 at utc_offset_seconds, per model where models differ; the daily dates whose aggregates do not run midnight to midnight local time, because Open-Meteo bounds every daily row at utc_offset_seconds and those dates observe another offset; that every time is given at utc_offset_seconds when this server cannot resolve the echoed time zone, or when its time-zone data gives that zone another offset at the moment Open-Meteo answered; and, when staged on a canvas (on spill or explicit stage / canvas_id), the canvas and table holding the full row set plus the two dataframe tools that read it — plus, when a truncated staged preview skipped leading rows without model data, the first shown timestamp and skipped count — that the canvas_id supplied was unknown or expired, so the rows went to a new canvas without the old one’s tables; or, when an explicit inline stage could not run (DataCanvas disabled, or no hourly/daily rows) or a spilled result had DataCanvas disabled, why nothing was staged and how to proceed.',
      ),
  },

  enrichmentTrailer: { notice: { render: renderNotice } },

  async handler(args, ctx) {
    const cleanedModels = cleanNames(args.models);
    const input = {
      ...args,
      hourly_variables: cleanNames(args.hourly_variables),
      daily_variables: cleanNames(args.daily_variables),
      models: requestedModels(cleanedModels),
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
      { field: 'models', raw: args.models, cleaned: cleanedModels },
    ]);
    if (delimiterErr) {
      throw ctx.fail('invalid_variable', delimiterErr.message, {
        recovery: { hint: delimiterErr.hint },
      });
    }

    /*
     * Reject a confident misplacement before the call. Upstream rejects a wrong-bucket
     * name as an unknown one: it names the value but not the field it belongs in, and
     * has no notion of a same-cadence alternative. The ensemble catalog is its own: this endpoint
     * publishes temperature_2m_max under both cadences, and a name in both is never
     * reported. Unknown names are not misplacements and go upstream untouched.
     */
    const mismatches = findCadenceMismatches(
      ENSEMBLE_CADENCE,
      input.hourly_variables,
      input.daily_variables,
    );
    if (mismatches.length > 0) {
      throw ctx.fail('variable_wrong_cadence', describeCadenceMismatches(mismatches));
    }

    const tz = resolveTimezoneInput(input.timezone, DEFAULT_TIMEZONE);
    if (!tz.ok) throw ctx.fail('invalid_timezone', tz.message);

    noteOverFormerCap(
      ctx,
      'openmeteo_get_ensemble',
      'hourly_variables',
      input.hourly_variables,
      FORMER_VARIABLE_CAP,
    );
    noteOverFormerCap(
      ctx,
      'openmeteo_get_ensemble',
      'daily_variables',
      input.daily_variables,
      FORMER_VARIABLE_CAP,
    );

    const { daily: dailyWithSum, addedSum } = withPrecipitationSumForHours(input.daily_variables);
    const { daily: upstreamDaily, addedSunEvent } = withBothSunEvents(dailyWithSum);
    const upstreamHourly = withFluxForEvapotranspiration(input.hourly_variables);

    const service = getOpenMeteoService();
    const response = await service.getEnsemble(
      input.latitude,
      input.longitude,
      {
        elevation: input.elevation,
        hourly: upstreamHourly.variables,
        daily: upstreamDaily,
        models: input.models,
        forecast_days: input.forecast_days,
        past_days: input.past_days,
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
            payloadNarrowing(fewerMembersLever(input.models, undefined)),
          ),
        );
      }
      throw ctx.fail(
        'invalid_variable',
        frameInvalidVariableMessage(response.reason, 'variable or model'),
      );
    }

    /*
     * Upstream renders every timestamp at the request-time offset; give each instant its
     * own before anything reads the blocks, so the notices, the inline budget, the
     * records, and the staged rows all carry the same strings. Member and model columns
     * share the block's one time, so a 51-member fan-out converts one column. Polar dates
     * are read off upstream's own strings first, where the sun event added for that is
     * dropped. Mask precipitation_hours against precipitation_sum and evapotranspiration
     * against latent_heat_flux right after, before inlineBudget, membersByModel, notices,
     * reshaping, or staging read the blocks or their units. `covered` still holds the
     * evapotranspiration withheld for its sign, and only the coverage notice reads it.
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

    const variables = [...(input.hourly_variables ?? []), ...(input.daily_variables ?? [])];

    /*
     * The API envelope has no top-level model/member metadata: echo the requested
     * models (the default when models was omitted) and derive the member counts from the
     * per-member column names.
     */
    const model = input.models.join(',');
    const members = membersByModel(input.models, data.hourly, data.daily);
    const memberCount = countMembers(members);
    const modelsLever = fewerMembersLever(input.models, memberCount);

    /*
     * Several models: upstream answers with every column ending in its model's name and
     * no field saying which models answered, leaving out — with HTTP 200 and no word —
     * a model that has no data at the coordinate. Name the column scheme and each model's
     * members, then whichever model the response lost; when only one is left its columns
     * carry plain names, and the dropped-model sentence says they cannot be attributed.
     */
    const selection: ModelSelection = {
      defaultModel: DEFAULT_ENSEMBLE_MODEL,
      models: input.models,
      variables,
      withheld: withheldSources(withheld),
      ...(input.models.length === 1 && { unattributed: true }),
    };
    notice.add(describeModelColumns(members, input.models, data.hourly, data.daily));
    notice.add(describeDroppedModels(selection, data.hourly, data.daily));

    /*
     * Backstop for a name the catalog does not carry, and for one it does that the
     * chosen model does not run: the ensemble endpoint answers both with HTTP 200 and
     * an all-null column per member whose unit is the literal string "undefined" — as
     * ncep_gefs025 answers hourly=pm2_5. This is a notice rather than a failure: the name
     * may be valid and simply unavailable from the selected model.
     */
    notice.add(describeUnserved(selection, hourlyUnits, dailyUnits));

    /*
     * Temporal coverage, the case the check above cannot see: a model whose horizon is
     * shorter than forecast_days fills the remainder with nulls under a real unit —
     * ncep_gefs025 serves about ten days and returns °C nulls for the rest of a
     * sixteen-day window. Members are grouped back to the variable that was asked for,
     * per model when several answered, so a 51-member fan-out reports one gap rather than
     * fifty-one; with several models an empty variable is also put on the model it
     * belongs to, and with any number a model Open-Meteo has discontinued is named.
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
        byEnsembleVariable,
      ),
    );

    // The nulls that are not missing data: evapotranspiration derived with the wrong sign.
    notice.add(describeWithheldEvapotranspiration(withheld, input.models));

    /*
     * Every member's global_tilted_irradiance is computed for the same plane, so the
     * requested names decide this, never the member or model suffixes.
     */
    notice.add(tiltNotice(input, input.hourly_variables));

    /*
     * Dates whose sunrise and sunset are day boundaries: the sun crosses no horizon on
     * them. Upstream returns one pair of columns per model, never one per member.
     */
    notice.add(describePolarDays(polarDays, input.models));
    // Rows with no moonrise or moonset, whose null is the answer rather than missing data.
    notice.add(describeMoonlessRows(data, input.models));

    // Daily aggregates upstream bounded at the request-time offset, not local midnight.
    notice.add(describeInstantOffsets(offsets));

    const hourlyRecords = data.hourly ? reshapeColumnar(data.hourly) : undefined;
    const dailyRecords = data.daily ? reshapeColumnar(data.daily) : undefined;
    const allRecords = [...(hourlyRecords ?? []), ...(dailyRecords ?? [])];

    // What the rows can take once the unit maps and the notice are charged, so after the notice is composed.
    const { rowBudget } = inlineBudget({ noticeChars: notice.chars }, hourlyUnits, dailyUnits);

    // DataCanvas spillover for payloads too large to return inline
    if (exceedsInlineBudget(allRecords, rowBudget)) {
      const canvas = getCanvas();
      if (canvas) {
        // Stage the full chronological set — spillover preserves source order on the
        // canvas. The inline preview is selected separately below (see #14).
        const staged = await stageOnCanvas({
          canvas,
          canvasId: input.canvas_id,
          ctx,
          notice,
          records: allRecords,
        });

        /*
         * Inline preview: one budget divided between the cadences, the same bound the
         * other three two-cadence tools apply — measuring each cadence against the whole
         * budget let a two-cadence ensemble response carry twice the inline ceiling of
         * every other tool, on the widest payload the server serves. Each cadence still
         * favors rows with data, which past_days responses need: they lead with all-null
         * placeholder rows the models don't hindcast, so a raw chronological head can be
         * entirely null. The canvas holds every row in chronological order regardless, so
         * the budget is the canvas preview's, not the row budget that decided the spill:
         * the preview only has to show the columns and the leading rows.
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
          model,
          member_count: memberCount,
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
       * multi-megabyte member fan-out. Same per-cadence preview selection the canvas
       * branch uses, but against the whole row budget: here the preview is everything
       * the caller gets.
       *
       * The full disclosure is composed into `notice`, for the reason the canvas pointer
       * is: a structuredContent-only client reads one surface, and on this branch the
       * omitted rows are behind no canvas at all. The notice trailer carries it into
       * content[] as well, so format() renders only the short line.
       */
      notice.add(noCanvasNotice(payloadNarrowing(modelsLever)));
      const preview = boundedPreviewByCadence(hourlyRecords, dailyRecords, rowBudget);
      notice.add(describeWithheldPreviewStart(withheld, hourlyRecords, preview.hourly));
      return {
        latitude: data.latitude,
        longitude: data.longitude,
        elevation: data.elevation,
        timezone: data.timezone,
        utc_offset_seconds: data.utc_offset_seconds,
        model,
        member_count: memberCount,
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
      model,
      member_count: memberCount,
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
    const models = result.model.split(',');
    const modelLine = `**${models.length > 1 ? 'Models' : 'Model'}:** ${result.model}`;
    const lines = [
      '## Ensemble weather forecast',
      `**Location:** ${result.latitude}, ${result.longitude} | **Elevation:** ${result.elevation}m | **Timezone:** ${result.timezone} | **utc_offset_seconds:** ${result.utc_offset_seconds}`,
      result.member_count === undefined
        ? modelLine
        : `${modelLine} | **Members:** ${result.member_count}`,
      `**Records:** ${result.record_count} | **Truncated:** ${result.truncated}`,
    ];

    if (result.canvas_id) {
      lines.push(
        `\n${canvasPointerLine(result.canvas_id, result.table_name ?? '', result.truncated)}`,
      );
    } else if (result.truncated) {
      lines.push(
        `\n${noCanvasLine(payloadNarrowing(fewerMembersLever(models, result.member_count)))}`,
      );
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
          ? `### Daily ensemble summary (preview — ${result.daily.length} shown of ${totalRows})`
          : `### Daily ensemble summary (${result.daily.length} records)`,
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
          ? `### Hourly ensemble (preview — ${result.hourly.length} shown of ${totalRows})`
          : `### Hourly ensemble (${result.hourly.length} records)`,
      );
      for (const rec of result.hourly) lines.push(formatRecord(rec));
    }

    lines.push('', '_Weather data by Open-Meteo.com_');
    return [{ type: 'text', text: lines.join('\n') }];
  },
});

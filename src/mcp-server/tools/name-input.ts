/**
 * @fileoverview Shared input handling for the variable- and model-name lists of the
 * eight weather tools. {@link nameList} is the schema of every list field: it also takes
 * the names as one comma-joined string, Open-Meteo's own list format, and leaves item
 * counts uncapped while `OPENMETEO_CLAMP_LIMITS` is on (default) while preserving the
 * legacy advertised `maxItems` and raw element-count cap when `OPENMETEO_CLAMP_LIMITS=false`.
 * Open-Meteo reads every comma in a list value as a separator, answers a blank name with a
 * timestamp-only success, and rejects a padded one under a message that prints it as a
 * valid-looking name. So each handler runs its lists through {@link cleanNames} before its
 * cadence check, its other guards, and the upstream request: an element holding a comma
 * becomes the names it joins, every name is trimmed, and blank ones are dropped. A blank
 * or empty list reads as not provided, whereas a nonblank list containing only commas and
 * whitespace is flagged by {@link findDelimiterOnlyError} so a malformed `models` or
 * secondary variable list is rejected instead of silently applying a default or dropping a
 * cadence. {@link noteOverFormerCap} logs and counts cleaned lists exceeding their former
 * cap. Names are not checked against any allowlist here.
 * @module mcp-server/tools/name-input
 */

import { type Context, z } from '@cyanheads/mcp-ts-core';
import { createCounter } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';

/** Canonical name-list field names across the eight weather tools. */
export type NameListField =
  | 'current_variables'
  | 'hourly_variables'
  | 'minutely_15_variables'
  | 'daily_variables'
  | 'monthly_variables'
  | 'weekly_variables'
  | 'models';

/** Weather tool names that wrap variable or model lists with {@link nameList}. */
export type WeatherToolName =
  | 'openmeteo_get_forecast'
  | 'openmeteo_get_historical'
  | 'openmeteo_get_marine'
  | 'openmeteo_get_air_quality'
  | 'openmeteo_get_ensemble'
  | 'openmeteo_get_flood'
  | 'openmeteo_get_climate'
  | 'openmeteo_get_seasonal';

/** Calls whose cleaned variable or `models` list exceeded its former item cap. */
const nameListOverFormerCap = createCounter(
  'openmeteo.weather.name_list_over_former_cap',
  'Weather tool calls with a cleaned variable or model list exceeding its former item cap',
  '{calls}',
);

/** Matches any character other than whitespace and commas (linear, non-backtracking). */
const HAS_NAME_CHAR = /[^\s,]/;

/**
 * Splits a comma-joined string into its names. A string opening with `[` or `{` is left
 * whole for the framework's JSON-string repair, and an array passes through unchanged.
 * A nonblank string holding only commas and whitespace (`","`, `",,,"`, `" , "`) is kept
 * unsplit as a single element so the handler can tell it apart from a blank string (`""`,
 * `" "`) and reject it instead of applying a default or dropping a cadence.
 */
function splitJoinedNames(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const head = value.trimStart()[0];
  if (head === '[' || head === '{') return value;
  if (head !== undefined && !HAS_NAME_CHAR.test(value)) return [value];
  return value.split(',');
}

/**
 * The rejection for a value that is neither a list nor a joined string. A field behind
 * `z.preprocess()` gets no framework-written "Send … as an array" hint, so the message
 * carries the remedy itself.
 */
function notANameList(value: unknown): string {
  if (typeof value === 'string') {
    return 'Send an array of names; this string is not a well-formed JSON array.';
  }
  return `Send an array of names, not ${typeof value === 'object' ? 'an object' : `a ${typeof value}`}.`;
}

/**
 * An optional list of variable or model names, also accepted as one comma-joined string.
 * While `OPENMETEO_CLAMP_LIMITS` is on (default), no item cap is advertised or enforced;
 * when `OPENMETEO_CLAMP_LIMITS=false` and `maxNames` is given, the schema lazily advertises
 * `maxItems: maxNames` and enforces the legacy raw element-count cap (never reading config
 * at module import). `tools/list` emits only the inner schema of a preprocess, so the
 * string form is accepted without being offered. Put the field's `.describe()` on the
 * result. {@link cleanNames} splits comma-joined elements and drops blank names.
 */
export function nameList(maxNames?: number) {
  const base = z.array(z.string(), {
    error: (issue) => (issue.code === 'invalid_type' ? notANameList(issue.input) : undefined),
  });
  const list =
    maxNames === undefined
      ? base
      : base
          .check((ctx) => {
            if (!getServerConfig().clampLimits && ctx.value.length > maxNames) {
              ctx.issues.push({
                code: 'too_big',
                origin: 'array',
                maximum: maxNames,
                inclusive: true,
                input: ctx.value,
              });
            }
          })
          .meta({
            get maxItems() {
              return getServerConfig().clampLimits ? undefined : maxNames;
            },
          });
  return z.preprocess(splitJoinedNames, list.optional());
}

/**
 * Splits each element on commas, trims every name, and drops blank ones, keeping the
 * order; `undefined` when none remain. `["a,b"]` and `["a", "b"]` come out the same.
 */
export function cleanNames(names: readonly string[] | undefined): string[] | undefined {
  const cleaned = names
    ?.flatMap((name) => name.split(','))
    .map((name) => name.trim())
    .filter((name) => name !== '');
  return cleaned?.length ? cleaned : undefined;
}

/**
 * Returns the error message and recovery hint when `raw` held non-whitespace text yet
 * `cleaned` is empty — meaning every entry held only commas and whitespace (such as
 * `[",,,"]`, `",,,"`, `[" , "]`, or `[" ", ","]`). Returns `undefined` when `raw` was
 * omitted, empty, blank-only (`""`, `[" "]`), or yielded at least one name. Omitting a
 * variable list is offered only when `droppable`: with no other list naming a variable,
 * the call would then request nothing.
 */
export function delimiterOnlyError(
  field: NameListField,
  raw: readonly string[] | undefined,
  cleaned: readonly string[] | undefined,
  droppable = true,
): { message: string; hint: string } | undefined {
  if (cleaned !== undefined || !raw?.some((name) => name.trim() !== '')) return undefined;
  if (field === 'models') {
    return {
      message:
        'models contained only commas and whitespace, with no model names. Provide one or more model names, or omit models to use the default model.',
      hint: 'Provide one or more valid model names in models, or omit models entirely to use the default model.',
    };
  }
  if (!droppable) {
    return {
      message: `${field} contained only commas and whitespace, with no variable names. Provide one or more variable names.`,
      hint: `Provide one or more valid variable names in ${field}.`,
    };
  }
  return {
    message: `${field} contained only commas and whitespace, with no variable names. Provide one or more variable names, or omit ${field} to drop that cadence.`,
    hint: `Provide one or more valid variable names in ${field}, or omit ${field} entirely to drop that cadence.`,
  };
}

/**
 * Checks a tool's name-list fields in order and returns the error for the first one whose
 * raw input held only commas and whitespace, or `undefined` when none did.
 */
export function findDelimiterOnlyError(
  fields: readonly {
    field: NameListField;
    raw: readonly string[] | undefined;
    cleaned: readonly string[] | undefined;
  }[],
): { message: string; hint: string } | undefined {
  const droppable = fields.some(({ field, cleaned }) => field !== 'models' && cleaned);
  for (const { field, raw, cleaned } of fields) {
    const err = delimiterOnlyError(field, raw, cleaned, droppable);
    if (err) return err;
  }
  return undefined;
}

/**
 * Logs and counts a cleaned variable or `models` list that exceeds the cap the field used
 * to enforce (and still enforces when `OPENMETEO_CLAMP_LIMITS=false`). Metric attributes
 * carry only the bounded tool and field names; the cleaned item count stays in the log.
 */
export function noteOverFormerCap(
  ctx: Pick<Context, 'log'>,
  tool: WeatherToolName,
  field: NameListField,
  cleaned: readonly string[] | undefined,
  formerCap: number,
): void {
  if (!cleaned || cleaned.length <= formerCap) return;
  nameListOverFormerCap.add(1, { tool, field });
  ctx.log.info('Weather name list exceeded former cap', {
    tool,
    field,
    count: cleaned.length,
    formerCap,
  });
}

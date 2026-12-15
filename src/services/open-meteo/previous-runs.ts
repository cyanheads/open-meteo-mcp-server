/**
 * @fileoverview Suffix checks for Open-Meteo's Previous Runs API (`_previous_day0` through
 * `_previous_day7`). Shared by `open-meteo-service.ts` (host selection), `get-forecast.tool.ts`
 * (valid-time notice), and `response-notice.ts` (lead-column all-null wording).
 * @module services/open-meteo/previous-runs
 */

const PREVIOUS_DAY_MARKER = '_previous_day';

/**
 * True when a variable name ends in `_previous_day0` through `_previous_day7` — the
 * fixed lead-day suffixes served by Open-Meteo's Previous Runs API. Runs in O(1) time per
 * string regardless of length.
 */
export function isPreviousRunVariable(name: string): boolean {
  if (name.length < PREVIOUS_DAY_MARKER.length + 1) return false;
  const digit = name.charCodeAt(name.length - 1);
  if (digit < 48 || digit > 55) return false; // ASCII '0'..'7'
  return name.endsWith(PREVIOUS_DAY_MARKER, name.length - 1);
}

/**
 * True when any variable in the supplied lists triggers Previous Runs API routing
 * (`_previous_day0` through `_previous_day7`).
 */
export function hasPreviousRunVariables(
  ...lists: readonly (readonly string[] | undefined)[]
): boolean {
  for (const list of lists) {
    if (!list) continue;
    for (const name of list) {
      if (isPreviousRunVariable(name)) return true;
    }
  }
  return false;
}

/**
 * True when a variable name ends in `_previous_day<digits>` for any non-negative integer
 * lead day (including out-of-range leads such as `_previous_day8` that upstream answers
 * with all-null columns under a real unit). Runs in linear time in the trailing digits.
 */
export function hasPreviousDaySuffix(variable: string): boolean {
  let i = variable.length;
  while (i > 0) {
    const code = variable.charCodeAt(i - 1);
    if (code < 48 || code > 57) break; // ASCII '0'..'9'
    i -= 1;
  }
  if (i === variable.length) return false;
  return variable.endsWith(PREVIOUS_DAY_MARKER, i);
}

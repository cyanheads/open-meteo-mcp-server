/**
 * @fileoverview Shared `timezone` input normalization and error framing for the seven
 * time-series tools. Maps an exact empty string `""` (what form clients submit for an
 * optional field left empty) to the calling tool's own default timezone before the service
 * call so `""` never reaches `openMeteoUrl`, which omits empty values. Rejects
 * whitespace-only strings (`" "`, `"   "`, `"\t"`) before the network call, and frames
 * upstream rejections — unrecognized zones or comma-separated lists of zones — which
 * arrive in the same `{"error":true,"reason":…}` envelope as an unknown variable name.
 * Each tool declares its own `invalid_timezone` contract entry and calls these helpers so
 * all seven tools stay aligned. Also holds {@link dailyDateShiftNotice}, the positive-offset
 * date-shift advisory for the daily-only model endpoints (`flood` and `climate`).
 * @module mcp-server/tools/timezone-input
 */

import { isAstronomicalColumn } from './astronomical-columns.js';
import { formatUtcOffset } from './instant-offsets.js';

/**
 * Upstream's rejection of an unrecognized zone — HTTP 400 with
 * `{"reason":"Invalid timezone","error":true}`, verified against both `/v1/forecast` and
 * `/v1/archive`. Anchored at the head so it cannot claim an unrelated envelope that
 * merely mentions a time zone; a genuinely unknown variable name is untouched by it and
 * still classifies as `invalid_variable`.
 */
const INVALID_TIMEZONE_REASON = /^invalid timezone/i;

/**
 * Upstream's rejection of a zone holding a comma: it reads the value as a list of zones,
 * one per coordinate, and a time-series call sends one coordinate — HTTP 400 with this
 * reason, verified against `/v1/forecast` and `/v1/archive`. Anchored the same way.
 */
const ZONE_LIST_REASON =
  /^parameter 'timezone' and coordinates must have the same number of elements/i;

/** Whether an upstream error reason rejects the requested `timezone`. */
export function isInvalidTimezoneReason(upstreamReason: string | undefined): boolean {
  const reason = (upstreamReason ?? '').trim();
  return INVALID_TIMEZONE_REASON.test(reason) || ZONE_LIST_REASON.test(reason);
}

/**
 * Rejection message for a whitespace-only `timezone` value, naming the calling tool's own
 * default timezone (`"auto"`, or `"GMT"` on tools that default to GMT).
 */
export function whitespaceTimezoneMessage(defaultTimezone: string): string {
  return `timezone contained only whitespace. Use "${defaultTimezone}" or an exact IANA time-zone name such as "America/Los_Angeles", or omit timezone (or leave it empty) to use the "${defaultTimezone}" default.`;
}

/**
 * Normalizes a handler's `timezone` input against the tool's own default.
 * An exact empty string `""` resolves to `defaultTimezone` so it never reaches
 * `openMeteoUrl` (which omits `""`); a whitespace-only string (`" "`, `"   "`, `"\t"`)
 * returns `{ ok: false, message }` so the handler rejects it as `invalid_timezone` before
 * any upstream request. Every other string passes through unchanged.
 */
export function resolveTimezoneInput(
  timezone: string,
  defaultTimezone: string,
): { ok: true; timezone: string } | { ok: false; message: string } {
  if (timezone === '') return { ok: true, timezone: defaultTimezone };
  if (timezone.trim() === '') {
    return { ok: false, message: whitespaceTimezoneMessage(defaultTimezone) };
  }
  return { ok: true, timezone };
}

/**
 * The surfaced message for an upstream rejection of the requested zone, naming the
 * calling tool's default timezone (`"auto"` by default, or `"GMT"` on daily-only model
 * tools).
 */
export function frameInvalidTimezoneMessage(
  upstreamReason: string | undefined,
  defaultTimezone = 'auto',
): string {
  const raw = (upstreamReason ?? '').trim();
  const guidance = ZONE_LIST_REASON.test(raw)
    ? `Open-Meteo rejected the requested timezone: the comma made it a list of zones, one per coordinate, and this call has one coordinate. Use "${defaultTimezone}" or one exact IANA time-zone name (e.g. "America/Los_Angeles", "Europe/Berlin").`
    : `Open-Meteo rejected the requested timezone. Use "${defaultTimezone}" or an exact IANA time-zone name (e.g. "America/Los_Angeles", "Europe/Berlin").`;
  return raw ? `${guidance} (Upstream: ${raw})` : guidance;
}

/**
 * Advisory for daily-only model endpoints (`flood` and `climate`) when the response has
 * a positive UTC offset (`utc_offset_seconds > 0`). Both endpoints serve fixed daily
 * model rows, so a positive UTC offset labels each daily model value one day after its
 * model date; zero or negative offsets keep the model's own dates. A column computed from
 * the date itself, such as `sunrise`, belongs to the date it sits on at any offset, so a
 * response whose every column is astronomical gets no advisory. Returns `undefined` when
 * there is none to give, so it composes straight into `NoticeComposer.add`.
 *
 * @param columns - The daily block's column names. `time` is skipped.
 */
export function dailyDateShiftNotice(
  utcOffsetSeconds: number | undefined,
  timezone: string,
  columns: readonly string[],
): string | undefined {
  if (utcOffsetSeconds === undefined || utcOffsetSeconds <= 0) return;
  if (columns.every((column) => column === 'time' || isAstronomicalColumn(column))) return;
  const offset = formatUtcOffset(utcOffsetSeconds);
  return `This response used ${timezone} (UTC${offset}, positive UTC offset): Open-Meteo serves fixed daily model rows on this endpoint, so a positive UTC offset labels each daily model value one day after its model date. Pass timezone: "GMT" (or omit timezone) to keep the original model dates.`;
}

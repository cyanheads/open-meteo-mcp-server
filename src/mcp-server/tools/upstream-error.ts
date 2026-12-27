/**
 * @fileoverview Upstream-failure contract entries the tools share, and the framing of
 * Open-Meteo error `reason` strings.
 *
 * The entries cover the failures `OpenMeteoService` raises below every handler and tags
 * with `data.reason` — a 429, a coverage gap, a retry ladder that runs out, a 414 for an
 * over-long request, a refused API key or plan, and a redirect or 4xx that is not an input
 * rejection — so the handler boundary fills each declaring tool's `recovery` onto the wire.
 *
 * The framing covers the rejections a time-series tool has to tell apart: an unknown
 * variable or model name, a request whose sheer volume upstream refuses, and — for the
 * tools that take a date range — a date outside the range the endpoint accepts. All
 * three arrive in the same `{"error":true,"reason":…}` envelope with no machine-readable
 * code, so the reason string is all there is to classify on. The volume and date
 * predicates match upstream's own wording at the head of the reason; an unknown name is
 * whatever neither claims.
 *
 * The forecast/archive-family endpoints reject unknown variable names with an internal
 * Swift type-init message ("Invalid value: Cannot initialize <Type> from invalid String
 * value <value>") that neither leads with the fix nor cleanly names the problem. This
 * helper leads with actionable guidance, names the offending value(s) when the upstream
 * message embeds them, and demotes the raw upstream string to a trailing parenthetical.
 * No client-side variable allowlist — the API stays the authority on what is valid; this
 * only reframes its rejection.
 * @module mcp-server/tools/upstream-error
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { coverageGapRecovery } from '@/services/open-meteo/coverage-gap.js';

/**
 * The `rate_limited` entry every upstream-calling tool declares in its `errors` contract.
 * The service throws it (see `rateLimitError` in `open-meteo-service.ts`), so the handler
 * boundary fills this `recovery` onto the wire.
 */
export const RATE_LIMITED_ERROR = {
  reason: 'rate_limited',
  code: JsonRpcErrorCode.RateLimited,
  when: 'Open-Meteo answered HTTP 429: a per-minute, per-hour, or per-day limit of its free API was reached, or too many requests were in flight at once.',
  recovery:
    'Wait before calling again. A per-minute, per-hour, or per-day limit reopens only when its window does (the message names which when Open-Meteo reports it), so an immediate retry gets the same rejection; "Too many concurrent requests" clears within seconds, once the requests already in flight finish.',
  thrownBy: 'service',
} as const;

/**
 * The `upstream_unavailable` entry every upstream-calling tool declares: the service's
 * three attempts all failed on an unreachable host, a 5xx, or an unreadable body (a CDN
 * HTML page, malformed JSON), and the last of them was not a timeout.
 */
export const UPSTREAM_UNAVAILABLE_ERROR = {
  reason: 'upstream_unavailable',
  code: JsonRpcErrorCode.ServiceUnavailable,
  when: 'Open-Meteo was unreachable, answered with a server error, or returned an unreadable response on all three attempts.',
  recovery:
    'Open-Meteo is unavailable right now, and this call already made three attempts. Wait a minute or two, then call again with the same arguments.',
  thrownBy: 'service',
} as const;

/**
 * The `upstream_rejected` entry every upstream-calling tool declares: a redirect that was not
 * followed, or a 4xx that is not one of Open-Meteo's input rejections, an over-long request,
 * a request timeout, or a refused API key or plan, so the configured endpoint, not the call,
 * is at fault. Thrown on the first attempt and never retried.
 */
export const UPSTREAM_REJECTED_ERROR = {
  reason: 'upstream_rejected',
  code: JsonRpcErrorCode.ServiceUnavailable,
  when: "The configured Open-Meteo endpoint, or a layer in front of it, answered with an HTTP redirect that was not followed, or with a 4xx that is not an input rejection, an over-long request, a request timeout, or a refused API key or plan — an error page, a body without Open-Meteo's error envelope, or an envelope on a status other than 400, such as a 404 for a path it does not serve.",
  recovery:
    "Nothing in this call's arguments caused this, and retrying will not clear it: the server's Open-Meteo endpoint, or a proxy or access layer in front of it, refused the request. Report it to whoever operates this server.",
  retryable: false,
  thrownBy: 'service',
} as const;

/**
 * The `api_key_rejected` entry of the nine tools whose Open-Meteo host checks an API key,
 * every upstream-calling tool but `openmeteo_search_locations`. The service throws it (see
 * `key-refusal.ts`) for a key Open-Meteo refused, which this recovery covers, and for a
 * request that carried none, whose recovery it sends as the error's own hint. The code is
 * `ConfigurationError` because the server's setting is wrong; `Unauthorized` would read as
 * the MCP caller's own credentials.
 */
export const API_KEY_REJECTED_ERROR = {
  reason: 'api_key_rejected',
  code: JsonRpcErrorCode.ConfigurationError,
  when: 'Open-Meteo refused the API key the request carried as invalid, or requires one and the request carried none.',
  recovery:
    "Nothing in this call's arguments caused this, and retrying will not clear it. Report it to whoever operates this server, who has to correct OPEN_METEO_API_KEY, or the key a proxy in front of Open-Meteo adds.",
  retryable: false,
  thrownBy: 'service',
} as const;

/**
 * The `plan_required` entry of the tools that read an API Open-Meteo's Standard plan leaves
 * out: historical, climate, ensemble, and seasonal, and `openmeteo_get_forecast` for its
 * Previous Runs variables, which spreads this with a recovery that names them.
 */
export const PLAN_REQUIRED_ERROR = {
  reason: 'plan_required',
  code: JsonRpcErrorCode.Forbidden,
  when: "Open-Meteo accepted the API key and refused the request because the key's plan does not cover the API this call reads.",
  recovery:
    "Nothing in this call's arguments caused this, and retrying will not clear it. Report it to whoever operates this server, who has to move its Open-Meteo plan up to one the message names. Tools the current plan covers, such as openmeteo_get_forecast, still work.",
  retryable: false,
  thrownBy: 'service',
} as const;

/**
 * The `plan_quota_exhausted` entry of the nine tools that declare
 * {@link API_KEY_REJECTED_ERROR}. Separate from {@link RATE_LIMITED_ERROR}, whose limits
 * reopen within a day and whose recovery is to wait.
 */
export const PLAN_QUOTA_EXHAUSTED_ERROR = {
  reason: 'plan_quota_exhausted',
  code: JsonRpcErrorCode.RateLimited,
  when: "Open-Meteo refused the request because the monthly quota of the API key's plan is used up.",
  recovery:
    "Nothing in this call's arguments caused this, and retrying will not clear it: Open-Meteo refuses these calls until the plan's monthly quota resets. Report it to whoever operates this server, who can upgrade the plan sooner.",
  retryable: false,
  thrownBy: 'service',
} as const;

/**
 * The `request_too_long` entry of the seven tools that take a `timezone`: Open-Meteo's
 * front refused the request target as too long (HTTP 414), whatever the body. The URL is built from the
 * call's own text inputs, so the recovery names them — every name list and `timezone` —
 * and says nothing of whether the names are valid: a 414 is decided before Open-Meteo
 * reads them. `openmeteo_search_locations` and `openmeteo_get_seasonal` spread this with a
 * recovery naming their own levers, `language` and the name lists alone;
 * `openmeteo_get_elevation` sends only bounded numbers and cannot build such a URL, so it
 * does not declare it.
 */
export const REQUEST_TOO_LONG_ERROR = {
  reason: 'request_too_long',
  code: JsonRpcErrorCode.ValidationError,
  when: "Open-Meteo answered HTTP 414: the request URL built from this call's arguments is longer than its server accepts.",
  recovery:
    'The URL this call builds is longer than Open-Meteo accepts, and the same arguments are refused the same way. Shorten the text inputs: send fewer names in each list (or split them across calls), check that no list entry is a pasted or malformed string rather than a name, and set timezone to "auto" or one IANA name such as "Europe/Berlin".',
  retryable: false,
  thrownBy: 'service',
} as const;

/**
 * The `upstream_timeout` entry every upstream-calling tool declares: the same exhausted
 * ladder, ending on the 15 s per-attempt timeout. A slow answer can be the request's own
 * size, so the recovery offers asking for less beside waiting.
 */
export const UPSTREAM_TIMEOUT_ERROR = {
  reason: 'upstream_timeout',
  code: JsonRpcErrorCode.ServiceUnavailable,
  when: 'Open-Meteo failed on all three attempts, and the last one got no answer within 15 seconds.',
  recovery:
    'Wait a minute, then call again. If the request is large, ask for less in one call (fewer variables, models, or coordinates, or a shorter date range or forecast window) so it can finish in time.',
  thrownBy: 'service',
} as const;

/** The endpoints whose tools reach a coverage gap and declare `coverage_gap`. */
type CoverageGapOperation =
  'forecast' | 'ensemble' | 'historical' | 'marine' | 'flood' | 'air-quality';

/**
 * The `coverage_gap` entry for a tool that reaches the gap. Its recovery is the sentence
 * the service writes into the rejection's message for a call to that endpoint that sent
 * no models, so the handler boundary fills the hint without `content[]` stating it twice.
 * A marine call that sent `models` gets the switch-models sentence instead, which the
 * service carries as the hint itself, so the boundary never fills this one beside it.
 */
export function coverageGapContract(operation: CoverageGapOperation) {
  return {
    reason: 'coverage_gap',
    code: JsonRpcErrorCode.ValidationError,
    when: 'Open-Meteo has no data at this coordinate for the requested dataset or model, because its grid or domain does not reach the point.',
    recovery: coverageGapRecovery(operation),
    thrownBy: 'service',
  } as const;
}

/** The upstream type-init message shape: `… from invalid String value <value>.` */
const INVALID_VALUE_PATTERN = /from invalid String value (.+?)\.?$/;

/**
 * The value(s) an upstream type-init rejection named. Normally one: the service sends
 * every comma-joined list with a literal comma, so upstream parses it as a list and
 * names the single offending entry rather than echoing the whole request. The split
 * stays because the message is upstream's to shape — a parameter it does read as one
 * opaque value would come back as a list, and naming all of it beats naming none of it.
 * Empty when the message is some other shape.
 *
 * Module-private: {@link frameInvalidVariableMessage} is the only reader, and the only
 * surface a caller needs.
 */
function extractInvalidValues(upstreamReason: string | undefined): string[] {
  return (
    INVALID_VALUE_PATTERN.exec((upstreamReason ?? '').trim())?.[1]
      ?.split(',')
      .map((s) => s.trim())
      .filter(Boolean) ?? []
  );
}

/**
 * Builds the surfaced error message for an upstream unknown-variable rejection.
 *
 * @param upstreamReason - Raw `reason` from the Open-Meteo error envelope.
 * @param label - What kind of name was rejected — "variable" for most tools,
 *   "variable or model" for the endpoints whose tool takes `models` — historical,
 *   ensemble, climate, flood ("discharge variable or model"), and forecast and marine
 *   when models were sent (their `models` parameter is rejected through the same envelope).
 */
export function frameInvalidVariableMessage(
  upstreamReason: string | undefined,
  label = 'variable',
): string {
  const raw = (upstreamReason ?? '').trim();
  const offenders = extractInvalidValues(raw);

  if (offenders.length === 1) {
    return (
      `Unknown ${label} name: ${offenders[0]}. Remove or correct it and retry — ` +
      `names must be exact Open-Meteo API names. (Upstream: ${raw})`
    );
  }

  if (offenders.length > 1) {
    // Upstream named several values in one message — without an allowlist we can only
    // say at least one of them is invalid.
    return (
      `At least one of the requested ${label} names is not a valid Open-Meteo API name: ` +
      `${offenders.join(', ')}. Correct or remove the invalid name(s) and retry. (Upstream: ${raw})`
    );
  }

  const guidance = `The API rejected a requested ${label} name. Check that every name is an exact Open-Meteo API name and retry.`;
  return raw ? `${guidance} (Upstream: ${raw})` : guidance;
}

/**
 * The declared `invalid_variable` recovery of a tool that takes `models`: its own
 * `variableRecovery` plus the documented model list. A call that sent no models can only
 * have had a variable rejected, so its handler hints `variableRecovery` alone.
 *
 * Upstream can stop at the first unknown model in a list — `/v1/ensemble` rejects
 * `models=bogus_first,bogus_second` naming `bogus_first` alone — so the hint keeps the
 * rest of the list without vouching for it.
 *
 * @param documentedModels - The catalog's comma-joined model names.
 */
export function variableOrModelRecovery(
  variableRecovery: string,
  documentedModels: string,
): string {
  return `${variableRecovery} Documented models: ${documentedModels}. When the message names one model, correct that one and keep the rest of the models list; if another model in it is also unknown, the retry names it.`;
}

/**
 * Upstream's volume rejection — HTTP 400 with `{"error":true,"reason":"Your API call
 * requests too much data. Please reduce the number of variables, locations and/or
 * weather models."}`, verified against both `/v1/climate` and `/v1/archive`. Anchored at
 * the head so it cannot claim an envelope that merely mentions the phrase, and so an
 * unknown-name rejection — which carries none of this wording — still classifies as one.
 */
const TOO_MUCH_DATA_REASON = /^your api call requests too much data/i;

export function isRequestTooLargeReason(upstreamReason: string | undefined): boolean {
  return TOO_MUCH_DATA_REASON.test((upstreamReason ?? '').trim());
}

/**
 * Upstream's date rejections — HTTP 400 with `Parameter 'start_date' is out of allowed
 * range from <first> to <last>` (or `'end_date'`), and `Invalid date`, verified against
 * `/v1/archive`, `/v1/climate`, `/v1/flood`, `/v1/marine`, `/v1/air-quality`, and
 * `/v1/forecast`.
 * Anchored at the head for the reason {@link TOO_MUCH_DATA_REASON} is: an unknown-name
 * rejection quotes the caller's name, so a name such as `temperature_2m_range` or
 * `era5_update` puts "range" or "date" in a reason that is not about dates at all.
 */
const DATE_REJECTION_REASON =
  /^(?:parameter '(?:start|end)_date' is out of allowed range|invalid date\b)/i;

export function isDateOutOfRangeReason(upstreamReason: string | undefined): boolean {
  return DATE_REJECTION_REASON.test((upstreamReason ?? '').trim());
}

/**
 * Builds the surfaced message for the volume rejection. Every name in the request is
 * valid — saying so is what keeps the caller off the spelling check
 * {@link frameInvalidVariableMessage} would otherwise send them on.
 *
 * @param upstreamReason - Raw `reason` from the Open-Meteo error envelope.
 * @param narrowing - The requesting tool's own inputs that shrink the payload, e.g.
 *   `'fewer daily_variables, fewer models, or a shorter start_date–end_date range'`.
 *   Named per tool because the levers differ: only some take `models`, and only some
 *   take a date range.
 */
export function frameRequestTooLargeMessage(
  upstreamReason: string | undefined,
  narrowing: string,
): string {
  const raw = (upstreamReason ?? '').trim();
  const guidance =
    'Open-Meteo rejected this request as asking for too much data at once. Every requested ' +
    `name is valid — narrow the request and retry: ${narrowing}.`;
  return raw ? `${guidance} (Upstream: ${raw})` : guidance;
}

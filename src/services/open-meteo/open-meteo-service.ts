/**
 * @fileoverview Open-Meteo API client. Wraps all eleven Open-Meteo hosts (forecast,
 * previous runs, archive, satellite radiation, marine, air quality, geocoding, elevation,
 * ensemble, flood, climate, seasonal) with retry logic, timeout, and error envelope
 * detection. Returns raw API responses — reshaping to per-timestamp records is the tool
 * handler's responsibility.
 * @module services/open-meteo/open-meteo-service
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import {
  JsonRpcErrorCode,
  McpError,
  rateLimited,
  serviceUnavailable,
  timeout,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { withRetry } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig, type OpenMeteoEndpoint } from '@/config/server-config.js';
import { coverageGapRecovery, isModelCapable, type OpenMeteoOperation } from './coverage-gap.js';
import { keyRefusalError } from './key-refusal.js';
import { hasPreviousRunVariables } from './previous-runs.js';
import { usesSatelliteRadiationHost } from './satellite-radiation.js';
import type {
  Answered,
  ElevationResponse,
  EnsembleEnvelope,
  FloodCellEnvelope,
  FloodEnvelope,
  FloodErrorEnvelope,
  GeocodingResponse,
  SeasonalEnvelope,
  WeatherEnvelope,
} from './types.js';

const MAX_RETRIES = 2;
const RETRY_DELAY_MS = 500;
const REQUEST_TIMEOUT_MS = 15_000;

/**
 * A body carrying a bare `nan` where a coordinate belongs:
 * `{"latitude":nan,"longitude":nan,…}` with no data blocks. Most regional ensemble
 * models answer a coordinate outside the area they cover with this and HTTP 200,
 * rather than the `No data is available for this location` envelope the
 * `meteoswiss_*` pair returns.
 *
 * `nan` is not valid JSON, so left alone this reaches `JSON.parse`, throws, and is
 * classified as an unparseable — and therefore retryable — response. The retry loop
 * then burns three attempts on a request that can never succeed and reports a
 * transient outage for what is an input error. Matching the body shape here turns it
 * into the non-retryable rejection the caller can act on. A bare `nan` token cannot
 * appear in valid JSON, so there is nothing for this to false-positive on.
 *
 * Anchored at the head, where every observed instance of the shape puts it — which
 * also keeps a multi-megabyte success response off a full-body scan. A body that put
 * the token elsewhere would fall through to the parse failure below and retry, which
 * is the behavior this replaces rather than a new failure mode.
 */
const NAN_COORDINATE_BODY = /^\s*\{\s*"latitude"\s*:\s*nan\b/;

/**
 * The error-envelope half of the same coverage gap: the `meteoswiss_*` ensemble pair
 * reports an out-of-domain coordinate as a 4xx `{"error":true,"reason":"No data is
 * available for this location"}` where the other regional models answer HTTP 200 with
 * {@link NAN_COORDINATE_BODY}. Returning this envelope to a handler instead frames it
 * through the unknown-variable path, which leads with the spelling of a name rather
 * than the coordinate. Both shapes leave the client as the same rejection.
 */
const NO_DATA_REASON = /^no data is available for this location/i;

/**
 * A bare `nan` standing as an array element. The elevation endpoint writes one, with
 * HTTP 200, for a point the Copernicus DEM has no value for (latitude 90, longitude
 * 180) — `{"elevation":[325.0, nan]}`. Left alone it fails `JSON.parse`, is classified
 * as a transient unparseable response, and the retry loop discards every usable
 * reading in the batch to report an outage. Read as `null` on the elevation response
 * only; on the gridded endpoints a stray `nan` keeps its unparseable classification.
 */
const NAN_ARRAY_ELEMENT = /(?<=[[,]\s*)nan(?=\s*[\],])/g;

/**
 * Identifies the call for a coverage-gap rejection. Both shape checks fire inside
 * {@link openMeteoFetch}, which sees only the built URL, so the two facts the message
 * needs travel with the call: which endpoint asked, and the coordinate it asked about.
 */
interface RequestOrigin {
  /**
   * The coordinate as the caller supplied it, before upstream snaps it to a grid point.
   * Absent on `geocode` and `elevation`, neither of which carries a single pair —
   * neither can produce either coverage-gap shape (their responses have no top-level
   * `latitude`, and neither serves a gridded dataset), so they fall through to the
   * coordinate-free wording only in principle.
   */
  coordinate?: { latitude: number; longitude: number } | undefined;
  /**
   * The `models` the call sent — on `marine`, what decides whether switching models can
   * reach a coordinate (see {@link isModelCapable}). Absent elsewhere, where it does not.
   */
  models?: readonly string[] | undefined;
  /** Per-endpoint label — the retry `operation`, and the dataset the wording names. */
  operation: OpenMeteoOperation;
}

/**
 * The coverage-gap rejection for either shape. The recovery half splits on whether
 * switching models is a move the call can make (see {@link coverageGapRecovery}).
 * Non-retryable in both branches — the same request returns the same body.
 *
 * `data.reason` names the `coverage_gap` entry the tools that reach a gap declare with
 * the recovery sentence for a call that sent no models, so the handler boundary fills it
 * onto the wire and `content[]` still states it once. A call whose sentence differs — a
 * marine call that sent `models` — carries its own as the hint, which the boundary keeps.
 */
function coverageGapError(origin: RequestOrigin, fromNanBody: boolean): McpError {
  const modelCapable = isModelCapable(origin.operation, origin.models);
  const recovery = coverageGapRecovery(origin.operation, origin.models);
  const at = origin.coordinate
    ? ` (${origin.coordinate.latitude}, ${origin.coordinate.longitude})`
    : '';
  const shape = fromNanBody
    ? ' — the response carried nan coordinates and no data blocks, which is how ' +
      (modelCapable
        ? 'a regional model reports a coordinate outside the area it covers'
        : 'the endpoint reports a coordinate outside the grid it covers')
    : '';
  return validationError(
    `Open-Meteo returned no data for this location${at}${shape}. ${recovery}`,
    {
      reason: 'coverage_gap',
      ...(recovery !== coverageGapRecovery(origin.operation) && { recovery: { hint: recovery } }),
    },
  );
}

/**
 * Named separately from the reason-bearing wording below because it is the half a
 * caller needs when upstream sends no envelope: the free API enforces per-minute,
 * per-hour, and per-day limits, and which one was hit decides the wait. A paid plan has
 * none of the three, so the sentence attributes them to the free API.
 */
const RATE_LIMIT_WINDOWS =
  "Open-Meteo's free API has per-minute, per-hour, and per-day limits, and how long the wait is depends on which one was reached.";

/** True of every windowed rate-limit rejection: the window reopens on a clock, not on a retry. */
const RATE_LIMIT_RETRY = 'Retrying immediately returns the same response.';

/**
 * Open-Meteo's concurrency cap also answers 429, with the reason `Too many concurrent
 * requests`, to a request that arrives while the cap's worth are already running or queued:
 * five from one address on the free API, 256 on one API key. It names no window and clears
 * as soon as those finish.
 */
const CONCURRENCY_REASON = /^too many concurrent requests/i;
const CONCURRENCY_RETRY = 'Retry in a few seconds, once the requests already in flight finish.';

/**
 * The `reason` a non-2xx body states, or `undefined` for a blank one or a body that states
 * none: an edge answers with plain text or an HTML page.
 */
function reportedReason(text: string): string | undefined {
  try {
    const reason = (JSON.parse(text) as Record<string, unknown> | null)?.reason;
    return typeof reason === 'string' && reason.trim() !== '' ? reason.trim() : undefined;
  } catch {
    return;
  }
}

/**
 * The rejection for HTTP 429, built from the body when it carries an envelope.
 *
 * A 429 names its own window — `Daily API request limit exceeded. Please try again
 * tomorrow.` is a maintainer-quoted example — so relaying that sentence is both more
 * accurate and more actionable than any fixed wording this module could assert. The
 * generic branch names all three windows rather than promising one, which is what the
 * hardcoded "Retry in a minute" it replaces got wrong on a daily quota.
 *
 * `data.reason` names the `rate_limited` entry every upstream-calling tool declares, so
 * the handler boundary fills that entry's `recovery` onto the wire.
 */
function rateLimitError(text: string): McpError {
  const reason = reportedReason(text);
  let message = `Open-Meteo rate limit reached (HTTP 429). ${RATE_LIMIT_WINDOWS} ${RATE_LIMIT_RETRY}`;
  if (reason) {
    const next = CONCURRENCY_REASON.test(reason) ? CONCURRENCY_RETRY : RATE_LIMIT_RETRY;
    message = `Open-Meteo rate limit reached: ${asSentence(reason)} ${next}`;
  }
  return rateLimited(message, { reason: 'rate_limited' });
}

/** An upstream reason closed with a full stop when it carries no ending of its own. */
function asSentence(reason: string): string {
  return /[.!?]$/.test(reason) ? reason : `${reason}.`;
}

/**
 * A 429 from the concurrency cap — the one rate limit a short backoff can clear. Matched on
 * the message this module wrote, which `withRetry` keeps as the prefix of the error it
 * rethrows once the attempts run out.
 */
function isConcurrencyLimit(error: unknown): error is McpError {
  return (
    error instanceof McpError &&
    error.code === JsonRpcErrorCode.RateLimited &&
    error.message.includes(CONCURRENCY_RETRY)
  );
}

/**
 * True of a redirect that was not followed, and of a 4xx that is not one of Open-Meteo's
 * input rejections. Open-Meteo rejects a caller's arguments — an unknown name, an
 * out-of-range value or date, an unknown zone, too much data — with HTTP 400 and its
 * `{"error": true, "reason": …}` envelope. Any other 4xx, whatever the body (an error page,
 * JSON without the envelope, an empty or `null` body, Open-Meteo's own enveloped 404 for a
 * path its host does not serve), comes from the configured endpoint or a proxy or access
 * layer in front of it, so no change to the arguments clears it. So does a 3xx, which
 * reaches here when the request carries the API key and so follows none, or when it names
 * no `Location` to follow.
 *
 * A 429, a 408, and a 414 are classified before this, each by its status alone, and a
 * refused API key or plan by {@link keyRefusalError}.
 */
function isUpstreamRejection(status: number, text: string): boolean {
  if (status < 300 || status > 499) return false;
  if (status !== 400) return true;
  try {
    const body: unknown = JSON.parse(text);
    return !(typeof body === 'object' && body !== null && 'error' in body && body.error === true);
  } catch {
    // A 400 body that is not JSON carries no envelope.
    return true;
  }
}

/**
 * The rejection for {@link isUpstreamRejection}, thrown on the first attempt. It shares
 * `ServiceUnavailable` with the transient failures, since the endpoint rather than the
 * call is at fault, so `data.retryable: false` is what keeps {@link isRetryable} off it
 * and puts "not retryable" on the wire. `data.reason` names the `upstream_rejected` entry
 * every upstream-calling tool declares. `status` is the only detail it carries: the body
 * can be a proxy's page naming hosts and paths.
 */
function upstreamRejectedError(status: number): McpError {
  return serviceUnavailable(
    `Open-Meteo answered HTTP ${status} without an input rejection, so the request's arguments did not cause this.`,
    { reason: 'upstream_rejected', status, retryable: false },
  );
}

/**
 * The rejection for HTTP 414. Open-Meteo's nginx front refuses every request target past
 * its request-line buffer with its own HTML page, on every host, before the request reaches
 * the API — so the status, not the body, classifies it. The call's own arguments built the
 * URL, so it is a `ValidationError`, which {@link isRetryable} never admits. `data.reason`
 * names the `request_too_long` entry the tools that can build such a URL declare. Neither
 * the URL nor the body is carried: the page names neither, and the URL is never reported.
 */
function requestTooLongError(): McpError {
  return validationError(
    "Open-Meteo refused the request as too long (HTTP 414): the URL built from this call's arguments is longer than its server accepts.",
    { reason: 'request_too_long' },
  );
}

/**
 * The operations whose enveloped 400 the service throws rather than hands back. Geocoding
 * and elevation take no variables, time zones, or dates, so none of the time-series
 * handlers' classifications fits them, and both handlers would otherwise read the envelope
 * as data — geocoding as no match, elevation as a missing array.
 */
const INPUT_REJECTING_OPERATIONS: ReadonlySet<OpenMeteoOperation> = new Set([
  'geocode',
  'elevation',
]);

/**
 * The rejection for an enveloped 400 on {@link INPUT_REJECTING_OPERATIONS}, quoting
 * upstream's reason — the part that says which value it refused. `data.reason` names the
 * `input_rejected` entry both tools declare.
 */
function inputRejectedError(reported: unknown): McpError {
  const reason = typeof reported === 'string' ? reported.trim() : '';
  return validationError(
    reason
      ? `Open-Meteo rejected the request: ${asSentence(reason)}`
      : 'Open-Meteo rejected the request with HTTP 400 and gave no reason.',
    { reason: 'input_rejected' },
  );
}

/**
 * Which failures the retry loop is allowed to spend attempts on.
 *
 * A windowed `RateLimited` is deliberately absent. Its window reopens on a fixed
 * schedule — a minute, an hour, or a day — and the whole retry budget is 1.5s of
 * backoff across three attempts, so retrying one can only ever fail three times: this
 * predicate replaces the framework's default entirely, so an error it admits is one
 * `withRetry` will retry. The concurrency 429 is the exception, since it clears as soon
 * as the address's in-flight requests finish. An error carrying `data.retryable: false`
 * is never retried: that is the framework default's per-error opt-out, which replacing
 * the default means honoring here.
 */
function isRetryable(error: unknown): boolean {
  if (error instanceof TypeError) return true;
  if (error instanceof McpError) {
    if (error.data?.retryable === false) return false;
    return (
      [JsonRpcErrorCode.ServiceUnavailable, JsonRpcErrorCode.Timeout].includes(error.code) ||
      isConcurrencyLimit(error)
    );
  }
  return false;
}

/**
 * Classifies a transport failure from either phase of an attempt: waiting for headers
 * (refused, reset, DNS) or reading the body after they arrived (a reset mid-body). The
 * per-attempt timeout spans both phases, and on Node and Bun alike it rejects the body
 * read with the timer's own `TimeoutError` `DOMException` — which the retry predicate
 * does not admit — so both phases map to the same `Timeout`. The caller's own abort is
 * returned untouched in either phase, so it surfaces as cancellation.
 */
function transportError(err: unknown, ctx: Context, phase: 'request' | 'body'): unknown {
  if (ctx.signal.aborted) return err;
  const name = err instanceof Error ? err.name : '';
  const cause = transportCause(err);
  if (name === 'AbortError' || name === 'TimeoutError') {
    return timeout(`Open-Meteo request timed out after ${REQUEST_TIMEOUT_MS / 1000}s.`, undefined, {
      cause,
    });
  }
  const message =
    phase === 'request'
      ? 'Open-Meteo API unreachable.'
      : 'Open-Meteo response was cut off before the body finished.';
  return serviceUnavailable(message, undefined, { cause });
}

/**
 * What a transport failure says about itself, for the operator's log: the name, message, and
 * code of its innermost error, which on Node names the host and port that failed. It is
 * copied to a fresh error because the original can hold the request URL: Bun puts it on
 * `path`, and either runtime can quote it in a message, which fixed text then replaces. A
 * refused `localhost` on Node is an `AggregateError` with no message of its own, one error
 * per address tried, so its first error speaks for it.
 */
function transportCause(err: unknown): Error | undefined {
  let root = err;
  while (root instanceof Error && root.cause instanceof Error) root = root.cause;
  if (root instanceof AggregateError) root = root.errors[0];
  if (!(root instanceof Error)) return;
  const cause = new Error(root.message.includes('://') ? 'fetch failed' : root.message);
  cause.name = root.name;
  return 'code' in root && typeof root.code === 'string'
    ? Object.assign(cause, { code: root.code })
    : cause;
}

/** A parsed response body, and the instant its `Date` header names, when it names one. */
interface Fetched<T> {
  readonly answeredAt: Date | undefined;
  readonly body: T;
}

/** The instant an HTTP `Date` header names, or `undefined` for none or an unparseable one. */
function answeredAtOf(response: Response): Date | undefined {
  const header = response.headers.get('date');
  if (header === null) return;
  const answeredAt = new Date(header);
  return Number.isNaN(answeredAt.getTime()) ? undefined : answeredAt;
}

/** A time-series body with the instant it was answered at, when the response gave one. */
function answered<E extends object>({ answeredAt, body }: Fetched<E>): Answered<E> {
  return answeredAt === undefined ? body : { ...body, answeredAt };
}

/** True when a non-array `/v1/flood` response is an enveloped HTTP 400 error. */
function isFloodErrorEnvelope(
  body: FloodCellEnvelope | FloodErrorEnvelope,
): body is FloodErrorEnvelope {
  return 'error' in body && body.error === true;
}

/** A built request: its URL, and the `fetch` options its endpoint sends every request with. */
interface OpenMeteoRequest {
  readonly init: OpenMeteoEndpoint['init'];
  readonly url: string;
}

/**
 * One request and the classification of its response. Request URLs never appear in
 * errors, their causes, or logs: the URL is built on an operator-configured base and
 * reaches only `fetch`, as `init` does, which can carry that endpoint's credentials. Every
 * error carries the message alone or a field the caller can act on (`status`, `reason`,
 * `retryable`, `retryAttempts`).
 */
async function openMeteoFetch<T>(
  { url, init }: OpenMeteoRequest,
  ctx: Context,
  origin: RequestOrigin,
): Promise<Fetched<T>> {
  const signal = AbortSignal.any([AbortSignal.timeout(REQUEST_TIMEOUT_MS), ctx.signal]);
  let response: Response;
  let text: string;

  try {
    response = await fetch(url, { ...init, signal });
  } catch (err) {
    throw transportError(err, ctx, 'request');
  }
  try {
    text = await response.text();
  } catch (err) {
    throw transportError(err, ctx, 'body');
  }

  // Rate limit — classified by status ahead of every body-shape check, since an edge
  // 429 can answer with an HTML page the transient guard below would otherwise retry.
  if (response.status === 429) {
    throw rateLimitError(text);
  }

  // A request timeout, from Open-Meteo or a layer in front of it, is transient whatever
  // the body: retried, as a 5xx is, rather than read as a refusal or an input rejection.
  if (response.status === 408) {
    throw serviceUnavailable(`Open-Meteo API returned ${response.status}.`);
  }

  // An over-long request target — refused with an HTML page the HTML guard would retry.
  // See requestTooLongError.
  if (response.status === 414) {
    throw requestTooLongError();
  }

  // A refused API key or plan — ahead of the checks that blame the endpoint or the call's
  // arguments, which claim the same statuses.
  if (!response.ok) {
    const refusal = keyRefusalError(response.status, reportedReason(text));
    if (refusal) throw refusal;
  }

  // An unfollowed redirect and every other 4xx are classified by status too, ahead of the
  // HTML guard that would retry an access layer's error page. See isUpstreamRejection.
  if (isUpstreamRejection(response.status, text)) {
    throw upstreamRejectedError(response.status);
  }

  // CDN error page — treat as transient
  if (/^\s*<(!DOCTYPE\s+html|html[\s>])/i.test(text)) {
    throw serviceUnavailable('Open-Meteo API returned HTML instead of JSON. Retry shortly.');
  }

  // Out-of-domain regional model — an input error wearing an unparseable body.
  // See NAN_COORDINATE_BODY. Non-retryable: the same request returns the same body.
  if (NAN_COORDINATE_BODY.test(text)) {
    throw coverageGapError(origin, true);
  }

  const json = origin.operation === 'elevation' ? text.replace(NAN_ARRAY_ELEMENT, 'null') : text;
  let body: T;
  try {
    body = JSON.parse(json) as T;
  } catch (err) {
    throw serviceUnavailable('Open-Meteo API returned unparseable response.', undefined, {
      cause: err,
    });
  }

  // `null` or a bare scalar parses, but is no Open-Meteo response: the same unreadable answer.
  if (typeof body !== 'object' || body === null) {
    throw serviceUnavailable('Open-Meteo API returned unparseable response.');
  }

  /*
   * Open-Meteo error envelope: { "error": true, "reason": "..." }. A 5xx envelope is
   * transient — thrown so the retry loop fires. A 400 envelope is an input rejection: on
   * geocoding and elevation it is thrown as one (see INPUT_REJECTING_OPERATIONS); on the
   * time-series endpoints it carries the context their handlers classify — an unknown
   * name, a zone, a date, too much data — so the body is returned for them to call
   * ctx.fail() with the right contract reason.
   */
  const asRecord = body as Record<string, unknown>;
  if (asRecord.error === true && response.status >= 500) {
    const reason = typeof asRecord.reason === 'string' ? asRecord.reason : 'Unknown error';
    throw serviceUnavailable(`Open-Meteo API error: ${reason}`, { status: response.status });
  }

  if (
    asRecord.error === true &&
    response.status === 400 &&
    INPUT_REJECTING_OPERATIONS.has(origin.operation)
  ) {
    throw inputRejectedError(asRecord.reason);
  }

  // See NO_DATA_REASON — the envelope half of the out-of-domain regional-model shape.
  if (asRecord.error === true && NO_DATA_REASON.test(String(asRecord.reason ?? ''))) {
    throw coverageGapError(origin, false);
  }

  if (response.status >= 500) {
    throw serviceUnavailable(`Open-Meteo API returned ${response.status}.`);
  }

  // The only failure still here is an enveloped 400, which returns for the handler.
  return { answeredAt: answeredAtOf(response), body };
}

function withOpenMeteoRetry<T>(
  request: OpenMeteoRequest,
  ctx: Context,
  origin: RequestOrigin,
): Promise<Fetched<T>> {
  let attempts = 0;
  return withRetry(
    async () => {
      attempts += 1;
      if (attempts > 1) {
        ctx.log.info('Retrying Open-Meteo request', {
          operation: origin.operation,
          attempt: attempts - 1,
        });
      }
      return await openMeteoFetch<T>(request, ctx, origin);
    },
    {
      maxRetries: MAX_RETRIES,
      baseDelayMs: RETRY_DELAY_MS,
      maxDelayMs: RETRY_DELAY_MS * Math.max(MAX_RETRIES, 1),
      jitter: 0,
      operation: origin.operation,
      context: ctx,
      signal: ctx.signal,
      isTransient: isRetryable,
    },
  ).catch((err) => {
    // A concurrency 429 that outlasts the retries stays a rate limit, so the caller gets
    // its own recovery rather than an outage; `data` keeps the attempt count only.
    if (isConcurrencyLimit(err) && !ctx.signal.aborted) {
      throw rateLimited(
        err.message,
        { reason: 'rate_limited', retryAttempts: attempts },
        { cause: err },
      );
    }
    if (!isRetryable(err) || ctx.signal.aborted) throw err;
    /**
     * One outage message whatever the ladder hit, but the reason follows the last
     * attempt: a run that ended on the per-attempt timeout is one a smaller request may
     * clear, so it names its own entry — whether it fired before the headers or during
     * the body read. `withRetry` keeps the last attempt's code on the error it rethrows;
     * anything else it admitted is an outage.
     */
    const reason =
      err instanceof McpError && err.code === JsonRpcErrorCode.Timeout
        ? 'upstream_timeout'
        : 'upstream_unavailable';
    throw serviceUnavailable(
      `Open-Meteo API unavailable after ${attempts} attempt${attempts === 1 ? '' : 's'}.`,
      { reason, retryAttempts: attempts },
      { cause: err },
    );
  });
}

// ---------------------------------------------------------------------------
// Forecast query params
// ---------------------------------------------------------------------------

export interface ForecastParams {
  /**
   * Panel azimuth for `global_tilted_irradiance` in degrees: 0 south, -90 east, 90 west,
   * ±180 north. Omitted sends no parameter, and upstream faces the panel south.
   */
  azimuth?: number | undefined;
  /**
   * Which grid cell answers: `land`, `sea`, or `nearest`. Omitted sends no parameter, so
   * upstream's own default — a land cell on this endpoint — answers.
   */
  cell_selection?: string | undefined;
  /** Variables to return at the current instant, forwarded as the upstream `current`. */
  current?: string[] | undefined;
  daily?: string[] | undefined;
  /**
   * Site elevation in meters above sea level for statistical temperature downscaling.
   * Omitted sends no parameter so upstream uses the terrain DEM elevation; `0` is sent
   * verbatim as `elevation=0`.
   */
  elevation?: number | undefined;
  /**
   * Last day of a date range, inclusive. A range (`start_date` + `end_date`) replaces
   * `forecast_days` + `past_days`: upstream rejects the two windows together, so the
   * handler sends one set.
   */
  end_date?: string | undefined;
  forecast_days?: number | undefined;
  hourly?: string[] | undefined;
  /** 15-minute variables to fetch, forwarded as the upstream `minutely_15`. */
  minutely_15?: string[] | undefined;
  /**
   * Deterministic models to read from. Omitted selects Open-Meteo's `best_match`; with 2+
   * names every hourly and daily column comes back suffixed with the model, while
   * `current` stays one unsuffixed block from the first listed model covering the point.
   */
  models?: string[] | undefined;
  past_days?: number | undefined;
  precipitation_unit?: string | undefined;
  /** First day of a date range; see {@link ForecastParams.end_date}. */
  start_date?: string | undefined;
  temperature_unit?: string | undefined;
  /**
   * Panel tilt for `global_tilted_irradiance` in degrees from horizontal (0–90). Omitted
   * sends no parameter, and upstream computes a horizontal surface — the same irradiance
   * as `shortwave_radiation`. No other variable reads `tilt` or `azimuth`.
   */
  tilt?: number | undefined;
  timezone?: string | undefined;
  wind_speed_unit?: string | undefined;
}

export interface HistoricalParams {
  /** As on {@link ForecastParams}. */
  azimuth?: number | undefined;
  /** As on {@link ForecastParams}; the archive also defaults to a land cell. */
  cell_selection?: string | undefined;
  daily?: string[] | undefined;
  /** As on {@link ForecastParams}. */
  elevation?: number | undefined;
  end_date: string;
  hourly?: string[] | undefined;
  /**
   * Archive models to read from. Omitted selects Open-Meteo's Best Match blend
   * (IFS HRES + ERA5 + ERA5-Land); with 2+ names the variable columns come back
   * suffixed with the model, as the climate endpoint does.
   */
  models?: string[] | undefined;
  precipitation_unit?: string | undefined;
  start_date: string;
  temperature_unit?: string | undefined;
  /** As on {@link ForecastParams}. */
  tilt?: number | undefined;
  timezone?: string | undefined;
  wind_speed_unit?: string | undefined;
}

/**
 * Marine and air quality both serve a forecast window (`forecast_days` + `past_days`)
 * or an archive range (`start_date` + `end_date`), never both — upstream rejects the
 * combination outright. Tool handlers pick one set before calling.
 */
export interface MarineParams {
  /** Variables to return at the current instant, forwarded as the upstream `current`. */
  current?: string[] | undefined;
  daily?: string[] | undefined;
  end_date?: string | undefined;
  forecast_days?: number | undefined;
  hourly?: string[] | undefined;
  /** `imperial` returns wave, swell, and sea-level heights in ft; omitted means m. */
  length_unit?: string | undefined;
  /**
   * Marine models to read from. Omitted selects Open-Meteo's `best_match`; with 2+ names
   * every hourly and daily column comes back suffixed with the model (`best_match`'s as
   * `_marine_best_match`), while `current` stays one unsuffixed block from the first
   * listed model covering the point.
   */
  models?: string[] | undefined;
  past_days?: number | undefined;
  start_date?: string | undefined;
  /** Unit of `sea_surface_temperature`; omitted means °C. */
  temperature_unit?: string | undefined;
  timezone?: string | undefined;
  /** Unit of `ocean_current_velocity`; omitted means km/h. */
  wind_speed_unit?: string | undefined;
}

export interface AirQualityParams {
  /** Variables to return at the current instant, forwarded as the upstream `current`. */
  current?: string[] | undefined;
  /**
   * Which CAMS domain answers: `auto`, `cams_global`, or `cams_europe`. Omitted sends no
   * parameter, so upstream's default domain selection (`auto`) answers.
   */
  domains?: 'auto' | 'cams_global' | 'cams_europe' | undefined;
  end_date?: string | undefined;
  forecast_days?: number | undefined;
  hourly?: string[] | undefined;
  past_days?: number | undefined;
  start_date?: string | undefined;
  timezone?: string | undefined;
}

export interface EnsembleParams {
  /** As on {@link ForecastParams}; every member's column is computed for the same plane. */
  azimuth?: number | undefined;
  /** As on {@link ForecastParams}; the ensemble endpoint also defaults to a land cell. */
  cell_selection?: string | undefined;
  daily?: string[] | undefined;
  /** As on {@link ForecastParams}. */
  elevation?: number | undefined;
  forecast_days?: number | undefined;
  hourly?: string[] | undefined;
  /**
   * Ensemble models to read from. The endpoint has no default, so the tool always sends
   * at least one; with 2+ names every column comes back suffixed with the model.
   */
  models?: string[] | undefined;
  past_days?: number | undefined;
  precipitation_unit?: string | undefined;
  temperature_unit?: string | undefined;
  /** As on {@link ForecastParams}; every member's column is computed for the same plane. */
  tilt?: number | undefined;
  timezone?: string | undefined;
  wind_speed_unit?: string | undefined;
}

export interface FloodParams {
  daily: string[];
  end_date?: string | undefined;
  /**
   * Adds the 50 GloFAS members of `river_discharge` per model as `river_discharge_memberNN`
   * columns. Sent as `ensemble=true` only when true: `false` leaves the parameter off, the
   * request every flood call made before members were offered.
   */
  ensemble?: boolean | undefined;
  forecast_days?: number | undefined;
  models?: string[] | undefined;
  start_date?: string | undefined;
  timezone?: string | undefined;
}

export interface ClimateParams {
  /** As on {@link ForecastParams}; the climate endpoint also defaults to a land cell. */
  cell_selection?: string | undefined;
  daily: string[];
  /** As on {@link ForecastParams}. */
  elevation?: number | undefined;
  end_date: string;
  models?: string[] | undefined;
  precipitation_unit?: string | undefined;
  start_date: string;
  temperature_unit?: string | undefined;
  timezone?: string | undefined;
  wind_speed_unit?: string | undefined;
}

/** At least one of `monthly` and `weekly`; an omitted list leaves its block out of the response. */
export interface SeasonalParams {
  monthly?: string[] | undefined;
  /** Unit of precipitation, snowfall, and the other water depths; omitted means mm (snowfall cm, snow depth m). */
  precipitation_unit?: string | undefined;
  /** Unit of the `_mean` temperatures; omitted means °C. Every temperature anomaly stays in K. */
  temperature_unit?: string | undefined;
  weekly?: string[] | undefined;
  wind_speed_unit?: string | undefined;
}

/**
 * The longest window the seasonal endpoint accepts (218 is refused). Its default of 183
 * days ends before the seventh month SEAS5 forecasts; 217 always reaches it.
 */
const SEASONAL_FORECAST_DAYS = 217;

// ---------------------------------------------------------------------------
// Public service class
// ---------------------------------------------------------------------------

export class OpenMeteoService {
  /**
   * Geocode a place name; returns the raw API response (results key absent on no-match).
   * `country` is an optional ISO 3166-1 alpha-2 code (uppercase) mapped to the upstream
   * `countryCode` filter — narrows matches to that country; omit for a global search.
   */
  async getGeocode(
    name: string,
    count: number,
    language: string,
    country: string | undefined,
    ctx: Context,
  ): Promise<GeocodingResponse> {
    const { geocodingBaseUrl } = getServerConfig();
    const request = openMeteoUrl(geocodingBaseUrl, '/v1/search', {
      name,
      count,
      language,
      countryCode: country,
      format: 'json',
    });
    ctx.log.info('Geocoding place', { name, count, language, country });
    return (await withOpenMeteoRetry<GeocodingResponse>(request, ctx, { operation: 'geocode' }))
      .body;
  }

  /**
   * Forecast endpoint — hourly/daily for up to 16 days forward, 92 days back, as
   * `forecast_days` + `past_days` or a `start_date` + `end_date` range inside that window.
   * Routes to `previousRunsBaseUrl` when any `hourly` or `current` variable ends in
   * `_previous_day0` through `_previous_day7`, returning all requested blocks in one
   * upstream request. The seven time-series methods return {@link Answered} bodies,
   * which carry the instant their `utc_offset_seconds` was read at.
   */
  async getForecast(
    lat: number,
    lon: number,
    params: ForecastParams,
    ctx: Context,
  ): Promise<Answered<WeatherEnvelope>> {
    const { apiBaseUrl, previousRunsBaseUrl } = getServerConfig();
    const previousRuns = hasPreviousRunVariables(params.hourly, params.current);
    const endpoint = previousRuns ? previousRunsBaseUrl : apiBaseUrl;
    const request = buildWeatherUrl(endpoint, '/v1/forecast', lat, lon, params);
    ctx.log.info('Fetching forecast', {
      lat,
      lon,
      forecast_days: params.forecast_days,
      start_date: params.start_date,
      end_date: params.end_date,
      models: params.models,
      ...(previousRuns && { previous_runs: true }),
    });
    return answered(
      await withOpenMeteoRetry<WeatherEnvelope>(request, ctx, {
        operation: 'forecast',
        coordinate: { latitude: lat, longitude: lon },
      }),
    );
  }

  /**
   * Historical archive endpoint — date range required. Omitting `models` selects
   * Open-Meteo's Best Match blend (IFS HRES + ERA5 + ERA5-Land), not pure ERA5.
   * Routes to `satelliteBaseUrl` when `models` names at least one satellite radiation
   * model and every entry is a satellite radiation model or `era5`, keeping one upstream
   * request per call.
   */
  async getHistorical(
    lat: number,
    lon: number,
    params: HistoricalParams,
    ctx: Context,
  ): Promise<Answered<WeatherEnvelope>> {
    const { archiveBaseUrl, satelliteBaseUrl } = getServerConfig();
    const satellite = usesSatelliteRadiationHost(params.models);
    const endpoint = satellite ? satelliteBaseUrl : archiveBaseUrl;
    const request = buildWeatherUrl(endpoint, '/v1/archive', lat, lon, params);
    ctx.log.info('Fetching historical', {
      lat,
      lon,
      start: params.start_date,
      end: params.end_date,
      models: params.models,
      ...(satellite && { satellite_radiation: true }),
    });
    return answered(
      await withOpenMeteoRetry<WeatherEnvelope>(request, ctx, {
        operation: 'historical',
        coordinate: { latitude: lat, longitude: lon },
      }),
    );
  }

  /** Marine endpoint — wave, swell, ocean variables; forecast window or archive range. */
  async getMarine(
    lat: number,
    lon: number,
    params: MarineParams,
    ctx: Context,
  ): Promise<Answered<WeatherEnvelope>> {
    const { marineBaseUrl } = getServerConfig();
    const request = buildWeatherUrl(marineBaseUrl, '/v1/marine', lat, lon, params);
    ctx.log.info('Fetching marine data', {
      lat,
      lon,
      forecast_days: params.forecast_days,
      past_days: params.past_days,
      start_date: params.start_date,
      end_date: params.end_date,
      models: params.models,
    });
    return answered(
      await withOpenMeteoRetry<WeatherEnvelope>(request, ctx, {
        operation: 'marine',
        coordinate: { latitude: lat, longitude: lon },
        models: params.models,
      }),
    );
  }

  /** CAMS Air Quality endpoint — forecast window or archive range. */
  async getAirQuality(
    lat: number,
    lon: number,
    params: AirQualityParams,
    ctx: Context,
  ): Promise<Answered<WeatherEnvelope>> {
    const { airQualityBaseUrl } = getServerConfig();
    const request = buildWeatherUrl(airQualityBaseUrl, '/v1/air-quality', lat, lon, params);
    ctx.log.info('Fetching air quality', {
      lat,
      lon,
      domains: params.domains,
      forecast_days: params.forecast_days,
      past_days: params.past_days,
      start_date: params.start_date,
      end_date: params.end_date,
    });
    return answered(
      await withOpenMeteoRetry<WeatherEnvelope>(request, ctx, {
        operation: 'air-quality',
        coordinate: { latitude: lat, longitude: lon },
      }),
    );
  }

  /** Ensemble forecast endpoint — per-member hourly/daily time series up to 35 days. */
  async getEnsemble(
    lat: number,
    lon: number,
    params: EnsembleParams,
    ctx: Context,
  ): Promise<Answered<EnsembleEnvelope>> {
    const { ensembleBaseUrl } = getServerConfig();
    const request = openMeteoUrl(ensembleBaseUrl, '/v1/ensemble', {
      latitude: lat,
      longitude: lon,
      elevation: params.elevation,
      hourly: params.hourly,
      daily: params.daily,
      models: params.models,
      forecast_days: params.forecast_days,
      past_days: params.past_days,
      temperature_unit: params.temperature_unit,
      wind_speed_unit: params.wind_speed_unit,
      precipitation_unit: params.precipitation_unit,
      cell_selection: params.cell_selection,
      tilt: params.tilt,
      azimuth: params.azimuth,
      timezone: params.timezone ?? 'auto',
    });

    ctx.log.info('Fetching ensemble forecast', {
      lat,
      lon,
      models: params.models,
      forecast_days: params.forecast_days,
    });
    return answered(
      await withOpenMeteoRetry<EnsembleEnvelope>(request, ctx, {
        operation: 'ensemble',
        coordinate: { latitude: lat, longitude: lon },
      }),
    );
  }

  /**
   * GloFAS Flood endpoint — daily river discharge. An omitted `models` reads upstream's
   * `seamless_v4`; with 2+ models every daily column comes back suffixed with the model name.
   */
  async getFlood(
    lat: number,
    lon: number,
    params: FloodParams,
    ctx: Context,
  ): Promise<Answered<FloodEnvelope>> {
    const { floodBaseUrl } = getServerConfig();
    const request = openMeteoUrl(floodBaseUrl, '/v1/flood', {
      latitude: lat,
      longitude: lon,
      daily: params.daily,
      models: params.models,
      ensemble: params.ensemble ? 'true' : undefined,
      forecast_days: params.forecast_days,
      start_date: params.start_date,
      end_date: params.end_date,
      timezone: params.timezone ?? 'GMT',
    });

    ctx.log.info('Fetching flood forecast', {
      lat,
      lon,
      models: params.models,
      ensemble: params.ensemble,
      forecast_days: params.forecast_days,
      start_date: params.start_date,
      end_date: params.end_date,
    });
    return answered(
      await withOpenMeteoRetry<FloodEnvelope>(request, ctx, {
        operation: 'flood',
        coordinate: { latitude: lat, longitude: lon },
      }),
    );
  }

  /**
   * GloFAS Flood multi-coordinate endpoint — daily river discharge for multiple grid
   * cells in one comma-joined request. Normalizes a single-coordinate success body into
   * a one-element array, and returns enveloped HTTP 400 errors untouched so the tool
   * handler classifies them through its error contract.
   */
  async getFloodCells(
    latitudes: number[],
    longitudes: number[],
    params: Omit<FloodParams, 'ensemble'>,
    ctx: Context,
  ): Promise<FloodCellEnvelope[] | FloodErrorEnvelope> {
    const { floodBaseUrl } = getServerConfig();
    const request = openMeteoUrl(floodBaseUrl, '/v1/flood', {
      latitude: latitudes.map(String),
      longitude: longitudes.map(String),
      daily: params.daily,
      models: params.models,
      forecast_days: params.forecast_days,
      start_date: params.start_date,
      end_date: params.end_date,
      timezone: params.timezone ?? 'GMT',
    });

    ctx.log.info('Fetching flood cells', {
      count: latitudes.length,
      models: params.models,
      forecast_days: params.forecast_days,
      start_date: params.start_date,
      end_date: params.end_date,
    });
    const { body } = await withOpenMeteoRetry<
      FloodCellEnvelope[] | FloodCellEnvelope | FloodErrorEnvelope
    >(request, ctx, { operation: 'flood' });
    if (Array.isArray(body)) return body;
    if (isFloodErrorEnvelope(body)) return body;
    return [body];
  }

  /**
   * Climate projection endpoint — bias-corrected daily CMIP6 model data, 1950–2050.
   * With 2+ models, variable columns come back suffixed with the model name
   * (e.g. temperature_2m_max_CMCC_CM2_VHR4); a single or omitted model returns
   * unsuffixed columns. Daily-only — the API has no hourly resolution.
   */
  async getClimate(
    lat: number,
    lon: number,
    params: ClimateParams,
    ctx: Context,
  ): Promise<Answered<WeatherEnvelope>> {
    const { climateBaseUrl } = getServerConfig();
    const request = openMeteoUrl(climateBaseUrl, '/v1/climate', {
      latitude: lat,
      longitude: lon,
      elevation: params.elevation,
      start_date: params.start_date,
      end_date: params.end_date,
      daily: params.daily,
      models: params.models,
      temperature_unit: params.temperature_unit,
      wind_speed_unit: params.wind_speed_unit,
      precipitation_unit: params.precipitation_unit,
      cell_selection: params.cell_selection,
      timezone: params.timezone ?? 'GMT',
    });

    ctx.log.info('Fetching climate projections', {
      lat,
      lon,
      start: params.start_date,
      end: params.end_date,
      models: params.models,
    });
    return answered(
      await withOpenMeteoRetry<WeatherEnvelope>(request, ctx, {
        operation: 'climate',
        coordinate: { latitude: lat, longitude: lon },
      }),
    );
  }

  /**
   * Seasonal forecast endpoint — monthly means and anomalies from ECMWF SEAS5 (this month
   * and the next six) and weekly ones, with probabilities, from EC46 (this week and the
   * next five or six), in one request. No `timezone` is sent: one west of UTC labels every
   * row a day early (2026-12-01 as 2026-11-30) and changes no value.
   */
  async getSeasonal(
    lat: number,
    lon: number,
    params: SeasonalParams,
    ctx: Context,
  ): Promise<SeasonalEnvelope> {
    const { seasonalBaseUrl } = getServerConfig();
    const request = openMeteoUrl(seasonalBaseUrl, '/v1/seasonal', {
      latitude: lat,
      longitude: lon,
      monthly: params.monthly,
      weekly: params.weekly,
      forecast_days: SEASONAL_FORECAST_DAYS,
      temperature_unit: params.temperature_unit,
      wind_speed_unit: params.wind_speed_unit,
      precipitation_unit: params.precipitation_unit,
    });

    ctx.log.info('Fetching seasonal outlook', { lat, lon });
    return (
      await withOpenMeteoRetry<SeasonalEnvelope>(request, ctx, {
        operation: 'seasonal',
        coordinate: { latitude: lat, longitude: lon },
      })
    ).body;
  }

  /**
   * Elevation endpoint — up to 100 coordinate pairs, answered in input order. A point the
   * DEM has no value for comes back `null`. Longitude 180 is sent as -180: the same
   * meridian, which the DEM answers where it has no value at 180.
   */
  async getElevation(
    latitudes: number[],
    longitudes: number[],
    ctx: Context,
  ): Promise<ElevationResponse> {
    const { apiBaseUrl } = getServerConfig();
    const request = openMeteoUrl(apiBaseUrl, '/v1/elevation', {
      latitude: latitudes.map(String),
      longitude: longitudes.map((lon) => String(lon === 180 ? -180 : lon)),
    });
    ctx.log.info('Fetching elevation', { count: latitudes.length });
    return (await withOpenMeteoRetry<ElevationResponse>(request, ctx, { operation: 'elevation' }))
      .body;
  }
}

// ---------------------------------------------------------------------------
// URL builder helpers
// ---------------------------------------------------------------------------

/**
 * One query parameter: a scalar, or a list that goes on the wire as a single
 * comma-joined value. `undefined`, an empty string, and an empty list are omitted
 * from the query.
 */
type QueryValue = string | number | string[] | undefined;

/**
 * Build a request to `path` on `endpoint`: the URL, joining a list parameter with a LITERAL
 * comma, and the `fetch` options the endpoint sends every request with.
 *
 * `URLSearchParams` percent-encodes the comma. Open-Meteo still splits an encoded list
 * that is valid, but rejects one holding a bad name as a single value: it rejects
 * `MRI_AGCM3_2_S%2CBOGUS_MODEL` as `invalid String value MRI_AGCM3_2_S,BOGUS_MODEL`,
 * naming a valid model alongside the bad one and leaving the caller nothing to converge on. The same request with a
 * literal comma is rejected as `invalid String value BOGUS_MODEL` — upstream, the
 * authority on which names exist, isolates the offender itself, so no local catalog
 * has to re-derive it. This holds for every comma-joined parameter the service sends:
 * `models`, `hourly`, `daily`, `monthly`, `weekly`, and the coordinate lists on the
 * elevation endpoint.
 *
 * A valid list still fans out identically — verified per endpoint against the keyless
 * API: per-model suffixed climate columns, per-variable blocks everywhere else,
 * elevations in input order. RFC 3986 lists the comma as a sub-delimiter permitted
 * unencoded in a query value, so this is a legal request rather than a trick.
 *
 * Every character that could alter the query's structure is escaped: `encodeURIComponent`
 * runs per list element and per scalar, so `&`, `=`, `#`, `?`, `%`, whitespace, and any
 * non-ASCII byte are percent-encoded, and no value can add, replace, or truncate a
 * parameter. A comma inside a list element would encode to `%2C`, but none arrives: every
 * tool runs its name lists through `cleanNames`, which splits such an element into the
 * names it joins, before calling the service. What `encodeURIComponent` leaves literal
 * beyond the separator — `!`, `'`, `(`, `)`, `~`, `*`, and a space as `%20` rather than
 * `+` — are all characters RFC 3986 permits unencoded in a query value; none is a
 * delimiter, so none can split a parameter. Keys are literals in this module and need no
 * escaping.
 *
 * An empty value is omitted rather than sent as a bare `key=`. No Open-Meteo parameter
 * reads an empty value as a default: `models=` on the ensemble endpoint is rejected with
 * `No data is available for this location`, pointing the caller at the coordinate for
 * what is an empty field. A schema that admits an empty string (a form-based client
 * sending a blank field) therefore has to reach the wire as an absent parameter, not an
 * empty one.
 *
 * A string `encodeURIComponent` cannot encode — one holding a lone UTF-16 surrogate, which
 * a JSON string escape such as `"\ud800"` delivers — throws a `ValidationError` naming the
 * tool input it came from, before any request is sent. Replacing the surrogate with U+FFFD
 * would send a value the caller never wrote.
 */
function openMeteoUrl(
  { baseUrl, init }: OpenMeteoEndpoint,
  path: string,
  params: Record<string, QueryValue>,
): OpenMeteoRequest {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === '') continue;
    if (Array.isArray(value)) {
      if (value.length === 0) continue;
      parts.push(`${key}=${value.map((element) => encodeValue(key, element)).join(',')}`);
    } else {
      parts.push(`${key}=${encodeValue(key, value)}`);
    }
  }
  return { url: `${baseUrl}${path}?${parts.join('&')}`, init };
}

/**
 * The tool input an upstream list parameter is filled from, where the two names differ —
 * every time-series tool takes `hourly_variables` for `hourly`, and so on. Every other
 * parameter a caller's text can reach (`name`, `language`, `timezone`, `models`) keeps
 * its tool input's name.
 */
const INPUT_FIELD: Readonly<Record<string, string>> = {
  current: 'current_variables',
  daily: 'daily_variables',
  hourly: 'hourly_variables',
  minutely_15: 'minutely_15_variables',
  monthly: 'monthly_variables',
  weekly: 'weekly_variables',
};

/** One scalar or list element of {@link openMeteoUrl}, percent-encoded. */
function encodeValue(key: string, value: string | number): string {
  if (typeof value === 'string' && !value.isWellFormed()) {
    throw validationError(
      `${INPUT_FIELD[key] ?? key} contains a lone UTF-16 surrogate (half of a surrogate pair), which cannot be sent in a request URL. Remove it, or send the whole character.`,
    );
  }
  return encodeURIComponent(value);
}

/**
 * The union of query fields the four columnar weather endpoints accept. Each of
 * {@link ForecastParams}, {@link HistoricalParams}, {@link MarineParams}, and
 * {@link AirQualityParams} is assignable to it, so {@link buildWeatherUrl} reads them
 * without casting through `Record<string, unknown>`; a field an endpoint does not
 * declare is simply never present, and an absent field is omitted from the query.
 */
interface WeatherQueryParams {
  azimuth?: number | undefined;
  cell_selection?: string | undefined;
  current?: string[] | undefined;
  daily?: string[] | undefined;
  domains?: string | undefined;
  elevation?: number | undefined;
  end_date?: string | undefined;
  forecast_days?: number | undefined;
  hourly?: string[] | undefined;
  length_unit?: string | undefined;
  minutely_15?: string[] | undefined;
  models?: string[] | undefined;
  past_days?: number | undefined;
  precipitation_unit?: string | undefined;
  start_date?: string | undefined;
  temperature_unit?: string | undefined;
  tilt?: number | undefined;
  timezone?: string | undefined;
  wind_speed_unit?: string | undefined;
}

function buildWeatherUrl(
  endpoint: OpenMeteoEndpoint,
  path: string,
  lat: number,
  lon: number,
  params: WeatherQueryParams,
): OpenMeteoRequest {
  return openMeteoUrl(endpoint, path, {
    latitude: lat,
    longitude: lon,
    elevation: params.elevation,
    current: params.current,
    hourly: params.hourly,
    minutely_15: params.minutely_15,
    daily: params.daily,
    models: params.models,
    domains: params.domains,
    start_date: params.start_date,
    end_date: params.end_date,
    forecast_days: params.forecast_days,
    past_days: params.past_days,
    temperature_unit: params.temperature_unit,
    wind_speed_unit: params.wind_speed_unit,
    precipitation_unit: params.precipitation_unit,
    length_unit: params.length_unit,
    cell_selection: params.cell_selection,
    tilt: params.tilt,
    azimuth: params.azimuth,
    timezone: params.timezone ?? 'auto',
  });
}

// ---------------------------------------------------------------------------
// Init/accessor pattern
// ---------------------------------------------------------------------------

let _service: OpenMeteoService | undefined;

export function initOpenMeteoService(): void {
  _service = new OpenMeteoService();
}

export function getOpenMeteoService(): OpenMeteoService {
  if (!_service)
    throw new Error('OpenMeteoService not initialized — call initOpenMeteoService() in setup()');
  return _service;
}

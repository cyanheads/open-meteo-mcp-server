/**
 * @fileoverview Pins the bound that request URLs and credentials never leave the Open-Meteo
 * client: no error it throws — nor any error on that error's cause chain — holds the request
 * URL or a request header in any field, and no `ctx.log` record it writes names either.
 * Every endpoint is configured with markers so a leak of a path segment or a header shows up
 * in the serialized output.
 * @module tests/services/open-meteo-service-redaction.test
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, type MockContextLogger } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getOpenMeteoService,
  initOpenMeteoService,
} from '@/services/open-meteo/open-meteo-service.js';
import { causeChain, chainText } from '../helpers/cause-chain.js';
import { MARKER_BASE, MARKER_INIT, URL_MARKERS } from '../helpers/marker-config.js';

vi.mock('@/config/server-config.js', () => import('../helpers/marker-config.js'));

const fetchMock = vi.fn();

const respondWith = (body: string, status = 200): void => {
  fetchMock.mockImplementation(() => Promise.resolve(new Response(body, { status })));
};

/** The `ctx.log` records a mock context collected. */
const logCalls = (ctx: Context) => (ctx.log as MockContextLogger).calls;

/** `{ code, message, data }` of each McpError on the chain, for exact comparison. */
function mcpChain(error: unknown): { code: number; message: string; data: unknown }[] {
  return causeChain(error)
    .filter((e): e is McpError => e instanceof McpError)
    .map((e) => ({ code: e.code, message: e.message, data: e.data ?? {} }));
}

const forecast = (ctx: Context) =>
  getOpenMeteoService().getForecast(47.6, -122.3, { hourly: ['temperature_2m'] }, ctx);

type ChainLink = ReturnType<typeof mcpChain>[number];

/** A 4xx that is not an input rejection: one link, carrying the status and nothing of the body. */
const rejected = (status: number): ChainLink => ({
  code: JsonRpcErrorCode.ServiceUnavailable,
  message: `Open-Meteo answered HTTP ${status} without an input rejection, so the request's arguments did not cause this.`,
  data: { reason: 'upstream_rejected', status, retryable: false },
});

/**
 * The chain a retried failure ends as: the service's exhaustion error (its reason named
 * by the last attempt's code), wrapping the framework `withRetry` exhaustion error (which
 * spreads the last attempt's `data`), wrapping the last attempt's own error.
 */
function exhausted(last: ChainLink): ChainLink[] {
  return [
    {
      code: JsonRpcErrorCode.ServiceUnavailable,
      message: 'Open-Meteo API unavailable after 3 attempts.',
      data: {
        reason:
          last.code === JsonRpcErrorCode.Timeout ? 'upstream_timeout' : 'upstream_unavailable',
        retryAttempts: 3,
      },
    },
    {
      code: last.code,
      message: `${last.message} (failed after 3 attempts)`,
      data: { ...(last.data as object), operation: 'forecast', retryAttempts: 3 },
    },
    last,
  ];
}

describe('OpenMeteoService keeps request URLs out of error data and logs (#59)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', fetchMock);
    initOpenMeteoService();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // A retried case (`calls: 3`) lists only its last attempt's error; exhausted() adds the wrappers.
  it.each([
    {
      name: '429 with an envelope',
      arrange: () =>
        respondWith(
          '{"error":true,"reason":"Minutely API request limit exceeded. Please try again in one minute."}',
          429,
        ),
      call: (ctx: Context) => getOpenMeteoService().getGeocode('Seattle', 5, 'en', undefined, ctx),
      calls: 1,
      chain: [
        {
          code: JsonRpcErrorCode.RateLimited,
          message:
            'Open-Meteo rate limit reached: Minutely API request limit exceeded. Please try again in one minute. Retrying immediately returns the same response.',
          data: { reason: 'rate_limited' },
        },
      ],
    },
    {
      name: '429 without an envelope',
      arrange: () => respondWith('Too Many Requests', 429),
      call: forecast,
      calls: 1,
      chain: [
        {
          code: JsonRpcErrorCode.RateLimited,
          message:
            "Open-Meteo rate limit reached (HTTP 429). Open-Meteo's free API has per-minute, per-hour, and per-day limits, and how long the wait is depends on which one was reached. Retrying immediately returns the same response.",
          data: { reason: 'rate_limited' },
        },
      ],
    },
    {
      name: 'coverage gap through the nan body',
      arrange: () =>
        respondWith(
          '{"latitude":nan,"longitude":nan,"generationtime_ms":0.0035,"utc_offset_seconds":0,"timezone":"GMT","timezone_abbreviation":"GMT"}',
        ),
      call: (ctx: Context) =>
        getOpenMeteoService().getEnsemble(
          47.6,
          -122.3,
          { hourly: ['temperature_2m'], models: ['icon_eu_eps'] },
          ctx,
        ),
      calls: 1,
      chain: [
        {
          code: JsonRpcErrorCode.ValidationError,
          message:
            "Open-Meteo returned no data for this location (47.6, -122.3) — the response carried nan coordinates and no data blocks, which is how a regional model reports a coordinate outside the area it covers. Switch to a model whose domain includes this coordinate (any global model does), or omit models to use the tool's global default. Retrying returns the same response.",
          data: { reason: 'coverage_gap' },
        },
      ],
    },
    {
      name: 'coverage gap through the no-data envelope',
      arrange: () =>
        respondWith('{"error":true,"reason":"No data is available for this location"}', 400),
      call: (ctx: Context) =>
        getOpenMeteoService().getMarine(-90, 0, { hourly: ['wave_height'] }, ctx),
      calls: 1,
      chain: [
        {
          code: JsonRpcErrorCode.ValidationError,
          message:
            'Open-Meteo returned no data for this location (-90, 0). A point on land or under sea ice has no wave data from any model, so there the remedy is a coordinate in open water. For a point in open water, name a model in models: the default blend has gaps a single wave model can fill. Retrying returns the same response.',
          data: { reason: 'coverage_gap' },
        },
      ],
    },
    {
      name: '4xx without an envelope',
      arrange: () => respondWith('{}', 404),
      call: forecast,
      calls: 1,
      chain: [rejected(404)],
    },
    {
      name: '4xx error page that echoes the request URL',
      arrange: () =>
        respondWith(
          `<!DOCTYPE html><html><body><h1>403 Forbidden</h1><p>${MARKER_BASE}/v1/forecast?latitude=47.6</p></body></html>`,
          403,
        ),
      call: forecast,
      calls: 1,
      chain: [rejected(403)],
    },
    {
      name: '4xx JSON body that echoes the request URL',
      arrange: () =>
        respondWith(JSON.stringify({ error: true, reason: `No route for ${MARKER_BASE}` }), 404),
      call: (ctx: Context) =>
        getOpenMeteoService().getFlood(47.6, -122.3, { daily: ['river_discharge'] }, ctx),
      calls: 1,
      chain: [rejected(404)],
    },
    {
      name: '4xx JSON null',
      arrange: () => respondWith('null', 401),
      call: forecast,
      calls: 1,
      chain: [rejected(401)],
    },
    {
      name: '414 page that echoes the request URL',
      arrange: () =>
        respondWith(
          `<html><head><title>414 Request-URI Too Large</title></head><body>${MARKER_BASE}/v1/forecast?latitude=47.6</body></html>`,
          414,
        ),
      call: forecast,
      calls: 1,
      chain: [
        {
          code: JsonRpcErrorCode.ValidationError,
          message:
            "Open-Meteo refused the request as too long (HTTP 414): the URL built from this call's arguments is longer than its server accepts.",
          data: { reason: 'request_too_long' },
        },
      ],
    },
    {
      name: 'enveloped 400 on geocoding',
      arrange: () =>
        respondWith('{"reason":"Parameter count must be between 1 and 100.","error":true}', 400),
      call: (ctx: Context) => getOpenMeteoService().getGeocode('Seattle', 5, 'en', undefined, ctx),
      calls: 1,
      chain: [
        {
          code: JsonRpcErrorCode.ValidationError,
          message: 'Open-Meteo rejected the request: Parameter count must be between 1 and 100.',
          data: { reason: 'input_rejected' },
        },
      ],
    },
    {
      name: 'enveloped 400 on elevation',
      arrange: () =>
        respondWith(
          '{"reason":"Latitude must be in range of -90 to 90°. Given: 91.0.","error":true}',
          400,
        ),
      call: (ctx: Context) => getOpenMeteoService().getElevation([47.6], [-122.3], ctx),
      calls: 1,
      chain: [
        {
          code: JsonRpcErrorCode.ValidationError,
          message:
            'Open-Meteo rejected the request: Latitude must be in range of -90 to 90°. Given: 91.0.',
          data: { reason: 'input_rejected' },
        },
      ],
    },
    {
      name: 'CDN HTML page, retried to exhaustion',
      arrange: () => respondWith('<!DOCTYPE html><html><body>502</body></html>', 502),
      call: forecast,
      calls: 3,
      chain: [
        {
          code: JsonRpcErrorCode.ServiceUnavailable,
          message: 'Open-Meteo API returned HTML instead of JSON. Retry shortly.',
          data: {},
        },
      ],
    },
    {
      name: 'unparseable JSON, retried to exhaustion',
      arrange: () => respondWith('{"latitude":47.6,"hourly":{"time":['),
      call: forecast,
      calls: 3,
      chain: [
        {
          code: JsonRpcErrorCode.ServiceUnavailable,
          message: 'Open-Meteo API returned unparseable response.',
          data: {},
        },
      ],
    },
    {
      name: '5xx envelope, retried to exhaustion',
      arrange: () => respondWith('{"error":true,"reason":"upstream down"}', 503),
      call: forecast,
      calls: 3,
      chain: [
        {
          code: JsonRpcErrorCode.ServiceUnavailable,
          message: 'Open-Meteo API error: upstream down',
          data: { status: 503 },
        },
      ],
    },
    {
      name: 'generic 5xx without an envelope, retried to exhaustion',
      arrange: () => respondWith('{}', 503),
      call: forecast,
      calls: 3,
      chain: [
        {
          code: JsonRpcErrorCode.ServiceUnavailable,
          message: 'Open-Meteo API returned 503.',
          data: {},
        },
      ],
    },
    {
      name: 'timeout, retried to exhaustion',
      arrange: () =>
        fetchMock.mockImplementation(() =>
          Promise.reject(new DOMException('The operation timed out.', 'TimeoutError')),
        ),
      call: forecast,
      calls: 3,
      chain: [
        {
          code: JsonRpcErrorCode.Timeout,
          message: 'Open-Meteo request timed out after 15s.',
          data: {},
        },
      ],
    },
    {
      name: 'network failure, retried to exhaustion',
      arrange: () =>
        fetchMock.mockImplementation(() => Promise.reject(new TypeError('fetch failed'))),
      call: forecast,
      calls: 3,
      chain: [
        {
          code: JsonRpcErrorCode.ServiceUnavailable,
          message: 'Open-Meteo API unreachable.',
          data: {},
        },
      ],
    },
  ])(
    '$name: unchanged message and code, no URL in data',
    async ({ arrange, call, calls, chain }) => {
      arrange();
      const ctx = createMockContext();

      const error = await call(ctx).catch((e: unknown) => e);

      const [last] = chain;
      expect(mcpChain(error)).toEqual(calls === 1 || !last ? chain : exhausted(last));
      for (const link of mcpChain(error)) {
        expect(link.data).not.toHaveProperty('url');
        for (const marker of URL_MARKERS) expect(JSON.stringify(link.data)).not.toContain(marker);
      }
      expect(fetchMock).toHaveBeenCalledTimes(calls);
      // The service's own log records never name the request URL or its base.
      for (const marker of URL_MARKERS) {
        expect(JSON.stringify(logCalls(ctx))).not.toContain(marker);
      }
    },
  );

  /**
   * What each runtime's `fetch` rejects with, as recorded from it, over the URL it was given.
   * Bun carries that URL on `path`; Node quotes it in the message for a URL it refuses, and
   * for a refused `localhost` nests one error per address in an unnamed `AggregateError`.
   */
  describe('a transport failure, whose original error can hold the request URL', () => {
    const coded = (error: Error, fields: Record<string, unknown>) => Object.assign(error, fields);
    const nodeFailure = (cause: Error) => new TypeError('fetch failed', { cause });
    const refused = (address: string) =>
      coded(new Error(`connect ECONNREFUSED ${address}`), { code: 'ECONNREFUSED' });

    it.each<[string, (url: string) => unknown, { name: string; message: string; code?: string }]>([
      [
        'Node, a refused connection',
        () => nodeFailure(refused('10.0.0.7:9')),
        { name: 'Error', message: 'connect ECONNREFUSED 10.0.0.7:9', code: 'ECONNREFUSED' },
      ],
      [
        'Node, a refused localhost',
        () =>
          nodeFailure(
            coded(new AggregateError([refused('::1:9'), refused('10.0.0.7:9')]), {
              code: 'ECONNREFUSED',
            }),
          ),
        { name: 'Error', message: 'connect ECONNREFUSED ::1:9', code: 'ECONNREFUSED' },
      ],
      [
        'Node, a failed DNS lookup',
        () =>
          nodeFailure(
            coded(new Error('getaddrinfo ENOTFOUND om.invalid'), {
              code: 'ENOTFOUND',
              hostname: 'om.invalid',
            }),
          ),
        { name: 'Error', message: 'getaddrinfo ENOTFOUND om.invalid', code: 'ENOTFOUND' },
      ],
      [
        'Node, a URL it refuses',
        (url) => new TypeError(`Request cannot be constructed from a URL that includes ${url}`),
        { name: 'TypeError', message: 'fetch failed' },
      ],
      [
        'Bun, a refused connection',
        (url) =>
          coded(new TypeError('ECONNREFUSED: Unable to connect.'), {
            code: 'ECONNREFUSED',
            path: url,
          }),
        {
          name: 'TypeError',
          message: 'ECONNREFUSED: Unable to connect.',
          code: 'ECONNREFUSED',
        },
      ],
      [
        'Bun, a reset',
        (url) =>
          coded(new TypeError('ECONNRESET: The socket connection was closed unexpectedly.'), {
            code: 'ECONNRESET',
            path: url,
          }),
        {
          name: 'TypeError',
          message: 'ECONNRESET: The socket connection was closed unexpectedly.',
          code: 'ECONNRESET',
        },
      ],
      [
        'Bun, a message quoting the URL',
        (url) =>
          coded(new Error(`UnexpectedRedirect fetching "${url}"`), { code: 'UnexpectedRedirect' }),
        { name: 'Error', message: 'fetch failed', code: 'UnexpectedRedirect' },
      ],
      [
        'either, a timeout',
        () => new DOMException('The operation timed out.', 'TimeoutError'),
        { name: 'TimeoutError', message: 'The operation timed out.' },
      ],
    ])('%s: keeps its name, message, and code, and no URL', async (_label, fail, kept) => {
      fetchMock.mockImplementation((url: string) => Promise.reject(fail(url)));
      const ctx = createMockContext();

      const error = await forecast(ctx).catch((e: unknown) => e);

      const root = causeChain(error).at(-1) as Error & { code?: unknown };
      expect({ name: root.name, message: root.message, code: root.code }).toEqual({
        code: undefined,
        ...kept,
      });
      const held = chainText(error);
      for (const leak of [...URL_MARKERS, '/v1/forecast', 'latitude=']) {
        expect(held).not.toContain(leak);
        expect(JSON.stringify(logCalls(ctx))).not.toContain(leak);
      }
    });
  });

  it('logs each retry as { operation, attempt } and nothing URL-shaped', async () => {
    respondWith('{"error":true,"reason":"upstream down"}', 503);
    const ctx = createMockContext();

    await getOpenMeteoService()
      .getHistorical(
        47.6,
        -122.3,
        { start_date: '2024-07-01', end_date: '2024-07-02', hourly: ['temperature_2m'] },
        ctx,
      )
      .catch(() => undefined);

    const retries = logCalls(ctx).filter((call) => call.msg === 'Retrying Open-Meteo request');
    expect(retries).toEqual([
      {
        level: 'info',
        msg: 'Retrying Open-Meteo request',
        data: { operation: 'historical', attempt: 1 },
      },
      {
        level: 'info',
        msg: 'Retrying Open-Meteo request',
        data: { operation: 'historical', attempt: 2 },
      },
    ]);
    expect(JSON.stringify(logCalls(ctx))).not.toMatch(/https?:\/\//);
  });

  it('sends the configured base URL and headers to fetch — both are used, only never reported', async () => {
    respondWith('{"latitude":47.6,"longitude":-122.3,"hourly":{"time":[]}}');

    await forecast(createMockContext());

    const prefix = `${MARKER_BASE}/v1/forecast?`;
    expect(String(fetchMock.mock.calls[0]?.[0]).slice(0, prefix.length)).toBe(prefix);
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject(MARKER_INIT);
  });

  it('tags a forecast coverage gap coverage_gap and nothing else, whichever tool declares it (#77, #80)', async () => {
    // The tag is the service's, independent of the endpoint: a tool that declares
    // coverage_gap gets its recovery filled; one that does not still sees the reason.
    // The forecast endpoint takes models, so its message carries the switch-models recovery.
    respondWith('{"error":true,"reason":"No data is available for this location"}', 400);

    const error = await forecast(createMockContext()).catch((e: unknown) => e);

    expect(mcpChain(error)).toEqual([
      {
        code: JsonRpcErrorCode.ValidationError,
        message:
          "Open-Meteo returned no data for this location (47.6, -122.3). Switch to a model whose domain includes this coordinate (any global model does), or omit models to use the tool's global default. Retrying returns the same response.",
        data: { reason: 'coverage_gap' },
      },
    ]);
  });
});

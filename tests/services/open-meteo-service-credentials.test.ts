/**
 * @fileoverview What the Open-Meteo client gives `fetch` when a base URL holds credentials or
 * an API key is set: the address without either, and each as a header on the endpoint it
 * belongs to. The assertions read the arguments of `fetch` because the failure they guard
 * against is one runtime's own: Node's `fetch` refuses a URL holding credentials, Bun's does
 * not. The loopback cases then run the runtime's real `fetch`.
 * @module tests/services/open-meteo-service-credentials.test
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Context } from '@cyanheads/mcp-ts-core';
import { McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OpenMeteoService } from '@/services/open-meteo/open-meteo-service.js';
import { causeChain, chainText } from '../helpers/cause-chain.js';

const KEY = 'fake-key-MARKER';
const LAT = 47.6;
const LON = -122.3;

const ENV_VARS = [
  'OPEN_METEO_API_KEY',
  'OPEN_METEO_API_BASE_URL',
  'OPEN_METEO_ARCHIVE_BASE_URL',
  'OPEN_METEO_MARINE_BASE_URL',
  'OPEN_METEO_AIR_QUALITY_BASE_URL',
  'OPEN_METEO_GEOCODING_BASE_URL',
  'OPEN_METEO_ENSEMBLE_BASE_URL',
  'OPEN_METEO_FLOOD_BASE_URL',
  'OPEN_METEO_CLIMATE_BASE_URL',
  'OPEN_METEO_PREVIOUS_RUNS_BASE_URL',
  'OPEN_METEO_SEASONAL_BASE_URL',
  'OPEN_METEO_SATELLITE_BASE_URL',
] as const;

type Call = (service: OpenMeteoService, ctx: Context) => Promise<unknown>;

const elevation: Call = (service, ctx) => service.getElevation([LAT], [LON], ctx);

/** Every address the service requests, each with the call that reaches it. */
const OPERATIONS: [name: string, address: string, call: Call][] = [
  [
    'geocode',
    'geocoding-api.open-meteo.com/v1/search',
    (s, ctx) => s.getGeocode('x', 1, 'en', undefined, ctx),
  ],
  [
    'forecast',
    'api.open-meteo.com/v1/forecast',
    (s, ctx) => s.getForecast(LAT, LON, { hourly: ['temperature_2m'] }, ctx),
  ],
  [
    'previous runs',
    'previous-runs-api.open-meteo.com/v1/forecast',
    (s, ctx) => s.getForecast(LAT, LON, { hourly: ['temperature_2m_previous_day1'] }, ctx),
  ],
  [
    'historical',
    'archive-api.open-meteo.com/v1/archive',
    (s, ctx) =>
      s.getHistorical(LAT, LON, { start_date: '2024-07-01', end_date: '2024-07-02' }, ctx),
  ],
  [
    'satellite radiation',
    'satellite-api.open-meteo.com/v1/archive',
    (s, ctx) =>
      s.getHistorical(
        LAT,
        LON,
        { start_date: '2025-06-10', end_date: '2025-06-10', models: ['noaa_goes19'] },
        ctx,
      ),
  ],
  ['marine', 'marine-api.open-meteo.com/v1/marine', (s, ctx) => s.getMarine(LAT, LON, {}, ctx)],
  [
    'air quality',
    'air-quality-api.open-meteo.com/v1/air-quality',
    (s, ctx) => s.getAirQuality(LAT, LON, {}, ctx),
  ],
  [
    'ensemble',
    'ensemble-api.open-meteo.com/v1/ensemble',
    (s, ctx) => s.getEnsemble(LAT, LON, {}, ctx),
  ],
  [
    'flood',
    'flood-api.open-meteo.com/v1/flood',
    (s, ctx) => s.getFlood(LAT, LON, { daily: ['river_discharge'] }, ctx),
  ],
  [
    'climate',
    'climate-api.open-meteo.com/v1/climate',
    (s, ctx) =>
      s.getClimate(
        LAT,
        LON,
        { daily: ['temperature_2m_max'], start_date: '2049-01-01', end_date: '2049-01-02' },
        ctx,
      ),
  ],
  [
    'seasonal',
    'seasonal-api.open-meteo.com/v1/seasonal',
    (s, ctx) => s.getSeasonal(LAT, LON, {}, ctx),
  ],
  ['elevation', 'api.open-meteo.com/v1/elevation', elevation],
];

/** The service over the stubbed environment: its config caches the first parse, so each load is fresh. */
async function loadService(env: Partial<Record<(typeof ENV_VARS)[number], string>>) {
  for (const name of ENV_VARS) vi.stubEnv(name, env[name]);
  vi.resetModules();
  const { OpenMeteoService } = await import('@/services/open-meteo/open-meteo-service.js');
  return new OpenMeteoService();
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('what fetch is given (#146, #147)', () => {
  const fetchMock = vi.fn();

  /** The one request made, as `{ url, options }` with the per-attempt signal set aside. */
  const sent = () => {
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, { signal, ...options }] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(signal).toBeInstanceOf(AbortSignal);
    return { url, options };
  };

  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockImplementation(() => Promise.resolve(new Response('{"elevation":[1]}')));
    vi.stubGlobal('fetch', fetchMock);
  });

  it.each(OPERATIONS)(
    'sends %s to its customer host with the key in a header, never in the URL, following no redirect',
    async (_name, address, call) => {
      await call(await loadService({ OPEN_METEO_API_KEY: KEY }), createMockContext());

      const { url, options } = sent();
      expect(url.slice(0, url.indexOf('?'))).toBe(`https://customer-${address}`);
      expect(url).not.toMatch(/MARKER|apikey/i);
      expect(options).toEqual({ headers: { 'x-api-key': KEY }, redirect: 'manual' });
    },
  );

  it.each(OPERATIONS)(
    'sends %s to its public host with nothing added when no key is set',
    async (_name, address, call) => {
      await call(await loadService({}), createMockContext());

      const { url, options } = sent();
      expect(url.slice(0, url.indexOf('?'))).toBe(`https://${address}`);
      expect(options).toEqual({});
    },
  );

  it.each([
    ['http://user:p%40ss@127.0.0.1:9999/base', 'http://127.0.0.1:9999/base/v1/elevation'],
    ['http://user:p%40ss@127.0.0.1:9999/base/', 'http://127.0.0.1:9999/base/v1/elevation'],
    ['http://user:p%40ss@127.0.0.1:9999', 'http://127.0.0.1:9999/v1/elevation'],
    [
      'https://user:p%40ss@proxy.example.com/?https://api.open-meteo.com',
      'https://proxy.example.com/?https://api.open-meteo.com/v1/elevation',
    ],
  ])('takes the credentials out of %s and sends them as Basic auth', async (base, address) => {
    await elevation(await loadService({ OPEN_METEO_API_BASE_URL: base }), createMockContext());

    expect(sent()).toEqual({
      url: `${address}?latitude=47.6&longitude=-122.3`,
      // base64 of user:p@ss
      options: { headers: { authorization: 'Basic dXNlcjpwQHNz' } },
    });
  });

  it.each([
    'http://127.0.0.1:9999',
    'https://proxy.example.com/open-meteo',
    'https://proxy.example.com/?https://api.open-meteo.com',
    'https://open-meteo.com.evil.example',
  ])('never sends the key to %s', async (base) => {
    const service = await loadService({ OPEN_METEO_API_KEY: KEY, OPEN_METEO_API_BASE_URL: base });
    await elevation(service, createMockContext());

    expect(sent()).toEqual({
      url: `${base}/v1/elevation?latitude=47.6&longitude=-122.3`,
      options: {},
    });
  });
});

describe('over a real connection (#146, #147)', () => {
  let server: Server;
  let origin: string;
  let handle: (request: IncomingMessage, response: ServerResponse) => void;
  let requests: { url: string | undefined; headers: IncomingMessage['headers'] }[];

  const listen = () =>
    new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));

  beforeEach(async () => {
    requests = [];
    handle = (_request, response) => response.end('{"elevation":[12]}');
    server = createServer((request, response) => {
      requests.push({ url: request.url, headers: request.headers });
      handle(request, response);
    });
    await listen();
    origin = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it('reaches a credentialed base URL with the header its credentials make', async () => {
    const service = await loadService({
      OPEN_METEO_API_BASE_URL: `http://user:p%40ss@${origin}/base`,
    });

    await expect(elevation(service, createMockContext())).resolves.toEqual({ elevation: [12] });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe('/base/v1/elevation?latitude=47.6&longitude=-122.3');
    const [scheme, value] = (requests[0]?.headers.authorization ?? '').split(' ');
    expect(scheme).toBe('Basic');
    expect(Buffer.from(value ?? '', 'base64').toString('utf8')).toBe('user:p@ss');
  });

  it('follows a redirect off a credentialed base URL without its credentials', async () => {
    let received: IncomingMessage['headers'] | undefined;
    const elsewhere = createServer((request, response) => {
      received = request.headers;
      response.end('{"elevation":[12]}');
    });
    await new Promise<void>((resolve) => elsewhere.listen(0, '127.0.0.1', () => resolve()));
    const { port } = elsewhere.address() as AddressInfo;
    handle = (_request, response) => {
      response.writeHead(302, { location: `http://127.0.0.1:${port}/` });
      response.end();
    };
    try {
      const service = await loadService({ OPEN_METEO_API_BASE_URL: `http://user:pw@${origin}` });

      await expect(elevation(service, createMockContext())).resolves.toEqual({ elevation: [12] });
      expect(requests[0]?.headers.authorization).toBe('Basic dXNlcjpwdw==');
      expect(received).toBeDefined();
      expect(received).not.toHaveProperty('authorization');
    } finally {
      elsewhere.closeAllConnections();
      await new Promise((resolve) => elsewhere.close(resolve));
    }
  });

  it('does not follow a redirect that a request carrying the key gets', async () => {
    const service = await loadService({ OPEN_METEO_API_KEY: KEY });
    // The key goes to https://customer-api.open-meteo.com alone; that host is stood in for here.
    const realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', (url: string, init: RequestInit) =>
      realFetch(url.replace('https://customer-api.open-meteo.com', `http://${origin}`), init),
    );
    handle = (request, response) => {
      if (request.url === '/stolen') return response.end('{"elevation":[0]}');
      response.writeHead(302, { location: `http://localhost:${origin.split(':')[1]}/stolen` });
      return response.end();
    };

    const error = await elevation(service, createMockContext()).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(McpError);
    expect((error as McpError).data).toEqual({
      reason: 'upstream_rejected',
      status: 302,
      retryable: false,
    });
    expect(requests.map(({ url }) => url)).toEqual([
      '/v1/elevation?latitude=47.6&longitude=-122.3',
    ]);
    expect(requests[0]?.headers['x-api-key']).toBe(KEY);
  });

  it.each([
    ['a reset', async () => {}, () => server],
    [
      'a refused connection',
      () => new Promise<void>((resolve) => server.close(() => resolve())),
      () => server,
    ],
  ])(
    'keeps the request URL and the credentials off the whole cause chain of %s, and its code on it',
    async (label, arrange) => {
      handle = (request) => request.socket.destroy();
      await arrange();
      const service = await loadService({
        OPEN_METEO_API_BASE_URL: `http://user:p%40ss-MARKER@${origin}/tok-MARKER`,
      });

      const error = await elevation(service, createMockContext()).catch((e: unknown) => e);
      if (label === 'a refused connection') await listen();

      expect(error).toMatchObject({ data: { reason: 'upstream_unavailable', retryAttempts: 3 } });
      expect(chainText(error)).not.toMatch(/MARKER|\/v1\/|latitude=|:\/\/127|dXNlc/);
      const root = causeChain(error).at(-1) as { code?: unknown };
      expect(root.code).toEqual(expect.any(String));
    },
  );
});

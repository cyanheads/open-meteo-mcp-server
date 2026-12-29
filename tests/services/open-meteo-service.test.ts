/**
 * @fileoverview Tests for the Open-Meteo HTTP client — request encoding and the
 * retryable/non-retryable classification of upstream responses — plus the columnar
 * reshape helpers the tool handlers apply to what it returns.
 * @module tests/services/open-meteo-service.test
 */

import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { openmeteoGetEnsembleTool } from '@/mcp-server/tools/definitions/get-ensemble.tool.js';
import { openmeteoGetForecastTool } from '@/mcp-server/tools/definitions/get-forecast.tool.js';
import { openmeteoGetMarineTool } from '@/mcp-server/tools/definitions/get-marine.tool.js';
import { formatRecord, formatUnits, reshapeColumnar } from '@/mcp-server/tools/reshape-utils.js';
import {
  type ForecastParams,
  getOpenMeteoService,
  type HistoricalParams,
  initOpenMeteoService,
} from '@/services/open-meteo/open-meteo-service.js';
import { cpuMicrosPerCall } from '../helpers/cpu-time.js';
import { wireError } from '../helpers/wire-error.js';

const fetchMock = vi.fn();

/** The requested URLs, in call order. */
const requestedUrls = (): string[] => fetchMock.mock.calls.map(([url]) => String(url));

/**
 * Answer every request with `body` — a fresh `Response` per call, since a body can
 * only be read once and the retry path reads one per attempt. Bodies here are raw
 * strings: the cases under test are not all valid JSON.
 */
const respondWith = (body: string, status = 200): void => {
  fetchMock.mockImplementation(() => Promise.resolve(new Response(body, { status })));
};

const OK_ENSEMBLE_BODY = JSON.stringify({
  latitude: 47.6,
  longitude: -122.3,
  elevation: 59,
  timezone: 'America/Los_Angeles',
  hourly_units: { time: 'iso8601', temperature_2m: '°C' },
  hourly: { time: ['2026-07-30T00:00'], temperature_2m: [15.2] },
});

describe('OpenMeteoService upstream classification', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', fetchMock);
    initOpenMeteoService();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('surfaces a nan-coordinate body as a non-retryable input error, with no retry burn (#33)', async () => {
    /*
     * Live body from a regional ensemble model queried outside its domain — HTTP 200,
     * a bare `nan` where each coordinate belongs, no data blocks. `nan` is not valid
     * JSON, so this used to reach JSON.parse, be classified ServiceUnavailable, and
     * burn all three attempts before reporting a transient outage for an input error
     * that can never succeed.
     */
    respondWith(
      '{"latitude":nan,"longitude":nan,"generationtime_ms":0.0035,"utc_offset_seconds":0,"timezone":"GMT","timezone_abbreviation":"GMT"}',
    );
    const ctx = createMockContext();

    const error = await getOpenMeteoService()
      .getEnsemble(47.6, -122.3, { hourly: ['temperature_2m'], models: ['icon_eu_eps'] }, ctx)
      .catch((e: Error) => e);

    expect(error).toMatchObject({ code: JsonRpcErrorCode.ValidationError });
    if (!(error instanceof Error)) throw new Error('Expected getEnsemble to reject');
    expect(error.message).toContain('no data for this location');
    expect(error.message).toContain('global model');
    expect(error.message).not.toContain('unavailable after');
    // The refused coordinate rides along, so the caller sees which input was rejected (#45).
    expect(error.message).toContain('47.6, -122.3');
    // The decisive part: one attempt, not three.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('still retries a genuine transient failure to exhaustion (#33)', async () => {
    // A 5xx is the failure the retry loop exists for — narrowing the nan case must
    // not touch it.
    respondWith('{"error":true,"reason":"upstream down"}', 503);
    const ctx = createMockContext();

    const error = await getOpenMeteoService()
      .getEnsemble(47.6, -122.3, { hourly: ['temperature_2m'] }, ctx)
      .catch((e: Error) => e);

    expect(error).toMatchObject({ code: JsonRpcErrorCode.ServiceUnavailable });
    if (!(error instanceof Error)) throw new Error('Expected getEnsemble to reject');
    expect(error.message).toContain('unavailable after 3 attempts');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('surfaces a 429 as a rate limit carrying the upstream reason, with no retry burn (#49)', async () => {
    /*
     * A free-tier quota rejection clears on a fixed schedule, not on retry, so the
     * three attempts the transient classification spent on it could never succeed —
     * and the trailing rewrap reported the result as a generic outage under
     * ServiceUnavailable, discarding both the code and upstream's own explanation.
     */
    respondWith(
      '{"error":true,"reason":"Daily API request limit exceeded. Please try again tomorrow."}',
      429,
    );
    const ctx = createMockContext();

    const error = await getOpenMeteoService()
      .getHistorical(
        47.6,
        -122.3,
        { start_date: '2024-07-01', end_date: '2024-07-02', hourly: ['temperature_2m'] },
        ctx,
      )
      .catch((e: Error) => e);

    // The reason the tools' rate_limited contract entries match on (#56).
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.RateLimited,
      data: { reason: 'rate_limited' },
    });
    if (!(error instanceof Error)) throw new Error('Expected getHistorical to reject');
    expect(error.message).toContain('Daily API request limit exceeded');
    expect(error.message).not.toContain('unavailable after');
    // The old wording named a reset window upstream's own limits contradict.
    expect(error.message).not.toMatch(/retry in a minute/i);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('falls back to generic rate-limit wording when a 429 carries no envelope (#49)', async () => {
    // An edge 429 answers with plain text rather than the JSON envelope: the status
    // is what classifies it, so the body shape cannot turn it back into a retry.
    respondWith('Too Many Requests', 429);
    const ctx = createMockContext();

    const error = await getOpenMeteoService()
      .getForecast(47.6, -122.3, { hourly: ['temperature_2m'] }, ctx)
      .catch((e: Error) => e);

    // The reason the tools' rate_limited contract entries match on (#56).
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.RateLimited,
      data: { reason: 'rate_limited' },
    });
    if (!(error instanceof Error)) throw new Error('Expected getForecast to reject');
    expect(error.message).toContain('rate limit');
    expect(error.message).toMatch(/per-minute, per-hour, and per-day/);
    expect(error.message).not.toMatch(/retry in a minute/i);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('classifies a 429 by status even when the body is a CDN HTML page (#49)', async () => {
    // The HTML guard reports a transient outage, which is right for a 502 page and
    // wrong for a rate limit — the status decides first.
    respondWith('<!DOCTYPE html><html><body>429 Too Many Requests</body></html>', 429);
    const ctx = createMockContext();

    const error = await getOpenMeteoService()
      .getForecast(47.6, -122.3, { hourly: ['temperature_2m'] }, ctx)
      .catch((e: Error) => e);

    // The reason the tools' rate_limited contract entries match on (#56).
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.RateLimited,
      data: { reason: 'rate_limited' },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('still retries an unparseable body that is not the nan shape (#33)', async () => {
    // The narrow match is deliberate: a truncated or garbled body carries no evidence
    // that the request itself is wrong, so it keeps its retries.
    respondWith('{"latitude":47.6,"hourly":{"time":[');
    const ctx = createMockContext();

    const error = await getOpenMeteoService()
      .getEnsemble(47.6, -122.3, { hourly: ['temperature_2m'] }, ctx)
      .catch((e: Error) => e);

    expect(error).toMatchObject({ code: JsonRpcErrorCode.ServiceUnavailable });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('retries an HTML CDN error page, unchanged by the nan guard', async () => {
    respondWith('<!DOCTYPE html><html><body>502</body></html>', 502);
    const ctx = createMockContext();

    await getOpenMeteoService()
      .getEnsemble(47.6, -122.3, { hourly: ['temperature_2m'] }, ctx)
      .catch(() => undefined);

    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('surfaces the no-data envelope as the same coverage-gap error as the nan body (#33)', async () => {
    /*
     * The `meteoswiss_*` pair reports an out-of-domain coordinate through the error
     * envelope where every other regional model answers HTTP 200 with the nan body.
     * Returned to the handler this reaches frameInvalidVariableMessage, which leads
     * with "the API rejected a requested variable or model name" — a non-retryable
     * error pointed at the spelling of a name rather than the coverage gap.
     */
    respondWith('{"error":true,"reason":"No data is available for this location"}', 400);
    const ctx = createMockContext();

    const error = await getOpenMeteoService()
      .getEnsemble(
        47.6,
        -122.3,
        { hourly: ['temperature_2m'], models: ['meteoswiss_icon_ch1_ensemble'] },
        ctx,
      )
      .catch((e: Error) => e);

    expect(error).toMatchObject({ code: JsonRpcErrorCode.ValidationError });
    if (!(error instanceof Error)) throw new Error('Expected getEnsemble to reject');
    expect(error.message).toContain('no data for this location');
    expect(error.message).toContain('global model');
    expect(error.message).not.toContain('variable');
    expect(error.message).toContain('47.6, -122.3');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('names a single model and open water, never the grid, at a marine point the default blend misses (#45)', async () => {
    /*
     * Live body from the marine endpoint at the South Pole for a call without models — the
     * default blend has no cell there, and the endpoint reports it through the same
     * envelope the meteoswiss_* ensemble pair uses. No wave model has data there either.
     */
    respondWith('{"error":true,"reason":"No data is available for this location"}', 400);
    const ctx = createMockContext();

    const error = await getOpenMeteoService()
      .getMarine(-90, 0, { hourly: ['wave_height'] }, ctx)
      .catch((e: Error) => e);

    expect(error).toMatchObject({ code: JsonRpcErrorCode.ValidationError });
    if (!(error instanceof Error)) throw new Error('Expected getMarine to reject');
    expect(error.message).toContain('no data for this location');
    // The refused coordinate, so the caller sees which input was rejected.
    expect(error.message).toContain('-90, 0');
    expect(error.message).toBe(
      'Open-Meteo returned no data for this location (-90, 0). A point on land or under sea ice has no wave data from any model, so there the remedy is a coordinate in open water. For a point in open water, name a model in models: the default blend has gaps a single wave model can fill. Retrying returns the same response.',
    );
    // The declared recovery of a call without models: nothing to carry as a hint.
    expect((error as McpError).data).toEqual({ reason: 'coverage_gap' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('names another model or the default blend, and carries it as the hint, when a marine call sent models (#104)', async () => {
    // Live: models=ewam at 45, −30 answers HTTP 400 "No data is available for this
    // location" — ewam covers Europe only.
    respondWith('{"error":true,"reason":"No data is available for this location"}', 400);
    const switchModels =
      'Name another model, or omit models to read the default blend. A point on land or under sea ice has no wave data from any model, so there the remedy is a coordinate in open water. Retrying returns the same response.';

    const error = await getOpenMeteoService()
      .getMarine(45, -30, { hourly: ['wave_height'], models: ['ewam'] }, createMockContext())
      .catch((e: Error) => e);

    expect(error).toBeInstanceOf(McpError);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: `Open-Meteo returned no data for this location (45, -30). ${switchModels}`,
      data: { reason: 'coverage_gap', recovery: { hint: switchModels } },
    });
    expect(requestedUrls()).toEqual([
      expect.stringContaining(
        '/v1/marine?latitude=45&longitude=-30&hourly=wave_height&models=ewam&',
      ),
    ]);
  });

  it.each([
    {
      sent: 'models naming a model that missed',
      models: ['ewam'],
      cause: 'a regional model reports a coordinate outside the area it covers',
      remedy:
        'Name another model, or omit models to read the default blend. A point on land or under sea ice has no wave data from any model, so there the remedy is a coordinate in open water.',
    },
    {
      sent: 'no models',
      models: undefined,
      cause: 'the endpoint reports a coordinate outside the grid it covers',
      remedy:
        'A point on land or under sea ice has no wave data from any model, so there the remedy is a coordinate in open water. For a point in open water, name a model in models: the default blend has gaps a single wave model can fill.',
    },
  ])(
    'words the cause of a marine nan body by the models sent, with $sent (#104)',
    async ({ models, cause, remedy }) => {
      respondWith(
        '{"latitude":nan,"longitude":nan,"generationtime_ms":0.01,"utc_offset_seconds":0,"timezone":"GMT","timezone_abbreviation":"GMT"}',
      );

      const error = await getOpenMeteoService()
        .getMarine(45, -30, { hourly: ['wave_height'], models }, createMockContext())
        .catch((e: Error) => e);

      expect(error).toBeInstanceOf(McpError);
      expect((error as McpError).message).toBe(
        `Open-Meteo returned no data for this location (45, -30) — the response carried nan coordinates and no data blocks, which is how ${cause}. ${remedy} Retrying returns the same response.`,
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it('sends the marine models list with a literal comma, and omits it when absent (#104)', async () => {
    respondWith('{"latitude":45,"longitude":-30}');
    const ctx = createMockContext();
    const service = getOpenMeteoService();

    await service.getMarine(45, -30, { hourly: ['wave_height'] }, ctx);
    await service.getMarine(
      45,
      -30,
      { hourly: ['wave_height'], models: ['ecmwf_wam', 'ncep_gfswave016'] },
      ctx,
    );

    const [withoutModels, withModels] = requestedUrls().map((url) => new URL(url));
    expect(withoutModels?.searchParams.has('models')).toBe(false);
    expect(withModels?.searchParams.get('models')).toBe('ecmwf_wam,ncep_gfswave016');
    expect(withModels?.search).not.toContain('%2C');
  });

  it('names the grid on the flood endpoint, which reaches the gap through the nan body (#45)', async () => {
    // GloFAS has no grid coverage at either pole and answers HTTP 200 with the bare-nan
    // shape rather than the null-valued column it returns for a river-free point.
    respondWith(
      '{"latitude":nan,"longitude":nan,"generationtime_ms":0.02,"utc_offset_seconds":0,"timezone":"GMT","timezone_abbreviation":"GMT"}',
    );
    const ctx = createMockContext();

    const error = await getOpenMeteoService()
      .getFlood(-90, 0, { daily: ['river_discharge'], forecast_days: 7 }, ctx)
      .catch((e: Error) => e);

    expect(error).toMatchObject({ code: JsonRpcErrorCode.ValidationError });
    if (!(error instanceof Error)) throw new Error('Expected getFlood to reject');
    expect(error.message).toContain('-90, 0');
    expect(error.message).toContain("flood dataset's grid does not cover this coordinate");
    expect(error.message).not.toMatch(/model/i);
    expect(error.message).not.toMatch(/switch/i);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('gives the historical endpoint the model-switch recovery now that it takes models (#37)', async () => {
    // cerra is Europe-only. Requesting it outside that domain reaches the same
    // coverage-gap shape a regional ensemble model does, and "switch models" is a move
    // the caller can now actually make on this endpoint.
    respondWith(
      '{"latitude":nan,"longitude":nan,"generationtime_ms":0.01,"utc_offset_seconds":0,"timezone":"GMT","timezone_abbreviation":"GMT"}',
    );

    const error = await getOpenMeteoService()
      .getHistorical(
        47.6,
        -122.3,
        {
          start_date: '2024-07-01',
          end_date: '2024-07-02',
          hourly: ['temperature_2m'],
          models: ['cerra'],
        },
        createMockContext(),
      )
      .catch((e: Error) => e);

    if (!(error instanceof Error)) throw new Error('Expected getHistorical to reject');
    expect(error.message).toContain('47.6, -122.3');
    expect(error.message).toContain('Switch to a model whose domain includes this coordinate');
    expect(error.message).not.toContain("dataset's grid does not cover this coordinate");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('gives the air-quality endpoint the CAMS domain recovery wording (#45, #128)', async () => {
    // Live: domains=cams_europe at Delhi (28.61, 77.21) answers HTTP 400
    // "No data is available for this location" — fixed by cams_global or omitting domains.
    respondWith('{"error":true,"reason":"No data is available for this location"}', 400);

    const error = await getOpenMeteoService()
      .getAirQuality(
        28.61,
        77.21,
        {
          hourly: ['pm2_5'],
          start_date: '2024-11-16',
          end_date: '2024-11-16',
          domains: 'cams_europe',
        },
        createMockContext(),
      )
      .catch((e: Error) => e);

    if (!(error instanceof Error)) throw new Error('Expected air-quality to reject');
    expect(error).toMatchObject({ data: { reason: 'coverage_gap' } });
    expect(error.message).toContain('28.61, 77.21');
    expect(error.message).toContain('cams_global');
    expect(error.message).toContain('omit domains');
    expect(error.message).not.toContain("dataset's grid does not cover this coordinate");
    expect(error.message).not.toMatch(/model/i);
  });

  it('gives the forecast endpoint the model-switch recovery now that it takes models (#80)', async () => {
    // Live: models=icon_d2 at Seattle answers HTTP 400 "No data is available for this
    // location" — a regional model outside its domain, fixed by switching models.
    respondWith('{"error":true,"reason":"No data is available for this location"}', 400);

    const error = await getOpenMeteoService()
      .getForecast(
        47.6,
        -122.3,
        { hourly: ['temperature_2m'], models: ['icon_d2'] },
        createMockContext(),
      )
      .catch((e: Error) => e);

    if (!(error instanceof Error)) throw new Error('Expected getForecast to reject');
    expect(error).toMatchObject({ data: { reason: 'coverage_gap' } });
    expect(error.message).toContain('47.6, -122.3');
    expect(error.message).toContain('Switch to a model whose domain includes this coordinate');
    expect(error.message).not.toContain("dataset's grid does not cover this coordinate");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sends the forecast models list with a literal comma, and omits it when absent (#80)', async () => {
    respondWith('{"latitude":47.6,"longitude":-122.3,"elevation":59}');
    const ctx = createMockContext();
    const service = getOpenMeteoService();

    await service.getForecast(47.6, -122.3, { hourly: ['temperature_2m'] }, ctx);
    await service.getForecast(
      47.6,
      -122.3,
      { hourly: ['temperature_2m'], models: ['gfs_seamless', 'ecmwf_ifs025'] },
      ctx,
    );

    const [withoutModels, withModels] = fetchMock.mock.calls.map(([url]) => new URL(String(url)));
    expect(withoutModels?.searchParams.has('models')).toBe(false);
    expect(withModels?.searchParams.get('models')).toBe('gfs_seamless,ecmwf_ifs025');
    expect(withModels?.search).not.toContain('%2C');
  });

  it('sends the flood models list with a literal comma, and omits it when absent (#79)', async () => {
    respondWith('{"latitude":47.475006,"longitude":-122.22499}');
    const ctx = createMockContext();
    const service = getOpenMeteoService();

    await service.getFlood(47.48, -122.21, { daily: ['river_discharge'], forecast_days: 2 }, ctx);
    await service.getFlood(
      47.48,
      -122.21,
      {
        daily: ['river_discharge'],
        forecast_days: 2,
        models: ['consolidated_v4', 'forecast_v4'],
      },
      ctx,
    );

    const [withoutModels, withModels] = fetchMock.mock.calls.map(([url]) => new URL(String(url)));
    expect(withoutModels?.searchParams.has('models')).toBe(false);
    expect(withModels?.searchParams.get('models')).toBe('consolidated_v4,forecast_v4');
    expect(withModels?.search).not.toContain('%2C');
  });

  it('keeps the grid wording on flood although it takes models — every GloFAS model shares one grid (#79)', async () => {
    // Live: models=seamless_v4,consolidated_v4 at the South Pole answers with the same
    // nan body as no models at all, so switching models cannot reach the point.
    respondWith(
      '{"latitude":nan,"longitude":nan,"generationtime_ms":0.01,"utc_offset_seconds":0,"timezone":"GMT","timezone_abbreviation":"GMT"}',
    );

    const error = await getOpenMeteoService()
      .getFlood(
        -90,
        0,
        { daily: ['river_discharge'], models: ['seamless_v4', 'consolidated_v4'] },
        createMockContext(),
      )
      .catch((e: Error) => e);

    if (!(error instanceof Error)) throw new Error('Expected getFlood to reject');
    expect(error).toMatchObject({ data: { reason: 'coverage_gap' } });
    expect(error.message).toContain("flood dataset's grid does not cover this coordinate");
    expect(error.message).not.toMatch(/switch/i);
  });

  it.each([
    [
      'climate',
      () =>
        getOpenMeteoService().getClimate(
          -90,
          0,
          {
            start_date: '2050-01-01',
            end_date: '2050-01-05',
            daily: ['temperature_2m_max'],
            models: ['MRI_AGCM3_2_S'],
          },
          createMockContext(),
        ),
    ],
    [
      'ensemble',
      () =>
        getOpenMeteoService().getEnsemble(
          -90,
          0,
          { hourly: ['temperature_2m'], models: ['icon_eu_eps'] },
          createMockContext(),
        ),
    ],
  ])(
    'keeps the switch-models wording on %s, the only tools that expose it (#45)',
    async (_op, call) => {
      respondWith('{"error":true,"reason":"No data is available for this location"}', 400);

      const error = await call().catch((e: Error) => e);

      if (!(error instanceof Error)) throw new Error('Expected the call to reject');
      expect(error.message).toContain('no data for this location');
      expect(error.message).toContain('-90, 0');
      expect(error.message).toContain('global model');
      expect(error.message).toContain("omit models to use the tool's global default");
      expect(error.message).not.toContain('grid does not cover');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    [
      'marine',
      () =>
        getOpenMeteoService().getMarine(-90, 0, { hourly: ['wave_height'] }, createMockContext()),
    ],
    [
      'flood',
      () =>
        getOpenMeteoService().getFlood(-90, 0, { daily: ['river_discharge'] }, createMockContext()),
    ],
  ])('still retries a genuine 5xx to exhaustion on %s (#45)', async (_op, call) => {
    // The non-model branch changes wording only — the retry classification #33
    // established is untouched on the endpoints it now covers.
    respondWith('{"error":true,"reason":"upstream down"}', 503);

    const error = await call().catch((e: Error) => e);

    expect(error).toMatchObject({ code: JsonRpcErrorCode.ServiceUnavailable });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('leaves an unrelated 4xx envelope on a non-model endpoint for the handler (#45)', async () => {
    // The coverage-gap match stays narrow on every endpoint: an unknown-variable
    // rejection is still returned as a body for the tool's own errors[] contract.
    respondWith(
      '{"error":true,"reason":"Invalid value: Cannot initialize ForecastVariable from invalid String value bogus_wave."}',
      400,
    );
    const ctx = createMockContext();

    const body = await getOpenMeteoService().getMarine(
      47.8,
      -122.5,
      { hourly: ['bogus_wave'] },
      ctx,
    );

    expect(body).toMatchObject({ error: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('leaves an unrelated 4xx envelope for the handler to classify', async () => {
    // The coverage-gap match is narrow: an unknown-variable rejection still comes back
    // as a body so the tool can attach its own error-contract reason.
    respondWith(
      '{"error":true,"reason":"Invalid value: Cannot initialize MultiDomains from invalid String value BOGUS_MODEL."}',
      400,
    );
    const ctx = createMockContext();

    const body = await getOpenMeteoService().getEnsemble(
      47.6,
      -122.3,
      { hourly: ['temperature_2m'], models: ['BOGUS_MODEL'] },
      ctx,
    );

    expect(body).toMatchObject({ error: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('OpenMeteoService flood ensemble members (#111)', () => {
  /** The URL every flood call sent before ensemble existed, for a 30-day outlook at the Columbia. */
  const PLAIN_URL =
    'https://flood-api.open-meteo.com/v1/flood?latitude=45.6&longitude=-121.18&daily=river_discharge&forecast_days=30&timezone=GMT';

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', fetchMock);
    respondWith(
      JSON.stringify({
        latitude: 45.625,
        longitude: -121.17499,
        timezone: 'America/Los_Angeles',
        daily_units: { time: 'iso8601', river_discharge: 'm³/s' },
        daily: { time: ['2026-11-29'], river_discharge: [2900.5] },
      }),
    );
    initOpenMeteoService();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends ensemble=true only when ensemble is true; false or absent sends the plain request', async () => {
    const ctx = createMockContext();
    const service = getOpenMeteoService();
    const base = { daily: ['river_discharge'], forecast_days: 30 };

    await service.getFlood(45.6, -121.18, base, ctx);
    await service.getFlood(45.6, -121.18, { ...base, ensemble: false }, ctx);
    await service.getFlood(45.6, -121.18, { ...base, ensemble: true }, ctx);

    const [omitted, off, on] = requestedUrls();
    expect(omitted).toBe(PLAIN_URL);
    expect(off).toBe(PLAIN_URL);
    expect(new URL(on ?? '').searchParams.get('ensemble')).toBe('true');
    expect(on?.replace('&ensemble=true', '')).toBe(PLAIN_URL);
  });

  it('sends the tool’s ensemble input through: true adds the parameter, false and omitted do not', async () => {
    const { openmeteoGetFloodTool } = await import(
      '@/mcp-server/tools/definitions/get-flood.tool.js'
    );
    const call = (extra: Record<string, unknown>) =>
      runToolContract(openmeteoGetFloodTool, {
        latitude: 45.6,
        longitude: -121.18,
        daily_variables: ['river_discharge'],
        forecast_days: 30,
        ...extra,
      } as never);

    const omitted = await call({});
    const off = await call({ ensemble: false });
    await call({ ensemble: true });

    expect(omitted.isError).toBeFalsy();
    expect(off).toEqual(omitted);
    const [omittedUrl, offUrl, onUrl] = requestedUrls();
    expect(omittedUrl).toBe(PLAIN_URL);
    expect(offUrl).toBe(PLAIN_URL);
    expect(new URL(onUrl ?? '').searchParams.get('ensemble')).toBe('true');
  });
});

describe('OpenMeteoService HTTP 429 (#49, #56, #75)', () => {
  /** Open-Meteo's own 429 reasons, verbatim from its rate limiter. */
  const MINUTE = 'Minutely API request limit exceeded. Please try again in one minute.';
  const HOUR = 'Hourly API request limit exceeded. Please try again in the next hour.';
  const DAY = 'Daily API request limit exceeded. Please try again tomorrow.';
  const CONCURRENT = 'Too many concurrent requests';

  const envelope = (reason: string): string => JSON.stringify({ error: true, reason });
  const RETRY_SAME = 'Retrying immediately returns the same response.';
  const GENERIC = `Open-Meteo rate limit reached (HTTP 429). Open-Meteo's free API has per-minute, per-hour, and per-day limits, and how long the wait is depends on which one was reached. ${RETRY_SAME}`;
  const CONCURRENT_MESSAGE =
    'Open-Meteo rate limit reached: Too many concurrent requests. Retry in a few seconds, once the requests already in flight finish.';

  /** Answer each request with the next `[body, status]` in turn, the last one repeating. */
  const respondInTurn = (...responses: [string, number][]): void => {
    let call = 0;
    fetchMock.mockImplementation(() => {
      const [body, status] = responses[Math.min(call++, responses.length - 1)] ?? ['', 500];
      return Promise.resolve(new Response(body, { status }));
    });
  };

  /** Start a forecast call; its settlement is caught so a pending rejection is never unhandled. */
  const startForecast = (ctx = createMockContext()) =>
    getOpenMeteoService()
      .getForecast(47.6, -122.3, { hourly: ['temperature_2m'] }, ctx)
      .then(
        (body) => ({ body }),
        (error: unknown) => ({ error }),
      );

  /** Run a forecast call to settlement, with the clock moved well past the whole backoff. */
  const settleForecast = async () => {
    const pending = startForecast();
    await vi.advanceTimersByTimeAsync(10_000);
    return pending;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.stubGlobal('fetch', fetchMock);
    initOpenMeteoService();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([
    [
      'the minute limit',
      envelope(MINUTE),
      `Open-Meteo rate limit reached: ${MINUTE} ${RETRY_SAME}`,
    ],
    ['the hour limit', envelope(HOUR), `Open-Meteo rate limit reached: ${HOUR} ${RETRY_SAME}`],
    ['the day limit', envelope(DAY), `Open-Meteo rate limit reached: ${DAY} ${RETRY_SAME}`],
    [
      'a reason with no final period',
      envelope('Quota exhausted'),
      `Open-Meteo rate limit reached: Quota exhausted. ${RETRY_SAME}`,
    ],
    ['a plain-text body', 'Too Many Requests', GENERIC],
    ['an HTML page', '<!DOCTYPE html><html><body>429 Too Many Requests</body></html>', GENERIC],
    ['an empty body', '', GENERIC],
    ['an envelope with no reason', '{"error":true}', GENERIC],
  ])(
    'answers %s with its exact message, after one upstream call',
    async (_label, body, message) => {
      respondInTurn([body, 429]);
      const outcome = await settleForecast();
      expect(outcome).toEqual({ error: expect.any(Error) });
      const error = (outcome as { error: Error & { code?: number; data?: unknown } }).error;
      expect(error.code).toBe(JsonRpcErrorCode.RateLimited);
      expect(error.message).toBe(message);
      expect(error.data).toEqual({ reason: 'rate_limited' });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it('retries the concurrency 429 on the existing backoff and returns the success', async () => {
    respondInTurn([envelope(CONCURRENT), 429], [OK_ENSEMBLE_BODY, 200]);
    const pending = startForecast();

    await vi.advanceTimersByTimeAsync(499);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    const outcome = await pending;

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(outcome).toMatchObject({ body: { hourly: { temperature_2m: [15.2] } } });
  });

  it('spends the full retry budget on a persistent concurrency 429, then reports it as RateLimited', async () => {
    respondInTurn([envelope(CONCURRENT), 429]);
    const pending = startForecast();

    await vi.advanceTimersByTimeAsync(500);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(999);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    const { error } = (await pending) as { error: Error & { code?: number; data?: unknown } };
    expect(error.code).toBe(JsonRpcErrorCode.RateLimited);
    expect(error.message).toBe(`${CONCURRENT_MESSAGE} (failed after 3 attempts)`);
    expect(error.data).toEqual({ reason: 'rate_limited', retryAttempts: 3 });
  });

  it('stops retrying a concurrency 429 once the caller cancels during the backoff', async () => {
    respondInTurn([envelope(CONCURRENT), 429]);
    const controller = new AbortController();
    const pending = startForecast(createMockContext({ signal: controller.signal }));

    await vi.advanceTimersByTimeAsync(100);
    controller.abort();
    await vi.advanceTimersByTimeAsync(10_000);
    const outcome = await pending;

    expect(fetchMock).toHaveBeenCalledTimes(1);
    // The caller's own abort reason, neither rewrapped as a rate limit nor as an outage.
    expect(outcome).toEqual({ error: controller.signal.reason });
  });

  it('stops at a windowed 429 that follows a concurrency 429, without retrying it', async () => {
    respondInTurn([envelope(CONCURRENT), 429], [envelope(MINUTE), 429], [OK_ENSEMBLE_BODY, 200]);
    const outcome = await settleForecast();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const error = (outcome as { error: Error & { code?: number } }).error;
    expect(error.code).toBe(JsonRpcErrorCode.RateLimited);
    expect(error.message).toBe(`Open-Meteo rate limit reached: ${MINUTE} ${RETRY_SAME}`);
  });

  it('still wraps a 5xx that follows a concurrency 429 as the exhausted outage', async () => {
    respondInTurn([envelope(CONCURRENT), 429], ['{"error":true,"reason":"upstream down"}', 503]);
    const outcome = await settleForecast();

    expect(fetchMock).toHaveBeenCalledTimes(3);
    const error = (outcome as { error: Error & { code?: number; data?: unknown } }).error;
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.message).toBe('Open-Meteo API unavailable after 3 attempts.');
    expect(error.data).toEqual({ reason: 'upstream_unavailable', retryAttempts: 3 });
  });
});

describe('OpenMeteoService failure reasons (#77)', () => {
  const NAN_BODY =
    '{"latitude":nan,"longitude":nan,"generationtime_ms":0.01,"utc_offset_seconds":0,"timezone":"GMT","timezone_abbreviation":"GMT"}';
  const NO_DATA = '{"error":true,"reason":"No data is available for this location"}';
  const EXHAUSTED = 'Open-Meteo API unavailable after 3 attempts.';

  type Step = () => Promise<Response>;
  const timedOut: Step = () =>
    Promise.reject(new DOMException('The operation timed out.', 'TimeoutError'));
  const down: Step = () =>
    Promise.resolve(new Response('{"error":true,"reason":"upstream down"}', { status: 503 }));
  const html: Step = () =>
    Promise.resolve(new Response('<!DOCTYPE html><html><body>502</body></html>', { status: 502 }));
  const unreachable: Step = () => Promise.reject(new TypeError('fetch failed'));

  /** Answer each request with the next step in turn, the last one repeating. */
  const ladder = (...steps: Step[]): void => {
    let call = 0;
    fetchMock.mockImplementation(() => (steps[Math.min(call++, steps.length - 1)] ?? down)());
  };

  /** Run a forecast call to settlement, with the clock moved well past the whole backoff. */
  const settleForecast = async () => {
    const pending = getOpenMeteoService()
      .getForecast(47.6, -122.3, { hourly: ['temperature_2m'] }, createMockContext())
      .then(
        () => undefined,
        (error: unknown) => error as Error & { code?: number; data?: unknown },
      );
    await vi.advanceTimersByTimeAsync(10_000);
    return pending;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.stubGlobal('fetch', fetchMock);
    initOpenMeteoService();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([
    [
      'ensemble, nan body',
      NAN_BODY,
      200,
      (ctx: ReturnType<typeof createMockContext>) =>
        getOpenMeteoService().getEnsemble(
          47.6,
          -122.3,
          { hourly: ['temperature_2m'], models: ['icon_d2_eps'] },
          ctx,
        ),
    ],
    [
      'historical, no-data envelope',
      NO_DATA,
      400,
      (ctx: ReturnType<typeof createMockContext>) =>
        getOpenMeteoService().getHistorical(
          47.6,
          -122.3,
          {
            start_date: '2024-07-01',
            end_date: '2024-07-02',
            hourly: ['temperature_2m'],
            models: ['cerra'],
          },
          ctx,
        ),
    ],
    [
      'marine, no-data envelope',
      NO_DATA,
      400,
      (ctx: ReturnType<typeof createMockContext>) =>
        getOpenMeteoService().getMarine(-90, 0, { hourly: ['wave_height'] }, ctx),
    ],
    [
      'flood, nan body',
      NAN_BODY,
      200,
      (ctx: ReturnType<typeof createMockContext>) =>
        getOpenMeteoService().getFlood(-90, 0, { daily: ['river_discharge'] }, ctx),
    ],
  ])(
    'tags a coverage gap (%s) coverage_gap and nothing else, after one request',
    async (_label, body, status, call) => {
      fetchMock.mockImplementation(() => Promise.resolve(new Response(body, { status })));

      const error = await call(createMockContext()).catch((e: unknown) => e);

      expect(error).toMatchObject({ code: JsonRpcErrorCode.ValidationError });
      expect((error as { data?: unknown }).data).toEqual({ reason: 'coverage_gap' });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it('tags three timeouts upstream_timeout, keeping the outage code and message', async () => {
    ladder(timedOut);
    const error = await settleForecast();

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(error?.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error?.message).toBe(EXHAUSTED);
    expect(error?.data).toEqual({ reason: 'upstream_timeout', retryAttempts: 3 });
  });

  it.each([
    ['three 503s', [down]],
    ['three CDN HTML pages', [html]],
    ['three unreachable attempts', [unreachable]],
    ['a timeout, then two 503s', [timedOut, down]],
    ['a timeout, an unreachable host, then HTML', [timedOut, unreachable, html]],
  ])('tags %s upstream_unavailable — the last attempt decides', async (_label, steps) => {
    ladder(...steps);
    const error = await settleForecast();

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(error?.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error?.message).toBe(EXHAUSTED);
    expect(error?.data).toEqual({ reason: 'upstream_unavailable', retryAttempts: 3 });
  });

  it.each([
    ['two 503s, then a timeout', [down, down, timedOut]],
    ['HTML, an unreachable host, then a timeout', [html, unreachable, timedOut]],
  ])('tags %s upstream_timeout — the last attempt decides', async (_label, steps) => {
    ladder(...steps);
    const error = await settleForecast();

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(error?.data).toEqual({ reason: 'upstream_timeout', retryAttempts: 3 });
  });

  it('hands back the caller abort untouched when cancelled during a timeout backoff', async () => {
    ladder(timedOut);
    const controller = new AbortController();
    const pending = getOpenMeteoService()
      .getForecast(
        47.6,
        -122.3,
        { hourly: ['temperature_2m'] },
        createMockContext({ signal: controller.signal }),
      )
      .catch((e: unknown) => e);

    await vi.advanceTimersByTimeAsync(100);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    controller.abort();
    await vi.advanceTimersByTimeAsync(10_000);
    const error = await pending;

    expect(fetchMock).toHaveBeenCalledTimes(1);
    // The caller's own abort reason, neither tagged nor rewrapped as an outage.
    expect(error).toBe(controller.signal.reason);
  });
});

/**
 * A 4xx is classified by status ahead of body shape. Open-Meteo rejects a caller's input
 * with HTTP 400 and its error envelope, and its nginx front refuses an over-long request
 * target with HTTP 414; any other 4xx but a 429 comes from the configured endpoint or a
 * layer in front of it, and fails once as `upstream_rejected`.
 */
describe('OpenMeteoService 4xx classification (#99, #105)', () => {
  const rejected = (status: number) =>
    `Open-Meteo answered HTTP ${status} without an input rejection, so the request's arguments did not cause this.`;
  const EXHAUSTED = 'Open-Meteo API unavailable after 3 attempts.';
  const REQUEST_TOO_LONG_MESSAGE =
    "Open-Meteo refused the request as too long (HTTP 414): the URL built from this call's arguments is longer than its server accepts.";
  /** nginx's 414 page, verbatim from every Open-Meteo host past an 8,177-byte request target. */
  const NGINX_414_PAGE =
    '<html>\r\n<head><title>414 Request-URI Too Large</title></head>\r\n<body>\r\n<center><h1>414 Request-URI Too Large</h1></center>\r\n<hr><center>nginx</center>\r\n</body>\r\n</html>';

  type Outcome = { value: unknown } | { error: McpError };

  /** Answer every request with `body` and `status`; run a forecast call past the whole backoff. */
  const settleForecast = async (body: string, status: number): Promise<Outcome> => {
    fetchMock.mockImplementation(() => Promise.resolve(new Response(body, { status })));
    const pending = getOpenMeteoService()
      .getForecast(47.6, -122.3, { hourly: ['temperature_2m'] }, createMockContext())
      .then(
        (value: unknown) => ({ value }),
        (error: unknown) => ({ error: error as McpError }),
      );
    await vi.advanceTimersByTimeAsync(10_000);
    return pending;
  };

  /** The rejection a settled call ended in; fails the test when the call returned a body. */
  const errorOf = (outcome: Outcome): McpError => {
    if (!('error' in outcome)) throw new Error('Expected the call to reject');
    return outcome.error;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.stubGlobal('fetch', fetchMock);
    initOpenMeteoService();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([
    ['a JSON body without the envelope', 404, '{"message":"Not Found"}'],
    ['a JSON auth error', 401, '{"error":"unauthorized"}'],
    ['a JSON body without error or reason', 400, '{"detail":"bad request","code":17}'],
    ['an empty body', 404, ''],
    ['a plain-text body', 404, 'Not Found'],
    ['an HTML page', 403, '<!DOCTYPE html><html><body><h1>403 Forbidden</h1></body></html>'],
    ['an HTML page', 400, '<html><body>400 Bad Request</body></html>'],
    [
      "Open-Meteo's envelope for a path its host does not serve",
      404,
      '{"error":true,"reason":"Not Found"}',
    ],
    ['an envelope saying error: false', 405, '{"error":false,"reason":"Method Not Allowed"}'],
    ['an envelope saying error: false', 400, '{"error":false,"reason":"Bad Request"}'],
    ['a JSON error string', 400, '{"error":"bad request"}'],
    [
      'an input-rejection envelope on a status other than 400',
      403,
      '{"error":true,"reason":"Invalid value: Cannot initialize ForecastVariable from invalid String value bogus."}',
    ],
    ['a JSON null', 404, 'null'],
    ['a JSON null', 400, 'null'],
    ['a JSON array', 400, '[]'],
  ])('fails %s (HTTP %i) once as upstream_rejected', async (_label, status, body) => {
    const error = errorOf(await settleForecast(body, status));

    expect(error).toBeInstanceOf(McpError);
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.message).toBe(rejected(status));
    expect(error.data).toEqual({ reason: 'upstream_rejected', status, retryable: false });
    expect(error.cause).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      'an unknown name',
      '{"error":true,"reason":"Invalid value: Cannot initialize ForecastVariable from invalid String value bogus."}',
    ],
    [
      'too much data',
      '{"error":true,"reason":"Your API call requests too much data. Please reduce the number of variables, locations and/or weather models."}',
    ],
    [
      'a date out of range',
      '{"error":true,"reason":"Parameter \'start_date\' is out of allowed range from 2016-01-01 to 2026-12-03"}',
    ],
    ['an unknown time zone', '{"reason":"Invalid timezone","error":true}'],
  ])(
    'hands an enveloped HTTP 400 for %s back to the handler, after one request',
    async (_label, body) => {
      const outcome = await settleForecast(body, 400);

      expect(outcome).toEqual({ value: JSON.parse(body) });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ['a 200 HTML page', 200, '<!DOCTYPE html><html><body>Service starting</body></html>'],
    ['a 502 HTML page', 502, '<!DOCTYPE html><html><body>502 Bad Gateway</body></html>'],
  ])('keeps %s on the retry ladder', async (_label, status, body) => {
    const error = errorOf(await settleForecast(body, status));

    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.message).toBe(EXHAUSTED);
    expect(error.data).toEqual({ reason: 'upstream_unavailable', retryAttempts: 3 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it.each([
    [
      'an HTML page',
      '<html><head><title>408 Request Time-out</title></head><body>408</body></html>',
    ],
    ['a JSON body without the envelope', '{"message":"Request Timeout"}'],
    ['an empty body', ''],
  ])(
    'retries a request timeout (HTTP 408) with %s by status, then reports the outage',
    async (_label, body) => {
      const error = errorOf(await settleForecast(body, 408));

      expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(error.message).toBe(EXHAUSTED);
      expect(error.data).toEqual({ reason: 'upstream_unavailable', retryAttempts: 3 });
      expect((error.cause as Error | undefined)?.message).toBe(
        'Open-Meteo API returned 408. (failed after 3 attempts)',
      );
      expect(fetchMock).toHaveBeenCalledTimes(3);
    },
  );

  it.each([
    ["nginx's own page", NGINX_414_PAGE],
    ['a JSON body without the envelope', '{"message":"URI Too Long"}'],
    ['an enveloped JSON body', '{"error":true,"reason":"URI Too Long"}'],
    ['an empty body', ''],
  ])(
    'fails an over-long request (HTTP 414) answered with %s once as request_too_long (#105)',
    async (_label, body) => {
      const error = errorOf(await settleForecast(body, 414));

      expect(error).toBeInstanceOf(McpError);
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.message).toBe(REQUEST_TOO_LONG_MESSAGE);
      expect(error.data).toEqual({ reason: 'request_too_long' });
      expect(error.cause).toBeUndefined();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  /*
   * Node's and Bun's fetch both hand back a 3xx they do not follow: one that carries no
   * Location header, or any on a request sent with `redirect: 'manual'`, as a keyed one is.
   */
  it.each([
    ['a JSON body', 302, '{"message":"Moved"}'],
    ['an envelope', 303, '{"error":true,"reason":"See Other"}'],
    ['an HTML page', 301, '<html><head><title>301 Moved Permanently</title></head></html>'],
    ['a plain-text body', 307, 'Temporary Redirect'],
    ['an empty body', 308, ''],
    ['the no-data reason', 302, '{"error":true,"reason":"No data is available for this location"}'],
  ])(
    'fails an unfollowed redirect with %s (HTTP %i) once as upstream_rejected',
    async (_label, status, body) => {
      const error = errorOf(await settleForecast(body, status));

      expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(error.message).toBe(rejected(status));
      expect(error.data).toEqual({ reason: 'upstream_rejected', status, retryable: false });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ['a JSON null', 200, 'null'],
    ['a JSON null', 503, 'null'],
    ['a bare JSON string', 200, '"ok"'],
  ])(
    'reads %s (HTTP %i) as an unparseable response, retried to the outage',
    async (_label, status, body) => {
      const error = errorOf(await settleForecast(body, status));

      expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(error.message).toBe(EXHAUSTED);
      expect(error.data).toEqual({ reason: 'upstream_unavailable', retryAttempts: 3 });
      expect((error.cause as Error | undefined)?.message).toBe(
        'Open-Meteo API returned unparseable response. (failed after 3 attempts)',
      );
      expect(fetchMock).toHaveBeenCalledTimes(3);
    },
  );
});

/**
 * Geocoding and elevation take no variables, zones, or dates, so the time-series
 * handlers' classification of an enveloped 400 has nothing to match there: the service
 * throws it as `input_rejected` for those two operations and hands it back for the rest.
 */
describe('OpenMeteoService input rejections on geocoding and elevation (#107)', () => {
  type Ctx = ReturnType<typeof createMockContext>;
  type Outcome = { value: unknown } | { error: McpError };

  const TWO_ENDPOINTS = [
    ['geocode', (ctx: Ctx) => getOpenMeteoService().getGeocode('Seattle', 5, 'en', undefined, ctx)],
    ['elevation', (ctx: Ctx) => getOpenMeteoService().getElevation([47.61], [-122.33], ctx)],
  ] as const;

  const SEVEN_ENDPOINTS = [
    [
      'forecast',
      (ctx: Ctx) => getOpenMeteoService().getForecast(47.6, -122.3, { hourly: ['x'] }, ctx),
    ],
    [
      'historical',
      (ctx: Ctx) =>
        getOpenMeteoService().getHistorical(
          47.6,
          -122.3,
          { start_date: '2024-07-01', end_date: '2024-07-01', daily: ['x'] },
          ctx,
        ),
    ],
    ['marine', (ctx: Ctx) => getOpenMeteoService().getMarine(47.8, -122.5, { hourly: ['x'] }, ctx)],
    [
      'air quality',
      (ctx: Ctx) => getOpenMeteoService().getAirQuality(47.6, -122.3, { hourly: ['x'] }, ctx),
    ],
    [
      'ensemble',
      (ctx: Ctx) => getOpenMeteoService().getEnsemble(47.6, -122.3, { hourly: ['x'] }, ctx),
    ],
    ['flood', (ctx: Ctx) => getOpenMeteoService().getFlood(47.6, -122.3, { daily: ['x'] }, ctx)],
    [
      'climate',
      (ctx: Ctx) =>
        getOpenMeteoService().getClimate(
          47.6,
          -122.3,
          { start_date: '2049-01-01', end_date: '2049-01-01', daily: ['x'] },
          ctx,
        ),
    ],
  ] as const;

  /** Answer every request with `body` and `status`; run `call` past the whole backoff. */
  const settle = async (
    call: (ctx: Ctx) => Promise<unknown>,
    body: string,
    status: number,
  ): Promise<Outcome> => {
    fetchMock.mockImplementation(() => Promise.resolve(new Response(body, { status })));
    const pending = call(createMockContext()).then(
      (value: unknown) => ({ value }),
      (error: unknown) => ({ error: error as McpError }),
    );
    await vi.advanceTimersByTimeAsync(10_000);
    return pending;
  };

  const errorOf = (outcome: Outcome): McpError => {
    if (!('error' in outcome)) throw new Error('Expected the call to reject');
    return outcome.error;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.stubGlobal('fetch', fetchMock);
    initOpenMeteoService();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /** Open-Meteo's own 400 reasons on these two endpoints, verbatim, and a stub's reason. */
  const REJECTIONS = [
    ['geocode', 'Parameter count must be between 1 and 100.'],
    ['elevation', 'Latitude must be in range of -90 to 90°. Given: 91.0.'],
    ['elevation', 'Invalid value: Cannot initialize Float from invalid String value abc'],
    ['elevation', "Parameter 'latitude' and 'longitude' must have the same number of elements"],
    ['geocode', 'Invalid value for parameter'],
    ['elevation', 'Invalid value for parameter'],
  ] as const;

  it.each(REJECTIONS)(
    'fails a %s 400 envelope "%s" once as input_rejected, quoting the reason',
    async (operation, reason) => {
      const call = TWO_ENDPOINTS.find(([op]) => op === operation)?.[1];
      if (!call) throw new Error(`No call for ${operation}`);
      const sentence = /[.!?]$/.test(reason) ? reason : `${reason}.`;

      const error = errorOf(await settle(call, JSON.stringify({ error: true, reason }), 400));

      expect(error).toBeInstanceOf(McpError);
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.message).toBe(`Open-Meteo rejected the request: ${sentence}`);
      expect(error.data).toEqual({ reason: 'input_rejected' });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it.each(
    TWO_ENDPOINTS.flatMap(([operation, call]) =>
      [
        ['no reason', '{"error":true}'],
        ['a blank reason', '{"error":true,"reason":"  "}'],
        ['a non-string reason', '{"error":true,"reason":17}'],
      ].map(([label, body]) => [operation, label, body, call] as const),
    ),
  )(
    'fails a %s 400 envelope with %s once as input_rejected, saying none was given',
    async (_operation, _label, body, call) => {
      const error = errorOf(await settle(call, body as string, 400));

      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.message).toBe(
        'Open-Meteo rejected the request with HTTP 400 and gave no reason.',
      );
      expect(error.data).toEqual({ reason: 'input_rejected' });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it.each(
    TWO_ENDPOINTS.flatMap(([operation, call]) =>
      [
        ['a 400 without the error flag', 400, '{"reason":"Invalid value for parameter"}'],
        ['an enveloped 422', 422, '{"error":true,"reason":"Invalid value for parameter"}'],
        ['a 400 HTML page', 400, '<html><body><h1>400 Bad Request</h1></body></html>'],
        ['a 404 HTML page', 404, '<html><body><h1>404 Not Found</h1></body></html>'],
      ].map(([label, status, body]) => [operation, label, status, body, call] as const),
    ),
  )(
    'keeps %s: %s (HTTP %i) as upstream_rejected after one request',
    async (_operation, _label, status, body, call) => {
      const error = errorOf(await settle(call, body as string, status as number));

      expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(error.data).toEqual({ reason: 'upstream_rejected', status, retryable: false });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it('returns a geocoding 200 without results as the body it is', async () => {
    const body = '{"generationtime_ms":0.4}';
    const outcome = await settle(TWO_ENDPOINTS[0][1], body, 200);

    expect(outcome).toEqual({ value: JSON.parse(body) });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(SEVEN_ENDPOINTS)(
    'still hands an enveloped 400 back to the %s handler, after one request',
    async (_label, call) => {
      const body =
        '{"error":true,"reason":"Invalid value: Cannot initialize ForecastVariable from invalid String value x."}';
      const outcome = await settle(call, body, 400);

      expect(outcome).toEqual({ value: JSON.parse(body) });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );
});

/**
 * The per-attempt timeout covers the body read as well as the wait for headers. These
 * run the real `fetch` against a loopback server that sends headers and the first bytes
 * of a body, then stalls. `AbortSignal.timeout` is replaced by a controller the test
 * fires once the response is in hand, with the reason the real timer aborts with, so the
 * timeout lands mid-body every time rather than racing the headers. The retry backoff
 * (500 ms, then 1 s) runs on a faked clock: only `setTimeout` and `clearTimeout` are
 * faked, so the socket I/O and `setImmediate` stay real, and {@link drive} moves the
 * clock between turns of the event loop.
 */
describe('OpenMeteoService body-read failures (#77)', () => {
  const OK_FORECAST_BODY = JSON.stringify({
    latitude: 47.6,
    longitude: -122.3,
    hourly_units: { time: 'iso8601', temperature_2m: '°C' },
    hourly: { time: ['2026-07-30T00:00'], temperature_2m: [15.2] },
  });
  const realFetch = globalThis.fetch;

  let server: Server;
  let origin: string;
  /** What the server does with each request in turn; the last entry repeats. */
  let plan: ('stall' | 'reset' | 'ok')[];
  let requestCount: number;
  const open = new Set<ServerResponse>();
  /** One per attempt, standing in for that attempt's `AbortSignal.timeout`. */
  let attemptTimers: AbortController[];
  /** Runs after each response's headers arrive and before the service reads its body. */
  let onHeaders: () => void;

  beforeAll(async () => {
    server = createServer((_req, res) => {
      const step = plan[Math.min(requestCount, plan.length - 1)];
      requestCount += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      if (step === 'ok') {
        res.end(OK_FORECAST_BODY);
        return;
      }
      if (step === 'reset') {
        // Destroyed once the first bytes are out, so the reset lands in the body. Before them,
        // Bun resends the request itself when the connection was a pooled one.
        res.write('{"latitude":47.6,', () => res.destroy());
        return;
      }
      res.write('{"latitude":47.6,');
      open.add(res);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    plan = ['stall'];
    requestCount = 0;
    attemptTimers = [];
    onHeaders = () => undefined;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
      const timer = new AbortController();
      attemptTimers.push(timer);
      return timer.signal;
    });
    // The service's URL, re-pointed at the loopback server; the response is the real one.
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const { pathname, search } = new URL(url);
      const response = await realFetch(`${origin}${pathname}${search}`, init);
      onHeaders();
      return response;
    });
    initOpenMeteoService();
  });

  afterEach(() => {
    for (const res of open) res.destroy();
    open.clear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /**
   * Settles `pending`, yielding one real event-loop turn (socket I/O included) before each
   * 100 ms step of the faked clock, so each retry backoff elapses only once the attempt
   * before it has failed.
   */
  const drive = async <T>(pending: Promise<T>): Promise<T> => {
    const settled = pending.then(
      () => true,
      () => true,
    );
    const turn = () => new Promise<false>((resolve) => setImmediate(resolve, false));
    while (!(await Promise.race([settled, turn()]))) await vi.advanceTimersByTimeAsync(100);
    return pending;
  };

  /** Fire the current attempt's timer the way `AbortSignal.timeout` would. */
  const fireAttemptTimeout = () =>
    setImmediate(() =>
      attemptTimers.at(-1)?.abort(new DOMException('The operation timed out.', 'TimeoutError')),
    );

  const forecast = (ctx = createMockContext()) =>
    getOpenMeteoService().getForecast(47.6, -122.3, { hourly: ['temperature_2m'] }, ctx);

  it('retries a timeout that fires mid-body and exhausts as upstream_timeout', async () => {
    onHeaders = fireAttemptTimeout;

    const error = await drive(
      forecast().then(
        () => undefined,
        (e: unknown) => e as Error & { code?: number; data?: unknown },
      ),
    );

    expect(requestCount).toBe(3);
    expect(error).toBeInstanceOf(McpError);
    expect(error?.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error?.message).toBe('Open-Meteo API unavailable after 3 attempts.');
    expect(error?.data).toEqual({ reason: 'upstream_timeout', retryAttempts: 3 });
    // A fresh 15 s per-attempt timeout armed for each of the three attempts.
    expect(vi.mocked(AbortSignal.timeout).mock.calls).toEqual([[15_000], [15_000], [15_000]]);
  });

  it('returns the next attempt’s body after one mid-body timeout', async () => {
    plan = ['stall', 'ok'];
    onHeaders = () => {
      if (requestCount === 1) fireAttemptTimeout();
    };

    // The loopback server stamps every response with a Date header, as Open-Meteo does.
    await expect(drive(forecast())).resolves.toEqual({
      ...JSON.parse(OK_FORECAST_BODY),
      answeredAt: expect.any(Date),
    });
    expect(requestCount).toBe(2);
  });

  it('retries a connection reset mid-body and exhausts as upstream_unavailable', async () => {
    plan = ['reset'];

    const error = await drive(
      forecast().then(
        () => undefined,
        (e: unknown) => e as Error & { code?: number; data?: unknown },
      ),
    );

    expect(requestCount).toBe(3);
    expect(error).toBeInstanceOf(McpError);
    expect(error?.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error?.data).toEqual({ reason: 'upstream_unavailable', retryAttempts: 3 });
  });

  it('hands back the caller abort untouched when the caller cancels mid-body', async () => {
    const controller = new AbortController();
    onHeaders = () => setImmediate(() => controller.abort());

    const error = await drive(
      forecast(createMockContext({ signal: controller.signal })).catch((e: unknown) => e),
    );

    expect(error).toBe(controller.signal.reason);
    expect(requestCount).toBe(1);
  });
});

describe('OpenMeteoService request encoding', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', fetchMock);
    respondWith(OK_ENSEMBLE_BODY);
    initOpenMeteoService();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends current_variables as a comma-joined current parameter on both endpoints (#42)', async () => {
    const ctx = createMockContext();
    await getOpenMeteoService().getForecast(
      47.6,
      -122.3,
      { current: ['temperature_2m', 'precipitation'], hourly: ['temperature_2m'] },
      ctx,
    );
    await getOpenMeteoService().getAirQuality(
      47.6,
      -122.3,
      { current: ['pm2_5', 'european_aqi'] },
      ctx,
    );

    const [forecastUrl, airQualityUrl] = requestedUrls();
    expect(forecastUrl).toContain('current=temperature_2m,precipitation');
    expect(forecastUrl).toContain('hourly=temperature_2m');
    expect(airQualityUrl).toContain('current=pm2_5,european_aqi');
    expect(airQualityUrl).not.toContain('hourly=');
    expect(forecastUrl).not.toContain('%2C');
  });

  it('sends getSeasonal for 217 days with literal commas and no timezone, omitting an absent list', async () => {
    const service = getOpenMeteoService();
    const ctx = createMockContext();
    await service.getSeasonal(
      47.61,
      -122.33,
      { monthly: ['temperature_2m_anomaly', 'precipitation_anomaly'] },
      ctx,
    );
    await service.getSeasonal(47.61, -122.33, { weekly: ['temperature_2m_efi'] }, ctx);

    expect(requestedUrls()).toEqual([
      'https://seasonal-api.open-meteo.com/v1/seasonal?latitude=47.61&longitude=-122.33&monthly=temperature_2m_anomaly,precipitation_anomaly&forecast_days=217',
      'https://seasonal-api.open-meteo.com/v1/seasonal?latitude=47.61&longitude=-122.33&weekly=temperature_2m_efi&forecast_days=217',
    ]);
  });

  it('defaults getFlood and getClimate to timezone=GMT while keeping auto on air quality and forecast (#115)', async () => {
    const ctx = createMockContext();
    const service = getOpenMeteoService();
    await service.getFlood(50.625, 5.575, { daily: ['river_discharge'] }, ctx);
    await service.getClimate(
      48.86,
      2.35,
      { start_date: '2040-07-01', end_date: '2040-07-04', daily: ['temperature_2m_max'] },
      ctx,
    );
    await service.getAirQuality(48.86, 2.35, { hourly: ['pm2_5'] }, ctx);
    await service.getForecast(48.86, 2.35, { hourly: ['temperature_2m'] }, ctx);

    const [floodUrl, climateUrl, airQualityUrl, forecastUrl] = requestedUrls();
    expect(new URL(floodUrl ?? '').searchParams.get('timezone')).toBe('GMT');
    expect(new URL(climateUrl ?? '').searchParams.get('timezone')).toBe('GMT');
    expect(new URL(airQualityUrl ?? '').searchParams.get('timezone')).toBe('auto');
    expect(new URL(forecastUrl ?? '').searchParams.get('timezone')).toBe('auto');
  });

  it('forwards domains on getAirQuality only when set and keeps the omitted URL unchanged (#128)', async () => {
    const ctx = createMockContext();
    const service = getOpenMeteoService();
    const base = {
      hourly: ['pm2_5'],
      start_date: '2024-11-16',
      end_date: '2024-11-16',
    };
    const expectedOmitted =
      'https://air-quality-api.open-meteo.com/v1/air-quality?latitude=48.86&longitude=2.35&hourly=pm2_5&start_date=2024-11-16&end_date=2024-11-16&timezone=auto';

    await service.getAirQuality(48.86, 2.35, base, ctx);
    await service.getAirQuality(48.86, 2.35, { ...base, domains: 'auto' }, ctx);
    await service.getAirQuality(48.86, 2.35, { ...base, domains: 'cams_global' }, ctx);
    await service.getAirQuality(48.86, 2.35, { ...base, domains: 'cams_europe' }, ctx);

    const [omittedUrl, autoUrl, globalUrl, europeUrl] = requestedUrls();
    expect(omittedUrl).toBe(expectedOmitted);
    expect(omittedUrl).not.toContain('domains=');
    expect(new URL(autoUrl ?? '').searchParams.get('domains')).toBe('auto');
    expect(new URL(globalUrl ?? '').searchParams.get('domains')).toBe('cams_global');
    expect(new URL(europeUrl ?? '').searchParams.get('domains')).toBe('cams_europe');
    expect(globalUrl?.replace('&domains=cams_global', '')).toBe(expectedOmitted);
  });

  it('sends a marine call that names no current or unit input exactly as before (#81)', async () => {
    // Characterization: the request every existing marine caller makes, end to end
    // through the tool's schema defaults and the URL builder. A success body carries
    // utc_offset_seconds, which the tool reads every time from.
    respondWith(JSON.stringify({ ...JSON.parse(OK_ENSEMBLE_BODY), utc_offset_seconds: -25200 }));
    const result = await runToolContract(openmeteoGetMarineTool, {
      latitude: 47.8,
      longitude: -122.5,
      hourly_variables: ['wave_height'],
      daily_variables: ['wave_height_max'],
    });
    expect(result.isError).toBeFalsy();
    expect(requestedUrls()).toEqual([
      'https://marine-api.open-meteo.com/v1/marine?latitude=47.8&longitude=-122.5&hourly=wave_height&daily=wave_height_max&past_days=0&timezone=auto',
    ]);
  });

  it('sends explicit default marine units as no parameter, the same request as omitting them (#81)', async () => {
    respondWith(JSON.stringify({ ...JSON.parse(OK_ENSEMBLE_BODY), utc_offset_seconds: -25200 }));
    const result = await runToolContract(openmeteoGetMarineTool, {
      latitude: 47.8,
      longitude: -122.5,
      hourly_variables: ['wave_height'],
      daily_variables: ['wave_height_max'],
      length_unit: 'metric',
      wind_speed_unit: 'kmh',
      temperature_unit: 'celsius',
    });
    expect(result.isError).toBeFalsy();
    expect(requestedUrls()).toEqual([
      'https://marine-api.open-meteo.com/v1/marine?latitude=47.8&longitude=-122.5&hourly=wave_height&daily=wave_height_max&past_days=0&timezone=auto',
    ]);
  });

  it('forwards marine current and unit inputs onto the marine URL (#81)', async () => {
    // A success body carries utc_offset_seconds, which the tool reads every time from.
    respondWith(JSON.stringify({ ...JSON.parse(OK_ENSEMBLE_BODY), utc_offset_seconds: -25200 }));
    const result = await runToolContract(openmeteoGetMarineTool, {
      latitude: 46.9,
      longitude: -124.6,
      current_variables: ['wave_height', 'ocean_current_velocity', 'sea_surface_temperature'],
      length_unit: 'imperial',
      wind_speed_unit: 'mph',
      temperature_unit: 'fahrenheit',
      start_date: '2024-07-01',
      end_date: '2024-07-02',
    });
    expect(result.isError).toBeFalsy();
    expect(requestedUrls()).toEqual([
      'https://marine-api.open-meteo.com/v1/marine?latitude=46.9&longitude=-124.6&current=wave_height,ocean_current_velocity,sea_surface_temperature&start_date=2024-07-01&end_date=2024-07-02&temperature_unit=fahrenheit&wind_speed_unit=mph&length_unit=imperial&timezone=auto',
    ]);
  });

  it('omits the current parameter when no current variables were requested (#42)', async () => {
    await getOpenMeteoService().getForecast(
      47.6,
      -122.3,
      { hourly: ['temperature_2m'] },
      createMockContext(),
    );
    expect(requestedUrls()[0] ?? '').not.toContain('current=');
  });

  it('sends the archive models list with a literal comma, like the climate list (#37)', async () => {
    const ctx = createMockContext();
    await getOpenMeteoService().getHistorical(
      47.6,
      -122.3,
      {
        start_date: '2024-07-01',
        end_date: '2024-07-02',
        hourly: ['temperature_2m'],
        models: ['era5', 'era5_land'],
      },
      ctx,
    );

    const url = requestedUrls()[0] ?? '';
    expect(url).toContain('models=era5,era5_land');
    expect(url).not.toContain('%2C');
  });

  it('omits models from the archive query when none was requested (#37)', async () => {
    // An omitted models parameter is what selects Open-Meteo's Best Match blend.
    await getOpenMeteoService().getHistorical(
      47.6,
      -122.3,
      { start_date: '2024-07-01', end_date: '2024-07-02', hourly: ['temperature_2m'] },
      createMockContext(),
    );
    expect(requestedUrls()[0] ?? '').not.toContain('models=');
  });

  it.each([
    [
      'forecast',
      (cell: string | undefined, ctx: ReturnType<typeof createMockContext>) =>
        getOpenMeteoService().getForecast(
          37.49,
          -122.5,
          { hourly: ['wind_speed_10m'], cell_selection: cell },
          ctx,
        ),
    ],
    [
      'archive',
      (cell: string | undefined, ctx: ReturnType<typeof createMockContext>) =>
        getOpenMeteoService().getHistorical(
          37.49,
          -122.5,
          {
            start_date: '2024-01-10',
            end_date: '2024-01-10',
            hourly: ['wind_speed_10m'],
            cell_selection: cell,
          },
          ctx,
        ),
    ],
    [
      'ensemble',
      (cell: string | undefined, ctx: ReturnType<typeof createMockContext>) =>
        getOpenMeteoService().getEnsemble(
          37.49,
          -122.5,
          { hourly: ['wind_speed_10m'], cell_selection: cell },
          ctx,
        ),
    ],
    [
      'climate',
      (cell: string | undefined, ctx: ReturnType<typeof createMockContext>) =>
        getOpenMeteoService().getClimate(
          37.49,
          -122.5,
          {
            start_date: '2024-01-10',
            end_date: '2024-01-10',
            daily: ['wind_speed_10m_mean'],
            cell_selection: cell,
          },
          ctx,
        ),
    ],
  ])('sends cell_selection on the %s request only when one is set (#93)', async (_label, send) => {
    // Omitted must reach the wire as no parameter at all: upstream's own default (a
    // land cell on these four endpoints) is then what answers, as it does today.
    const ctx = createMockContext();
    for (const cell of [undefined, 'land', 'sea', 'nearest']) await send(cell, ctx);

    const sent = requestedUrls().map((url) => new URL(url).searchParams.getAll('cell_selection'));
    expect(sent).toEqual([[], ['land'], ['sea'], ['nearest']]);
  });

  type Plane = { tilt?: number; azimuth?: number };
  it.each([
    [
      'forecast',
      (plane: Plane, ctx: ReturnType<typeof createMockContext>) =>
        getOpenMeteoService().getForecast(
          33.45,
          -112.07,
          { hourly: ['global_tilted_irradiance'], ...plane },
          ctx,
        ),
    ],
    [
      'archive',
      (plane: Plane, ctx: ReturnType<typeof createMockContext>) =>
        getOpenMeteoService().getHistorical(
          33.45,
          -112.07,
          {
            start_date: '2025-12-21',
            end_date: '2025-12-21',
            hourly: ['global_tilted_irradiance'],
            ...plane,
          },
          ctx,
        ),
    ],
    [
      'ensemble',
      (plane: Plane, ctx: ReturnType<typeof createMockContext>) =>
        getOpenMeteoService().getEnsemble(
          33.45,
          -112.07,
          { hourly: ['global_tilted_irradiance'], ...plane },
          ctx,
        ),
    ],
  ])('sends tilt and azimuth on the %s request only when set (#101)', async (_label, send) => {
    /*
     * Omitted reaches the wire as no parameter, so the request is the one sent without
     * them; an explicit 0 is a plane the caller chose and goes out as written.
     */
    const ctx = createMockContext();
    const planes: Plane[] = [
      {},
      { tilt: 33 },
      { azimuth: -90 },
      { tilt: 0, azimuth: 0 },
      { tilt: 33.5, azimuth: -180 },
    ];
    for (const plane of planes) await send(plane, ctx);

    const sent = requestedUrls().map((url) => {
      const query = new URL(url).searchParams;
      return [query.getAll('tilt'), query.getAll('azimuth')];
    });
    expect(sent).toEqual([
      [[], []],
      [['33'], []],
      [[], ['-90']],
      [['0'], ['0']],
      [['33.5'], ['-180']],
    ]);
  });

  it.each([
    [
      'forecast',
      (elevation: number | undefined, ctx: ReturnType<typeof createMockContext>) =>
        getOpenMeteoService().getForecast(
          46.85,
          -121.76,
          { daily: ['temperature_2m_min'], elevation },
          ctx,
        ),
    ],
    [
      'archive',
      (elevation: number | undefined, ctx: ReturnType<typeof createMockContext>) =>
        getOpenMeteoService().getHistorical(
          46.85,
          -121.76,
          {
            start_date: '2024-11-01',
            end_date: '2024-11-02',
            daily: ['temperature_2m_min'],
            elevation,
          },
          ctx,
        ),
    ],
    [
      'ensemble',
      (elevation: number | undefined, ctx: ReturnType<typeof createMockContext>) =>
        getOpenMeteoService().getEnsemble(
          46.85,
          -121.76,
          { daily: ['temperature_2m_min'], elevation },
          ctx,
        ),
    ],
    [
      'climate',
      (elevation: number | undefined, ctx: ReturnType<typeof createMockContext>) =>
        getOpenMeteoService().getClimate(
          46.85,
          -121.76,
          {
            start_date: '2040-07-01',
            end_date: '2040-07-01',
            daily: ['temperature_2m_max'],
            elevation,
          },
          ctx,
        ),
    ],
  ])(
    'sends elevation on the %s request only when set, including 0, negative, and decimal (#129)',
    async (_label, send) => {
      const ctx = createMockContext();
      for (const elevation of [undefined, 0, -430, 3400, 3400.5]) await send(elevation, ctx);

      const sent = requestedUrls().map((url) => new URL(url).searchParams.getAll('elevation'));
      expect(sent).toEqual([[], ['0'], ['-430'], ['3400'], ['3400.5']]);
    },
  );

  describe('Previous Runs API routing (#130)', () => {
    it.each<[string, ForecastParams]>([
      ['hourly _previous_day0', { hourly: ['temperature_2m_previous_day0'] }],
      ['hourly _previous_day1', { hourly: ['temperature_2m', 'temperature_2m_previous_day1'] }],
      ['hourly _previous_day7', { hourly: ['temperature_2m_previous_day7'] }],
      ['current _previous_day1', { current: ['temperature_2m_previous_day1'] }],
      ['current _previous_day0', { current: ['temperature_2m_previous_day0'] }],
      [
        'combined hourly + daily + current + models + elevation',
        {
          hourly: [
            'temperature_2m',
            'temperature_2m_previous_day1',
            'temperature_2m_previous_day3',
          ],
          daily: ['temperature_2m_max'],
          current: ['temperature_2m'],
          models: ['ecmwf_ifs025'],
          elevation: 500,
          start_date: '2026-12-10',
          end_date: '2026-12-10',
        },
      ],
    ])(
      'routes getForecast to previous-runs-api.open-meteo.com for %s in 1 request',
      async (_label, params) => {
        const ctx = createMockContext();
        await getOpenMeteoService().getForecast(47.61, -122.33, params, ctx);

        expect(fetchMock).toHaveBeenCalledTimes(1);
        const url = new URL(requestedUrls()[0] ?? '');
        expect(url.origin).toBe('https://previous-runs-api.open-meteo.com');
        expect(url.pathname).toBe('/v1/forecast');
        if (params.elevation !== undefined) {
          expect(url.searchParams.get('elevation')).toBe(String(params.elevation));
        }
        if (params.daily) expect(url.searchParams.get('daily')).toBe(params.daily.join(','));
        if (params.current) expect(url.searchParams.get('current')).toBe(params.current.join(','));
      },
    );

    it.each<[string, ForecastParams]>([
      ['plain hourly variable', { hourly: ['temperature_2m'] }],
      ['plain current variable', { current: ['temperature_2m'] }],
      ['hourly _previous_day8 (out of 0–7 range)', { hourly: ['temperature_2m_previous_day8'] }],
      ['hourly _previous_day10', { hourly: ['temperature_2m_previous_day10'] }],
      ['daily _previous_day1 only', { daily: ['temperature_2m_max_previous_day1'] }],
    ])('keeps getForecast on api.open-meteo.com for %s', async (_label, params) => {
      const ctx = createMockContext();
      await getOpenMeteoService().getForecast(47.61, -122.33, params, ctx);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const url = new URL(requestedUrls()[0] ?? '');
      expect(url.origin).toBe('https://api.open-meteo.com');
      expect(url.pathname).toBe('/v1/forecast');
    });

    it('honors OPEN_METEO_PREVIOUS_RUNS_BASE_URL override when routing Previous Runs calls', async () => {
      vi.stubEnv('OPEN_METEO_PREVIOUS_RUNS_BASE_URL', 'http://127.0.0.1:19876');
      try {
        vi.resetModules();
        const { getOpenMeteoService: getSvc, initOpenMeteoService: initSvc } = await import(
          '@/services/open-meteo/open-meteo-service.js'
        );
        initSvc();

        const ctx = createMockContext();
        await getSvc().getForecast(
          47.61,
          -122.33,
          { hourly: ['temperature_2m_previous_day1'] },
          ctx,
        );

        expect(requestedUrls()).toEqual([
          'http://127.0.0.1:19876/v1/forecast?latitude=47.61&longitude=-122.33&hourly=temperature_2m_previous_day1&timezone=auto',
        ]);
      } finally {
        vi.unstubAllEnvs();
        vi.resetModules();
      }
    });

    it.each<[string, (size: number) => string]>([
      ['single-line with trailing newline', (size) => `${'a_previous_day1'.repeat(size / 15)}\n`],
      ['repeated newlines', (size) => '_previous_day1\n'.repeat(size / 15)],
    ])(
      'keeps Previous Runs suffix check linear on %s (5k → 320k)',
      async (_label, makeName) => {
        const { isPreviousRunVariable } = await import('@/services/open-meteo/previous-runs.js');
        const CPU_MICROS_PER_CHAR = 1;
        const BASE = 5_000;
        const LARGEST = 320_000;
        const timeAt = (size: number) => {
          const input = makeName(size);
          return cpuMicrosPerCall(
            () => isPreviousRunVariable(input),
            Math.max(4, Math.ceil(400_000 / size)),
          );
        };

        expect(timeAt(BASE)).toBeLessThan(BASE * CPU_MICROS_PER_CHAR);
        let ratio = 1;
        for (let size = BASE * 2; size <= LARGEST; size *= 2) {
          const base = timeAt(BASE);
          const atSize = timeAt(size);
          expect(atSize, `${size} characters`).toBeLessThan(size * CPU_MICROS_PER_CHAR);
          ratio = atSize / base;
        }
        expect(ratio).toBeLessThan(256);
      },
      0,
    );
  });

  describe('Satellite Radiation API routing (#157)', () => {
    const BASE_HISTORICAL: HistoricalParams = {
      start_date: '2025-06-10',
      end_date: '2025-06-10',
      daily: ['shortwave_radiation_sum'],
    };

    it.each<[string, HistoricalParams]>([
      ['eumetsat_sarah3 alone', { ...BASE_HISTORICAL, models: ['eumetsat_sarah3'] }],
      ['eumetsat_lsa_saf_msg alone', { ...BASE_HISTORICAL, models: ['eumetsat_lsa_saf_msg'] }],
      ['noaa_goes19 alone', { ...BASE_HISTORICAL, models: ['noaa_goes19'] }],
      ['unlisted jma_jaxa_himawari', { ...BASE_HISTORICAL, models: ['jma_jaxa_himawari'] }],
      ['unlisted jma_jaxa_mtg_fci', { ...BASE_HISTORICAL, models: ['jma_jaxa_mtg_fci'] }],
      [
        'unlisted satellite_radiation_seamless',
        { ...BASE_HISTORICAL, models: ['satellite_radiation_seamless'] },
      ],
      [
        'multiple satellite models',
        { ...BASE_HISTORICAL, models: ['eumetsat_sarah3', 'eumetsat_lsa_saf_msg'] },
      ],
      ['satellite + era5', { ...BASE_HISTORICAL, models: ['noaa_goes19', 'era5'] }],
      ['era5 + satellite', { ...BASE_HISTORICAL, models: ['era5', 'eumetsat_sarah3'] }],
      [
        'satellite with tilt, azimuth, elevation, hourly, and daily',
        {
          start_date: '2025-06-10',
          end_date: '2025-06-10',
          hourly: ['shortwave_radiation', 'global_tilted_irradiance'],
          daily: ['shortwave_radiation_sum'],
          models: ['eumetsat_sarah3'],
          tilt: 35,
          azimuth: 10,
          elevation: 100,
          timezone: 'GMT',
        },
      ],
    ])(
      'routes getHistorical to satellite-api.open-meteo.com for %s in 1 request',
      async (_label, params) => {
        const ctx = createMockContext();
        const logInfo = vi.spyOn(ctx.log, 'info');
        await getOpenMeteoService().getHistorical(48.85, 2.35, params, ctx);

        expect(fetchMock).toHaveBeenCalledTimes(1);
        const url = new URL(requestedUrls()[0] ?? '');
        expect(url.origin).toBe('https://satellite-api.open-meteo.com');
        expect(url.pathname).toBe('/v1/archive');
        expect(url.searchParams.get('models')).toBe(params.models?.join(','));
        if (params.tilt !== undefined) expect(url.searchParams.get('tilt')).toBe('35');
        if (params.azimuth !== undefined) expect(url.searchParams.get('azimuth')).toBe('10');
        if (params.elevation !== undefined) expect(url.searchParams.get('elevation')).toBe('100');
        expect(logInfo).toHaveBeenCalledWith(
          'Fetching historical',
          expect.objectContaining({ satellite_radiation: true }),
        );
      },
    );

    it.each<[string, HistoricalParams]>([
      ['omitted models (Best Match)', BASE_HISTORICAL],
      ['era5 alone', { ...BASE_HISTORICAL, models: ['era5'] }],
      ['era5 + era5_land', { ...BASE_HISTORICAL, models: ['era5', 'era5_land'] }],
      ['archived forecast model', { ...BASE_HISTORICAL, models: ['ncep_gfs_seamless'] }],
      ['noaa_goes19 + ecmwf_ifs', { ...BASE_HISTORICAL, models: ['noaa_goes19', 'ecmwf_ifs'] }],
      ['noaa_goes19 + era5_land', { ...BASE_HISTORICAL, models: ['noaa_goes19', 'era5_land'] }],
      [
        'noaa_goes19 + era5_seamless',
        { ...BASE_HISTORICAL, models: ['noaa_goes19', 'era5_seamless'] },
      ],
      ['noaa_goes19 + best_match', { ...BASE_HISTORICAL, models: ['noaa_goes19', 'best_match'] }],
      [
        'noaa_goes19 + ncep_gfs_seamless',
        { ...BASE_HISTORICAL, models: ['noaa_goes19', 'ncep_gfs_seamless'] },
      ],
      [
        'noaa_goes19 + era5 + ecmwf_ifs',
        { ...BASE_HISTORICAL, models: ['noaa_goes19', 'era5', 'ecmwf_ifs'] },
      ],
      [
        'unlisted jma_jaxa_himawari + ecmwf_ifs',
        { ...BASE_HISTORICAL, models: ['jma_jaxa_himawari', 'ecmwf_ifs'] },
      ],
    ])('keeps getHistorical on archive-api.open-meteo.com for %s', async (_label, params) => {
      const ctx = createMockContext();
      const logInfo = vi.spyOn(ctx.log, 'info');
      await getOpenMeteoService().getHistorical(39.74, -104.99, params, ctx);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const url = new URL(requestedUrls()[0] ?? '');
      expect(url.origin).toBe('https://archive-api.open-meteo.com');
      expect(url.pathname).toBe('/v1/archive');
      expect(logInfo.mock.calls[0]?.[1]).not.toHaveProperty('satellite_radiation');
    });

    it('honors OPEN_METEO_SATELLITE_BASE_URL override when routing satellite calls', async () => {
      vi.stubEnv('OPEN_METEO_SATELLITE_BASE_URL', 'http://127.0.0.1:19877');
      try {
        vi.resetModules();
        const { getOpenMeteoService: getSvc, initOpenMeteoService: initSvc } = await import(
          '@/services/open-meteo/open-meteo-service.js'
        );
        initSvc();

        const ctx = createMockContext();
        await getSvc().getHistorical(
          39.74,
          -104.99,
          {
            start_date: '2025-06-10',
            end_date: '2025-06-10',
            daily: ['shortwave_radiation_sum'],
            models: ['noaa_goes19', 'era5'],
          },
          ctx,
        );

        expect(requestedUrls()).toEqual([
          'http://127.0.0.1:19877/v1/archive?latitude=39.74&longitude=-104.99&daily=shortwave_radiation_sum&models=noaa_goes19,era5&start_date=2025-06-10&end_date=2025-06-10&timezone=auto',
        ]);
      } finally {
        vi.unstubAllEnvs();
        vi.resetModules();
      }
    });

    it('maps out-of-region satellite No data envelope to non-retryable coverage_gap without retries', async () => {
      // Live capture sat-denver-sarah3-oor.json: HTTP 400 from satellite-api.open-meteo.com.
      respondWith('{"error":true,"reason":"No data is available for this location"}', 400);
      const ctx = createMockContext();
      const error = await getOpenMeteoService()
        .getHistorical(39.74, -104.99, { ...BASE_HISTORICAL, models: ['eumetsat_sarah3'] }, ctx)
        .catch((e: unknown) => e);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(new URL(requestedUrls()[0] ?? '').origin).toBe('https://satellite-api.open-meteo.com');
      expect(error).toBeInstanceOf(McpError);
      expect((error as McpError).code).toBe(JsonRpcErrorCode.ValidationError);
      expect((error as McpError).data).toEqual({ reason: 'coverage_gap' });
      expect((error as McpError).message).toContain('Retrying returns the same response.');
    });

    it('evaluates satellite-radiation predicates across all six models and edge cases', async () => {
      const { hasSatelliteRadiationModel, isSatelliteRadiationModel, usesSatelliteRadiationHost } =
        await import('@/services/open-meteo/satellite-radiation.js');

      for (const model of [
        'eumetsat_sarah3',
        'eumetsat_lsa_saf_msg',
        'noaa_goes19',
        'jma_jaxa_himawari',
        'jma_jaxa_mtg_fci',
        'satellite_radiation_seamless',
      ]) {
        expect(isSatelliteRadiationModel(model), model).toBe(true);
      }
      for (const nonSat of ['era5', 'best_match', 'ecmwf_ifs', 'toString', '__proto__', '']) {
        expect(isSatelliteRadiationModel(nonSat), nonSat).toBe(false);
      }

      expect(hasSatelliteRadiationModel(undefined)).toBe(false);
      expect(hasSatelliteRadiationModel([])).toBe(false);
      expect(hasSatelliteRadiationModel(['era5', 'ecmwf_ifs'])).toBe(false);
      expect(hasSatelliteRadiationModel(['ecmwf_ifs', 'noaa_goes19'])).toBe(true);

      expect(usesSatelliteRadiationHost(undefined)).toBe(false);
      expect(usesSatelliteRadiationHost([])).toBe(false);
      expect(usesSatelliteRadiationHost(['era5'])).toBe(false);
      expect(usesSatelliteRadiationHost(['era5', 'era5'])).toBe(false);
      expect(usesSatelliteRadiationHost(['noaa_goes19', 'noaa_goes19'])).toBe(true);
      expect(usesSatelliteRadiationHost(['noaa_goes19', 'era5', 'era5'])).toBe(true);
      expect(usesSatelliteRadiationHost(['noaa_goes19', 'era5', 'era5_land'])).toBe(false);
    });

    it.each<[string, number, string]>([
      [
        'missing key (401)',
        401,
        '{"reason":"API key required. Please add &apikey= to the URL.","error":true}',
      ],
      ['invalid key (400)', 400, '{"error":true,"reason":"The supplied API key is invalid."}'],
    ])(
      'maps customer-satellite-api %s refusal to non-retryable api_key_rejected',
      async (_label, status, body) => {
        vi.stubEnv('OPEN_METEO_API_KEY', 'test-only');
        try {
          vi.resetModules();
          const { getOpenMeteoService: getSvc, initOpenMeteoService: initSvc } = await import(
            '@/services/open-meteo/open-meteo-service.js'
          );
          initSvc();
          respondWith(body, status);

          const error = await getSvc()
            .getHistorical(
              48.85,
              2.35,
              { ...BASE_HISTORICAL, models: ['eumetsat_sarah3'] },
              createMockContext(),
            )
            .catch((e: unknown) => e);

          expect(fetchMock).toHaveBeenCalledTimes(1);
          expect(new URL(requestedUrls()[0] ?? '').origin).toBe(
            'https://customer-satellite-api.open-meteo.com',
          );
          expect(error).toBeInstanceOf(McpError);
          expect((error as McpError).code).toBe(JsonRpcErrorCode.ConfigurationError);
          expect((error as McpError).data).toMatchObject({
            reason: 'api_key_rejected',
            retryable: false,
          });
        } finally {
          vi.unstubAllEnvs();
          vi.resetModules();
        }
      },
    );
  });

  it('sends the climate models list with a literal comma so upstream isolates the offender (#34)', async () => {
    /*
     * Percent-encoding the comma makes upstream reject the list as one value:
     * `models=MRI_AGCM3_2_S%2CBOGUS_MODEL` is rejected as
     * `invalid String value MRI_AGCM3_2_S,BOGUS_MODEL`, naming a valid model as a
     * suspect. With a literal comma the same request is rejected as
     * `invalid String value BOGUS_MODEL` — both verified against the keyless endpoint.
     */
    const ctx = createMockContext();
    await getOpenMeteoService().getClimate(
      47.6,
      -122.3,
      {
        start_date: '2050-01-01',
        end_date: '2050-01-05',
        daily: ['temperature_2m_max'],
        models: ['MRI_AGCM3_2_S', 'EC_Earth3P_HR'],
      },
      ctx,
    );

    const url = requestedUrls()[0] ?? '';
    expect(url).toContain('models=MRI_AGCM3_2_S,EC_Earth3P_HR');
    expect(url).not.toContain('%2C');
  });

  it('sends the ensemble models list with a literal comma, like every other models list (#98)', async () => {
    await getOpenMeteoService().getEnsemble(
      47.6,
      -122.3,
      { hourly: ['temperature_2m'], models: ['ecmwf_ifs025_ensemble', 'ncep_gefs025'] },
      createMockContext(),
    );

    const url = requestedUrls()[0] ?? '';
    expect(new URL(url).searchParams.get('models')).toBe('ecmwf_ifs025_ensemble,ncep_gefs025');
    expect(url).not.toContain('%2C');
  });

  it('names only the unknown model of an ensemble pair the tool sends (#98)', async () => {
    /*
     * Live /v1/ensemble answers to the two spellings of one pair: a literal comma is split,
     * and only the unknown name is rejected; an encoded one is read as a single name, so
     * the rejection names the valid ncep_gefs025 as well.
     */
    const rejectedValue = new Map([
      ['ncep_gefs025,not_a_model', 'not_a_model'],
      ['ncep_gefs025%2Cnot_a_model', 'ncep_gefs025,not_a_model'],
    ]);
    fetchMock.mockImplementation((url: unknown) => {
      const sent = /[?&]models=([^&]*)/.exec(String(url))?.[1] ?? '';
      const reason = `Invalid value: Cannot initialize MultiDomains from invalid String value ${rejectedValue.get(sent)}`;
      return Promise.resolve(
        new Response(JSON.stringify({ error: true, reason }), { status: 400 }),
      );
    });

    const error = await wireError(openmeteoGetEnsembleTool, {
      latitude: 47.6,
      longitude: -122.3,
      daily_variables: ['temperature_2m_max'],
      models: 'ncep_gefs025, not_a_model',
    });

    expect(requestedUrls()).toEqual([expect.stringContaining('&models=ncep_gefs025,not_a_model&')]);
    expect(error.data?.reason).toBe('invalid_variable');
    expect(error.message).toMatch(/^Unknown variable or model name: not_a_model\. /);
    expect(error.message).not.toContain('ncep_gefs025');
  });

  it.each([
    [
      'ensemble hourly and daily',
      (ctx: ReturnType<typeof createMockContext>) =>
        getOpenMeteoService().getEnsemble(
          47.6,
          -122.3,
          { hourly: ['temperature_2m', 'precipitation'], daily: ['temperature_2m_max'] },
          ctx,
        ),
      ['hourly=temperature_2m,precipitation', 'daily=temperature_2m_max'],
    ],
    [
      'forecast hourly and daily',
      (ctx: ReturnType<typeof createMockContext>) =>
        getOpenMeteoService().getForecast(
          47.6,
          -122.3,
          { hourly: ['temperature_2m', 'precipitation'], daily: ['temperature_2m_max'] },
          ctx,
        ),
      ['hourly=temperature_2m,precipitation', 'daily=temperature_2m_max'],
    ],
    [
      'marine hourly and daily',
      (ctx: ReturnType<typeof createMockContext>) =>
        getOpenMeteoService().getMarine(
          36.8,
          -75.0,
          { hourly: ['wave_height', 'wave_period'], daily: ['wave_height_max'] },
          ctx,
        ),
      ['hourly=wave_height,wave_period', 'daily=wave_height_max'],
    ],
    [
      'flood daily',
      (ctx: ReturnType<typeof createMockContext>) =>
        getOpenMeteoService().getFlood(
          47.6,
          -122.3,
          { daily: ['river_discharge', 'river_discharge_mean'] },
          ctx,
        ),
      ['daily=river_discharge,river_discharge_mean'],
    ],
    [
      'elevation coordinate lists',
      (ctx: ReturnType<typeof createMockContext>) =>
        getOpenMeteoService().getElevation([47.6, 48.1], [-122.3, -123.0], ctx),
      ['latitude=47.6,48.1', 'longitude=-122.3,-123'],
    ],
  ])(
    'sends the %s list with a literal comma (#34)',
    async (_label, call, expectedFragments: string[]) => {
      // Every comma-joined parameter, not just models — a literal comma isolates the
      // offending variable the same way, and a valid list still fans out (verified
      // per endpoint against the keyless API).
      await call(createMockContext());

      const url = requestedUrls()[0] ?? '';
      for (const fragment of expectedFragments) expect(url).toContain(fragment);
      expect(url).not.toContain('%2C');
    },
  );

  it('still escapes every character other than the list separator', async () => {
    // The comma is a sub-delimiter RFC 3986 permits unencoded in a query value;
    // nothing else is let through, and encoding runs per list element so a comma
    // inside an element is sent as %2C.
    const ctx = createMockContext();
    await getOpenMeteoService().getGeocode('São Paulo, SP', 5, 'en', 'BR', ctx);

    const url = requestedUrls()[0] ?? '';
    expect(url).toContain('name=S%C3%A3o%20Paulo%2C%20SP');
    expect(url).toContain('countryCode=BR');
  });

  it.each([
    ['ampersand', 'a&b', 'a%26b'],
    ['equals', 'a=b', 'a%3Db'],
    ['fragment', 'a#b', 'a%23b'],
    ['query start', 'a?b', 'a%3Fb'],
    ['space', 'a b', 'a%20b'],
    ['percent', 'a%b', 'a%25b'],
    ['newline', 'a\nb', 'a%0Ab'],
    ['carriage return', 'a\r\nb', 'a%0D%0Ab'],
    ['non-ASCII', 'São Paulo', 'S%C3%A3o%20Paulo'],
    ['comma', 'a,b', 'a%2Cb'],
    ['plus', 'a+b', 'a%2Bb'],
    ['semicolon', 'a;b', 'a%3Bb'],
    ['double quote', 'a"b', 'a%22b'],
    ['backslash', 'a\\b', 'a%5Cb'],
    ['astral plane', '\u{1F4A5}', '%F0%9F%92%A5'],
  ])(
    'percent-encodes a caller-supplied %s in both a scalar and a list element',
    async (_label, raw: string, encoded: string) => {
      /*
       * Every value in every request originates in tool input, and the list separator
       * is the one character deliberately left literal — so a value carrying `&`, `=`,
       * `#`, or a comma of its own must not be able to add a parameter, replace one, or
       * truncate the query. Open-Meteo also splits a valid list on `%2C`, so an element
       * holding a comma still reaches upstream as the names it joins.
       */
      const ctx = createMockContext();
      await getOpenMeteoService().getGeocode(raw, 5, 'en', undefined, ctx);
      await getOpenMeteoService().getClimate(
        47.6,
        -122.3,
        {
          start_date: '2050-01-01',
          end_date: '2050-01-05',
          daily: ['temperature_2m_max', raw],
        },
        ctx,
      );

      const [scalarUrl = '', listUrl = ''] = requestedUrls();
      expect(scalarUrl).toContain(`name=${encoded}`);
      expect(listUrl).toContain(`daily=temperature_2m_max,${encoded}`);
      // The value occupies exactly one parameter on each request: the parameter count
      // is fixed by the call, so a value that escaped its slot would raise it.
      expect(scalarUrl.split('&')).toHaveLength(4);
      expect(listUrl.split('&')).toHaveLength(6);
      expect(listUrl.split('?')).toHaveLength(2);
    },
  );

  /** The rejection for a value `encodeURIComponent` cannot encode, naming the tool input. */
  const loneSurrogate = (field: string) =>
    `${field} contains a lone UTF-16 surrogate (half of a surrogate pair), which cannot be sent in a request URL. Remove it, or send the whole character.`;

  type Ctx = ReturnType<typeof createMockContext>;
  it.each([
    [
      'name',
      (raw: string, ctx: Ctx) => getOpenMeteoService().getGeocode(raw, 5, 'en', undefined, ctx),
    ],
    [
      'language',
      (raw: string, ctx: Ctx) =>
        getOpenMeteoService().getGeocode('Seattle', 5, raw, undefined, ctx),
    ],
    [
      'timezone',
      (raw: string, ctx: Ctx) =>
        getOpenMeteoService().getForecast(47.6, -122.3, { hourly: ['x'], timezone: raw }, ctx),
    ],
    [
      'hourly_variables',
      (raw: string, ctx: Ctx) =>
        getOpenMeteoService().getForecast(47.6, -122.3, { hourly: ['temperature_2m', raw] }, ctx),
    ],
    [
      'minutely_15_variables',
      (raw: string, ctx: Ctx) =>
        getOpenMeteoService().getForecast(
          47.6,
          -122.3,
          { minutely_15: ['precipitation', raw] },
          ctx,
        ),
    ],
    [
      'daily_variables',
      (raw: string, ctx: Ctx) =>
        getOpenMeteoService().getFlood(47.6, -122.3, { daily: [raw] }, ctx),
    ],
    [
      'current_variables',
      (raw: string, ctx: Ctx) =>
        getOpenMeteoService().getAirQuality(47.6, -122.3, { current: [raw] }, ctx),
    ],
    [
      'models',
      (raw: string, ctx: Ctx) =>
        getOpenMeteoService().getEnsemble(47.6, -122.3, { hourly: ['x'], models: [raw] }, ctx),
    ],
  ])('refuses a lone surrogate in %s before any request, naming the input', async (field, call) => {
    for (const raw of ['Seattle\ud800', '\udc00x', '\ude00\ud83d', '\ud83d']) {
      // The URL is built before the request promise exists; handlers await the call.
      const error = await (async () => call(raw, createMockContext()))().catch((e: unknown) => e);

      expect(error).toBeInstanceOf(McpError);
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        message: loneSurrogate(field),
      });
      expect((error as McpError).data).toBeUndefined();
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('serializes minutely_15 with literal commas and omits it when empty or absent (#155)', async () => {
    const ctx = createMockContext();
    await getOpenMeteoService().getForecast(
      53.55,
      10.0,
      { minutely_15: ['precipitation', 'temperature_2m'], current: ['temperature_2m'] },
      ctx,
    );
    await getOpenMeteoService().getForecast(
      53.55,
      10.0,
      { minutely_15: [], daily: ['precipitation_sum'] },
      ctx,
    );

    const [withM15, emptyM15] = requestedUrls();
    expect(withM15).toContain('minutely_15=precipitation,temperature_2m');
    expect(withM15).not.toContain('precipitation%2Ctemperature_2m');
    expect(withM15).toContain('current=temperature_2m');
    expect(emptyM15).not.toContain('minutely_15=');
  });

  it('still sends a well-formed surrogate pair, encoded as its four UTF-8 bytes', async () => {
    await getOpenMeteoService().getGeocode('💥', 5, 'en', undefined, createMockContext());
    expect(requestedUrls()[0]).toContain('name=%F0%9F%92%A5&');
  });

  it('omits an absent or empty list rather than sending an empty parameter', async () => {
    const ctx = createMockContext();
    await getOpenMeteoService().getForecast(
      47.6,
      -122.3,
      { hourly: ['temperature_2m'], daily: [], forecast_days: 3 },
      ctx,
    );

    const url = requestedUrls()[0] ?? '';
    expect(url).toContain('hourly=temperature_2m');
    expect(url).not.toContain('daily=');
    // A zero-valued number is a real value and must survive the omission rule.
    expect(url).toContain('forecast_days=3');
  });

  it('omits an empty scalar rather than sending a bare key=', async () => {
    /*
     * `timezone` is a free-form string, so a form-based client can send it blank. The
     * builder omits it rather than sending a bare `timezone=`: the absent parameter the
     * tools' blank-timezone guard is written against.
     */
    const ctx = createMockContext();
    await getOpenMeteoService().getEnsemble(
      47.6,
      -122.3,
      { hourly: ['temperature_2m'], timezone: '' },
      ctx,
    );

    const url = requestedUrls()[0] ?? '';
    expect(url).toContain('hourly=temperature_2m');
    expect(url).not.toContain('timezone=');
  });

  it('sends past_days=0 rather than dropping it as falsy', async () => {
    const ctx = createMockContext();
    await getOpenMeteoService().getMarine(
      47.8,
      -122.5,
      { hourly: ['wave_height'], forecast_days: 8, past_days: 0 },
      ctx,
    );

    expect(requestedUrls()[0] ?? '').toContain('past_days=0');
  });
});

describe('OpenMeteoService forecast window (#108)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', fetchMock);
    // The forecast output requires utc_offset_seconds, which the ensemble body lacks.
    respondWith(JSON.stringify({ ...JSON.parse(OK_ENSEMBLE_BODY), utc_offset_seconds: -28800 }));
    initOpenMeteoService();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const FORECAST = 'https://api.open-meteo.com/v1/forecast?latitude=47.6&longitude=-122.3';
  const UNITS = 'temperature_unit=celsius&wind_speed_unit=kmh&precipitation_unit=mm&timezone=auto';

  it('sends a forecast call that names no window input exactly as before', async () => {
    // Characterization: the request every existing forecast caller makes, end to end
    // through the tool's schema, its handler, and the URL builder.
    const result = await runToolContract(openmeteoGetForecastTool, {
      latitude: 47.6,
      longitude: -122.3,
      hourly_variables: ['temperature_2m'],
    });
    expect(result.isError).toBeFalsy();
    expect(requestedUrls()).toEqual([
      `${FORECAST}&hourly=temperature_2m&forecast_days=7&past_days=0&${UNITS}`,
    ]);
  });

  it('sends a date range as start_date and end_date alone, without either window count', async () => {
    const result = await runToolContract(openmeteoGetForecastTool, {
      latitude: 47.6,
      longitude: -122.3,
      hourly_variables: ['temperature_2m'],
      start_date: '2026-12-04',
      end_date: '2026-12-07',
    });
    expect(result.isError).toBeFalsy();
    expect(requestedUrls()).toEqual([
      `${FORECAST}&hourly=temperature_2m&start_date=2026-12-04&end_date=2026-12-07&${UNITS}`,
    ]);
  });

  it('sends days as the forecast_days parameter', async () => {
    const result = await runToolContract(openmeteoGetForecastTool, {
      latitude: 47.6,
      longitude: -122.3,
      hourly_variables: ['temperature_2m'],
      days: 3,
    } as never);
    expect(result.isError).toBeFalsy();
    expect(requestedUrls()).toEqual([
      `${FORECAST}&hourly=temperature_2m&forecast_days=3&past_days=0&${UNITS}`,
    ]);
  });
});

describe('OpenMeteoService answering instant (F-1)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', fetchMock);
    initOpenMeteoService();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    [
      'an HTTP date',
      { date: 'Mon, 30 Nov 2026 06:49:43 GMT' },
      { answeredAt: new Date(Date.UTC(2026, 10, 30, 6, 49, 43)) },
    ],
    ['no Date header', {}, {}],
    ['an unparseable Date header', { date: 'soon' }, {}],
  ])(
    'returns the forecast body with %s as answeredAt, or without it',
    async (_label, headers, extra) => {
      const body = { ...JSON.parse(OK_ENSEMBLE_BODY), utc_offset_seconds: -28800 };
      fetchMock.mockImplementation(() =>
        Promise.resolve(new Response(JSON.stringify(body), { headers })),
      );

      const result = await getOpenMeteoService().getForecast(
        47.6,
        -122.3,
        { hourly: ['temperature_2m'] },
        createMockContext(),
      );

      expect(result).toEqual({ ...body, ...extra });
    },
  );

  it.each([
    [
      'flood',
      () =>
        getOpenMeteoService().getFlood(47.6, -122.3, { daily: ['sunrise'] }, createMockContext()),
    ],
    [
      'climate',
      () =>
        getOpenMeteoService().getClimate(
          47.6,
          -122.3,
          { start_date: '2026-07-08', end_date: '2026-07-08', daily: ['sunrise'] },
          createMockContext(),
        ),
    ],
  ])('returns the %s body with its Date header as answeredAt, or without it', async (_op, call) => {
    // Both endpoints send the header live (`Wed, 23 Dec 2026 04:34:23 GMT` on climate).
    const body = {
      latitude: 47.6,
      longitude: -122.3,
      utc_offset_seconds: -28800,
      timezone: 'America/Los_Angeles',
      daily_units: { time: 'iso8601', sunrise: 'iso8601' },
      daily: { time: ['2026-07-08'], sunrise: ['2026-07-08T04:20'] },
    };
    const answerWith = (headers: Record<string, string>) =>
      fetchMock.mockImplementation(() =>
        Promise.resolve(new Response(JSON.stringify(body), { headers })),
      );

    answerWith({ date: 'Wed, 23 Dec 2026 04:34:23 GMT' });
    await expect(call()).resolves.toEqual({
      ...body,
      answeredAt: new Date(Date.UTC(2026, 11, 23, 4, 34, 23)),
    });

    answerWith({});
    await expect(call()).resolves.toEqual(body);
  });
});

describe('OpenMeteoService elevation (#61)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', fetchMock);
    initOpenMeteoService();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reads a bare nan element as null, from one request with no retry', async () => {
    // Live body for (46.6021,-120.5059) (47.6062,-122.3321) (0,0) (90,0): the DEM has no
    // value at the pole and Open-Meteo writes a bare nan, which is not valid JSON.
    respondWith('{"elevation":[325.0, 59.0, 0.0, nan]}');

    const body = await getOpenMeteoService().getElevation(
      [46.6021, 47.6062, 0, 90],
      [-120.5059, -122.3321, 0, 0],
      createMockContext(),
    );

    expect(body.elevation).toEqual([325, 59, 0, null]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reads nan in any array position, including the first and a lone element', async () => {
    respondWith('{"elevation":[nan,nan, 12.5,nan]}');
    const body = await getOpenMeteoService().getElevation(
      [90, 90, 1, 90],
      [0, 1, 1, 2],
      createMockContext(),
    );
    expect(body.elevation).toEqual([null, null, 12.5, null]);

    respondWith('{"elevation":[nan]}');
    const lone = await getOpenMeteoService().getElevation([90], [0], createMockContext());
    expect(lone.elevation).toEqual([null]);
  });

  it('parses a body with no nan unchanged — real zeros and negatives included', async () => {
    respondWith('{"elevation":[0.0, 0.0, -427.0, 128.0]}');
    const body = await getOpenMeteoService().getElevation(
      [0, 89.9, 31.5, 66],
      [0, 0, 35.5, -180],
      createMockContext(),
    );
    expect(body.elevation).toEqual([0, 0, -427, 128]);
  });

  it('sends longitude 180 upstream as -180, the same meridian the DEM answers', async () => {
    respondWith('{"elevation":[128.0, 128.0, 59.0]}');
    await getOpenMeteoService().getElevation(
      [66, 66, 47.6062],
      [180, -180, -122.3321],
      createMockContext(),
    );
    expect(requestedUrls()[0]).toContain('longitude=-180,-180,-122.3321');
    expect(requestedUrls()[0]).toContain('latitude=66,66,47.6062');
  });

  it('leaves nan alone on every other endpoint — an unparseable forecast body still retries', async () => {
    // The nan read is scoped to the elevation response; a gridded endpoint's nan
    // elsewhere in the body stays an unparseable, transient response.
    respondWith('{"latitude":47.6,"hourly":{"time":["2026-07-30T00:00"],"temperature_2m":[nan]}}');

    const error = await getOpenMeteoService()
      .getForecast(47.6, -122.3, { hourly: ['temperature_2m'] }, createMockContext())
      .catch((e: Error) => e);

    expect(error).toMatchObject({ code: JsonRpcErrorCode.ServiceUnavailable });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});

describe('OpenMeteoService flood cells (#154)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', fetchMock);
    initOpenMeteoService();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends comma-joined latitude and longitude with literal commas, forwards window/model/timezone, and omits ensemble', async () => {
    const liveTwoCells = [
      {
        latitude: 38.575005,
        longitude: -90.22499,
        generationtime_ms: 0.09,
        utc_offset_seconds: 0,
        timezone: 'GMT',
        timezone_abbreviation: 'GMT',
        elevation: 118.0,
        daily_units: { time: 'iso8601', river_discharge: 'm³/s' },
        daily: { time: ['2024-05-01'], river_discharge: [1.36] },
      },
      {
        latitude: 38.625,
        longitude: -90.22499,
        generationtime_ms: 0.01,
        utc_offset_seconds: 0,
        timezone: 'GMT',
        timezone_abbreviation: 'GMT',
        elevation: 142.0,
        location_id: 1,
        daily_units: { time: 'iso8601', river_discharge: 'm³/s' },
        daily: { time: ['2024-05-01'], river_discharge: [12077.13] },
      },
    ];
    respondWith(JSON.stringify(liveTwoCells));

    const ctx = createMockContext();
    const result = await getOpenMeteoService().getFloodCells(
      [38.575, 38.625],
      [-90.224995, -90.224995],
      {
        daily: ['river_discharge'],
        models: ['consolidated_v4'],
        start_date: '2024-05-01',
        end_date: '2024-05-14',
        timezone: 'Asia/Tokyo',
      },
      ctx,
    );

    expect(result).toEqual(liveTwoCells);
    const [url] = requestedUrls();
    const parsed = new URL(url ?? '');
    expect(parsed.origin).toBe('https://flood-api.open-meteo.com');
    expect(parsed.pathname).toBe('/v1/flood');
    // Literal commas on the wire (never %2C).
    expect(url).toContain('latitude=38.575,38.625');
    expect(url).toContain('longitude=-90.224995,-90.224995');
    expect(parsed.searchParams.get('daily')).toBe('river_discharge');
    expect(parsed.searchParams.get('models')).toBe('consolidated_v4');
    expect(parsed.searchParams.get('start_date')).toBe('2024-05-01');
    expect(parsed.searchParams.get('end_date')).toBe('2024-05-14');
    expect(parsed.searchParams.get('timezone')).toBe('Asia/Tokyo');
    expect(parsed.searchParams.has('ensemble')).toBe(false);
    expect(parsed.searchParams.has('forecast_days')).toBe(false);
  });

  it('defaults timezone to GMT and forwards forecast_days when provided', async () => {
    respondWith(
      JSON.stringify([
        {
          latitude: -59.975,
          longitude: -68.024994,
          generationtime_ms: 0.02,
          utc_offset_seconds: 0,
          timezone: 'GMT',
          timezone_abbreviation: 'GMT',
          elevation: 0,
          daily_units: { time: 'iso8601', river_discharge: 'm³/s' },
          daily: { time: ['2026-12-29'], river_discharge: [null] },
        },
        {
          latitude: null,
          longitude: null,
          generationtime_ms: 0.001,
          utc_offset_seconds: 0,
          timezone: 'GMT',
          timezone_abbreviation: 'GMT',
          location_id: 1,
        },
      ]),
    );

    const result = await getOpenMeteoService().getFloodCells(
      [-59.975, -60.025],
      [-68.024994, -68.024994],
      { daily: ['river_discharge'], forecast_days: 7 },
      createMockContext(),
    );

    expect(Array.isArray(result)).toBe(true);
    if (!Array.isArray(result)) throw new Error('Expected array');
    expect(result).toHaveLength(2);
    expect(result[1]?.latitude).toBeNull();
    expect(result[1]?.daily).toBeUndefined();
    const parsed = new URL(requestedUrls()[0] ?? '');
    expect(parsed.searchParams.get('timezone')).toBe('GMT');
    expect(parsed.searchParams.get('forecast_days')).toBe('7');
    expect(parsed.searchParams.has('models')).toBe(false);
  });

  it('normalizes a single-object success response into a one-element array', async () => {
    const single = {
      latitude: 38.625,
      longitude: -90.174995,
      generationtime_ms: 0.06,
      utc_offset_seconds: 0,
      timezone: 'GMT',
      timezone_abbreviation: 'GMT',
      elevation: 145.0,
      daily_units: { time: 'iso8601', river_discharge: 'm³/s' },
      daily: { time: ['2024-05-01'], river_discharge: [0.69] },
    };
    respondWith(JSON.stringify(single));

    const result = await getOpenMeteoService().getFloodCells(
      [38.625],
      [-90.174995],
      { daily: ['river_discharge'], start_date: '2024-05-01', end_date: '2024-05-01' },
      createMockContext(),
    );

    expect(result).toEqual([single]);
  });

  it('preserves an enveloped HTTP 400 error without retrying so the tool can classify it', async () => {
    const reason =
      'Your API call requests too much data. Please reduce the number of variables, locations and/or weather models.';
    respondWith(JSON.stringify({ error: true, reason }), 400);

    const result = await getOpenMeteoService().getFloodCells(
      [38.575, 38.625],
      [-90.225, -90.175],
      { daily: ['river_discharge'], start_date: '1997-01-01', end_date: '2026-12-01' },
      createMockContext(),
    );

    expect(Array.isArray(result)).toBe(false);
    expect(result).toEqual({ error: true, reason });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('forwards ctx.signal cancellation without retrying and keeps URLs out of errors and logs', async () => {
    const controller = new AbortController();
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => {
      const sig = init?.signal;
      return new Promise((_resolve, reject) => {
        sig?.addEventListener('abort', () =>
          reject(sig.reason ?? new DOMException('Aborted', 'AbortError')),
        );
        controller.abort(new DOMException('Caller cancelled', 'AbortError'));
      });
    });

    const ctx = createMockContext({ signal: controller.signal });
    await expect(
      getOpenMeteoService().getFloodCells(
        [38.575, 38.625],
        [-90.225, -90.175],
        { daily: ['river_discharge'], forecast_days: 7 },
        ctx,
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Transient 503 retries and never leaks the request URL in errors or logs.
    fetchMock.mockClear();
    respondWith('{"error":true,"reason":"upstream busy"}', 503);
    const logCtx = createMockContext();
    const err = await getOpenMeteoService()
      .getFloodCells(
        [38.575, 38.625],
        [-90.225, -90.175],
        { daily: ['river_discharge'], forecast_days: 7 },
        logCtx,
      )
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(McpError);
    expect(JSON.stringify(err)).not.toContain('flood-api.open-meteo.com');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});

describe('reshapeColumnar', () => {
  it('zips time and variable arrays into per-timestamp records', () => {
    const result = reshapeColumnar({
      time: ['2026-05-30T00:00', '2026-05-30T01:00'],
      temperature_2m: [10.1, 9.4],
      precipitation: [0.0, 0.5],
    });

    expect(result).toHaveLength(2);
    expect(result[0]).toEqual({
      time: '2026-05-30T00:00',
      temperature_2m: 10.1,
      precipitation: 0.0,
    });
    expect(result[1]).toEqual({
      time: '2026-05-30T01:00',
      temperature_2m: 9.4,
      precipitation: 0.5,
    });
  });

  it('preserves null values in arrays (e.g. ocean_current_velocity inland)', () => {
    const result = reshapeColumnar({
      time: ['2026-05-30T00:00'],
      ocean_current_velocity: [null],
    });

    expect(result[0]).toEqual({ time: '2026-05-30T00:00', ocean_current_velocity: null });
  });

  it('handles a single-element block', () => {
    const result = reshapeColumnar({
      time: ['2026-05-30'],
      temperature_2m_max: [15.9],
    });

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ time: '2026-05-30', temperature_2m_max: 15.9 });
  });

  it('units are NOT included in records — they live in the units map', () => {
    const result = reshapeColumnar({
      time: ['2026-05-30T00:00'],
      temperature_2m: [10.1],
    });
    expect(result[0]).not.toHaveProperty('unit');
    expect(result[0]).not.toHaveProperty('temperature_2m_unit');
  });

  it('exact parallel alignment across four variables × three timestamps', () => {
    // The central correctness risk: variable[i] must map to time[i] for every variable.
    const result = reshapeColumnar({
      time: ['T0', 'T1', 'T2'],
      var_a: [100, 200, 300],
      var_b: [10, 20, 30],
      var_c: [1, 2, 3],
      var_d: [0.1, 0.2, 0.3],
    });

    expect(result).toHaveLength(3);
    expect(result[0]).toEqual({ time: 'T0', var_a: 100, var_b: 10, var_c: 1, var_d: 0.1 });
    expect(result[1]).toEqual({ time: 'T1', var_a: 200, var_b: 20, var_c: 2, var_d: 0.2 });
    expect(result[2]).toEqual({ time: 'T2', var_a: 300, var_b: 30, var_c: 3, var_d: 0.3 });
  });

  it('null in the middle of an array aligns correctly with adjacent real values', () => {
    // A mid-array null for one variable should not shift subsequent values.
    const result = reshapeColumnar({
      time: ['T0', 'T1', 'T2'],
      wave_height: [1.0, null, 3.0],
      wave_period: [8.0, 8.5, 9.0],
    });

    expect(result[0]).toEqual({ time: 'T0', wave_height: 1.0, wave_period: 8.0 });
    expect(result[1]).toEqual({ time: 'T1', wave_height: null, wave_period: 8.5 });
    expect(result[2]).toEqual({ time: 'T2', wave_height: 3.0, wave_period: 9.0 });
  });

  it('all-null variable produces null at every position', () => {
    const result = reshapeColumnar({
      time: ['T0', 'T1'],
      ocean_current_velocity: [null, null],
      wave_height: [1.0, 2.0],
    });

    expect(result[0]?.ocean_current_velocity).toBeNull();
    expect(result[1]?.ocean_current_velocity).toBeNull();
    // The other variable is unaffected
    expect(result[0]?.wave_height).toBe(1.0);
    expect(result[1]?.wave_height).toBe(2.0);
  });

  it('time-only block (no variables) produces records with only the time field', () => {
    // Edge case: the API should never send this, but reshapeColumnar must not crash.
    const result = reshapeColumnar({ time: ['T0', 'T1'] });
    expect(result).toHaveLength(2);
    expect(result[0]).toEqual({ time: 'T0' });
    expect(result[1]).toEqual({ time: 'T1' });
  });
});

describe('formatUnits', () => {
  it('formats a units map as a readable string', () => {
    const out = formatUnits({ time: 'iso8601', temperature_2m: '°C', precipitation: 'mm' });
    expect(out).toBe('time: iso8601 | temperature_2m: °C | precipitation: mm');
  });

  it('returns empty string for undefined', () => {
    expect(formatUnits(undefined)).toBe('');
  });

  it('includes the time key in the formatted string (#24)', () => {
    // Upstream gives time a real unit (iso8601) and structuredContent.*_units keeps
    // it — dropping it here left content[] carrying an incomplete units map for
    // text-only clients.
    const out = formatUnits({ time: 'iso8601', pm2_5: 'μg/m³' });
    expect(out).toContain('time: iso8601');
    expect(out).toContain('pm2_5: μg/m³');
  });

  it('formats a map with no time entry unchanged', () => {
    expect(formatUnits({ river_discharge: 'm³/s' })).toBe('river_discharge: m³/s');
  });
});

describe('formatRecord', () => {
  it('renders time as the leading label and omits it from the variable list', () => {
    // formatRecord's time exclusion is unrelated to formatUnits' — a record's
    // timestamp is already its leading label, so repeating it in the per-variable
    // listing would be redundant. A units map has no such leading label, which is
    // why the two functions treat `time` differently.
    expect(formatRecord({ time: '2024-07-01T00:00', temperature_2m: 18, precipitation: 0 })).toBe(
      '**2024-07-01T00:00** — temperature_2m: 18 | precipitation: 0',
    );
  });

  it('renders null values explicitly rather than dropping them', () => {
    expect(formatRecord({ time: '2024-07-01', river_discharge: null })).toBe(
      '**2024-07-01** — river_discharge: null',
    );
  });
});

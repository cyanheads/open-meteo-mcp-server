/**
 * @fileoverview Tests for openmeteo_get_ensemble tool.
 * @module tests/tools/get-ensemble.tool.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openmeteoGetEnsembleTool } from '@/mcp-server/tools/definitions/get-ensemble.tool.js';
import { INLINE_CHARS } from '@/mcp-server/tools/spill-utils.js';
import { ENSEMBLE_CADENCE, findCadenceMismatches } from '@/mcp-server/tools/variable-cadence.js';
import { renderedText } from '../helpers/commonmark.js';
import { firstText, trailerOf } from '../helpers/content.js';
import { fixedOffsetHours } from '../helpers/fixed-offset-hours.js';
import { rowBudgetFor, structuredSize } from '../helpers/inline-surface.js';
import { expectNoCanvasDisclosureOnce } from '../helpers/no-canvas.js';
import { wireError } from '../helpers/wire-error.js';

const mockGetEnsemble = vi.fn();
const mockSpillover = vi.fn();

vi.mock('@/services/open-meteo/open-meteo-service.js', () => ({
  getOpenMeteoService: () => ({ getEnsemble: mockGetEnsemble }),
}));

// Mock spillover only — the real inferSchemaFromRows backs deriveSpillSchema, so the
// schema the handler hands to spillover() is genuinely derived, not stubbed.
vi.mock('@cyanheads/mcp-ts-core/canvas', async (importActual) => ({
  ...(await importActual<typeof import('@cyanheads/mcp-ts-core/canvas')>()),
  spillover: (...args: unknown[]) => mockSpillover(...args),
}));

let mockCanvasInstance: unknown;

/** Column type by name from the schema handed to spillover(). */
const spilledSchemaType = (name: string): string | undefined => {
  const [opts] = mockSpillover.mock.calls[0] as [{ schema?: { name: string; type: string }[] }];
  return opts.schema?.find((c) => c.name === name)?.type;
};

/** Column names in the schema handed to spillover(). */
const spilledSchemaNames = (): string[] => {
  const [opts] = mockSpillover.mock.calls[0] as [{ schema?: { name: string }[] }];
  return (opts.schema ?? []).map((c) => c.name);
};

/**
 * A gfs025-shaped hourly block: 31 member columns per variable. Wide enough that a
 * real 16-day pull overflows the inline budget, matching the live repro.
 */
const memberBlock = (
  time: string[],
  valueAt: (row: number, member: number) => number | null,
  variable = 'temperature_2m',
): Record<string, (number | null)[] | string[]> => {
  const block: Record<string, (number | null)[] | string[]> = { time };
  for (let m = 1; m <= 31; m++) {
    block[`${variable}_member${String(m).padStart(2, '0')}`] = time.map((_, row) =>
      valueAt(row, m),
    );
  }
  return block;
};

/** `count` consecutive hourly ISO timestamps. */
const hourlyTimes = (count: number, from = '2026-06-18T00:00'): string[] =>
  Array.from({ length: count }, (_, i) => {
    const d = new Date(from);
    d.setHours(d.getHours() + i);
    return d.toISOString().slice(0, 16);
  });

vi.mock('@/services/canvas-accessor.js', () => ({
  getCanvas: () => mockCanvasInstance,
}));

/**
 * Real upstream envelope shape: the ensemble API returns NO top-level
 * models/members fields — member identity lives only in the column names.
 */
const MOCK_RESPONSE = {
  latitude: 47.595562,
  longitude: -122.32443,
  elevation: 59.0,
  utc_offset_seconds: -25200,
  timezone: 'America/Los_Angeles',
  timezone_abbreviation: 'GMT-7',
  generationtime_ms: 4.2,
  hourly_units: {
    time: 'iso8601',
    temperature_2m_member01: '°C',
    temperature_2m_member02: '°C',
  },
  hourly: {
    time: ['2026-06-03T00:00', '2026-06-03T01:00'],
    temperature_2m_member01: [14.2, 13.8],
    temperature_2m_member02: [14.9, 14.3],
  },
};

/**
 * The epoch an upstream wall clock names at the fixture's `utc_offset_seconds`: the instant
 * an offset-suffixed output time must still name, whatever offset its suffix carries.
 */
const instantOf = (wallClock: string, utcOffsetSeconds = MOCK_RESPONSE.utc_offset_seconds) =>
  Date.parse(`${wallClock}:00Z`) - utcOffsetSeconds * 1000;

describe('openmeteoGetEnsembleTool', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCanvasInstance = undefined;
    mockSpillover.mockResolvedValue({ spilled: false, previewRows: [] });
  });

  it('reshapes per-member columnar response into per-timestamp records', async () => {
    mockGetEnsemble.mockResolvedValue(MOCK_RESPONSE);
    const ctx = createMockContext({ errors: openmeteoGetEnsembleTool.errors });
    const input = openmeteoGetEnsembleTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      hourly_variables: ['temperature_2m'],
      models: 'ecmwf_ifs025',
    });
    const result = await openmeteoGetEnsembleTool.handler(input, ctx);

    expect(result.hourly).toHaveLength(2);
    expect(result.hourly![0]).toEqual({
      time: '2026-06-03T00:00-07:00',
      temperature_2m_member01: 14.2,
      temperature_2m_member02: 14.9,
    });
    expect(result.hourly![1]).toEqual({
      time: '2026-06-03T01:00-07:00',
      temperature_2m_member01: 13.8,
      temperature_2m_member02: 14.3,
    });
    expect(result.model).toBe('ecmwf_ifs025');
    expect(result.member_count).toBe(2);
    expect(result.truncated).toBe(false);
    expect(result.hourly_units).toMatchObject({
      temperature_2m_member01: '°C',
      temperature_2m_member02: '°C',
    });
  });

  it('returns daily ensemble records when daily_variables provided', async () => {
    mockGetEnsemble.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly: undefined,
      hourly_units: undefined,
      daily_units: { time: 'iso8601', temperature_2m_max_member01: '°C' },
      daily: {
        time: ['2026-06-03', '2026-06-04'],
        temperature_2m_max_member01: [18.5, 20.1],
      },
    });
    const ctx = createMockContext({ errors: openmeteoGetEnsembleTool.errors });
    const input = openmeteoGetEnsembleTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      daily_variables: ['temperature_2m_max'],
    });
    const result = await openmeteoGetEnsembleTool.handler(input, ctx);

    expect(result.daily).toHaveLength(2);
    expect(result.daily![0]).toEqual({
      time: '2026-06-03',
      temperature_2m_max_member01: 18.5,
    });
    expect(result.daily_units).toMatchObject({ temperature_2m_max_member01: '°C' });
  });

  it('derives member_count from distinct _memberNN column suffixes across hourly and daily blocks', async () => {
    mockGetEnsemble.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly: {
        time: ['2026-06-03T00:00'],
        temperature_2m: [14.0], // base/control column — not a member
        temperature_2m_member01: [14.2],
        temperature_2m_member02: [14.9],
      },
      daily_units: { time: 'iso8601', temperature_2m_max_member01: '°C' },
      daily: {
        time: ['2026-06-03'],
        temperature_2m_max: [18.0],
        temperature_2m_max_member01: [18.5],
        temperature_2m_max_member02: [19.0],
        temperature_2m_max_member03: [17.8],
      },
    });
    const ctx = createMockContext({ errors: openmeteoGetEnsembleTool.errors });
    const input = openmeteoGetEnsembleTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      hourly_variables: ['temperature_2m'],
      daily_variables: ['temperature_2m_max'],
    });
    const result = await openmeteoGetEnsembleTool.handler(input, ctx);

    // Distinct suffixes are 01, 02, 03 — the same member across variables/blocks counts once
    expect(result.member_count).toBe(3);
    // models omitted from input → the default model is what was requested (#73)
    expect(result.model).toBe('ecmwf_ifs025_ensemble');
  });

  it('echoes the requested model and leaves member_count absent when no member columns exist', async () => {
    mockGetEnsemble.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly: {
        time: ['2026-06-03T00:00'],
        temperature_2m: [14.0],
      },
    });
    const ctx = createMockContext({ errors: openmeteoGetEnsembleTool.errors });
    const input = openmeteoGetEnsembleTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      hourly_variables: ['temperature_2m'],
      models: 'gfs025',
    });
    const result = await openmeteoGetEnsembleTool.handler(input, ctx);

    expect(result.model).toBe('gfs025');
    expect(result.member_count).toBeUndefined();
  });

  it.each([
    { models: ' gem_global_ensemble', echoed: 'gem_global_ensemble' },
    { models: 'ncep_gefs05', echoed: 'ncep_gefs05' },
    { models: ' ', echoed: 'ecmwf_ifs025_ensemble' },
    { models: '', echoed: 'ecmwf_ifs025_ensemble' },
    // A blank segment drops, and a repeat is one model (#98); delimiter-only models reject (#119).
    { models: 'ecmwf_ifs025_ensemble,', echoed: 'ecmwf_ifs025_ensemble' },
    { models: 'ncep_gefs025, ncep_gefs025', echoed: 'ncep_gefs025' },
  ])('sends and echoes models "$models" as $echoed (#62, #73)', async ({ models, echoed }) => {
    mockGetEnsemble.mockResolvedValue(MOCK_RESPONSE);
    const ctx = createMockContext({ errors: openmeteoGetEnsembleTool.errors });
    const input = openmeteoGetEnsembleTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      hourly_variables: ['temperature_2m'],
      models,
    });
    const result = await openmeteoGetEnsembleTool.handler(input, ctx);

    const params = mockGetEnsemble.mock.calls[0]?.[2] as { models?: string[] };
    expect(params.models).toEqual([echoed]);
    expect(openmeteoGetEnsembleTool.output.parse(result).model).toBe(echoed);
    const text = firstText(openmeteoGetEnsembleTool.format!(result));
    expect(text).toContain(`**Model:** ${echoed}`);
  });

  it('rejects delimiter-only models " , " as invalid_variable before the network call (#119)', async () => {
    const input = openmeteoGetEnsembleTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      hourly_variables: ['temperature_2m'],
      models: ' , ',
    });
    await expect(wireError(openmeteoGetEnsembleTool, input)).resolves.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: expect.stringContaining('omit models'),
      data: {
        reason: 'invalid_variable',
        recovery: { hint: expect.stringContaining('omit models') },
      },
    });
    expect(mockGetEnsemble).not.toHaveBeenCalled();
  });

  it('never calls the Ensemble API without a model, and reports the default on both surfaces (#73)', async () => {
    // The Ensemble API rejects a request with no models parameter (HTTP 400 "Model
    // 'best_match' is not supported by the Ensemble API"), so an omitted models must
    // reach the service as the documented default.
    mockGetEnsemble.mockResolvedValue(MOCK_RESPONSE);

    const result = await runToolContract(openmeteoGetEnsembleTool, {
      latitude: 47.6,
      longitude: -122.3,
      hourly_variables: ['temperature_2m'],
      forecast_days: 1,
    });

    expect(result.isError).toBeFalsy();
    const params = mockGetEnsemble.mock.calls[0]?.[2] as { models?: string[] };
    expect(params.models).toEqual(['ecmwf_ifs025_ensemble']);
    expect((result.structuredContent as { model?: string }).model).toBe('ecmwf_ifs025_ensemble');
    expect(firstText(result.content)).toContain('**Model:** ecmwf_ifs025_ensemble');
    expect(firstText(result.content)).not.toContain('default blend');
  });

  it('names the default model, not an API default blend, on every advertised surface (#73)', () => {
    const shape = openmeteoGetEnsembleTool.input.shape;
    const modelOutput = openmeteoGetEnsembleTool.output.shape.model;
    for (const text of [
      openmeteoGetEnsembleTool.description,
      shape.models.description ?? '',
      modelOutput.description ?? '',
    ]) {
      expect(text).toContain('ecmwf_ifs025_ensemble');
      expect(text).not.toMatch(/default blend/i);
    }
    expect(openmeteoGetEnsembleTool.description).toContain(
      'Omit models to use ecmwf_ifs025_ensemble.',
    );
  });

  it('sends an undocumented model name upstream unrejected (#31)', async () => {
    // The advertised list is not an allowlist: a model Open-Meteo adds after this
    // release must reach the API rather than die on a local check.
    mockGetEnsemble.mockResolvedValue(MOCK_RESPONSE);
    const ctx = createMockContext({ errors: openmeteoGetEnsembleTool.errors });
    const input = openmeteoGetEnsembleTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      hourly_variables: ['temperature_2m'],
      models: 'a_model_open_meteo_added_later',
    });

    const result = await openmeteoGetEnsembleTool.handler(input, ctx);

    const params = mockGetEnsemble.mock.calls[0]?.[2] as { models?: string[] };
    expect(params?.models).toEqual(['a_model_open_meteo_added_later']);
    expect(result.model).toBe('a_model_open_meteo_added_later');
  });

  it('advertises the documented ensemble models in the description and recovery hint (#31)', () => {
    const invalidVariable = openmeteoGetEnsembleTool.errors?.find(
      (entry) => entry.reason === 'invalid_variable',
    );

    for (const model of [
      'ecmwf_ifs025_ensemble',
      'ecmwf_aifs025_ensemble',
      'ukmo_global_ensemble_20km',
      'google_weathernext2_ensemble',
    ]) {
      expect(openmeteoGetEnsembleTool.description).toContain(model);
      expect(invalidVariable?.recovery).toContain(model);
    }
  });

  it('throws no_variables_requested when neither hourly nor daily provided', async () => {
    const ctx = createMockContext({ errors: openmeteoGetEnsembleTool.errors });
    const input = openmeteoGetEnsembleTool.input.parse({ latitude: 47.6, longitude: -122.3 });
    await expect(openmeteoGetEnsembleTool.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'no_variables_requested' },
    });
  });

  it('names a misplaced ensemble variable and its field (#26)', async () => {
    const ctx = createMockContext({ errors: openmeteoGetEnsembleTool.errors });
    const input = openmeteoGetEnsembleTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      hourly_variables: ['temperature_2m', 'precipitation_sum'],
    });

    await expect(openmeteoGetEnsembleTool.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: expect.stringContaining(
        'precipitation_sum is not valid in hourly_variables — Open-Meteo publishes it as a daily variable.',
      ),
      data: { reason: 'variable_wrong_cadence' },
    });
    expect(mockGetEnsemble).not.toHaveBeenCalled();
  });

  it('declares variable_wrong_cadence by the cadence the ensemble API serves a name under', () => {
    // The ensemble daily catalog holds weather_code and sunshine_duration, which the API
    // serves daily although its docs list them hourly only — the rule is what it serves.
    const when = openmeteoGetEnsembleTool.errors?.find(
      (entry) => entry.reason === 'variable_wrong_cadence',
    )?.when;
    expect(when).toBe(
      'A variable sat in the cadence field the ensemble API does not serve it under — for example precipitation_sum in hourly_variables, or precipitation in daily_variables — caught before the request is sent.',
    );
    expect(
      findCadenceMismatches(ENSEMBLE_CADENCE, ['precipitation_sum'], ['precipitation']).map(
        (m) => m.variable,
      ),
    ).toEqual(['precipitation_sum', 'precipitation']);
  });

  it('accepts temperature_2m_max in hourly_variables — the ensemble API publishes it there', async () => {
    // The forecast endpoint publishes it under daily only, so a shared catalog would
    // reject this valid request. The ensemble catalog is its own.
    mockGetEnsemble.mockResolvedValue(MOCK_RESPONSE);
    const ctx = createMockContext({ errors: openmeteoGetEnsembleTool.errors });
    const input = openmeteoGetEnsembleTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      hourly_variables: ['temperature_2m_max'],
    });

    await openmeteoGetEnsembleTool.handler(input, ctx);

    const callArgs = mockGetEnsemble.mock.calls[0]?.[2] as { hourly?: string[] };
    expect(callArgs?.hourly).toEqual(['temperature_2m_max']);
  });

  it('sends an unknown ensemble variable name upstream unrejected (#7)', async () => {
    mockGetEnsemble.mockResolvedValue(MOCK_RESPONSE);
    const ctx = createMockContext({ errors: openmeteoGetEnsembleTool.errors });
    const input = openmeteoGetEnsembleTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      hourly_variables: ['temperature_2m', 'a_variable_open_meteo_added_later'],
    });

    await openmeteoGetEnsembleTool.handler(input, ctx);

    const callArgs = mockGetEnsemble.mock.calls[0]?.[2] as { hourly?: string[] };
    expect(callArgs?.hourly).toEqual(['temperature_2m', 'a_variable_open_meteo_added_later']);
  });

  it('notices a variable the selected model does not carry, naming it once per variable', async () => {
    // temperature_2m_max under hourly is real data on ecmwf_ifs025 and an all-null
    // column with unit "undefined" on gfs025 — verified live. The notice strips the
    // _memberNN suffix so a wide fan-out names the variable once.
    mockGetEnsemble.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly_units: {
        time: 'iso8601',
        temperature_2m_max: 'undefined',
        temperature_2m_max_member01: 'undefined',
        temperature_2m_max_member02: 'undefined',
      },
      hourly: {
        time: ['2026-06-03T00:00', '2026-06-03T01:00'],
        temperature_2m_max_member01: [null, null],
        temperature_2m_max_member02: [null, null],
      },
    });
    const ctx = createMockContext({ errors: openmeteoGetEnsembleTool.errors });
    const input = openmeteoGetEnsembleTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      hourly_variables: ['temperature_2m_max'],
      models: 'gfs025',
    });

    await openmeteoGetEnsembleTool.handler(input, ctx);

    const notice = getEnrichment(ctx).notice;
    expect(notice).toContain('temperature_2m_max returned no data on any member');
    expect(notice).toContain('gfs025');
    expect(notice).not.toContain('member01');
  });

  it('names the default model in the unserved-variable notice when models was omitted (#73)', async () => {
    mockGetEnsemble.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly_units: { time: 'iso8601', snowfall_member01: 'undefined' },
      hourly: { time: ['2026-06-03T00:00'], snowfall_member01: [null] },
    });
    const ctx = createMockContext({ errors: openmeteoGetEnsembleTool.errors });
    const input = openmeteoGetEnsembleTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      hourly_variables: ['snowfall'],
    });

    await openmeteoGetEnsembleTool.handler(input, ctx);

    const notice = String(getEnrichment(ctx).notice);
    expect(notice).toContain('which means ecmwf_ifs025_ensemble does not serve that name.');
    expect(notice).not.toContain('default blend');
  });

  it('points names from another endpoint’s family at the tool that serves them', async () => {
    // Live: /v1/ensemble answers hourly=pm2_5 and hourly=wave_height with HTTP 200 and
    // every member's column all null under the unit "undefined".
    mockGetEnsemble.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly_units: {
        time: 'iso8601',
        pm2_5_member01: 'undefined',
        wave_height_member01: 'undefined',
      },
      hourly: { time: ['2026-06-03T00:00'], pm2_5_member01: [null], wave_height_member01: [null] },
    });

    const result = await runToolContract(openmeteoGetEnsembleTool, {
      latitude: 47.6,
      longitude: -122.3,
      hourly_variables: ['pm2_5', 'wave_height'],
    });

    const notice = (result.structuredContent as { notice?: string }).notice;
    expect(notice).toBe(
      'pm2_5, wave_height returned no data on any member — Open-Meteo reported the unit as "undefined", which means ecmwf_ifs025_ensemble does not serve those names. Request pm2_5, wave_height from the tool that serves that kind of variable — air-quality variables (pm2_5, …) from openmeteo_get_air_quality, marine variables (wave_height, …) from openmeteo_get_marine — or drop them.',
    );
    expect(firstText(result.content.slice(-1))).toContain('openmeteo_get_air_quality');
  });

  it('offers no other model for a name no requested model serves (#98)', async () => {
    // Live: hourly=pm2_5 comes back under the unit "undefined" from ecmwf_ifs025_ensemble and
    // from ncep_gefs025 alike, so sending the caller to another model loops.
    mockGetEnsemble.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly_units: { time: 'iso8601', pm2_5: 'undefined', pm2_5_member01: 'undefined' },
      hourly: { time: ['2026-06-03T00:00'], pm2_5: [null], pm2_5_member01: [null] },
    });

    const result = await runToolContract(openmeteoGetEnsembleTool, {
      latitude: 47.6,
      longitude: -122.3,
      hourly_variables: ['pm2_5'],
      models: 'ncep_gefs025',
    });

    const notice = String((result.structuredContent as { notice?: string }).notice);
    expect(notice).toBe(
      'pm2_5 returned no data on any member — Open-Meteo reported the unit as "undefined", which means ncep_gefs025 does not serve that name. Request pm2_5 from the tool that serves that kind of variable — air-quality variables (pm2_5, …) from openmeteo_get_air_quality, marine variables (wave_height, …) from openmeteo_get_marine — or drop it.',
    );
    expect(notice).not.toMatch(/another model|models value/);
  });

  it('stays quiet when every requested column carries a real unit', async () => {
    mockGetEnsemble.mockResolvedValue(MOCK_RESPONSE);
    const ctx = createMockContext({ errors: openmeteoGetEnsembleTool.errors });
    const input = openmeteoGetEnsembleTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      hourly_variables: ['temperature_2m'],
      models: 'ecmwf_ifs025',
    });

    await openmeteoGetEnsembleTool.handler(input, ctx);

    expect(getEnrichment(ctx).notice).toBeUndefined();
  });

  // --- timezone (#38, #131) --------------------------------------------------

  it('treats an empty timezone as the tool default ("auto") (#131)', async () => {
    mockGetEnsemble.mockResolvedValue(MOCK_RESPONSE);
    const ctxEmpty = createMockContext({ errors: openmeteoGetEnsembleTool.errors });
    const ctxOmitted = createMockContext({ errors: openmeteoGetEnsembleTool.errors });
    const withEmpty = openmeteoGetEnsembleTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      hourly_variables: ['temperature_2m'],
      models: 'ecmwf_ifs025',
      timezone: '',
    });
    const withOmitted = openmeteoGetEnsembleTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      hourly_variables: ['temperature_2m'],
      models: 'ecmwf_ifs025',
    });
    await openmeteoGetEnsembleTool.handler(withEmpty, ctxEmpty);
    await openmeteoGetEnsembleTool.handler(withOmitted, ctxOmitted);
    expect(mockGetEnsemble).toHaveBeenCalledTimes(2);
    expect(mockGetEnsemble.mock.calls[0]?.slice(0, 3)).toEqual(
      mockGetEnsemble.mock.calls[1]?.slice(0, 3),
    );
    expect(mockGetEnsemble.mock.calls[0]?.[2]).toMatchObject({ timezone: 'auto' });
  });

  it.each([' ', '   ', '\t'])(
    'rejects a whitespace-only timezone %j before the network call (#38, #131)',
    async (timezone) => {
      const input = openmeteoGetEnsembleTool.input.parse({
        latitude: 47.6,
        longitude: -122.3,
        hourly_variables: ['temperature_2m'],
        models: 'ecmwf_ifs025',
        timezone,
      });
      await expect(wireError(openmeteoGetEnsembleTool, input)).resolves.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        message: expect.stringContaining('timezone contained only whitespace'),
        data: {
          reason: 'invalid_timezone',
          recovery: { hint: expect.stringContaining('IANA') },
        },
      });
      expect(mockGetEnsemble).not.toHaveBeenCalled();
    },
  );

  it('reclassifies the upstream Invalid timezone envelope away from invalid_variable (#38)', async () => {
    // Live upstream shape for an unknown zone: HTTP 400, {"reason":"Invalid timezone","error":true}.
    mockGetEnsemble.mockResolvedValue({
      ...MOCK_RESPONSE,
      error: true,
      reason: 'Invalid timezone',
    });
    const input = openmeteoGetEnsembleTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      hourly_variables: ['temperature_2m'],
      models: 'ecmwf_ifs025',
      timezone: 'Mars/Olympus',
    });
    await expect(wireError(openmeteoGetEnsembleTool, input)).resolves.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: expect.stringContaining('Open-Meteo rejected the requested timezone'),
      data: {
        reason: 'invalid_timezone',
        recovery: { hint: expect.stringContaining('auto') },
      },
    });
  });

  it('still defaults an omitted timezone to auto (#38)', async () => {
    mockGetEnsemble.mockResolvedValue(MOCK_RESPONSE);
    const ctx = createMockContext({ errors: openmeteoGetEnsembleTool.errors });
    const input = openmeteoGetEnsembleTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      hourly_variables: ['temperature_2m'],
      models: 'ecmwf_ifs025',
    });
    await openmeteoGetEnsembleTool.handler(input, ctx);
    expect(mockGetEnsemble).toHaveBeenCalledWith(
      47.6,
      -122.3,
      expect.objectContaining({ timezone: 'auto' }),
      ctx,
    );
  });

  it('passes a valid IANA zone through unchanged (#38)', async () => {
    mockGetEnsemble.mockResolvedValue(MOCK_RESPONSE);
    const ctx = createMockContext({ errors: openmeteoGetEnsembleTool.errors });
    const input = openmeteoGetEnsembleTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      hourly_variables: ['temperature_2m'],
      models: 'ecmwf_ifs025',
      timezone: 'America/Los_Angeles',
    });
    await openmeteoGetEnsembleTool.handler(input, ctx);
    expect(mockGetEnsemble).toHaveBeenCalledWith(
      47.6,
      -122.3,
      expect.objectContaining({ timezone: 'America/Los_Angeles' }),
      ctx,
    );
  });

  it('frames the upstream unknown-variable rejection with the offending name and recovery hint', async () => {
    // Real upstream reason shape from the live ensemble endpoint
    mockGetEnsemble.mockResolvedValue({
      ...MOCK_RESPONSE,
      error: true,
      reason:
        'Invalid value: Cannot initialize SurfacePressureAndHeightVariable<VariableAndPreviousDay, VariableOrSpread<ForecastPressureVariable>, ForecastHeightVariable> from invalid String value bogus_ens_xyz.',
    });
    const input = openmeteoGetEnsembleTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      hourly_variables: ['bogus_ens_xyz'],
    });
    await expect(wireError(openmeteoGetEnsembleTool, input)).resolves.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: expect.stringMatching(/^Unknown variable or model name: bogus_ens_xyz\./),
      data: {
        reason: 'invalid_variable',
        recovery: { hint: expect.stringContaining('ecmwf_ifs025') },
      },
    });
  });

  it('classifies the upstream too-much-data rejection as request_too_large (#50)', async () => {
    // A member fan-out wide enough to trip the volume limit: the names and the model
    // are valid, so the unknown-name framing pointed the caller at spelling instead.
    mockGetEnsemble.mockResolvedValue({
      ...MOCK_RESPONSE,
      error: true,
      reason:
        'Your API call requests too much data. Please reduce the number of variables, locations and/or weather models.',
    });
    const input = openmeteoGetEnsembleTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      hourly_variables: ['temperature_2m', 'precipitation', 'wind_speed_10m'],
      models: 'ecmwf_ifs025_ensemble',
      forecast_days: 16,
      past_days: 92,
    });
    const error = await wireError(openmeteoGetEnsembleTool, input);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'request_too_large',
        recovery: { hint: expect.stringContaining('Narrow the request') },
      },
    });
    expect(error.message).toContain('too much data at once');
    expect(error.message).toContain('a models value with fewer members');
    expect(error.message).not.toMatch(/exact Open-Meteo API name/);
  });

  it('frames an unsupported-model rejection the same way', async () => {
    // Real upstream reason shape when models=<bogus> is rejected
    mockGetEnsemble.mockResolvedValue({
      ...MOCK_RESPONSE,
      error: true,
      reason:
        'Invalid value: Cannot initialize MultiDomains from invalid String value not_a_model.',
    });
    const ctx = createMockContext({ errors: openmeteoGetEnsembleTool.errors });
    const input = openmeteoGetEnsembleTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      hourly_variables: ['temperature_2m'],
      models: 'not_a_model',
    });
    await expect(openmeteoGetEnsembleTool.handler(input, ctx)).rejects.toMatchObject({
      message: expect.stringMatching(/^Unknown variable or model name: not_a_model\./),
      data: { reason: 'invalid_variable' },
    });
  });

  it('preserves null values from sparse member arrays', async () => {
    mockGetEnsemble.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly: {
        time: ['2026-06-03T00:00'],
        temperature_2m_member01: [null],
        temperature_2m_member02: [14.9],
      },
    });
    const ctx = createMockContext({ errors: openmeteoGetEnsembleTool.errors });
    const input = openmeteoGetEnsembleTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      hourly_variables: ['temperature_2m'],
    });
    const result = await openmeteoGetEnsembleTool.handler(input, ctx);
    expect(result.hourly![0]?.temperature_2m_member01).toBeNull();
    expect(result.hourly![0]?.temperature_2m_member02).toBe(14.9);
  });

  it('spills to DataCanvas and sets truncated=true when the payload exceeds the inline budget', async () => {
    const time = hourlyTimes(384, '2026-06-01T00:00');

    mockGetEnsemble.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly: memberBlock(time, (row, m) => 10 + ((row + m) % 20) + m / 100),
      hourly_units: { time: 'iso8601', temperature_2m_member01: '°C' },
    });

    const previewRows = time
      .slice(0, 5)
      .map((t, i) => ({ time: t, temperature_2m_member01: 10 + i }));
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: time.length, tableName: 'spilled_ens123' },
      previewRows,
    });

    const mockInstance = { canvasId: 'canvas-ens-456' };
    const mockCanvas = { acquire: vi.fn().mockResolvedValue(mockInstance) };
    mockCanvasInstance = mockCanvas;

    const ctx = createMockContext({ errors: openmeteoGetEnsembleTool.errors });
    const input = openmeteoGetEnsembleTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      hourly_variables: ['temperature_2m'],
      forecast_days: 16,
    });

    const result = await openmeteoGetEnsembleTool.handler(input, ctx);
    expect(mockCanvas.acquire).toHaveBeenCalled();
    expect(mockSpillover).toHaveBeenCalled();
    expect(result.truncated).toBe(true);
    expect(result.canvas_id).toBe('canvas-ens-456');
    expect(result.record_count).toBe(time.length);
    expect(result.table_name).toBe('spilled_ens123'); // #18: exact staged table name surfaced
    // Spillover path also derives member_count from the source columns
    expect(result.member_count).toBe(31);
  });

  it('spills a wide member fan-out that sits far below 500 rows', async () => {
    // #23: 384 rows × 31 member columns — the old row-count gate let this return
    // ~376 KB inline with no canvas_id and no retrieval path.
    const time = hourlyTimes(384, '2026-06-01T00:00');
    mockGetEnsemble.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly: memberBlock(time, (row, m) => 10 + ((row + m) % 20) + m / 100),
    });

    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: time.length, tableName: 'spilled_wide' },
      previewRows: [],
    });
    mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-wide' }) };

    const ctx = createMockContext({ errors: openmeteoGetEnsembleTool.errors });
    const input = openmeteoGetEnsembleTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      hourly_variables: ['temperature_2m'],
      models: 'gfs025',
      forecast_days: 16,
    });

    const result = await openmeteoGetEnsembleTool.handler(input, ctx);
    expect(time.length).toBeLessThan(500);
    expect(result.truncated).toBe(true);
    expect(result.canvas_id).toBe('canvas-wide');
    expect(result.table_name).toBe('spilled_wide');
  });

  it('stages on its own budget decision rather than re-asking spillover (#41)', async () => {
    // spillover() measures rows by JSON length alone, where this server's ceiling also
    // charges the row separators and the wider markdown rendering. Handing it the same
    // budget would let it decline a set the ceiling already rejected and return the
    // whole thing inline under truncated: false — the overshoot the ceiling exists to
    // prevent. It is told to stage instead, and truncated follows the decision made here.
    const time = hourlyTimes(600, '2026-06-01T00:00');
    mockGetEnsemble.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly: memberBlock(time, () => 15.0),
    });
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: time.length, tableName: 'spilled_ens02' },
      previewRows: [],
    });
    mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-ens-2' }) };

    const ctx = createMockContext({ errors: openmeteoGetEnsembleTool.errors });
    const input = openmeteoGetEnsembleTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      hourly_variables: ['temperature_2m'],
      forecast_days: 16,
    });

    const result = await openmeteoGetEnsembleTool.handler(input, ctx);

    const [opts] = mockSpillover.mock.calls[0] as [{ previewChars: number }];
    expect(opts.previewChars).toBe(1);
    expect(result.truncated).toBe(true);
    expect(result.canvas_id).toBe('canvas-ens-2');
    expect(result.table_name).toBe('spilled_ens02');
    expect(result.record_count).toBe(time.length);
  });

  it('returns inline without touching a canvas when the payload fits', async () => {
    const time = hourlyTimes(500, '2026-06-01T00:00');
    mockGetEnsemble.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly: { time, temperature_2m_member01: time.map(() => 15.0) },
    });

    const acquire = vi.fn();
    mockCanvasInstance = { acquire };

    const ctx = createMockContext({ errors: openmeteoGetEnsembleTool.errors });
    const input = openmeteoGetEnsembleTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      hourly_variables: ['temperature_2m'],
    });
    const result = await openmeteoGetEnsembleTool.handler(input, ctx);
    expect(result.truncated).toBe(false);
    expect(result.canvas_id).toBeUndefined();
    expect(result.record_count).toBe(500);
    expect(result.table_name).toBeUndefined(); // #18: no table name on the non-spill path
    // A result that fits must not mint a canvas — an acquired-but-unused canvas
    // holds a per-tenant slot the caller never learns about.
    expect(acquire).not.toHaveBeenCalled();
  });

  it('types member columns from real values when past_days leads with an all-null run', async () => {
    // #21: the leading placeholder rows exhaust spillover()'s own sniff window, so
    // every member column would be typed VARCHAR and its numbers String()-coerced.
    const total = 624;
    const nullLead = 240;
    const time = hourlyTimes(total);

    mockGetEnsemble.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly: memberBlock(time, (row, m) => (row < nullLead ? null : 15 + ((row + m) % 10) + 0.9)),
    });
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: total, tableName: 'spilled_types' },
      previewRows: [],
    });
    mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-types' }) };

    const ctx = createMockContext({ errors: openmeteoGetEnsembleTool.errors });
    const input = openmeteoGetEnsembleTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['temperature_2m'],
      models: 'gfs025',
      forecast_days: 16,
      past_days: 10,
    });
    await openmeteoGetEnsembleTool.handler(input, ctx);

    // An explicit schema is passed at all — spillover() must never infer here.
    const [opts] = mockSpillover.mock.calls[0] as [{ schema?: unknown }];
    expect(opts.schema).toBeDefined();
    expect(spilledSchemaType('temperature_2m_member01')).toBe('DOUBLE');
    expect(spilledSchemaType('temperature_2m_member31')).toBe('DOUBLE');
    expect(spilledSchemaType('time')).toBe('VARCHAR');
  });

  it('covers both cadences in the spill schema when hourly and daily are requested', async () => {
    // #22: hourly records are concatenated ahead of daily ones, so a preview-sized
    // sniff window never reaches a daily row and daily-only columns are never created.
    const hourlyTime = hourlyTimes(400);
    const dailyTime = Array.from(
      { length: 16 },
      (_, i) => `2026-06-${String(i + 1).padStart(2, '0')}`,
    );

    mockGetEnsemble.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly: memberBlock(hourlyTime, (row, m) => 10 + ((row + m) % 20) + 0.5),
      daily: memberBlock(dailyTime, (row, m) => 20 + ((row + m) % 8) + 0.5, 'temperature_2m_max'),
    });
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: hourlyTime.length + dailyTime.length, tableName: 'spilled_union' },
      previewRows: [],
    });
    mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-union' }) };

    const ctx = createMockContext({ errors: openmeteoGetEnsembleTool.errors });
    const input = openmeteoGetEnsembleTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['temperature_2m'],
      daily_variables: ['temperature_2m_max'],
      models: 'gfs025',
      forecast_days: 16,
      past_days: 10,
    });
    await openmeteoGetEnsembleTool.handler(input, ctx);

    const columns = spilledSchemaNames();
    expect(columns).toContain('temperature_2m_member01');
    expect(columns).toContain('temperature_2m_max_member01'); // daily-only column survives
    expect(columns).toContain('temperature_2m_max_member31');
    expect(spilledSchemaType('temperature_2m_max_member01')).toBe('DOUBLE');
  });

  it('formats output with model info and attribution', () => {
    const blocks = openmeteoGetEnsembleTool.format!({
      latitude: 47.6,
      longitude: -122.3,
      elevation: 59,
      timezone: 'America/Los_Angeles',
      utc_offset_seconds: -25200,
      model: 'ecmwf_ifs025',
      member_count: 51,
      record_count: 2,
      truncated: false,
      hourly: [{ time: '2026-06-03T00:00', temperature_2m_member01: 14.2 }],
      hourly_units: { temperature_2m_member01: '°C' },
    });
    expect(firstText(blocks)).toContain('Ensemble');
    expect(firstText(blocks)).toContain('ecmwf_ifs025');
    expect(firstText(blocks)).toContain('51');
    expect(firstText(blocks)).toContain('Open-Meteo.com');
  });

  it('surfaces non-null rows in the truncated preview when past_days leads with nulls, and reports the staged total in the heading', async () => {
    // Issue repro: past_days=10 → the ensemble models don't hindcast, so the earliest
    // rows are all-null placeholders. A chronological head-drain preview would be all
    // null while the staged canvas holds the useful forecast rows.
    const total = 624;
    const nullLead = 240; // leading all-null past-day rows
    const time = hourlyTimes(total);

    // member01 starts at 15 and member02 at 14 on the first row carrying data.
    const valueAt = (row: number, member: number) => {
      if (row < nullLead) return null;
      return member === 1 ? 15 + (row % 10) : 14 + (row % 8);
    };

    mockGetEnsemble.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly: memberBlock(time, valueAt),
      hourly_units: {
        time: 'iso8601',
        temperature_2m_member01: '°C',
        temperature_2m_member02: '°C',
      },
    });

    // spillover stages the full chronological set; its byte-drained previewRows would
    // be all-null here — the handler must build the inline preview independently.
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: total, tableName: 'spilled_ens789' },
      previewRows: time.slice(0, 5).map((t) => ({ time: t, temperature_2m_member01: null })),
    });

    const mockInstance = { canvasId: 'Ij7fx6D3bo' };
    mockCanvasInstance = { acquire: vi.fn().mockResolvedValue(mockInstance) };

    const ctx = createMockContext({ errors: openmeteoGetEnsembleTool.errors });
    const input = openmeteoGetEnsembleTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['temperature_2m'],
      models: 'gfs025',
      forecast_days: 16,
      past_days: 10,
    });
    const result = await openmeteoGetEnsembleTool.handler(input, ctx);

    expect(result.truncated).toBe(true);
    expect(result.record_count).toBe(total);
    expect(result.table_name).toBe('spilled_ens789'); // #18: exact staged table name surfaced
    // #14: the preview no longer leads with the all-null past-day rows — it starts at
    // the first row carrying data (index nullLead), with real member values.
    expect(result.hourly!.length).toBeGreaterThan(0);
    expect(Date.parse(String(result.hourly![0]?.time))).toBe(instantOf(time[nullLead] as string));
    expect(result.hourly![0]?.temperature_2m_member01).toBe(15);
    expect(result.hourly![0]?.temperature_2m_member02).toBe(14);
    // The staged canvas keeps every row; the preview is a strict subset of them.
    expect(result.hourly!.length).toBeLessThan(total);

    const text = firstText(openmeteoGetEnsembleTool.format!(result));
    // #13: heading references the staged total (624), not the preview length.
    expect(text).toContain(`of ${total} total`);
    // #132: leading-null skip disclosure lives in the composed notice (both surfaces),
    // not in a static format()-only past_days disclaimer.
    const firstShownTime = String(result.hourly![0]?.time);
    const notice = String(getEnrichment(ctx).notice);
    expect(notice).toContain(
      `The hourly preview starts at ${firstShownTime}, the first row with model data; the ${nullLead} rows before it have none and are on the canvas.`,
    );
    expect(text).not.toContain('Preview favors rows with data');
    // Shown preview rows carry real values, not nulls.
    expect(text).not.toContain('temperature_2m_member01: null');
  });

  it.each([
    ['canvas', true],
    ['canvas-less', false],
  ])(
    'holds a two-cadence preview inside one budget on the %s branch (#35)',
    async (_label, canvasEnabled) => {
      /*
       * Both branches used to call the single-collection boundedPreview once per
       * cadence, each measured against the whole INLINE_CHARS, so a two-cadence
       * response carried roughly twice the ceiling every other spill-capable tool
       * caps at — on the widest payload the server serves, since a member fan-out
       * suffixes every variable per member.
       */
      const hourlyTime = hourlyTimes(2592);
      const dailyTime = Array.from(
        { length: 108 },
        (_, i) =>
          `2026-${String(Math.floor(i / 28) + 1).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}`,
      );
      mockGetEnsemble.mockResolvedValue({
        ...MOCK_RESPONSE,
        hourly: memberBlock(hourlyTime, (row, m) => 10 + ((row + m) % 20) + 0.5),
        daily_units: { time: 'iso8601', temperature_2m_max_member01: '°C' },
        daily: memberBlock(dailyTime, (row, m) => 20 + ((row + m) % 8) + 0.5, 'temperature_2m_max'),
      });
      if (canvasEnabled) {
        mockSpillover.mockResolvedValue({
          spilled: true,
          handle: {
            rowCount: hourlyTime.length + dailyTime.length,
            tableName: 'spilled_ens_budget',
          },
          previewRows: hourlyTime
            .slice(0, 50)
            .map((t) => ({ time: t, temperature_2m_member01: 1 })),
        });
        mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-budget' }) };
      } else {
        mockCanvasInstance = undefined;
      }

      const ctx = createMockContext({ errors: openmeteoGetEnsembleTool.errors });
      const input = openmeteoGetEnsembleTool.input.parse({
        latitude: 47.6,
        longitude: -122.3,
        hourly_variables: ['temperature_2m'],
        daily_variables: ['temperature_2m_max'],
        models: 'ecmwf_ifs025_ensemble',
        forecast_days: 16,
        past_days: 92,
      });
      const result = await openmeteoGetEnsembleTool.handler(input, ctx);

      expect(result.truncated).toBe(true);
      // Neither cadence is starved — each keeps rows even at the widest column count.
      expect(result.hourly?.length ?? 0).toBeGreaterThan(0);
      expect(result.daily?.length ?? 0).toBeGreaterThan(0);
      // …and the pair shares one budget rather than claiming one each.
      const hourlyChars = JSON.stringify(result.hourly ?? []).length;
      const dailyChars = JSON.stringify(result.daily ?? []).length;
      expect(hourlyChars + dailyChars).toBeLessThanOrEqual(rowBudgetFor(result));
      // The old shape let either cadence alone approach the whole budget.
      expect(hourlyChars).toBeLessThan(INLINE_CHARS);
      expect(dailyChars).toBeLessThan(INLINE_CHARS);
      expect(result.record_count).toBe(hourlyTime.length + dailyTime.length);
    },
  );

  it('omits the Members header segment when no member columns came back', () => {
    const blocks = openmeteoGetEnsembleTool.format!({
      latitude: 47.6,
      longitude: -122.3,
      elevation: 59,
      timezone: 'America/Los_Angeles',
      utc_offset_seconds: -25200,
      model: 'ecmwf_ifs025_ensemble',
      record_count: 2,
      truncated: false,
      daily: [{ time: '2026-06-03', temperature_2m_max: 18.5 }],
      daily_units: { temperature_2m_max: '°C' },
    });
    const text = firstText(blocks);
    expect(text).toContain('**Model:** ecmwf_ifs025_ensemble\n');
    expect(text).not.toContain('**Members:**');
    expect(text).not.toContain('unknown');
  });

  it('renders every hourly row (non-truncated) with no cap or "…and N more" (format parity)', () => {
    // 30 rows is above the former 24-row render cap.
    const hourly = Array.from({ length: 30 }, (_, i) => ({
      time: `2026-06-03T00:00+${i}`,
      temperature_2m_member01: 1000 + i,
    }));
    const text = firstText(
      openmeteoGetEnsembleTool.format!({
        latitude: 47.6,
        longitude: -122.3,
        elevation: 59,
        timezone: 'America/Los_Angeles',
        utc_offset_seconds: -25200,
        model: 'gfs025',
        member_count: 1,
        record_count: 30,
        truncated: false,
        hourly,
        hourly_units: { temperature_2m_member01: '°C' },
      }),
    );
    expect(text).toContain('### Hourly ensemble (30 records)');
    expect(text).toContain('temperature_2m_member01: 1000');
    expect(text).toContain('temperature_2m_member01: 1029'); // last row — not sliced at 24
    expect(text).not.toMatch(/and \d+ more/);
  });
  it('bounds the preview and sets truncated=true when the payload is oversized and canvas is disabled', async () => {
    // #28: the budget check used to act only inside the `if (canvas)` branch, so a
    // deployment with DataCanvas off (CANVAS_PROVIDER_TYPE=none) fell through to an unbounded
    // inline return carrying truncated: false — the field a client reads to decide
    // whether anything is missing.
    const time = hourlyTimes(384);
    mockGetEnsemble.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly: memberBlock(time, (row, member) => 12 + member / 10 + (row % 7)),
    });
    mockCanvasInstance = undefined; // CANVAS_PROVIDER_TYPE=none

    const ctx = createMockContext({ errors: openmeteoGetEnsembleTool.errors });
    const input = openmeteoGetEnsembleTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      hourly_variables: ['temperature_2m'],
      models: 'gfs025',
      forecast_days: 16,
    });
    const result = await openmeteoGetEnsembleTool.handler(input, ctx);

    expect(result.truncated).toBe(true);
    expect(result.canvas_id).toBeUndefined();
    expect(result.table_name).toBeUndefined();
    expect(mockSpillover).not.toHaveBeenCalled();
    // Bounded by the same budget the canvas path measures against.
    expect(result.hourly?.length ?? 0).toBeLessThan(time.length);
    expect(JSON.stringify(result.hourly ?? []).length).toBeLessThanOrEqual(rowBudgetFor(result));
    // record_count stays the full upstream total, not the preview length.
    expect(result.record_count).toBe(time.length);
  });

  it('skips the leading all-null past_days run in the canvas-less preview', async () => {
    // Without a canvas the preview is everything the caller gets, so spending it on
    // the placeholder rows the models do not hindcast would return no data at all.
    const time = hourlyTimes(600);
    const firstUseful = 240;
    mockGetEnsemble.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly: memberBlock(time, (row, member) =>
        row < firstUseful ? null : 12 + member / 10 + (row % 7),
      ),
    });
    mockCanvasInstance = undefined;

    const ctx = createMockContext({ errors: openmeteoGetEnsembleTool.errors });
    const input = openmeteoGetEnsembleTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      hourly_variables: ['temperature_2m'],
      models: 'gfs025',
      forecast_days: 16,
      past_days: 10,
    });
    const result = await openmeteoGetEnsembleTool.handler(input, ctx);

    expect(result.truncated).toBe(true);
    expect(Date.parse(String(result.hourly?.[0]?.time))).toBe(
      instantOf(time[firstUseful] as string),
    );
    expect(result.hourly?.[0]?.temperature_2m_member01).not.toBeNull();
    // The skipped rows still count toward the upstream total.
    expect(result.record_count).toBe(time.length);
  });

  it('names the disabled canvas and the narrowing levers in the truncated no-canvas format()', () => {
    const text = firstText(
      openmeteoGetEnsembleTool.format!({
        latitude: 47.6,
        longitude: -122.3,
        elevation: 59,
        timezone: 'America/Los_Angeles',
        utc_offset_seconds: -25200,
        model: 'gfs025',
        member_count: 31,
        record_count: 384,
        truncated: true,
        canvas_id: undefined,
        table_name: undefined,
        hourly: [{ time: '2026-06-18T00:00', temperature_2m_member01: 12.1 }],
        hourly_units: { temperature_2m_member01: '°C' },
      }),
    );
    // The short line only (#55) — the full disclosure reaches content[] via the notice trailer.
    expect(text).toContain('bounded preview only; no canvas_id (DataCanvas disabled)');
    expect(text).not.toContain('CANVAS_PROVIDER_TYPE');
    // models takes one model, so the lever is a lighter model — not a shorter list.
    expect(text).toContain('a models value with fewer members');
    // Heading reports the upstream total and does not claim a canvas holds it.
    expect(text).toContain('1 shown of 384 total rows)');
    expect(text).not.toContain('total rows on canvas');
  });

  // --- inline size ceiling (#41), canvas pointer (#44), coverage gaps (#40) ---

  /** `count` consecutive ISO dates from `from`. */
  const dailyDates = (count: number, from = '2026-09-09'): string[] =>
    Array.from({ length: count }, (_, i) => {
      const d = new Date(`${from}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() + i);
      return d.toISOString().slice(0, 10);
    });

  /** A 31-member block across several variables — the gefs025 fan-out. */
  const memberColumns = (
    time: string[],
    variables: readonly string[],
    valueAt: (row: number, member: number) => number | null,
  ): Record<string, (number | null)[] | string[]> => {
    const block: Record<string, (number | null)[] | string[]> = { time };
    for (const variable of variables) {
      for (let m = 1; m <= 31; m++) {
        block[`${variable}_member${String(m).padStart(2, '0')}`] = time.map((_, row) =>
          valueAt(row, m),
        );
      }
    }
    return block;
  };

  /** The matching units map — one entry per member column, plus `time`. */
  const memberUnits = (variables: readonly string[], unit: string): Record<string, string> => {
    const units: Record<string, string> = { time: 'iso8601' };
    for (const variable of variables) {
      for (let m = 1; m <= 31; m++) {
        units[`${variable}_member${String(m).padStart(2, '0')}`] = unit;
      }
    }
    return units;
  };

  const CASE_A_HOURLY = ['temperature_2m', 'precipitation', 'wind_speed_10m'];
  const CASE_A_DAILY = ['temperature_2m_max', 'precipitation_sum'];

  /**
   * #41 Case A, as reported: ncep_gefs025 over 16 days with 3 hourly and 2 daily
   * variables. 94 hourly + 63 daily unit entries — the repeated member-suffixed maps
   * that sit outside a rows-only budget and carried the whole overshoot.
   */
  const caseAResponse = () => ({
    ...MOCK_RESPONSE,
    hourly_units: memberUnits(CASE_A_HOURLY, '°C'),
    daily_units: memberUnits(CASE_A_DAILY, '°C'),
    hourly: memberColumns(hourlyTimes(384), CASE_A_HOURLY, (row, m) => 12 + m / 10 + (row % 7)),
    daily: memberColumns(dailyDates(16), CASE_A_DAILY, (row, m) => 20 + m / 10 + (row % 5)),
  });

  const caseAInput = () =>
    openmeteoGetEnsembleTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: CASE_A_HOURLY,
      daily_variables: CASE_A_DAILY,
      models: 'ncep_gefs025',
      forecast_days: 16,
      timezone: 'America/Los_Angeles',
    });

  const stageOnCanvas = (tableName: string, canvasId: string, rowCount: number) => {
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount, tableName },
      previewRows: [],
    });
    mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId }) };
  };

  it('keeps both inline surfaces inside the ceiling when a wide spill stages (#41)', async () => {
    // The row arrays alone fit the old budget; the unit maps, the scalar fields and
    // format()'s own header text were added afterwards and pushed both surfaces past it.
    mockGetEnsemble.mockResolvedValue(caseAResponse());
    stageOnCanvas('spilled_abc123', 'VST_9urb2C', 400);

    const ctx = createMockContext({ errors: openmeteoGetEnsembleTool.errors });
    const result = await openmeteoGetEnsembleTool.handler(caseAInput(), ctx);

    expect(result.truncated).toBe(true);
    expect(structuredSize(result, ctx)).toBeLessThanOrEqual(INLINE_CHARS);
    expect(firstText(openmeteoGetEnsembleTool.format!(result)).length).toBeLessThanOrEqual(
      INLINE_CHARS,
    );
  });

  it('keeps both inline surfaces inside the ceiling with canvas disabled (#41)', async () => {
    mockGetEnsemble.mockResolvedValue(caseAResponse());
    mockCanvasInstance = undefined; // CANVAS_PROVIDER_TYPE=none

    const ctx = createMockContext({ errors: openmeteoGetEnsembleTool.errors });
    const result = await openmeteoGetEnsembleTool.handler(caseAInput(), ctx);

    expect(result.truncated).toBe(true);
    expect(structuredSize(result, ctx)).toBeLessThanOrEqual(INLINE_CHARS);
    expect(firstText(openmeteoGetEnsembleTool.format!(result)).length).toBeLessThanOrEqual(
      INLINE_CHARS,
    );
  });

  it('names openmeteo_dataframe_describe before openmeteo_dataframe_query on both surfaces (#44)', async () => {
    mockGetEnsemble.mockResolvedValue(caseAResponse());
    stageOnCanvas('spilled_abc123', 'VST_9urb2C', 400);

    const ctx = createMockContext({ errors: openmeteoGetEnsembleTool.errors });
    const result = await openmeteoGetEnsembleTool.handler(caseAInput(), ctx);

    const notice = String(getEnrichment(ctx).notice);
    expect(notice).toContain('spilled_abc123');
    expect(notice.indexOf('openmeteo_dataframe_describe')).toBeGreaterThanOrEqual(0);
    expect(notice.indexOf('openmeteo_dataframe_describe')).toBeLessThan(
      notice.indexOf('openmeteo_dataframe_query'),
    );

    const text = firstText(openmeteoGetEnsembleTool.format!(result));
    expect(text.indexOf('openmeteo_dataframe_describe')).toBeGreaterThanOrEqual(0);
    expect(text.indexOf('openmeteo_dataframe_describe')).toBeLessThan(
      text.indexOf('openmeteo_dataframe_query'),
    );
  });

  it('keeps the unserved-variable warning when the canvas pointer fires in the same call (#44)', async () => {
    // Both notice sources fire together: an unserved name and a spill. ctx.enrich.notice
    // is last-write-wins on one key, so the second must not silently drop the first.
    const response = caseAResponse();
    mockGetEnsemble.mockResolvedValue({
      ...response,
      hourly_units: { ...response.hourly_units, snowfall_height_member01: 'undefined' },
      hourly: {
        ...response.hourly,
        snowfall_height_member01: (response.hourly.time as string[]).map(() => null),
      },
    });
    stageOnCanvas('spilled_abc123', 'VST_9urb2C', 400);

    const ctx = createMockContext({ errors: openmeteoGetEnsembleTool.errors });
    await openmeteoGetEnsembleTool.handler(
      openmeteoGetEnsembleTool.input.parse({
        latitude: 47.6062,
        longitude: -122.3321,
        hourly_variables: [...CASE_A_HOURLY, 'snowfall_height'],
        daily_variables: CASE_A_DAILY,
        models: 'ncep_gefs025',
        forecast_days: 16,
      }),
      ctx,
    );

    const notice = String(getEnrichment(ctx).notice);
    expect(notice).toContain('snowfall_height returned no data on any member');
    expect(notice).toContain('openmeteo_dataframe_describe');
  });

  it('reports the trailing-null run past the model horizon on both surfaces (#40)', async () => {
    // Live ncep_gefs025 on 2026-09-09: daily returns 16 rows of which the last 6 are
    // null and hourly returns 384 of which the last 136 are, matching the model's
    // ~10-day horizon. Units stay real (°C), so the unserved-name check never fires.
    const hourlyTime = hourlyTimes(384);
    const dailyTime = dailyDates(16);
    mockGetEnsemble.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly_units: memberUnits(['temperature_2m'], '°C'),
      daily_units: memberUnits(['temperature_2m_max'], '°C'),
      hourly: memberColumns(hourlyTime, ['temperature_2m'], (row, m) =>
        row < 248 ? 12 + m / 10 : null,
      ),
      daily: memberColumns(dailyTime, ['temperature_2m_max'], (row, m) =>
        row < 10 ? 20 + m / 10 : null,
      ),
    });
    mockCanvasInstance = undefined;

    const ctx = createMockContext({ errors: openmeteoGetEnsembleTool.errors });
    const result = await openmeteoGetEnsembleTool.handler(
      openmeteoGetEnsembleTool.input.parse({
        latitude: 47.6062,
        longitude: -122.3321,
        hourly_variables: ['temperature_2m'],
        daily_variables: ['temperature_2m_max'],
        models: 'ncep_gefs025',
        forecast_days: 16,
      }),
      ctx,
    );

    const notice = String(getEnrichment(ctx).notice);
    expect(notice).toContain('Partial hourly coverage for temperature_2m');
    // June rows, in the season MOCK_RESPONSE answers at: each only gains the PDT suffix.
    expect(notice).toContain(`data runs ${hourlyTime[0]}-07:00 to ${hourlyTime[247]}-07:00`);
    expect(notice).toContain('136 of 384 rows are null');
    expect(notice).toContain('Partial daily coverage for temperature_2m_max');
    expect(notice).toContain('6 of 16 rows are null');
    // record_count still reports rows, not non-null values.
    expect(result.record_count).toBe(400);
  });

  // --- no-canvas disclosure (#51), unrequested cadence (#53) -----------------

  it.each([
    ['canvas enabled', true],
    ['canvas disabled', false],
  ])('omits daily on a truncated hourly-only request — %s (#53)', async (_label, canvasEnabled) => {
    mockGetEnsemble.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly_units: memberUnits(CASE_A_HOURLY, '°C'),
      hourly: memberColumns(hourlyTimes(384), CASE_A_HOURLY, (row, m) => 12 + m / 10 + (row % 7)),
      daily_units: undefined,
      daily: undefined,
    });
    if (canvasEnabled) stageOnCanvas('spilled_ens53', 'canvas-ens-53', 384);
    else mockCanvasInstance = undefined;

    const ctx = createMockContext({ errors: openmeteoGetEnsembleTool.errors });
    const result = await openmeteoGetEnsembleTool.handler(
      openmeteoGetEnsembleTool.input.parse({
        latitude: 47.6062,
        longitude: -122.3321,
        hourly_variables: CASE_A_HOURLY,
        models: 'ncep_gefs025',
        forecast_days: 16,
      }),
      ctx,
    );

    expect(result.truncated).toBe(true);
    expect(result.daily).toBeUndefined();
    expect(result.hourly?.length ?? 0).toBeGreaterThan(0);
    expect(firstText(openmeteoGetEnsembleTool.format!(result))).not.toContain(
      '### Daily ensemble summary',
    );
  });

  it.each([
    ['canvas enabled', true],
    ['canvas disabled', false],
  ])('omits hourly on a truncated daily-only request — %s (#53)', async (_label, canvasEnabled) => {
    const dailyTime = dailyDates(108);
    mockGetEnsemble.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly_units: undefined,
      hourly: undefined,
      daily_units: memberUnits(CASE_A_DAILY, '°C'),
      daily: memberColumns(dailyTime, CASE_A_DAILY, (row, m) => 20 + m / 10 + (row % 5)),
    });
    if (canvasEnabled) stageOnCanvas('spilled_ens53d', 'canvas-ens-53d', dailyTime.length);
    else mockCanvasInstance = undefined;

    const ctx = createMockContext({ errors: openmeteoGetEnsembleTool.errors });
    const result = await openmeteoGetEnsembleTool.handler(
      openmeteoGetEnsembleTool.input.parse({
        latitude: 47.6062,
        longitude: -122.3321,
        daily_variables: CASE_A_DAILY,
        models: 'ncep_gefs025',
        forecast_days: 16,
        past_days: 92,
      }),
      ctx,
    );

    expect(result.truncated).toBe(true);
    expect(result.hourly).toBeUndefined();
    expect(result.daily?.length ?? 0).toBeGreaterThan(0);
    expect(firstText(openmeteoGetEnsembleTool.format!(result))).not.toContain(
      '### Hourly ensemble',
    );
  });

  it('discloses the disabled canvas in the notice and once across content[] (#51, #55)', async () => {
    mockGetEnsemble.mockResolvedValue(caseAResponse());
    mockCanvasInstance = undefined; // CANVAS_PROVIDER_TYPE=none

    const result = await runToolContract(openmeteoGetEnsembleTool, caseAInput());

    expectNoCanvasDisclosureOnce(result, 'a models value with fewer members');
  });

  it('says nothing about a disabled canvas when the spill actually staged (#51)', async () => {
    mockGetEnsemble.mockResolvedValue(caseAResponse());
    stageOnCanvas('spilled_ens51', 'canvas-ens-51', 400);

    const ctx = createMockContext({ errors: openmeteoGetEnsembleTool.errors });
    await openmeteoGetEnsembleTool.handler(caseAInput(), ctx);

    const notice = String(getEnrichment(ctx).notice);
    expect(notice).toContain('spilled_ens51');
    expect(notice).not.toContain('DataCanvas is disabled');
  });

  // --- 35-day horizon (#68) ----------------------------------------------------

  const parseDays = (forecastDays: number) =>
    openmeteoGetEnsembleTool.input.safeParse({
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['temperature_2m'],
      forecast_days: forecastDays,
    });

  it('accepts forecast_days up to the 35-day ensemble range and rejects 0 and 36 (#68)', () => {
    expect(parseDays(35).success).toBe(true);
    expect(parseDays(17).success).toBe(true);
    expect(parseDays(1).success).toBe(true);
    expect(parseDays(36).success).toBe(false);
    expect(parseDays(0).success).toBe(false);
  });

  it('keeps 7 as the forecast_days default (#68)', () => {
    const parsed = openmeteoGetEnsembleTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['temperature_2m'],
    });
    expect(parsed.forecast_days).toBe(7);
  });

  /**
   * Live shape at forecast_days=35, hourly temperature_2m (2026-10-12): 840 hourly rows.
   * ncep_gefs05 carries values through hour 794 (2026-11-15T02:00, day 34), well past
   * day 16; ecmwf_ifs025_ensemble ends at hour 314 (2026-10-25T02:00) and fills the
   * rest with nulls under a real unit.
   */
  const thirtyFiveDayResponse = (lastRowWithData: number) => {
    const time = hourlyTimes(840, '2026-10-12T00:00');
    return {
      time,
      response: {
        ...MOCK_RESPONSE,
        hourly_units: memberUnits(['temperature_2m'], '°C'),
        hourly: memberColumns(time, ['temperature_2m'], (row, m) =>
          row <= lastRowWithData ? 8 + m / 10 + (row % 9) / 3 : null,
        ),
      },
    };
  };

  const thirtyFiveDayInput = (models: string) =>
    openmeteoGetEnsembleTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['temperature_2m'],
      models,
      forecast_days: 35,
    });

  it('forwards forecast_days 35 and returns values past day 16 (#68)', async () => {
    const { time, response } = thirtyFiveDayResponse(794);
    mockGetEnsemble.mockResolvedValue(response);
    stageOnCanvas('spilled_ens68', 'canvas-ens-68', 840);

    const ctx = createMockContext({ errors: openmeteoGetEnsembleTool.errors });
    const result = await openmeteoGetEnsembleTool.handler(thirtyFiveDayInput('ncep_gefs05'), ctx);

    const params = mockGetEnsemble.mock.calls[0]?.[2] as { forecast_days?: number };
    expect(params.forecast_days).toBe(35);
    // Every one of the 840 rows is staged; the ones past day 16 carry values.
    const [opts] = mockSpillover.mock.calls[0] as [{ source: Record<string, unknown>[] }];
    expect(opts.source).toHaveLength(840);
    expect(opts.source[16 * 24 + 1]?.temperature_2m_member01).toEqual(expect.any(Number));
    expect(result.record_count).toBe(840);
    expect(result.truncated).toBe(true);
    const notice = String(getEnrichment(ctx).notice);
    // October rows only gain the PDT suffix; the last, past the 2026-11-01 change, names
    // the same instant at PST.
    const [, from, to] = /data runs (\S+) to (\S+),/.exec(notice) ?? [];
    expect(from).toBe(`${time[0]}-07:00`);
    expect(to).toMatch(/-08:00$/);
    expect(Date.parse(String(to))).toBe(instantOf(time[794] as string));
  });

  it.each([
    ['canvas enabled', true],
    ['canvas disabled', false],
  ])(
    'keeps both inline surfaces inside the ceiling for a 35-day pull — %s (#68)',
    async (_label, canvasEnabled) => {
      mockGetEnsemble.mockResolvedValue(thirtyFiveDayResponse(794).response);
      if (canvasEnabled) stageOnCanvas('spilled_ens68', 'canvas-ens-68', 840);
      else mockCanvasInstance = undefined;

      const ctx = createMockContext({ errors: openmeteoGetEnsembleTool.errors });
      const result = await openmeteoGetEnsembleTool.handler(thirtyFiveDayInput('ncep_gefs05'), ctx);

      expect(result.truncated).toBe(true);
      expect(result.canvas_id === undefined).toBe(!canvasEnabled);
      expect(structuredSize(result, ctx)).toBeLessThanOrEqual(INLINE_CHARS);
      expect(firstText(openmeteoGetEnsembleTool.format!(result)).length).toBeLessThanOrEqual(
        INLINE_CHARS,
      );
    },
  );

  it('succeeds for a model that ends before a 35-day window and names where its data ends (#68)', async () => {
    const { time, response } = thirtyFiveDayResponse(314);
    mockGetEnsemble.mockResolvedValue(response);
    mockCanvasInstance = undefined;

    const ctx = createMockContext({ errors: openmeteoGetEnsembleTool.errors });
    const result = await openmeteoGetEnsembleTool.handler(
      thirtyFiveDayInput('ecmwf_ifs025_ensemble'),
      ctx,
    );

    expect(result.record_count).toBe(840);
    const notice = String(getEnrichment(ctx).notice);
    expect(notice).toContain('Partial hourly coverage for temperature_2m');
    // Both ends fall before the 2026-11-01 change: they only gain the PDT suffix.
    expect(notice).toContain(`data runs ${time[0]}-07:00 to ${time[314]}-07:00`);
    expect(notice).toContain('525 of 840 rows are null');
  });

  // --- the models lever names only smaller models (#74) ---

  const TOO_MUCH_DATA =
    'Your API call requests too much data. Please reduce the number of variables, locations and/or weather models.';

  const tooLargeError = (models: string | undefined) => {
    mockGetEnsemble.mockResolvedValue({ ...MOCK_RESPONSE, error: true, reason: TOO_MUCH_DATA });
    return wireError(
      openmeteoGetEnsembleTool,
      openmeteoGetEnsembleTool.input.parse({
        latitude: 47.6,
        longitude: -122.3,
        hourly_variables: ['temperature_2m'],
        models,
        forecast_days: 16,
      }),
    );
  };

  /** The narrowing text with no models lever — what a model nothing undercuts gets. */
  const NO_MODELS_LEVER =
    'fewer forecast_days / past_days, or fewer hourly_variables / daily_variables';

  it.each([
    {
      models: 'google_weathernext2_ensemble',
      lever: '(ecmwf_ifs025_ensemble has 51, ukmo_global_ensemble_20km 18)',
    },
    {
      models: 'ecmwf_ifs025_ensemble',
      lever: '(dwd_icon_seamless_eps has 40, ukmo_global_ensemble_20km 18)',
    },
    { models: undefined, lever: '(dwd_icon_seamless_eps has 40, ukmo_global_ensemble_20km 18)' },
    { models: 'ncep_gefs05', lever: '(gem_global_ensemble has 21, ukmo_global_ensemble_20km 18)' },
    { models: 'icon_eu_eps', lever: '(ncep_gefs_seamless has 31, ukmo_global_ensemble_20km 18)' },
    {
      models: 'dwd_icon_eu_eps',
      lever: '(ncep_gefs_seamless has 31, ukmo_global_ensemble_20km 18)',
    },
    { models: 'gem_global_ensemble', lever: '(ukmo_global_ensemble_20km has 18)' },
  ])(
    'names only global models with fewer members than $models in the request_too_large message (#74)',
    async ({ models, lever }) => {
      const error = await tooLargeError(models);

      expect(error.data).toMatchObject({ reason: 'request_too_large' });
      expect(error.message).toContain(
        `fewer forecast_days / past_days, fewer hourly_variables / daily_variables, or a models value with fewer members ${lever}.`,
      );
    },
  );

  it.each([
    'bom_access_global_ensemble',
    'ukmo_global_ensemble_20km',
    'meteoswiss_icon_ch1_ensemble',
    'ukmo_uk_ensemble_2km',
    'a_model_open_meteo_added_later',
  ])(
    'omits the models lever from the request_too_large message when none is known to be smaller — %s (#74)',
    async (models) => {
      const error = await tooLargeError(models);

      expect(error.message).toContain(`narrow the request and retry: ${NO_MODELS_LEVER}.`);
      expect(error.message).not.toContain('models value');
    },
  );

  it('keeps the declared request_too_large recovery free of model suggestions it cannot tailor (#74)', () => {
    const recovery = openmeteoGetEnsembleTool.errors?.find(
      (entry) => entry.reason === 'request_too_large',
    )?.recovery;
    expect(recovery).toContain('a models value with fewer members where the message names one');
    expect(recovery).not.toMatch(/ has \d+/);
  });

  it('builds the no-canvas notice and format() line from the requested model (#74)', async () => {
    mockGetEnsemble.mockResolvedValue(thirtyFiveDayResponse(794).response);
    mockCanvasInstance = undefined;

    const result = await runToolContract(openmeteoGetEnsembleTool, {
      latitude: 47.6,
      longitude: -122.3,
      hourly_variables: ['temperature_2m'],
      models: 'ncep_gefs05',
      forecast_days: 16,
    });

    const lever =
      'a models value with fewer members (gem_global_ensemble has 21, ukmo_global_ensemble_20km 18)';
    expectNoCanvasDisclosureOnce(result, lever);
    const structured = result.structuredContent as { notice?: string };
    const allText = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
    expect(allText).not.toContain('ecmwf_ifs025_ensemble 51');
    expect(structured.notice).not.toContain('ecmwf_ifs025_ensemble 51');
  });

  it('drops the models lever from both no-canvas surfaces when no global model is smaller (#74)', async () => {
    mockGetEnsemble.mockResolvedValue(thirtyFiveDayResponse(794).response);
    mockCanvasInstance = undefined;

    const result = await runToolContract(openmeteoGetEnsembleTool, {
      latitude: 47.6,
      longitude: -122.3,
      hourly_variables: ['temperature_2m'],
      models: 'bom_access_global_ensemble',
      forecast_days: 16,
    });

    expectNoCanvasDisclosureOnce(result, NO_MODELS_LEVER);
    expect(firstText(result.content)).toContain(
      `Narrow the request to see the rest: ${NO_MODELS_LEVER}.`,
    );
    const structured = result.structuredContent as { notice?: string };
    expect(structured.notice).toContain(`or narrow the request: ${NO_MODELS_LEVER}.`);
    const allText = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
    expect(allText).not.toContain('models value');
  });

  it('ranks an uncatalogued model by the members it returned, control run included (#74)', async () => {
    // 31 _memberNN columns + the control run = 32: ncep_gefs_seamless (31) is smaller.
    mockGetEnsemble.mockResolvedValue(thirtyFiveDayResponse(794).response);
    mockCanvasInstance = undefined;

    const result = await runToolContract(openmeteoGetEnsembleTool, {
      latitude: 47.6,
      longitude: -122.3,
      hourly_variables: ['temperature_2m'],
      models: 'gfs025',
      forecast_days: 16,
    });

    expectNoCanvasDisclosureOnce(
      result,
      'a models value with fewer members (ncep_gefs_seamless has 31, ukmo_global_ensemble_20km 18)',
    );
  });

  it('keeps the full unit map whole on an extreme member fan-out with no omitted-units notice (#121)', async () => {
    // 50 variables × 51 members: a unit map well past 68,500 chars; physical units are
    // not stored in DuckDB, so every entry must survive without a trimming notice.
    const variables = Array.from({ length: 50 }, (_, i) => `variable_number_${i}`);
    const columns = variables.flatMap((v) =>
      Array.from({ length: 51 }, (_, m) => `${v}_member${String(m + 1).padStart(2, '0')}`),
    );
    mockGetEnsemble.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly_units: Object.fromEntries([['time', 'iso8601'], ...columns.map((c) => [c, '°C'])]),
      hourly: Object.fromEntries([['time', ['2026-06-03T00:00']], ...columns.map((c) => [c, [1]])]),
    });

    const ctx = createMockContext({ errors: openmeteoGetEnsembleTool.errors });
    const result = await openmeteoGetEnsembleTool.handler(
      openmeteoGetEnsembleTool.input.parse({
        latitude: 47.6,
        longitude: -122.3,
        hourly_variables: variables,
        models: 'ecmwf_ifs025_ensemble',
      }),
      ctx,
    );

    expect(Object.keys(result.hourly_units ?? {})).toHaveLength(columns.length + 1);
    expect(result.hourly_units?.[columns[columns.length - 1]!]).toBe('°C');
    expect(String(getEnrichment(ctx).notice ?? '')).not.toContain('unit entries were omitted');
  });

  // --- several models in one models value (#98) --------------------------------

  /**
   * One model's columns for `variable`: the control run, then `members` perturbed
   * members. Beside another model upstream ends each in `_<model>`
   * (`temperature_2m_max_member01_ncep_gefs025`); alone, or as the one model left after
   * upstream dropped the rest, they carry plain names — pass no `model` for that shape.
   */
  const modelColumns = (
    time: readonly string[],
    variable: string,
    members: number,
    valueAt: (row: number, member: number) => number | null,
    model?: string,
  ): Record<string, (number | null)[]> => {
    const suffix = model ? `_${model}` : '';
    const block: Record<string, (number | null)[]> = {};
    for (let m = 0; m <= members; m++) {
      const member = m === 0 ? '' : `_member${String(m).padStart(2, '0')}`;
      block[`${variable}${member}${suffix}`] = time.map((_, row) => valueAt(row, m));
    }
    return block;
  };

  /** The units map upstream sends beside `columns`: `time`, then one entry per column. */
  const unitsFor = (columns: Record<string, unknown>, unit: string): Record<string, string> => ({
    time: 'iso8601',
    ...Object.fromEntries(Object.keys(columns).map((column) => [column, unit])),
  });

  const PAIR = 'ecmwf_ifs025_ensemble,ncep_gefs025';
  const SEATTLE = { latitude: 47.61, longitude: -122.33 };

  /** The offset a live Seattle call on 2026-11-17 is answered at: PST, which its dates observe. */
  const ANSWERED_IN_PST = { utc_offset_seconds: -28800, timezone_abbreviation: 'GMT-8' };

  /** The notice a successful `runToolContract` result carries in `structuredContent`. */
  const noticeOf = (result: Awaited<ReturnType<typeof runToolContract>>): string => {
    expect(result.isError).toBeFalsy();
    return String((result.structuredContent as { notice?: unknown }).notice);
  };

  it('answers a comma pair as both models: every column, the joined echo, and both models’ members (#98)', async () => {
    // Live shape of the pair at Seattle, forecast_days 1: 50 + 30 members, each model's
    // control run beside them, every column ending in its model's name.
    const time = ['2026-11-17'];
    const columns = {
      ...modelColumns(time, 'temperature_2m_max', 50, (_, m) => 100 + m, 'ecmwf_ifs025_ensemble'),
      ...modelColumns(time, 'temperature_2m_max', 30, (_, m) => 200 + m, 'ncep_gefs025'),
    };
    mockGetEnsemble.mockResolvedValue({
      ...MOCK_RESPONSE,
      ...ANSWERED_IN_PST,
      hourly: undefined,
      hourly_units: undefined,
      daily: { time, ...columns },
      daily_units: unitsFor(columns, '°C'),
    });

    const result = await runToolContract(openmeteoGetEnsembleTool, {
      ...SEATTLE,
      daily_variables: ['temperature_2m_max'],
      models: PAIR,
      forecast_days: 1,
    });

    const params = mockGetEnsemble.mock.calls[0]?.[2] as { models?: string[] };
    expect(params.models).toEqual(['ecmwf_ifs025_ensemble', 'ncep_gefs025']);
    const structured = result.structuredContent as {
      daily: Record<string, unknown>[];
      member_count?: number;
      model: string;
    };
    expect(structured.model).toBe(PAIR);
    expect(structured.member_count).toBe(80);
    expect(Object.keys(structured.daily[0] ?? {})).toHaveLength(83);
    expect(structured.daily[0]).toMatchObject({
      temperature_2m_max_ecmwf_ifs025_ensemble: 100,
      temperature_2m_max_member50_ecmwf_ifs025_ensemble: 150,
      temperature_2m_max_ncep_gefs025: 200,
      temperature_2m_max_member30_ncep_gefs025: 230,
    });

    const notice = noticeOf(result);
    expect(notice).toBe(
      'This response carries 2 ensemble models, so every column ends in the name of its model: temperature_2m_max_ecmwf_ifs025_ensemble is the control run of ecmwf_ifs025_ensemble and temperature_2m_max_member01_ecmwf_ifs025_ensemble its member 01. Members per model, control runs not counted: ecmwf_ifs025_ensemble 50, ncep_gefs025 30; member_count is their sum.',
    );
    expect(renderedText(trailerOf(result))).toBe(notice);
    expect(firstText(result.content)).toContain(`**Models:** ${PAIR} | **Members:** 80`);
  });

  it('groups coverage gaps per variable and model, and offers fewer models as the lever (#98)', async () => {
    // Live E4 shape: over 16 days ecmwf_ifs025_ensemble runs out 18 hourly rows before the
    // end and ncep_gefs025 131 rows before it.
    const time = hourlyTimes(384);
    const columns = {
      ...modelColumns(
        time,
        'temperature_2m',
        50,
        (row) => (row <= 365 ? 5 : null),
        'ecmwf_ifs025_ensemble',
      ),
      ...modelColumns(time, 'temperature_2m', 30, (row) => (row <= 252 ? 6 : null), 'ncep_gefs025'),
    };
    mockGetEnsemble.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly: { time, ...columns },
      hourly_units: unitsFor(columns, '°C'),
    });
    mockCanvasInstance = undefined;

    const result = await runToolContract(openmeteoGetEnsembleTool, {
      ...SEATTLE,
      hourly_variables: ['temperature_2m'],
      models: PAIR,
      forecast_days: 16,
    });

    const notice = noticeOf(result);
    // Every coverage sentence in the notice, each naming one variable–model group.
    expect(
      notice.match(/Partial hourly coverage for [^:]+: data runs \S+ to \S+, and [^.]+\./g),
    ).toEqual([
      `Partial hourly coverage for temperature_2m_ecmwf_ifs025_ensemble: data runs ${time[0]}-07:00 to ${time[365]}-07:00, and 18 of 384 rows are null.`,
      `Partial hourly coverage for temperature_2m_ncep_gefs025: data runs ${time[0]}-07:00 to ${time[252]}-07:00, and 131 of 384 rows are null.`,
    ]);
    expectNoCanvasDisclosureOnce(
      result,
      'fewer forecast_days / past_days, fewer hourly_variables / daily_variables, or fewer models',
    );
  });

  it('names the model whose members return a variable under the unit "undefined" (#98)', async () => {
    // A model that does not serve a name answers it with every member's column all null
    // under the unit "undefined" — here ncep_gefs025, beside ecmwf_ifs025_ensemble's values.
    const time = hourlyTimes(24);
    const served = modelColumns(time, 'temperature_2m_max', 2, () => 7, 'ecmwf_ifs025_ensemble');
    const unserved = modelColumns(time, 'temperature_2m_max', 2, () => null, 'ncep_gefs025');
    mockGetEnsemble.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly: { time, ...served, ...unserved },
      hourly_units: { ...unitsFor(served, '°C'), ...unitsFor(unserved, 'undefined') },
    });

    const result = await runToolContract(openmeteoGetEnsembleTool, {
      ...SEATTLE,
      hourly_variables: ['temperature_2m_max'],
      models: PAIR,
      forecast_days: 1,
    });

    expect(noticeOf(result)).toContain(
      'temperature_2m_max returned no data on any member of ncep_gefs025 — Open-Meteo reported the unit as "undefined", which means ncep_gefs025 does not serve that name. Read temperature_2m_max from ecmwf_ifs025_ensemble.',
    );
    expect(noticeOf(result)).not.toContain('member01_ncep_gefs025 returned');
    expect(noticeOf(result)).not.toContain('openmeteo_get_air_quality');
  });

  it('reads one name from the model that serves it and routes the name none serves (#98)', async () => {
    // temperature_2m_max: values from ecmwf_ifs025_ensemble, "undefined" from ncep_gefs025;
    // pm2_5: "undefined" from both, as live.
    const time = hourlyTimes(24);
    const served = modelColumns(time, 'temperature_2m_max', 2, () => 7, 'ecmwf_ifs025_ensemble');
    const unserved = {
      ...modelColumns(time, 'temperature_2m_max', 2, () => null, 'ncep_gefs025'),
      ...modelColumns(time, 'pm2_5', 2, () => null, 'ecmwf_ifs025_ensemble'),
      ...modelColumns(time, 'pm2_5', 2, () => null, 'ncep_gefs025'),
    };
    mockGetEnsemble.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly: { time, ...served, ...unserved },
      hourly_units: { ...unitsFor(served, '°C'), ...unitsFor(unserved, 'undefined') },
    });

    const result = await runToolContract(openmeteoGetEnsembleTool, {
      ...SEATTLE,
      hourly_variables: ['temperature_2m_max', 'pm2_5'],
      models: PAIR,
      forecast_days: 1,
    });

    const notice = noticeOf(result);
    expect(notice).toContain(
      'temperature_2m_max, pm2_5 returned no data on any member of ncep_gefs025 — Open-Meteo reported the unit as "undefined", which means ncep_gefs025 does not serve those names. pm2_5 returned no data on any member of ecmwf_ifs025_ensemble — Open-Meteo reported the unit as "undefined", which means ecmwf_ifs025_ensemble does not serve that name. Read temperature_2m_max from ecmwf_ifs025_ensemble. Request pm2_5 from the tool that serves that kind of variable — air-quality variables (pm2_5, …) from openmeteo_get_air_quality, marine variables (wave_height, …) from openmeteo_get_marine — or drop it.',
    );
    expect(renderedText(trailerOf(result))).toBe(notice);
  });

  it('calls the one model left after upstream dropped the other unattributable, not a pair (#98)', async () => {
    // Live shape: icon_d2_eps has no data at Seattle, so upstream leaves it out with HTTP
    // 200 and the survivor's 31 columns come back with plain names.
    const time = ['2026-11-17'];
    const columns = modelColumns(time, 'temperature_2m_max', 30, (_, m) => 200 + m);
    mockGetEnsemble.mockResolvedValue({
      ...MOCK_RESPONSE,
      ...ANSWERED_IN_PST,
      hourly: undefined,
      hourly_units: undefined,
      daily: { time, ...columns },
      daily_units: unitsFor(columns, '°C'),
    });

    const result = await runToolContract(openmeteoGetEnsembleTool, {
      ...SEATTLE,
      daily_variables: ['temperature_2m_max'],
      models: 'icon_d2_eps,ncep_gefs025',
      forecast_days: 1,
    });

    const structured = result.structuredContent as { member_count?: number; model: string };
    expect(structured.model).toBe('icon_d2_eps,ncep_gefs025');
    expect(structured.member_count).toBe(30);
    expect(noticeOf(result)).toBe(
      'temperature_2m_max came back without a model suffix although 2 models were requested (icon_d2_eps, ncep_gefs025) — Open-Meteo leaves out a requested model that has no data at this coordinate (typically a regional model outside its domain), and the columns of the one left carry plain names, so these values are unattributable: they come from one of icon_d2_eps, ncep_gefs025, and the response does not say which. Request one model at a time to attribute them.',
    );
  });

  it('names a model upstream left out of a three-model call and counts the two it kept (#98)', async () => {
    // Live shape: icon_d2_eps dropped at Seattle, the two global models suffixed.
    const time = ['2026-11-17'];
    const columns = {
      ...modelColumns(time, 'temperature_2m_max', 30, () => 9, 'ncep_gefs025'),
      ...modelColumns(time, 'temperature_2m_max', 20, () => 8, 'gem_global_ensemble'),
    };
    mockGetEnsemble.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly: undefined,
      hourly_units: undefined,
      daily: { time, ...columns },
      daily_units: unitsFor(columns, '°C'),
    });

    const result = await runToolContract(openmeteoGetEnsembleTool, {
      ...SEATTLE,
      daily_variables: ['temperature_2m_max'],
      models: 'icon_d2_eps,ncep_gefs025,gem_global_ensemble',
      forecast_days: 1,
    });

    expect((result.structuredContent as { member_count?: number }).member_count).toBe(50);
    const notice = noticeOf(result);
    expect(notice).toContain(
      'Members per model, control runs not counted: ncep_gefs025 30, gem_global_ensemble 20; member_count is their sum.',
    );
    expect(notice).toContain(
      'Open-Meteo returned no columns for icon_d2_eps — it leaves a requested model out of the response when it has no data at this coordinate (typically a regional model outside its domain), so this response compares only ncep_gefs025, gem_global_ensemble.',
    );
  });

  it('gives a column to the longest requested model name it ends in (#98)', async () => {
    // An uncatalogued name goes upstream as sent; gefs025 must not claim ncep_gefs025's columns.
    const time = ['2026-11-17'];
    const columns = {
      ...modelColumns(time, 'temperature_2m_max', 2, () => 8, 'gefs025'),
      ...modelColumns(time, 'temperature_2m_max', 3, () => 9, 'ncep_gefs025'),
    };
    mockGetEnsemble.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly: undefined,
      hourly_units: undefined,
      daily: { time, ...columns },
      daily_units: unitsFor(columns, '°C'),
    });

    const result = await runToolContract(openmeteoGetEnsembleTool, {
      ...SEATTLE,
      daily_variables: ['temperature_2m_max'],
      models: 'gefs025,ncep_gefs025',
      forecast_days: 1,
    });

    expect((result.structuredContent as { member_count?: number }).member_count).toBe(5);
    expect(noticeOf(result)).toContain(
      'Members per model, control runs not counted: gefs025 2, ncep_gefs025 3; member_count is their sum.',
    );
  });

  it('names the one model of a pair that answered when its plain columns carry the unit "undefined" (#98)', async () => {
    // icon_d2_eps dropped at Seattle; the plain-named columns are ncep_gefs025's, and it
    // answers pm2_5 with the unit "undefined" — which model that is, the response does not say.
    const time = hourlyTimes(2);
    const values = modelColumns(time, 'temperature_2m', 2, () => 7);
    const unserved = modelColumns(time, 'pm2_5', 2, () => null);
    mockGetEnsemble.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly: { time, ...values, ...unserved },
      hourly_units: { ...unitsFor(values, '°C'), ...unitsFor(unserved, 'undefined') },
    });

    const result = await runToolContract(openmeteoGetEnsembleTool, {
      ...SEATTLE,
      hourly_variables: ['temperature_2m', 'pm2_5'],
      models: 'icon_d2_eps,ncep_gefs025',
      forecast_days: 1,
    });

    const notice = noticeOf(result);
    expect(notice).toContain(
      'pm2_5 returned no data on any member — Open-Meteo reported the unit as "undefined", which means the one of icon_d2_eps, ncep_gefs025 that answered does not serve that name.',
    );
    expect(renderedText(trailerOf(result))).toBe(notice);
  });

  it('offers fewer models in the request_too_large message of a multi-model call (#98)', async () => {
    const error = await tooLargeError(PAIR);

    expect(error.data).toMatchObject({ reason: 'request_too_large' });
    expect(error.message).toContain(
      'narrow the request and retry: fewer forecast_days / past_days, fewer hourly_variables / daily_variables, or fewer models.',
    );
  });

  it('declares a request_too_large recovery that fits a one-model and a several-model call (#98)', async () => {
    const recovery = openmeteoGetEnsembleTool.errors?.find(
      (entry) => entry.reason === 'request_too_large',
    )?.recovery;
    expect(recovery).toBe(
      'Narrow the request and retry: fewer forecast_days / past_days, fewer hourly_variables / daily_variables, fewer models when several were requested, or, with one model, a models value with fewer members where the message names one. Every requested name and model is valid — the size of the request is what was rejected.',
    );

    // On a pair the message offers fewer models, and the hint beside it names the same lever.
    const error = await tooLargeError(PAIR);
    expect(error.message).toContain('or fewer models.');
    expect(error.data?.recovery?.hint).toBe(recovery);
  });

  it('tells a pair rejected for one unknown model to correct that one and keep the other (#98)', async () => {
    // Live shape: the models list goes out with a literal comma, so upstream names only the
    // unknown model, never the valid one beside it.
    mockGetEnsemble.mockResolvedValue({
      ...MOCK_RESPONSE,
      error: true,
      reason: 'Invalid value: Cannot initialize MultiDomains from invalid String value not_a_model',
    });

    const error = await wireError(openmeteoGetEnsembleTool, {
      ...SEATTLE,
      hourly_variables: ['temperature_2m'],
      models: 'ecmwf_ifs025_ensemble,not_a_model',
      forecast_days: 1,
    });

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_variable' },
    });
    expect(error.message).toMatch(/^Unknown variable or model name: not_a_model\./);
    expect(error.data?.recovery?.hint).toContain(
      'When the message names one model, correct that one and keep the rest of the models list; if another model in it is also unknown, the retry names it.',
    );
  });

  it('keeps the single-model notice free of the per-model naming sentence (#98)', async () => {
    mockGetEnsemble.mockResolvedValue(MOCK_RESPONSE);

    const result = await runToolContract(openmeteoGetEnsembleTool, {
      ...SEATTLE,
      hourly_variables: ['temperature_2m'],
      models: 'ncep_gefs025',
      forecast_days: 1,
    });

    expect(result.structuredContent).not.toHaveProperty('notice');
    expect(firstText(result.content)).toContain('**Model:** ncep_gefs025 | **Members:** 2');
  });

  // --- the plane of global_tilted_irradiance (#101) -----------------------------

  /** Upstream's notice when tilt was not sent: Open-Meteo computed a horizontal surface. */
  const HORIZONTAL =
    'global_tilted_irradiance was computed for a horizontal surface because tilt was not set: the same irradiance as shortwave_radiation.';

  /** Upstream's notice when tilt was sent without azimuth: Open-Meteo faced the panel south. */
  const SOUTH_FACING =
    'global_tilted_irradiance was computed for a panel facing south (azimuth 0) because azimuth was not set.';

  /** Two hours of every member's global_tilted_irradiance, as the endpoint returns it. */
  const tiltedResponse = () => {
    const time = hourlyTimes(2, '2026-11-18T12:00');
    const columns = modelColumns(time, 'global_tilted_irradiance', 2, (row, m) => 600 + row + m);
    return {
      ...MOCK_RESPONSE,
      hourly: { time, ...columns },
      hourly_units: unitsFor(columns, 'W/m²'),
    };
  };

  it.each([
    { plane: { tilt: 33, azimuth: 0 }, sent: { tilt: 33, azimuth: 0 } },
    { plane: { tilt: 0 }, sent: { tilt: 0, azimuth: undefined } },
    { plane: {}, sent: { tilt: undefined, azimuth: undefined } },
  ])('sends the plane $plane as $sent (#101)', async ({ plane, sent }) => {
    mockGetEnsemble.mockResolvedValue(tiltedResponse());

    const result = await runToolContract(openmeteoGetEnsembleTool, {
      ...SEATTLE,
      hourly_variables: ['global_tilted_irradiance'],
      forecast_days: 1,
      ...plane,
    });

    expect(result.isError).toBeFalsy();
    const params = mockGetEnsemble.mock.calls[0]?.[2] as { azimuth?: number; tilt?: number };
    expect({ tilt: params.tilt, azimuth: params.azimuth }).toEqual(sent);
  });

  it.each([
    { plane: {}, says: HORIZONTAL },
    { plane: { azimuth: 180 }, says: HORIZONTAL },
    { plane: { tilt: 34 }, says: SOUTH_FACING },
  ])(
    'names the plane Open-Meteo filled in for $plane on both surfaces (#101)',
    async ({ plane, says }) => {
      mockGetEnsemble.mockResolvedValue(tiltedResponse());

      const result = await runToolContract(openmeteoGetEnsembleTool, {
        ...SEATTLE,
        hourly_variables: ['global_tilted_irradiance'],
        forecast_days: 1,
        ...plane,
      });

      const notice = noticeOf(result);
      expect(notice).toContain(says);
      expect(renderedText(trailerOf(result))).toBe(notice);
    },
  );

  it.each([
    { plane: { tilt: 34, azimuth: 180 }, variable: 'global_tilted_irradiance' },
    { plane: { tilt: 0 }, variable: 'global_tilted_irradiance' },
    { plane: { tilt: 33, azimuth: -90 }, variable: 'shortwave_radiation' },
  ])(
    'says nothing about the plane for $plane with $variable requested (#101)',
    async ({ plane, variable }) => {
      const time = hourlyTimes(2, '2026-11-18T12:00');
      const columns = modelColumns(time, variable, 2, (row, m) => 600 + row + m);
      mockGetEnsemble.mockResolvedValue({
        ...MOCK_RESPONSE,
        hourly: { time, ...columns },
        hourly_units: unitsFor(columns, 'W/m²'),
      });

      const result = await runToolContract(openmeteoGetEnsembleTool, {
        ...SEATTLE,
        hourly_variables: [variable],
        forecast_days: 1,
        ...plane,
      });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).not.toHaveProperty('notice');
    },
  );

  it.each([
    ['canvas enabled', true],
    ['canvas disabled', false],
  ])(
    'names the horizontal surface ahead of the spill notice — %s (#101)',
    async (_label, canvasEnabled) => {
      const time = hourlyTimes(384);
      const columns = modelColumns(time, 'global_tilted_irradiance', 50, (row, m) => row + m);
      mockGetEnsemble.mockResolvedValue({
        ...MOCK_RESPONSE,
        hourly: { time, ...columns },
        hourly_units: unitsFor(columns, 'W/m²'),
      });
      if (canvasEnabled) stageOnCanvas('spilled_ens101', 'canvas-ens-101', 384);
      else mockCanvasInstance = undefined;

      const result = await runToolContract(openmeteoGetEnsembleTool, {
        ...SEATTLE,
        hourly_variables: ['global_tilted_irradiance'],
        forecast_days: 16,
      });

      const notice = noticeOf(result);
      expect((result.structuredContent as { truncated?: boolean }).truncated).toBe(true);
      const spill = canvasEnabled ? 'spilled_ens101' : 'DataCanvas is disabled';
      expect(notice.indexOf(HORIZONTAL)).toBeGreaterThanOrEqual(0);
      expect(notice.indexOf(HORIZONTAL)).toBeLessThan(notice.indexOf(spill));
      expect(renderedText(trailerOf(result))).toBe(notice);
    },
  );

  it.each([{ tilt: 91 }, { tilt: -1 }, { azimuth: 181 }, { azimuth: -181 }])(
    'rejects the out-of-range plane %o before any request (#101)',
    async (plane) => {
      const error = await wireError(openmeteoGetEnsembleTool, {
        ...SEATTLE,
        hourly_variables: ['global_tilted_irradiance'],
        ...plane,
      } as never);

      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.message).toContain(Object.keys(plane)[0] as string);
      // A bound on a known field, not the rejection of a key the tool does not take.
      expect(error.message).not.toContain('Unrecognized');
      expect(mockGetEnsemble).not.toHaveBeenCalled();
    },
  );
});

describe('openmeteoGetEnsembleTool models as an array (#110)', () => {
  const SEATTLE = { latitude: 47.61, longitude: -122.33 };
  const BOTH = ['ecmwf_ifs025_ensemble', 'ncep_gefs025'];

  /** Two members and a control run per model, each column ending in its model's name. */
  const PAIR_RESPONSE = {
    ...MOCK_RESPONSE,
    hourly: undefined,
    hourly_units: undefined,
    daily_units: Object.fromEntries([
      ['time', 'iso8601'],
      ...BOTH.flatMap((model) =>
        ['', '_member01', '_member02'].map((m) => [`temperature_2m_max${m}_${model}`, '°C']),
      ),
    ]),
    daily: {
      time: ['2026-11-17'],
      ...Object.fromEntries(
        BOTH.flatMap((model, i) =>
          ['', '_member01', '_member02'].map((m, j) => [
            `temperature_2m_max${m}_${model}`,
            [10 * i + j],
          ]),
        ),
      ),
    },
  };

  /** What the service received and what the caller got, for one call against `response`. */
  async function call(models: unknown, response: Record<string, unknown> = MOCK_RESPONSE) {
    mockGetEnsemble.mockReset();
    mockGetEnsemble.mockResolvedValue(response);
    const result = await runToolContract(openmeteoGetEnsembleTool, {
      ...SEATTLE,
      daily_variables: ['temperature_2m_max'],
      forecast_days: 1,
      models,
    } as never);
    return { sent: mockGetEnsemble.mock.calls.map((c) => c.slice(0, 3)), result };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockCanvasInstance = undefined;
  });

  it.each([
    { label: 'one name', string: 'ncep_gefs025', array: ['ncep_gefs025'], sent: ['ncep_gefs025'] },
    { label: 'two names', string: BOTH.join(','), array: BOTH, sent: BOTH },
    {
      label: 'padded names',
      string: ' ecmwf_ifs025_ensemble , ncep_gefs025 ',
      array: [' ecmwf_ifs025_ensemble ', ' ncep_gefs025 '],
      sent: BOTH,
    },
    {
      label: 'blank segments',
      string: 'ecmwf_ifs025_ensemble,,ncep_gefs025,',
      array: ['ecmwf_ifs025_ensemble', '', 'ncep_gefs025', ' '],
      sent: BOTH,
    },
    {
      label: 'a repeated name',
      string: 'ncep_gefs025,ncep_gefs025',
      array: ['ncep_gefs025', 'ncep_gefs025'],
      sent: ['ncep_gefs025'],
    },
  ])('sends and answers $label as an array exactly as the comma string', async (row) => {
    const response = row.sent.length > 1 ? PAIR_RESPONSE : MOCK_RESPONSE;
    const viaString = await call(row.string, response);
    const viaArray = await call(row.array, response);

    expect(viaArray.result.isError).toBeFalsy();
    expect(viaArray.sent[0]?.[2]).toMatchObject({ models: row.sent });
    expect(viaArray.sent).toEqual(viaString.sent);
    expect(viaArray.result).toEqual(viaString.result);
    expect((viaArray.result.structuredContent as { model: string }).model).toBe(row.sent.join(','));
  });

  it.each([[[]], [''], [' '], [['']], [[' ']]])(
    'reads blank or empty models %j as omitted and sends the default model',
    async (models) => {
      const { sent, result } = await call(models);

      expect(result.isError).toBeFalsy();
      expect(sent[0]?.[2]).toMatchObject({ models: ['ecmwf_ifs025_ensemble'] });
      expect((result.structuredContent as { model: string }).model).toBe('ecmwf_ifs025_ensemble');
    },
  );

  it.each([[' , '], [[' ', ',']]])(
    'rejects delimiter-only models %j as invalid_variable before any request (#119)',
    async (models) => {
      const { sent, result } = await call(models);

      expect(result.isError).toBe(true);
      expect(sent).toHaveLength(0);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          message: expect.stringContaining('omit models'),
          data: {
            reason: 'invalid_variable',
            recovery: { hint: expect.stringContaining('omit models') },
          },
        },
      });
    },
  );

  it('reads a JSON-stringified array as the one name it holds', async () => {
    const repaired = await call('["ncep_gefs025"]');
    const array = await call(['ncep_gefs025']);

    expect(repaired.result.isError).toBeFalsy();
    expect(repaired.sent[0]?.[2]).toMatchObject({ models: ['ncep_gefs025'] });
    expect(repaired.result).toEqual(array.result);
  });

  it.each([
    ['a string', Array(20).fill('ncep_gefs025').join(',')],
    ['an array', Array(20).fill('ncep_gefs025')],
  ])('answers 20 repeats of one name as %s with the one-name result', async (_label, models) => {
    const repeated = await call(models);
    const once = await call('ncep_gefs025');

    expect(repeated.result.isError).toBeFalsy();
    expect(repeated.sent).toEqual(once.sent);
    expect(repeated.result).toEqual(once.result);
  });

  it('caps no count of names, in either form', async () => {
    const names = Array.from({ length: 25 }, (_, i) => `model_${i}`);
    for (const models of [names, names.join(',')]) {
      const { sent, result } = await call(models);
      expect(result.isError).toBeFalsy();
      expect(sent[0]?.[2]).toMatchObject({ models: names });
    }
  });

  it('rejects a non-list value with the name-list remedy, before any request', async () => {
    const error = await wireError(openmeteoGetEnsembleTool, {
      ...SEATTLE,
      daily_variables: ['temperature_2m_max'],
      models: { name: 'ncep_gefs025' },
    } as never);

    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.data?.recovery?.hint).toBe('models: Send an array of names, not an object.');
    expect(mockGetEnsemble).not.toHaveBeenCalled();
  });
});

/*
 * Wiring only: the conversion's value table (both DST directions, the repeated hour,
 * GMT, zones the runtime cannot resolve, sub-minute offsets, the lookup bound, member
 * columns sharing one time) lives in tests/tools/instant-offsets.test.ts, and the
 * notice's in tests/tools/response-notice.test.ts.
 */
describe('openmeteoGetEnsembleTool times and utc_offset_seconds (#109)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCanvasInstance = undefined;
    mockSpillover.mockResolvedValue({ spilled: false, previewRows: [] });
  });

  const SEATTLE = { latitude: 47.6062, longitude: -122.3321, timezone: 'America/Los_Angeles' };

  /**
   * The live ecmwf_ifs025_ensemble envelope for Seattle, past_days 31 answered on
   * 2026-11-29 (PST): every time labeled at the request-time offset, −28800, so the rows
   * around the 2026-11-01 fall-back change carry no repeated hour. Two members beside the
   * control run; values filled in where the live past_days rows are null.
   */
  const FALL_BACK = {
    latitude: 47.5,
    longitude: -122.25,
    generationtime_ms: 1.65,
    utc_offset_seconds: -28800,
    timezone: 'America/Los_Angeles',
    timezone_abbreviation: 'GMT-8',
    elevation: 59,
    hourly_units: {
      time: 'iso8601',
      temperature_2m: '°C',
      temperature_2m_member01: '°C',
      temperature_2m_member02: '°C',
    },
    hourly: {
      time: [
        '2026-10-31T23:00',
        '2026-11-01T00:00',
        '2026-11-01T01:00',
        '2026-11-01T02:00',
        '2026-11-01T03:00',
      ],
      temperature_2m: [4.9, 4.7, 5.7, 5.6, 6.0],
      temperature_2m_member01: [5.1, 4.8, 5.5, 5.4, 5.9],
      temperature_2m_member02: [4.6, 4.4, 5.9, 5.8, 6.2],
    },
    daily_units: {
      time: 'iso8601',
      temperature_2m_max: '°C',
      temperature_2m_max_member01: '°C',
      temperature_2m_max_member02: '°C',
    },
    daily: {
      time: ['2026-10-30', '2026-10-31', '2026-11-01', '2026-11-02'],
      temperature_2m_max: [8.8, 10.7, 9.0, 9.0],
      temperature_2m_max_member01: [8.6, 10.9, 9.2, 8.7],
      temperature_2m_max_member02: [9.1, 10.4, 8.8, 9.3],
    },
  };

  const FALL_BACK_INPUT = {
    ...SEATTLE,
    hourly_variables: ['temperature_2m'],
    daily_variables: ['temperature_2m_max'],
    past_days: 31,
    forecast_days: 1,
  };

  /** The daily-boundary sentence for FALL_BACK: 10-30 through 11-01 start at PDT, not −08:00. */
  const FALL_BACK_DAILY_NOTICE =
    'Daily values for 3 dates (2026-10-30 to 2026-11-01) are bounded at UTC-08:00, the offset Open-Meteo applied when it answered (utc_offset_seconds -28800), not at the offset those dates observe, so their aggregates do not run midnight to midnight local time. Each timestamp carries the offset of its own instant.';

  /** The repeated fall-back hour is two strings; the rows before the change move an hour. */
  const FALL_BACK_TIMES = [
    '2026-11-01T00:00-07:00',
    '2026-11-01T01:00-07:00',
    '2026-11-01T01:00-08:00',
    '2026-11-01T02:00-08:00',
    '2026-11-01T03:00-08:00',
  ];

  interface TimedPayload {
    daily?: Record<string, unknown>[];
    daily_units?: Record<string, string>;
    hourly: Record<string, unknown>[];
    hourly_units?: Record<string, string>;
    notice?: string;
    truncated: boolean;
    utc_offset_seconds?: number;
  }
  const structuredOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    result.structuredContent as unknown as TimedPayload;

  it('renders hourly times at the offset each instant observes, daily time as sent', async () => {
    mockGetEnsemble.mockResolvedValue(FALL_BACK);

    const result = await runToolContract(openmeteoGetEnsembleTool, FALL_BACK_INPUT);

    expect(result.isError).toBeFalsy();
    const structured = structuredOf(result);
    expect(structured.hourly).toEqual(
      FALL_BACK_TIMES.map((time, i) => ({
        time,
        temperature_2m: FALL_BACK.hourly.temperature_2m[i],
        temperature_2m_member01: FALL_BACK.hourly.temperature_2m_member01[i],
        temperature_2m_member02: FALL_BACK.hourly.temperature_2m_member02[i],
      })),
    );
    expect(structured.daily?.map((row) => row.time)).toEqual(FALL_BACK.daily.time);
    expect(structured.daily?.[2]).toEqual({
      time: '2026-11-01',
      temperature_2m_max: 9.0,
      temperature_2m_max_member01: 9.2,
      temperature_2m_max_member02: 8.8,
    });
    expect(structured.hourly_units).toEqual(FALL_BACK.hourly_units);
    expect(structured.daily_units).toEqual(FALL_BACK.daily_units);
    expect(structured.notice).toBe(FALL_BACK_DAILY_NOTICE);

    const text = firstText(result.content);
    expect(text).toContain(
      '**2026-11-01T01:00-07:00** — temperature_2m: 4.7 | temperature_2m_member01: 4.8 | temperature_2m_member02: 4.4',
    );
    expect(text).toContain(
      '**2026-11-01T01:00-08:00** — temperature_2m: 5.7 | temperature_2m_member01: 5.5 | temperature_2m_member02: 5.9',
    );
    expect(text).toContain('**2026-11-01** — temperature_2m_max: 9');
    expect(renderedText(trailerOf(result))).toBe(FALL_BACK_DAILY_NOTICE);
  });

  it('says nothing about daily boundaries for an hourly-only call', async () => {
    mockGetEnsemble.mockResolvedValue({ ...FALL_BACK, daily: undefined, daily_units: undefined });

    const result = await runToolContract(openmeteoGetEnsembleTool, {
      ...FALL_BACK_INPUT,
      daily_variables: undefined,
    });

    expect(result.isError).toBeFalsy();
    const structured = structuredOf(result);
    expect(structured.hourly.map((row) => row.time)).toEqual(FALL_BACK_TIMES);
    expect(structured).not.toHaveProperty('notice');
  });

  it('gives every model and member column of a multi-model block the one converted time', async () => {
    const models = ['ecmwf_ifs025_ensemble', 'ncep_gefs025'];
    const columns = models.flatMap((model) =>
      ['', '_member01'].map((m) => `temperature_2m${m}_${model}`),
    );
    mockGetEnsemble.mockResolvedValue({
      ...FALL_BACK,
      hourly_units: { time: 'iso8601', ...Object.fromEntries(columns.map((c) => [c, '°C'])) },
      hourly: {
        time: FALL_BACK.hourly.time,
        ...Object.fromEntries(
          columns.map((c, j) => [c, FALL_BACK.hourly.time.map((_, i) => i + j)]),
        ),
      },
      daily: undefined,
      daily_units: undefined,
    });

    const result = await runToolContract(openmeteoGetEnsembleTool, {
      ...FALL_BACK_INPUT,
      daily_variables: undefined,
      models,
    });

    const { hourly } = structuredOf(result);
    expect(hourly).toEqual(
      FALL_BACK_TIMES.map((time, i) => ({
        time,
        ...Object.fromEntries(columns.map((c, j) => [c, i + j])),
      })),
    );
  });

  it('reads coverage notices off the converted times, and the daily-boundary sentence after them', async () => {
    const nullEnds = (values: number[]) => values.map((v, i) => (i === 0 || i === 4 ? null : v));
    mockGetEnsemble.mockResolvedValue({
      ...FALL_BACK,
      hourly: {
        time: FALL_BACK.hourly.time,
        temperature_2m: nullEnds(FALL_BACK.hourly.temperature_2m),
        temperature_2m_member01: nullEnds(FALL_BACK.hourly.temperature_2m_member01),
        temperature_2m_member02: nullEnds(FALL_BACK.hourly.temperature_2m_member02),
      },
    });

    const result = await runToolContract(openmeteoGetEnsembleTool, FALL_BACK_INPUT);

    const { notice } = structuredOf(result);
    expect(notice).toContain('data runs 2026-11-01T01:00-07:00 to 2026-11-01T02:00-08:00');
    expect(notice?.endsWith(` ${FALL_BACK_DAILY_NOTICE}`)).toBe(true);
  });

  it('renders at utc_offset_seconds and says so when the runtime cannot resolve the echoed zone', async () => {
    // Stands in for a zone Open-Meteo accepts and this runtime's Intl rejects (Bun rejects
    // PST8PDT and EST5EDT); a name no runtime resolves keeps the case runtime-independent.
    mockGetEnsemble.mockResolvedValue({ ...FALL_BACK, timezone: 'Zone/NotInIntl' });

    const result = await runToolContract(openmeteoGetEnsembleTool, FALL_BACK_INPUT);

    expect(result.isError).toBeFalsy();
    const structured = structuredOf(result);
    expect(structured.hourly.map((row) => row.time)).toEqual(
      FALL_BACK.hourly.time.map((time) => `${time}-08:00`),
    );
    expect(structured.notice).toBe(
      'This server cannot resolve the time zone Zone/NotInIntl, so per-instant offsets are unavailable and every time in this response is given at UTC-08:00, the offset Open-Meteo applied when it answered (utc_offset_seconds -28800): each timestamp still names the right instant, but on a date that observes another offset its clock time is not local time. A region-based IANA name for the same zone (Continent/City) gets each instant its own offset.',
    );
  });

  it('keeps utc_offset_seconds on every time when this server’s zone data disagrees at the answering instant (F-1)', async () => {
    // Every runtime gives Seattle −07:00 in July, so a July stamp on a −08:00 answer disagrees.
    mockGetEnsemble.mockResolvedValue({
      ...FALL_BACK,
      answeredAt: new Date('2026-07-01T19:00:00Z'),
    });

    const result = await runToolContract(openmeteoGetEnsembleTool, FALL_BACK_INPUT);

    const structured = structuredOf(result);
    expect(structured.hourly.map((row) => row.time)).toEqual(
      FALL_BACK.hourly.time.map((time) => `${time}-08:00`),
    );
    expect(structured.notice).toBe(
      "This server's time-zone data gives America/Los_Angeles UTC-07:00 at the moment Open-Meteo answered, where Open-Meteo applied UTC-08:00 (utc_offset_seconds -28800), so per-instant offsets are not applied and every time in this response is given at UTC-08:00: each timestamp still names the right instant, but on a date that observes another offset its clock time is not local time.",
    );
  });

  it('returns upstream utc_offset_seconds on both surfaces', async () => {
    mockGetEnsemble.mockResolvedValue(FALL_BACK);

    const result = await runToolContract(openmeteoGetEnsembleTool, FALL_BACK_INPUT);

    expect(structuredOf(result).utc_offset_seconds).toBe(-28800);
    expect(firstText(result.content)).toContain(
      '**Location:** 47.5, -122.25 | **Elevation:** 59m | **Timezone:** America/Los_Angeles | **utc_offset_seconds:** -28800\n',
    );
    const { shape } = openmeteoGetEnsembleTool.output;
    expect(shape.utc_offset_seconds.description).toMatch(/window and each daily row/);
    expect(shape.hourly.description).toContain('"2024-03-10T03:00-07:00"');
  });

  it.each([
    ['canvas enabled', true],
    ['canvas disabled', false],
  ])(
    'stages and previews the converted times on a spilled response — %s',
    async (_label, canvasEnabled) => {
      // past_days 31 + forecast_days 35 from 2026-11-29: 66 days across the fall-back change.
      const time = fixedOffsetHours(1584, '2026-10-29T00:00');
      mockGetEnsemble.mockResolvedValue({
        ...FALL_BACK,
        hourly: memberBlock(time, (row, member) => 10 + ((row + member) % 13) / 3),
        hourly_units: undefined,
        daily: undefined,
        daily_units: undefined,
      });
      if (canvasEnabled) {
        mockSpillover.mockResolvedValue({
          spilled: true,
          handle: { rowCount: time.length, tableName: 'spilled_offsets' },
          previewRows: [],
        });
        mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-offsets' }) };
      }

      const result = await runToolContract(openmeteoGetEnsembleTool, {
        ...SEATTLE,
        hourly_variables: ['temperature_2m'],
        past_days: 31,
        forecast_days: 35,
      });

      const structured = structuredOf(result);
      expect(structured.truncated).toBe(true);
      expect(structured.utc_offset_seconds).toBe(-28800);
      expect(firstText(result.content)).toContain('**utc_offset_seconds:** -28800');
      // Upstream's first label, 2026-10-29T00:00 at −08:00, is 01:00 under PDT.
      expect(structured.hourly[0]?.time).toBe('2026-10-29T01:00-07:00');
      if (!canvasEnabled) return;
      const [{ source }] = mockSpillover.mock.calls[0] as [{ source: Record<string, unknown>[] }];
      const staged = source.map((row) => row.time);
      expect(staged).toHaveLength(1584);
      expect(staged.filter((t) => String(t).startsWith('2026-11-01T01:'))).toEqual([
        '2026-11-01T01:00-07:00',
        '2026-11-01T01:00-08:00',
      ]);
      expect(staged.at(-1)).toBe('2027-01-02T23:00-08:00');
    },
  );
});

describe('openmeteoGetEnsembleTool precipitation_hours masking (#117)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCanvasInstance = undefined;
    mockSpillover.mockResolvedValue({ spilled: false, previewRows: [] });
  });

  it('masks control and member columns per model, strips added precipitation_sum, and keeps member counts and staged rows clean', async () => {
    // Live capture slice: req15-ensemble-multi-model.json (ncep_gefs025 + ecmwf_ifs025_ensemble).
    const time = ['2026-12-23', '2026-12-24', '2026-12-25', '2026-12-26', '2026-12-29'];
    mockGetEnsemble.mockResolvedValue({
      latitude: 47.5,
      longitude: -122.25,
      generationtime_ms: 2.1,
      utc_offset_seconds: 0,
      timezone: 'GMT',
      timezone_abbreviation: 'GMT',
      elevation: 72,
      daily_units: {
        time: 'iso8601',
        precipitation_hours_ncep_gefs025: 'h',
        precipitation_hours_member01_ncep_gefs025: 'h',
        precipitation_sum_ncep_gefs025: 'mm',
        precipitation_sum_member01_ncep_gefs025: 'mm',
        precipitation_hours_ecmwf_ifs025_ensemble: 'h',
        precipitation_hours_member01_ecmwf_ifs025_ensemble: 'h',
        precipitation_sum_ecmwf_ifs025_ensemble: 'mm',
        precipitation_sum_member01_ecmwf_ifs025_ensemble: 'mm',
      },
      daily: {
        time,
        precipitation_hours_ncep_gefs025: [0, 3, 3, 0, 0],
        precipitation_hours_member01_ncep_gefs025: [24, 21, 3, 0, 0],
        precipitation_sum_ncep_gefs025: [0, 0.4, null, null, null],
        precipitation_sum_member01_ncep_gefs025: [5.0, 21.5, null, null, null],
        precipitation_hours_ecmwf_ifs025_ensemble: [0, 21, 24, 3, 0],
        precipitation_hours_member01_ecmwf_ifs025_ensemble: [0, 0, 0, 12, 0],
        precipitation_sum_ecmwf_ifs025_ensemble: [0, 19.1, 17.4, 1.9, null],
        precipitation_sum_member01_ecmwf_ifs025_ensemble: [0, 0, 0, 8.0, null],
      },
    });

    const result = await runToolContract(openmeteoGetEnsembleTool, {
      latitude: 47.61,
      longitude: -122.33,
      timezone: 'GMT',
      forecast_days: 16,
      models: ['ncep_gefs025', 'ecmwf_ifs025_ensemble'],
      daily_variables: ['precipitation_hours'],
    });

    expect(mockGetEnsemble).toHaveBeenCalledTimes(1);
    const [, , params] = mockGetEnsemble.mock.calls[0] as [number, number, { daily?: string[] }];
    expect(params.daily).toEqual(['precipitation_hours', 'precipitation_sum']);

    const structured = result.structuredContent as unknown as {
      daily: Record<string, unknown>[];
      daily_units: Record<string, string>;
      member_count?: number;
      notice?: string;
    };
    expect(structured.member_count).toBe(2);
    expect(structured.daily_units).toEqual({
      time: 'iso8601',
      precipitation_hours_ncep_gefs025: 'h',
      precipitation_hours_member01_ncep_gefs025: 'h',
      precipitation_hours_ecmwf_ifs025_ensemble: 'h',
      precipitation_hours_member01_ecmwf_ifs025_ensemble: 'h',
    });
    expect(structured.daily).toEqual([
      {
        time: '2026-12-23',
        precipitation_hours_ncep_gefs025: 0,
        precipitation_hours_member01_ncep_gefs025: 24,
        precipitation_hours_ecmwf_ifs025_ensemble: 0,
        precipitation_hours_member01_ecmwf_ifs025_ensemble: 0,
      },
      {
        time: '2026-12-24',
        precipitation_hours_ncep_gefs025: 3,
        precipitation_hours_member01_ncep_gefs025: 21,
        precipitation_hours_ecmwf_ifs025_ensemble: 21,
        precipitation_hours_member01_ecmwf_ifs025_ensemble: 0,
      },
      {
        time: '2026-12-25',
        precipitation_hours_ncep_gefs025: null,
        precipitation_hours_member01_ncep_gefs025: null,
        precipitation_hours_ecmwf_ifs025_ensemble: 24,
        precipitation_hours_member01_ecmwf_ifs025_ensemble: 0,
      },
      {
        time: '2026-12-26',
        precipitation_hours_ncep_gefs025: null,
        precipitation_hours_member01_ncep_gefs025: null,
        precipitation_hours_ecmwf_ifs025_ensemble: 3,
        precipitation_hours_member01_ecmwf_ifs025_ensemble: 12,
      },
      {
        time: '2026-12-29',
        precipitation_hours_ncep_gefs025: null,
        precipitation_hours_member01_ncep_gefs025: null,
        precipitation_hours_ecmwf_ifs025_ensemble: null,
        precipitation_hours_member01_ecmwf_ifs025_ensemble: null,
      },
    ]);
    expect(structured.notice).toContain(
      'Partial daily coverage for precipitation_hours_ncep_gefs025',
    );
    expect(structured.notice).toContain(
      'Partial daily coverage for precipitation_hours_ecmwf_ifs025_ensemble',
    );
    expect(structured.notice).not.toContain('precipitation_sum');
  });

  it('stages masked ensemble precipitation_hours nulls onto the canvas without leaking added precipitation_sum', async () => {
    const hourlyTime = hourlyTimes(1584, '2026-10-29T00:00');
    const dailyTime = ['2026-12-23', '2026-12-25', '2026-12-26'];
    mockGetEnsemble.mockResolvedValue({
      latitude: 47.5,
      longitude: -122.25,
      generationtime_ms: 2.1,
      utc_offset_seconds: 0,
      timezone: 'GMT',
      timezone_abbreviation: 'GMT',
      elevation: 72,
      hourly: memberBlock(hourlyTime, () => 10),
      daily_units: {
        time: 'iso8601',
        precipitation_hours: 'h',
        precipitation_hours_member01: 'h',
        precipitation_sum: 'mm',
        precipitation_sum_member01: 'mm',
      },
      daily: {
        time: dailyTime,
        precipitation_hours: [0, 3, 0],
        precipitation_hours_member01: [24, 3, 0],
        precipitation_sum: [0, null, null],
        precipitation_sum_member01: [5.0, null, null],
      },
    });
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: hourlyTime.length + 3, tableName: 'spilled_ens_precip' },
      previewRows: [],
    });
    mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-ens-precip' }) };

    const result = await runToolContract(openmeteoGetEnsembleTool, {
      latitude: 47.61,
      longitude: -122.33,
      timezone: 'GMT',
      forecast_days: 16,
      models: ['ncep_gefs025'],
      hourly_variables: ['temperature_2m'],
      daily_variables: ['precipitation_hours'],
    });

    const structured = result.structuredContent as unknown as {
      daily_units: Record<string, string>;
      truncated: boolean;
    };
    expect(structured.truncated).toBe(true);
    expect(structured.daily_units).toEqual({
      time: 'iso8601',
      precipitation_hours: 'h',
      precipitation_hours_member01: 'h',
    });
    const [{ source }] = mockSpillover.mock.calls[0] as [{ source: Record<string, unknown>[] }];
    expect(source.slice(-3)).toEqual([
      { time: '2026-12-23', precipitation_hours: 0, precipitation_hours_member01: 24 },
      { time: '2026-12-25', precipitation_hours: null, precipitation_hours_member01: null },
      { time: '2026-12-26', precipitation_hours: null, precipitation_hours_member01: null },
    ]);
    expect(
      source.every(
        (row) => !('precipitation_sum' in row) && !('precipitation_sum_member01' in row),
      ),
    ).toBe(true);
  });
});

describe('openmeteoGetEnsembleTool evapotranspiration masking (#143)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCanvasInstance = undefined;
    mockSpillover.mockResolvedValue({ spilled: false, previewRows: [] });
  });

  const KANSAS = {
    latitude: 39,
    longitude: -95,
    generationtime_ms: 0.36,
    utc_offset_seconds: 0,
    timezone: 'GMT',
    timezone_abbreviation: 'GMT',
    elevation: 241,
  };
  const CALL = { latitude: 39, longitude: -95, timezone: 'GMT' } as const;
  const WHY =
    'are withheld as null: Open-Meteo computes them from latent_heat_flux as if negative meant evaporation, and NCEP models send the opposite sign, so their evaporation comes back as 0 and their condensation as evaporation. Read latent_heat_flux instead (the raw flux: on NCEP models positive is evaporation, and 1 W/m² is 0.00144 mm an hour) or et0_fao_evapotranspiration (for a reference grass surface).';

  /** The hourly list the one upstream request carried. */
  const sentHourly = () => {
    expect(mockGetEnsemble).toHaveBeenCalledTimes(1);
    const [, , params] = mockGetEnsemble.mock.calls[0] as [number, number, { hourly?: string[] }];
    return params.hourly;
  };

  it('tells the end of the model’s data from the values withheld for their sign, per member', async () => {
    // Live capture slice: ncep_gefs025 across its horizon, control and members 01 and 02.
    const zeros = [0, 0, 0, 0, 0, 0];
    mockGetEnsemble.mockResolvedValue({
      ...KANSAS,
      hourly_units: {
        time: 'iso8601',
        evapotranspiration: 'mm',
        evapotranspiration_member01: 'mm',
        evapotranspiration_member02: 'mm',
        latent_heat_flux: 'W/m²',
        latent_heat_flux_member01: 'W/m²',
        latent_heat_flux_member02: 'W/m²',
      },
      hourly: {
        time: hourlyTimes(6, '2027-01-06T03:00Z'),
        evapotranspiration: zeros,
        evapotranspiration_member01: zeros,
        evapotranspiration_member02: zeros,
        latent_heat_flux: [6.9, 6.9, 6.9, 6.9, null, null],
        latent_heat_flux_member01: [6.9, 6.9, 0, 0, null, null],
        latent_heat_flux_member02: [6.9, 6.9, 6.9, 6.9, null, null],
      },
    });

    const result = await runToolContract(openmeteoGetEnsembleTool, {
      ...CALL,
      models: ['ncep_gefs025'],
      hourly_variables: ['evapotranspiration'],
      forecast_days: 12,
    });

    expect(sentHourly()).toEqual(['evapotranspiration', 'latent_heat_flux']);
    const structured = result.structuredContent as Record<string, unknown>;
    const row = (time: string, member01: number | null) => ({
      time,
      evapotranspiration: null,
      evapotranspiration_member01: member01,
      evapotranspiration_member02: null,
    });
    expect(structured.hourly).toEqual([
      row('2027-01-06T03:00+00:00', null),
      row('2027-01-06T04:00+00:00', null),
      row('2027-01-06T05:00+00:00', 0),
      row('2027-01-06T06:00+00:00', 0),
      row('2027-01-06T07:00+00:00', null),
      row('2027-01-06T08:00+00:00', null),
    ]);
    expect(structured.hourly_units).toEqual({
      time: 'iso8601',
      evapotranspiration: 'mm',
      evapotranspiration_member01: 'mm',
      evapotranspiration_member02: 'mm',
    });
    expect(structured.member_count).toBe(2);
    expect(structured.notice).toBe(
      `Partial hourly coverage for evapotranspiration: data runs 2027-01-06T03:00+00:00 to 2027-01-06T06:00+00:00, and 2 of 6 rows are null. 10 of 12 hourly evapotranspiration values ${WHY}`,
    );
    expect(renderedText(trailerOf(result))).toBe(structured.notice);
    const text = firstText(result.content);
    expect(text).toContain(
      '**2027-01-06T05:00+00:00** — evapotranspiration: null | evapotranspiration_member01: 0 | evapotranspiration_member02: null',
    );
    expect(text).not.toContain('latent_heat_flux');
  });

  it('names the model of the withheld values beside one that does not serve the variable', async () => {
    mockGetEnsemble.mockResolvedValue({
      ...KANSAS,
      hourly_units: {
        time: 'iso8601',
        evapotranspiration_ncep_gefs025: 'mm',
        evapotranspiration_member01_ncep_gefs025: 'mm',
        latent_heat_flux_ncep_gefs025: 'W/m²',
        latent_heat_flux_member01_ncep_gefs025: 'W/m²',
        evapotranspiration_ecmwf_ifs025_ensemble: 'undefined',
        evapotranspiration_member01_ecmwf_ifs025_ensemble: 'undefined',
        latent_heat_flux_ecmwf_ifs025_ensemble: 'undefined',
        latent_heat_flux_member01_ecmwf_ifs025_ensemble: 'undefined',
      },
      hourly: {
        time: hourlyTimes(3, '2026-12-28T00:00Z'),
        evapotranspiration_ncep_gefs025: [0, 0, 0],
        evapotranspiration_member01_ncep_gefs025: [0.01, 0, 0],
        latent_heat_flux_ncep_gefs025: [0, 6.9, 48.6],
        latent_heat_flux_member01_ncep_gefs025: [-6.9, 0, 41.7],
        evapotranspiration_ecmwf_ifs025_ensemble: [null, null, null],
        evapotranspiration_member01_ecmwf_ifs025_ensemble: [null, null, null],
        latent_heat_flux_ecmwf_ifs025_ensemble: [null, null, null],
        latent_heat_flux_member01_ecmwf_ifs025_ensemble: [null, null, null],
      },
    });

    const result = await runToolContract(openmeteoGetEnsembleTool, {
      ...CALL,
      models: ['ncep_gefs025', 'ecmwf_ifs025_ensemble'],
      hourly_variables: ['evapotranspiration'],
      forecast_days: 1,
    });

    const structured = result.structuredContent as unknown as {
      hourly: Record<string, unknown>[];
      hourly_units: Record<string, string>;
      notice: string;
    };
    expect(structured.hourly).toEqual([
      {
        time: '2026-12-28T00:00+00:00',
        evapotranspiration_ncep_gefs025: 0,
        evapotranspiration_member01_ncep_gefs025: null,
        evapotranspiration_ecmwf_ifs025_ensemble: null,
        evapotranspiration_member01_ecmwf_ifs025_ensemble: null,
      },
      {
        time: '2026-12-28T01:00+00:00',
        evapotranspiration_ncep_gefs025: null,
        evapotranspiration_member01_ncep_gefs025: 0,
        evapotranspiration_ecmwf_ifs025_ensemble: null,
        evapotranspiration_member01_ecmwf_ifs025_ensemble: null,
      },
      {
        time: '2026-12-28T02:00+00:00',
        evapotranspiration_ncep_gefs025: null,
        evapotranspiration_member01_ncep_gefs025: null,
        evapotranspiration_ecmwf_ifs025_ensemble: null,
        evapotranspiration_member01_ecmwf_ifs025_ensemble: null,
      },
    ]);
    expect(Object.keys(structured.hourly_units)).toEqual([
      'time',
      'evapotranspiration_ncep_gefs025',
      'evapotranspiration_member01_ncep_gefs025',
      'evapotranspiration_ecmwf_ifs025_ensemble',
      'evapotranspiration_member01_ecmwf_ifs025_ensemble',
    ]);
    const withheld = `4 of 6 hourly evapotranspiration values from ncep_gefs025 ${WHY}`;
    expect(structured.notice).toContain(withheld);
    // The unserved-name sentence speaks of the variable asked for alone.
    const rest = structured.notice.replace(withheld, '');
    expect(rest).toContain('evapotranspiration returned no data on any member of ecmwf_ifs025');
    // ncep_gefs025 serves the name, and what it serves is what was withheld.
    expect(rest).not.toContain('Read evapotranspiration from');
    expect(rest).not.toContain('latent_heat_flux');
    expect(rest).not.toContain('coverage');
  });

  it('keeps the member flux a caller asked for', async () => {
    mockGetEnsemble.mockResolvedValue({
      ...KANSAS,
      hourly_units: {
        time: 'iso8601',
        evapotranspiration_member01: 'mm',
        latent_heat_flux_member01: 'W/m²',
      },
      hourly: {
        time: hourlyTimes(2, '2026-12-28T00:00Z'),
        evapotranspiration_member01: [0, 0],
        latent_heat_flux_member01: [0, 6.9],
      },
    });

    const result = await runToolContract(openmeteoGetEnsembleTool, {
      ...CALL,
      models: ['ncep_gefs025'],
      hourly_variables: ['evapotranspiration', 'latent_heat_flux'],
      forecast_days: 1,
    });

    expect(sentHourly()).toEqual(['evapotranspiration', 'latent_heat_flux']);
    expect((result.structuredContent as { hourly: unknown }).hourly).toEqual([
      {
        time: '2026-12-28T00:00+00:00',
        evapotranspiration_member01: 0,
        latent_heat_flux_member01: 0,
      },
      {
        time: '2026-12-28T01:00+00:00',
        evapotranspiration_member01: null,
        latent_heat_flux_member01: 6.9,
      },
    ]);
  });

  it('stages masked members without the added flux and says why the preview starts late', async () => {
    const time = hourlyTimes(384, '2026-12-28T00:00Z');
    const fluxAt = (row: number) => (row < 12 ? 48.6 : row < 240 ? 0 : null);
    mockGetEnsemble.mockResolvedValue({
      ...KANSAS,
      hourly: {
        ...memberBlock(time, () => 0, 'evapotranspiration'),
        ...memberBlock(time, fluxAt, 'latent_heat_flux'),
      },
    });
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: time.length, tableName: 'spilled_ens_et' },
      previewRows: [],
    });
    mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-ens-et' }) };

    const result = await runToolContract(openmeteoGetEnsembleTool, {
      ...CALL,
      models: ['ncep_gefs025'],
      hourly_variables: ['evapotranspiration'],
      forecast_days: 16,
    });

    const structured = result.structuredContent as unknown as {
      hourly: Record<string, unknown>[];
      member_count: number;
      notice: string;
      truncated: boolean;
    };
    expect(structured.truncated).toBe(true);
    expect(structured.member_count).toBe(31);
    expect(spilledSchemaNames()).toHaveLength(32);
    expect(spilledSchemaNames().some((name) => name.startsWith('latent_heat_flux'))).toBe(false);
    const [{ source }] = mockSpillover.mock.calls[0] as [{ source: Record<string, unknown>[] }];
    expect(source.map((record) => record.evapotranspiration_member31)).toEqual(
      time.map((_, row) => (row >= 12 && row < 240 ? 0 : null)),
    );
    expect(structured.hourly[0]).toHaveProperty('time', '2026-12-28T12:00+00:00');
    expect(structured.notice).toContain(`372 of 7440 hourly evapotranspiration values ${WHY}`);
    expect(structured.notice).toContain(
      'Partial hourly coverage for evapotranspiration: data runs 2026-12-28T00:00+00:00 to 2027-01-06T23:00+00:00, and 144 of 384 rows are null.',
    );
    expect(structured.notice).toContain(
      'The hourly preview starts at 2026-12-28T12:00+00:00: the 12 rows before it hold no model value once evapotranspiration is withheld.',
    );
    expect(structured.notice).not.toContain('model data');
  });

  it('says why the preview starts late with no canvas too, inside the inline ceiling', async () => {
    const time = hourlyTimes(384, '2026-12-28T00:00Z');
    mockGetEnsemble.mockResolvedValue({
      ...KANSAS,
      hourly: {
        ...memberBlock(time, () => 0, 'evapotranspiration'),
        ...memberBlock(time, (row) => (row < 12 ? 48.6 : 0), 'latent_heat_flux'),
      },
    });

    const ctx = createMockContext({ errors: openmeteoGetEnsembleTool.errors });
    const result = await openmeteoGetEnsembleTool.handler(
      openmeteoGetEnsembleTool.input.parse({
        ...CALL,
        models: ['ncep_gefs025'],
        hourly_variables: ['evapotranspiration'],
        forecast_days: 16,
      }),
      ctx,
    );

    expect(result.truncated).toBe(true);
    expect(result.canvas_id).toBeUndefined();
    expect(result.hourly?.[0]).toHaveProperty('time', '2026-12-28T12:00+00:00');
    expect(getEnrichment(ctx).notice).toContain(
      'The hourly preview starts at 2026-12-28T12:00+00:00: the 12 rows before it hold no model value once evapotranspiration is withheld.',
    );
    expect(structuredSize(result, ctx)).toBeLessThanOrEqual(INLINE_CHARS);
  });

  it('describes the withheld values on the notice field', () => {
    expect(openmeteoGetEnsembleTool.enrichment?.notice.description).toContain(
      'evapotranspiration values withheld as null because Open-Meteo reads NCEP models’ latent heat flux with the wrong sign, with how many and what to read instead',
    );
  });

  it('announces condensation-only NCEP members instead of dropping the notice when count === 0 (#151)', async () => {
    // Live capture slice: issue-151/captures/p5-fairbanks-gefs-ensemble.json (64.84, -147.72).
    mockGetEnsemble.mockResolvedValue({
      latitude: 64.75,
      longitude: -147.75,
      generationtime_ms: 0.32,
      utc_offset_seconds: 0,
      timezone: 'GMT',
      timezone_abbreviation: 'GMT',
      elevation: 136,
      hourly_units: {
        time: 'iso8601',
        evapotranspiration: 'mm',
        evapotranspiration_member01: 'mm',
        latent_heat_flux: 'W/m²',
        latent_heat_flux_member01: 'W/m²',
      },
      hourly: {
        time: hourlyTimes(4, '2026-12-29T10:00Z'),
        evapotranspiration: [0, 0, 0, 0],
        evapotranspiration_member01: [0, 0.01, 0.01, 0.01],
        latent_heat_flux: [0, 0, 0, 0],
        latent_heat_flux_member01: [0, -6.9, -6.9, -6.9],
      },
    });

    const result = await runToolContract(openmeteoGetEnsembleTool, {
      latitude: 64.84,
      longitude: -147.72,
      models: ['ncep_gefs025'],
      hourly_variables: ['evapotranspiration'],
      forecast_days: 1,
      timezone: 'GMT',
    });

    const structured = result.structuredContent as unknown as {
      hourly: Record<string, unknown>[];
      hourly_units: Record<string, string>;
      notice: string;
    };
    expect(structured.hourly[1]).toEqual({
      time: '2026-12-29T11:00+00:00',
      evapotranspiration: 0,
      evapotranspiration_member01: 0.01,
    });
    expect(Object.keys(structured.hourly_units)).toEqual([
      'time',
      'evapotranspiration',
      'evapotranspiration_member01',
    ]);
    expect(structured.notice).toBe(
      'Hourly evapotranspiration values above 0 are left in place but can be condensation rather than evaporation: Open-Meteo computes them from latent_heat_flux as if negative meant evaporation, and NCEP models send the opposite sign, so their evaporation comes back as 0 and their condensation as evaporation. Read latent_heat_flux instead (the raw flux: on NCEP models positive is evaporation, and 1 W/m² is 0.00144 mm an hour) or et0_fao_evapotranspiration (for a reference grass surface).',
    );
    expect(renderedText(trailerOf(result))).toBe(structured.notice);
    expect(firstText(result.content)).not.toContain('latent_heat_flux');
  });

  it('never recommends a condensation-only NCEP model as the fallback for an empty sibling model (#151)', async () => {
    mockGetEnsemble.mockResolvedValue({
      ...KANSAS,
      hourly_units: {
        time: 'iso8601',
        evapotranspiration_ncep_gefs025: 'mm',
        latent_heat_flux_ncep_gefs025: 'W/m²',
        evapotranspiration_dwd_icon_global_eps: 'mm',
        latent_heat_flux_dwd_icon_global_eps: 'W/m²',
      },
      hourly: {
        time: hourlyTimes(3, '2026-12-29T10:00Z'),
        evapotranspiration_ncep_gefs025: [0, 0.01, 0],
        latent_heat_flux_ncep_gefs025: [0, -6.9, 0],
        evapotranspiration_dwd_icon_global_eps: [null, null, null],
        latent_heat_flux_dwd_icon_global_eps: [null, null, null],
      },
    });

    const result = await runToolContract(openmeteoGetEnsembleTool, {
      ...CALL,
      models: ['ncep_gefs025', 'dwd_icon_global_eps'],
      hourly_variables: ['evapotranspiration'],
      forecast_days: 1,
    });

    const { notice } = result.structuredContent as unknown as { notice: string };
    expect(notice).not.toContain('Read it from ncep_gefs025');
    expect(notice).toContain(
      'Hourly evapotranspiration values above 0 from ncep_gefs025 are left in place but can be condensation rather than evaporation:',
    );
  });
});

describe('openmeteoGetEnsembleTool ensemble mean models (#156)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCanvasInstance = undefined;
    mockSpillover.mockResolvedValue({ spilled: false, previewRows: [] });
  });

  const MEAN_MODELS = [
    'google_weathernext3_ensemble_mean',
    'ecmwf_ifs025_ensemble_mean',
    'ecmwf_aifs025_ensemble_mean',
    'ncep_gefs025_ensemble_mean',
    'dwd_icon_eps_ensemble_mean_seamless',
  ] as const;

  it('advertises the 5 mean models, hourly suffixes, daily behavior, and threshold-odds boundary across descriptions and recovery', () => {
    const shape = openmeteoGetEnsembleTool.input.shape;
    const invalidVariable = openmeteoGetEnsembleTool.errors?.find(
      (entry) => entry.reason === 'invalid_variable',
    );

    for (const model of MEAN_MODELS) {
      expect(openmeteoGetEnsembleTool.description).toContain(model);
      expect(shape.models.description).toContain(model);
      expect(invalidVariable?.recovery).toContain(model);
    }

    const combined = `${openmeteoGetEnsembleTool.description}\n${shape.hourly_variables.description}\n${shape.daily_variables.description}`;
    expect(combined).toContain('_spread');
    expect(combined).toContain('_p10');
    expect(combined).toContain('_p25');
    expect(combined).toContain('_p50');
    expect(combined).toContain('_p75');
    expect(combined).toContain('_p90');
    expect(combined).toContain('precipitation_spread');
    expect(combined).toMatch(/fahrenheit/i);
    expect(shape.hourly_variables.description).toMatch(/\bK\b/);
    expect(shape.hourly_variables.description).toMatch(/threshold/i);
    expect(shape.daily_variables.description).toMatch(/without suffixes|plain daily/i);
    expect(openmeteoGetEnsembleTool.enrichment?.notice.description).toContain(
      'evapotranspiration values withheld as null because Open-Meteo reads NCEP models’ latent heat flux with the wrong sign, with how many and what to read instead, or left in place with a condensation caveat on named NCEP models',
    );
  });

  it('never offers a mean model from fewerMembersLever on request_too_large', async () => {
    mockGetEnsemble.mockResolvedValue({
      ...MOCK_RESPONSE,
      error: true,
      reason:
        'Your API call requests too much data. Please reduce the number of variables, locations and/or weather models.',
    });

    const meanErr = await wireError(openmeteoGetEnsembleTool, {
      latitude: 47.61,
      longitude: -122.33,
      hourly_variables: ['temperature_2m'],
      models: 'google_weathernext3_ensemble_mean',
      forecast_days: 16,
    });
    expect(meanErr.data?.reason).toBe('request_too_large');
    expect(meanErr.message).not.toContain('fewer members');

    const memberErr = await wireError(openmeteoGetEnsembleTool, {
      latitude: 47.61,
      longitude: -122.33,
      hourly_variables: ['temperature_2m'],
      models: 'ecmwf_ifs025_ensemble',
      forecast_days: 16,
    });
    expect(memberErr.message).toContain('a models value with fewer members');
    for (const model of MEAN_MODELS) {
      expect(memberErr.message).not.toContain(model);
    }
  });

  it('handles WeatherNext 3 hourly mean, _spread, percentiles, omitted member_count, and targeted precipitation_spread notice', async () => {
    // Live capture slice: issue-156/captures/weathernext3-hourly-vars.json
    mockGetEnsemble.mockResolvedValue({
      latitude: 47.600006,
      longitude: -122.35,
      generationtime_ms: 0.41,
      utc_offset_seconds: 0,
      timezone: 'GMT',
      timezone_abbreviation: 'GMT',
      elevation: 72.0,
      hourly_units: {
        time: 'iso8601',
        temperature_2m: '°C',
        temperature_2m_spread: 'K',
        temperature_2m_p10: '°C',
        temperature_2m_p90: '°C',
        precipitation: 'mm',
        precipitation_spread: 'undefined',
        precipitation_p90: 'mm',
      },
      hourly: {
        time: ['2026-12-29T00:00', '2026-12-29T01:00'],
        temperature_2m: [11.1, 10.8],
        temperature_2m_spread: [1.5, 1.2],
        temperature_2m_p10: [9.2, 9.4],
        temperature_2m_p90: [13.1, 12.5],
        precipitation: [0.1, 0.2],
        precipitation_spread: [null, null],
        precipitation_p90: [0.4, 0.5],
      },
    });

    const result = await runToolContract(openmeteoGetEnsembleTool, {
      latitude: 47.61,
      longitude: -122.33,
      hourly_variables: [
        'temperature_2m',
        'temperature_2m_spread',
        'temperature_2m_p10',
        'temperature_2m_p90',
        'precipitation',
        'precipitation_spread',
        'precipitation_p90',
      ],
      models: ['google_weathernext3_ensemble_mean'],
      forecast_days: 1,
      timezone: 'GMT',
    });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as unknown as {
      hourly: Record<string, unknown>[];
      hourly_units: Record<string, string>;
      member_count?: number;
      model: string;
      notice?: string;
    };
    expect(structured.model).toBe('google_weathernext3_ensemble_mean');
    expect(structured.member_count).toBeUndefined();
    expect(structured.hourly[0]).toEqual({
      time: '2026-12-29T00:00+00:00',
      temperature_2m: 11.1,
      temperature_2m_spread: 1.5,
      temperature_2m_p10: 9.2,
      temperature_2m_p90: 13.1,
      precipitation: 0.1,
      precipitation_spread: null,
      precipitation_p90: 0.4,
    });
    expect(structured.hourly_units.temperature_2m_spread).toBe('K');
    // Targeted _spread notice instead of openmeteo_get_air_quality / openmeteo_get_marine.
    expect(structured.notice).toContain(
      'precipitation_spread returned no data — Open-Meteo reported the unit as "undefined", which means google_weathernext3_ensemble_mean does not serve that name.',
    );
    expect(structured.notice).toContain('another ensemble mean model');
    expect(structured.notice).toContain('precipitation_p10');
    expect(structured.notice).not.toContain('openmeteo_get_air_quality');
    expect(structured.notice).not.toContain('openmeteo_get_marine');
    expect(structured.notice).not.toContain('on any member');
    expect(renderedText(trailerOf(result))).toBe(structured.notice);

    const text = firstText(result.content);
    expect(text).toContain('**Model:** google_weathernext3_ensemble_mean\n');
    expect(text).not.toContain('**Members:**');
    expect(text).not.toContain('Members: unknown');
    expect(text).toContain('temperature_2m_spread: K');
  });

  it('keeps temperature_2m_spread in K under temperature_unit: "fahrenheit" (weathernext3-fahrenheit.json)', async () => {
    mockGetEnsemble.mockResolvedValue({
      latitude: 47.600006,
      longitude: -122.35,
      generationtime_ms: 0.08,
      utc_offset_seconds: 0,
      timezone: 'GMT',
      timezone_abbreviation: 'GMT',
      elevation: 72.0,
      hourly_units: {
        time: 'iso8601',
        temperature_2m: '°F',
        temperature_2m_spread: 'K',
        temperature_2m_p10: '°F',
      },
      hourly: {
        time: ['2026-12-29T00:00', '2026-12-29T01:00'],
        temperature_2m: [52.0, 51.4],
        temperature_2m_spread: [1.5, 1.2],
        temperature_2m_p10: [48.6, 48.9],
      },
    });

    const result = await runToolContract(openmeteoGetEnsembleTool, {
      latitude: 47.61,
      longitude: -122.33,
      hourly_variables: ['temperature_2m', 'temperature_2m_spread', 'temperature_2m_p10'],
      models: ['google_weathernext3_ensemble_mean'],
      temperature_unit: 'fahrenheit',
      forecast_days: 1,
      timezone: 'GMT',
    });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as unknown as {
      hourly_units: Record<string, string>;
      member_count?: number;
      notice?: string;
    };
    expect(structured.member_count).toBeUndefined();
    expect(structured.notice).toBeUndefined();
    expect(structured.hourly_units).toEqual({
      time: 'iso8601',
      temperature_2m: '°F',
      temperature_2m_spread: 'K',
      temperature_2m_p10: '°F',
    });
    expect(firstText(result.content)).toContain(
      'temperature_2m: °F | temperature_2m_spread: K | temperature_2m_p10: °F',
    );
  });

  it('serves plain daily variables on a mean model with omitted member_count and forwards suffixed daily names upstream', async () => {
    // Live capture: issue-156/captures/weathernext3-daily-plain.json
    mockGetEnsemble.mockResolvedValue({
      latitude: 47.600006,
      longitude: -122.35,
      generationtime_ms: 0.1,
      utc_offset_seconds: 0,
      timezone: 'GMT',
      timezone_abbreviation: 'GMT',
      elevation: 72.0,
      daily_units: {
        time: 'iso8601',
        temperature_2m_max: '°C',
        temperature_2m_min: '°C',
        precipitation_sum: 'mm',
      },
      daily: {
        time: ['2026-12-29', '2026-12-30'],
        temperature_2m_max: [11.1, 9.1],
        temperature_2m_min: [6.7, 4.8],
        precipitation_sum: [6.2, 8.9],
      },
    });

    const ok = await runToolContract(openmeteoGetEnsembleTool, {
      latitude: 47.61,
      longitude: -122.33,
      daily_variables: ['temperature_2m_max', 'temperature_2m_min', 'precipitation_sum'],
      models: ['google_weathernext3_ensemble_mean'],
      forecast_days: 2,
      timezone: 'GMT',
    });

    expect(ok.isError).toBeFalsy();
    expect((ok.structuredContent as { member_count?: number }).member_count).toBeUndefined();
    expect((ok.structuredContent as { notice?: string }).notice).toBeUndefined();
    expect(firstText(ok.content)).not.toContain('**Members:**');

    // Live capture: issue-156/captures/weathernext3-daily-p10.json
    mockGetEnsemble.mockResolvedValue({
      error: true,
      reason:
        'Invalid value: Cannot initialize ForecastVariableDaily from invalid String value temperature_2m_p10',
    });

    const err = await wireError(openmeteoGetEnsembleTool, {
      latitude: 47.61,
      longitude: -122.33,
      daily_variables: ['temperature_2m_p10'],
      models: ['google_weathernext3_ensemble_mean'],
    });
    expect(err.data?.reason).toBe('invalid_variable');
    expect(err.message).toContain('temperature_2m_p10');
    expect(err.data?.recovery?.hint).toContain('google_weathernext3_ensemble_mean');
  });

  it('points unserved _p10/_p90 on a non-WeatherNext-3 mean model at google_weathernext3_ensemble_mean', async () => {
    // Live capture slice: issue-156/captures/ecmwf-mean-hourly-daily.json
    mockGetEnsemble.mockResolvedValue({
      latitude: 47.5,
      longitude: -122.25,
      generationtime_ms: 0.16,
      utc_offset_seconds: 0,
      timezone: 'GMT',
      timezone_abbreviation: 'GMT',
      elevation: 72.0,
      hourly_units: {
        time: 'iso8601',
        temperature_2m: '°C',
        temperature_2m_spread: 'K',
        temperature_2m_p10: 'undefined',
        temperature_2m_p90: 'undefined',
      },
      hourly: {
        time: ['2026-12-29T00:00'],
        temperature_2m: [9.7],
        temperature_2m_spread: [0.8],
        temperature_2m_p10: [null],
        temperature_2m_p90: [null],
      },
    });

    const result = await runToolContract(openmeteoGetEnsembleTool, {
      latitude: 47.61,
      longitude: -122.33,
      hourly_variables: [
        'temperature_2m',
        'temperature_2m_spread',
        'temperature_2m_p10',
        'temperature_2m_p90',
      ],
      models: ['ecmwf_ifs025_ensemble_mean'],
      forecast_days: 1,
      timezone: 'GMT',
    });

    const notice = String((result.structuredContent as { notice?: string }).notice);
    expect(notice).toContain(
      'temperature_2m_p10, temperature_2m_p90 returned no data — Open-Meteo reported the unit as "undefined", which means ecmwf_ifs025_ensemble_mean does not serve those names.',
    );
    expect(notice).toContain('google_weathernext3_ensemble_mean');
    expect(notice).not.toContain('openmeteo_get_air_quality');
    expect(notice).not.toContain('openmeteo_get_marine');
    expect(renderedText(trailerOf(result))).toBe(notice);
  });

  it('does not loop back to google_weathernext3_ensemble_mean when WeatherNext 3 itself lacks a percentile variable', async () => {
    mockGetEnsemble.mockResolvedValue({
      ...MOCK_RESPONSE,
      utc_offset_seconds: 0,
      timezone: 'GMT',
      hourly_units: { time: 'iso8601', temperature_2m: '°C', uv_index_p10: 'undefined' },
      hourly: { time: ['2026-12-29T00:00'], temperature_2m: [11.1], uv_index_p10: [null] },
    });

    const result = await runToolContract(openmeteoGetEnsembleTool, {
      latitude: 47.61,
      longitude: -122.33,
      hourly_variables: ['temperature_2m', 'uv_index_p10'],
      models: ['google_weathernext3_ensemble_mean'],
      forecast_days: 1,
      timezone: 'GMT',
    });

    const notice = String((result.structuredContent as { notice?: string }).notice);
    expect(notice).toContain('Drop uv_index_p10');
    expect(notice).not.toContain('Request uv_index_p10 from google_weathernext3_ensemble_mean');
    expect(notice).not.toContain('openmeteo_get_air_quality');
  });

  it('routes _spread on a member model to an ensemble mean model while keeping pm2_5 on its endpoint tool', async () => {
    mockGetEnsemble.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly_units: {
        time: 'iso8601',
        temperature_2m_member01: '°C',
        temperature_2m_spread_member01: 'undefined',
        pm2_5_member01: 'undefined',
      },
      hourly: {
        time: ['2026-06-03T00:00'],
        temperature_2m_member01: [14.2],
        temperature_2m_spread_member01: [null],
        pm2_5_member01: [null],
      },
    });

    const result = await runToolContract(openmeteoGetEnsembleTool, {
      latitude: 47.61,
      longitude: -122.33,
      hourly_variables: ['temperature_2m', 'temperature_2m_spread', 'pm2_5'],
      models: ['ecmwf_ifs025_ensemble'],
      forecast_days: 1,
    });

    const notice = String((result.structuredContent as { notice?: string }).notice);
    expect(notice).toContain('Request temperature_2m_spread from an ensemble mean model');
    expect(notice).toContain('Request pm2_5 from the tool that serves that kind of variable');
    expect(notice).toContain('openmeteo_get_air_quality');
  });

  it('reports memberless multi-mean-model calls cleanly and points precipitation_spread at the serving mean models', async () => {
    // Live capture slice: issue-156/captures/ensemble-5-mean-models.json
    mockGetEnsemble.mockResolvedValue({
      latitude: 47.600006,
      longitude: -122.35,
      generationtime_ms: 0.4,
      utc_offset_seconds: 0,
      timezone: 'GMT',
      timezone_abbreviation: 'GMT',
      elevation: 72.0,
      hourly_units: {
        time: 'iso8601',
        precipitation_spread_google_weathernext3_ensemble_mean: 'undefined',
        precipitation_spread_ecmwf_ifs025_ensemble_mean: 'mm',
      },
      hourly: {
        time: ['2026-12-29T00:00'],
        precipitation_spread_google_weathernext3_ensemble_mean: [null],
        precipitation_spread_ecmwf_ifs025_ensemble_mean: [0.07],
      },
    });

    const result = await runToolContract(openmeteoGetEnsembleTool, {
      latitude: 47.61,
      longitude: -122.33,
      hourly_variables: ['precipitation_spread'],
      models: ['google_weathernext3_ensemble_mean', 'ecmwf_ifs025_ensemble_mean'],
      forecast_days: 1,
      timezone: 'GMT',
    });

    const structured = result.structuredContent as unknown as {
      member_count?: number;
      notice?: string;
    };
    expect(structured.member_count).toBeUndefined();
    expect(structured.notice).toContain(
      'No column in this response carries individual members, so there is no member_count.',
    );
    expect(structured.notice).toContain(
      'Read precipitation_spread from ecmwf_ifs025_ensemble_mean.',
    );
    expect(structured.notice).not.toContain('openmeteo_get_air_quality');
    const text = firstText(result.content);
    expect(text).toContain(
      '**Models:** google_weathernext3_ensemble_mean,ecmwf_ifs025_ensemble_mean\n',
    );
    expect(text).not.toContain('**Members:**');
  });

  it('mixes a mean model with a member model: sums only perturbed members and routes suffixes to WeatherNext 3', async () => {
    // Live capture slice: issue-156/captures/ensemble-mixed-mean-member.json
    mockGetEnsemble.mockResolvedValue({
      latitude: 47.600006,
      longitude: -122.35,
      generationtime_ms: 0.83,
      utc_offset_seconds: 0,
      timezone: 'GMT',
      timezone_abbreviation: 'GMT',
      elevation: 72.0,
      hourly_units: {
        time: 'iso8601',
        temperature_2m_google_weathernext3_ensemble_mean: '°C',
        temperature_2m_spread_google_weathernext3_ensemble_mean: 'K',
        temperature_2m_p10_google_weathernext3_ensemble_mean: '°C',
        temperature_2m_ecmwf_ifs025_ensemble: '°C',
        temperature_2m_member01_ecmwf_ifs025_ensemble: '°C',
        temperature_2m_member02_ecmwf_ifs025_ensemble: '°C',
        temperature_2m_spread_ecmwf_ifs025_ensemble: 'undefined',
        temperature_2m_spread_member01_ecmwf_ifs025_ensemble: 'undefined',
        temperature_2m_spread_member02_ecmwf_ifs025_ensemble: 'undefined',
        temperature_2m_p10_ecmwf_ifs025_ensemble: 'undefined',
        temperature_2m_p10_member01_ecmwf_ifs025_ensemble: 'undefined',
        temperature_2m_p10_member02_ecmwf_ifs025_ensemble: 'undefined',
      },
      hourly: {
        time: ['2026-12-29T00:00'],
        temperature_2m_google_weathernext3_ensemble_mean: [11.1],
        temperature_2m_spread_google_weathernext3_ensemble_mean: [1.5],
        temperature_2m_p10_google_weathernext3_ensemble_mean: [9.2],
        temperature_2m_ecmwf_ifs025_ensemble: [10.4],
        temperature_2m_member01_ecmwf_ifs025_ensemble: [9.1],
        temperature_2m_member02_ecmwf_ifs025_ensemble: [9.7],
        temperature_2m_spread_ecmwf_ifs025_ensemble: [null],
        temperature_2m_spread_member01_ecmwf_ifs025_ensemble: [null],
        temperature_2m_spread_member02_ecmwf_ifs025_ensemble: [null],
        temperature_2m_p10_ecmwf_ifs025_ensemble: [null],
        temperature_2m_p10_member01_ecmwf_ifs025_ensemble: [null],
        temperature_2m_p10_member02_ecmwf_ifs025_ensemble: [null],
      },
    });

    const result = await runToolContract(openmeteoGetEnsembleTool, {
      latitude: 47.61,
      longitude: -122.33,
      hourly_variables: ['temperature_2m', 'temperature_2m_spread', 'temperature_2m_p10'],
      models: ['google_weathernext3_ensemble_mean', 'ecmwf_ifs025_ensemble'],
      forecast_days: 1,
      timezone: 'GMT',
    });

    const structured = result.structuredContent as unknown as {
      member_count?: number;
      notice?: string;
    };
    expect(structured.member_count).toBe(2);
    expect(structured.notice).toContain(
      'Members per model, control runs not counted: google_weathernext3_ensemble_mean 0, ecmwf_ifs025_ensemble 2; member_count is their sum.',
    );
    expect(structured.notice).toContain(
      'Read temperature_2m_spread from google_weathernext3_ensemble_mean.',
    );
    expect(structured.notice).toContain(
      'Read temperature_2m_p10 from google_weathernext3_ensemble_mean.',
    );
    expect(firstText(result.content)).toContain(
      '**Models:** google_weathernext3_ensemble_mean,ecmwf_ifs025_ensemble | **Members:** 2',
    );
  });

  it('never emits the forecast redirect when openmeteo_get_ensemble itself receives all-null mean data', async () => {
    mockGetEnsemble.mockResolvedValue({
      latitude: 47.6,
      longitude: -122.35,
      generationtime_ms: 0.1,
      utc_offset_seconds: 0,
      timezone: 'GMT',
      timezone_abbreviation: 'GMT',
      elevation: 72.0,
      hourly_units: { time: 'iso8601', temperature_2m: '°C' },
      hourly: { time: ['2026-12-29T00:00', '2026-12-29T01:00'], temperature_2m: [null, null] },
    });

    const result = await runToolContract(openmeteoGetEnsembleTool, {
      latitude: 47.61,
      longitude: -122.33,
      hourly_variables: ['temperature_2m'],
      models: ['google_weathernext3_ensemble_mean'],
      forecast_days: 1,
      timezone: 'GMT',
    });

    const notice = String((result.structuredContent as { notice?: string }).notice);
    expect(notice).toContain('No hourly data for temperature_2m');
    expect(notice).not.toContain('openmeteo_get_ensemble');
  });

  it('masks wrong-sign evapotranspiration on ncep_gefs025_ensemble_mean (ensemble-mean-evapotranspiration.json)', async () => {
    mockGetEnsemble.mockResolvedValue({
      latitude: 47.5,
      longitude: -122.25,
      generationtime_ms: 0.07,
      utc_offset_seconds: 0,
      timezone: 'GMT',
      timezone_abbreviation: 'GMT',
      elevation: 72.0,
      hourly_units: {
        time: 'iso8601',
        evapotranspiration: 'mm',
        latent_heat_flux: 'W/m²',
      },
      hourly: {
        time: ['2026-12-29T00:00', '2026-12-29T01:00'],
        evapotranspiration: [0.0, 0.0],
        latent_heat_flux: [27.8, 20.8],
      },
    });

    const result = await runToolContract(openmeteoGetEnsembleTool, {
      latitude: 47.61,
      longitude: -122.33,
      hourly_variables: ['evapotranspiration'],
      models: ['ncep_gefs025_ensemble_mean'],
      forecast_days: 1,
      timezone: 'GMT',
    });

    const structured = result.structuredContent as unknown as {
      hourly: Record<string, unknown>[];
      notice?: string;
    };
    expect(structured.hourly).toEqual([
      { time: '2026-12-29T00:00+00:00', evapotranspiration: null },
      { time: '2026-12-29T01:00+00:00', evapotranspiration: null },
    ]);
    expect(structured.notice).toContain('2 of 2 hourly evapotranspiration values');
    expect(structured.notice).toContain('latent_heat_flux');
  });
});

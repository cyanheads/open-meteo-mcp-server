/**
 * @fileoverview Tests for openmeteo_get_climate tool.
 * @module tests/tools/get-climate.tool.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openmeteoGetClimateTool } from '@/mcp-server/tools/definitions/get-climate.tool.js';
import { CLIMATE_MODELS } from '@/mcp-server/tools/model-catalog.js';
import { INLINE_CHARS } from '@/mcp-server/tools/spill-utils.js';
import { firstText } from '../helpers/content.js';
import { rowBudgetFor, structuredSize } from '../helpers/inline-surface.js';
import { expectNoCanvasDisclosureOnce } from '../helpers/no-canvas.js';
import { wireError } from '../helpers/wire-error.js';

const mockGetClimate = vi.fn();
const mockSpillover = vi.fn();

vi.mock('@/services/open-meteo/open-meteo-service.js', () => ({
  getOpenMeteoService: () => ({ getClimate: mockGetClimate }),
}));

// Mock the canvas spillover helper — allows per-test control over spill behaviour.
// The real inferSchemaFromRows backs deriveSpillSchema, so the schema the handler
// hands to spillover() is genuinely derived, not stubbed.
vi.mock('@cyanheads/mcp-ts-core/canvas', async (importActual) => ({
  ...(await importActual<typeof import('@cyanheads/mcp-ts-core/canvas')>()),
  spillover: (...args: unknown[]) => mockSpillover(...args),
}));

// Canvas mock — returns undefined by default; individual tests can override
let mockCanvasInstance: unknown;

vi.mock('@/services/canvas-accessor.js', () => ({
  getCanvas: () => mockCanvasInstance,
}));

/** Column type by name from the schema the handler handed to spillover(). */
const spilledSchemaType = (name: string): string | undefined => {
  const [opts] = mockSpillover.mock.calls[0] as [{ schema?: { name: string; type: string }[] }];
  return opts.schema?.find((c) => c.name === name)?.type;
};

/** `count` consecutive ISO dates from `from`. */
const dailyDates = (count: number, from = '2049-01-01'): string[] =>
  Array.from({ length: count }, (_, i) => {
    const d = new Date(from);
    d.setDate(d.getDate() + i);
    return d.toISOString().slice(0, 10);
  });

/** All seven CMIP6 models, the widest fan-out the tool accepts. */
const ALL_MODELS = [
  'CMCC_CM2_VHR4',
  'FGOALS_f3_H',
  'HiRAM_SIT_HR',
  'MRI_AGCM3_2_S',
  'EC_Earth3P_HR',
  'MPI_ESM1_2_XR',
  'NICAM16_8S',
];

/** A per-model suffixed daily block — one column per model, as the live API returns. */
const modelBlock = (
  time: string[],
  valueAt: (row: number, model: number) => number | null,
  variable = 'temperature_2m_max',
): Record<string, (number | null)[] | string[]> => {
  const block: Record<string, (number | null)[] | string[]> = { time };
  ALL_MODELS.forEach((model, m) => {
    block[`${variable}_${model}`] = time.map((_, row) => valueAt(row, m));
  });
  return block;
};

/**
 * Live multi-model response shape (2049-01-01…05, models=CMCC_CM2_VHR4,MRI_AGCM3_2_S,
 * daily=temperature_2m_max): each variable appears once per model with the model
 * name as column suffix, in both the daily block and daily_units.
 */
const MOCK_MULTI_MODEL_RESPONSE = {
  latitude: 47.600006,
  longitude: -122.3,
  generationtime_ms: 148.4,
  utc_offset_seconds: 0,
  timezone: 'GMT',
  timezone_abbreviation: 'GMT',
  elevation: 17.0,
  daily_units: {
    time: 'iso8601',
    temperature_2m_max_CMCC_CM2_VHR4: '°C',
    temperature_2m_max_MRI_AGCM3_2_S: '°C',
  },
  daily: {
    time: ['2049-01-01', '2049-01-02', '2049-01-03', '2049-01-04', '2049-01-05'],
    temperature_2m_max_CMCC_CM2_VHR4: [10.1, 8.9, 14.1, 14.5, 10.2],
    temperature_2m_max_MRI_AGCM3_2_S: [5.3, 10.8, 11.1, 13.7, 14.8],
  },
};

/**
 * Live single-model response shape: no model suffix on columns. Includes a
 * sparse column — CMCC_CM2_VHR4 does not carry shortwave_radiation_sum, so
 * upstream returns null for every entry.
 */
const MOCK_SINGLE_MODEL_RESPONSE = {
  latitude: 47.600006,
  longitude: -122.3,
  generationtime_ms: 340.8,
  utc_offset_seconds: 0,
  timezone: 'GMT',
  timezone_abbreviation: 'GMT',
  elevation: 17.0,
  daily_units: {
    time: 'iso8601',
    temperature_2m_max: '°C',
    precipitation_sum: 'mm',
    shortwave_radiation_sum: 'MJ/m²',
  },
  daily: {
    time: ['2049-01-01', '2049-01-02'],
    temperature_2m_max: [10.1, 8.9],
    precipitation_sum: [18.63, 6.56],
    shortwave_radiation_sum: [null, null],
  },
};

/**
 * Live response for Phoenix (33.45, -112.07), 2040-07-01…03, daily=temperature_2m_max —
 * byte for byte the body upstream returns with models omitted and with
 * models=MRI_AGCM3_2_S, apart from generationtime_ms.
 */
const PHOENIX_2040_RESPONSE = {
  latitude: 33.5,
  longitude: -112.1,
  generationtime_ms: 0.0751,
  utc_offset_seconds: -25200,
  timezone: 'America/Phoenix',
  timezone_abbreviation: 'GMT-7',
  elevation: 335.0,
  daily_units: { time: 'iso8601', temperature_2m_max: '°C' },
  daily: {
    time: ['2040-07-01', '2040-07-02', '2040-07-03'],
    temperature_2m_max: [46.2, 44.7, 41.2],
  },
};

describe('openmeteoGetClimateTool', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCanvasInstance = undefined; // reset canvas to disabled state
    // Default spillover mock: fit result (no spill) — overridden per test
    mockSpillover.mockResolvedValue({
      spilled: false,
      previewRows: [],
    });
  });

  it('reshapes multi-model data into per-date records with per-model suffixed columns', async () => {
    mockGetClimate.mockResolvedValue(MOCK_MULTI_MODEL_RESPONSE);
    const ctx = createMockContext({ errors: openmeteoGetClimateTool.errors });
    const input = openmeteoGetClimateTool.input.parse({
      latitude: 47.6,
      longitude: -122.33,
      start_date: '2049-01-01',
      end_date: '2049-01-05',
      daily_variables: ['temperature_2m_max'],
      models: ['CMCC_CM2_VHR4', 'MRI_AGCM3_2_S'],
    });
    const result = await openmeteoGetClimateTool.handler(input, ctx);

    expect(result.daily).toHaveLength(5);
    // Exact position check — one column per model at each date
    expect(result.daily[0]).toEqual({
      time: '2049-01-01',
      temperature_2m_max_CMCC_CM2_VHR4: 10.1,
      temperature_2m_max_MRI_AGCM3_2_S: 5.3,
    });
    expect(result.daily[4]).toEqual({
      time: '2049-01-05',
      temperature_2m_max_CMCC_CM2_VHR4: 10.2,
      temperature_2m_max_MRI_AGCM3_2_S: 14.8,
    });
    expect(result.models).toEqual(['CMCC_CM2_VHR4', 'MRI_AGCM3_2_S']);
    expect(result.daily_units).toEqual({
      time: 'iso8601',
      temperature_2m_max_CMCC_CM2_VHR4: '°C',
      temperature_2m_max_MRI_AGCM3_2_S: '°C',
    });
    expect(result.date_range).toEqual({ start: '2049-01-01', end: '2049-01-05' });
    expect(result.record_count).toBe(5);
    expect(result.truncated).toBe(false);
    expect(result.canvas_id).toBeUndefined();
  });

  it('returns unsuffixed columns and preserves upstream nulls for a single model', async () => {
    mockGetClimate.mockResolvedValue(MOCK_SINGLE_MODEL_RESPONSE);
    const ctx = createMockContext({ errors: openmeteoGetClimateTool.errors });
    const input = openmeteoGetClimateTool.input.parse({
      latitude: 47.6,
      longitude: -122.33,
      start_date: '2049-01-01',
      end_date: '2049-01-02',
      daily_variables: ['temperature_2m_max', 'precipitation_sum', 'shortwave_radiation_sum'],
      models: ['CMCC_CM2_VHR4'],
    });
    const result = await openmeteoGetClimateTool.handler(input, ctx);

    expect(result.daily[0]).toEqual({
      time: '2049-01-01',
      temperature_2m_max: 10.1,
      precipitation_sum: 18.63,
      shortwave_radiation_sum: null, // model does not carry this variable — stays null
    });
    expect(result.models).toEqual(['CMCC_CM2_VHR4']);
  });

  it('sends MRI_AGCM3_2_S when models is omitted and echoes it, with the rows unchanged', async () => {
    mockGetClimate.mockResolvedValue(PHOENIX_2040_RESPONSE);
    const ctx = createMockContext({ errors: openmeteoGetClimateTool.errors });
    const input = openmeteoGetClimateTool.input.parse({
      latitude: 33.45,
      longitude: -112.07,
      start_date: '2040-07-01',
      end_date: '2040-07-03',
      daily_variables: ['temperature_2m_max'],
    });
    const result = await openmeteoGetClimateTool.handler(input, ctx);

    const params = mockGetClimate.mock.calls[0]?.[2] as { models?: string[] };
    expect(params.models).toEqual(['MRI_AGCM3_2_S']);
    expect(result.models).toEqual(['MRI_AGCM3_2_S']);
    // One model keeps plain names: the rows and units are the response's own.
    expect(result.daily).toEqual([
      { time: '2040-07-01', temperature_2m_max: 46.2 },
      { time: '2040-07-02', temperature_2m_max: 44.7 },
      { time: '2040-07-03', temperature_2m_max: 41.2 },
    ]);
    expect(result.daily_units).toEqual({ time: 'iso8601', temperature_2m_max: '°C' });
  });

  it('names MRI_AGCM3_2_S on both surfaces of an omitted-models call', async () => {
    mockGetClimate.mockResolvedValue(PHOENIX_2040_RESPONSE);
    const result = await runToolContract(openmeteoGetClimateTool, {
      latitude: 33.45,
      longitude: -112.07,
      start_date: '2040-07-01',
      end_date: '2040-07-03',
      daily_variables: ['temperature_2m_max'],
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ models: ['MRI_AGCM3_2_S'] });
    expect(firstText(result.content)).toContain('**Models:** MRI_AGCM3_2_S');
    expect(firstText(result.content)).not.toContain('API default');
  });

  it('names MRI_AGCM3_2_S on both surfaces of an omitted-models call that spills, columns unsuffixed', async () => {
    const days = 2000;
    const time = dailyDates(days, '2045-01-01');
    mockGetClimate.mockResolvedValue({
      ...PHOENIX_2040_RESPONSE,
      daily: { time, temperature_2m_max: time.map((_, i) => 30 + (i % 15) + 0.5) },
    });
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: days, tableName: 'spilled_cl103' },
      previewRows: [],
    });
    mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-cl-103' }) };

    const result = await runToolContract(openmeteoGetClimateTool, {
      latitude: 33.45,
      longitude: -112.07,
      start_date: '2045-01-01',
      end_date: '2050-06-23',
      daily_variables: ['temperature_2m_max'],
    });

    expect(result.structuredContent).toMatchObject({
      models: ['MRI_AGCM3_2_S'],
      truncated: true,
      canvas_id: 'canvas-cl-103',
    });
    expect(firstText(result.content)).toContain('**Models:** MRI_AGCM3_2_S');
    const [opts] = mockSpillover.mock.calls[0] as [{ schema?: { name: string }[] }];
    expect(opts.schema?.map((c) => c.name)).toEqual(['time', 'temperature_2m_max']);
    expect(spilledSchemaType('temperature_2m_max')).toBe('DOUBLE');
  });

  it('names MRI_AGCM3_2_S on both surfaces of an omitted-models call bounded without a canvas', async () => {
    const time = dailyDates(2000, '2045-01-01');
    mockGetClimate.mockResolvedValue({
      ...PHOENIX_2040_RESPONSE,
      daily: { time, temperature_2m_max: time.map((_, i) => 30 + (i % 15) + 0.5) },
    });
    mockCanvasInstance = undefined; // CANVAS_PROVIDER_TYPE=none

    const result = await runToolContract(openmeteoGetClimateTool, {
      latitude: 33.45,
      longitude: -112.07,
      start_date: '2045-01-01',
      end_date: '2050-06-23',
      daily_variables: ['temperature_2m_max'],
    });

    expect(result.structuredContent).toMatchObject({
      models: ['MRI_AGCM3_2_S'],
      truncated: true,
      record_count: 2000,
    });
    expect(firstText(result.content)).toContain('**Models:** MRI_AGCM3_2_S');
  });

  it('names the omitted-models default on every description, never "API default"', () => {
    const advertised = openmeteoGetClimateTool.input['~standard'].jsonSchema.input({
      target: 'draft-2020-12',
    }) as { properties: Record<string, { description?: string }> };
    const outputDescription = openmeteoGetClimateTool.output.shape.models.description ?? '';

    expect(advertised.properties.models?.description).toMatch(/Omit[^.]*MRI_AGCM3_2_S/);
    expect(outputDescription).toContain('["MRI_AGCM3_2_S"] when models was omitted or blank');
    const surfaces = JSON.stringify([
      openmeteoGetClimateTool.description,
      advertised,
      outputDescription,
    ]);
    expect(surfaces).not.toMatch(/API default|provenance/);
  });

  it.each([
    { models: [' CMCC_CM2_VHR4 ', ''], echoed: ['CMCC_CM2_VHR4'] },
    { models: [''], echoed: ['MRI_AGCM3_2_S'] },
  ])('sends and echoes models $models as $echoed (#62)', async ({ models, echoed }) => {
    mockGetClimate.mockResolvedValue(MOCK_SINGLE_MODEL_RESPONSE);
    const ctx = createMockContext({ errors: openmeteoGetClimateTool.errors });
    const input = openmeteoGetClimateTool.input.parse({
      latitude: 47.6,
      longitude: -122.33,
      start_date: '2049-01-01',
      end_date: '2049-01-02',
      daily_variables: [' temperature_2m_max'],
      models,
    });
    const result = await openmeteoGetClimateTool.handler(input, ctx);

    const params = mockGetClimate.mock.calls[0]?.[2] as { daily?: string[]; models?: string[] };
    expect(params.daily).toEqual(['temperature_2m_max']);
    expect(params.models).toEqual(echoed);
    expect(openmeteoGetClimateTool.output.parse(result).models).toEqual(echoed);
  });

  it('throws date_order_invalid with correct reason when end before start', async () => {
    const ctx = createMockContext({ errors: openmeteoGetClimateTool.errors });
    const input = openmeteoGetClimateTool.input.parse({
      latitude: 47.6,
      longitude: -122.33,
      start_date: '2049-06-01',
      end_date: '2049-01-01',
      daily_variables: ['temperature_2m_max'],
    });
    await expect(openmeteoGetClimateTool.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'date_order_invalid' },
    });
  });

  it('throws date_out_of_range with correct reason when start_date before 1950', async () => {
    const input = openmeteoGetClimateTool.input.parse({
      latitude: 47.6,
      longitude: -122.33,
      start_date: '1949-12-31',
      end_date: '1950-01-05',
      daily_variables: ['temperature_2m_max'],
    });
    await expect(wireError(openmeteoGetClimateTool, input)).resolves.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'date_out_of_range',
        recovery: { hint: expect.stringContaining('1950-01-01') },
      },
    });
  });

  it('throws date_out_of_range with correct reason when end_date after 2050', async () => {
    const ctx = createMockContext({ errors: openmeteoGetClimateTool.errors });
    const input = openmeteoGetClimateTool.input.parse({
      latitude: 47.6,
      longitude: -122.33,
      start_date: '2050-12-01',
      end_date: '2051-01-01',
      daily_variables: ['temperature_2m_max'],
    });
    await expect(openmeteoGetClimateTool.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'date_out_of_range' },
    });
  });

  it('throws no_variables_requested (reason + recovery hint) when daily_variables is empty', async () => {
    // Schema now accepts [] (optional, .min(1) dropped), so the input parses and the
    // declared recovery fires instead of a generic Zod rejection — no bypass needed.
    const input = openmeteoGetClimateTool.input.parse({
      latitude: 47.6,
      longitude: -122.33,
      start_date: '2049-01-01',
      end_date: '2049-01-02',
      daily_variables: [],
    });
    await expect(wireError(openmeteoGetClimateTool, input)).resolves.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'no_variables_requested',
        recovery: { hint: expect.stringContaining('daily_variables') },
      },
    });
  });

  it('throws no_variables_requested when daily_variables is omitted entirely', async () => {
    const ctx = createMockContext({ errors: openmeteoGetClimateTool.errors });
    const input = openmeteoGetClimateTool.input.parse({
      latitude: 47.6,
      longitude: -122.33,
      start_date: '2049-01-01',
      end_date: '2049-01-02',
    });
    await expect(openmeteoGetClimateTool.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'no_variables_requested' },
    });
  });

  // --- timezone (#38, #115, #131) --------------------------------------------

  it('treats an empty timezone as the tool default ("GMT") (#115, #131)', async () => {
    mockGetClimate.mockResolvedValue(MOCK_SINGLE_MODEL_RESPONSE);
    const ctxEmpty = createMockContext({ errors: openmeteoGetClimateTool.errors });
    const ctxOmitted = createMockContext({ errors: openmeteoGetClimateTool.errors });
    const withEmpty = openmeteoGetClimateTool.input.parse({
      latitude: 47.6,
      longitude: -122.33,
      start_date: '2049-01-01',
      end_date: '2049-01-02',
      daily_variables: ['temperature_2m_max'],
      timezone: '',
    });
    const withOmitted = openmeteoGetClimateTool.input.parse({
      latitude: 47.6,
      longitude: -122.33,
      start_date: '2049-01-01',
      end_date: '2049-01-02',
      daily_variables: ['temperature_2m_max'],
    });
    await openmeteoGetClimateTool.handler(withEmpty, ctxEmpty);
    await openmeteoGetClimateTool.handler(withOmitted, ctxOmitted);
    expect(mockGetClimate).toHaveBeenCalledTimes(2);
    expect(mockGetClimate.mock.calls[0]?.slice(0, 3)).toEqual(
      mockGetClimate.mock.calls[1]?.slice(0, 3),
    );
    expect(mockGetClimate.mock.calls[0]?.[2]).toMatchObject({ timezone: 'GMT' });
  });

  it.each([' ', '   ', '\t'])(
    'rejects a whitespace-only timezone %j before the network call and names GMT default (#38, #115, #131)',
    async (timezone) => {
      const input = openmeteoGetClimateTool.input.parse({
        latitude: 47.6,
        longitude: -122.33,
        start_date: '2049-01-01',
        end_date: '2049-01-02',
        daily_variables: ['temperature_2m_max'],
        timezone,
      });
      const error = await wireError(openmeteoGetClimateTool, input);
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        message: expect.stringContaining('timezone contained only whitespace'),
        data: {
          reason: 'invalid_timezone',
          recovery: { hint: expect.stringContaining('"GMT" default') },
        },
      });
      expect(error.message).toContain('"GMT"');
      expect(error.message).not.toContain('"auto"');
      expect(mockGetClimate).not.toHaveBeenCalled();
    },
  );

  it('reclassifies the upstream Invalid timezone envelope away from invalid_variable and names GMT default (#38, #115)', async () => {
    // Live upstream shape for an unknown zone: HTTP 400, {"reason":"Invalid timezone","error":true}.
    mockGetClimate.mockResolvedValue({
      ...MOCK_SINGLE_MODEL_RESPONSE,
      error: true,
      reason: 'Invalid timezone',
    });
    const input = openmeteoGetClimateTool.input.parse({
      latitude: 47.6,
      longitude: -122.33,
      start_date: '2049-01-01',
      end_date: '2049-01-02',
      daily_variables: ['temperature_2m_max'],
      timezone: 'Mars/Olympus',
    });
    const error = await wireError(openmeteoGetClimateTool, input);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: expect.stringContaining('Open-Meteo rejected the requested timezone'),
      data: {
        reason: 'invalid_timezone',
        recovery: { hint: expect.stringContaining('"GMT" default') },
      },
    });
    expect(error.message).toContain('Use "GMT"');
    expect(error.message).not.toContain('Use "auto"');
  });

  it('defaults an omitted timezone to GMT (#115)', async () => {
    mockGetClimate.mockResolvedValue(MOCK_SINGLE_MODEL_RESPONSE);
    const ctx = createMockContext({ errors: openmeteoGetClimateTool.errors });
    const input = openmeteoGetClimateTool.input.parse({
      latitude: 47.6,
      longitude: -122.33,
      start_date: '2049-01-01',
      end_date: '2049-01-02',
      daily_variables: ['temperature_2m_max'],
    });
    await openmeteoGetClimateTool.handler(input, ctx);
    expect(mockGetClimate).toHaveBeenCalledWith(
      47.6,
      -122.33,
      expect.objectContaining({ timezone: 'GMT' }),
      ctx,
    );
  });

  it('emits the positive-offset daily date shift notice on both surfaces when utc_offset_seconds > 0 (#115)', async () => {
    // Verbatim live captures from /v1/climate at Paris (48.86, 2.35, 2040-07-01..04).
    const positiveCases = [
      {
        requestedTimezone: 'auto',
        response: {
          latitude: 48.90001,
          longitude: 2.4000092,
          generationtime_ms: 0.2,
          utc_offset_seconds: 3600,
          timezone: 'Europe/Paris',
          timezone_abbreviation: 'GMT+1',
          elevation: 50,
          daily_units: { time: 'iso8601', temperature_2m_max: '°C' },
          daily: {
            time: ['2040-07-01', '2040-07-02', '2040-07-03', '2040-07-04'],
            temperature_2m_max: [23.6, 21.8, 21.1, 20.2],
          },
        },
      },
      {
        requestedTimezone: 'Etc/GMT-1',
        response: {
          latitude: 48.90001,
          longitude: 2.4000092,
          generationtime_ms: 0.13,
          utc_offset_seconds: 3600,
          timezone: 'Etc/GMT-1',
          timezone_abbreviation: 'GMT+1',
          elevation: 50,
          daily_units: { time: 'iso8601', temperature_2m_max: '°C' },
          daily: {
            time: ['2040-07-01', '2040-07-02', '2040-07-03', '2040-07-04'],
            temperature_2m_max: [23.6, 21.8, 21.1, 20.2],
          },
        },
      },
    ];

    for (const { requestedTimezone, response } of positiveCases) {
      mockGetClimate.mockResolvedValue(response);
      const result = await runToolContract(openmeteoGetClimateTool, {
        latitude: 48.86,
        longitude: 2.35,
        start_date: '2040-07-01',
        end_date: '2040-07-04',
        daily_variables: ['temperature_2m_max'],
        timezone: requestedTimezone,
      });

      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as { timezone: string; notice?: string };
      expect(structured.timezone).toBe(response.timezone);
      expect(structured.notice).toContain(response.timezone);
      expect(structured.notice).toContain('UTC+01:00');
      expect(structured.notice).toContain('one day after its model date');
      expect(structured.notice).toContain('timezone: "GMT"');
      const allText = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
      expect(allText).toContain('one day after its model date');
      expect(allText).toContain('timezone: "GMT"');
    }
  });

  it('emits no daily date shift notice for GMT or POSIX-inverted negative Etc/GMT+1 (#115)', async () => {
    const nonPositiveCases = [
      {
        requestedTimezone: undefined,
        response: {
          latitude: 48.90001,
          longitude: 2.4000092,
          generationtime_ms: 0.47,
          utc_offset_seconds: 0,
          timezone: 'GMT',
          timezone_abbreviation: 'GMT',
          elevation: 50,
          daily_units: { time: 'iso8601', temperature_2m_max: '°C' },
          daily: {
            time: ['2040-07-01', '2040-07-02', '2040-07-03', '2040-07-04'],
            temperature_2m_max: [21.8, 21.1, 20.2, 21.1],
          },
        },
      },
      {
        requestedTimezone: 'Etc/GMT+1',
        response: {
          latitude: 48.90001,
          longitude: 2.4000092,
          generationtime_ms: 0.11,
          utc_offset_seconds: -3600,
          timezone: 'Etc/GMT+1',
          timezone_abbreviation: 'GMT-1',
          elevation: 50,
          daily_units: { time: 'iso8601', temperature_2m_max: '°C' },
          daily: {
            time: ['2040-07-01', '2040-07-02', '2040-07-03', '2040-07-04'],
            temperature_2m_max: [21.8, 21.1, 20.2, 21.1],
          },
        },
      },
    ];

    for (const { requestedTimezone, response } of nonPositiveCases) {
      mockGetClimate.mockResolvedValue(response);
      const result = await runToolContract(openmeteoGetClimateTool, {
        latitude: 48.86,
        longitude: 2.35,
        start_date: '2040-07-01',
        end_date: '2040-07-04',
        daily_variables: ['temperature_2m_max'],
        ...(requestedTimezone !== undefined && { timezone: requestedTimezone }),
      });

      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as { timezone: string; notice?: string };
      expect(structured.timezone).toBe(response.timezone);
      expect(structured.notice).toBeUndefined();
      const allText = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
      expect(allText).not.toContain('one day after its model date');
    }
  });

  it('passes a valid IANA zone through unchanged (#38)', async () => {
    mockGetClimate.mockResolvedValue(MOCK_SINGLE_MODEL_RESPONSE);
    const ctx = createMockContext({ errors: openmeteoGetClimateTool.errors });
    const input = openmeteoGetClimateTool.input.parse({
      latitude: 47.6,
      longitude: -122.33,
      start_date: '2049-01-01',
      end_date: '2049-01-02',
      daily_variables: ['temperature_2m_max'],
      timezone: 'America/Los_Angeles',
    });
    await openmeteoGetClimateTool.handler(input, ctx);
    expect(mockGetClimate).toHaveBeenCalledWith(
      47.6,
      -122.33,
      expect.objectContaining({ timezone: 'America/Los_Angeles' }),
      ctx,
    );
  });

  it('throws invalid_variable naming the model when API rejects a lone unknown model', async () => {
    // Real upstream reason shape from the live climate endpoint for models=BOGUS_MODEL.
    mockGetClimate.mockResolvedValue({
      ...MOCK_MULTI_MODEL_RESPONSE,
      error: true,
      reason:
        'Invalid value: Cannot initialize MultiDomains from invalid String value BOGUS_MODEL.',
    });
    const input = openmeteoGetClimateTool.input.parse({
      latitude: 47.6,
      longitude: -122.33,
      start_date: '2049-01-01',
      end_date: '2049-01-02',
      daily_variables: ['temperature_2m_max'],
      models: ['BOGUS_MODEL'],
    });
    await expect(wireError(openmeteoGetClimateTool, input)).resolves.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: expect.stringMatching(/^Unknown variable or model name: BOGUS_MODEL\./),
      data: {
        reason: 'invalid_variable',
        recovery: { hint: expect.stringContaining('CMCC_CM2_VHR4') },
      },
    });
  });

  it('classifies the upstream too-much-data rejection as request_too_large (#50)', async () => {
    // Live shape for 1950–2050 across three variables and all seven models: every name
    // is valid and the dates are in range, so neither existing branch fits.
    mockGetClimate.mockResolvedValue({
      ...MOCK_MULTI_MODEL_RESPONSE,
      error: true,
      reason:
        'Your API call requests too much data. Please reduce the number of variables, locations and/or weather models.',
    });
    const input = openmeteoGetClimateTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      start_date: '1950-01-01',
      end_date: '2050-12-31',
      daily_variables: ['temperature_2m_max', 'temperature_2m_min', 'precipitation_sum'],
      models: ALL_MODELS,
    });
    const error = await wireError(openmeteoGetClimateTool, input);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'request_too_large',
        recovery: { hint: expect.stringContaining('Narrow the request') },
      },
    });
    expect(error.message).toContain('too much data at once');
    expect(error.message).toContain('fewer models');
    expect(error.message).not.toMatch(/exact Open-Meteo API name/);
    // The date branch must not claim it: the reason carries neither "date" nor "range".
    expect(error.message).not.toMatch(/CMIP6 projection range/);
  });

  it('names only the offending model out of a rejected multi-model request (#34)', async () => {
    /*
     * Live shape once the models list goes out with a literal comma: upstream parses
     * it as a list and its rejection names the one bad entry. Verified against the
     * keyless endpoint — the percent-encoded form of the same request comes back as
     * `invalid String value MRI_AGCM3_2_S,BOGUS_MODEL`, naming a valid model too.
     */
    mockGetClimate.mockResolvedValue({
      ...MOCK_MULTI_MODEL_RESPONSE,
      error: true,
      reason:
        'Invalid value: Cannot initialize MultiDomains from invalid String value BOGUS_MODEL.',
    });
    const ctx = createMockContext({ errors: openmeteoGetClimateTool.errors });
    const input = openmeteoGetClimateTool.input.parse({
      latitude: 47.6,
      longitude: -122.33,
      start_date: '2049-01-01',
      end_date: '2049-01-02',
      daily_variables: ['temperature_2m_max'],
      models: ['MRI_AGCM3_2_S', 'BOGUS_MODEL', 'EC_Earth3P_HR'],
    });

    const error = await Promise.resolve()
      .then(() => openmeteoGetClimateTool.handler(input, ctx))
      .catch((e: Error) => e);

    if (!(error instanceof Error)) throw new Error('Expected climate handler to reject');
    expect(error.message).toMatch(/^Unknown variable or model name: BOGUS_MODEL\./);
    // Neither valid sibling is named anywhere — not as a suspect, not in the raw text.
    expect(error.message).not.toContain('MRI_AGCM3_2_S');
    expect(error.message).not.toContain('EC_Earth3P_HR');
    expect(error.message).toContain('(Upstream:');
  });

  it('does not blame a model when the rejected name is a variable', async () => {
    // Same request shape, but upstream names the variable — a model must never be
    // handed back as the suspect for it.
    mockGetClimate.mockResolvedValue({
      ...MOCK_MULTI_MODEL_RESPONSE,
      error: true,
      reason:
        'Invalid value: Cannot initialize ForecastVariableDaily from invalid String value bogus_var.',
    });
    const ctx = createMockContext({ errors: openmeteoGetClimateTool.errors });
    const input = openmeteoGetClimateTool.input.parse({
      latitude: 47.6,
      longitude: -122.33,
      start_date: '2049-01-01',
      end_date: '2049-01-02',
      daily_variables: ['bogus_var'],
      models: ['MRI_AGCM3_2_S', 'AN_UNDOCUMENTED_MODEL'],
    });

    await expect(openmeteoGetClimateTool.handler(input, ctx)).rejects.toMatchObject({
      message: expect.stringMatching(/^Unknown variable or model name: bogus_var\./),
      data: { reason: 'invalid_variable' },
    });
  });

  it('sends an undocumented model name upstream unrejected (#31)', async () => {
    // The catalog is not an allowlist: a model Open-Meteo adds after this release
    // must reach the API, not die on a local check.
    mockGetClimate.mockResolvedValue(MOCK_SINGLE_MODEL_RESPONSE);
    const ctx = createMockContext({ errors: openmeteoGetClimateTool.errors });
    const input = openmeteoGetClimateTool.input.parse({
      latitude: 47.6,
      longitude: -122.33,
      start_date: '2049-01-01',
      end_date: '2049-01-02',
      daily_variables: ['temperature_2m_max'],
      models: ['A_MODEL_OPEN_METEO_ADDED_LATER'],
    });

    const result = await openmeteoGetClimateTool.handler(input, ctx);

    const params = mockGetClimate.mock.calls[0]?.[2] as { models?: string[] };
    expect(params?.models).toEqual(['A_MODEL_OPEN_METEO_ADDED_LATER']);
    expect(result.models).toEqual(['A_MODEL_OPEN_METEO_ADDED_LATER']);
  });

  it('forwards every documented model on a valid multi-model request', async () => {
    mockGetClimate.mockResolvedValue(MOCK_MULTI_MODEL_RESPONSE);
    const ctx = createMockContext({ errors: openmeteoGetClimateTool.errors });
    const input = openmeteoGetClimateTool.input.parse({
      latitude: 47.6,
      longitude: -122.33,
      start_date: '2049-01-01',
      end_date: '2049-01-05',
      daily_variables: ['temperature_2m_max'],
      models: ALL_MODELS,
    });

    const result = await openmeteoGetClimateTool.handler(input, ctx);

    const params = mockGetClimate.mock.calls[0]?.[2] as { models?: string[] };
    expect(params?.models).toEqual(ALL_MODELS);
    expect(result.models).toEqual(ALL_MODELS);
    expect(result.record_count).toBe(5);
    expect(result.truncated).toBe(false);
  });

  it('throws invalid_variable with framed message when API rejects an unknown variable', async () => {
    // Real upstream reason shape from the live climate endpoint for daily=bogus_var.
    mockGetClimate.mockResolvedValue({
      ...MOCK_MULTI_MODEL_RESPONSE,
      error: true,
      reason:
        'Invalid value: Cannot initialize ForecastVariableDaily from invalid String value bogus_var.',
    });
    const ctx = createMockContext({ errors: openmeteoGetClimateTool.errors });
    const input = openmeteoGetClimateTool.input.parse({
      latitude: 47.6,
      longitude: -122.33,
      start_date: '2049-01-01',
      end_date: '2049-01-02',
      daily_variables: ['bogus_var'],
    });
    await expect(openmeteoGetClimateTool.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: expect.stringMatching(/^Unknown variable or model name: bogus_var\./),
      data: { reason: 'invalid_variable' },
    });
    /*
     * The caller named no model, so only the default went upstream and the rejected name
     * is a variable: the hint lists no models.
     */
    const params = mockGetClimate.mock.calls[0]?.[2] as { models?: string[] };
    expect(params.models).toEqual(['MRI_AGCM3_2_S']);
    const hint = (await wireError(openmeteoGetClimateTool, input)).data?.recovery?.hint ?? '';
    expect(hint).toMatch(/^Check names against Open-Meteo Climate API docs\./);
    expect(hint).not.toContain('Documented models');
    for (const model of CLIMATE_MODELS) expect(hint).not.toContain(model);
  });

  it('throws date_out_of_range when API returns the "Invalid date" error envelope', async () => {
    // Real upstream reason for dates past 2050-12-31.
    mockGetClimate.mockResolvedValue({
      ...MOCK_MULTI_MODEL_RESPONSE,
      error: true,
      reason: 'Invalid date',
    });
    const ctx = createMockContext({ errors: openmeteoGetClimateTool.errors });
    const input = openmeteoGetClimateTool.input.parse({
      latitude: 47.6,
      longitude: -122.33,
      start_date: '2049-01-01',
      end_date: '2049-01-02',
      daily_variables: ['temperature_2m_max'],
    });
    await expect(openmeteoGetClimateTool.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'date_out_of_range' },
    });
  });

  it("throws date_out_of_range for the climate endpoint's start_date range rejection", async () => {
    // Real upstream reason for start_date before 1950-01-01.
    mockGetClimate.mockResolvedValue({
      ...MOCK_MULTI_MODEL_RESPONSE,
      error: true,
      reason: "Parameter 'start_date' is out of allowed range from 1950-01-01 to 2050-12-31",
    });
    const ctx = createMockContext({ errors: openmeteoGetClimateTool.errors });
    const input = openmeteoGetClimateTool.input.parse({
      latitude: 47.6,
      longitude: -122.33,
      start_date: '2049-01-01',
      end_date: '2049-01-02',
      daily_variables: ['temperature_2m_max'],
    });
    await expect(openmeteoGetClimateTool.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'date_out_of_range' },
    });
  });

  it('spills to DataCanvas and sets truncated=true when the payload exceeds the inline budget', async () => {
    const days = 2000;
    const time = dailyDates(days, '2045-01-01');
    const temperature_2m_max_CMCC_CM2_VHR4 = time.map((_, i) => 10 + (i % 20) + 0.5);
    const temperature_2m_max_MRI_AGCM3_2_S = time.map((_, i) => 8 + (i % 20) + 0.5);

    mockGetClimate.mockResolvedValue({
      ...MOCK_MULTI_MODEL_RESPONSE,
      daily: { time, temperature_2m_max_CMCC_CM2_VHR4, temperature_2m_max_MRI_AGCM3_2_S },
    });

    // Configure spillover mock to simulate a successful spill
    const previewRows = time.slice(0, 5).map((t, i) => ({
      time: t,
      temperature_2m_max_CMCC_CM2_VHR4: 10 + i,
      temperature_2m_max_MRI_AGCM3_2_S: 8 + i,
    }));
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: days, tableName: 'spilled_abc123' },
      previewRows,
    });

    // Enable canvas
    const mockInstance = { canvasId: 'canvas-test-123' };
    const mockCanvas = { acquire: vi.fn().mockResolvedValue(mockInstance) };
    mockCanvasInstance = mockCanvas;

    const ctx = createMockContext({ errors: openmeteoGetClimateTool.errors });
    const input = openmeteoGetClimateTool.input.parse({
      latitude: 47.6,
      longitude: -122.33,
      start_date: '2045-01-01',
      end_date: '2050-06-23',
      daily_variables: ['temperature_2m_max'],
      models: ['CMCC_CM2_VHR4', 'MRI_AGCM3_2_S'],
    });

    const result = await openmeteoGetClimateTool.handler(input, ctx);

    expect(mockCanvas.acquire).toHaveBeenCalled();
    expect(mockSpillover).toHaveBeenCalled();
    expect(result.truncated).toBe(true);
    expect(result.canvas_id).toBe('canvas-test-123');
    expect(result.record_count).toBe(days);
    // The preview is selected here, against this server's inline ceiling, rather than
    // read off spillover()'s own buffer — the two measure rows in different currencies.
    expect(result.daily.length).toBeGreaterThan(0);
    expect(result.daily.length).toBeLessThan(days);
    expect(result.daily).not.toEqual(previewRows);
    expect(result.table_name).toBe('spilled_abc123'); // #18: exact staged table name surfaced
  });

  it('spills a wide multi-model pull that sits at 500 rows', async () => {
    // #23: 500 rows × 7 model columns — the old row-count gate (> 500) let this
    // return ~147 KB inline with no canvas_id and no retrieval path.
    const days = 500;
    const time = dailyDates(days, '2030-01-01');

    mockGetClimate.mockResolvedValue({
      ...MOCK_MULTI_MODEL_RESPONSE,
      daily: modelBlock(time, (row, m) => 10 + ((row + m) % 20) + 0.5),
    });
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: days, tableName: 'spilled_wide' },
      previewRows: [],
    });
    mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-wide' }) };

    const ctx = createMockContext({ errors: openmeteoGetClimateTool.errors });
    const input = openmeteoGetClimateTool.input.parse({
      latitude: 47.6,
      longitude: -122.33,
      start_date: '2030-01-01',
      end_date: '2031-05-15',
      daily_variables: ['temperature_2m_max'],
      models: ALL_MODELS,
    });

    const result = await openmeteoGetClimateTool.handler(input, ctx);
    expect(days).not.toBeGreaterThan(500); // the old gate required > 500
    expect(result.truncated).toBe(true);
    expect(result.canvas_id).toBe('canvas-wide');
    expect(result.table_name).toBe('spilled_wide');
  });

  it('types a model column the requested variable is missing from without VARCHAR-ing its peers', async () => {
    // #21: a variable a model doesn't carry is null for that model's whole column.
    // Deriving from a leading window would see no non-null evidence for it — and on
    // a wide enough pull, for every column — and fall back to VARCHAR.
    const days = 1200;
    const time = dailyDates(days, '2045-01-01');

    mockGetClimate.mockResolvedValue({
      ...MOCK_MULTI_MODEL_RESPONSE,
      daily: {
        time,
        // CMCC_CM2_VHR4 does not carry shortwave_radiation_sum — null for every row.
        shortwave_radiation_sum_CMCC_CM2_VHR4: time.map(() => null),
        shortwave_radiation_sum_MRI_AGCM3_2_S: time.map((_, i) => 12.5 + (i % 8)),
        precipitation_sum_MRI_AGCM3_2_S: time.map((_, i) => (i % 3 === 0 ? 0.5 : 0)),
      },
    });
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: days, tableName: 'spilled_sparse' },
      previewRows: [],
    });
    mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-sparse' }) };

    const ctx = createMockContext({ errors: openmeteoGetClimateTool.errors });
    const input = openmeteoGetClimateTool.input.parse({
      latitude: 47.6,
      longitude: -122.33,
      start_date: '2045-01-01',
      end_date: '2048-04-14',
      daily_variables: ['shortwave_radiation_sum', 'precipitation_sum'],
      models: ['CMCC_CM2_VHR4', 'MRI_AGCM3_2_S'],
    });
    await openmeteoGetClimateTool.handler(input, ctx);

    // The model that carries the variable keeps a numeric type…
    expect(spilledSchemaType('shortwave_radiation_sum_MRI_AGCM3_2_S')).toBe('DOUBLE');
    // …and precipitation stays numeric despite its leading whole zeros.
    expect(spilledSchemaType('precipitation_sum_MRI_AGCM3_2_S')).toBe('DOUBLE');
    // The genuinely all-null column has no evidence to type it — VARCHAR is the
    // framework's documented fallback, and every cell in it is null regardless.
    expect(spilledSchemaType('shortwave_radiation_sum_CMCC_CM2_VHR4')).toBe('VARCHAR');
  });

  it('stages on its own budget decision rather than re-asking spillover (#41)', async () => {
    // spillover() measures rows by JSON length alone, where this server's ceiling also
    // charges the row separators and the wider markdown rendering. Handing it the same
    // budget would let it decline a set the ceiling already rejected and return the
    // whole thing inline under truncated: false — the overshoot the ceiling exists to
    // prevent. It is told to stage instead, and truncated follows the decision made here.
    const days = 2000;
    const time = dailyDates(days, '2045-01-01');

    mockGetClimate.mockResolvedValue({
      ...MOCK_MULTI_MODEL_RESPONSE,
      daily_units: { time: 'iso8601', temperature_2m_max: '°C' },
      daily: { time, temperature_2m_max: time.map((_, i) => 10 + (i % 20) + 0.5) },
    });
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: days, tableName: 'spilled_cl02' },
      previewRows: [],
    });
    mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-cl-2' }) };

    const ctx = createMockContext({ errors: openmeteoGetClimateTool.errors });
    const input = openmeteoGetClimateTool.input.parse({
      latitude: 47.6,
      longitude: -122.33,
      start_date: '2045-01-01',
      end_date: '2050-06-23',
      daily_variables: ['temperature_2m_max'],
    });

    const result = await openmeteoGetClimateTool.handler(input, ctx);

    const [opts] = mockSpillover.mock.calls[0] as [{ previewChars: number }];
    expect(opts.previewChars).toBe(1);
    expect(result.truncated).toBe(true);
    expect(result.canvas_id).toBe('canvas-cl-2');
    expect(result.table_name).toBe('spilled_cl02');
    expect(result.record_count).toBe(days);
  });

  it('returns inline without touching a canvas when the payload fits', async () => {
    const days = 500;
    const time = dailyDates(days, '2049-01-01');

    mockGetClimate.mockResolvedValue({
      ...MOCK_MULTI_MODEL_RESPONSE,
      daily_units: { time: 'iso8601', temperature_2m_max: '°C' },
      daily: { time, temperature_2m_max: time.map(() => 15.0) },
    });

    const acquire = vi.fn();
    mockCanvasInstance = { acquire };

    const ctx = createMockContext({ errors: openmeteoGetClimateTool.errors });
    const input = openmeteoGetClimateTool.input.parse({
      latitude: 47.6,
      longitude: -122.33,
      start_date: '2049-01-01',
      end_date: '2050-05-15',
      daily_variables: ['temperature_2m_max'],
    });

    const result = await openmeteoGetClimateTool.handler(input, ctx);
    expect(result.truncated).toBe(false);
    expect(result.canvas_id).toBeUndefined();
    expect(result.record_count).toBe(days);
    expect(result.table_name).toBeUndefined();
    // A result that fits must not mint a canvas — an acquired-but-unused canvas
    // holds a per-tenant slot the caller never learns about.
    expect(acquire).not.toHaveBeenCalled();
  });

  it('formats output with models line and attribution', () => {
    const blocks = openmeteoGetClimateTool.format!({
      latitude: 47.6,
      longitude: -122.3,
      elevation: 17,
      timezone: 'GMT',
      models: ['CMCC_CM2_VHR4', 'MRI_AGCM3_2_S'],
      date_range: { start: '2049-01-01', end: '2049-01-05' },
      record_count: 5,
      daily: [
        {
          time: '2049-01-01',
          temperature_2m_max_CMCC_CM2_VHR4: 10.1,
          temperature_2m_max_MRI_AGCM3_2_S: 5.3,
        },
      ],
      daily_units: { temperature_2m_max_CMCC_CM2_VHR4: '°C' },
      canvas_id: undefined,
      truncated: false,
    });
    expect(firstText(blocks)).toContain('CMIP6');
    expect(firstText(blocks)).toContain('CMCC_CM2_VHR4, MRI_AGCM3_2_S');
    expect(firstText(blocks)).toContain('Open-Meteo.com');
  });

  it('formats truncated result with canvas_id notice and default-model label', () => {
    const blocks = openmeteoGetClimateTool.format!({
      latitude: 47.6,
      longitude: -122.3,
      elevation: 17,
      timezone: 'GMT',
      models: ['MRI_AGCM3_2_S'],
      date_range: { start: '2020-01-01', end: '2050-12-31' },
      record_count: 11322,
      daily: [{ time: '2020-01-01', temperature_2m_max: 5.0 }],
      daily_units: { temperature_2m_max: '°C' },
      canvas_id: 'canvas-xyz-789',
      table_name: 'spilled_clim789',
      truncated: true,
    });
    expect(firstText(blocks)).toContain('canvas-xyz-789');
    expect(firstText(blocks)).toContain('spilled_clim789'); // #18: table name named in the hint
    expect(firstText(blocks)).toContain('**Models:** MRI_AGCM3_2_S');
    // Format uses bold label: **Truncated:** true
    expect(firstText(blocks)).toContain('Truncated:');
    expect(firstText(blocks)).toContain('true');
    // #13: the truncated heading reports record_count (11322), not the 1-row preview
    // length — text-only clients must not read the preview size as the dataset total.
    expect(firstText(blocks)).toContain('1 shown of 11322 total');
    expect(firstText(blocks)).not.toMatch(/### Daily projections \(first \d+ of 1\)/);
  });

  it('renders every daily row in content[] with no cap or "…and N more" (format parity)', () => {
    // 35 rows is above the former 30-row render cap.
    const daily = Array.from({ length: 35 }, (_, i) => ({
      time: `2049-01-${String(i + 1).padStart(2, '0')}`,
      temperature_2m_max: 1000 + i,
    }));
    const text = firstText(
      openmeteoGetClimateTool.format!({
        latitude: 47.6,
        longitude: -122.3,
        elevation: 17,
        timezone: 'GMT',
        models: ['MRI_AGCM3_2_S'],
        date_range: { start: '2049-01-01', end: '2049-02-04' },
        record_count: 35,
        daily,
        daily_units: { temperature_2m_max: '°C' },
        canvas_id: undefined,
        table_name: undefined,
        truncated: false,
      }),
    );
    expect(text).toContain('### Daily projections (35 records)');
    expect(text).toContain('temperature_2m_max: 1000');
    expect(text).toContain('temperature_2m_max: 1034'); // last row — not sliced at 30
    expect(text).not.toMatch(/and \d+ more/);
  });
  it('bounds the preview and sets truncated=true when the payload is oversized and canvas is disabled', async () => {
    // #28: the budget check used to act only inside the `if (canvas)` branch, so a
    // deployment with DataCanvas off (CANVAS_PROVIDER_TYPE=none) fell through to an unbounded
    // inline return carrying truncated: false — the field a client reads to decide
    // whether anything is missing.
    const time = dailyDates(7670);
    mockGetClimate.mockResolvedValue({
      ...MOCK_MULTI_MODEL_RESPONSE,
      daily: modelBlock(time, (row, m) => 20 + m + (row % 10) / 10),
    });
    mockCanvasInstance = undefined; // CANVAS_PROVIDER_TYPE=none

    const ctx = createMockContext({ errors: openmeteoGetClimateTool.errors });
    const input = openmeteoGetClimateTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      start_date: '2030-01-01',
      end_date: '2050-12-31',
      daily_variables: ['temperature_2m_max'],
      models: ALL_MODELS,
    });
    const result = await openmeteoGetClimateTool.handler(input, ctx);

    expect(result.truncated).toBe(true);
    expect(result.canvas_id).toBeUndefined();
    expect(result.table_name).toBeUndefined();
    expect(mockSpillover).not.toHaveBeenCalled();
    // Bounded by the same budget the canvas path measures against.
    expect(result.daily.length).toBeLessThan(time.length);
    expect(JSON.stringify(result.daily).length).toBeLessThanOrEqual(rowBudgetFor(result));
    // record_count stays the full upstream total, not the preview length.
    expect(result.record_count).toBe(time.length);
  });

  it('discloses the disabled canvas in the notice and once across content[] (#51, #55)', async () => {
    const time = dailyDates(7670);
    mockGetClimate.mockResolvedValue({
      ...MOCK_MULTI_MODEL_RESPONSE,
      daily: modelBlock(time, (row, m) => 20 + m + (row % 10) / 10),
    });
    mockCanvasInstance = undefined; // CANVAS_PROVIDER_TYPE=none

    const result = await runToolContract(openmeteoGetClimateTool, {
      latitude: 47.6,
      longitude: -122.3,
      start_date: '2030-01-01',
      end_date: '2050-12-31',
      daily_variables: ['temperature_2m_max'],
      models: ALL_MODELS,
    });

    expectNoCanvasDisclosureOnce(result, 'fewer models');
  });

  it('names the disabled canvas and the narrowing levers in the truncated no-canvas format()', () => {
    const text = firstText(
      openmeteoGetClimateTool.format!({
        latitude: 47.6,
        longitude: -122.3,
        elevation: 17,
        timezone: 'GMT',
        models: ALL_MODELS,
        date_range: { start: '2030-01-01', end: '2050-12-31' },
        record_count: 7670,
        daily: [{ time: '2030-01-01', temperature_2m_max: 8.1 }],
        daily_units: { temperature_2m_max: '°C' },
        canvas_id: undefined,
        table_name: undefined,
        truncated: true,
      }),
    );
    // The short line only (#55) — the full disclosure reaches content[] via the notice trailer.
    expect(text).toContain('bounded preview only; no canvas_id (DataCanvas disabled)');
    expect(text).not.toContain('CANVAS_PROVIDER_TYPE');
    expect(text).toContain('fewer models');
    // Heading reports the upstream total and does not claim a canvas holds it.
    expect(text).toContain('1 shown of 7670 total rows)');
    expect(text).not.toContain('total rows on canvas');
  });
});

describe('openmeteoGetClimateTool unserved-variable notice', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCanvasInstance = undefined;
    mockSpillover.mockResolvedValue({ spilled: false, previewRows: [] });
  });

  it('notices an all-null column upstream reported with unit "undefined"', async () => {
    // The CMIP6 endpoint shares the forecast API's variable parser, so a name from
    // another endpoint's vocabulary comes back HTTP 200 with an all-null column rather
    // than an error — verified live with daily=river_discharge_max.
    mockGetClimate.mockResolvedValue({
      ...MOCK_SINGLE_MODEL_RESPONSE,
      daily_units: {
        time: 'iso8601',
        temperature_2m_max: '°C',
        river_discharge_max: 'undefined',
      },
      daily: {
        time: ['2049-01-01', '2049-01-02'],
        temperature_2m_max: [10.1, 8.9],
        river_discharge_max: [null, null],
      },
    });
    const ctx = createMockContext({ errors: openmeteoGetClimateTool.errors });
    const input = openmeteoGetClimateTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      start_date: '2049-01-01',
      end_date: '2049-01-02',
      daily_variables: ['temperature_2m_max', 'river_discharge_max'],
    });

    await openmeteoGetClimateTool.handler(input, ctx);

    expect(getEnrichment(ctx).notice).toContain('river_discharge_max returned no data');
  });

  it('stays quiet when every requested column carries a real unit', async () => {
    mockGetClimate.mockResolvedValue(MOCK_MULTI_MODEL_RESPONSE);
    const ctx = createMockContext({ errors: openmeteoGetClimateTool.errors });
    const input = openmeteoGetClimateTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      start_date: '2049-01-01',
      end_date: '2049-01-05',
      daily_variables: ['temperature_2m_max'],
      models: ['CMCC_CM2_VHR4', 'MRI_AGCM3_2_S'],
    });

    await openmeteoGetClimateTool.handler(input, ctx);

    expect(getEnrichment(ctx).notice).toBeUndefined();
  });

  // --- inline size ceiling (#41), canvas pointer (#44), coverage gaps (#40) ---

  it('reports a variable the selected model does not carry (#40)', async () => {
    // Live: CMCC_CM2_VHR4 returns shortwave_radiation_sum as an all-null column with
    // the real unit MJ/m², so the unserved-name check never fires on it.
    mockGetClimate.mockResolvedValue(MOCK_SINGLE_MODEL_RESPONSE);
    const ctx = createMockContext({ errors: openmeteoGetClimateTool.errors });
    const result = await openmeteoGetClimateTool.handler(
      openmeteoGetClimateTool.input.parse({
        latitude: 47.6,
        longitude: -122.3,
        start_date: '2049-01-01',
        end_date: '2049-01-02',
        daily_variables: ['temperature_2m_max', 'precipitation_sum', 'shortwave_radiation_sum'],
        models: ['CMCC_CM2_VHR4'],
      }),
      ctx,
    );

    const notice = String(getEnrichment(ctx).notice);
    expect(notice).toContain('No daily data for shortwave_radiation_sum');
    expect(notice).not.toContain('temperature_2m_max');
    expect(result.record_count).toBe(2);
  });

  /** A multi-decade, seven-model pull — the widest fan-out the tool accepts. */
  const wideProjection = () => {
    const time = dailyDates(3653);
    const daily: Record<string, (number | null)[] | string[]> = { time };
    const dailyUnits: Record<string, string> = { time: 'iso8601' };
    for (const variable of ['temperature_2m_max', 'temperature_2m_min', 'precipitation_sum']) {
      for (const model of ALL_MODELS) {
        daily[`${variable}_${model}`] = time.map((_, row) => 12.25 + (row % 25));
        dailyUnits[`${variable}_${model}`] = '°C';
      }
    }
    return { time, daily, dailyUnits };
  };

  const wideInput = () =>
    openmeteoGetClimateTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      start_date: '2040-01-01',
      end_date: '2049-12-31',
      daily_variables: ['temperature_2m_max', 'temperature_2m_min', 'precipitation_sum'],
      models: ALL_MODELS,
    });

  it('keeps both inline surfaces inside the ceiling when the spill stages (#41)', async () => {
    const { daily, dailyUnits } = wideProjection();
    mockGetClimate.mockResolvedValue({
      ...MOCK_MULTI_MODEL_RESPONSE,
      daily_units: dailyUnits,
      daily,
    });
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: 3653, tableName: 'spilled_cl41' },
      previewRows: [],
    });
    mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-cl-41' }) };

    const ctx = createMockContext({ errors: openmeteoGetClimateTool.errors });
    const result = await openmeteoGetClimateTool.handler(wideInput(), ctx);

    expect(result.truncated).toBe(true);
    expect(structuredSize(result, ctx)).toBeLessThanOrEqual(INLINE_CHARS);
    expect(firstText(openmeteoGetClimateTool.format!(result)).length).toBeLessThanOrEqual(
      INLINE_CHARS,
    );
  });

  it('keeps both inline surfaces inside the ceiling with canvas disabled (#41)', async () => {
    const { daily, dailyUnits } = wideProjection();
    mockGetClimate.mockResolvedValue({
      ...MOCK_MULTI_MODEL_RESPONSE,
      daily_units: dailyUnits,
      daily,
    });
    mockCanvasInstance = undefined;

    const ctx = createMockContext({ errors: openmeteoGetClimateTool.errors });
    const result = await openmeteoGetClimateTool.handler(wideInput(), ctx);

    expect(result.truncated).toBe(true);
    expect(structuredSize(result, ctx)).toBeLessThanOrEqual(INLINE_CHARS);
    expect(firstText(openmeteoGetClimateTool.format!(result)).length).toBeLessThanOrEqual(
      INLINE_CHARS,
    );
  });

  it('names openmeteo_dataframe_describe before openmeteo_dataframe_query on both surfaces (#44)', async () => {
    const { daily, dailyUnits } = wideProjection();
    mockGetClimate.mockResolvedValue({
      ...MOCK_MULTI_MODEL_RESPONSE,
      daily_units: dailyUnits,
      daily,
    });
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: 3653, tableName: 'spilled_cl44' },
      previewRows: [],
    });
    mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-cl-44' }) };

    const ctx = createMockContext({ errors: openmeteoGetClimateTool.errors });
    const result = await openmeteoGetClimateTool.handler(wideInput(), ctx);

    const notice = String(getEnrichment(ctx).notice);
    expect(notice).toContain('spilled_cl44');
    expect(notice.indexOf('openmeteo_dataframe_describe')).toBeGreaterThanOrEqual(0);
    expect(notice.indexOf('openmeteo_dataframe_describe')).toBeLessThan(
      notice.indexOf('openmeteo_dataframe_query'),
    );

    const text = firstText(openmeteoGetClimateTool.format!(result));
    expect(text.indexOf('openmeteo_dataframe_describe')).toBeGreaterThanOrEqual(0);
    expect(text.indexOf('openmeteo_dataframe_describe')).toBeLessThan(
      text.indexOf('openmeteo_dataframe_query'),
    );
  });

  it('keeps the unserved-column warning when the canvas pointer fires in the same call (#44)', async () => {
    const { time, daily, dailyUnits } = wideProjection();
    mockGetClimate.mockResolvedValue({
      ...MOCK_MULTI_MODEL_RESPONSE,
      daily_units: { ...dailyUnits, river_discharge_max: 'undefined' },
      daily: { ...daily, river_discharge_max: time.map(() => null) },
    });
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: 3653, tableName: 'spilled_cl44b' },
      previewRows: [],
    });
    mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-cl-44b' }) };

    const ctx = createMockContext({ errors: openmeteoGetClimateTool.errors });
    await openmeteoGetClimateTool.handler(wideInput(), ctx);

    const notice = String(getEnrichment(ctx).notice);
    expect(notice).toContain('river_discharge_max returned no data');
    expect(notice).toContain('openmeteo_dataframe_describe');
  });
});

describe('openmeteoGetClimateTool historical cross-reference (#37)', () => {
  /** Every string on this tool that points a caller at openmeteo_get_historical. */
  const CROSS_REFERENCES: [string, () => string][] = [
    ['description', () => openmeteoGetClimateTool.description],
    [
      'date_out_of_range recovery',
      () =>
        openmeteoGetClimateTool.errors?.find((e) => e.reason === 'date_out_of_range')?.recovery ??
        '',
    ],
  ];

  it.each(CROSS_REFERENCES)('the %s never labels the archive ERA5', (_surface, read) => {
    const text = read();
    // Omitting models on openmeteo_get_historical reads Best Match, not pure ERA5, so a
    // pointer at that tool must not name ERA5 as what it returns.
    expect(text).toContain('openmeteo_get_historical');
    expect(text).not.toMatch(/ERA5/);
  });
});

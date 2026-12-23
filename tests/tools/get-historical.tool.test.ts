/**
 * @fileoverview Tests for openmeteo_get_historical tool.
 * @module tests/tools/get-historical.tool.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openmeteoGetHistoricalTool } from '@/mcp-server/tools/definitions/get-historical.tool.js';
import { ARCHIVE_MODELS } from '@/mcp-server/tools/model-catalog.js';
import { INLINE_CHARS } from '@/mcp-server/tools/spill-utils.js';
import { renderedText } from '../helpers/commonmark.js';
import { firstText, trailerOf } from '../helpers/content.js';
import { fixedOffsetHours } from '../helpers/fixed-offset-hours.js';
import { rowBudgetFor, structuredSize } from '../helpers/inline-surface.js';
import { expectNoCanvasDisclosureOnce } from '../helpers/no-canvas.js';
import { wireError } from '../helpers/wire-error.js';

const mockGetHistorical = vi.fn();
const mockSpillover = vi.fn();

vi.mock('@/services/open-meteo/open-meteo-service.js', () => ({
  getOpenMeteoService: () => ({ getHistorical: mockGetHistorical }),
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

/** The schema the handler handed to spillover(). */
const spilledSchema = (): { name: string; type: string }[] => {
  const [opts] = mockSpillover.mock.calls[0] as [{ schema?: { name: string; type: string }[] }];
  return opts.schema ?? [];
};

const spilledSchemaType = (name: string) => spilledSchema().find((c) => c.name === name)?.type;

/** `count` consecutive ISO dates from `from`. */
const dailyDates = (count: number, from = '2022-01-01'): string[] =>
  Array.from({ length: count }, (_, i) => {
    const d = new Date(from);
    d.setDate(d.getDate() + i);
    return d.toISOString().slice(0, 10);
  });

/** `count` consecutive hourly ISO timestamps from `from`. */
const hourlyTimes = (count: number, from = '2023-01-01T00:00'): string[] =>
  Array.from({ length: count }, (_, i) => {
    const d = new Date(from);
    d.setHours(d.getHours() + i);
    return d.toISOString().slice(0, 16);
  });

vi.mock('@/services/canvas-accessor.js', () => ({
  getCanvas: () => mockCanvasInstance,
}));

const MOCK_RESPONSE = {
  latitude: 47.595562,
  longitude: -122.32443,
  elevation: 59.0,
  utc_offset_seconds: -25200,
  timezone: 'America/Los_Angeles',
  timezone_abbreviation: 'GMT-7',
  generationtime_ms: 1.2,
  daily_units: { time: 'iso8601', temperature_2m_max: '°C', precipitation_sum: 'mm' },
  daily: {
    time: ['2024-07-01', '2024-07-02'],
    temperature_2m_max: [22.5, 20.1],
    precipitation_sum: [0.0, 1.2],
  },
};

describe('openmeteoGetHistoricalTool', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCanvasInstance = undefined; // reset canvas to disabled state
    // Default spillover mock: fit result (no spill) — overridden per test
    mockSpillover.mockResolvedValue({
      spilled: false,
      previewRows: [],
    });
  });

  it('reshapes daily ERA5 data into per-date records with exact values', async () => {
    mockGetHistorical.mockResolvedValue(MOCK_RESPONSE);
    const ctx = createMockContext({ errors: openmeteoGetHistoricalTool.errors });
    const input = openmeteoGetHistoricalTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      start_date: '2024-07-01',
      end_date: '2024-07-02',
      daily_variables: ['temperature_2m_max', 'precipitation_sum'],
    });
    const result = await openmeteoGetHistoricalTool.handler(input, ctx);

    expect(result.daily).toHaveLength(2);
    // Exact position check — both variables at each date
    expect(result.daily![0]).toEqual({
      time: '2024-07-01',
      temperature_2m_max: 22.5,
      precipitation_sum: 0.0,
    });
    expect(result.daily![1]).toEqual({
      time: '2024-07-02',
      temperature_2m_max: 20.1,
      precipitation_sum: 1.2,
    });
    expect(result.truncated).toBe(false);
    expect(result.record_count).toBe(2);
  });

  it('throws no_variables_requested with correct reason when none provided', async () => {
    const ctx = createMockContext({ errors: openmeteoGetHistoricalTool.errors });
    const input = openmeteoGetHistoricalTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      start_date: '2024-07-01',
      end_date: '2024-07-02',
    });
    await expect(openmeteoGetHistoricalTool.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'no_variables_requested' },
    });
  });

  it('names a misplaced variable and its field in both directions (#26)', async () => {
    const ctx = createMockContext({ errors: openmeteoGetHistoricalTool.errors });
    const input = openmeteoGetHistoricalTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      start_date: '2024-07-01',
      end_date: '2024-07-02',
      hourly_variables: ['precipitation_sum'],
      daily_variables: ['temperature_2m_max', 'cloud_cover'],
    });

    await expect(openmeteoGetHistoricalTool.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: expect.stringContaining(
        'precipitation_sum is not valid in hourly_variables — Open-Meteo publishes it as a daily variable.',
      ),
      data: { reason: 'variable_wrong_cadence' },
    });
    await expect(openmeteoGetHistoricalTool.handler(input, ctx)).rejects.toMatchObject({
      message: expect.stringContaining('cloud_cover is not valid in daily_variables'),
    });
    expect(mockGetHistorical).not.toHaveBeenCalled();
  });

  it('sends an unknown variable name upstream unrejected (#7)', async () => {
    mockGetHistorical.mockResolvedValue(MOCK_RESPONSE);
    const ctx = createMockContext({ errors: openmeteoGetHistoricalTool.errors });
    const input = openmeteoGetHistoricalTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      start_date: '2024-07-01',
      end_date: '2024-07-02',
      hourly_variables: ['temperature_2m', 'a_variable_open_meteo_added_later'],
    });

    await openmeteoGetHistoricalTool.handler(input, ctx);

    const callArgs = mockGetHistorical.mock.calls[0]?.[2] as { hourly?: string[] };
    expect(callArgs?.hourly).toEqual(['temperature_2m', 'a_variable_open_meteo_added_later']);
  });

  it('notices an all-null column upstream reported with unit "undefined"', async () => {
    mockGetHistorical.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly_units: { time: 'iso8601', some_new_daily_name: 'undefined' },
      hourly: { time: ['2024-07-01T00:00'], some_new_daily_name: [null] },
    });
    const ctx = createMockContext({ errors: openmeteoGetHistoricalTool.errors });
    const input = openmeteoGetHistoricalTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      start_date: '2024-07-01',
      end_date: '2024-07-02',
      hourly_variables: ['some_new_daily_name'],
    });

    await openmeteoGetHistoricalTool.handler(input, ctx);

    expect(getEnrichment(ctx).notice).toContain('some_new_daily_name returned no data');
  });

  it('throws date_order_invalid with correct reason when end before start', async () => {
    const ctx = createMockContext({ errors: openmeteoGetHistoricalTool.errors });
    const input = openmeteoGetHistoricalTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      start_date: '2024-07-10',
      end_date: '2024-07-01',
      daily_variables: ['temperature_2m_max'],
    });
    await expect(openmeteoGetHistoricalTool.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'date_order_invalid' },
    });
  });

  it('throws date_out_of_range with correct reason when start_date before 1940', async () => {
    const input = openmeteoGetHistoricalTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      start_date: '1900-01-01',
      end_date: '1900-12-31',
      daily_variables: ['temperature_2m_max'],
    });
    await expect(wireError(openmeteoGetHistoricalTool, input)).resolves.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'date_out_of_range',
        recovery: { hint: expect.stringContaining('start_date on or after 1940-01-01') },
      },
    });
  });

  it('throws date_out_of_range when API returns error envelope with date-related reason', async () => {
    mockGetHistorical.mockResolvedValue({
      ...MOCK_RESPONSE,
      error: true,
      // Verbatim from the live archive endpoint for an end_date past its last day.
      reason: "Parameter 'end_date' is out of allowed range from 1940-01-01 to 2026-11-10",
    });
    const ctx = createMockContext({ errors: openmeteoGetHistoricalTool.errors });
    const input = openmeteoGetHistoricalTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      start_date: '2024-07-01',
      end_date: '2024-07-02',
      daily_variables: ['temperature_2m_max'],
    });
    await expect(openmeteoGetHistoricalTool.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'date_out_of_range' },
    });
  });

  // --- timezone (#38, #131) --------------------------------------------------

  it('treats an empty timezone as the tool default ("auto") (#131)', async () => {
    mockGetHistorical.mockResolvedValue(MOCK_RESPONSE);
    const ctxEmpty = createMockContext({ errors: openmeteoGetHistoricalTool.errors });
    const ctxOmitted = createMockContext({ errors: openmeteoGetHistoricalTool.errors });
    const withEmpty = openmeteoGetHistoricalTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      start_date: '2024-07-01',
      end_date: '2024-07-02',
      daily_variables: ['temperature_2m_max'],
      timezone: '',
    });
    const withOmitted = openmeteoGetHistoricalTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      start_date: '2024-07-01',
      end_date: '2024-07-02',
      daily_variables: ['temperature_2m_max'],
    });
    await openmeteoGetHistoricalTool.handler(withEmpty, ctxEmpty);
    await openmeteoGetHistoricalTool.handler(withOmitted, ctxOmitted);
    expect(mockGetHistorical).toHaveBeenCalledTimes(2);
    expect(mockGetHistorical.mock.calls[0]?.slice(0, 3)).toEqual(
      mockGetHistorical.mock.calls[1]?.slice(0, 3),
    );
    expect(mockGetHistorical.mock.calls[0]?.[2]).toMatchObject({ timezone: 'auto' });
  });

  it.each([' ', '   ', '\t'])(
    'rejects a whitespace-only timezone %j before the network call (#38, #131)',
    async (timezone) => {
      const input = openmeteoGetHistoricalTool.input.parse({
        latitude: 47.6062,
        longitude: -122.3321,
        start_date: '2024-07-01',
        end_date: '2024-07-02',
        daily_variables: ['temperature_2m_max'],
        timezone,
      });
      await expect(wireError(openmeteoGetHistoricalTool, input)).resolves.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        message: expect.stringContaining('timezone contained only whitespace'),
        data: {
          reason: 'invalid_timezone',
          recovery: { hint: expect.stringContaining('IANA') },
        },
      });
      expect(mockGetHistorical).not.toHaveBeenCalled();
    },
  );

  it('reclassifies the upstream Invalid timezone envelope away from invalid_variable (#38)', async () => {
    // Live upstream shape for an unknown zone: HTTP 400, {"reason":"Invalid timezone","error":true}.
    mockGetHistorical.mockResolvedValue({
      ...MOCK_RESPONSE,
      error: true,
      reason: 'Invalid timezone',
    });
    const input = openmeteoGetHistoricalTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      start_date: '2024-07-01',
      end_date: '2024-07-02',
      daily_variables: ['temperature_2m_max'],
      timezone: 'Mars/Olympus',
    });
    await expect(wireError(openmeteoGetHistoricalTool, input)).resolves.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: expect.stringContaining('Open-Meteo rejected the requested timezone'),
      data: {
        reason: 'invalid_timezone',
        recovery: { hint: expect.stringContaining('auto') },
      },
    });
  });

  it('still defaults an omitted timezone to auto (#38)', async () => {
    mockGetHistorical.mockResolvedValue(MOCK_RESPONSE);
    const ctx = createMockContext({ errors: openmeteoGetHistoricalTool.errors });
    const input = openmeteoGetHistoricalTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      start_date: '2024-07-01',
      end_date: '2024-07-02',
      daily_variables: ['temperature_2m_max'],
    });
    await openmeteoGetHistoricalTool.handler(input, ctx);
    expect(mockGetHistorical).toHaveBeenCalledWith(
      47.6062,
      -122.3321,
      expect.objectContaining({ timezone: 'auto' }),
      ctx,
    );
  });

  it('passes a valid IANA zone through unchanged (#38)', async () => {
    mockGetHistorical.mockResolvedValue(MOCK_RESPONSE);
    const ctx = createMockContext({ errors: openmeteoGetHistoricalTool.errors });
    const input = openmeteoGetHistoricalTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      start_date: '2024-07-01',
      end_date: '2024-07-02',
      daily_variables: ['temperature_2m_max'],
      timezone: 'America/Los_Angeles',
    });
    await openmeteoGetHistoricalTool.handler(input, ctx);
    expect(mockGetHistorical).toHaveBeenCalledWith(
      47.6062,
      -122.3321,
      expect.objectContaining({ timezone: 'America/Los_Angeles' }),
      ctx,
    );
  });

  it('throws invalid_variable (not date_out_of_range) when API error envelope has non-date reason', async () => {
    // Regression: the handler catch-all previously mapped ALL API errors to date_out_of_range,
    // including invalid variable names. Non-date errors must produce invalid_variable.
    // Real upstream reason shape from the live archive endpoint (Swift type-init jargon).
    const upstreamReason =
      'Invalid value: Cannot initialize SurfacePressureAndHeightVariable<VariableAndPreviousDay, VariableOrSpread<ForecastPressureVariable>, ForecastHeightVariable> from invalid String value bogus_historical_var';
    mockGetHistorical.mockResolvedValue({
      ...MOCK_RESPONSE,
      error: true,
      reason: upstreamReason,
    });
    const input = openmeteoGetHistoricalTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      start_date: '2024-07-01',
      end_date: '2024-07-02',
      hourly_variables: ['bogus_historical_var'],
    });
    const error = await wireError(openmeteoGetHistoricalTool, input);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      // The tool now takes models too, so the framing covers both kinds of name (#37).
      message: expect.stringMatching(/^Unknown variable or model name: bogus_historical_var\./),
      data: {
        reason: 'invalid_variable',
        recovery: {
          hint: expect.stringMatching(/^Check the variable name against Open-Meteo docs\./),
        },
      },
    });
    // No models went upstream, so the rejected name is a variable: the hint lists no models.
    expect(error.data?.recovery?.hint).not.toContain('Documented models');
    for (const model of ARCHIVE_MODELS)
      expect(error.data?.recovery?.hint).not.toContain(model.name);
  });

  it('lists the archive models in the invalid_variable hint when models were sent', async () => {
    mockGetHistorical.mockResolvedValue({
      error: true,
      reason: 'Cannot initialize MultiDomains from invalid String value bogus_model',
    });
    const error = await wireError(openmeteoGetHistoricalTool, {
      latitude: 47.6,
      longitude: -122.3,
      start_date: '2024-07-01',
      end_date: '2024-07-02',
      daily_variables: ['temperature_2m_max'],
      models: ['era5', 'bogus_model'],
    });
    expect(error.data?.reason).toBe('invalid_variable');
    expect(error.data?.recovery?.hint).toMatch(
      /^Check the variable name against Open-Meteo docs\./,
    );
    expect(error.data?.recovery?.hint).toContain(
      `Documented models: ${ARCHIVE_MODELS.map((m) => m.name).join(', ')}.`,
    );
  });

  it('classifies the upstream too-much-data rejection as request_too_large (#50)', async () => {
    // Confirmed against the archive endpoint for a 1940–2026 hourly range across 30
    // variables: every name is valid, and only the request's volume is refused.
    mockGetHistorical.mockResolvedValue({
      ...MOCK_RESPONSE,
      error: true,
      reason:
        'Your API call requests too much data. Please reduce the number of variables, locations and/or weather models.',
    });
    const input = openmeteoGetHistoricalTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      start_date: '1940-01-01',
      end_date: '2026-01-01',
      hourly_variables: ['temperature_2m', 'precipitation'],
    });
    const error = await wireError(openmeteoGetHistoricalTool, input);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'request_too_large',
        recovery: { hint: expect.stringContaining('Narrow the request') },
      },
    });
    expect(error.message).toContain('too much data at once');
    expect(error.message).toContain('shorter start_date–end_date range');
    expect(error.message).not.toMatch(/exact Open-Meteo API name/);
  });

  it("throws date_out_of_range for the archive's start_date range rejection", async () => {
    // Verbatim from the live archive endpoint for a start_date before its first day.
    mockGetHistorical.mockResolvedValue({
      ...MOCK_RESPONSE,
      error: true,
      reason: "Parameter 'start_date' is out of allowed range from 1940-01-01 to 2026-11-10",
    });
    const ctx = createMockContext({ errors: openmeteoGetHistoricalTool.errors });
    const input = openmeteoGetHistoricalTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      start_date: '2024-07-01',
      end_date: '2024-07-02',
      daily_variables: ['temperature_2m_max'],
    });
    await expect(openmeteoGetHistoricalTool.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'date_out_of_range' },
    });
  });

  it('spills to DataCanvas and sets truncated=true when the payload exceeds the inline budget', async () => {
    const days = 2000;
    const time = dailyDates(days);
    const temperature_2m_max = Array.from({ length: days }, (_, i) => 10 + (i % 20) + 0.5);

    mockGetHistorical.mockResolvedValue({
      ...MOCK_RESPONSE,
      daily_units: { time: 'iso8601', temperature_2m_max: '°C' },
      daily: { time, temperature_2m_max },
    });

    // Configure spillover mock to simulate a successful spill
    const previewRows = time.slice(0, 5).map((t, i) => ({ time: t, temperature_2m_max: 10 + i }));
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: days, tableName: 'spilled_abc123' },
      previewRows,
    });

    // Enable canvas
    const mockInstance = { canvasId: 'canvas-test-123' };
    const mockCanvas = { acquire: vi.fn().mockResolvedValue(mockInstance) };
    mockCanvasInstance = mockCanvas;

    const ctx = createMockContext({ errors: openmeteoGetHistoricalTool.errors });
    const input = openmeteoGetHistoricalTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      start_date: '2022-01-01',
      end_date: '2023-05-17',
      daily_variables: ['temperature_2m_max'],
    });

    const result = await openmeteoGetHistoricalTool.handler(input, ctx);

    expect(mockCanvas.acquire).toHaveBeenCalled();
    expect(mockSpillover).toHaveBeenCalled();
    expect(result.truncated).toBe(true);
    expect(result.canvas_id).toBe('canvas-test-123');
    expect(result.record_count).toBe(days);
    expect(result.table_name).toBe('spilled_abc123'); // #18: exact staged table name surfaced
  });

  it('carries daily rows in the canvas-branch preview of a wide hourly range (#36)', async () => {
    /*
     * The canvas branch used to split spillover()'s previewRows by timestamp shape.
     * Those rows are drained from the head of the concatenated [...hourly, ...daily]
     * array, so on a multi-year hourly range every one of them is hourly and `daily`
     * came back empty even though the staged table held every daily row.
     */
    const hourlyTime = hourlyTimes(43_848);
    const dailyTime = dailyDates(1827, '2020-01-01');
    mockGetHistorical.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly_units: { time: 'iso8601', temperature_2m: '°C', precipitation: 'mm' },
      daily_units: { time: 'iso8601', precipitation_sum: 'mm' },
      hourly: {
        time: hourlyTime,
        temperature_2m: hourlyTime.map((_, i) => 3.5 + (i % 10)),
        precipitation: hourlyTime.map((_, i) => (i % 3 === 0 ? 0.5 : 0)),
      },
      daily: {
        time: dailyTime,
        precipitation_sum: dailyTime.map((_, i) => (i % 4 === 0 ? 1.2 : 0)),
      },
    });
    // What spillover() actually drains: a budget's worth of leading hourly rows.
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: {
        rowCount: hourlyTime.length + dailyTime.length,
        tableName: 'spilled_hist_mix',
      },
      previewRows: hourlyTime.slice(0, 500).map((t) => ({ time: t, temperature_2m: 3.5 })),
    });
    mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-hist-mix' }) };

    const ctx = createMockContext({ errors: openmeteoGetHistoricalTool.errors });
    const input = openmeteoGetHistoricalTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      start_date: '2020-01-01',
      end_date: '2024-12-31',
      hourly_variables: ['temperature_2m', 'precipitation'],
      daily_variables: ['precipitation_sum'],
    });
    const result = await openmeteoGetHistoricalTool.handler(input, ctx);

    expect(result.truncated).toBe(true);
    expect(result.canvas_id).toBe('canvas-hist-mix');
    expect(result.hourly?.length ?? 0).toBeGreaterThan(0);
    expect(result.daily?.length ?? 0).toBeGreaterThan(0);
    expect(result.daily?.[0]).toMatchObject({ time: dailyTime[0] });
    // Cadences split correctly, and the pair shares one budget.
    expect(result.hourly?.every((r) => String(r.time).includes('T'))).toBe(true);
    expect(result.daily?.every((r) => !String(r.time).includes('T'))).toBe(true);
    expect(
      JSON.stringify(result.hourly ?? []).length + JSON.stringify(result.daily ?? []).length,
    ).toBeLessThanOrEqual(rowBudgetFor(result));
    expect(result.record_count).toBe(hourlyTime.length + dailyTime.length);
  });

  it('stages on its own budget decision rather than re-asking spillover (#41)', async () => {
    // spillover() measures rows by JSON length alone, where this server's ceiling also
    // charges the row separators and the wider markdown rendering. Handing it the same
    // budget would let it decline a set the ceiling already rejected and return the
    // whole thing inline under truncated: false — the overshoot the ceiling exists to
    // prevent. It is told to stage instead, and truncated follows the decision made here.
    const days = 2000;
    const time = dailyDates(days);

    mockGetHistorical.mockResolvedValue({
      ...MOCK_RESPONSE,
      daily_units: { time: 'iso8601', temperature_2m_max: '°C' },
      daily: { time, temperature_2m_max: time.map((_, i) => 10 + (i % 20) + 0.5) },
    });
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: days, tableName: 'spilled_hi02' },
      previewRows: [],
    });
    mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-hi-2' }) };

    const ctx = createMockContext({ errors: openmeteoGetHistoricalTool.errors });
    const input = openmeteoGetHistoricalTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      start_date: '2022-01-01',
      end_date: '2027-06-23',
      daily_variables: ['temperature_2m_max'],
    });

    const result = await openmeteoGetHistoricalTool.handler(input, ctx);

    const [opts] = mockSpillover.mock.calls[0] as [{ previewChars: number }];
    expect(opts.previewChars).toBe(1);
    expect(result.truncated).toBe(true);
    expect(result.canvas_id).toBe('canvas-hi-2');
    expect(result.table_name).toBe('spilled_hi02');
    expect(result.record_count).toBe(days);
  });

  it('returns inline without touching a canvas when the payload fits', async () => {
    const days = 500;
    const time = dailyDates(days, '2023-01-01');
    const temperature_2m_max = Array.from({ length: days }, () => 15.0);

    mockGetHistorical.mockResolvedValue({
      ...MOCK_RESPONSE,
      daily_units: { time: 'iso8601', temperature_2m_max: '°C' },
      daily: { time, temperature_2m_max },
    });

    const acquire = vi.fn();
    mockCanvasInstance = { acquire };

    const ctx = createMockContext({ errors: openmeteoGetHistoricalTool.errors });
    const input = openmeteoGetHistoricalTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      start_date: '2023-01-01',
      end_date: '2024-05-15',
      daily_variables: ['temperature_2m_max'],
    });

    const result = await openmeteoGetHistoricalTool.handler(input, ctx);
    expect(result.truncated).toBe(false);
    expect(result.canvas_id).toBeUndefined();
    expect(result.record_count).toBe(500);
    expect(result.daily).toHaveLength(500);
    expect(result.table_name).toBeUndefined(); // #18: no table name on the non-spill path
    // A result that fits must not mint a canvas — an acquired-but-unused canvas
    // holds a per-tenant slot the caller never learns about.
    expect(acquire).not.toHaveBeenCalled();
  });

  it('spills a wide multi-variable pull that sits below 500 rows', async () => {
    // #23: 480 hourly rows × 18 variables — the old row-count gate let this return
    // ~188 KB inline with no canvas_id and no retrieval path.
    const rows = 480;
    const time = hourlyTimes(rows);
    const hourly: Record<string, unknown> = { time };
    for (let v = 0; v < 18; v++) {
      hourly[`weather_variable_number_${v}`] = time.map((_, i) => 100.5 + v + (i % 7));
    }

    mockGetHistorical.mockResolvedValue({ ...MOCK_RESPONSE, daily: undefined, hourly });
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: rows, tableName: 'spilled_wide' },
      previewRows: [],
    });
    mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-wide' }) };

    const ctx = createMockContext({ errors: openmeteoGetHistoricalTool.errors });
    const input = openmeteoGetHistoricalTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      start_date: '2023-01-01',
      end_date: '2023-01-20',
      hourly_variables: ['temperature_2m'],
    });

    const result = await openmeteoGetHistoricalTool.handler(input, ctx);
    expect(rows).toBeLessThan(500);
    expect(result.truncated).toBe(true);
    expect(result.canvas_id).toBe('canvas-wide');
    expect(result.table_name).toBe('spilled_wide');
  });

  it('covers both cadences in the spill schema when hourly and daily are requested', async () => {
    // #22: hourly records are concatenated ahead of daily ones, so a preview-sized
    // sniff window never reaches a daily row and precipitation_sum is never created.
    const hourlyTime = hourlyTimes(2160);
    const dailyTime = dailyDates(90, '2023-01-01');

    mockGetHistorical.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly_units: { time: 'iso8601', temperature_2m: '°C' },
      daily_units: { time: 'iso8601', precipitation_sum: 'mm', sunrise: 'iso8601' },
      hourly: { time: hourlyTime, temperature_2m: hourlyTime.map((_, i) => 3.5 + (i % 10)) },
      daily: {
        time: dailyTime,
        // Live shape: precipitation is mostly whole zeros with fractional readings
        // mixed in, and sunrise is an ISO 8601 string rather than a number.
        precipitation_sum: dailyTime.map((_, i) => (i % 3 === 0 ? 0.5 : 0)),
        sunrise: dailyTime.map((d) => `${d}T08:57`),
      },
    });
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: hourlyTime.length + dailyTime.length, tableName: 'spilled_union' },
      previewRows: [],
    });
    mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-union' }) };

    const ctx = createMockContext({ errors: openmeteoGetHistoricalTool.errors });
    const input = openmeteoGetHistoricalTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      start_date: '2023-01-01',
      end_date: '2023-04-01',
      hourly_variables: ['temperature_2m'],
      daily_variables: ['precipitation_sum', 'sunrise'],
    });
    await openmeteoGetHistoricalTool.handler(input, ctx);

    const columns = spilledSchema().map((c) => c.name);
    expect(columns).toEqual(['time', 'temperature_2m', 'precipitation_sum', 'sunrise']);
    expect(spilledSchemaType('temperature_2m')).toBe('DOUBLE');
    // Daily-only column survives, and keeps a numeric type despite its leading zeros.
    expect(spilledSchemaType('precipitation_sum')).toBe('DOUBLE');
    // A genuinely string-valued daily variable stays VARCHAR.
    expect(spilledSchemaType('sunrise')).toBe('VARCHAR');
  });

  it('formats output with attribution', () => {
    const blocks = openmeteoGetHistoricalTool.format!({
      latitude: 47.6,
      longitude: -122.3,
      elevation: 59,
      timezone: 'America/Los_Angeles',
      utc_offset_seconds: -25200,
      date_range: { start: '2024-07-01', end: '2024-07-02' },
      record_count: 2,
      daily: [{ time: '2024-07-01', temperature_2m_max: 22.5 }],
      hourly_units: undefined,
      daily_units: { temperature_2m_max: '°C' },
      canvas_id: undefined,
      truncated: false,
    });
    // The omitted-models default is Open-Meteo's Best Match blend, not pure ERA5 (#37).
    expect(firstText(blocks)).toContain('Best Match');
    expect(firstText(blocks)).toContain('Open-Meteo.com');
  });

  it('formats truncated result with canvas_id notice', () => {
    const blocks = openmeteoGetHistoricalTool.format!({
      latitude: 47.6,
      longitude: -122.3,
      elevation: 59,
      timezone: 'America/Los_Angeles',
      utc_offset_seconds: -25200,
      date_range: { start: '2020-01-01', end: '2025-12-31' },
      record_count: 43800,
      daily: [{ time: '2020-01-01', temperature_2m_max: 5.0 }],
      hourly_units: undefined,
      daily_units: { temperature_2m_max: '°C' },
      canvas_id: 'canvas-xyz-789',
      table_name: 'spilled_hist789',
      truncated: true,
    });
    expect(firstText(blocks)).toContain('canvas-xyz-789');
    expect(firstText(blocks)).toContain('spilled_hist789'); // #18: table name named in the hint
    // Format uses bold label: **Truncated:** true
    expect(firstText(blocks)).toContain('Truncated:');
    expect(firstText(blocks)).toContain('true');
  });

  it('reports the staged total (record_count), not the preview length, in the truncated hourly heading', () => {
    // #13: with truncation, result.hourly is a preview slice — the heading must not
    // read the preview length as the dataset size. A 2-row preview of a 2184-row
    // staged table should say "of 2184 total", never "of 2".
    const blocks = openmeteoGetHistoricalTool.format!({
      latitude: 47.6,
      longitude: -122.3,
      elevation: 59,
      timezone: 'America/Los_Angeles',
      utc_offset_seconds: -25200,
      date_range: { start: '2024-01-01', end: '2024-03-31' },
      record_count: 2184,
      hourly: [
        { time: '2024-01-01T00:00', temperature_2m: 5.2 },
        { time: '2024-01-01T01:00', temperature_2m: 4.8 },
      ],
      daily: undefined,
      hourly_units: { temperature_2m: '°C' },
      daily_units: undefined,
      canvas_id: 'canvas-hist-1',
      table_name: 'spilled_hist1',
      truncated: true,
    });
    const text = firstText(blocks) ?? '';
    expect(text).toContain('2 shown of 2184 total');
    expect(text).not.toMatch(/### Hourly \(first \d+ of 2\)/);
  });

  it('renders every hourly row (non-truncated) with no cap or "…and N more" (format parity)', () => {
    // 60 rows is above the former 48-row render cap.
    const hourly = Array.from({ length: 60 }, (_, i) => ({
      time: `2024-07-01T00:00+${i}`,
      temperature_2m: 1000 + i,
    }));
    const text = firstText(
      openmeteoGetHistoricalTool.format!({
        latitude: 47.6,
        longitude: -122.3,
        elevation: 59,
        timezone: 'America/Los_Angeles',
        utc_offset_seconds: -25200,
        date_range: { start: '2024-07-01', end: '2024-07-03' },
        record_count: 60,
        hourly,
        daily: undefined,
        hourly_units: { temperature_2m: '°C' },
        daily_units: undefined,
        canvas_id: undefined,
        table_name: undefined,
        truncated: false,
      }),
    );
    expect(text).toContain('### Hourly (60 records)');
    expect(text).toContain('temperature_2m: 1000');
    expect(text).toContain('temperature_2m: 1059'); // last row — not sliced at 48
    expect(text).not.toMatch(/and \d+ more/);
  });

  it('renders the full spillover preview (truncated) — shown count is the preview length, not the old 48 cap', () => {
    // 60-row preview of a 5000-row staged table: every preview row renders and the
    // heading reports the staged total (record_count), not the preview length.
    const hourly = Array.from({ length: 60 }, (_, i) => ({
      time: `2024-07-01T00:00+${i}`,
      temperature_2m: 2000 + i,
    }));
    const text = firstText(
      openmeteoGetHistoricalTool.format!({
        latitude: 47.6,
        longitude: -122.3,
        elevation: 59,
        timezone: 'America/Los_Angeles',
        utc_offset_seconds: -25200,
        date_range: { start: '2024-01-01', end: '2024-12-31' },
        record_count: 5000,
        hourly,
        daily: undefined,
        hourly_units: { temperature_2m: '°C' },
        daily_units: undefined,
        canvas_id: 'canvas-hist-big',
        table_name: 'spilled_histbig',
        truncated: true,
      }),
    );
    expect(text).toContain('### Hourly (preview — 60 shown of 5000 total rows on canvas)');
    expect(text).toContain('temperature_2m: 2000');
    expect(text).toContain('temperature_2m: 2059'); // full preview rendered, not capped at 48
    expect(text).toContain('spilled_histbig'); // #18: table name in the hint
    expect(text).not.toMatch(/and \d+ more/);
  });
  it('bounds the preview and sets truncated=true when the payload is oversized and canvas is disabled', async () => {
    // #28: the budget check used to act only inside the `if (canvas)` branch, so a
    // deployment with DataCanvas off (CANVAS_PROVIDER_TYPE=none) fell through to an unbounded
    // inline return carrying truncated: false — the field a client reads to decide
    // whether anything is missing.
    const hourlyTime = hourlyTimes(43_848);
    const dailyTime = dailyDates(1827, '2020-01-01');

    mockGetHistorical.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly_units: { time: 'iso8601', temperature_2m: '°C', precipitation: 'mm' },
      daily_units: { time: 'iso8601', precipitation_sum: 'mm' },
      hourly: {
        time: hourlyTime,
        temperature_2m: hourlyTime.map((_, i) => 3.5 + (i % 10)),
        precipitation: hourlyTime.map((_, i) => (i % 3 === 0 ? 0.5 : 0)),
      },
      daily: {
        time: dailyTime,
        precipitation_sum: dailyTime.map((_, i) => (i % 4 === 0 ? 1.2 : 0)),
      },
    });
    mockCanvasInstance = undefined; // CANVAS_PROVIDER_TYPE=none

    const ctx = createMockContext({ errors: openmeteoGetHistoricalTool.errors });
    const input = openmeteoGetHistoricalTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      start_date: '2020-01-01',
      end_date: '2024-12-31',
      hourly_variables: ['temperature_2m', 'precipitation'],
      daily_variables: ['precipitation_sum'],
    });
    const result = await openmeteoGetHistoricalTool.handler(input, ctx);

    expect(result.truncated).toBe(true);
    expect(result.canvas_id).toBeUndefined();
    expect(result.table_name).toBeUndefined();
    expect(mockSpillover).not.toHaveBeenCalled();
    // Bounded by the same budget the canvas path measures against.
    const previewRows = (result.hourly?.length ?? 0) + (result.daily?.length ?? 0);
    expect(previewRows).toBeLessThan(hourlyTime.length + dailyTime.length);
    expect(
      JSON.stringify([...(result.hourly ?? []), ...(result.daily ?? [])]).length,
    ).toBeLessThanOrEqual(rowBudgetFor(result));
    // record_count stays the full upstream total, not the preview length.
    expect(result.record_count).toBe(hourlyTime.length + dailyTime.length);
    // #32: each cadence carries rows. One preview over the concatenated set spends
    // the whole budget on the leading hourly rows and returns an empty daily array.
    expect(result.hourly?.length ?? 0).toBeGreaterThan(0);
    expect(result.daily?.length ?? 0).toBeGreaterThan(0);
    expect(result.daily?.[0]).toMatchObject({ time: dailyTime[0] });
    // Cadences are split by timestamp shape, same as the canvas path.
    expect(result.hourly?.every((r) => String(r.time).includes('T'))).toBe(true);
    expect(result.daily?.every((r) => !String(r.time).includes('T'))).toBe(true);
  });

  it('names the disabled canvas and the narrowing levers in the truncated no-canvas format()', () => {
    const text = firstText(
      openmeteoGetHistoricalTool.format!({
        latitude: 47.6,
        longitude: -122.3,
        elevation: 59,
        timezone: 'America/Los_Angeles',
        utc_offset_seconds: -25200,
        date_range: { start: '2020-01-01', end: '2024-12-31' },
        record_count: 43_848,
        hourly: [{ time: '2020-01-01T00:00', temperature_2m: 5.2 }],
        daily: undefined,
        hourly_units: { temperature_2m: '°C' },
        daily_units: undefined,
        canvas_id: undefined,
        table_name: undefined,
        truncated: true,
      }),
    );
    // The short line only (#55) — the full disclosure reaches content[] via the notice trailer.
    expect(text).toContain('bounded preview only; no canvas_id (DataCanvas disabled)');
    expect(text).not.toContain('CANVAS_PROVIDER_TYPE');
    expect(text).toContain('start_date–end_date');
    // Heading reports the upstream total and does not claim a canvas holds it.
    expect(text).toContain('1 shown of 43848 total rows)');
    expect(text).not.toContain('total rows on canvas');
  });

  // --- inline size ceiling (#41), canvas pointer (#44), coverage gaps (#40) ---

  /** A multi-year ERA5 pull: 12 hourly variables plus a daily summary. */
  const wideArchive = () => {
    const hourlyTime = hourlyTimes(8760);
    const dailyTime = dailyDates(365);
    const hourly: Record<string, (number | null)[] | string[]> = { time: hourlyTime };
    const hourlyUnits: Record<string, string> = { time: 'iso8601' };
    for (const variable of [
      'temperature_2m',
      'precipitation',
      'wind_speed_10m',
      'relative_humidity_2m',
      'cloud_cover',
      'dew_point_2m',
      'surface_pressure',
      'soil_moisture_0_to_7cm',
      'soil_temperature_0_to_7cm',
      'shortwave_radiation',
      'wind_gusts_10m',
      'wind_direction_10m',
    ]) {
      hourly[variable] = hourlyTime.map((_, row) => 100.5 + (row % 17));
      hourlyUnits[variable] = '°C';
    }
    const daily: Record<string, (number | null)[] | string[]> = {
      time: dailyTime,
      temperature_2m_max: dailyTime.map((_, row) => 15.5 + (row % 12)),
      precipitation_sum: dailyTime.map((_, row) => (row % 3 === 0 ? 1.4 : 0)),
    };
    return {
      hourly,
      hourlyUnits,
      daily,
      dailyUnits: { time: 'iso8601', temperature_2m_max: '°C', precipitation_sum: 'mm' },
    };
  };

  const wideInput = () =>
    openmeteoGetHistoricalTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      start_date: '2023-01-01',
      end_date: '2023-12-31',
      hourly_variables: [
        'temperature_2m',
        'precipitation',
        'wind_speed_10m',
        'relative_humidity_2m',
        'cloud_cover',
        'dew_point_2m',
        'surface_pressure',
        'soil_moisture_0_to_7cm',
        'soil_temperature_0_to_7cm',
        'shortwave_radiation',
        'wind_gusts_10m',
        'wind_direction_10m',
      ],
      daily_variables: ['temperature_2m_max', 'precipitation_sum'],
    });

  it('keeps both inline surfaces inside the ceiling when the spill stages (#41)', async () => {
    const { hourly, hourlyUnits, daily, dailyUnits } = wideArchive();
    mockGetHistorical.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly_units: hourlyUnits,
      daily_units: dailyUnits,
      hourly,
      daily,
    });
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: 9125, tableName: 'spilled_hi41' },
      previewRows: [],
    });
    mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-hi-41' }) };

    const ctx = createMockContext({ errors: openmeteoGetHistoricalTool.errors });
    const result = await openmeteoGetHistoricalTool.handler(wideInput(), ctx);

    expect(result.truncated).toBe(true);
    expect(structuredSize(result, ctx)).toBeLessThanOrEqual(INLINE_CHARS);
    expect(firstText(openmeteoGetHistoricalTool.format!(result)).length).toBeLessThanOrEqual(
      INLINE_CHARS,
    );
  });

  it('keeps both inline surfaces inside the ceiling with canvas disabled (#41)', async () => {
    const { hourly, hourlyUnits, daily, dailyUnits } = wideArchive();
    mockGetHistorical.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly_units: hourlyUnits,
      daily_units: dailyUnits,
      hourly,
      daily,
    });
    mockCanvasInstance = undefined;

    const ctx = createMockContext({ errors: openmeteoGetHistoricalTool.errors });
    const result = await openmeteoGetHistoricalTool.handler(wideInput(), ctx);

    expect(result.truncated).toBe(true);
    expect(structuredSize(result, ctx)).toBeLessThanOrEqual(INLINE_CHARS);
    expect(firstText(openmeteoGetHistoricalTool.format!(result)).length).toBeLessThanOrEqual(
      INLINE_CHARS,
    );
  });

  it('names openmeteo_dataframe_describe before openmeteo_dataframe_query on both surfaces (#44)', async () => {
    const { hourly, hourlyUnits, daily, dailyUnits } = wideArchive();
    mockGetHistorical.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly_units: hourlyUnits,
      daily_units: dailyUnits,
      hourly,
      daily,
    });
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: 9125, tableName: 'spilled_hi44' },
      previewRows: [],
    });
    mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-hi-44' }) };

    const ctx = createMockContext({ errors: openmeteoGetHistoricalTool.errors });
    const result = await openmeteoGetHistoricalTool.handler(wideInput(), ctx);

    const notice = String(getEnrichment(ctx).notice);
    expect(notice).toContain('spilled_hi44');
    expect(notice.indexOf('openmeteo_dataframe_describe')).toBeGreaterThanOrEqual(0);
    expect(notice.indexOf('openmeteo_dataframe_describe')).toBeLessThan(
      notice.indexOf('openmeteo_dataframe_query'),
    );

    const text = firstText(openmeteoGetHistoricalTool.format!(result));
    expect(text.indexOf('openmeteo_dataframe_describe')).toBeGreaterThanOrEqual(0);
    expect(text.indexOf('openmeteo_dataframe_describe')).toBeLessThan(
      text.indexOf('openmeteo_dataframe_query'),
    );
  });

  it('keeps the unserved-column warning when the canvas pointer fires in the same call (#44)', async () => {
    const { hourly, hourlyUnits, daily, dailyUnits } = wideArchive();
    mockGetHistorical.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly_units: { ...hourlyUnits, uv_index: 'undefined' },
      daily_units: dailyUnits,
      hourly: { ...hourly, uv_index: (hourly.time as string[]).map(() => null) },
      daily,
    });
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: 9125, tableName: 'spilled_hi44b' },
      previewRows: [],
    });
    mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-hi-44b' }) };

    const ctx = createMockContext({ errors: openmeteoGetHistoricalTool.errors });
    await openmeteoGetHistoricalTool.handler(wideInput(), ctx);

    const notice = String(getEnrichment(ctx).notice);
    expect(notice).toContain('uv_index returned no data');
    expect(notice).toContain('openmeteo_dataframe_describe');
  });

  it('reports an ERA5 variable with no values across the requested range (#40)', async () => {
    // Not every ERA5 variable is populated for every grid point and era; the unit
    // stays real, so only a coverage notice distinguishes this from a populated pull.
    const time = hourlyTimes(48);
    mockGetHistorical.mockResolvedValue({
      ...MOCK_RESPONSE,
      daily: undefined,
      daily_units: undefined,
      hourly_units: { time: 'iso8601', temperature_2m: '°C', snow_depth: 'm' },
      hourly: {
        time,
        temperature_2m: time.map((_, row) => 5 + (row % 6)),
        snow_depth: time.map(() => null),
      },
    });

    const ctx = createMockContext({ errors: openmeteoGetHistoricalTool.errors });
    const result = await openmeteoGetHistoricalTool.handler(
      openmeteoGetHistoricalTool.input.parse({
        latitude: 47.6062,
        longitude: -122.3321,
        start_date: '2023-01-01',
        end_date: '2023-01-02',
        hourly_variables: ['temperature_2m', 'snow_depth'],
      }),
      ctx,
    );

    const notice = String(getEnrichment(ctx).notice);
    expect(notice).toContain('No hourly data for snow_depth');
    expect(notice).not.toContain('temperature_2m');
    expect(result.record_count).toBe(48);
  });

  // --- no-canvas disclosure (#51), unrequested cadence (#53) -----------------

  const stageOnCanvas = (rowCount: number) => {
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount, tableName: 'spilled_hi53' },
      previewRows: [],
    });
    mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-hi-53' }) };
  };

  it.each([
    ['canvas enabled', true],
    ['canvas disabled', false],
  ])('omits daily on a truncated hourly-only request — %s (#53)', async (_label, canvasEnabled) => {
    const { hourly, hourlyUnits } = wideArchive();
    mockGetHistorical.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly_units: hourlyUnits,
      hourly,
      daily_units: undefined,
      daily: undefined,
    });
    if (canvasEnabled) stageOnCanvas(8760);
    else mockCanvasInstance = undefined;

    const ctx = createMockContext({ errors: openmeteoGetHistoricalTool.errors });
    const result = await openmeteoGetHistoricalTool.handler(
      openmeteoGetHistoricalTool.input.parse({
        latitude: 47.6062,
        longitude: -122.3321,
        start_date: '2023-01-01',
        end_date: '2023-12-31',
        hourly_variables: ['temperature_2m', 'precipitation'],
      }),
      ctx,
    );

    expect(result.truncated).toBe(true);
    expect(result.daily).toBeUndefined();
    expect(result.hourly?.length ?? 0).toBeGreaterThan(0);
    expect(firstText(openmeteoGetHistoricalTool.format!(result))).not.toContain('### Daily');
  });

  it.each([
    ['canvas enabled', true],
    ['canvas disabled', false],
  ])('omits hourly on a truncated daily-only request — %s (#53)', async (_label, canvasEnabled) => {
    // The live symmetric repro: 12,784 daily records over 1990–2024, no hourly_variables.
    const time = dailyDates(12_784, '1990-01-01');
    const daily: Record<string, (number | null)[] | string[]> = { time };
    const dailyUnits: Record<string, string> = { time: 'iso8601' };
    for (const variable of [
      'temperature_2m_max',
      'temperature_2m_min',
      'precipitation_sum',
      'wind_speed_10m_max',
      'sunrise',
      'sunset',
    ]) {
      daily[variable] = time.map((_, row) => 10.5 + (row % 20));
      dailyUnits[variable] = '°C';
    }
    mockGetHistorical.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly_units: undefined,
      hourly: undefined,
      daily_units: dailyUnits,
      daily,
    });
    if (canvasEnabled) stageOnCanvas(time.length);
    else mockCanvasInstance = undefined;

    const ctx = createMockContext({ errors: openmeteoGetHistoricalTool.errors });
    const result = await openmeteoGetHistoricalTool.handler(
      openmeteoGetHistoricalTool.input.parse({
        latitude: 47.6062,
        longitude: -122.3321,
        start_date: '1990-01-01',
        end_date: '2024-12-31',
        daily_variables: [
          'temperature_2m_max',
          'temperature_2m_min',
          'precipitation_sum',
          'wind_speed_10m_max',
          'sunrise',
          'sunset',
        ],
      }),
      ctx,
    );

    expect(result.truncated).toBe(true);
    expect(result.hourly).toBeUndefined();
    expect(result.daily?.length ?? 0).toBeGreaterThan(0);
    expect(firstText(openmeteoGetHistoricalTool.format!(result))).not.toContain('### Hourly');
  });

  it('discloses the disabled canvas in the notice and once across content[] (#51, #55)', async () => {
    const { hourly, hourlyUnits, daily, dailyUnits } = wideArchive();
    mockGetHistorical.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly_units: hourlyUnits,
      daily_units: dailyUnits,
      hourly,
      daily,
    });
    mockCanvasInstance = undefined; // CANVAS_PROVIDER_TYPE=none

    const result = await runToolContract(openmeteoGetHistoricalTool, wideInput());

    expectNoCanvasDisclosureOnce(result, 'a shorter start_date–end_date range');
  });
});

describe('openmeteoGetHistoricalTool archive model selection (#37)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCanvasInstance = undefined;
  });

  const call = async (extra: Record<string, unknown> = {}) => {
    mockGetHistorical.mockResolvedValue(MOCK_RESPONSE);
    const ctx = createMockContext({ errors: openmeteoGetHistoricalTool.errors });
    const input = openmeteoGetHistoricalTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      start_date: '2024-07-01',
      end_date: '2024-07-02',
      daily_variables: ['temperature_2m_max'],
      ...extra,
    });
    const result = await openmeteoGetHistoricalTool.handler(input, ctx);
    return { result, params: mockGetHistorical.mock.calls[0]?.[2] as { models?: string[] } };
  };

  it('omits models upstream and reports no model selection when none was requested', async () => {
    const { result, params } = await call();
    expect(params.models).toBeUndefined();
    expect(result.models).toBeUndefined();
    expect(() => openmeteoGetHistoricalTool.output.parse(result)).not.toThrow();
  });

  it('forwards a requested model and echoes it on structuredContent', async () => {
    const { result, params } = await call({ models: ['era5'] });
    expect(params.models).toEqual(['era5']);
    expect(result.models).toEqual(['era5']);
  });

  it('forwards several models and echoes the full selection', async () => {
    const { result, params } = await call({ models: ['era5', 'era5_land'] });
    expect(params.models).toEqual(['era5', 'era5_land']);
    expect(result.models).toEqual(['era5', 'era5_land']);
  });

  it('treats an empty models array as no selection', async () => {
    const { result } = await call({ models: [] });
    expect(result.models).toBeUndefined();
  });

  it('echoes padded model names trimmed and drops blank ones (#62)', async () => {
    const { result, params } = await call({ models: [' era5 ', '', 'era5_land '] });
    expect(params.models).toEqual(['era5', 'era5_land']);
    expect(openmeteoGetHistoricalTool.output.parse(result).models).toEqual(['era5', 'era5_land']);
    const text = firstText(openmeteoGetHistoricalTool.format!(result));
    expect(text).toContain('era5, era5_land');
    expect(text).not.toContain(' era5 ');
  });

  it.each([[['']], [[' ', '\t']]])(
    'treats a blank-only models list %j as no selection (#62)',
    async (models) => {
      const { result, params } = await call({ models });
      expect(params.models).toBeUndefined();
      expect(openmeteoGetHistoricalTool.output.parse(result).models).toBeUndefined();
    },
  );

  it('sends an unadvertised model upstream rather than rejecting it locally', async () => {
    // Same posture as the ensemble and climate tools: Open-Meteo stays the authority.
    const { params } = await call({ models: ['a_model_open_meteo_added_later'] });
    expect(params.models).toEqual(['a_model_open_meteo_added_later']);
  });

  it('leaves the models array uncapped by default (#127) and caps at 8 under OPENMETEO_CLAMP_LIMITS=false', async () => {
    const nineModels = {
      latitude: 47.6,
      longitude: -122.3,
      start_date: '2024-07-01',
      end_date: '2024-07-02',
      daily_variables: ['temperature_2m_max'],
      models: Array.from({ length: 9 }, (_, i) => `m${i}`),
    };
    expect(openmeteoGetHistoricalTool.input.safeParse(nineModels).success).toBe(true);

    vi.stubEnv('OPENMETEO_CLAMP_LIMITS', 'false');
    try {
      vi.resetModules();
      const { openmeteoGetHistoricalTool: strictTool } = await import(
        '@/mcp-server/tools/definitions/get-historical.tool.js'
      );
      expect(() => strictTool.input.parse(nineModels)).toThrow();
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it('frames an upstream model rejection as a variable-or-model error', async () => {
    mockGetHistorical.mockResolvedValue({
      error: true,
      reason: 'Cannot initialize Era5Variable from invalid String value bogus_model',
    });
    const ctx = createMockContext({ errors: openmeteoGetHistoricalTool.errors });
    const input = openmeteoGetHistoricalTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      start_date: '2024-07-01',
      end_date: '2024-07-02',
      daily_variables: ['temperature_2m_max'],
      models: ['bogus_model'],
    });
    const error = (await Promise.resolve()
      .then(() => openmeteoGetHistoricalTool.handler(input, ctx))
      .catch((e: unknown) => e)) as { code: number; message: string; data: { reason: string } };
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.data.reason).toBe('invalid_variable');
    expect(error.message).toContain('bogus_model');
    expect(error.message).toMatch(/model/i);
  });

  it('renders the selected models on the content[] surface', async () => {
    const { result } = await call({ models: ['era5', 'cerra'] });
    const text = firstText(openmeteoGetHistoricalTool.format!(result));
    expect(text).toContain('era5');
    expect(text).toContain('cerra');
  });

  it('adds no notice for a single model or an omitted models list (#83)', async () => {
    // One model answers with plain column names, and so does Best Match: nothing to attribute.
    for (const extra of [{ models: ['era5'] }, {}]) {
      mockGetHistorical.mockResolvedValue(MOCK_RESPONSE);
      const result = await runToolContract(openmeteoGetHistoricalTool, {
        latitude: 47.6,
        longitude: -122.3,
        start_date: '2024-07-01',
        end_date: '2024-07-02',
        daily_variables: ['temperature_2m_max', 'precipitation_sum'],
        ...extra,
      });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).not.toHaveProperty('notice');
    }
  });

  /**
   * Live archive shape for era5,cerra at Seattle: cerra dropped, plain column names.
   * Answered in PST, the offset its January dates observe, so no daily-boundary sentence
   * joins the notice these cases pin.
   */
  const ERA5_CERRA_SEATTLE = {
    ...MOCK_RESPONSE,
    utc_offset_seconds: -28800,
    timezone_abbreviation: 'GMT-8',
    latitude: 47.5,
    longitude: -122.25,
    daily_units: { time: 'iso8601', temperature_2m_max: '°C' },
    daily: { time: ['2024-01-01', '2024-01-02'], temperature_2m_max: [8.1, 8.2] },
  };

  const seattleCall = (models: string[]) =>
    runToolContract(openmeteoGetHistoricalTool, {
      latitude: 47.6,
      longitude: -122.33,
      start_date: '2024-01-01',
      end_date: '2024-01-02',
      daily_variables: ['temperature_2m_max'],
      models,
    });

  it('says the unsuffixed columns of a multi-model request are unattributable, naming cerra (#83)', async () => {
    mockGetHistorical.mockResolvedValue(ERA5_CERRA_SEATTLE);

    const result = await seattleCall(['era5', 'cerra']);

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as {
      daily: Record<string, unknown>[];
      models: string[];
      notice?: string;
    };
    // The data and the echo are untouched — the notice is what tells the caller.
    expect(structured.models).toEqual(['era5', 'cerra']);
    expect(structured.daily).toEqual([
      { time: '2024-01-01', temperature_2m_max: 8.1 },
      { time: '2024-01-02', temperature_2m_max: 8.2 },
    ]);
    expect(structured.notice).toContain(
      'temperature_2m_max came back without a model suffix although 2 models were requested',
    );
    expect(structured.notice).toContain('unattributable');
    expect(structured.notice).toContain('one of era5, cerra');
    const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
    expect(text).toContain('unattributable');
    expect(text).toContain('one of era5, cerra');
  });

  it('names only the dropped model when the others come back suffixed (#83)', async () => {
    mockGetHistorical.mockResolvedValue({
      ...ERA5_CERRA_SEATTLE,
      daily_units: {
        time: 'iso8601',
        temperature_2m_max_era5: '°C',
        temperature_2m_max_era5_land: '°C',
      },
      daily: {
        time: ['2024-01-01', '2024-01-02'],
        temperature_2m_max_era5: [8.1, 8.2],
        temperature_2m_max_era5_land: [7.9, 8.0],
      },
    });

    const result = await seattleCall(['era5', 'era5_land', 'cerra']);

    const notice = (result.structuredContent as { notice?: string }).notice ?? '';
    expect(notice).toContain('Open-Meteo returned no columns for cerra');
    expect(notice).toContain('compares only era5, era5_land');
    expect(notice).not.toContain('unattributable');
  });

  it('says which model does not serve a variable rather than blaming the cadence (#83)', async () => {
    mockGetHistorical.mockResolvedValue({
      ...ERA5_CERRA_SEATTLE,
      daily_units: {
        time: 'iso8601',
        temperature_2m_max_era5: '°C',
        temperature_2m_max_era5_land: 'undefined',
      },
      daily: {
        time: ['2024-01-01', '2024-01-02'],
        temperature_2m_max_era5: [8.1, 8.2],
        temperature_2m_max_era5_land: [null, null],
      },
    });

    const result = await seattleCall(['era5', 'era5_land']);

    const notice = (result.structuredContent as { notice?: string }).notice ?? '';
    expect(notice).toContain('era5_land does not serve temperature_2m_max');
    expect(notice).not.toContain('cadence');
  });

  it('names the selected model as a cause of an "undefined" unit on a single-model call (#83)', async () => {
    mockGetHistorical.mockResolvedValue({
      ...ERA5_CERRA_SEATTLE,
      daily_units: { time: 'iso8601', temperature_2m_max: 'undefined' },
      daily: { time: ['2024-01-01', '2024-01-02'], temperature_2m_max: [null, null] },
    });

    const result = await seattleCall(['era5_land']);

    const notice = (result.structuredContent as { notice?: string }).notice ?? '';
    expect(notice).toContain('or the selected model (era5_land) does not serve it');
  });

  it('adds no dropped-model notice when every requested model covers the point (#83)', async () => {
    mockGetHistorical.mockResolvedValue({
      ...ERA5_CERRA_SEATTLE,
      daily_units: {
        time: 'iso8601',
        temperature_2m_max_era5: '°C',
        temperature_2m_max_era5_land: '°C',
      },
      daily: {
        time: ['2024-01-01', '2024-01-02'],
        temperature_2m_max_era5: [8.1, 8.2],
        temperature_2m_max_era5_land: [7.9, 8.0],
      },
    });

    const result = await seattleCall(['era5', 'era5_land']);

    expect(result.structuredContent).not.toHaveProperty('notice');
  });

  it('names the Best Match blend on content[] when no model was selected', async () => {
    const { result } = await call();
    const text = firstText(openmeteoGetHistoricalTool.format!(result));
    expect(text).toMatch(/Best Match/i);
    expect(text).toMatch(/IFS HRES/);
    expect(text).toMatch(/ERA5-Land/);
  });
});

describe('openmeteoGetHistoricalTool provenance wording (#37)', () => {
  /** Every caller-facing string that used to call the omitted-models default ERA5. */
  const SURFACES: [string, () => string][] = [
    ['description', () => openmeteoGetHistoricalTool.description],
    ['start_date', () => openmeteoGetHistoricalTool.input.shape.start_date.description ?? ''],
    ['end_date', () => openmeteoGetHistoricalTool.input.shape.end_date.description ?? ''],
    [
      'date_out_of_range when',
      () =>
        openmeteoGetHistoricalTool.errors?.find((e) => e.reason === 'date_out_of_range')?.when ??
        '',
    ],
    [
      'date_out_of_range recovery',
      () =>
        openmeteoGetHistoricalTool.errors?.find((e) => e.reason === 'date_out_of_range')
          ?.recovery ?? '',
    ],
  ];

  it.each(SURFACES)('the %s never applies ERA5’s lag to the default response', (_surface, read) => {
    const text = read();
    // "ERA5 has a ~5-day lag" is true of the ERA5 component, not of the Best Match
    // blend an omitted models parameter selects — IFS HRES carries no delay at all.
    expect(text).not.toMatch(/ERA5 (has|covers|archive has) a/i);
    expect(text).not.toMatch(/ERA5 lag/i);
  });

  it('the description names the Best Match blend as the omitted-models default', () => {
    const text = openmeteoGetHistoricalTool.description;
    expect(text).toMatch(/Best Match/i);
    expect(text).toMatch(/IFS HRES/);
    expect(text).toMatch(/ERA5-Land/);
  });

  it('the models field description advertises the documented archive models', () => {
    const text = openmeteoGetHistoricalTool.input.shape.models.description ?? '';
    for (const model of ['era5', 'era5_land', 'ecmwf_ifs', 'cerra']) {
      expect(text).toContain(model);
    }
    // cerra is Europe-only — a caller needs that before requesting it elsewhere.
    expect(text).toMatch(/Europe/i);
  });

  it('the models output field explains what an absent value means', () => {
    const text = openmeteoGetHistoricalTool.output.shape.models.description ?? '';
    expect(text).toMatch(/Best Match/i);
  });

  it('keeps the 1940 coverage floor and the date contract intact', async () => {
    const ctx = createMockContext({ errors: openmeteoGetHistoricalTool.errors });
    const input = openmeteoGetHistoricalTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      start_date: '1939-12-31',
      end_date: '1940-01-02',
      daily_variables: ['temperature_2m_max'],
    });
    await expect(openmeteoGetHistoricalTool.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'date_out_of_range' },
    });
  });
});

/*
 * Wiring only: the bounds and every branch of the notice are tabled in
 * tests/tools/tilt-input.test.ts, and the URL in tests/services/open-meteo-service.test.ts.
 */
describe('openmeteoGetHistoricalTool tilt and azimuth (#101)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCanvasInstance = undefined;
    mockSpillover.mockResolvedValue({ spilled: false, previewRows: [] });
  });

  const SYDNEY_DAY = {
    latitude: -33.87,
    longitude: 151.21,
    start_date: '2025-06-21',
    end_date: '2025-06-21',
    timezone: 'Australia/Sydney',
  };

  const TIME = ['2025-06-21T12:00', '2025-06-21T13:00', '2025-06-21T14:00'];

  /** Live archive, Sydney 2025-06-21 12:00–14:00, no tilt sent: each tilted column is its horizontal twin. */
  const UNTILTED = {
    latitude: -33.848858,
    longitude: 151.19551,
    elevation: 69,
    generationtime_ms: 0.1,
    utc_offset_seconds: 39600,
    timezone: 'Australia/Sydney',
    timezone_abbreviation: 'GMT+11',
    hourly_units: {
      time: 'iso8601',
      shortwave_radiation: 'W/m²',
      global_tilted_irradiance: 'W/m²',
      global_tilted_irradiance_instant: 'W/m²',
    },
    hourly: {
      time: TIME,
      shortwave_radiation: [456, 514, 512],
      global_tilted_irradiance: [456, 514, 512],
      global_tilted_irradiance_instant: [486.9, 521.1, 494],
    },
  };

  /** The same hours with tilt=34&azimuth=180 sent: a north-facing panel, only the tilted columns move. */
  const NORTH_FACING = {
    ...UNTILTED,
    hourly: {
      ...UNTILTED.hourly,
      global_tilted_irradiance: [746.9, 830.1, 827.8],
      global_tilted_irradiance_instant: [797.4, 841.6, 798.8],
    },
  };

  const GTI_CALL = {
    ...SYDNEY_DAY,
    hourly_variables: [
      'shortwave_radiation',
      'global_tilted_irradiance',
      'global_tilted_irradiance_instant',
    ],
  };

  const HORIZONTAL_BOTH =
    'global_tilted_irradiance and global_tilted_irradiance_instant were computed for a horizontal surface because tilt was not set: the same irradiance as shortwave_radiation and shortwave_radiation_instant. Set tilt (degrees from horizontal, 0–90) and azimuth (0 south, -90 east, 90 west, ±180 north) for the plane of a tilted panel.';

  const HORIZONTAL_ONE =
    'global_tilted_irradiance was computed for a horizontal surface because tilt was not set: the same irradiance as shortwave_radiation. Set tilt (degrees from horizontal, 0–90) and azimuth (0 south, -90 east, 90 west, ±180 north) for the plane of a tilted panel.';

  /** The params object the handler handed the service. */
  const sentParams = () => mockGetHistorical.mock.calls[0]?.[2] as Record<string, unknown>;

  type Result = Awaited<ReturnType<typeof runToolContract>>;

  const noticeOf = (result: Result) => (result.structuredContent as { notice?: string }).notice;

  const hourlyOf = (result: Result) =>
    (result.structuredContent as { hourly: Record<string, unknown>[] }).hourly;

  it('passes the tilted columns through and sends neither parameter when both are omitted', async () => {
    mockGetHistorical.mockResolvedValue(UNTILTED);

    const result = await runToolContract(openmeteoGetHistoricalTool, GTI_CALL);

    expect(result.isError).toBeFalsy();
    expect(sentParams().tilt).toBeUndefined();
    expect(sentParams().azimuth).toBeUndefined();
    expect(hourlyOf(result).map((row) => row.global_tilted_irradiance)).toEqual([456, 514, 512]);
  });

  it('names the horizontal surface and both twins when tilted variables are requested without tilt', async () => {
    mockGetHistorical.mockResolvedValue(UNTILTED);

    const result = await runToolContract(openmeteoGetHistoricalTool, GTI_CALL);

    expect(noticeOf(result)).toBe(HORIZONTAL_BOTH);
  });

  it('forwards tilt and azimuth and adds no notice when the caller set the plane', async () => {
    mockGetHistorical.mockResolvedValue(NORTH_FACING);

    const result = await runToolContract(openmeteoGetHistoricalTool, {
      ...GTI_CALL,
      tilt: 34,
      azimuth: 180,
    });

    expect(result.isError).toBeFalsy();
    expect(sentParams()).toMatchObject({ tilt: 34, azimuth: 180 });
    expect(noticeOf(result)).toBeUndefined();
    // Captured at +11 (AEDT) for an AEST date: the instant reads at its own +10:00.
    expect(hourlyOf(result)[1]).toEqual({
      time: '2025-06-21T12:00+10:00',
      shortwave_radiation: 514,
      global_tilted_irradiance: 830.1,
      global_tilted_irradiance_instant: 841.6,
    });
  });

  it('forwards tilt and azimuth with no tilted variable requested, adding no notice', async () => {
    mockGetHistorical.mockResolvedValue({
      ...UNTILTED,
      hourly_units: { time: 'iso8601', shortwave_radiation: 'W/m²' },
      hourly: { time: TIME, shortwave_radiation: [456, 514, 512] },
    });

    const result = await runToolContract(openmeteoGetHistoricalTool, {
      ...SYDNEY_DAY,
      hourly_variables: ['shortwave_radiation'],
      tilt: 34,
      azimuth: 180,
    });

    expect(result.isError).toBeFalsy();
    expect(sentParams()).toMatchObject({ tilt: 34, azimuth: 180 });
    expect(noticeOf(result)).toBeUndefined();
    expect(hourlyOf(result).map((row) => row.shortwave_radiation)).toEqual([456, 514, 512]);
  });

  it.each([
    ['tilt', -1],
    ['azimuth', 181],
  ])('rejects %s %s at argument validation, before any request', async (field, value) => {
    const error = await wireError(openmeteoGetHistoricalTool, { ...GTI_CALL, [field]: value });

    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.message).toContain(field);
    expect(error.message).not.toContain('Unrecognized key');
    expect(mockGetHistorical).not.toHaveBeenCalled();
  });

  it('keeps the tilt sentence beside the response’s other notices, on both surfaces', async () => {
    mockGetHistorical.mockResolvedValue({
      ...UNTILTED,
      hourly_units: { ...UNTILTED.hourly_units, soil_moisture_0_to_1cm: 'undefined' },
      hourly: { ...UNTILTED.hourly, soil_moisture_0_to_1cm: [null, null, null] },
    });

    const result = await runToolContract(openmeteoGetHistoricalTool, {
      ...GTI_CALL,
      hourly_variables: [...GTI_CALL.hourly_variables, 'soil_moisture_0_to_1cm'],
    });

    const notice = noticeOf(result) ?? '';
    expect(notice).toContain('soil_moisture_0_to_1cm returned no data');
    expect(notice).toContain(HORIZONTAL_BOTH);
    expect(renderedText(trailerOf(result))).toBe(notice);
  });

  /** A year of hourly archive wide enough to spill, with the tilted column in it. */
  const wideTiltedArchive = () => {
    const time = hourlyTimes(8760);
    const hourly: Record<string, (number | null)[] | string[]> = { time };
    for (const variable of [
      'temperature_2m',
      'precipitation',
      'wind_speed_10m',
      'relative_humidity_2m',
      'cloud_cover',
      'dew_point_2m',
      'surface_pressure',
      'shortwave_radiation',
      'global_tilted_irradiance',
    ]) {
      hourly[variable] = time.map((_, row) => 100.5 + (row % 17));
    }
    return {
      rowCount: time.length,
      response: { ...MOCK_RESPONSE, daily_units: undefined, daily: undefined, hourly },
      input: {
        latitude: 47.6062,
        longitude: -122.3321,
        start_date: '2023-01-01',
        end_date: '2023-12-31',
        hourly_variables: Object.keys(hourly).filter((key) => key !== 'time'),
      },
    };
  };

  it('puts the tilt sentence ahead of the canvas pointer when the result spills', async () => {
    const { rowCount, response, input } = wideTiltedArchive();
    mockGetHistorical.mockResolvedValue(response);
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount, tableName: 'spilled_hi101' },
      previewRows: [],
    });
    mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-hi-101' }) };

    const ctx = createMockContext({ errors: openmeteoGetHistoricalTool.errors });
    const result = await openmeteoGetHistoricalTool.handler(
      openmeteoGetHistoricalTool.input.parse(input),
      ctx,
    );

    expect(result.truncated).toBe(true);
    expect(result.canvas_id).toBe('canvas-hi-101');
    const notice = String(getEnrichment(ctx).notice);
    expect(notice.startsWith(`${HORIZONTAL_ONE} `)).toBe(true);
    expect(notice).toContain('spilled_hi101');
  });

  it('keeps the tilt sentence beside the no-canvas disclosure, on both surfaces', async () => {
    const { response, input } = wideTiltedArchive();
    mockGetHistorical.mockResolvedValue(response);
    mockCanvasInstance = undefined; // CANVAS_PROVIDER_TYPE=none

    const result = await runToolContract(openmeteoGetHistoricalTool, input);

    expectNoCanvasDisclosureOnce(result, 'a shorter start_date–end_date range');
    const notice = noticeOf(result) ?? '';
    expect(notice.startsWith(`${HORIZONTAL_ONE} `)).toBe(true);
    expect(renderedText(trailerOf(result))).toBe(notice);
  });
});

/*
 * Wiring only: the conversion's value table (both DST directions, the repeated hour,
 * GMT, zones the runtime cannot resolve, sub-minute offsets, the lookup bound) lives in
 * tests/tools/instant-offsets.test.ts, and the notice's in tests/tools/response-notice.test.ts.
 */
describe('openmeteoGetHistoricalTool offset-suffixed instants (#109)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCanvasInstance = undefined;
    mockSpillover.mockResolvedValue({ spilled: false, previewRows: [] });
  });

  const SEATTLE = { latitude: 47.6062, longitude: -122.3321, timezone: 'America/Los_Angeles' };

  /** Live archive, Seattle 2025-07-04, requested in PST: upstream renders the PDT day at −08:00. */
  const STEP_1 = {
    latitude: 47.627415,
    longitude: -122.32291,
    generationtime_ms: 0.01,
    utc_offset_seconds: -28800,
    timezone: 'America/Los_Angeles',
    timezone_abbreviation: 'GMT-8',
    elevation: 59,
    daily_units: { time: 'iso8601', sunrise: 'iso8601', sunset: 'iso8601' },
    daily: { time: ['2025-07-04'], sunrise: ['2025-07-04T04:17'], sunset: ['2025-07-04T20:09'] },
  };

  /** Live archive, Seattle 2024-03-09..11 across the spring-forward, requested in PST. */
  const STEP_3 = {
    ...STEP_1,
    hourly_units: { time: 'iso8601', temperature_2m: '°C' },
    hourly: {
      time: fixedOffsetHours(72, '2024-03-09T00:00'),
      temperature_2m: [
        5.9, 5.8, 5.3, 5.4, 5.5, 6.4, 6.3, 7.1, 8.0, 7.2, 8.4, 9.7, 9.8, 10.1, 10.3, 10.4, 8.0, 8.0,
        7.5, 7.0, 7.2, 7.6, 8.0, 8.1, 7.4, 7.5, 7.1, 6.7, 6.4, 6.9, 6.7, 6.6, 6.9, 7.4, 8.2, 8.3,
        8.7, 8.1, 8.3, 8.9, 8.2, 8.1, 7.1, 7.8, 7.6, 7.2, 7.1, 7.3, 7.0, 6.4, 6.2, 6.2, 6.0, 5.6,
        5.4, 5.2, 6.2, 6.9, 7.5, 8.4, 9.8, 9.4, 9.6, 8.4, 8.1, 7.8, 7.4, 7.2, 7.4, 7.5, 7.4, 7.7,
      ],
    },
    daily_units: { time: 'iso8601', sunrise: 'iso8601' },
    daily: {
      time: ['2024-03-09', '2024-03-10', '2024-03-11'],
      sunrise: ['2024-03-09T06:32', '2024-03-10T06:30', '2024-03-11T06:28'],
    },
  };

  const STEP_3_CALL = {
    ...SEATTLE,
    start_date: '2024-03-09',
    end_date: '2024-03-11',
    hourly_variables: ['temperature_2m'],
    daily_variables: ['sunrise'],
  };

  type Result = Awaited<ReturnType<typeof runToolContract>>;
  interface Structured {
    daily?: Record<string, unknown>[];
    daily_units?: Record<string, string>;
    date_range: { start: string; end: string };
    hourly?: Record<string, unknown>[];
    hourly_units?: Record<string, string>;
    notice?: string;
    utc_offset_seconds?: number;
  }
  const structuredOf = (result: Result) => result.structuredContent as unknown as Structured;
  const allText = (result: Result) =>
    result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');

  it('keeps daily time as YYYY-MM-DD and every units map as upstream sent it', async () => {
    mockGetHistorical.mockResolvedValue(STEP_3);

    const result = await runToolContract(openmeteoGetHistoricalTool, STEP_3_CALL);

    const structured = structuredOf(result);
    expect(structured.daily?.map((row) => row.time)).toEqual([
      '2024-03-09',
      '2024-03-10',
      '2024-03-11',
    ]);
    expect(structured.daily_units).toEqual({ time: 'iso8601', sunrise: 'iso8601' });
    expect(structured.hourly_units).toEqual({ time: 'iso8601', temperature_2m: '°C' });
  });

  it('gives sunrise and sunset the offset their own instant observes (step 1)', async () => {
    mockGetHistorical.mockResolvedValue(STEP_1);

    const result = await runToolContract(openmeteoGetHistoricalTool, {
      ...SEATTLE,
      start_date: '2025-07-04',
      end_date: '2025-07-04',
      daily_variables: ['sunrise', 'sunset'],
    });

    const structured = structuredOf(result);
    expect(structured.daily).toEqual([
      { time: '2025-07-04', sunrise: '2025-07-04T05:17-07:00', sunset: '2025-07-04T21:09-07:00' },
    ]);
    expect(structured.utc_offset_seconds).toBe(-28800);
    // Sunrise and sunset are instants, not aggregates: no daily-boundary notice.
    expect(structured.notice).toBeUndefined();
    const text = allText(result);
    expect(text).toContain('sunrise: 2025-07-04T05:17-07:00 | sunset: 2025-07-04T21:09-07:00');
    expect(text).toContain('**utc_offset_seconds:** -28800');
  });

  it('keeps utc_offset_seconds on every time when this server’s zone data disagrees at the answering instant (F-1)', async () => {
    // An archive answer carries the zone's offset when it was answered; every runtime gives
    // Seattle −07:00 in July, so a July stamp on this −08:00 answer disagrees.
    mockGetHistorical.mockResolvedValue({
      ...STEP_1,
      answeredAt: new Date('2026-07-01T19:00:00Z'),
    });

    const result = await runToolContract(openmeteoGetHistoricalTool, {
      ...SEATTLE,
      start_date: '2025-07-04',
      end_date: '2025-07-04',
      daily_variables: ['sunrise', 'sunset'],
    });

    const structured = structuredOf(result);
    expect(structured.daily).toEqual([
      { time: '2025-07-04', sunrise: '2025-07-04T04:17-08:00', sunset: '2025-07-04T20:09-08:00' },
    ]);
    expect(structured.notice).toBe(
      "This server's time-zone data gives America/Los_Angeles UTC-07:00 at the moment Open-Meteo answered, where Open-Meteo applied UTC-08:00 (utc_offset_seconds -28800), so per-instant offsets are not applied and every time in this response is given at UTC-08:00: each timestamp still names the right instant, but on a date that observes another offset its clock time is not local time.",
    );
    expect(allText(result)).toContain(
      'sunrise: 2025-07-04T04:17-08:00 | sunset: 2025-07-04T20:09-08:00',
    );
  });

  it('renders the spring-forward window without the hour that never occurred (step 3)', async () => {
    mockGetHistorical.mockResolvedValue(STEP_3);

    const result = await runToolContract(openmeteoGetHistoricalTool, STEP_3_CALL);

    const structured = structuredOf(result);
    const times = structured.hourly?.map((row) => row.time) ?? [];
    expect(times).toHaveLength(72);
    expect(times.slice(24, 28)).toEqual([
      '2024-03-10T00:00-08:00',
      '2024-03-10T01:00-08:00',
      '2024-03-10T03:00-07:00',
      '2024-03-10T04:00-07:00',
    ]);
    expect(times.some((time) => String(time).startsWith('2024-03-10T02:00'))).toBe(false);
    // The window upstream bounded at −08:00 ends at the next PDT midnight's 01:00 — 00:00 at −07:00.
    expect(times.at(-1)).toBe('2024-03-12T00:00-07:00');
    expect(structured.hourly?.[26]).toEqual({
      time: '2024-03-10T03:00-07:00',
      temperature_2m: 7.1,
    });
    expect(structured.daily?.map((row) => row.sunrise)).toEqual([
      '2024-03-09T06:32-08:00',
      '2024-03-10T07:30-07:00',
      '2024-03-11T07:28-07:00',
    ]);
    expect(structured.date_range).toEqual({
      start: '2024-03-09T00:00-08:00',
      end: '2024-03-12T00:00-07:00',
    });
    const text = allText(result);
    expect(text).toContain('**2024-03-10T03:00-07:00** — temperature_2m: 7.1');
    expect(text).toContain('**Date range:** 2024-03-09T00:00-08:00 → 2024-03-12T00:00-07:00');
  });

  it('describes date_range as the first and last timestamp or date of the returned rows', () => {
    const { start, end } = openmeteoGetHistoricalTool.output.shape.date_range.shape;
    expect(start.description).toMatch(/timestamp/i);
    expect(end.description).toMatch(/timestamp/i);
    expect(openmeteoGetHistoricalTool.output.shape.utc_offset_seconds.description).toMatch(
      /daily/i,
    );
  });
});

describe('openmeteoGetHistoricalTool precipitation_hours masking (#117)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCanvasInstance = undefined;
    mockSpillover.mockResolvedValue({ spilled: false, previewRows: [] });
  });

  const PARIS = { latitude: 48.86, longitude: 2.35, timezone: 'GMT' };

  it('adds precipitation_sum to the single upstream request, nulls era5_land precipitation_hours, and strips the added column and unit', async () => {
    mockGetHistorical.mockResolvedValue({
      latitude: 48.9,
      longitude: 2.4,
      generationtime_ms: 0.16,
      utc_offset_seconds: 0,
      timezone: 'GMT',
      timezone_abbreviation: 'GMT',
      elevation: 50,
      daily_units: { time: 'iso8601', precipitation_hours: 'h', precipitation_sum: 'mm' },
      daily: {
        time: ['2024-10-06', '2024-10-07'],
        precipitation_hours: [0, 0],
        precipitation_sum: [null, null],
      },
    });

    const result = await runToolContract(openmeteoGetHistoricalTool, {
      ...PARIS,
      start_date: '2024-10-06',
      end_date: '2024-10-07',
      models: ['era5_land'],
      daily_variables: ['precipitation_hours'],
    });

    expect(mockGetHistorical).toHaveBeenCalledTimes(1);
    const [, , params] = mockGetHistorical.mock.calls[0] as [number, number, { daily?: string[] }];
    expect(params.daily).toEqual(['precipitation_hours', 'precipitation_sum']);

    const structured = result.structuredContent as unknown as {
      daily: Record<string, unknown>[];
      daily_units: Record<string, string>;
      notice?: string;
    };
    expect(structured.daily).toEqual([
      { time: '2024-10-06', precipitation_hours: null },
      { time: '2024-10-07', precipitation_hours: null },
    ]);
    expect(structured.daily_units).toEqual({ time: 'iso8601', precipitation_hours: 'h' });
    expect(structured.notice).toContain('No daily data for precipitation_hours');
    expect(structured.notice).toContain('era5_land');
    expect(renderedText(trailerOf(result))).toBe(structured.notice);
    expect(firstText(result.content)).not.toContain('precipitation_sum');
  });

  it('masks era5_land beside era5 and tells the caller to read precipitation_hours from era5', async () => {
    // Live capture: req13-archive-era5land-era5.json (Paris, 2024-10-06..07).
    mockGetHistorical.mockResolvedValue({
      latitude: 48.90001,
      longitude: 2.4000092,
      generationtime_ms: 0.16,
      utc_offset_seconds: 0,
      timezone: 'GMT',
      timezone_abbreviation: 'GMT',
      elevation: 50,
      daily_units: {
        time: 'iso8601',
        precipitation_hours_era5_land: 'h',
        precipitation_sum_era5_land: 'mm',
        precipitation_hours_era5: 'h',
        precipitation_sum_era5: 'mm',
      },
      daily: {
        time: ['2024-10-06', '2024-10-07'],
        precipitation_hours_era5_land: [0, 0],
        precipitation_sum_era5_land: [null, null],
        precipitation_hours_era5: [9, 10],
        precipitation_sum_era5: [5.1, 9.2],
      },
    });

    const result = await runToolContract(openmeteoGetHistoricalTool, {
      ...PARIS,
      start_date: '2024-10-06',
      end_date: '2024-10-07',
      models: ['era5_land', 'era5'],
      daily_variables: ['precipitation_hours'],
    });

    expect(mockGetHistorical).toHaveBeenCalledTimes(1);
    const structured = result.structuredContent as unknown as {
      daily: Record<string, unknown>[];
      daily_units: Record<string, string>;
      notice?: string;
    };
    expect(structured.daily).toEqual([
      { time: '2024-10-06', precipitation_hours_era5_land: null, precipitation_hours_era5: 9 },
      { time: '2024-10-07', precipitation_hours_era5_land: null, precipitation_hours_era5: 10 },
    ]);
    expect(structured.daily_units).toEqual({
      time: 'iso8601',
      precipitation_hours_era5_land: 'h',
      precipitation_hours_era5: 'h',
    });
    expect(structured.notice).toContain(
      'era5_land returned no daily data for precipitation_hours_era5_land',
    );
    expect(structured.notice).toContain('Read it from era5.');
  });

  it('keeps caller-requested precipitation_sum and stages masked nulls onto the canvas without added columns', async () => {
    const time = dailyDates(2500, '2018-01-01');
    mockGetHistorical.mockResolvedValue({
      latitude: 48.9,
      longitude: 2.4,
      generationtime_ms: 0.2,
      utc_offset_seconds: 0,
      timezone: 'GMT',
      timezone_abbreviation: 'GMT',
      elevation: 50,
      daily_units: { time: 'iso8601', precipitation_hours: 'h', precipitation_sum: 'mm' },
      daily: {
        time,
        precipitation_hours: time.map((_, i) => (i < 2495 ? 2 : 0)),
        precipitation_sum: time.map((_, i) => (i < 2495 ? 1.5 : null)),
      },
    });
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: time.length, tableName: 'spilled_precip' },
      previewRows: [],
    });
    mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-precip' }) };

    const result = await runToolContract(openmeteoGetHistoricalTool, {
      ...PARIS,
      start_date: time[0] as string,
      end_date: time[time.length - 1] as string,
      models: ['era5'],
      daily_variables: ['precipitation_hours'],
    });

    const structured = result.structuredContent as unknown as {
      daily_units: Record<string, string>;
      truncated: boolean;
    };
    expect(structured.truncated).toBe(true);
    expect(structured.daily_units).toEqual({ time: 'iso8601', precipitation_hours: 'h' });
    const [{ source }] = mockSpillover.mock.calls[0] as [{ source: Record<string, unknown>[] }];
    expect(source[0]).toEqual({ time: time[0], precipitation_hours: 2 });
    expect(source.at(-1)).toEqual({ time: time.at(-1), precipitation_hours: null });
    expect(source.every((row) => !('precipitation_sum' in row))).toBe(true);
  });
});

describe('openmeteoGetHistoricalTool forecast-rows notice (#113)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCanvasInstance = undefined;
    mockSpillover.mockResolvedValue({ spilled: false, previewRows: [] });
  });

  const SEATTLE = { latitude: 47.6, longitude: -122.3, timezone: 'auto' };
  const ANSWERED_AT = new Date('2026-12-15T05:41:00Z');

  it('announces hourly forecast rows and in-progress / future local daily rows for Best Match on both surfaces', async () => {
    // Live capture: req01-seattle-best-match.json (Seattle UTC-8 at 2026-12-15T05:41Z = Dec 14 21:41 PST).
    const hourlyTime = fixedOffsetHours(72, '2026-12-13T00:00');
    mockGetHistorical.mockResolvedValue({
      latitude: 47.627415,
      longitude: -122.32291,
      generationtime_ms: 3.05,
      utc_offset_seconds: -28800,
      timezone: 'America/Los_Angeles',
      timezone_abbreviation: 'GMT-8',
      elevation: 93,
      answeredAt: ANSWERED_AT,
      hourly_units: { time: 'iso8601', temperature_2m: '°C' },
      hourly: { time: hourlyTime, temperature_2m: hourlyTime.map(() => 7.5) },
      daily_units: { time: 'iso8601', temperature_2m_max: '°C' },
      daily: {
        time: ['2026-12-13', '2026-12-14', '2026-12-15'],
        temperature_2m_max: [9.1, 12.0, 9.4],
      },
    });

    const result = await runToolContract(openmeteoGetHistoricalTool, {
      ...SEATTLE,
      start_date: '2026-12-13',
      end_date: '2026-12-15',
      hourly_variables: ['temperature_2m'],
      daily_variables: ['temperature_2m_max'],
    });

    const structured = result.structuredContent as unknown as { notice?: string };
    expect(structured.notice).toContain('2026-12-15T05:41:00Z');
    expect(structured.notice).toContain(
      '26 hourly rows (2026-12-14T22:00-08:00 to 2026-12-15T23:00-08:00',
    );
    expect(structured.notice).toContain('daily row 2026-12-14');
    expect(structured.notice).toContain('daily row 2026-12-15');
    expect(renderedText(trailerOf(result))).toBe(structured.notice);
  });

  it('stays quiet about forecast rows for a lagging model whose weather columns are null even alongside astronomical columns and zero-filled precipitation_hours (#113, #117)', async () => {
    // Live capture: req20-era5-astronomical-today.json plus zero-filled precipitation_hours on lag days.
    mockGetHistorical.mockResolvedValue({
      latitude: 47.5,
      longitude: -122.25,
      generationtime_ms: 0.1,
      utc_offset_seconds: -28800,
      timezone: 'America/Los_Angeles',
      timezone_abbreviation: 'GMT-8',
      elevation: 93,
      answeredAt: ANSWERED_AT,
      daily_units: {
        time: 'iso8601',
        temperature_2m_max: '°C',
        precipitation_hours: 'h',
        precipitation_sum: 'mm',
        sunrise: 'iso8601',
        sunset: 'iso8601',
        daylight_duration: 's',
      },
      daily: {
        time: ['2026-12-13', '2026-12-14', '2026-12-15'],
        temperature_2m_max: [null, null, null],
        precipitation_hours: [0, 0, 0],
        precipitation_sum: [null, null, null],
        sunrise: ['2026-12-13T07:48', '2026-12-14T07:49', '2026-12-15T07:50'],
        sunset: ['2026-12-13T16:17', '2026-12-14T16:18', '2026-12-15T16:18'],
        daylight_duration: [30557.33, 30517.56, 30482.75],
      },
    });

    const result = await runToolContract(openmeteoGetHistoricalTool, {
      ...SEATTLE,
      start_date: '2026-12-13',
      end_date: '2026-12-15',
      models: ['era5'],
      daily_variables: [
        'temperature_2m_max',
        'precipitation_hours',
        'sunrise',
        'sunset',
        'daylight_duration',
      ],
    });

    const structured = result.structuredContent as unknown as { notice?: string };
    // Coverage notice fires for the null weather columns, but NO forecast-rows notice fires.
    expect(structured.notice).toContain(
      'No daily data for temperature_2m_max, precipitation_hours',
    );
    expect(structured.notice).not.toMatch(/forecast data/i);
  });

  it('stays quiet about forecast rows when only terrestrial radiation has values past the response time (#138)', async () => {
    // Shape read from the archive on 2026-12-22: era5 past its lag fills terrestrial_radiation only.
    mockGetHistorical.mockResolvedValue({
      latitude: 47.5,
      longitude: -122.25,
      generationtime_ms: 0.1,
      utc_offset_seconds: -28800,
      timezone: 'America/Los_Angeles',
      timezone_abbreviation: 'GMT-8',
      elevation: 93,
      answeredAt: ANSWERED_AT,
      hourly_units: { time: 'iso8601', terrestrial_radiation: 'W/m²', temperature_2m: '°C' },
      hourly: {
        time: ['2026-12-14T21:00', '2026-12-14T22:00', '2026-12-15T12:00'],
        terrestrial_radiation: [0, 0, 402.1],
        temperature_2m: [null, null, null],
      },
    });

    const result = await runToolContract(openmeteoGetHistoricalTool, {
      ...SEATTLE,
      start_date: '2026-12-14',
      end_date: '2026-12-15',
      models: ['era5'],
      hourly_variables: ['terrestrial_radiation', 'temperature_2m'],
    });

    const structured = result.structuredContent as unknown as { notice?: string };
    expect(structured.notice).toContain('No hourly data for temperature_2m');
    expect(structured.notice).not.toMatch(/forecast data/i);
    expect(renderedText(trailerOf(result))).toBe(structured.notice);
  });

  it('emits both coverage notice and forecast-rows notice for a multi-model mix of era5 and ecmwf_ifs', async () => {
    mockGetHistorical.mockResolvedValue({
      latitude: 48.86,
      longitude: 2.35,
      generationtime_ms: 0.2,
      utc_offset_seconds: 3600,
      timezone: 'Europe/Paris',
      timezone_abbreviation: 'GMT+1',
      elevation: 50,
      answeredAt: ANSWERED_AT,
      daily_units: {
        time: 'iso8601',
        temperature_2m_max_era5: '°C',
        temperature_2m_max_ecmwf_ifs: '°C',
      },
      daily: {
        time: ['2026-12-13', '2026-12-14', '2026-12-15'],
        temperature_2m_max_era5: [null, null, null],
        temperature_2m_max_ecmwf_ifs: [8.1, 7.5, 9.2],
      },
    });

    const result = await runToolContract(openmeteoGetHistoricalTool, {
      latitude: 48.86,
      longitude: 2.35,
      timezone: 'Europe/Paris',
      start_date: '2026-12-13',
      end_date: '2026-12-15',
      models: ['era5', 'ecmwf_ifs'],
      daily_variables: ['temperature_2m_max'],
    });

    const structured = result.structuredContent as unknown as { notice?: string };
    expect(structured.notice).toContain('era5 returned no daily data for temperature_2m_max_era5');
    expect(structured.notice).toContain('daily row 2026-12-15');
    expect(structured.notice).toMatch(/forecast data/i);
  });

  it('adds no forecast-rows notice when answeredAt is absent', async () => {
    mockGetHistorical.mockResolvedValue({
      latitude: 47.62,
      longitude: -122.32,
      generationtime_ms: 0.2,
      utc_offset_seconds: -28800,
      timezone: 'America/Los_Angeles',
      timezone_abbreviation: 'GMT-8',
      elevation: 93,
      daily_units: { time: 'iso8601', temperature_2m_max: '°C' },
      daily: { time: ['2026-12-14', '2026-12-15'], temperature_2m_max: [12.0, 9.4] },
    });

    const result = await runToolContract(openmeteoGetHistoricalTool, {
      ...SEATTLE,
      start_date: '2026-12-14',
      end_date: '2026-12-15',
      daily_variables: ['temperature_2m_max'],
    });

    expect(result.structuredContent).not.toHaveProperty('notice');
  });

  it('surfaces the compact Isolated nulls sentence on both surfaces for the 121-day 1940 ERA5 window (#118)', async () => {
    const time = dailyDates(121, '1940-01-01');
    mockGetHistorical.mockResolvedValue({
      latitude: 39.5,
      longitude: -0.75,
      generationtime_ms: 0.19,
      utc_offset_seconds: 0,
      timezone: 'GMT',
      timezone_abbreviation: 'GMT',
      elevation: 408,
      daily_units: { time: 'iso8601', precipitation_sum: 'mm' },
      daily: {
        time,
        precipitation_sum: time.map((_, i) => (i === 0 ? null : 1.1)),
      },
    });

    const result = await runToolContract(openmeteoGetHistoricalTool, {
      latitude: 39.47,
      longitude: -0.75,
      start_date: '1940-01-01',
      end_date: '1940-04-30',
      models: ['era5'],
      timezone: 'GMT',
      daily_variables: ['precipitation_sum'],
    });

    const structured = result.structuredContent as unknown as { notice?: string };
    expect(structured.notice).toBe(
      'Isolated nulls: precipitation_sum 1 of 121 rows (data starts 1940-01-02).',
    );
    expect(renderedText(trailerOf(result))).toBe(structured.notice);
  });
});

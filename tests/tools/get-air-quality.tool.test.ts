/**
 * @fileoverview Tests for openmeteo_get_air_quality tool.
 * @module tests/tools/get-air-quality.tool.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openmeteoGetAirQualityTool } from '@/mcp-server/tools/definitions/get-air-quality.tool.js';
import { renderNotice } from '@/mcp-server/tools/response-notice.js';
import { INLINE_CHARS } from '@/mcp-server/tools/spill-utils.js';
import { firstText } from '../helpers/content.js';
import { rowBudgetFor, structuredSize } from '../helpers/inline-surface.js';
import { expectNoCanvasDisclosureOnce } from '../helpers/no-canvas.js';
import { wireError } from '../helpers/wire-error.js';

const mockGetAirQuality = vi.fn();
const mockSpillover = vi.fn();

vi.mock('@/services/open-meteo/open-meteo-service.js', () => ({
  getOpenMeteoService: () => ({ getAirQuality: mockGetAirQuality }),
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

/** `count` consecutive hourly ISO timestamps from `from`. */
const hourlyTimes = (count: number, from = '2026-04-30T00:00'): string[] => {
  const start = new Date(`${from}:00Z`).getTime();
  return Array.from({ length: count }, (_, i) =>
    new Date(start + i * 3_600_000).toISOString().slice(0, 16),
  );
};

const MOCK_RESPONSE = {
  latitude: 47.595562,
  longitude: -122.32443,
  elevation: 0,
  utc_offset_seconds: -25200,
  timezone: 'America/Los_Angeles',
  timezone_abbreviation: 'GMT-7',
  generationtime_ms: 0.4,
  hourly_units: { time: 'iso8601', pm2_5: 'μg/m³', european_aqi: 'EAQI' },
  hourly: {
    time: ['2026-05-30T00:00', '2026-05-30T01:00'],
    pm2_5: [3.2, 3.5],
    european_aqi: [10, 11],
  },
};

describe('openmeteoGetAirQualityTool', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCanvasInstance = undefined; // reset canvas to disabled state
    mockSpillover.mockResolvedValue({ spilled: false, previewRows: [] });
  });

  it('reshapes columnar air quality response with exact alignment', async () => {
    mockGetAirQuality.mockResolvedValue(MOCK_RESPONSE);
    const ctx = createMockContext({ errors: openmeteoGetAirQualityTool.errors });
    const input = openmeteoGetAirQualityTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['pm2_5', 'european_aqi'],
    });
    const result = await openmeteoGetAirQualityTool.handler(input, ctx);

    expect(result.hourly).toHaveLength(2);
    // Exact position check for both records; at utc_offset_seconds, upstream's wall clock gains the suffix.
    expect(result.hourly![0]).toEqual({
      time: '2026-05-30T00:00-07:00',
      pm2_5: 3.2,
      european_aqi: 10,
    });
    expect(result.hourly![1]).toEqual({
      time: '2026-05-30T01:00-07:00',
      pm2_5: 3.5,
      european_aqi: 11,
    });
    expect(result.data_source).toBe('CAMS');
    expect(result.hourly_units).toMatchObject({ pm2_5: 'μg/m³', european_aqi: 'EAQI' });
    expect(result.record_count).toBe(2);
    expect(result.truncated).toBe(false);
    expect(result.canvas_id).toBeUndefined();
    expect(result.table_name).toBeUndefined();
  });

  it('throws no_variables_requested with correct reason when hourly_variables not provided', async () => {
    const ctx = createMockContext({ errors: openmeteoGetAirQualityTool.errors });
    const input = openmeteoGetAirQualityTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
    });
    await expect(openmeteoGetAirQualityTool.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'no_variables_requested' },
    });
  });

  // --- timezone (#38, #131) --------------------------------------------------

  it('treats an empty timezone as the tool default ("auto") (#131)', async () => {
    mockGetAirQuality.mockResolvedValue(MOCK_RESPONSE);
    const ctxEmpty = createMockContext({ errors: openmeteoGetAirQualityTool.errors });
    const ctxOmitted = createMockContext({ errors: openmeteoGetAirQualityTool.errors });
    const withEmpty = openmeteoGetAirQualityTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['pm2_5'],
      timezone: '',
    });
    const withOmitted = openmeteoGetAirQualityTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['pm2_5'],
    });
    await openmeteoGetAirQualityTool.handler(withEmpty, ctxEmpty);
    await openmeteoGetAirQualityTool.handler(withOmitted, ctxOmitted);
    expect(mockGetAirQuality).toHaveBeenCalledTimes(2);
    expect(mockGetAirQuality.mock.calls[0]?.slice(0, 3)).toEqual(
      mockGetAirQuality.mock.calls[1]?.slice(0, 3),
    );
    expect(mockGetAirQuality.mock.calls[0]?.[2]).toMatchObject({ timezone: 'auto' });
  });

  it.each([' ', '   ', '\t'])(
    'rejects a whitespace-only timezone %j before the network call (#38, #131)',
    async (timezone) => {
      const input = openmeteoGetAirQualityTool.input.parse({
        latitude: 47.6062,
        longitude: -122.3321,
        hourly_variables: ['pm2_5'],
        timezone,
      });
      await expect(wireError(openmeteoGetAirQualityTool, input)).resolves.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        message: expect.stringContaining('timezone contained only whitespace'),
        data: {
          reason: 'invalid_timezone',
          recovery: { hint: expect.stringContaining('IANA') },
        },
      });
      expect(mockGetAirQuality).not.toHaveBeenCalled();
    },
  );

  it('reclassifies the upstream Invalid timezone envelope away from invalid_variable (#38)', async () => {
    // Live upstream shape for an unknown zone: HTTP 400, {"reason":"Invalid timezone","error":true}.
    mockGetAirQuality.mockResolvedValue({
      ...MOCK_RESPONSE,
      error: true,
      reason: 'Invalid timezone',
    });
    const input = openmeteoGetAirQualityTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['pm2_5'],
      timezone: 'Mars/Olympus',
    });
    await expect(wireError(openmeteoGetAirQualityTool, input)).resolves.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: expect.stringContaining('Open-Meteo rejected the requested timezone'),
      data: {
        reason: 'invalid_timezone',
        recovery: { hint: expect.stringContaining('auto') },
      },
    });
  });

  it('reports a comma in timezone as invalid_timezone, not an unknown variable', async () => {
    // Live upstream shape for timezone=Europe/Berlin,America/New_York beside one coordinate.
    mockGetAirQuality.mockResolvedValue({
      error: true,
      reason: "Parameter 'timezone' and coordinates must have the same number of elements",
    });
    const input = openmeteoGetAirQualityTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['pm2_5'],
      timezone: 'Europe/Berlin,America/New_York',
    });
    await expect(wireError(openmeteoGetAirQualityTool, input)).resolves.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: expect.stringContaining('the comma made it a list of zones'),
      data: {
        reason: 'invalid_timezone',
        recovery: { hint: expect.stringContaining('auto') },
      },
    });
    expect(mockGetAirQuality).toHaveBeenCalledTimes(1);
  });

  it('still defaults an omitted timezone to auto (#38)', async () => {
    mockGetAirQuality.mockResolvedValue(MOCK_RESPONSE);
    const ctx = createMockContext({ errors: openmeteoGetAirQualityTool.errors });
    const input = openmeteoGetAirQualityTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['pm2_5'],
    });
    await openmeteoGetAirQualityTool.handler(input, ctx);
    expect(mockGetAirQuality).toHaveBeenCalledWith(
      47.6062,
      -122.3321,
      expect.objectContaining({ timezone: 'auto' }),
      ctx,
    );
  });

  it('passes a valid IANA zone through unchanged (#38)', async () => {
    mockGetAirQuality.mockResolvedValue(MOCK_RESPONSE);
    const ctx = createMockContext({ errors: openmeteoGetAirQualityTool.errors });
    const input = openmeteoGetAirQualityTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['pm2_5'],
      timezone: 'America/Los_Angeles',
    });
    await openmeteoGetAirQualityTool.handler(input, ctx);
    expect(mockGetAirQuality).toHaveBeenCalledWith(
      47.6062,
      -122.3321,
      expect.objectContaining({ timezone: 'America/Los_Angeles' }),
      ctx,
    );
  });

  it('frames the upstream unknown-variable rejection with the offending name and recovery hint', async () => {
    // Real upstream reason shape from the live air-quality endpoint
    mockGetAirQuality.mockResolvedValue({
      ...MOCK_RESPONSE,
      error: true,
      reason:
        'Invalid value: Cannot initialize SurfacePressureAndHeightVariable<VariableAndPreviousDay, VariableOrSpread<ForecastPressureVariable>, ForecastHeightVariable> from invalid String value bogus_aqi.',
    });
    const input = openmeteoGetAirQualityTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['bogus_aqi'],
    });
    await expect(wireError(openmeteoGetAirQualityTool, input)).resolves.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: expect.stringMatching(/^Unknown variable name: bogus_aqi\./),
      data: {
        reason: 'invalid_variable',
        recovery: { hint: expect.stringContaining('pm2_5') },
      },
    });
  });

  it('classifies the upstream too-much-data rejection as request_too_large (#50)', async () => {
    // A window wide enough to trip the volume limit: the names are all valid, so the
    // unknown-name framing pointed the caller at spelling rather than at narrowing.
    mockGetAirQuality.mockResolvedValue({
      ...MOCK_RESPONSE,
      error: true,
      reason:
        'Your API call requests too much data. Please reduce the number of variables, locations and/or weather models.',
    });
    const input = openmeteoGetAirQualityTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['pm2_5', 'european_aqi'],
      past_days: 92,
    });
    const error = await wireError(openmeteoGetAirQualityTool, input);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'request_too_large',
        recovery: { hint: expect.stringContaining('Narrow the request') },
      },
    });
    expect(error.message).toContain('too much data at once');
    expect(error.message).toContain('fewer current_variables / hourly_variables');
    expect(error.message).not.toMatch(/exact Open-Meteo API name/);
  });

  it('notices an all-null column upstream reported with unit "undefined"', async () => {
    // The endpoint shares the forecast API's hourly variable parser, so a weather
    // variable it does not serve comes back HTTP 200 with an all-null column rather
    // than an error.
    mockGetAirQuality.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly_units: { time: 'iso8601', pm2_5: 'μg/m³', temperature_2m_max: 'undefined' },
      hourly: {
        time: ['2026-05-30T00:00', '2026-05-30T01:00'],
        pm2_5: [3.2, 3.5],
        temperature_2m_max: [null, null],
      },
    });
    const ctx = createMockContext({ errors: openmeteoGetAirQualityTool.errors });
    const input = openmeteoGetAirQualityTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['pm2_5', 'temperature_2m_max'],
    });

    await openmeteoGetAirQualityTool.handler(input, ctx);

    expect(getEnrichment(ctx).notice).toContain('temperature_2m_max returned no data');
    expect(getEnrichment(ctx).notice).toContain('openmeteo_get_forecast');
  });

  it('stays quiet when every requested column carries a real unit', async () => {
    mockGetAirQuality.mockResolvedValue(MOCK_RESPONSE);
    const ctx = createMockContext({ errors: openmeteoGetAirQualityTool.errors });
    const input = openmeteoGetAirQualityTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['pm2_5', 'european_aqi'],
    });

    await openmeteoGetAirQualityTool.handler(input, ctx);

    expect(getEnrichment(ctx).notice).toBeUndefined();
  });

  it('always includes data_source: CAMS in output regardless of variables requested', async () => {
    mockGetAirQuality.mockResolvedValue(MOCK_RESPONSE);
    const ctx = createMockContext({ errors: openmeteoGetAirQualityTool.errors });
    const input = openmeteoGetAirQualityTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['pm2_5'],
    });
    const result = await openmeteoGetAirQualityTool.handler(input, ctx);
    expect(result.data_source).toBe('CAMS');
  });

  // --- Time window: forecast_days / past_days / date range -------------------

  it('rejects forecast_days above the upstream cap of 7', () => {
    expect(() =>
      openmeteoGetAirQualityTool.input.parse({
        latitude: 47.6062,
        longitude: -122.3321,
        hourly_variables: ['pm2_5'],
        forecast_days: 8,
      }),
    ).toThrow();
  });

  it('forwards forecast_days and past_days as the forecast window', async () => {
    mockGetAirQuality.mockResolvedValue(MOCK_RESPONSE);
    const ctx = createMockContext({ errors: openmeteoGetAirQualityTool.errors });
    const input = openmeteoGetAirQualityTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['pm2_5'],
      forecast_days: 7,
      past_days: 7,
    });
    await openmeteoGetAirQualityTool.handler(input, ctx);

    expect(mockGetAirQuality).toHaveBeenCalledWith(
      47.6062,
      -122.3321,
      expect.objectContaining({ forecast_days: 7, past_days: 7 }),
      ctx,
    );
  });

  it('forwards a date pair as the archive window and sends no forecast_days/past_days', async () => {
    // past_days: 0 is the schema default, and upstream rejects it alongside a date
    // range as a mutually exclusive parameter — so neither may ride along.
    mockGetAirQuality.mockResolvedValue(MOCK_RESPONSE);
    const ctx = createMockContext({ errors: openmeteoGetAirQualityTool.errors });
    const input = openmeteoGetAirQualityTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['pm2_5'],
      start_date: '2024-07-01',
      end_date: '2024-07-03',
    });
    await openmeteoGetAirQualityTool.handler(input, ctx);

    const params = mockGetAirQuality.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(params).toMatchObject({ start_date: '2024-07-01', end_date: '2024-07-03' });
    expect(params).not.toHaveProperty('forecast_days');
    expect(params).not.toHaveProperty('past_days');
  });

  it.each([
    ['start_date only', { start_date: '2024-07-01' }, 'start_date'],
    ['end_date only', { end_date: '2024-07-03' }, 'end_date'],
  ])('throws date_range_incomplete with %s', async (_label, dates, named) => {
    const input = openmeteoGetAirQualityTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['pm2_5'],
      ...dates,
    });
    await expect(wireError(openmeteoGetAirQualityTool, input)).resolves.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: expect.stringContaining(named),
      data: {
        reason: 'date_range_incomplete',
        recovery: { hint: expect.stringContaining('end_date') },
      },
    });
    expect(mockGetAirQuality).not.toHaveBeenCalled();
  });

  it.each([
    [
      'forecast_days + a paired range',
      { forecast_days: 5, start_date: '2024-07-01', end_date: '2024-07-03' },
    ],
    ['forecast_days + a lone end_date', { forecast_days: 5, end_date: '2024-07-03' }],
    [
      'past_days + a paired range',
      { past_days: 3, start_date: '2024-07-01', end_date: '2024-07-03' },
    ],
  ])('throws forecast_window_conflict for %s', async (_label, window) => {
    const input = openmeteoGetAirQualityTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['pm2_5'],
      ...window,
    });
    await expect(wireError(openmeteoGetAirQualityTool, input)).resolves.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'forecast_window_conflict',
        recovery: { hint: expect.stringContaining('start_date') },
      },
    });
    expect(mockGetAirQuality).not.toHaveBeenCalled();
  });

  it('throws date_order_invalid for a reversed archive range (#39)', async () => {
    // Upstream answers a reversed range with a bare `{"error":true,"reason":"Bad Request"}`,
    // which the post-call branch frames as an unknown variable name — advice that fixes
    // nothing. The three sibling tools already reject the pair locally.
    const input = openmeteoGetAirQualityTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['pm2_5'],
      start_date: '2024-07-02',
      end_date: '2024-07-01',
    });
    await expect(wireError(openmeteoGetAirQualityTool, input)).resolves.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: expect.stringContaining('end_date (2024-07-01) is before start_date (2024-07-02)'),
      data: {
        reason: 'date_order_invalid',
        recovery: { hint: 'Ensure end_date is on or after start_date.' },
      },
    });
    expect(mockGetAirQuality).not.toHaveBeenCalled();
  });

  it('accepts a single-day range where start_date equals end_date (#39)', async () => {
    // Confirmed live to still resolve upstream — the order check must not reject it.
    mockGetAirQuality.mockResolvedValue(MOCK_RESPONSE);
    const ctx = createMockContext({ errors: openmeteoGetAirQualityTool.errors });
    const input = openmeteoGetAirQualityTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['pm2_5'],
      start_date: '2024-07-01',
      end_date: '2024-07-01',
    });
    await expect(openmeteoGetAirQualityTool.handler(input, ctx)).resolves.toMatchObject({
      truncated: false,
    });
    expect(mockGetAirQuality).toHaveBeenCalledWith(
      47.6062,
      -122.3321,
      expect.objectContaining({ start_date: '2024-07-01', end_date: '2024-07-01' }),
      ctx,
    );
  });

  it('reports the window conflict, not the order, when a reversed range rides a forecast window (#39)', async () => {
    // Validation order is unchanged: forecast_window_conflict still outranks the pair
    // checks, so a caller who supplied both windows hears about the choice they made.
    const ctx = createMockContext({ errors: openmeteoGetAirQualityTool.errors });
    const input = openmeteoGetAirQualityTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['pm2_5'],
      forecast_days: 5,
      start_date: '2024-07-02',
      end_date: '2024-07-01',
    });
    await expect(openmeteoGetAirQualityTool.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'forecast_window_conflict' },
    });
  });

  it('past_days at its 0 default does not conflict with a date range', async () => {
    mockGetAirQuality.mockResolvedValue(MOCK_RESPONSE);
    const ctx = createMockContext({ errors: openmeteoGetAirQualityTool.errors });
    const input = openmeteoGetAirQualityTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['pm2_5'],
      start_date: '2024-07-01',
      end_date: '2024-07-03',
    });
    await expect(openmeteoGetAirQualityTool.handler(input, ctx)).resolves.toMatchObject({
      truncated: false,
    });
  });

  it('preserves null values for an archive range that predates CAMS coverage', async () => {
    mockGetAirQuality.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly: { time: ['2022-08-01T00:00', '2022-08-01T01:00'], pm2_5: [null, null] },
    });
    const ctx = createMockContext({ errors: openmeteoGetAirQualityTool.errors });
    const input = openmeteoGetAirQualityTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['pm2_5'],
      start_date: '2022-08-01',
      end_date: '2022-08-01',
    });
    const result = await openmeteoGetAirQualityTool.handler(input, ctx);
    expect(result.hourly![0]?.pm2_5).toBeNull();
    expect(result.record_count).toBe(2);
    // #40: real unit, no values — the response has to say so, or a 2-record success
    // is indistinguishable from a populated one.
    expect(getEnrichment(ctx).notice).toContain('No hourly data for pm2_5');
  });

  // --- coverage gaps (#40) ---------------------------------------------------

  it('names the all-null variable and the partial one separately in the same response (#40)', async () => {
    // Live at 47.6062,-122.3321 for 2022-08-01…03: pm2_5 is null until
    // 2022-08-03T17:00 and carries values from there, while us_aqi has none in the
    // window at all. Both report the real units μg/m³ and USAQI.
    const time = hourlyTimes(72, '2022-08-01T00:00');
    mockGetAirQuality.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly_units: { time: 'iso8601', pm2_5: 'μg/m³', us_aqi: 'USAQI' },
      hourly: {
        time,
        pm2_5: time.map((_, row) => (row < 65 ? null : 4.1 + row / 100)),
        us_aqi: time.map(() => null),
      },
    });
    const ctx = createMockContext({ errors: openmeteoGetAirQualityTool.errors });
    const result = await openmeteoGetAirQualityTool.handler(
      openmeteoGetAirQualityTool.input.parse({
        latitude: 47.6062,
        longitude: -122.3321,
        hourly_variables: ['pm2_5', 'us_aqi'],
        start_date: '2022-08-01',
        end_date: '2022-08-03',
      }),
      ctx,
    );

    const notice = String(getEnrichment(ctx).notice);
    expect(notice).toContain('Partial hourly coverage for pm2_5');
    expect(notice).toContain(`data runs ${time[65]}-07:00 to ${time[71]}-07:00`);
    expect(notice).toContain('65 of 72 rows are null');
    expect(notice).toContain('No hourly data for us_aqi');
    expect(notice).toContain('units are real');
    // record_count reports rows, not non-null values.
    expect(result.record_count).toBe(72);
  });

  it('stays quiet about coverage when every requested variable carries data (#40)', async () => {
    mockGetAirQuality.mockResolvedValue(MOCK_RESPONSE);
    const ctx = createMockContext({ errors: openmeteoGetAirQualityTool.errors });
    await openmeteoGetAirQualityTool.handler(
      openmeteoGetAirQualityTool.input.parse({
        latitude: 47.6062,
        longitude: -122.3321,
        hourly_variables: ['pm2_5', 'european_aqi'],
      }),
      ctx,
    );
    expect(getEnrichment(ctx).notice).toBeUndefined();
  });

  it('leaves an unserved name to its own notice rather than reporting it twice (#40)', async () => {
    // A column upstream marked with the unit "undefined" is all-null by construction.
    // The unserved-name notice already names it; the coverage classifier skips it.
    mockGetAirQuality.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly_units: { time: 'iso8601', pm2_5: 'μg/m³', temperature_2m_max: 'undefined' },
      hourly: {
        time: ['2026-05-30T00:00', '2026-05-30T01:00'],
        pm2_5: [3.2, 3.5],
        temperature_2m_max: [null, null],
      },
    });
    const ctx = createMockContext({ errors: openmeteoGetAirQualityTool.errors });
    await openmeteoGetAirQualityTool.handler(
      openmeteoGetAirQualityTool.input.parse({
        latitude: 47.6062,
        longitude: -122.3321,
        hourly_variables: ['pm2_5', 'temperature_2m_max'],
      }),
      ctx,
    );

    const notice = String(getEnrichment(ctx).notice);
    expect(notice).toContain('temperature_2m_max returned no data');
    expect(notice).not.toContain('No hourly data for temperature_2m_max');
  });

  // --- inline size ceiling (#41) and canvas pointer (#44) --------------------

  const wideArchive = () => {
    const time = hourlyTimes(2232);
    const block: Record<string, (number | null)[] | string[]> = { time };
    const units: Record<string, string> = { time: 'iso8601' };
    for (const variable of [
      'pm2_5',
      'pm10',
      'ozone',
      'nitrogen_dioxide',
      'sulphur_dioxide',
      'carbon_monoxide',
      'dust',
      'european_aqi',
      'us_aqi',
    ]) {
      block[variable] = time.map((_, row) => 10.25 + (row % 40));
      units[variable] = 'μg/m³';
    }
    return { time, block, units };
  };

  const wideInput = () =>
    openmeteoGetAirQualityTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: [
        'pm2_5',
        'pm10',
        'ozone',
        'nitrogen_dioxide',
        'sulphur_dioxide',
        'carbon_monoxide',
        'dust',
        'european_aqi',
        'us_aqi',
      ],
      past_days: 92,
    });

  it('keeps both inline surfaces inside the ceiling when the spill stages (#41)', async () => {
    const { block, units } = wideArchive();
    mockGetAirQuality.mockResolvedValue({ ...MOCK_RESPONSE, hourly_units: units, hourly: block });
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: 2232, tableName: 'spilled_aq41' },
      previewRows: [],
    });
    mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-aq-41' }) };

    const ctx = createMockContext({ errors: openmeteoGetAirQualityTool.errors });
    const result = await openmeteoGetAirQualityTool.handler(wideInput(), ctx);

    expect(result.truncated).toBe(true);
    expect(structuredSize(result, ctx)).toBeLessThanOrEqual(INLINE_CHARS);
    expect(firstText(openmeteoGetAirQualityTool.format!(result)).length).toBeLessThanOrEqual(
      INLINE_CHARS,
    );
  });

  it('keeps both inline surfaces inside the ceiling with canvas disabled (#41)', async () => {
    const { block, units } = wideArchive();
    mockGetAirQuality.mockResolvedValue({ ...MOCK_RESPONSE, hourly_units: units, hourly: block });
    mockCanvasInstance = undefined;

    const ctx = createMockContext({ errors: openmeteoGetAirQualityTool.errors });
    const result = await openmeteoGetAirQualityTool.handler(wideInput(), ctx);

    expect(result.truncated).toBe(true);
    expect(structuredSize(result, ctx)).toBeLessThanOrEqual(INLINE_CHARS);
    expect(firstText(openmeteoGetAirQualityTool.format!(result)).length).toBeLessThanOrEqual(
      INLINE_CHARS,
    );
  });

  it('names openmeteo_dataframe_describe before openmeteo_dataframe_query on both surfaces (#44)', async () => {
    const { block, units } = wideArchive();
    mockGetAirQuality.mockResolvedValue({ ...MOCK_RESPONSE, hourly_units: units, hourly: block });
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: 2232, tableName: 'spilled_aq44' },
      previewRows: [],
    });
    mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-aq-44' }) };

    const ctx = createMockContext({ errors: openmeteoGetAirQualityTool.errors });
    const result = await openmeteoGetAirQualityTool.handler(wideInput(), ctx);

    const notice = String(getEnrichment(ctx).notice);
    expect(notice).toContain('spilled_aq44');
    expect(notice.indexOf('openmeteo_dataframe_describe')).toBeGreaterThanOrEqual(0);
    expect(notice.indexOf('openmeteo_dataframe_describe')).toBeLessThan(
      notice.indexOf('openmeteo_dataframe_query'),
    );

    const text = firstText(openmeteoGetAirQualityTool.format!(result));
    expect(text.indexOf('openmeteo_dataframe_describe')).toBeGreaterThanOrEqual(0);
    expect(text.indexOf('openmeteo_dataframe_describe')).toBeLessThan(
      text.indexOf('openmeteo_dataframe_query'),
    );
  });

  it('keeps the unserved-column warning when the canvas pointer fires in the same call (#44)', async () => {
    const { time, block, units } = wideArchive();
    mockGetAirQuality.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly_units: { ...units, temperature_2m_max: 'undefined' },
      hourly: { ...block, temperature_2m_max: time.map(() => null) },
    });
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: 2232, tableName: 'spilled_aq44b' },
      previewRows: [],
    });
    mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-aq-44b' }) };

    const ctx = createMockContext({ errors: openmeteoGetAirQualityTool.errors });
    await openmeteoGetAirQualityTool.handler(wideInput(), ctx);

    const notice = String(getEnrichment(ctx).notice);
    expect(notice).toContain('temperature_2m_max returned no data');
    expect(notice).toContain('openmeteo_dataframe_describe');
  });

  // --- DataCanvas spillover --------------------------------------------------

  it('spills to DataCanvas and sets truncated=true when the payload exceeds the inline budget', async () => {
    const rows = 2232; // past_days: 92 on the air-quality endpoint
    const time = hourlyTimes(rows);
    mockGetAirQuality.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly: {
        time,
        pm2_5: time.map((_, i) => 3 + (i % 40) / 10),
        european_aqi: time.map((_, i) => 10 + (i % 30)),
      },
    });

    const previewRows = [{ time: time[0], pm2_5: 3, european_aqi: 10 }];
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: rows, tableName: 'spilled_aq01' },
      previewRows,
    });

    const mockCanvas = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-aq-123' }) };
    mockCanvasInstance = mockCanvas;

    const ctx = createMockContext({ errors: openmeteoGetAirQualityTool.errors });
    const input = openmeteoGetAirQualityTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['pm2_5', 'european_aqi'],
      past_days: 92,
    });
    const result = await openmeteoGetAirQualityTool.handler(input, ctx);

    expect(mockCanvas.acquire).toHaveBeenCalled();
    expect(result.truncated).toBe(true);
    expect(result.canvas_id).toBe('canvas-aq-123');
    expect(result.table_name).toBe('spilled_aq01');
    expect(result.record_count).toBe(rows); // full staged total, not the preview length
    // The preview is selected here, against this server's inline ceiling, rather than
    // read off spillover()'s own buffer — the two measure rows in different currencies.
    expect(result.hourly?.length ?? 0).toBeGreaterThan(0);
    expect(result.hourly?.length ?? 0).toBeLessThan(rows);
    expect(result.hourly?.[0]).toMatchObject({ time: `${time[0]}-07:00` });
    expect(result.hourly).not.toEqual(previewRows);
    expect(result.data_source).toBe('CAMS');
  });

  it('passes the caller canvas_id through to acquire', async () => {
    const time = hourlyTimes(2232);
    mockGetAirQuality.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly: { time, pm2_5: time.map((_, i) => 3 + (i % 40) / 10) },
    });
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: time.length, tableName: 'spilled_reuse' },
      previewRows: [],
    });
    const acquire = vi.fn().mockResolvedValue({ canvasId: 'existCv001' });
    mockCanvasInstance = { acquire };

    const ctx = createMockContext({ errors: openmeteoGetAirQualityTool.errors });
    const input = openmeteoGetAirQualityTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['pm2_5'],
      past_days: 92,
      canvas_id: 'existCv001',
    });
    await openmeteoGetAirQualityTool.handler(input, ctx);
    expect(acquire).toHaveBeenCalledWith('existCv001', ctx, { signal: ctx.signal });
  });

  it('stages on its own budget decision rather than re-asking spillover (#41)', async () => {
    // spillover() measures rows by JSON length alone, where this server's ceiling also
    // charges the row separators and the wider markdown rendering. Handing it the same
    // budget would let it decline a set the ceiling already rejected and return the
    // whole thing inline under truncated: false — the overshoot the ceiling exists to
    // prevent. It is told to stage instead, and truncated follows the decision made here.
    const time = hourlyTimes(2232);
    mockGetAirQuality.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly: { time, pm2_5: time.map((_, i) => 3 + (i % 40) / 10) },
    });
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: time.length, tableName: 'spilled_aq02' },
      previewRows: [],
    });
    mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-aq-2' }) };

    const ctx = createMockContext({ errors: openmeteoGetAirQualityTool.errors });
    const input = openmeteoGetAirQualityTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['pm2_5'],
      past_days: 92,
    });
    const result = await openmeteoGetAirQualityTool.handler(input, ctx);

    const [opts] = mockSpillover.mock.calls[0] as [{ previewChars: number }];
    expect(opts.previewChars).toBe(1);
    expect(result.truncated).toBe(true);
    expect(result.canvas_id).toBe('canvas-aq-2');
    expect(result.table_name).toBe('spilled_aq02');
    expect(result.record_count).toBe(time.length);
  });

  it('returns inline without touching a canvas when the payload fits', async () => {
    mockGetAirQuality.mockResolvedValue(MOCK_RESPONSE);
    const acquire = vi.fn();
    mockCanvasInstance = { acquire };

    const ctx = createMockContext({ errors: openmeteoGetAirQualityTool.errors });
    const input = openmeteoGetAirQualityTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['pm2_5'],
      forecast_days: 7,
    });
    const result = await openmeteoGetAirQualityTool.handler(input, ctx);

    expect(result.truncated).toBe(false);
    expect(result.record_count).toBe(2);
    // A result that fits must not mint a canvas — an acquired-but-unused canvas
    // holds a per-tenant slot the caller never learns about.
    expect(acquire).not.toHaveBeenCalled();
    expect(mockSpillover).not.toHaveBeenCalled();
  });

  it('bounds the preview and sets truncated=true when the payload is oversized and canvas is disabled', async () => {
    const time = hourlyTimes(2232);
    mockGetAirQuality.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly: {
        time,
        pm2_5: time.map((_, i) => 3 + (i % 40) / 10),
        european_aqi: time.map((_, i) => 10 + (i % 30)),
      },
    });
    mockCanvasInstance = undefined; // CANVAS_PROVIDER_TYPE=none

    const ctx = createMockContext({ errors: openmeteoGetAirQualityTool.errors });
    const input = openmeteoGetAirQualityTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['pm2_5', 'european_aqi'],
      past_days: 92,
    });
    const result = await openmeteoGetAirQualityTool.handler(input, ctx);

    expect(result.truncated).toBe(true);
    expect(result.canvas_id).toBeUndefined();
    expect(result.table_name).toBeUndefined();
    expect(mockSpillover).not.toHaveBeenCalled();
    expect(result.hourly!.length).toBeLessThan(time.length);
    expect(JSON.stringify(result.hourly).length).toBeLessThanOrEqual(rowBudgetFor(result));
    // record_count stays the full upstream total, not the preview length.
    expect(result.record_count).toBe(time.length);
  });

  it('discloses the disabled canvas in the notice and once across content[] (#51, #55)', async () => {
    const time = hourlyTimes(2232);
    mockGetAirQuality.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly: {
        time,
        pm2_5: time.map((_, i) => 3 + (i % 40) / 10),
        european_aqi: time.map((_, i) => 10 + (i % 30)),
      },
    });
    mockCanvasInstance = undefined; // CANVAS_PROVIDER_TYPE=none

    const result = await runToolContract(openmeteoGetAirQualityTool, {
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['pm2_5', 'european_aqi'],
      past_days: 92,
    });

    expectNoCanvasDisclosureOnce(result, 'fewer current_variables / hourly_variables');
  });

  // --- format() --------------------------------------------------------------

  it('formats output with CAMS source attribution', () => {
    const blocks = openmeteoGetAirQualityTool.format!({
      latitude: 47.6,
      longitude: -122.3,
      timezone: 'America/Los_Angeles',
      utc_offset_seconds: -25200,
      record_count: 1,
      hourly: [{ time: '2026-05-30T00:00', pm2_5: 3.2 }],
      hourly_units: { pm2_5: 'μg/m³' },
      data_source: 'CAMS',
      canvas_id: undefined,
      table_name: undefined,
      truncated: false,
    });
    expect(firstText(blocks)).toContain('CAMS');
    expect(firstText(blocks)).toContain('Open-Meteo.com');
  });

  it('formats truncated result with the canvas and table handles', () => {
    const text = firstText(
      openmeteoGetAirQualityTool.format!({
        latitude: 47.6,
        longitude: -122.3,
        timezone: 'America/Los_Angeles',
        utc_offset_seconds: -25200,
        record_count: 2232,
        hourly: [{ time: '2026-04-30T00:00', pm2_5: 3.2 }],
        hourly_units: { pm2_5: 'μg/m³' },
        data_source: 'CAMS',
        canvas_id: 'canvas-aq-123',
        table_name: 'spilled_aq01',
        truncated: true,
      }),
    );
    expect(text).toContain('canvas-aq-123');
    expect(text).toContain('spilled_aq01');
    expect(text).toContain('1 shown of 2232 total rows on canvas');
  });

  it('names the disabled canvas and the narrowing levers in the truncated no-canvas format()', () => {
    const text = firstText(
      openmeteoGetAirQualityTool.format!({
        latitude: 47.6,
        longitude: -122.3,
        timezone: 'America/Los_Angeles',
        utc_offset_seconds: -25200,
        record_count: 2232,
        hourly: [{ time: '2026-04-30T00:00', pm2_5: 3.2 }],
        hourly_units: { pm2_5: 'μg/m³' },
        data_source: 'CAMS',
        canvas_id: undefined,
        table_name: undefined,
        truncated: true,
      }),
    );
    // The short line only (#55) — the full disclosure reaches content[] via the notice trailer.
    expect(text).toContain('bounded preview only; no canvas_id (DataCanvas disabled)');
    expect(text).not.toContain('CANVAS_PROVIDER_TYPE');
    expect(text).toContain('past_days');
    expect(text).toContain('start_date–end_date');
    // Heading reports the upstream total and does not claim a canvas holds it.
    expect(text).toContain('1 shown of 2232 total rows)');
    expect(text).not.toContain('total rows on canvas');
  });

  it('renders every hourly row in content[] with no cap or "…and N more" (format parity)', () => {
    // 50 rows is above the former 48-row render cap.
    const hourly = Array.from({ length: 50 }, (_, i) => ({
      time: `2026-05-30T00:00+${i}`,
      pm2_5: 1000 + i,
    }));
    const text = firstText(
      openmeteoGetAirQualityTool.format!({
        latitude: 47.6,
        longitude: -122.3,
        timezone: 'America/Los_Angeles',
        utc_offset_seconds: -25200,
        record_count: 50,
        hourly,
        hourly_units: { pm2_5: 'μg/m³' },
        data_source: 'CAMS',
        canvas_id: undefined,
        table_name: undefined,
        truncated: false,
      }),
    );
    expect(text).toContain('### Hourly air quality (50 records)');
    expect(text).toContain('pm2_5: 1000');
    expect(text).toContain('pm2_5: 1049'); // last row — not sliced at 48
    expect(text).not.toMatch(/and \d+ more/);
  });
});

describe('openmeteoGetAirQualityTool current conditions (#42)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCanvasInstance = undefined;
    mockSpillover.mockResolvedValue({ spilled: false, previewRows: [] });
  });

  const CURRENT_BLOCK = {
    current_units: {
      time: 'iso8601',
      interval: 'seconds',
      pm2_5: 'μg/m³',
      european_aqi: 'EAQI',
    },
    current: {
      time: '2026-05-30T14:00',
      interval: 900,
      pm2_5: 4.1,
      european_aqi: 12,
    },
  };

  const run = async (input: Record<string, unknown>, upstream: object) => {
    mockGetAirQuality.mockResolvedValue(upstream);
    const ctx = createMockContext({ errors: openmeteoGetAirQualityTool.errors });
    const parsed = openmeteoGetAirQualityTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      ...input,
    });
    const result = await openmeteoGetAirQualityTool.handler(parsed, ctx);
    return { ctx, result, params: mockGetAirQuality.mock.calls[0]?.[2] as { current?: string[] } };
  };

  it('forwards current_variables as the upstream current parameter', async () => {
    const { params } = await run(
      { current_variables: ['pm2_5', 'european_aqi'] },
      { ...MOCK_RESPONSE, ...CURRENT_BLOCK },
    );
    expect(params.current).toEqual(['pm2_5', 'european_aqi']);
  });

  it('accepts a current-only call with no hourly_variables', async () => {
    const { result } = await run(
      { current_variables: ['pm2_5'] },
      {
        latitude: 47.595562,
        longitude: -122.32443,
        elevation: 0,
        utc_offset_seconds: -25200,
        timezone: 'America/Los_Angeles',
        timezone_abbreviation: 'GMT-7',
        generationtime_ms: 0.4,
        ...CURRENT_BLOCK,
      },
    );
    const current = { ...CURRENT_BLOCK.current, time: '2026-05-30T14:00-07:00' };
    expect(result.hourly).toBeUndefined();
    expect(result.record_count).toBe(0);
    expect(result.current).toEqual(current);
    expect(result.current_units).toEqual(CURRENT_BLOCK.current_units);
    expect(result.data_source).toBe('CAMS');
    // The output schema carries the pollutant keys through, not just time/interval.
    expect(openmeteoGetAirQualityTool.output.parse(result).current).toEqual(current);
  });

  it('omits current and current_units when not requested', async () => {
    const { result, params } = await run({ hourly_variables: ['pm2_5'] }, MOCK_RESPONSE);
    expect(params.current).toBeUndefined();
    expect(result.current).toBeUndefined();
    expect(result.current_units).toBeUndefined();
  });

  it('renders the current-conditions section without misreading interval as a pollutant', async () => {
    const { result } = await run(
      { current_variables: ['pm2_5', 'european_aqi'] },
      { ...MOCK_RESPONSE, ...CURRENT_BLOCK },
    );
    const text = firstText(openmeteoGetAirQualityTool.format!(result));
    expect(text).toMatch(/### Current conditions/);
    expect(text).toContain('2026-05-30T14:00');
    expect(text).toContain('pm2_5: 4.1');
    expect(text).not.toContain('| interval: 900');
    expect(text).toContain('**Current units:**');
  });

  it('names current_variables in the no_variables_requested contract', async () => {
    mockGetAirQuality.mockResolvedValue(MOCK_RESPONSE);
    const ctx = createMockContext({ errors: openmeteoGetAirQualityTool.errors });
    const input = openmeteoGetAirQualityTool.input.parse({ latitude: 47.6, longitude: -122.3 });
    await expect(openmeteoGetAirQualityTool.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'no_variables_requested' },
    });
    const contract = openmeteoGetAirQualityTool.errors?.find(
      (e) => e.reason === 'no_variables_requested',
    );
    expect(contract?.when).toContain('current_variables');
    expect(contract?.recovery).toContain('current_variables');
  });

  it('surfaces a weather name in current_variables through the "undefined"-unit backstop', async () => {
    const { ctx } = await run(
      { current_variables: ['pm2_5', 'temperature_2m_max'] },
      {
        ...MOCK_RESPONSE,
        current_units: {
          time: 'iso8601',
          interval: 'seconds',
          pm2_5: 'μg/m³',
          temperature_2m_max: 'undefined',
        },
        current: { time: '2026-05-30T14:00', interval: 900, pm2_5: 4.1, temperature_2m_max: null },
      },
    );
    expect(String(getEnrichment(ctx).notice)).toContain('temperature_2m_max returned no data');
  });

  // --- null current values under a real unit (#63) ----------------------------

  it('names a null current pollen value on both surfaces beside a real pm2_5 (#63)', async () => {
    // Live at 46.6021,-120.5059: pollen is modeled for Europe only, so grass_pollen comes
    // back null under its real unit while pm2_5 carries a value.
    const current = { time: '2026-10-12T10:00', interval: 3600, grass_pollen: null, pm2_5: 3.9 };
    mockGetAirQuality.mockResolvedValue({
      latitude: 46.600006,
      longitude: -120.5,
      elevation: 325,
      utc_offset_seconds: -25200,
      timezone: 'America/Los_Angeles',
      timezone_abbreviation: 'GMT-7',
      generationtime_ms: 0.2,
      current_units: {
        time: 'iso8601',
        interval: 'seconds',
        grass_pollen: 'grains/m³',
        pm2_5: 'μg/m³',
      },
      current,
    });

    const result = await runToolContract(openmeteoGetAirQualityTool, {
      latitude: 46.6021,
      longitude: -120.5059,
      current_variables: ['grass_pollen', 'pm2_5'],
    });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as {
      current: Record<string, unknown>;
      notice?: string;
      record_count: number;
    };
    expect(structured.notice).toContain('No current value for grass_pollen');
    expect(structured.notice).not.toContain('pm2_5');
    expect(structured.notice).not.toContain('interval');
    expect(structured.current).toEqual({ ...current, time: '2026-10-12T10:00-07:00' });
    expect(structured.record_count).toBe(0);
    const allText = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
    expect(allText).toContain('No current value for grass_pollen');
  });

  it('adds no current-gap sentence for a fully populated current block (#63)', async () => {
    const { ctx } = await run(
      { current_variables: ['pm2_5', 'european_aqi'] },
      { ...MOCK_RESPONSE, ...CURRENT_BLOCK },
    );
    expect(String(getEnrichment(ctx).notice ?? '')).not.toContain('No current value');
  });

  it('reports an "undefined"-unit current name once, through its own notice only (#63)', async () => {
    const { ctx } = await run(
      { current_variables: ['pm2_5', 'temperature_2m_max'] },
      {
        ...MOCK_RESPONSE,
        current_units: {
          time: 'iso8601',
          interval: 'seconds',
          pm2_5: 'μg/m³',
          temperature_2m_max: 'undefined',
        },
        current: { time: '2026-05-30T14:00', interval: 3600, pm2_5: 4.1, temperature_2m_max: null },
      },
    );
    const notice = String(getEnrichment(ctx).notice);
    expect(notice.match(/temperature_2m_max/g)).toHaveLength(1);
    expect(notice).not.toContain('No current value');
  });

  it('says pollen is modeled for Europe only (#63)', () => {
    expect(openmeteoGetAirQualityTool.description).toMatch(/pollen[^.]*Europe only/i);
  });

  it('keeps a wide current block inside the inline ceiling', async () => {
    const names = Array.from({ length: 50 }, (_, i) => `pollutant_variable_number_${i}`);
    const wideCurrent: Record<string, number | string> = {
      time: '2026-05-30T14:00',
      interval: 900,
    };
    const wideCurrentUnits: Record<string, string> = { time: 'iso8601', interval: 'seconds' };
    for (const [i, name] of names.entries()) {
      wideCurrent[name] = 10.5 + i;
      wideCurrentUnits[name] = 'μg/m³';
    }

    const time = hourlyTimes(24 * 92);
    const { ctx, result } = await run(
      { current_variables: names, hourly_variables: ['pm2_5'], past_days: 92 },
      {
        ...MOCK_RESPONSE,
        current: wideCurrent,
        current_units: wideCurrentUnits,
        hourly_units: { time: 'iso8601', pm2_5: 'μg/m³' },
        hourly: { time, pm2_5: time.map((_, i) => 3 + (i % 11)) },
      },
    );

    expect(result.truncated).toBe(true);
    expect(structuredSize(result, ctx)).toBeLessThanOrEqual(INLINE_CHARS);
    expect(firstText(openmeteoGetAirQualityTool.format!(result)).length).toBeLessThanOrEqual(
      INLINE_CHARS,
    );
  });
});

describe('openmeteoGetAirQualityTool current interval wording (#42, #67)', () => {
  /** Every caller-facing string that describes the current block's interval. */
  const CADENCE_SURFACES: [string, () => string][] = [
    ['description', () => openmeteoGetAirQualityTool.description],
    [
      'current_variables',
      () => openmeteoGetAirQualityTool.input.shape.current_variables.description ?? '',
    ],
  ];

  it.each(CADENCE_SURFACES)('the %s never claims 15-minute data', (_surface, read) => {
    // The air-quality endpoint answers current with interval 3600, not the forecast
    // endpoint's 900 — a 15-minute claim here describes the wrong endpoint.
    expect(read()).not.toMatch(/15-minute/);
  });

  it('names the endpoint’s real 3600-second interval', () => {
    expect(openmeteoGetAirQualityTool.description).toContain('3600');
    expect(openmeteoGetAirQualityTool.input.shape.current_variables.description).toContain('3600');
  });

  // --- interval is an aggregation interval, not an update cadence (#67) --------

  const intervalDescription = () =>
    openmeteoGetAirQualityTool.output.shape.current.unwrap().shape.interval.description ?? '';

  it.each([
    ...CADENCE_SURFACES,
    ['current.interval', intervalDescription] as [string, () => string],
  ])('the %s never calls interval an update cadence (#67)', (_surface, read) => {
    expect(read()).not.toMatch(/cadence|how often|refresh|updates?\b/i);
  });

  it('describes current.interval as the aggregation interval in seconds (#67)', () => {
    const text = intervalDescription();
    expect(text).toMatch(/aggregation interval/i);
    expect(text).toContain('3600');
    expect(text).toMatch(/instantaneous at current\.time/);
  });

  it('never says the AQI indices average over interval (#67)', () => {
    for (const text of [
      openmeteoGetAirQualityTool.description,
      openmeteoGetAirQualityTool.input.shape.current_variables.description ?? '',
      intervalDescription(),
    ]) {
      expect(text).not.toMatch(/(european_aqi|us_aqi|AQI)[^.]*average[^.]*over (the )?interval/i);
    }
    expect(intervalDescription()).toMatch(/AQI indices[^.]*own/i);
  });

  it('forwards the provider’s interval verbatim (#67)', async () => {
    mockGetAirQuality.mockResolvedValue({
      ...MOCK_RESPONSE,
      current_units: { time: 'iso8601', interval: 'seconds', pm2_5: 'μg/m³' },
      current: { time: '2026-10-12T10:00', interval: 3600, pm2_5: 3.9 },
    });
    const ctx = createMockContext({ errors: openmeteoGetAirQualityTool.errors });
    const result = await openmeteoGetAirQualityTool.handler(
      openmeteoGetAirQualityTool.input.parse({
        latitude: 47.6,
        longitude: -122.3,
        current_variables: ['pm2_5'],
      }),
      ctx,
    );
    expect(openmeteoGetAirQualityTool.output.parse(result).current?.interval).toBe(3600);
    expect(firstText(openmeteoGetAirQualityTool.format!(result))).toContain('(interval: 3600s)');
  });
});

describe('openmeteoGetAirQualityTool times and utc_offset_seconds (#109)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCanvasInstance = undefined;
    mockSpillover.mockResolvedValue({ spilled: false, previewRows: [] });
  });

  /**
   * Live capture at 47.6062, −122.3321 for past_days 31, timezone America/Los_Angeles,
   * answered on 2026-11-29 (PST): upstream labels every time at the request-time offset,
   * −28800, so the rows around the 2026-11-01 fall-back change carry no repeated hour.
   */
  const FALL_BACK = {
    latitude: 47.600006,
    longitude: -122.3,
    generationtime_ms: 0.17,
    utc_offset_seconds: -28800,
    timezone: 'America/Los_Angeles',
    timezone_abbreviation: 'GMT-8',
    elevation: 59,
    current_units: { time: 'iso8601', interval: 'seconds', pm2_5: 'μg/m³' },
    current: { time: '2026-11-29T20:00', interval: 3600, pm2_5: 10.4 },
    hourly_units: { time: 'iso8601', pm2_5: 'μg/m³' },
    hourly: {
      time: [
        '2026-10-31T23:00',
        '2026-11-01T00:00',
        '2026-11-01T01:00',
        '2026-11-01T02:00',
        '2026-11-01T03:00',
      ],
      pm2_5: [9.4, 9.7, 10.7, 11.0, 11.0],
    },
  };

  const FALL_BACK_INPUT = {
    latitude: 47.6062,
    longitude: -122.3321,
    current_variables: ['pm2_5'],
    hourly_variables: ['pm2_5'],
    past_days: 31,
    forecast_days: 1,
    timezone: 'America/Los_Angeles',
  };

  interface TimedPayload {
    current: Record<string, unknown>;
    current_units: Record<string, string>;
    hourly: Record<string, unknown>[];
    hourly_units: Record<string, string>;
    notice?: string;
    utc_offset_seconds?: number;
  }

  it('renders hourly and current times at the offset each instant observes', async () => {
    mockGetAirQuality.mockResolvedValue(FALL_BACK);

    const result = await runToolContract(openmeteoGetAirQualityTool, FALL_BACK_INPUT);

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as unknown as TimedPayload;
    // The repeated fall-back hour is two strings; the rows before the change move an hour.
    expect(structured.hourly.map((row) => row.time)).toEqual([
      '2026-11-01T00:00-07:00',
      '2026-11-01T01:00-07:00',
      '2026-11-01T01:00-08:00',
      '2026-11-01T02:00-08:00',
      '2026-11-01T03:00-08:00',
    ]);
    expect(structured.hourly.map((row) => row.pm2_5)).toEqual(FALL_BACK.hourly.pm2_5);
    // In the request-time season: upstream's wall clock plus the suffix.
    expect(structured.current.time).toBe('2026-11-29T20:00-08:00');
    expect(structured.hourly_units).toEqual(FALL_BACK.hourly_units);
    expect(structured.current_units).toEqual(FALL_BACK.current_units);
    // No daily block, so no daily-boundary sentence.
    expect(structured.notice).toBeUndefined();
    const text = firstText(result.content);
    expect(text).toContain('**2026-11-01T01:00-07:00** — pm2_5: 9.7');
    expect(text).toContain('**2026-11-01T01:00-08:00** — pm2_5: 10.7');
    expect(text).toContain('**2026-11-29T20:00-08:00** (interval: 3600s) — pm2_5: 10.4');
  });

  it('reads coverage notices off the converted times', async () => {
    mockGetAirQuality.mockResolvedValue({
      ...FALL_BACK,
      hourly: { ...FALL_BACK.hourly, pm2_5: [null, 9.7, 10.7, 11.0, null] },
    });

    const result = await runToolContract(openmeteoGetAirQualityTool, {
      ...FALL_BACK_INPUT,
      current_variables: undefined,
    });

    expect((result.structuredContent as unknown as TimedPayload).notice).toBe(
      'Partial hourly coverage for pm2_5: data runs 2026-11-01T01:00-07:00 to 2026-11-01T02:00-08:00, and 2 of 5 rows are null.',
    );
  });

  it('stages the converted times on the canvas', async () => {
    // 2026-03-08 is the spring-forward night: upstream's 02:00 at −08:00 is 03:00 PDT.
    const time = hourlyTimes(2232, '2026-02-01T00:00');
    mockGetAirQuality.mockResolvedValue({
      ...FALL_BACK,
      current: undefined,
      current_units: undefined,
      hourly: {
        time,
        pm2_5: time.map((_, i) => 3 + (i % 40) / 10),
        european_aqi: time.map((_, i) => 10 + (i % 30)),
      },
      hourly_units: { time: 'iso8601', pm2_5: 'μg/m³', european_aqi: 'EAQI' },
    });
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: time.length, tableName: 'spilled_offsets' },
      previewRows: [],
    });
    mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-offsets' }) };

    const result = await runToolContract(openmeteoGetAirQualityTool, {
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['pm2_5', 'european_aqi'],
      start_date: '2026-02-01',
      end_date: '2026-05-04',
      timezone: 'America/Los_Angeles',
    });

    const [{ source }] = mockSpillover.mock.calls[0] as [{ source: Record<string, unknown>[] }];
    const staged = source.map((row) => row.time);
    expect(staged).toHaveLength(2232);
    expect(staged[0]).toBe('2026-02-01T00:00-08:00');
    expect(staged).toContain('2026-03-08T01:00-08:00');
    expect(staged.filter((time) => String(time).startsWith('2026-03-08T02:'))).toEqual([]);
    expect(staged).toContain('2026-03-08T03:00-07:00');
    // Upstream's last label, 2026-05-04T23:00 at −08:00, is local midnight under PDT.
    expect(staged.at(-1)).toBe('2026-05-05T00:00-07:00');
    const structured = result.structuredContent as unknown as TimedPayload & { truncated: boolean };
    expect(structured.truncated).toBe(true);
    expect(structured.hourly[0]?.time).toBe('2026-02-01T00:00-08:00');
  });

  it('renders at utc_offset_seconds and says so when the runtime cannot resolve the echoed zone', async () => {
    // Stands in for a zone Open-Meteo accepts and this runtime's Intl rejects (Bun rejects
    // PST8PDT and EST5EDT); a name no runtime resolves keeps the case runtime-independent.
    mockGetAirQuality.mockResolvedValue({ ...FALL_BACK, timezone: 'Zone/NotInIntl' });

    const result = await runToolContract(openmeteoGetAirQualityTool, FALL_BACK_INPUT);

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as unknown as TimedPayload;
    expect(structured.hourly.map((row) => row.time)).toEqual(
      FALL_BACK.hourly.time.map((time) => `${time}-08:00`),
    );
    expect(structured.current.time).toBe('2026-11-29T20:00-08:00');
    const notice =
      'This server cannot resolve the time zone Zone/NotInIntl, so per-instant offsets are unavailable and every time in this response is given at UTC-08:00, the offset Open-Meteo applied when it answered (utc_offset_seconds -28800): each timestamp still names the right instant, but on a date that observes another offset its clock time is not local time. A region-based IANA name for the same zone (Continent/City) gets each instant its own offset.';
    expect(structured.notice).toBe(notice);
    const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
    expect(text).toContain('**2026-11-01T01:00-08:00** — pm2_5: 10.7');
    expect(text).toContain(renderNotice(notice));
  });

  it('keeps utc_offset_seconds on every time when this server’s zone data disagrees at the answering instant (F-1)', async () => {
    // Every runtime gives Seattle −07:00 in July, so a July stamp on a −08:00 answer disagrees.
    mockGetAirQuality.mockResolvedValue({
      ...FALL_BACK,
      answeredAt: new Date('2026-07-01T19:00:00Z'),
    });

    const result = await runToolContract(openmeteoGetAirQualityTool, FALL_BACK_INPUT);

    const structured = result.structuredContent as unknown as TimedPayload;
    expect(structured.hourly.map((row) => row.time)).toEqual(
      FALL_BACK.hourly.time.map((time) => `${time}-08:00`),
    );
    expect(structured.current.time).toBe('2026-11-29T20:00-08:00');
    expect(structured.notice).toBe(
      "This server's time-zone data gives America/Los_Angeles UTC-07:00 at the moment Open-Meteo answered, where Open-Meteo applied UTC-08:00 (utc_offset_seconds -28800), so per-instant offsets are not applied and every time in this response is given at UTC-08:00: each timestamp still names the right instant, but on a date that observes another offset its clock time is not local time.",
    );
  });

  it('returns upstream utc_offset_seconds on both surfaces', async () => {
    mockGetAirQuality.mockResolvedValue(FALL_BACK);

    const result = await runToolContract(openmeteoGetAirQualityTool, FALL_BACK_INPUT);

    const structured = result.structuredContent as unknown as TimedPayload;
    expect(structured.utc_offset_seconds).toBe(-28800);
    expect(firstText(result.content)).toContain(
      '**Location:** 47.600006, -122.3 | **Timezone:** America/Los_Angeles | **utc_offset_seconds:** -28800\n',
    );
    expect(openmeteoGetAirQualityTool.output.shape.utc_offset_seconds.description).toMatch(
      /bounds the requested window/,
    );
  });

  it('returns utc_offset_seconds on a current-only call', async () => {
    const { hourly: _hourly, hourly_units: _units, ...currentOnly } = FALL_BACK;
    mockGetAirQuality.mockResolvedValue(currentOnly);

    const result = await runToolContract(openmeteoGetAirQualityTool, {
      latitude: 47.6062,
      longitude: -122.3321,
      current_variables: ['pm2_5'],
    });

    expect((result.structuredContent as unknown as TimedPayload).utc_offset_seconds).toBe(-28800);
  });

  it.each([
    ['canvas enabled', true],
    ['canvas disabled', false],
  ])('returns utc_offset_seconds on a spilled response — %s', async (_label, canvasEnabled) => {
    const time = hourlyTimes(2232);
    mockGetAirQuality.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly: {
        time,
        pm2_5: time.map((_, i) => 3 + (i % 40) / 10),
        european_aqi: time.map((_, i) => 10 + (i % 30)),
      },
    });
    if (canvasEnabled) {
      mockSpillover.mockResolvedValue({
        spilled: true,
        handle: { rowCount: time.length, tableName: 'spilled_offset' },
        previewRows: [],
      });
      mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-offset' }) };
    }

    const result = await runToolContract(openmeteoGetAirQualityTool, {
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['pm2_5', 'european_aqi'],
      past_days: 92,
    });

    const structured = result.structuredContent as unknown as TimedPayload & { truncated: boolean };
    expect(structured.truncated).toBe(true);
    expect(structured.utc_offset_seconds).toBe(-25200);
    expect(firstText(result.content)).toContain('**utc_offset_seconds:** -25200');
  });
});

describe('openmeteoGetAirQualityTool CAMS domains (#128)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCanvasInstance = undefined;
    mockSpillover.mockResolvedValue({ spilled: false, previewRows: [] });
  });

  // Live capture: 02-paris-2024-11-16-cams_global.txt
  const PARIS_GLOBAL_PM25 = {
    latitude: 48.90001,
    longitude: 2.4000092,
    generationtime_ms: 0.075,
    utc_offset_seconds: 3600,
    timezone: 'Europe/Paris',
    timezone_abbreviation: 'GMT+1',
    elevation: 50,
    hourly_units: { time: 'iso8601', pm2_5: 'μg/m³' },
    hourly: {
      time: ['2024-11-16T00:00', '2024-11-16T01:00'],
      pm2_5: [40.5, 32.9],
    },
  };

  // Live capture: 05-paris-pollen-current-cams_global.txt
  const PARIS_GLOBAL_POLLEN = {
    latitude: 48.90001,
    longitude: 2.4000092,
    generationtime_ms: 0.151,
    utc_offset_seconds: 3600,
    timezone: 'Europe/Paris',
    timezone_abbreviation: 'GMT+1',
    elevation: 50,
    current_units: {
      time: 'iso8601',
      interval: 'seconds',
      pm2_5: 'μg/m³',
      grass_pollen: 'grains/m³',
    },
    current: { time: '2026-12-15T06:00', interval: 3600, pm2_5: 6.5, grass_pollen: null },
    hourly_units: { time: 'iso8601', grass_pollen: 'grains/m³' },
    hourly: {
      time: ['2026-05-16T00:00', '2026-05-16T01:00'],
      grass_pollen: [null, null],
    },
  };

  // Live capture: 06-paris-pollen-current-cams_europe.txt
  const PARIS_EUROPE_POLLEN = {
    latitude: 48.9,
    longitude: 2.3999996,
    generationtime_ms: 0.159,
    utc_offset_seconds: 3600,
    timezone: 'Europe/Paris',
    timezone_abbreviation: 'GMT+1',
    elevation: 50,
    current_units: {
      time: 'iso8601',
      interval: 'seconds',
      pm2_5: 'μg/m³',
      grass_pollen: 'grains/m³',
    },
    current: { time: '2026-12-15T06:00', interval: 3600, pm2_5: 0.0, grass_pollen: 0.0 },
    hourly_units: { time: 'iso8601', grass_pollen: 'grains/m³' },
    hourly: {
      time: ['2026-05-16T00:00', '2026-05-16T01:00'],
      grass_pollen: [5.0, 2.8],
    },
  };

  // Live capture: 07-paris-2021-07-01-cams_europe.txt
  const PARIS_EUROPE_2021 = {
    latitude: 48.9,
    longitude: 2.3999996,
    generationtime_ms: 0.065,
    utc_offset_seconds: 3600,
    timezone: 'Europe/Paris',
    timezone_abbreviation: 'GMT+1',
    elevation: 50,
    hourly_units: { time: 'iso8601', pm2_5: 'μg/m³' },
    hourly: {
      time: ['2021-07-01T00:00', '2021-07-01T01:00'],
      pm2_5: [10.5, 9.9],
    },
  };

  it('omits domains from the service call and both output surfaces when input omits domains (characterization)', async () => {
    mockGetAirQuality.mockResolvedValue(MOCK_RESPONSE);

    const result = await runToolContract(openmeteoGetAirQualityTool, {
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['pm2_5'],
    });

    expect(result.isError).toBeFalsy();
    expect(mockGetAirQuality.mock.calls[0]?.[2]?.domains).toBeUndefined();
    const structured = result.structuredContent as Record<string, unknown>;
    expect('domains' in structured).toBe(false);
    expect(structured.data_source).toBe('CAMS');
    expect(firstText(result.content)).not.toContain('**Domains:**');
  });

  it.each(['auto', 'cams_global', 'cams_europe'] as const)(
    'forwards domains=%s and echoes it on both structuredContent and content[] while keeping data_source CAMS',
    async (domains) => {
      mockGetAirQuality.mockResolvedValue(PARIS_GLOBAL_PM25);

      const result = await runToolContract(openmeteoGetAirQualityTool, {
        latitude: 48.86,
        longitude: 2.35,
        start_date: '2024-11-16',
        end_date: '2024-11-16',
        hourly_variables: ['pm2_5'],
        domains,
      });

      expect(result.isError).toBeFalsy();
      expect(mockGetAirQuality.mock.calls[0]?.[2]).toMatchObject({ domains });
      const structured = result.structuredContent as {
        data_source: string;
        domains?: string;
        hourly: Array<Record<string, unknown>>;
      };
      expect(structured.domains).toBe(domains);
      expect(structured.data_source).toBe('CAMS');
      expect(structured.hourly[0]?.pm2_5).toBe(40.5);
      expect(firstText(result.content)).toContain(`**Domains:** ${domains}`);
    },
  );

  it.each([
    ['canvas enabled', true],
    ['canvas disabled', false],
  ])('echoes domains on spilled responses — %s', async (_label, canvasEnabled) => {
    const time = hourlyTimes(2232);
    mockGetAirQuality.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly: {
        time,
        pm2_5: time.map((_, i) => 3 + (i % 40) / 10),
      },
    });
    if (canvasEnabled) {
      mockSpillover.mockResolvedValue({
        spilled: true,
        handle: { rowCount: time.length, tableName: 'spilled_domains' },
        previewRows: [],
      });
      mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-domains' }) };
    }

    const result = await runToolContract(openmeteoGetAirQualityTool, {
      latitude: 48.86,
      longitude: 2.35,
      hourly_variables: ['pm2_5'],
      past_days: 92,
      domains: 'cams_global',
    });

    const structured = result.structuredContent as { domains?: string; truncated: boolean };
    expect(structured.truncated).toBe(true);
    expect(structured.domains).toBe('cams_global');
    expect(firstText(result.content)).toContain('**Domains:** cams_global');
  });

  it('rejects an invalid domains value before calling the service', async () => {
    const result = await runToolContract(openmeteoGetAirQualityTool, {
      latitude: 48.86,
      longitude: 2.35,
      hourly_variables: ['pm2_5'],
      domains: 'cams_asia' as never,
    });

    expect(result.isError).toBe(true);
    expect(mockGetAirQuality).not.toHaveBeenCalled();
  });

  it('emits the pollen-domain notice for hourly and current pollen nulls under cams_global on both surfaces', async () => {
    mockGetAirQuality.mockResolvedValue(PARIS_GLOBAL_POLLEN);

    const result = await runToolContract(openmeteoGetAirQualityTool, {
      latitude: 48.86,
      longitude: 2.35,
      start_date: '2026-05-16',
      end_date: '2026-05-16',
      current_variables: ['pm2_5', 'grass_pollen'],
      hourly_variables: ['grass_pollen'],
      domains: 'cams_global',
    });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as { domains?: string; notice?: string };
    expect(structured.domains).toBe('cams_global');
    expect(structured.notice).toContain('No current value for grass_pollen');
    expect(structured.notice).toContain('No hourly data for grass_pollen');
    expect(structured.notice).toContain('cams_europe');
    expect(structured.notice).not.toContain('pm2_5');
    const allText = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
    expect(allText).toContain('cams_europe');
    expect(allText).toContain('**Domains:** cams_global');
  });

  it('returns populated pollen values without a pollen notice under cams_europe', async () => {
    mockGetAirQuality.mockResolvedValue(PARIS_EUROPE_POLLEN);

    const result = await runToolContract(openmeteoGetAirQualityTool, {
      latitude: 48.86,
      longitude: 2.35,
      start_date: '2026-05-16',
      end_date: '2026-05-16',
      current_variables: ['pm2_5', 'grass_pollen'],
      hourly_variables: ['grass_pollen'],
      domains: 'cams_europe',
    });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as {
      domains?: string;
      hourly: Array<Record<string, unknown>>;
      notice?: string;
    };
    expect(structured.domains).toBe('cams_europe');
    expect(structured.hourly[0]?.grass_pollen).toBe(5.0);
    expect(structured.notice).toBeUndefined();
  });

  it('does not apply pollen wording to non-pollen all-null columns under cams_global, and splits mixed pollen + non-pollen gaps', async () => {
    // Non-pollen all-null alone (pm2_5 on 2021-07-01 under cams_global).
    mockGetAirQuality.mockResolvedValue({
      ...PARIS_EUROPE_2021,
      hourly: { time: ['2021-07-01T00:00', '2021-07-01T01:00'], pm2_5: [null, null] },
    });

    const nonPollenOnly = await runToolContract(openmeteoGetAirQualityTool, {
      latitude: 48.86,
      longitude: 2.35,
      start_date: '2021-07-01',
      end_date: '2021-07-01',
      hourly_variables: ['pm2_5'],
      domains: 'cams_global',
    });

    const nonPollenNotice = String(
      (nonPollenOnly.structuredContent as { notice?: string }).notice ?? '',
    );
    expect(nonPollenNotice).toContain('No hourly data for pm2_5');
    expect(nonPollenNotice).not.toContain('pollen');
    expect(nonPollenNotice).not.toContain('cams_europe');

    // Mixed: both pm2_5 and grass_pollen null in current and hourly under cams_global.
    mockGetAirQuality.mockResolvedValue({
      ...PARIS_GLOBAL_POLLEN,
      current: { time: '2026-12-15T06:00', interval: 3600, pm2_5: null, grass_pollen: null },
      hourly_units: { time: 'iso8601', pm2_5: 'μg/m³', grass_pollen: 'grains/m³' },
      hourly: {
        time: ['2021-07-01T00:00', '2021-07-01T01:00'],
        pm2_5: [null, null],
        grass_pollen: [null, null],
      },
    });

    const mixed = await runToolContract(openmeteoGetAirQualityTool, {
      latitude: 48.86,
      longitude: 2.35,
      start_date: '2021-07-01',
      end_date: '2021-07-01',
      current_variables: ['pm2_5', 'grass_pollen'],
      hourly_variables: ['pm2_5', 'grass_pollen'],
      domains: 'cams_global',
    });

    const mixedNotice = String((mixed.structuredContent as { notice?: string }).notice ?? '');
    expect(mixedNotice).toContain('No current value for pm2_5 — the value is null even though');
    expect(mixedNotice).toContain('No current value for grass_pollen under domains: "cams_global"');
    expect(mixedNotice).toContain('No hourly data for pm2_5 anywhere in the requested window');
    expect(mixedNotice).toContain('No hourly data for grass_pollen under domains: "cams_global"');
  });

  it('qualifies August 2022 archive start as cams_global while noting earlier cams_europe coverage', () => {
    const dateOutOfRange = openmeteoGetAirQualityTool.errors?.find(
      (e) => e.reason === 'date_out_of_range',
    );
    for (const text of [
      openmeteoGetAirQualityTool.description,
      openmeteoGetAirQualityTool.input.shape.start_date.description ?? '',
      dateOutOfRange?.recovery ?? '',
    ]) {
      expect(text).toContain('cams_global');
      expect(text).toContain('cams_europe');
      expect(text).toContain('August 2022');
    }
  });
});

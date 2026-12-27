/**
 * @fileoverview Tests for openmeteo_get_flood tool.
 * @module tests/tools/get-flood.tool.test
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CanvasRegistry,
  DataCanvas,
  DEFAULT_CANVAS_REGISTRY_OPTIONS,
  DuckdbProvider,
} from '@cyanheads/mcp-ts-core/canvas';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { openmeteoDataframeQueryTool } from '@/mcp-server/tools/definitions/dataframe-query.tool.js';
import { openmeteoGetFloodTool } from '@/mcp-server/tools/definitions/get-flood.tool.js';
import { FLOOD_MODELS } from '@/mcp-server/tools/model-catalog.js';
import { INLINE_CHARS } from '@/mcp-server/tools/spill-utils.js';
import { renderedText } from '../helpers/commonmark.js';
import { firstText, trailerOf } from '../helpers/content.js';
import { rowBudgetFor, structuredSize } from '../helpers/inline-surface.js';
import { expectNoCanvasDisclosureOnce } from '../helpers/no-canvas.js';
import { wireError } from '../helpers/wire-error.js';

const mockGetFlood = vi.fn();
const mockSpillover = vi.fn();

vi.mock('@/services/open-meteo/open-meteo-service.js', () => ({
  getOpenMeteoService: () => ({ getFlood: mockGetFlood }),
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
const dailyDates = (count: number, from = '1984-01-01'): string[] =>
  Array.from({ length: count }, (_, i) => {
    const d = new Date(from);
    d.setDate(d.getDate() + i);
    return d.toISOString().slice(0, 10);
  });

const MOCK_RESPONSE = {
  latitude: 47.6,
  longitude: -122.3,
  utc_offset_seconds: -25200,
  timezone: 'America/Los_Angeles',
  timezone_abbreviation: 'GMT-7',
  generationtime_ms: 1.1,
  daily_units: { time: 'iso8601', river_discharge: 'm³/s', river_discharge_p25: 'm³/s' },
  daily: {
    time: ['2026-06-03', '2026-06-04'],
    river_discharge: [120.5, 118.0],
    river_discharge_p25: [95.0, 92.5],
  },
};

describe('openmeteoGetFloodTool', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCanvasInstance = undefined; // reset canvas to disabled state
    // Default spillover mock: fit result (no spill) — overridden per test
    mockSpillover.mockResolvedValue({
      spilled: false,
      previewRows: [],
    });
  });

  it('reshapes daily discharge response into per-date records', async () => {
    mockGetFlood.mockResolvedValue(MOCK_RESPONSE);
    const ctx = createMockContext({ errors: openmeteoGetFloodTool.errors });
    const input = openmeteoGetFloodTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      daily_variables: ['river_discharge', 'river_discharge_p25'],
    });
    const result = await openmeteoGetFloodTool.handler(input, ctx);

    expect(result.daily).toHaveLength(2);
    expect(result.daily[0]).toEqual({
      time: '2026-06-03',
      river_discharge: 120.5,
      river_discharge_p25: 95.0,
    });
    expect(result.daily[1]).toEqual({
      time: '2026-06-04',
      river_discharge: 118.0,
      river_discharge_p25: 92.5,
    });
    expect(result.daily_units).toMatchObject({ river_discharge: 'm³/s' });
    expect(result.record_count).toBe(2);
    expect(result.truncated).toBe(false);
    expect(result.canvas_id).toBeUndefined();
    expect(result.table_name).toBeUndefined();
  });

  it('preserves null values for coordinates outside GloFAS coverage', async () => {
    mockGetFlood.mockResolvedValue({
      ...MOCK_RESPONSE,
      daily: {
        time: ['2026-06-03'],
        river_discharge: [null],
      },
    });
    const ctx = createMockContext({ errors: openmeteoGetFloodTool.errors });
    const input = openmeteoGetFloodTool.input.parse({
      latitude: 0,
      longitude: 0,
      daily_variables: ['river_discharge'],
    });
    const result = await openmeteoGetFloodTool.handler(input, ctx);
    expect(result.daily[0]?.river_discharge).toBeNull();
  });

  it('throws no_variables_requested (reason + recovery hint) when daily_variables is empty', async () => {
    // Schema now accepts [] (optional, .min(1) dropped), so the input parses and the
    // declared recovery fires instead of a generic Zod rejection — no bypass needed.
    const input = openmeteoGetFloodTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      daily_variables: [],
    });
    await expect(wireError(openmeteoGetFloodTool, input)).resolves.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'no_variables_requested',
        recovery: { hint: expect.stringContaining('daily_variables') },
      },
    });
  });

  it('throws no_variables_requested when daily_variables is omitted entirely', async () => {
    const ctx = createMockContext({ errors: openmeteoGetFloodTool.errors });
    const input = openmeteoGetFloodTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
    });
    await expect(openmeteoGetFloodTool.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'no_variables_requested' },
    });
  });

  /**
   * #25 — GloFAS requires start_date and end_date together and rejects forecast_days
   * alongside either. Each combination below is the live API's documented behaviour;
   * before the guards, every one of them reached upstream and came back classified as
   * date_out_of_range with a recovery about the 1984 start_date floor — advice that
   * fixes none of them.
   */
  it('throws date_range_incomplete when only start_date is provided', async () => {
    const input = openmeteoGetFloodTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      daily_variables: ['river_discharge'],
      start_date: '2024-01-01',
    });
    await expect(wireError(openmeteoGetFloodTool, input)).resolves.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: expect.stringContaining('start_date'),
      data: {
        reason: 'date_range_incomplete',
        recovery: { hint: expect.stringContaining('end_date') },
      },
    });
    expect(mockGetFlood).not.toHaveBeenCalled();
  });

  it('throws date_range_incomplete when only end_date is provided', async () => {
    const ctx = createMockContext({ errors: openmeteoGetFloodTool.errors });
    const input = openmeteoGetFloodTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      daily_variables: ['river_discharge'],
      end_date: '2024-01-02',
    });
    await expect(openmeteoGetFloodTool.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: expect.stringContaining('end_date'),
      data: { reason: 'date_range_incomplete' },
    });
    expect(mockGetFlood).not.toHaveBeenCalled();
  });

  it.each([
    ['start_date only', { start_date: '2024-01-01' }],
    ['end_date only', { end_date: '2024-01-02' }],
    ['a correctly paired range', { start_date: '2024-01-01', end_date: '2024-01-02' }],
  ])(
    'throws forecast_days_conflict when forecast_days is combined with %s',
    async (_label, dates) => {
      const input = openmeteoGetFloodTool.input.parse({
        latitude: 47.6,
        longitude: -122.3,
        daily_variables: ['river_discharge'],
        forecast_days: 7,
        ...dates,
      });
      await expect(wireError(openmeteoGetFloodTool, input)).resolves.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: {
          reason: 'forecast_days_conflict',
          recovery: { hint: expect.stringContaining('forecast_days') },
        },
      });
      expect(mockGetFlood).not.toHaveBeenCalled();
    },
  );

  it('accepts forecast_days alone and a paired range alone', async () => {
    mockGetFlood.mockResolvedValue(MOCK_RESPONSE);
    const ctx = createMockContext({ errors: openmeteoGetFloodTool.errors });

    const forecastOnly = openmeteoGetFloodTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      daily_variables: ['river_discharge'],
      forecast_days: 7,
    });
    await expect(openmeteoGetFloodTool.handler(forecastOnly, ctx)).resolves.toMatchObject({
      truncated: false,
    });

    const rangeOnly = openmeteoGetFloodTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      daily_variables: ['river_discharge'],
      start_date: '2024-01-01',
      end_date: '2024-01-02',
    });
    await expect(openmeteoGetFloodTool.handler(rangeOnly, ctx)).resolves.toMatchObject({
      truncated: false,
    });
    expect(mockGetFlood).toHaveBeenCalledTimes(2);
  });

  it('throws date_order_invalid when end_date before start_date', async () => {
    const ctx = createMockContext({ errors: openmeteoGetFloodTool.errors });
    const input = openmeteoGetFloodTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      daily_variables: ['river_discharge'],
      start_date: '2023-07-10',
      end_date: '2023-07-01',
    });
    await expect(openmeteoGetFloodTool.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'date_order_invalid' },
    });
  });

  it('throws date_out_of_range when start_date before 1984', async () => {
    const ctx = createMockContext({ errors: openmeteoGetFloodTool.errors });
    const input = openmeteoGetFloodTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      daily_variables: ['river_discharge'],
      start_date: '1980-01-01',
      end_date: '1980-12-31',
    });
    await expect(openmeteoGetFloodTool.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'date_out_of_range' },
    });
  });

  it('throws date_out_of_range when API error envelope has date-related reason', async () => {
    mockGetFlood.mockResolvedValue({
      ...MOCK_RESPONSE,
      error: true,
      // Verbatim from the live flood endpoint for an end_date past the last date it accepts.
      reason: "Parameter 'end_date' is out of allowed range from 1984-01-01 to 2027-11-10",
    });
    const ctx = createMockContext({ errors: openmeteoGetFloodTool.errors });
    const input = openmeteoGetFloodTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      daily_variables: ['river_discharge'],
      start_date: '2026-11-01',
      end_date: '2028-01-01',
    });
    await expect(openmeteoGetFloodTool.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'date_out_of_range' },
    });
  });

  // --- timezone (#38, #115, #131) --------------------------------------------

  it('treats an empty timezone as the tool default ("GMT") (#115, #131)', async () => {
    mockGetFlood.mockResolvedValue(MOCK_RESPONSE);
    const ctxEmpty = createMockContext({ errors: openmeteoGetFloodTool.errors });
    const ctxOmitted = createMockContext({ errors: openmeteoGetFloodTool.errors });
    const withEmpty = openmeteoGetFloodTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      daily_variables: ['river_discharge'],
      timezone: '',
    });
    const withOmitted = openmeteoGetFloodTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      daily_variables: ['river_discharge'],
    });
    await openmeteoGetFloodTool.handler(withEmpty, ctxEmpty);
    await openmeteoGetFloodTool.handler(withOmitted, ctxOmitted);
    expect(mockGetFlood).toHaveBeenCalledTimes(2);
    expect(mockGetFlood.mock.calls[0]?.slice(0, 3)).toEqual(
      mockGetFlood.mock.calls[1]?.slice(0, 3),
    );
    expect(mockGetFlood.mock.calls[0]?.[2]).toMatchObject({ timezone: 'GMT' });
  });

  it.each([' ', '   ', '\t'])(
    'rejects a whitespace-only timezone %j before the network call and names GMT default (#38, #115, #131)',
    async (timezone) => {
      const input = openmeteoGetFloodTool.input.parse({
        latitude: 47.6,
        longitude: -122.3,
        daily_variables: ['river_discharge'],
        timezone,
      });
      const error = await wireError(openmeteoGetFloodTool, input);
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
      expect(mockGetFlood).not.toHaveBeenCalled();
    },
  );

  it('reclassifies the upstream Invalid timezone envelope away from invalid_variable and names GMT default (#38, #115)', async () => {
    // Live upstream shape for an unknown zone: HTTP 400, {"reason":"Invalid timezone","error":true}.
    mockGetFlood.mockResolvedValue({ ...MOCK_RESPONSE, error: true, reason: 'Invalid timezone' });
    const input = openmeteoGetFloodTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      daily_variables: ['river_discharge'],
      timezone: 'Mars/Olympus',
    });
    const error = await wireError(openmeteoGetFloodTool, input);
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
    mockGetFlood.mockResolvedValue(MOCK_RESPONSE);
    const ctx = createMockContext({ errors: openmeteoGetFloodTool.errors });
    const input = openmeteoGetFloodTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      daily_variables: ['river_discharge'],
    });
    await openmeteoGetFloodTool.handler(input, ctx);
    expect(mockGetFlood).toHaveBeenCalledWith(
      47.6,
      -122.3,
      expect.objectContaining({ timezone: 'GMT' }),
      ctx,
    );
  });

  it('emits the positive-offset daily date shift notice on both surfaces when utc_offset_seconds > 0 (#115)', async () => {
    // Verbatim live captures from /v1/flood at Brussels (50.625, 5.575, 2021-07-12..16).
    const positiveCases = [
      {
        label: 'Europe/Brussels (+01:00 via timezone: "auto")',
        requestedTimezone: 'auto',
        response: {
          latitude: 50.625,
          longitude: 5.575012,
          generationtime_ms: 0.155,
          utc_offset_seconds: 3600,
          timezone: 'Europe/Brussels',
          timezone_abbreviation: 'GMT+1',
          daily_units: { time: 'iso8601', river_discharge: 'm³/s' },
          daily: {
            time: ['2021-07-12', '2021-07-13', '2021-07-14', '2021-07-15', '2021-07-16'],
            river_discharge: [37.02, 35.06, 411.1, 1257.93, 692.43],
          },
        },
        expectedOffset: 'UTC+01:00',
      },
      {
        label: 'Asia/Kathmandu (+05:45 sub-hour positive offset)',
        requestedTimezone: 'Asia/Kathmandu',
        response: {
          latitude: 50.625,
          longitude: 5.575012,
          generationtime_ms: 0.1,
          utc_offset_seconds: 20700,
          timezone: 'Asia/Kathmandu',
          timezone_abbreviation: 'GMT+5:45',
          daily_units: { time: 'iso8601', river_discharge: 'm³/s' },
          daily: {
            time: ['2021-07-12', '2021-07-13', '2021-07-14', '2021-07-15', '2021-07-16'],
            river_discharge: [37.02, 35.06, 411.1, 1257.93, 692.43],
          },
        },
        expectedOffset: 'UTC+05:45',
      },
    ];

    for (const { requestedTimezone, response, expectedOffset } of positiveCases) {
      mockGetFlood.mockResolvedValue(response);
      const result = await runToolContract(openmeteoGetFloodTool, {
        latitude: 50.625,
        longitude: 5.575,
        start_date: '2021-07-12',
        end_date: '2021-07-16',
        daily_variables: ['river_discharge'],
        models: ['consolidated_v4'],
        timezone: requestedTimezone,
      });

      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as { timezone: string; notice?: string };
      expect(structured.timezone).toBe(response.timezone);
      expect(structured.notice).toContain(response.timezone);
      expect(structured.notice).toContain(expectedOffset);
      expect(structured.notice).toContain('one day after its model date');
      expect(structured.notice).toContain('timezone: "GMT"');
      const allText = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
      expect(allText).toContain('one day after its model date');
      expect(allText).toContain('timezone: "GMT"');
    }
  });

  it('emits no daily date shift notice when utc_offset_seconds <= 0 (#115)', async () => {
    const nonPositiveCases = [
      {
        requestedTimezone: undefined,
        response: {
          latitude: 50.625,
          longitude: 5.575012,
          generationtime_ms: 0.059,
          utc_offset_seconds: 0,
          timezone: 'GMT',
          timezone_abbreviation: 'GMT',
          daily_units: { time: 'iso8601', river_discharge: 'm³/s' },
          daily: {
            time: ['2021-07-12', '2021-07-13', '2021-07-14', '2021-07-15', '2021-07-16'],
            river_discharge: [35.06, 411.1, 1257.93, 692.43, 365.44],
          },
        },
      },
      {
        requestedTimezone: 'America/Los_Angeles',
        response: {
          latitude: 50.625,
          longitude: 5.575012,
          generationtime_ms: 0.064,
          utc_offset_seconds: -28800,
          timezone: 'America/Los_Angeles',
          timezone_abbreviation: 'GMT-8',
          daily_units: { time: 'iso8601', river_discharge: 'm³/s' },
          daily: {
            time: ['2021-07-12', '2021-07-13', '2021-07-14', '2021-07-15', '2021-07-16'],
            river_discharge: [35.06, 411.1, 1257.93, 692.43, 365.44],
          },
        },
      },
    ];

    for (const { requestedTimezone, response } of nonPositiveCases) {
      mockGetFlood.mockResolvedValue(response);
      const result = await runToolContract(openmeteoGetFloodTool, {
        latitude: 50.625,
        longitude: 5.575,
        start_date: '2021-07-12',
        end_date: '2021-07-16',
        daily_variables: ['river_discharge'],
        models: ['consolidated_v4'],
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
    mockGetFlood.mockResolvedValue(MOCK_RESPONSE);
    const ctx = createMockContext({ errors: openmeteoGetFloodTool.errors });
    const input = openmeteoGetFloodTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      daily_variables: ['river_discharge'],
      timezone: 'America/Los_Angeles',
    });
    await openmeteoGetFloodTool.handler(input, ctx);
    expect(mockGetFlood).toHaveBeenCalledWith(
      47.6,
      -122.3,
      expect.objectContaining({ timezone: 'America/Los_Angeles' }),
      ctx,
    );
  });

  it('frames the upstream unknown-variable rejection with the offending name and recovery hint', async () => {
    // Real upstream reason shape from the live flood endpoint (Swift type-init jargon).
    // Non-date reasons must route to invalid_variable, not date_out_of_range.
    mockGetFlood.mockResolvedValue({
      ...MOCK_RESPONSE,
      error: true,
      reason:
        'Invalid value: Cannot initialize ForecastVariableDaily from invalid String value bogus_discharge',
    });
    const input = openmeteoGetFloodTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      daily_variables: ['bogus_discharge'],
    });
    const error = await wireError(openmeteoGetFloodTool, input);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: expect.stringMatching(/^Unknown discharge variable name: bogus_discharge\./),
      data: {
        reason: 'invalid_variable',
        recovery: { hint: expect.stringMatching(/^Valid variables: river_discharge, /) },
      },
    });
    // No models went upstream, so the rejected name is a variable: the hint lists no models.
    expect(error.data?.recovery?.hint).not.toContain('Documented models');
    for (const model of FLOOD_MODELS) expect(error.data?.recovery?.hint).not.toContain(model.name);
  });

  it('classifies the upstream too-much-data rejection as request_too_large (#50)', async () => {
    // A multi-decade reanalysis pull across every percentile: the names are valid and
    // the dates are in range, so neither the unknown-name nor the date branch fits.
    mockGetFlood.mockResolvedValue({
      ...MOCK_RESPONSE,
      error: true,
      reason:
        'Your API call requests too much data. Please reduce the number of variables, locations and/or weather models.',
    });
    const input = openmeteoGetFloodTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      daily_variables: ['river_discharge', 'river_discharge_p25', 'river_discharge_p75'],
      start_date: '1984-01-01',
      end_date: '2023-12-31',
    });
    const error = await wireError(openmeteoGetFloodTool, input);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'request_too_large',
        recovery: { hint: expect.stringContaining('Narrow the request') },
      },
    });
    expect(error.message).toContain('too much data at once');
    expect(error.message).toContain('fewer daily_variables');
    expect(error.message).not.toMatch(/exact Open-Meteo API name/);
    // The date branch must not claim it: the reason carries neither "date" nor "range".
    expect(error.message).not.toMatch(/GloFAS range/);
  });

  it('returns empty daily array when API returns no daily block', async () => {
    mockGetFlood.mockResolvedValue({
      ...MOCK_RESPONSE,
      daily: undefined,
    });
    const ctx = createMockContext({ errors: openmeteoGetFloodTool.errors });
    const input = openmeteoGetFloodTool.input.parse({
      latitude: 0,
      longitude: 0,
      daily_variables: ['river_discharge'],
    });
    const result = await openmeteoGetFloodTool.handler(input, ctx);
    expect(result.daily).toHaveLength(0);
    expect(result.record_count).toBe(0);
  });

  /**
   * #19 — a full 1984→present date-range pull is ~15.5k daily records (~285 KB) and
   * had no retrieval path: every row came back inline with no canvas handle. Spill
   * eligibility is payload size, never row count — see spill-utils.
   */
  it('spills to DataCanvas and sets truncated=true when the payload exceeds the inline budget', async () => {
    const days = 15_537; // 1984-01-01 → present, the earliest date GloFAS accepts to today
    const time = dailyDates(days);
    mockGetFlood.mockResolvedValue({
      ...MOCK_RESPONSE,
      daily: {
        time,
        river_discharge: time.map((_, i) => 100 + (i % 40) + 0.5),
        river_discharge_p25: time.map((_, i) => 80 + (i % 30) + 0.5),
      },
    });

    const previewRows = time.slice(0, 5).map((t, i) => ({
      time: t,
      river_discharge: 100 + i,
      river_discharge_p25: 80 + i,
    }));
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: days, tableName: 'spilled_flood01' },
      previewRows,
    });

    const mockInstance = { canvasId: 'canvas-flood-123' };
    const mockCanvas = { acquire: vi.fn().mockResolvedValue(mockInstance) };
    mockCanvasInstance = mockCanvas;

    const ctx = createMockContext({ errors: openmeteoGetFloodTool.errors });
    const input = openmeteoGetFloodTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      daily_variables: ['river_discharge', 'river_discharge_p25'],
      start_date: '1984-01-01',
      end_date: '2026-07-15',
    });
    const result = await openmeteoGetFloodTool.handler(input, ctx);

    expect(mockCanvas.acquire).toHaveBeenCalled();
    expect(result.truncated).toBe(true);
    expect(result.canvas_id).toBe('canvas-flood-123');
    expect(result.table_name).toBe('spilled_flood01');
    expect(result.record_count).toBe(days); // full staged total, not the preview length
    // The preview is selected here, against this server's inline ceiling, rather than
    // read off spillover()'s own buffer — the two measure rows in different currencies.
    expect(result.daily.length).toBeGreaterThan(0);
    expect(result.daily.length).toBeLessThan(days);
    expect(result.daily).not.toEqual(previewRows);
  });

  it('starts the canvas-path preview at the first row carrying data', async () => {
    // The canvas branch used to echo spillover()'s chronological head, so a reanalysis
    // range opening before GloFAS discharge begins previewed nothing but nulls.
    // It now takes the same boundedPreview() selection the canvas-less branch does;
    // the staged table still holds every row in chronological order.
    const days = 15_000;
    const nullRun = 4_749; // 1984-01-01 → 1996-12-31, null before GloFAS discharge begins
    const time = dailyDates(days);
    mockGetFlood.mockResolvedValue({
      ...MOCK_RESPONSE,
      daily: {
        time,
        river_discharge: time.map((_, i) => (i < nullRun ? null : 100 + (i % 40) + 0.5)),
      },
    });
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: days, tableName: 'spilled_flood03' },
      previewRows: [],
    });
    mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-flood-3' }) };

    const ctx = createMockContext({ errors: openmeteoGetFloodTool.errors });
    const input = openmeteoGetFloodTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      daily_variables: ['river_discharge'],
      start_date: '1984-01-01',
      end_date: '2026-07-15',
    });
    const result = await openmeteoGetFloodTool.handler(input, ctx);

    expect(result.daily[0]?.time).toBe(time[nullRun]);
    expect(result.daily.every((r) => r.river_discharge !== null)).toBe(true);
    expect(result.record_count).toBe(days); // skipped rows are still counted
  });

  it('passes the caller canvas_id through to acquire', async () => {
    const time = dailyDates(15_000);
    mockGetFlood.mockResolvedValue({
      ...MOCK_RESPONSE,
      daily: { time, river_discharge: time.map((_, i) => 100 + (i % 40) + 0.5) },
    });
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: time.length, tableName: 'spilled_reuse' },
      previewRows: [],
    });
    const acquire = vi.fn().mockResolvedValue({ canvasId: 'existCv001' });
    mockCanvasInstance = { acquire };

    const ctx = createMockContext({ errors: openmeteoGetFloodTool.errors });
    const input = openmeteoGetFloodTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      daily_variables: ['river_discharge'],
      start_date: '1984-01-01',
      end_date: '2026-07-15',
      canvas_id: 'existCv001',
    });
    await openmeteoGetFloodTool.handler(input, ctx);
    expect(acquire).toHaveBeenCalledWith('existCv001', ctx, { signal: ctx.signal });
  });

  it('types discharge columns from every staged row, not a leading window', async () => {
    // A coordinate outside GloFAS coverage is null down its whole column, and
    // discharge readings that open on whole numbers must not type as integers —
    // the appender would truncate every fractional reading that follows.
    const time = dailyDates(15_000);
    mockGetFlood.mockResolvedValue({
      ...MOCK_RESPONSE,
      daily: {
        time,
        river_discharge: time.map((_, i) => (i < 3 ? 100 : 100 + (i % 40) + 0.5)),
        river_discharge_p25: time.map(() => null),
      },
    });
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: time.length, tableName: 'spilled_types' },
      previewRows: [],
    });
    mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-types' }) };

    const ctx = createMockContext({ errors: openmeteoGetFloodTool.errors });
    const input = openmeteoGetFloodTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      daily_variables: ['river_discharge', 'river_discharge_p25'],
      start_date: '1984-01-01',
      end_date: '2026-07-15',
    });
    await openmeteoGetFloodTool.handler(input, ctx);

    expect(spilledSchemaType('river_discharge')).toBe('DOUBLE');
    expect(spilledSchemaType('time')).toBe('VARCHAR');
    // No non-null evidence anywhere in an out-of-coverage column — VARCHAR is the
    // framework's documented fallback, and every cell in it is null regardless.
    expect(spilledSchemaType('river_discharge_p25')).toBe('VARCHAR');
  });

  it('stages on its own budget decision rather than re-asking spillover (#41)', async () => {
    // spillover() measures rows by JSON length alone, where this server's ceiling also
    // charges the row separators and the wider markdown rendering. Handing it the same
    // budget would let it decline a set the ceiling already rejected and return the
    // whole thing inline under truncated: false — the overshoot the ceiling exists to
    // prevent. It is told to stage instead, and truncated follows the decision made here.
    const time = dailyDates(15_000);
    mockGetFlood.mockResolvedValue({
      ...MOCK_RESPONSE,
      daily: { time, river_discharge: time.map((_, i) => 100 + (i % 40) + 0.5) },
    });
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: time.length, tableName: 'spilled_flood02' },
      previewRows: [],
    });
    mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-flood-2' }) };

    const ctx = createMockContext({ errors: openmeteoGetFloodTool.errors });
    const input = openmeteoGetFloodTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      daily_variables: ['river_discharge'],
      start_date: '1984-01-01',
      end_date: '2026-07-15',
    });
    const result = await openmeteoGetFloodTool.handler(input, ctx);

    const [opts] = mockSpillover.mock.calls[0] as [{ previewChars: number }];
    expect(opts.previewChars).toBe(1);
    expect(result.truncated).toBe(true);
    expect(result.canvas_id).toBe('canvas-flood-2');
    expect(result.table_name).toBe('spilled_flood02');
    expect(result.record_count).toBe(time.length);
  });

  it('returns inline without touching a canvas when the payload fits', async () => {
    mockGetFlood.mockResolvedValue(MOCK_RESPONSE);
    const acquire = vi.fn();
    mockCanvasInstance = { acquire };

    const ctx = createMockContext({ errors: openmeteoGetFloodTool.errors });
    const input = openmeteoGetFloodTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      daily_variables: ['river_discharge'],
      forecast_days: 210,
    });
    const result = await openmeteoGetFloodTool.handler(input, ctx);

    expect(result.truncated).toBe(false);
    expect(result.record_count).toBe(2);
    // A result that fits must not mint a canvas — an acquired-but-unused canvas
    // holds a per-tenant slot the caller never learns about.
    expect(acquire).not.toHaveBeenCalled();
    expect(mockSpillover).not.toHaveBeenCalled();
  });

  it('bounds the preview and sets truncated=true when the payload is oversized and canvas is disabled', async () => {
    // #28: the budget check used to act only inside the `if (canvas)` branch, so a
    // deployment with DataCanvas off (CANVAS_PROVIDER_TYPE=none) fell through to an unbounded
    // inline return carrying truncated: false — the field a client reads to decide
    // whether anything is missing.
    const time = dailyDates(15_000);
    mockGetFlood.mockResolvedValue({
      ...MOCK_RESPONSE,
      daily: { time, river_discharge: time.map((_, i) => 100 + (i % 40) + 0.5) },
    });
    mockCanvasInstance = undefined; // CANVAS_PROVIDER_TYPE=none

    const ctx = createMockContext({ errors: openmeteoGetFloodTool.errors });
    const input = openmeteoGetFloodTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      daily_variables: ['river_discharge'],
      start_date: '1984-01-01',
      end_date: '2026-07-15',
    });
    const result = await openmeteoGetFloodTool.handler(input, ctx);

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
    const time = dailyDates(15_000);
    mockGetFlood.mockResolvedValue({
      ...MOCK_RESPONSE,
      daily: { time, river_discharge: time.map((_, i) => 100 + (i % 40) + 0.5) },
    });
    mockCanvasInstance = undefined; // CANVAS_PROVIDER_TYPE=none

    const result = await runToolContract(openmeteoGetFloodTool, {
      latitude: 47.6,
      longitude: -122.3,
      daily_variables: ['river_discharge'],
      start_date: '1984-01-01',
      end_date: '2026-07-15',
    });

    expectNoCanvasDisclosureOnce(result, 'fewer daily_variables');
  });

  it('names the disabled canvas and the narrowing levers in the truncated no-canvas format()', () => {
    const text = firstText(
      openmeteoGetFloodTool.format!({
        latitude: 47.6,
        longitude: -122.3,
        timezone: 'America/Los_Angeles',
        record_count: 15_000,
        daily: [{ time: '1984-01-01', river_discharge: 120.5 }],
        daily_units: { river_discharge: 'm³/s' },
        canvas_id: undefined,
        table_name: undefined,
        truncated: true,
      }),
    );
    // The short line only (#55) — the full disclosure reaches content[] via the notice trailer.
    expect(text).toContain('bounded preview only; no canvas_id (DataCanvas disabled)');
    expect(text).not.toContain('CANVAS_PROVIDER_TYPE');
    expect(text).toContain('fewer daily_variables');
    // Heading reports the upstream total and does not claim a canvas holds it.
    expect(text).toContain('1 shown of 15000 total rows)');
    expect(text).not.toContain('total rows on canvas');
  });

  it('formats output with GloFAS label and attribution', () => {
    const blocks = openmeteoGetFloodTool.format!({
      latitude: 47.6,
      longitude: -122.3,
      timezone: 'America/Los_Angeles',
      record_count: 1,
      daily: [{ time: '2026-06-03', river_discharge: 120.5 }],
      daily_units: { river_discharge: 'm³/s' },
      canvas_id: undefined,
      table_name: undefined,
      truncated: false,
    });
    expect(firstText(blocks)).toContain('GloFAS');
    expect(firstText(blocks)).toContain('river_discharge');
    expect(firstText(blocks)).toContain('Open-Meteo.com');
  });

  it('formats empty result with coverage notice', () => {
    const blocks = openmeteoGetFloodTool.format!({
      latitude: 0,
      longitude: 0,
      timezone: 'UTC',
      record_count: 0,
      daily: [],
      canvas_id: undefined,
      table_name: undefined,
      truncated: false,
    });
    expect(firstText(blocks)).toContain('GloFAS coverage');
  });

  it('formats truncated result with the canvas and table handles', () => {
    const text = firstText(
      openmeteoGetFloodTool.format!({
        latitude: 47.6,
        longitude: -122.3,
        timezone: 'America/Los_Angeles',
        record_count: 15_537,
        daily: [{ time: '1984-01-01', river_discharge: 120.5 }],
        daily_units: { time: 'iso8601', river_discharge: 'm³/s' },
        canvas_id: 'canvas-flood-123',
        table_name: 'spilled_flood01',
        truncated: true,
      }),
    );
    expect(text).toContain('canvas-flood-123');
    expect(text).toContain('spilled_flood01');
    expect(text).toContain('openmeteo_dataframe_query');
    expect(text).toContain('**Truncated:** true');
    // The truncated heading reports record_count, not the 1-row preview length —
    // text-only clients must not read the preview size as the dataset total.
    expect(text).toContain('1 shown of 15537 total');
  });

  it('renders every daily row in content[] with no cap or "…and N more" (format parity)', () => {
    // 35 rows is above the former 30-row render cap.
    const daily = Array.from({ length: 35 }, (_, i) => ({
      time: `2026-06-${String(i + 1).padStart(2, '0')}`,
      river_discharge: 1000 + i,
    }));
    const text = firstText(
      openmeteoGetFloodTool.format!({
        latitude: 47.6,
        longitude: -122.3,
        timezone: 'America/Los_Angeles',
        record_count: 35,
        daily,
        daily_units: { river_discharge: 'm³/s' },
        canvas_id: undefined,
        table_name: undefined,
        truncated: false,
      }),
    );
    expect(text).toContain('### Daily discharge (35 records)');
    expect(text).toContain('river_discharge: 1000');
    expect(text).toContain('river_discharge: 1034'); // last row — not sliced at 30
    expect(text).not.toMatch(/and \d+ more/);
  });
});

describe('openmeteoGetFloodTool unserved-variable notice', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCanvasInstance = undefined;
    mockSpillover.mockResolvedValue({ spilled: false, previewRows: [] });
  });

  it('notices an all-null column upstream reported with unit "undefined"', async () => {
    // GloFAS shares the forecast API's variable parser, so a weather name it does not
    // serve comes back HTTP 200 with an all-null column rather than an error —
    // verified live with daily=precipitation_sum.
    mockGetFlood.mockResolvedValue({
      ...MOCK_RESPONSE,
      daily_units: { time: 'iso8601', river_discharge: 'm³/s', precipitation_sum: 'undefined' },
      daily: {
        time: ['2026-06-03', '2026-06-04'],
        river_discharge: [120.5, 118.0],
        precipitation_sum: [null, null],
      },
    });
    const ctx = createMockContext({ errors: openmeteoGetFloodTool.errors });
    const input = openmeteoGetFloodTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      daily_variables: ['river_discharge', 'precipitation_sum'],
    });

    await openmeteoGetFloodTool.handler(input, ctx);

    expect(getEnrichment(ctx).notice).toContain('precipitation_sum returned no data');
    expect(getEnrichment(ctx).notice).toContain('openmeteo_get_forecast');
  });

  it('stays quiet when every requested column carries a real unit', async () => {
    mockGetFlood.mockResolvedValue(MOCK_RESPONSE);
    const ctx = createMockContext({ errors: openmeteoGetFloodTool.errors });
    const input = openmeteoGetFloodTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      daily_variables: ['river_discharge'],
    });

    await openmeteoGetFloodTool.handler(input, ctx);

    expect(getEnrichment(ctx).notice).toBeUndefined();
  });

  // --- inline size ceiling (#41), canvas pointer (#44), coverage gaps (#40) ---

  const DISCHARGE_VARIABLES = [
    'river_discharge',
    'river_discharge_mean',
    'river_discharge_min',
    'river_discharge_max',
    'river_discharge_median',
    'river_discharge_p25',
    'river_discharge_p75',
  ];

  /** A multi-decade reanalysis pull across every discharge percentile. */
  const wideReanalysis = () => {
    const time = dailyDates(14_610);
    const daily: Record<string, (number | null)[] | string[]> = { time };
    const dailyUnits: Record<string, string> = { time: 'iso8601' };
    for (const variable of DISCHARGE_VARIABLES) {
      daily[variable] = time.map((_, row) => 100.25 + (row % 60));
      dailyUnits[variable] = 'm³/s';
    }
    return { time, daily, dailyUnits };
  };

  const wideInput = () =>
    openmeteoGetFloodTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      daily_variables: DISCHARGE_VARIABLES,
      start_date: '1984-01-01',
      end_date: '2023-12-31',
    });

  it('keeps both inline surfaces inside the ceiling when the spill stages (#41)', async () => {
    const { daily, dailyUnits } = wideReanalysis();
    mockGetFlood.mockResolvedValue({ ...MOCK_RESPONSE, daily_units: dailyUnits, daily });
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: 14_610, tableName: 'spilled_fl41' },
      previewRows: [],
    });
    mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-fl-41' }) };

    const ctx = createMockContext({ errors: openmeteoGetFloodTool.errors });
    const result = await openmeteoGetFloodTool.handler(wideInput(), ctx);

    expect(result.truncated).toBe(true);
    expect(structuredSize(result, ctx)).toBeLessThanOrEqual(INLINE_CHARS);
    expect(firstText(openmeteoGetFloodTool.format!(result)).length).toBeLessThanOrEqual(
      INLINE_CHARS,
    );
  });

  it('keeps both inline surfaces inside the ceiling with canvas disabled (#41)', async () => {
    const { daily, dailyUnits } = wideReanalysis();
    mockGetFlood.mockResolvedValue({ ...MOCK_RESPONSE, daily_units: dailyUnits, daily });
    mockCanvasInstance = undefined;

    const ctx = createMockContext({ errors: openmeteoGetFloodTool.errors });
    const result = await openmeteoGetFloodTool.handler(wideInput(), ctx);

    expect(result.truncated).toBe(true);
    expect(structuredSize(result, ctx)).toBeLessThanOrEqual(INLINE_CHARS);
    expect(firstText(openmeteoGetFloodTool.format!(result)).length).toBeLessThanOrEqual(
      INLINE_CHARS,
    );
  });

  it('names openmeteo_dataframe_describe before openmeteo_dataframe_query on both surfaces (#44)', async () => {
    const { daily, dailyUnits } = wideReanalysis();
    mockGetFlood.mockResolvedValue({ ...MOCK_RESPONSE, daily_units: dailyUnits, daily });
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: 14_610, tableName: 'spilled_fl44' },
      previewRows: [],
    });
    mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-fl-44' }) };

    const ctx = createMockContext({ errors: openmeteoGetFloodTool.errors });
    const result = await openmeteoGetFloodTool.handler(wideInput(), ctx);

    const notice = String(getEnrichment(ctx).notice);
    expect(notice).toContain('spilled_fl44');
    expect(notice.indexOf('openmeteo_dataframe_describe')).toBeGreaterThanOrEqual(0);
    expect(notice.indexOf('openmeteo_dataframe_describe')).toBeLessThan(
      notice.indexOf('openmeteo_dataframe_query'),
    );

    const text = firstText(openmeteoGetFloodTool.format!(result));
    expect(text.indexOf('openmeteo_dataframe_describe')).toBeGreaterThanOrEqual(0);
    expect(text.indexOf('openmeteo_dataframe_describe')).toBeLessThan(
      text.indexOf('openmeteo_dataframe_query'),
    );
  });

  it('keeps the unserved-column warning when the canvas pointer fires in the same call (#44)', async () => {
    const { time, daily, dailyUnits } = wideReanalysis();
    mockGetFlood.mockResolvedValue({
      ...MOCK_RESPONSE,
      daily_units: { ...dailyUnits, precipitation_sum: 'undefined' },
      daily: { ...daily, precipitation_sum: time.map(() => null) },
    });
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: 14_610, tableName: 'spilled_fl44b' },
      previewRows: [],
    });
    mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-fl-44b' }) };

    const ctx = createMockContext({ errors: openmeteoGetFloodTool.errors });
    await openmeteoGetFloodTool.handler(
      openmeteoGetFloodTool.input.parse({
        latitude: 47.6,
        longitude: -122.3,
        daily_variables: [...DISCHARGE_VARIABLES, 'precipitation_sum'],
        start_date: '1984-01-01',
        end_date: '2023-12-31',
      }),
      ctx,
    );

    const notice = String(getEnrichment(ctx).notice);
    expect(notice).toContain('precipitation_sum returned no data');
    expect(notice).toContain('openmeteo_dataframe_describe');
  });

  it('reports a reanalysis range that opens before GloFAS discharge begins (#40)', async () => {
    // A GloFAS range starting before discharge begins on 1997-01-01 comes back null
    // until it does, with the real m³/s unit throughout.
    const time = dailyDates(30, '1996-12-20');
    mockGetFlood.mockResolvedValue({
      ...MOCK_RESPONSE,
      daily_units: { time: 'iso8601', river_discharge: 'm³/s' },
      daily: {
        time,
        river_discharge: time.map((_, row) => (row < 12 ? null : 120 + row)),
      },
    });

    const ctx = createMockContext({ errors: openmeteoGetFloodTool.errors });
    const result = await openmeteoGetFloodTool.handler(
      openmeteoGetFloodTool.input.parse({
        latitude: 47.6,
        longitude: -122.3,
        daily_variables: ['river_discharge'],
        start_date: '1996-12-20',
        end_date: '1997-01-18',
      }),
      ctx,
    );

    const notice = String(getEnrichment(ctx).notice);
    expect(notice).toContain('Partial daily coverage for river_discharge');
    expect(notice).toContain(`data runs ${time[12]} to ${time[29]}`);
    expect(notice).toContain('12 of 30 rows are null');
    expect(result.record_count).toBe(30);
  });
});

describe('openmeteoGetFloodTool river-selection wording (#43)', () => {
  /*
   * GloFAS returns discharge for the 0.05° grid cell nearest the coordinate, which is
   * not reliably the cell on the river intended. Every surface that used to say
   * "snaps to the nearest river/stream" told a caller near a confluence or a pair of
   * parallel channels to trust a reach the API never promised.
   */
  const RIVER_SURFACES: [string, () => string][] = [
    ['tool description', () => openmeteoGetFloodTool.description],
    ['latitude input', () => openmeteoGetFloodTool.input.shape.latitude.description ?? ''],
    ['longitude input', () => openmeteoGetFloodTool.input.shape.longitude.description ?? ''],
    ['latitude output', () => openmeteoGetFloodTool.output.shape.latitude.description ?? ''],
    ['longitude output', () => openmeteoGetFloodTool.output.shape.longitude.description ?? ''],
  ];

  it.each(RIVER_SURFACES)('%s claims no nearest-river snap', (_surface, read) => {
    expect(read()).not.toMatch(/nearest (river|stream)/i);
  });

  it('the tool description states the nearest-0.05°-cell rule', () => {
    const text = openmeteoGetFloodTool.description;
    expect(text).toMatch(/0\.05° grid cell nearest/i);
    expect(text).toMatch(/not reliably on the river/i);
    expect(text).toMatch(/confluence/i);
  });

  it('the tool description tells a caller to step the coordinate 0.05° across the channel', () => {
    const text = openmeteoGetFloodTool.description;
    expect(text).toMatch(/step the coordinate 0\.05° across the channel/i);
    expect(text).not.toMatch(/0\.1°/);
  });

  it.each([
    ['latitude', () => openmeteoGetFloodTool.input.shape.latitude.description ?? ''],
    ['longitude', () => openmeteoGetFloodTool.input.shape.longitude.description ?? ''],
  ])('the %s input description states the selection rule', (_field, read) => {
    const text = read();
    expect(text).toMatch(/0\.05° grid cell/i);
    expect(text).toMatch(/not reliably on the river/i);
  });

  it('the snapped output coordinates are described as the grid cell the discharge comes from', () => {
    expect(openmeteoGetFloodTool.output.shape.latitude.description ?? '').toMatch(
      /grid cell the discharge comes from/i,
    );
  });

  it('keeps the out-of-coverage null statement distinct from river selection', () => {
    // Two different situations: a returned-but-possibly-wrong river, and no river at all.
    expect(openmeteoGetFloodTool.description).toMatch(/without GloFAS coverage/i);
    expect(openmeteoGetFloodTool.output.shape.daily.description ?? '').toMatch(
      /outside GloFAS coverage/i,
    );
  });

  it('leaves the error contract untouched — no new reason for river selection', () => {
    // Advisory guidance only: GloFAS answers a mis-selected river with HTTP 200.
    const reasons = openmeteoGetFloodTool.errors?.map((e) => e.reason) ?? [];
    expect(reasons).toEqual([
      'no_variables_requested',
      'date_range_incomplete',
      'forecast_days_conflict',
      'date_order_invalid',
      'date_out_of_range',
      'invalid_variable',
      'invalid_timezone',
      'request_too_large',
      'coverage_gap',
      'rate_limited',
      'upstream_unavailable',
      'upstream_timeout',
      'upstream_rejected',
      'api_key_rejected',
      'plan_quota_exhausted',
      'request_too_long',
    ]);
  });
});

describe('openmeteoGetFloodTool GloFAS model selection (#79)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCanvasInstance = undefined;
  });

  /** The repro point and dates from the issue: the last three days consolidated_v4 serves. */
  const REPRO = {
    latitude: 47.48,
    longitude: -122.21,
    daily_variables: ['river_discharge', 'river_discharge_max'],
    start_date: '2025-05-29',
    end_date: '2025-05-31',
  };

  /** Live seamless_v4 answer for REPRO — forecast-run values, with spread in _max. */
  const SEAMLESS_REPRO = {
    ...MOCK_RESPONSE,
    latitude: 47.475006,
    longitude: -122.22499,
    daily_units: { time: 'iso8601', river_discharge: 'm³/s', river_discharge_max: 'm³/s' },
    daily: {
      time: ['2025-05-29', '2025-05-30', '2025-05-31'],
      river_discharge: [7.63, 7.0, 6.57],
      river_discharge_max: [7.65, 7.28, 6.57],
    },
  };

  /** The upstream params the handler sent on its one call. */
  const sentParams = () => mockGetFlood.mock.calls[0]?.[2] as Record<string, unknown>;

  it('sends no models parameter and leaves structuredContent unchanged when models is omitted', async () => {
    mockGetFlood.mockResolvedValue(SEAMLESS_REPRO);

    const result = await runToolContract(openmeteoGetFloodTool, REPRO);

    expect(result.isError).toBeFalsy();
    expect(sentParams().models).toBeUndefined();
    // Serialized, as the wire carries it: an undefined value leaves no key behind.
    expect(JSON.parse(JSON.stringify(result.structuredContent))).toStrictEqual({
      latitude: 47.475006,
      longitude: -122.22499,
      timezone: 'America/Los_Angeles',
      record_count: 3,
      daily: [
        { time: '2025-05-29', river_discharge: 7.63, river_discharge_max: 7.65 },
        { time: '2025-05-30', river_discharge: 7, river_discharge_max: 7.28 },
        { time: '2025-05-31', river_discharge: 6.57, river_discharge_max: 6.57 },
      ],
      daily_units: { time: 'iso8601', river_discharge: 'm³/s', river_discharge_max: 'm³/s' },
      truncated: false,
    });
  });

  it('names seamless_v4 and both of its spans under the neutral heading when models is omitted', async () => {
    mockGetFlood.mockResolvedValue(SEAMLESS_REPRO);

    const result = await runToolContract(openmeteoGetFloodTool, REPRO);

    const [heading, modelLine] = firstText(result.content).split('\n');
    expect(heading).toBe('## GloFAS river discharge');
    expect(modelLine).toBe(
      '**Model:** seamless_v4 (default — consolidated_v4 reanalysis before 2023-08-05, forecast_v4 runs from 2023-08-05 into the live forecast)',
    );
    expect(firstText(result.content)).not.toContain('river discharge forecast');
  });

  it('forwards consolidated_v4 and returns the reanalysis values, echoing models on both surfaces', async () => {
    // Live consolidated_v4 answer for the repro input: every statistic repeats river_discharge.
    mockGetFlood.mockResolvedValue({
      ...SEAMLESS_REPRO,
      daily: {
        time: ['2025-05-29', '2025-05-30', '2025-05-31'],
        river_discharge: [7.09, 6.66, 6.28],
        river_discharge_max: [7.09, 6.66, 6.28],
      },
    });

    const result = await runToolContract(openmeteoGetFloodTool, {
      ...REPRO,
      models: ['consolidated_v4'],
    });

    expect(result.isError).toBeFalsy();
    expect(sentParams().models).toEqual(['consolidated_v4']);
    const structured = result.structuredContent as { daily: Record<string, unknown>[] } & Record<
      string,
      unknown
    >;
    expect(structured.models).toEqual(['consolidated_v4']);
    expect(structured.daily.map((row) => row.river_discharge)).toEqual([7.09, 6.66, 6.28]);

    const text = firstText(result.content);
    expect(text).toContain('## GloFAS river discharge\n**Model:** consolidated_v4\n');
    expect(text).toContain('river_discharge: 7.09');
  });

  it.each([[[]], [['', ' ']]])('treats a blank models list %j as omitted', async (models) => {
    mockGetFlood.mockResolvedValue(SEAMLESS_REPRO);

    const result = await runToolContract(openmeteoGetFloodTool, { ...REPRO, models });

    expect(sentParams().models).toBeUndefined();
    expect(JSON.stringify(result.structuredContent)).not.toContain('"models"');
    expect(firstText(result.content)).toContain('**Model:** seamless_v4 (default');
  });

  it('sends a name outside the catalog upstream unrejected (a GloFAS v3 selector)', async () => {
    mockGetFlood.mockResolvedValue(SEAMLESS_REPRO);

    const result = await runToolContract(openmeteoGetFloodTool, {
      ...REPRO,
      models: [' seamless_v3 '],
    });

    expect(result.isError).toBeFalsy();
    expect(sentParams().models).toEqual(['seamless_v3']);
    expect((result.structuredContent as { models?: string[] }).models).toEqual(['seamless_v3']);
  });

  it('leaves models uncapped by default (#127) and caps at 6 under OPENMETEO_CLAMP_LIMITS=false', async () => {
    const parse = (tool: typeof openmeteoGetFloodTool, count: number) =>
      tool.input.safeParse({
        ...REPRO,
        models: Array.from({ length: count }, (_, i) => `m${i}`),
      }).success;
    expect(parse(openmeteoGetFloodTool, 6)).toBe(true);
    expect(parse(openmeteoGetFloodTool, 7)).toBe(true);

    vi.stubEnv('OPENMETEO_CLAMP_LIMITS', 'false');
    try {
      vi.resetModules();
      const { openmeteoGetFloodTool: strictTool } = await import(
        '@/mcp-server/tools/definitions/get-flood.tool.js'
      );
      expect(parse(strictTool, 6)).toBe(true);
      expect(parse(strictTool, 7)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it('returns suffixed columns for two models on both surfaces, and names the model with no data', async () => {
    // Live: consolidated_v4,forecast_v4 with forecast_days=2 at the repro point —
    // consolidated_v4 serves no forecast days, so its columns come back null with a real unit.
    mockGetFlood.mockResolvedValue({
      ...SEAMLESS_REPRO,
      daily_units: {
        time: 'iso8601',
        river_discharge_consolidated_v4: 'm³/s',
        river_discharge_forecast_v4: 'm³/s',
      },
      daily: {
        time: ['2026-10-24', '2026-10-25'],
        river_discharge_consolidated_v4: [null, null],
        river_discharge_forecast_v4: [3.29, 3.31],
      },
    });

    const result = await runToolContract(openmeteoGetFloodTool, {
      latitude: 47.48,
      longitude: -122.21,
      daily_variables: ['river_discharge'],
      forecast_days: 2,
      models: ['consolidated_v4', 'forecast_v4'],
    });

    expect(result.isError).toBeFalsy();
    expect(sentParams()).toMatchObject({
      forecast_days: 2,
      models: ['consolidated_v4', 'forecast_v4'],
    });
    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured.daily).toEqual([
      {
        time: '2026-10-24',
        river_discharge_consolidated_v4: null,
        river_discharge_forecast_v4: 3.29,
      },
      {
        time: '2026-10-25',
        river_discharge_consolidated_v4: null,
        river_discharge_forecast_v4: 3.31,
      },
    ]);
    expect(structured.models).toEqual(['consolidated_v4', 'forecast_v4']);
    expect(String(structured.notice)).toContain(
      'No daily data for river_discharge_consolidated_v4 anywhere in the requested window',
    );

    const text = firstText(result.content);
    expect(text).toContain('**Models:** consolidated_v4, forecast_v4\n');
    expect(text).toContain('river_discharge_forecast_v4: 3.31');
    expect(text).toContain('river_discharge_consolidated_v4: m³/s');
  });

  it('answers consolidated_v4 with forecast_days with the null rows and the coverage notice — no pre-call rejection', async () => {
    mockGetFlood.mockResolvedValue({
      ...SEAMLESS_REPRO,
      daily_units: { time: 'iso8601', river_discharge: 'm³/s' },
      daily: {
        time: ['2026-10-24', '2026-10-25', '2026-10-26'],
        river_discharge: [null, null, null],
      },
    });

    const result = await runToolContract(openmeteoGetFloodTool, {
      latitude: 47.48,
      longitude: -122.21,
      daily_variables: ['river_discharge'],
      forecast_days: 3,
      models: ['consolidated_v4'],
    });

    expect(result.isError).toBeFalsy();
    expect(mockGetFlood).toHaveBeenCalledTimes(1);
    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured.record_count).toBe(3);
    expect(String(structured.notice)).toContain(
      'No daily data for river_discharge anywhere in the requested window',
    );
  });

  it('reports where consolidated_v4 stops when a range runs past its end', async () => {
    // Live: consolidated_v4 carries values through 2025-05-31 and nulls from 2025-06-01.
    const time = dailyDates(10, '2025-05-29');
    mockGetFlood.mockResolvedValue({
      ...SEAMLESS_REPRO,
      daily_units: { time: 'iso8601', river_discharge: 'm³/s' },
      daily: { time, river_discharge: time.map((_, row) => (row < 3 ? 7 - row : null)) },
    });

    const result = await runToolContract(openmeteoGetFloodTool, {
      latitude: 47.48,
      longitude: -122.21,
      daily_variables: ['river_discharge'],
      start_date: '2025-05-29',
      end_date: '2025-06-07',
      models: ['consolidated_v4'],
    });

    expect(result.isError).toBeFalsy();
    expect(String((result.structuredContent as Record<string, unknown>).notice)).toContain(
      'data runs 2025-05-29 to 2025-05-31, and 7 of 10 rows are null',
    );
  });

  it.each([
    [['consolidated_v4', 'forecast_v4'], true],
    [['consolidated_v4'], false],
    [undefined, false],
  ])(
    'offers fewer models as a narrowing lever only when several were sent (%j)',
    async (models, offered) => {
      mockGetFlood.mockResolvedValue({
        error: true,
        reason:
          'Your API call requests too much data. Please reduce the number of variables, locations and/or weather models.',
      });

      const error = await wireError(openmeteoGetFloodTool, { ...REPRO, ...(models && { models }) });

      expect(error.data?.reason).toBe('request_too_large');
      expect(error.message).toContain('fewer daily_variables');
      expect(error.message.includes('or fewer models')).toBe(offered);
      expect(
        firstText(
          openmeteoGetFloodTool.format!({
            latitude: 47.48,
            longitude: -122.21,
            timezone: 'GMT',
            models,
            record_count: 15_000,
            daily: [{ time: '1984-01-01', river_discharge: 1 }],
            canvas_id: undefined,
            table_name: undefined,
            truncated: true,
          }),
        ).includes('or fewer models'),
      ).toBe(offered);
    },
  );

  it('frames an unknown model as a variable-or-model rejection and lists the flood models', async () => {
    mockGetFlood.mockResolvedValue({
      error: true,
      reason: 'Invalid value: Cannot initialize MultiDomains from invalid String value bogus_v9',
    });

    const error = await wireError(openmeteoGetFloodTool, {
      ...REPRO,
      models: ['seamless_v4', 'bogus_v9'],
    });

    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.data?.reason).toBe('invalid_variable');
    expect(error.message).toMatch(/^Unknown discharge variable or model name: bogus_v9\./);
    expect(error.message).not.toMatch(/^Unknown discharge variable name/);
    for (const model of ['seamless_v4', 'consolidated_v4', 'forecast_v4']) {
      expect(error.data?.recovery?.hint).toContain(model);
    }
    expect(error.data?.recovery?.hint).toContain('river_discharge_p75');
  });
});

describe('openmeteoGetFloodTool span-aware wording (#79)', () => {
  /*
   * The default seamless_v4 serves consolidated_v4 reanalysis before 2023-08-05 and
   * forecast_v4 run data from then on, and consolidated_v4 itself ends 2025-05-31 — so
   * a date range is reanalysis only up to the switch, and the statistics carry ensemble
   * spread on every forecast-run day, date ranges included.
   */
  const SPAN_SURFACES: [string, () => string][] = [
    ['tool description', () => openmeteoGetFloodTool.description],
    [
      'daily_variables input',
      () => openmeteoGetFloodTool.input.shape.daily_variables.description ?? '',
    ],
    ['start_date input', () => openmeteoGetFloodTool.input.shape.start_date.description ?? ''],
    ['end_date input', () => openmeteoGetFloodTool.input.shape.end_date.description ?? ''],
  ];

  it.each(SPAN_SURFACES)('the %s names the seamless switch and the reanalysis end', (_s, read) => {
    const text = read();
    expect(text).toContain('2023-08-05');
    expect(text).toContain('2025-05-31');
    expect(text).not.toMatch(/historical reanalysis|reanalysis history/i);
  });

  it.each(SPAN_SURFACES.slice(0, 2))(
    'the %s says where the statistics carry spread and where they repeat river_discharge',
    (_s, read) => {
      const text = read();
      expect(text).not.toMatch(/forecast mode only/i);
      expect(text).toMatch(/forecast-run days/i);
      expect(text).toMatch(/repeat river_discharge/i);
      expect(text).toMatch(/not uncertainty estimates/i);
    },
  );

  it('states the forecast horizon as a bound the GloFAS run sets, not a 210-day promise', () => {
    for (const text of [
      openmeteoGetFloodTool.description,
      openmeteoGetFloodTool.input.shape.forecast_days.description ?? '',
    ]) {
      expect(text).not.toMatch(/up to 210 days|210 days ahead/i);
      expect(text).toMatch(/come back null/i);
    }
    expect(openmeteoGetFloodTool.input.shape.forecast_days.description).toContain(
      'consolidated_v4 serves no forecast days',
    );
  });

  it('advertises the three v4 models on the models input and the tool description', () => {
    for (const text of [
      openmeteoGetFloodTool.description,
      openmeteoGetFloodTool.input.shape.models.description ?? '',
    ]) {
      for (const model of ['seamless_v4', 'consolidated_v4', 'forecast_v4']) {
        expect(text).toContain(model);
      }
      expect(text).not.toContain('seamless_v3');
    }
  });
});

describe('openmeteoGetFloodTool discharge-variable wording (#64)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCanvasInstance = undefined;
  });

  it('describes river_discharge as the daily value, not the ensemble mean (#64)', () => {
    const text = openmeteoGetFloodTool.description;
    expect(text).not.toMatch(/ensemble mean/i);
    expect(text).not.toMatch(/ensemble river discharge/i);
    expect(text).toContain('"river_discharge" (the daily discharge value');
    expect(text).toContain('the mean across ensemble members is "river_discharge_mean"');
  });

  it('forwards every statistic in reanalysis mode unchanged rather than rejecting it (#64)', async () => {
    // Live shape: a reanalysis range returns the consolidated discharge in every column.
    mockGetFlood.mockResolvedValue({
      ...MOCK_RESPONSE,
      daily_units: {
        time: 'iso8601',
        river_discharge: 'm³/s',
        river_discharge_mean: 'm³/s',
        river_discharge_p25: 'm³/s',
      },
      daily: {
        time: ['2020-01-01'],
        river_discharge: [1.16],
        river_discharge_mean: [1.16],
        river_discharge_p25: [1.16],
      },
    });

    const result = await runToolContract(openmeteoGetFloodTool, {
      latitude: 48.85,
      longitude: 2.35,
      daily_variables: ['river_discharge', 'river_discharge_mean', 'river_discharge_p25'],
      start_date: '2020-01-01',
      end_date: '2020-01-01',
    });

    expect(result.isError).toBeFalsy();
    expect((result.structuredContent as { daily: unknown[] }).daily).toEqual([
      {
        time: '2020-01-01',
        river_discharge: 1.16,
        river_discharge_mean: 1.16,
        river_discharge_p25: 1.16,
      },
    ]);
  });
});

describe('openmeteoGetFloodTool discharge start (#92)', () => {
  /*
   * GloFAS accepts a date range from 1984-01-01, but every reanalysis model answers
   * 1984-01-01 through 1996-12-31 with null: discharge begins 1997-01-01. The floor
   * stays, so each surface names the two dates for what they are.
   */
  beforeEach(() => {
    vi.clearAllMocks();
    mockCanvasInstance = undefined;
  });

  const dateEntry = () =>
    openmeteoGetFloodTool.errors?.find((entry) => entry.reason === 'date_out_of_range');

  it('the description names the earliest accepted date apart from where discharge begins', () => {
    expect(openmeteoGetFloodTool.description).toContain(
      'or start_date and end_date together for a date range. A date range accepts dates from 1984-01-01, but GloFAS discharge begins 1997-01-01 — every model returns null before it.',
    );
  });

  it('the start_date description does the same', () => {
    expect(openmeteoGetFloodTool.input.shape.start_date.description).toMatch(
      /^Start of a date range \(YYYY-MM-DD, e\.g\., "2023-01-01"\)\. The earliest date accepted is 1984-01-01, but GloFAS discharge begins 1997-01-01, so earlier days come back null\. /,
    );
  });

  it('the date_out_of_range entry names 1984-01-01 as the earliest date accepted, never where data begins', () => {
    const entry = dateEntry();
    expect(entry?.when).toMatch(
      /^start_date predates 1984-01-01, the earliest date GloFAS accepts, or end_date /,
    );
    expect(entry?.recovery).toMatch(
      /^Keep start_date on or after 1984-01-01 — the earliest date GloFAS accepts — and end_date /,
    );
    expect(entry?.recovery).toMatch(/ Discharge begins 1997-01-01, so a range opening earlier /);
    for (const text of [entry?.when ?? '', entry?.recovery ?? '']) {
      expect(text).not.toMatch(/(covers|coverage)[^.]*1984/);
    }
  });

  it('rejects a start_date before 1984-01-01 locally, as the earliest date accepted', async () => {
    const error = await wireError(openmeteoGetFloodTool, {
      latitude: 48.425,
      longitude: -122.375,
      daily_variables: ['river_discharge'],
      start_date: '1983-12-31',
      end_date: '1984-01-02',
    });
    expect(error.data?.reason).toBe('date_out_of_range');
    expect(error.message).toBe(
      'start_date 1983-12-31 predates 1984-01-01, the earliest date GloFAS accepts.',
    );
    expect(mockGetFlood).not.toHaveBeenCalled();
  });

  it('still answers a 1984–1996 range with its null rows and the coverage notice', async () => {
    const time = dailyDates(30, '1990-06-01');
    mockGetFlood.mockResolvedValue({
      ...MOCK_RESPONSE,
      daily_units: { time: 'iso8601', river_discharge: 'm³/s' },
      daily: { time, river_discharge: time.map(() => null) },
    });

    const ctx = createMockContext({ errors: openmeteoGetFloodTool.errors });
    const result = await openmeteoGetFloodTool.handler(
      openmeteoGetFloodTool.input.parse({
        latitude: 48.425,
        longitude: -122.375,
        daily_variables: ['river_discharge'],
        start_date: '1990-06-01',
        end_date: '1990-06-30',
      }),
      ctx,
    );

    expect(result.record_count).toBe(30);
    expect(result.daily.every((row) => row.river_discharge === null)).toBe(true);
    expect(String(getEnrichment(ctx).notice)).toContain(
      'No daily data for river_discharge anywhere in the requested window',
    );
  });

  it('the notice description says where discharge begins rather than a per-coordinate record', () => {
    const text = openmeteoGetFloodTool.enrichment?.notice?.description ?? '';
    expect(text).toContain('before GloFAS discharge begins on 1997-01-01');
    expect(text).not.toContain("coordinate's discharge record");
  });
});

describe('openmeteoGetFloodTool ensemble members (#111)', () => {
  /** Live GloFAS members of river_discharge on 2026-12-20 at the Columbia cell 45.625, -121.175. */
  const DEC_20_MEMBERS = [
    2778.71, 3212.66, 3032.89, 3039.89, 3212.66, 2850.02, 2923.15, 3220.07, 2950.21, 4007.67,
    3132.29, 2991.27, 2876.4, 3068.02, 3025.91, 2998.16, 3110.72, 3490.4, 3257.37, 3110.72, 3498.45,
    3039.89, 2936.65, 3146.75, 3482.37, 3722.92, 3154.01, 2804.43, 2856.59, 2843.46, 3075.1,
    2765.94, 2936.65, 3498.45, 3227.49, 2883.03, 3060.96, 2791.54, 3168.57, 2936.65, 2817.38,
    2957.01, 2843.46, 2909.72, 3482.37, 3740.11, 3060.96, 3279.95, 3264.88, 2916.43,
  ];
  const DEC_20_CONTROL = 2903.02;
  const COLUMBIA = { latitude: 45.6, longitude: -121.18 };

  /** The date-range notice: members carry spread only on the current run's days. */
  const RANGE_NOTICE =
    'A date range with ensemble: true carries outlook spread only on the days of the current GloFAS run, the days forecast_days returns. On earlier days the members carry none: they are null on reanalysis days (seamless_v4 before 2023-08-05, consolidated_v4 through 2025-05-31) and track river_discharge closely on past forecast-run days, so they give no exceedance odds there.';

  /**
   * river_discharge and its 50 members over `time` — the columns GloFAS returns under
   * ensemble=true, each ending in `model` when the call named several. Member 0 is the
   * control run.
   */
  const memberColumns = (
    time: readonly string[],
    valueAt: (row: number, member: number) => number | null,
    model?: string,
  ): Record<string, (number | null)[]> => {
    const suffix = model ? `_${model}` : '';
    const block: Record<string, (number | null)[]> = {};
    for (let m = 0; m <= 50; m++) {
      const member = m === 0 ? '' : `_member${String(m).padStart(2, '0')}`;
      block[`river_discharge${member}${suffix}`] = time.map((_, row) => valueAt(row, m));
    }
    return block;
  };

  /** A flood envelope at the Columbia cell carrying `columns` over `time`, every unit m³/s. */
  const envelope = (time: readonly string[], columns: Record<string, (number | null)[]>) => ({
    latitude: 45.625,
    longitude: -121.17499,
    utc_offset_seconds: -28800,
    timezone: 'America/Los_Angeles',
    timezone_abbreviation: 'GMT-8',
    generationtime_ms: 1.2,
    daily_units: {
      time: 'iso8601',
      ...Object.fromEntries(Object.keys(columns).map((column) => [column, 'm³/s'])),
    },
    daily: { time: [...time], ...columns },
  });

  /** `count` consecutive calendar dates from `from`, stepped in UTC so no DST change skips one. */
  const calendarDays = (count: number, from: string): string[] => {
    const start = Date.parse(`${from}T00:00:00Z`);
    return Array.from({ length: count }, (_, i) =>
      new Date(start + i * 86_400_000).toISOString().slice(0, 10),
    );
  };

  /** A 30-day outlook from 2026-11-29 with the live 2026-12-20 row. */
  const outlook = (extra: Record<string, (number | null)[]> = {}) => {
    const time = calendarDays(30, '2026-11-29');
    const dec20 = time.indexOf('2026-12-20');
    const columns = memberColumns(time, (row, m) =>
      row === dec20 ? (m === 0 ? DEC_20_CONTROL : (DEC_20_MEMBERS[m - 1] ?? null)) : 2900 + row + m,
    );
    return envelope(time, { ...columns, ...extra });
  };

  /** The upstream params the handler sent on its one call. */
  const sentParams = () => mockGetFlood.mock.calls[0]?.[2] as Record<string, unknown>;

  /** The notice a successful `runToolContract` result carries in `structuredContent`. */
  const noticeOf = (result: Awaited<ReturnType<typeof runToolContract>>): string | undefined => {
    expect(result.isError).toBeFalsy();
    return (result.structuredContent as { notice?: string }).notice;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockCanvasInstance = undefined;
  });

  it('answers ensemble: false exactly as an omitted ensemble, with no member_count anywhere', async () => {
    mockGetFlood.mockResolvedValue(MOCK_RESPONSE);
    const args = {
      latitude: 47.6,
      longitude: -122.3,
      daily_variables: ['river_discharge', 'river_discharge_p25'],
      forecast_days: 2,
    };

    const omitted = await runToolContract(openmeteoGetFloodTool, args);
    const off = await runToolContract(openmeteoGetFloodTool, { ...args, ensemble: false });

    expect(off.isError).toBeFalsy();
    expect(off).toEqual(omitted);
    expect(mockGetFlood.mock.calls[1]?.[2]).toEqual(mockGetFlood.mock.calls[0]?.[2]);
    expect(sentParams().ensemble).not.toBe(true);
    expect(sentParams().daily).toEqual(['river_discharge', 'river_discharge_p25']);
    expect(JSON.stringify(off.structuredContent)).not.toContain('member_count');
    expect(firstText(off.content)).not.toContain('Members');
  });

  it('sends ensemble and returns 50 member columns and member_count 50 on both surfaces', async () => {
    mockGetFlood.mockResolvedValue(outlook());

    const result = await runToolContract(openmeteoGetFloodTool, {
      ...COLUMBIA,
      daily_variables: ['river_discharge'],
      forecast_days: 30,
      ensemble: true,
    });

    expect(result.isError).toBeFalsy();
    expect(sentParams()).toMatchObject({ ensemble: true, daily: ['river_discharge'] });
    const structured = result.structuredContent as {
      daily: Record<string, unknown>[];
      member_count?: number;
      truncated: boolean;
    };
    expect(structured.truncated).toBe(false);
    expect(structured.member_count).toBe(50);
    expect(Object.keys(structured.daily[0] ?? {})).toHaveLength(52);
    expect(structured.daily.find((row) => row.time === '2026-12-20')).toMatchObject({
      river_discharge: 2903.02,
      river_discharge_member10: 4007.67,
      river_discharge_member50: 2916.43,
    });
    // Every value carries data and nothing was added, so there is nothing to say.
    expect(noticeOf(result)).toBeUndefined();

    const text = firstText(result.content);
    expect(text).toContain(
      '**Model:** seamless_v4 (default — consolidated_v4 reanalysis before 2023-08-05, forecast_v4 runs from 2023-08-05 into the live forecast) | **Members:** 50\n',
    );
    expect(text).toContain('river_discharge_member10: 4007.67');
  });

  it('counts 50 members per model across two models and names the column scheme', async () => {
    const time = calendarDays(3, '2026-11-29');
    mockGetFlood.mockResolvedValue(
      envelope(time, {
        ...memberColumns(time, (row, m) => 2900 + row + m, 'seamless_v4'),
        ...memberColumns(time, (row, m) => 3000 + row + m, 'forecast_v4'),
      }),
    );

    const result = await runToolContract(openmeteoGetFloodTool, {
      ...COLUMBIA,
      daily_variables: ['river_discharge'],
      forecast_days: 3,
      models: ['seamless_v4', 'forecast_v4'],
      ensemble: true,
    });

    const structured = result.structuredContent as {
      daily: Record<string, unknown>[];
      member_count?: number;
    };
    expect(structured.member_count).toBe(100);
    expect(Object.keys(structured.daily[0] ?? {})).toHaveLength(103);
    const notice = noticeOf(result);
    expect(notice).toBe(
      'This response carries 2 ensemble models, so every column ends in the name of its model: river_discharge_seamless_v4 is the control run of seamless_v4 and river_discharge_member01_seamless_v4 its member 01. Members per model, control runs not counted: seamless_v4 50, forecast_v4 50; member_count is their sum.',
    );
    expect(renderedText(trailerOf(result))).toBe(notice);
    expect(firstText(result.content)).toContain(
      '**Models:** seamless_v4, forecast_v4 | **Members:** 100\n',
    );
  });

  it('adds river_discharge to a statistics-only request and says so on both surfaces', async () => {
    const time = calendarDays(30, '2026-11-29');
    mockGetFlood.mockResolvedValue(outlook({ river_discharge_p75: time.map(() => 3216.36) }));

    const result = await runToolContract(openmeteoGetFloodTool, {
      ...COLUMBIA,
      daily_variables: ['river_discharge_p75'],
      forecast_days: 30,
      ensemble: true,
    });

    expect(sentParams().daily).toEqual(['river_discharge_p75', 'river_discharge']);
    const notice = noticeOf(result);
    expect(notice).toBe(
      'river_discharge was added to daily_variables: GloFAS fans ensemble members out from river_discharge alone (river_discharge_member01 … river_discharge_member50), never from its statistics, and river_discharge is their control run.',
    );
    expect(renderedText(trailerOf(result))).toBe(notice);
    expect((result.structuredContent as { member_count?: number }).member_count).toBe(50);
  });

  it('leaves a statistics-only request without ensemble as sent', async () => {
    mockGetFlood.mockResolvedValue({
      ...MOCK_RESPONSE,
      daily_units: { time: 'iso8601', river_discharge_p75: 'm³/s' },
      daily: { time: ['2026-11-29'], river_discharge_p75: [3216.36] },
    });

    const result = await runToolContract(openmeteoGetFloodTool, {
      ...COLUMBIA,
      daily_variables: ['river_discharge_p75'],
      forecast_days: 1,
    });

    expect(sentParams().daily).toEqual(['river_discharge_p75']);
    expect(noticeOf(result)).toBeUndefined();
  });

  it('names river_discharge once, not its members, when the run ends inside the window', async () => {
    // Live 210-day shape: the run's data ends 2027-06-04 for the control run and every
    // member, so the last 22 rows are null.
    const time = calendarDays(210, '2026-11-29');
    const last = time.indexOf('2027-06-04');
    mockGetFlood.mockResolvedValue(
      envelope(
        time,
        memberColumns(time, (row, m) => (row <= last ? 2900 + row + m : null)),
      ),
    );

    const result = await runToolContract(openmeteoGetFloodTool, {
      ...COLUMBIA,
      daily_variables: ['river_discharge'],
      forecast_days: 210,
      ensemble: true,
    });

    const notice = noticeOf(result) ?? '';
    expect(notice.match(/Partial daily coverage for [^:]+:[^.]+\./g)).toEqual([
      'Partial daily coverage for river_discharge: data runs 2026-11-29 to 2027-06-04, and 22 of 210 rows are null.',
    ]);
    expect(notice).not.toContain('river_discharge_member01');
    // The member fan-out is what made this spill: the levers name the days and the members.
    expectNoCanvasDisclosureOnce(
      result,
      'fewer forecast_days or a shorter start_date–end_date range, or ensemble: false',
    );
  });

  it.each([
    {
      label: 'consolidated_v4 reanalysis',
      models: ['consolidated_v4'],
      start: '2020-06-01',
      nullMembers: (_row: number): boolean => true,
    },
    {
      label: 'a seamless_v4 range crossing its switch date',
      models: undefined,
      start: '2023-08-01',
      nullMembers: (row: number): boolean => row < 4,
    },
  ])(
    'carries the date-range notice and reports no gap for null members on $label',
    async ({ models, start, nullMembers }) => {
      const time = calendarDays(30, start);
      mockGetFlood.mockResolvedValue(
        envelope(
          time,
          memberColumns(time, (row, m) => (m > 0 && nullMembers(row) ? null : 3000 + row + m)),
        ),
      );
      const end = time.at(-1);

      const result = await runToolContract(openmeteoGetFloodTool, {
        ...COLUMBIA,
        daily_variables: ['river_discharge'],
        start_date: start,
        end_date: end,
        ...(models && { models }),
        ensemble: true,
      });

      expect(sentParams()).toMatchObject({ ensemble: true, start_date: start, end_date: end });
      const notice = noticeOf(result);
      expect(notice).toBe(RANGE_NOTICE);
      expect(renderedText(trailerOf(result))).toBe(notice);
      expect((result.structuredContent as { member_count?: number }).member_count).toBe(50);
    },
  );

  it('carries no date-range notice on a date range without ensemble', async () => {
    const time = calendarDays(3, '2020-06-01');
    mockGetFlood.mockResolvedValue(
      envelope(time, { river_discharge: time.map((_, row) => 3000 + row) }),
    );

    const result = await runToolContract(openmeteoGetFloodTool, {
      ...COLUMBIA,
      daily_variables: ['river_discharge'],
      start_date: '2020-06-01',
      end_date: '2020-06-03',
    });

    expect(noticeOf(result)).toBeUndefined();
  });

  it('names ensemble: true in the recovery for a member name sent as a variable', async () => {
    // Live: GloFAS rejects a member column requested by name.
    mockGetFlood.mockResolvedValue({
      ...MOCK_RESPONSE,
      error: true,
      reason:
        'Invalid value: Cannot initialize ForecastVariableDaily from invalid String value river_discharge_member01',
    });

    const error = await wireError(openmeteoGetFloodTool, {
      ...COLUMBIA,
      daily_variables: ['river_discharge_member01'],
      forecast_days: 7,
    });

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_variable' },
    });
    expect(error.message).toMatch(/^Unknown discharge variable name: river_discharge_member01\./);
    expect(error.data?.recovery?.hint).toMatch(/^Valid variables: river_discharge, /);
    expect(error.data?.recovery?.hint).toContain('set ensemble: true');
  });

  it('offers the member levers when upstream refuses an ensemble request as too large', async () => {
    mockGetFlood.mockResolvedValue({
      ...MOCK_RESPONSE,
      error: true,
      reason:
        'Your API call requests too much data. Please reduce the number of variables, locations and/or weather models.',
    });

    const error = await wireError(openmeteoGetFloodTool, {
      ...COLUMBIA,
      daily_variables: ['river_discharge'],
      start_date: '1997-01-01',
      end_date: '2026-11-28',
      models: ['seamless_v4', 'forecast_v4'],
      ensemble: true,
    });

    expect(error.data?.reason).toBe('request_too_large');
    expect(error.message).toContain(
      'fewer forecast_days or a shorter start_date–end_date range, fewer models, or ensemble: false',
    );
  });

  describe('against a real DuckDB canvas', () => {
    const TENANT = 'tenant-flood-members';
    let canvas: DataCanvas;
    let exportRoot: string;

    beforeAll(() => {
      exportRoot = mkdtempSync(join(tmpdir(), 'openmeteo-flood-members-'));
      const provider = new DuckdbProvider({
        defaultRowLimit: 10_000,
        exportRootPath: exportRoot,
        memoryLimitMb: 256,
        schemaSniffRows: 100,
      });
      canvas = new DataCanvas(
        provider,
        new CanvasRegistry(provider, { ...DEFAULT_CANVAS_REGISTRY_OPTIONS, sweeperIntervalMs: 0 }),
      );
    });

    afterAll(async () => {
      await canvas.shutdown(createMockContext({ tenantId: TENANT }));
      rmSync(exportRoot, { recursive: true, force: true });
    });

    it('stages every member column and answers the documented member-count SQL', async () => {
      const actual = await vi.importActual<typeof import('@cyanheads/mcp-ts-core/canvas')>(
        '@cyanheads/mcp-ts-core/canvas',
      );
      mockSpillover.mockImplementation(actual.spillover);
      mockCanvasInstance = canvas;
      const time = calendarDays(210, '2026-11-29');
      const dec20 = time.indexOf('2026-12-20');
      const last = time.indexOf('2027-06-04');
      mockGetFlood.mockResolvedValue(
        envelope(
          time,
          memberColumns(time, (row, m) => {
            if (row > last) return null;
            if (row === dec20) return m === 0 ? DEC_20_CONTROL : (DEC_20_MEMBERS[m - 1] ?? null);
            return 2500 + m;
          }),
        ),
      );

      const flood = await runToolContract(
        openmeteoGetFloodTool,
        { ...COLUMBIA, daily_variables: ['river_discharge'], forecast_days: 210, ensemble: true },
        { context: { tenantId: TENANT } },
      );
      const staged = flood.structuredContent as {
        canvas_id: string;
        member_count?: number;
        table_name: string;
        truncated: boolean;
      };
      expect(staged.truncated).toBe(true);
      expect(staged.canvas_id).toEqual(expect.any(String));
      expect(staged.member_count).toBe(50);

      const query = await runToolContract(
        openmeteoDataframeQueryTool,
        {
          canvas_id: staged.canvas_id,
          sql: `SELECT time, list_count(list_filter([*COLUMNS('^river_discharge_member\\d+$')], lambda x: x > 3500)) AS members_over, list_count([*COLUMNS('^river_discharge_member\\d+$')]) AS members_reporting FROM ${staged.table_name} WHERE time IN ('2026-12-20', '2027-06-04', '2027-06-05') ORDER BY time`,
        },
        { context: { tenantId: TENANT } },
      );

      // list_count is BIGINT, which the query tool returns as a decimal string.
      expect(query.isError).toBeFalsy();
      expect((query.structuredContent as { rows: unknown[] }).rows).toEqual([
        { time: '2026-12-20', members_over: '3', members_reporting: '50' },
        { time: '2027-06-04', members_over: '0', members_reporting: '50' },
        { time: '2027-06-05', members_over: '0', members_reporting: '0' },
      ]);
    });
  });
});

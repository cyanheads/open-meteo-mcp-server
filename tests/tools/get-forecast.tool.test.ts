/**
 * @fileoverview Tests for openmeteo_get_forecast tool.
 * @module tests/tools/get-forecast.tool.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import {
  JsonRpcErrorCode,
  McpError,
  serviceUnavailable,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openmeteoGetForecastTool } from '@/mcp-server/tools/definitions/get-forecast.tool.js';
import { FORECAST_MODELS } from '@/mcp-server/tools/model-catalog.js';
import { INLINE_CHARS } from '@/mcp-server/tools/spill-utils.js';
import { renderedText } from '../helpers/commonmark.js';
import { firstText, trailerOf } from '../helpers/content.js';
import { fixedOffsetHours } from '../helpers/fixed-offset-hours.js';
import { rowBudgetFor, structuredSize } from '../helpers/inline-surface.js';
import { expectNoCanvasDisclosureOnce } from '../helpers/no-canvas.js';
import { type WireError, wireError } from '../helpers/wire-error.js';

const mockGetForecast = vi.fn();
const mockSpillover = vi.fn();

vi.mock('@/services/open-meteo/open-meteo-service.js', () => ({
  getOpenMeteoService: () => ({ getForecast: mockGetForecast }),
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
const hourlyTimes = (count: number, from = '2026-03-01T00:00'): string[] =>
  Array.from({ length: count }, (_, i) => {
    const d = new Date(from);
    d.setHours(d.getHours() + i);
    return d.toISOString().slice(0, 16);
  });

/**
 * A 12-variable hourly block — the width that makes a 108-day window overflow.
 * `nullsBefore` leaves that many leading rows all-null, the shape the forecast API
 * returns when `past_days` reaches further back than it serves.
 */
const wideHourlyBlock = (
  time: string[],
  nullsBefore = 0,
): Record<string, (number | null)[] | string[]> => {
  const block: Record<string, (number | null)[] | string[]> = { time };
  for (const variable of [
    'temperature_2m',
    'precipitation',
    'wind_speed_10m',
    'relative_humidity_2m',
    'cloud_cover',
    'uv_index',
    'apparent_temperature',
    'dew_point_2m',
    'surface_pressure',
    'visibility',
    'wind_gusts_10m',
    'wind_direction_10m',
  ]) {
    block[variable] = time.map((_, i) => (i < nullsBefore ? null : 100.5 + (i % 17)));
  }
  return block;
};

/** Verbatim upstream reason for a request wider than the endpoint serves in one call. */
const TOO_MUCH_DATA_REASON =
  'Your API call requests too much data. Please reduce the number of variables, locations and/or weather models.';

const MOCK_RESPONSE = {
  latitude: 47.595562,
  longitude: -122.32443,
  elevation: 59.0,
  utc_offset_seconds: -25200,
  timezone: 'America/Los_Angeles',
  timezone_abbreviation: 'GMT-7',
  generationtime_ms: 0.2,
  hourly_units: { time: 'iso8601', temperature_2m: '°C', precipitation: 'mm' },
  hourly: {
    time: ['2026-05-30T00:00', '2026-05-30T01:00'],
    temperature_2m: [10.1, 9.4],
    precipitation: [0.0, 0.0],
  },
};

/**
 * The epoch an upstream wall clock names at the fixture's `utc_offset_seconds`: the instant
 * an offset-suffixed output time must still name, whatever offset its suffix carries.
 */
const instantOf = (wallClock: string, utcOffsetSeconds = MOCK_RESPONSE.utc_offset_seconds) =>
  Date.parse(`${wallClock}:00Z`) - utcOffsetSeconds * 1000;

describe('openmeteoGetForecastTool', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCanvasInstance = undefined; // reset canvas to disabled state
    // Default spillover mock: fit result (no spill) — overridden per test
    mockSpillover.mockResolvedValue({
      spilled: false,
      previewRows: [],
    });
  });

  it('reshapes columnar response into per-timestamp records', async () => {
    mockGetForecast.mockResolvedValue(MOCK_RESPONSE);
    const ctx = createMockContext({ errors: openmeteoGetForecastTool.errors });
    const input = openmeteoGetForecastTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['temperature_2m', 'precipitation'],
    });
    const result = await openmeteoGetForecastTool.handler(input, ctx);

    expect(result.hourly).toHaveLength(2);
    expect(result.hourly![0]).toMatchObject({
      time: '2026-05-30T00:00-07:00',
      temperature_2m: 10.1,
      precipitation: 0.0,
    });
    expect(result.hourly_units).toEqual({
      time: 'iso8601',
      temperature_2m: '°C',
      precipitation: 'mm',
    });
  });

  it('exact parallel alignment: each timestamp maps to the same-index variable values', async () => {
    // Three timestamps × three variables — verifies position [i] consistency across all arrays.
    mockGetForecast.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly_units: {
        time: 'iso8601',
        temperature_2m: '°C',
        wind_speed_10m: 'km/h',
        cloud_cover: '%',
      },
      hourly: {
        time: ['2026-05-30T00:00', '2026-05-30T01:00', '2026-05-30T02:00'],
        temperature_2m: [10.1, 9.4, 8.8],
        wind_speed_10m: [5.0, 6.2, 7.1],
        cloud_cover: [20, 35, 50],
      },
    });
    const ctx = createMockContext({ errors: openmeteoGetForecastTool.errors });
    const input = openmeteoGetForecastTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['temperature_2m', 'wind_speed_10m', 'cloud_cover'],
    });
    const result = await openmeteoGetForecastTool.handler(input, ctx);

    expect(result.hourly).toHaveLength(3);
    // position 0
    expect(result.hourly![0]).toEqual({
      time: '2026-05-30T00:00-07:00',
      temperature_2m: 10.1,
      wind_speed_10m: 5.0,
      cloud_cover: 20,
    });
    // position 1
    expect(result.hourly![1]).toEqual({
      time: '2026-05-30T01:00-07:00',
      temperature_2m: 9.4,
      wind_speed_10m: 6.2,
      cloud_cover: 35,
    });
    // position 2
    expect(result.hourly![2]).toEqual({
      time: '2026-05-30T02:00-07:00',
      temperature_2m: 8.8,
      wind_speed_10m: 7.1,
      cloud_cover: 50,
    });
  });

  it('throws no_variables_requested (with correct reason and recovery hint) when neither hourly nor daily provided', async () => {
    const input = openmeteoGetForecastTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
    });
    await expect(wireError(openmeteoGetForecastTool, input)).resolves.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'no_variables_requested',
        recovery: {
          hint: 'Provide at least one of current_variables (conditions right now), hourly_variables, minutely_15_variables, or daily_variables.',
        },
      },
    });
  });

  // --- timezone (#38, #131) --------------------------------------------------

  it('treats an empty timezone as the tool default ("auto") (#131)', async () => {
    mockGetForecast.mockResolvedValue(MOCK_RESPONSE);
    const ctxEmpty = createMockContext({ errors: openmeteoGetForecastTool.errors });
    const ctxOmitted = createMockContext({ errors: openmeteoGetForecastTool.errors });
    const withEmpty = openmeteoGetForecastTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['temperature_2m'],
      timezone: '',
    });
    const withOmitted = openmeteoGetForecastTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['temperature_2m'],
    });
    await openmeteoGetForecastTool.handler(withEmpty, ctxEmpty);
    await openmeteoGetForecastTool.handler(withOmitted, ctxOmitted);
    expect(mockGetForecast).toHaveBeenCalledTimes(2);
    expect(mockGetForecast.mock.calls[0]?.slice(0, 3)).toEqual(
      mockGetForecast.mock.calls[1]?.slice(0, 3),
    );
    expect(mockGetForecast.mock.calls[0]?.[2]).toMatchObject({ timezone: 'auto' });
  });

  it.each([' ', '   ', '\t'])(
    'rejects a whitespace-only timezone %j before the network call (#38, #131)',
    async (timezone) => {
      const input = openmeteoGetForecastTool.input.parse({
        latitude: 47.6062,
        longitude: -122.3321,
        hourly_variables: ['temperature_2m'],
        timezone,
      });
      await expect(wireError(openmeteoGetForecastTool, input)).resolves.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        message: expect.stringContaining('timezone contained only whitespace'),
        data: {
          reason: 'invalid_timezone',
          recovery: { hint: expect.stringContaining('IANA') },
        },
      });
      expect(mockGetForecast).not.toHaveBeenCalled();
    },
  );

  it('reclassifies the upstream Invalid timezone envelope away from invalid_variable (#38)', async () => {
    // Live upstream shape for an unknown zone: HTTP 400, {"reason":"Invalid timezone","error":true}.
    mockGetForecast.mockResolvedValue({
      ...MOCK_RESPONSE,
      error: true,
      reason: 'Invalid timezone',
    });
    const input = openmeteoGetForecastTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['temperature_2m'],
      timezone: 'Mars/Olympus',
    });
    await expect(wireError(openmeteoGetForecastTool, input)).resolves.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: expect.stringContaining('Open-Meteo rejected the requested timezone'),
      data: {
        reason: 'invalid_timezone',
        recovery: { hint: expect.stringContaining('auto') },
      },
    });
  });

  it('still defaults an omitted timezone to auto (#38)', async () => {
    mockGetForecast.mockResolvedValue(MOCK_RESPONSE);
    const ctx = createMockContext({ errors: openmeteoGetForecastTool.errors });
    const input = openmeteoGetForecastTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['temperature_2m'],
    });
    await openmeteoGetForecastTool.handler(input, ctx);
    expect(mockGetForecast).toHaveBeenCalledWith(
      47.6062,
      -122.3321,
      expect.objectContaining({ timezone: 'auto' }),
      ctx,
    );
  });

  it('passes a valid IANA zone through unchanged (#38)', async () => {
    mockGetForecast.mockResolvedValue(MOCK_RESPONSE);
    const ctx = createMockContext({ errors: openmeteoGetForecastTool.errors });
    const input = openmeteoGetForecastTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['temperature_2m'],
      timezone: 'America/Los_Angeles',
    });
    await openmeteoGetForecastTool.handler(input, ctx);
    expect(mockGetForecast).toHaveBeenCalledWith(
      47.6062,
      -122.3321,
      expect.objectContaining({ timezone: 'America/Los_Angeles' }),
      ctx,
    );
  });

  it('frames the upstream unknown-variable rejection: names the values, leads with guidance, demotes the raw reason', async () => {
    // A rejection naming more than one value: upstream read the list as one opaque
    // value. Without an allowlist the framing can only say at least one is invalid,
    // never single out a name that may be perfectly valid.
    const upstreamReason =
      'Invalid value: Cannot initialize SurfacePressureAndHeightVariable<VariableAndPreviousDay, VariableOrSpread<ForecastPressureVariable>, ForecastHeightVariable> from invalid String value temperature_2m,not_a_real_variable_xyz.';
    mockGetForecast.mockResolvedValue({
      ...MOCK_RESPONSE,
      error: true,
      reason: upstreamReason,
    });
    const input = openmeteoGetForecastTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['temperature_2m', 'not_a_real_variable_xyz'],
    });
    await expect(wireError(openmeteoGetForecastTool, input)).resolves.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      // Leads with guidance and names the requested values without claiming
      // the valid ones are unknown
      message: expect.stringMatching(
        /^At least one of the requested variable names is not a valid Open-Meteo API name: temperature_2m, not_a_real_variable_xyz\./,
      ),
      data: {
        reason: 'invalid_variable',
        // Declared contract recovery flows to the wire (data.recovery.hint)
        recovery: { hint: expect.stringContaining('temperature_2m') },
      },
    });
    // Raw upstream string is demoted to a trailing parenthetical, not the lead
    await expect(wireError(openmeteoGetForecastTool, input)).resolves.toMatchObject({
      message: expect.stringContaining(`(Upstream: ${upstreamReason})`),
    });
  });

  it('classifies the upstream too-much-data rejection as request_too_large (#50)', async () => {
    // Every requested name is valid here — the volume is what upstream refused, so the
    // unknown-name framing sent the caller to check spelling instead of narrowing.
    mockGetForecast.mockResolvedValue({
      ...MOCK_RESPONSE,
      error: true,
      reason: TOO_MUCH_DATA_REASON,
    });
    const input = openmeteoGetForecastTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      forecast_days: 16,
      past_days: 92,
      hourly_variables: ['temperature_2m', 'precipitation'],
    });
    const error = await wireError(openmeteoGetForecastTool, input);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'request_too_large',
        recovery: { hint: expect.stringContaining('Narrow the request') },
      },
    });
    expect(error.message).toContain('too much data at once');
    expect(error.message).toContain('fewer past_days / forecast_days');
    expect(error.message).not.toMatch(/exact Open-Meteo API name/);
  });

  it('names cloud_cover and its field when it is passed alongside valid daily siblings (#26)', async () => {
    // The live 400 for this request echoes the whole encoded list, valid names
    // included, so the offender is never isolated upstream. Rejecting before the call
    // is what makes the next attempt convergent.
    const input = openmeteoGetForecastTool.input.parse({
      latitude: 40.71427,
      longitude: -74.00597,
      forecast_days: 16,
      daily_variables: [
        'sunrise',
        'sunset',
        'temperature_2m_max',
        'temperature_2m_min',
        'precipitation_sum',
        'cloud_cover',
        'weather_code',
        'uv_index_max',
      ],
    });

    await expect(wireError(openmeteoGetForecastTool, input)).resolves.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message:
        'cloud_cover is not valid in daily_variables — Open-Meteo publishes it as an hourly variable. Move it to hourly_variables, or stay in daily_variables with cloud_cover_max, cloud_cover_mean, cloud_cover_min.',
      data: { reason: 'variable_wrong_cadence', recovery: { hint: expect.any(String) } },
    });
    // The valid siblings are never named as suspects, and no upstream call is made.
    expect(mockGetForecast).not.toHaveBeenCalled();
  });

  it('rejects precipitation_sum in hourly_variables before the request (#26)', async () => {
    // Upstream answers this one with an HTTP 400 that rejects it as an unknown name,
    // naming neither the field it belongs in nor an hourly counterpart.
    const ctx = createMockContext({ errors: openmeteoGetForecastTool.errors });
    const input = openmeteoGetForecastTool.input.parse({
      latitude: 40.71427,
      longitude: -74.00597,
      hourly_variables: ['precipitation_sum'],
    });

    await expect(openmeteoGetForecastTool.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message:
        'precipitation_sum is not valid in hourly_variables — Open-Meteo publishes it as a daily variable. Move it to daily_variables, or stay in hourly_variables with precipitation.',
      data: { reason: 'variable_wrong_cadence' },
    });
    expect(mockGetForecast).not.toHaveBeenCalled();
  });

  it('sends an unknown variable name upstream unrejected (#7)', async () => {
    // The catalogs reject only a confident misplacement. A name in neither cadence set
    // is unknown, not invalid — Open-Meteo stays the authority on it.
    mockGetForecast.mockResolvedValue(MOCK_RESPONSE);
    const ctx = createMockContext({ errors: openmeteoGetForecastTool.errors });
    const input = openmeteoGetForecastTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['temperature_2m', 'a_variable_open_meteo_added_later'],
      daily_variables: ['another_new_daily_variable'],
    });

    await openmeteoGetForecastTool.handler(input, ctx);

    expect(mockGetForecast).toHaveBeenCalledTimes(1);
    const callArgs = mockGetForecast.mock.calls[0]?.[2] as {
      hourly?: string[];
      daily?: string[];
    };
    expect(callArgs?.hourly).toEqual(['temperature_2m', 'a_variable_open_meteo_added_later']);
    expect(callArgs?.daily).toEqual(['another_new_daily_variable']);
  });

  it('notices an all-null column upstream reported with unit "undefined"', async () => {
    // The backstop for names the catalog does not carry: without it the caller reads
    // nulls as a genuine data gap.
    mockGetForecast.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly_units: { time: 'iso8601', temperature_2m: '°C', some_new_daily_name: 'undefined' },
      hourly: {
        time: ['2026-05-30T00:00', '2026-05-30T01:00'],
        temperature_2m: [10.1, 9.4],
        some_new_daily_name: [null, null],
      },
    });
    const result = await runToolContract(openmeteoGetForecastTool, {
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['temperature_2m', 'some_new_daily_name'],
    });

    const notice = (result.structuredContent as { notice?: string }).notice;
    expect(notice).toBe(
      'some_new_daily_name returned no data — Open-Meteo reported the unit as "undefined", which means the endpoint parsed that name but serves no data for it. Drop it, or request it from the tool that serves that kind of variable: marine variables (wave_height, sea_surface_temperature, …) from openmeteo_get_marine, air-quality variables (pm2_5, ozone, …) from openmeteo_get_air_quality.',
    );
    expect(renderedText(trailerOf(result))).toBe(notice);
  });

  it('stays quiet when every requested column carries a real unit', async () => {
    mockGetForecast.mockResolvedValue(MOCK_RESPONSE);
    const ctx = createMockContext({ errors: openmeteoGetForecastTool.errors });
    const input = openmeteoGetForecastTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['temperature_2m', 'precipitation'],
    });

    await openmeteoGetForecastTool.handler(input, ctx);

    expect(getEnrichment(ctx).notice).toBeUndefined();
  });

  it('passes timezone=auto by default', async () => {
    mockGetForecast.mockResolvedValue(MOCK_RESPONSE);
    const ctx = createMockContext({ errors: openmeteoGetForecastTool.errors });
    const input = openmeteoGetForecastTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['temperature_2m'],
    });
    // Default should not override timezone — verify 'auto' is used
    expect(input.timezone).toBe('auto');
    await openmeteoGetForecastTool.handler(input, ctx);
    const callArgs = mockGetForecast.mock.calls[0]?.[2] as { timezone?: string };
    expect(callArgs?.timezone).toBe('auto');
  });

  it('passes explicit timezone through to service', async () => {
    mockGetForecast.mockResolvedValue({
      ...MOCK_RESPONSE,
      timezone: 'Europe/Berlin',
      utc_offset_seconds: 7200,
    });
    const ctx = createMockContext({ errors: openmeteoGetForecastTool.errors });
    const input = openmeteoGetForecastTool.input.parse({
      latitude: 52.52,
      longitude: 13.4,
      hourly_variables: ['temperature_2m'],
      timezone: 'Europe/Berlin',
    });
    const result = await openmeteoGetForecastTool.handler(input, ctx);
    const callArgs = mockGetForecast.mock.calls[0]?.[2] as { timezone?: string };
    expect(callArgs?.timezone).toBe('Europe/Berlin');
    expect(result.timezone).toBe('Europe/Berlin');
  });

  it('surfaces hourly_units and daily_units separately from records', async () => {
    mockGetForecast.mockResolvedValue({
      ...MOCK_RESPONSE,
      daily_units: { time: 'iso8601', temperature_2m_max: '°C' },
      daily: { time: ['2026-05-30'], temperature_2m_max: [15.9] },
    });
    const ctx = createMockContext({ errors: openmeteoGetForecastTool.errors });
    const input = openmeteoGetForecastTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['temperature_2m'],
      daily_variables: ['temperature_2m_max'],
    });
    const result = await openmeteoGetForecastTool.handler(input, ctx);
    // Units are in the units map, not in each record
    expect(result.daily![0]).not.toHaveProperty('unit');
    expect(result.daily_units).toHaveProperty('temperature_2m_max', '°C');
  });

  it('formats output as markdown with attribution', () => {
    const blocks = openmeteoGetForecastTool.format!({
      latitude: 47.6,
      longitude: -122.3,
      elevation: 59,
      timezone: 'America/Los_Angeles',
      utc_offset_seconds: -25200,
      record_count: 1,
      hourly: [{ time: '2026-05-30T10:00', temperature_2m: 12.0 }],
      hourly_units: { temperature_2m: '°C' },
      truncated: false,
    });
    expect(firstText(blocks)).toContain('Weather forecast');
    expect(firstText(blocks)).toContain('Open-Meteo.com');
  });

  it('renders the full units map including the time unit in content[] (#24)', () => {
    // structuredContent.*_units carries time: iso8601 — content[] must too, or
    // text-only clients read an incomplete units map.
    const text = firstText(
      openmeteoGetForecastTool.format!({
        latitude: 47.6,
        longitude: -122.3,
        elevation: 59,
        timezone: 'America/Los_Angeles',
        utc_offset_seconds: -25200,
        record_count: 2,
        hourly: [{ time: '2026-05-30T10:00', temperature_2m: 12.0 }],
        hourly_units: { time: 'iso8601', temperature_2m: '°C' },
        daily: [{ time: '2026-05-30', temperature_2m_max: 18.0 }],
        daily_units: { time: 'iso8601', temperature_2m_max: '°C' },
        truncated: false,
      }),
    );
    expect(text).toContain('**Hourly units:** time: iso8601 | temperature_2m: °C');
    expect(text).toContain('**Daily units:** time: iso8601 | temperature_2m_max: °C');
  });

  it('renders every hourly row in content[] with no cap or "…and N more" (format parity)', () => {
    // 50 rows is above the former 48-row render cap — content[] must carry the same
    // rows as structuredContent.hourly, with an honest count in the heading.
    const hourly = Array.from({ length: 50 }, (_, i) => ({
      time: `2026-05-30T00:00+${i}`,
      temperature_2m: 1000 + i,
    }));
    const text = firstText(
      openmeteoGetForecastTool.format!({
        latitude: 47.6,
        longitude: -122.3,
        elevation: 59,
        timezone: 'America/Los_Angeles',
        utc_offset_seconds: -25200,
        record_count: 50,
        hourly,
        hourly_units: { temperature_2m: '°C' },
        truncated: false,
      }),
    );
    expect(text).toContain('### Hourly (50 records)');
    expect(text).toContain('temperature_2m: 1000'); // first row
    expect(text).toContain('temperature_2m: 1049'); // last row — not sliced at 48
    expect(text).not.toMatch(/and \d+ more/);
  });
  it('spills to DataCanvas and sets truncated=true when a wide past_days window exceeds the budget', async () => {
    // #29: past_days up to 92 alongside forecast_days up to 16 is a 108-day hourly
    // window — the same payload class openmeteo_get_historical stages.
    const time = hourlyTimes(2592);
    mockGetForecast.mockResolvedValue({ ...MOCK_RESPONSE, hourly: wideHourlyBlock(time) });

    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: time.length, tableName: 'spilled_fc123' },
      previewRows: time.slice(0, 5).map((tstamp) => ({ time: tstamp, temperature_2m: 12.5 })),
    });
    const acquire = vi.fn().mockResolvedValue({ canvasId: 'canvas-fc-1' });
    mockCanvasInstance = { acquire };

    const ctx = createMockContext({ errors: openmeteoGetForecastTool.errors });
    const input = openmeteoGetForecastTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      forecast_days: 16,
      past_days: 92,
      hourly_variables: ['temperature_2m', 'precipitation'],
    });
    const result = await openmeteoGetForecastTool.handler(input, ctx);

    expect(acquire).toHaveBeenCalled();
    expect(result.truncated).toBe(true);
    expect(result.canvas_id).toBe('canvas-fc-1');
    expect(result.table_name).toBe('spilled_fc123');
    expect(result.record_count).toBe(time.length);
    // The preview is bounded from the source records, not read off spillover()'s
    // previewRows — the canvas holds every row, the inline preview is chosen separately.
    expect(result.hourly?.length ?? 0).toBeGreaterThan(0);
    expect(result.hourly?.length ?? 0).toBeLessThan(time.length);
    expect(JSON.stringify(result.hourly ?? []).length).toBeLessThanOrEqual(rowBudgetFor(result));
  });

  it('bounds the preview and sets truncated=true when the window is wide and canvas is disabled', async () => {
    // Depends on #28 — without the canvas-less fallback this window would return
    // whole with truncated: false.
    const time = hourlyTimes(2592);
    mockGetForecast.mockResolvedValue({ ...MOCK_RESPONSE, hourly: wideHourlyBlock(time) });
    mockCanvasInstance = undefined; // CANVAS_PROVIDER_TYPE=none

    const ctx = createMockContext({ errors: openmeteoGetForecastTool.errors });
    const input = openmeteoGetForecastTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      forecast_days: 16,
      past_days: 92,
      hourly_variables: ['temperature_2m', 'precipitation'],
    });
    const result = await openmeteoGetForecastTool.handler(input, ctx);

    expect(result.truncated).toBe(true);
    expect(result.canvas_id).toBeUndefined();
    expect(result.table_name).toBeUndefined();
    expect(mockSpillover).not.toHaveBeenCalled();
    expect(result.hourly?.length ?? 0).toBeLessThan(time.length);
    expect(JSON.stringify(result.hourly ?? []).length).toBeLessThanOrEqual(rowBudgetFor(result));
    // record_count stays the full upstream total, not the preview length.
    expect(result.record_count).toBe(time.length);
  });

  it('carries daily rows in the canvas-less preview of a wide hourly window (#32)', async () => {
    // Hourly records lead the concatenated set, so a single preview over it spends
    // the whole budget before the first daily row and daily comes back empty.
    const time = hourlyTimes(2592);
    const dailyTime = Array.from(
      { length: 108 },
      (_, i) => `2026-0${Math.floor(i / 28) + 1}-${String((i % 28) + 1).padStart(2, '0')}`,
    );
    mockGetForecast.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly: wideHourlyBlock(time),
      daily_units: { time: 'iso8601', temperature_2m_max: '°C', precipitation_sum: 'mm' },
      daily: {
        time: dailyTime,
        temperature_2m_max: dailyTime.map((_, i) => 12 + (i % 15)),
        precipitation_sum: dailyTime.map((_, i) => (i % 3 === 0 ? 1.2 : 0)),
      },
    });
    mockCanvasInstance = undefined; // CANVAS_PROVIDER_TYPE=none

    const ctx = createMockContext({ errors: openmeteoGetForecastTool.errors });
    const input = openmeteoGetForecastTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      forecast_days: 16,
      past_days: 92,
      hourly_variables: ['temperature_2m', 'precipitation'],
      daily_variables: ['temperature_2m_max', 'precipitation_sum'],
    });
    const result = await openmeteoGetForecastTool.handler(input, ctx);

    expect(result.truncated).toBe(true);
    expect(result.canvas_id).toBeUndefined();
    expect(result.daily).toHaveLength(dailyTime.length);
    expect(result.daily?.[0]).toMatchObject({ time: dailyTime[0], temperature_2m_max: 12 });
    expect(result.hourly?.length ?? 0).toBeGreaterThan(0);
    // Both previews together stay inside the one budget, and record_count is the total.
    expect(
      JSON.stringify(result.hourly ?? []).length + JSON.stringify(result.daily ?? []).length,
    ).toBeLessThanOrEqual(rowBudgetFor(result));
    expect(result.record_count).toBe(time.length + dailyTime.length);
  });

  it('skips the leading all-null past_days run in the canvas-less preview', async () => {
    // The API serves fewer past days than past_days: 92 allows, so the unserved head
    // comes back null — measured at 733 of 2,592 rows for a Seattle pull, longer than
    // the whole budget. Without the skip the preview carries no data at all.
    const time = hourlyTimes(2592);
    const firstUseful = 733;
    mockGetForecast.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly: wideHourlyBlock(time, firstUseful),
    });
    mockCanvasInstance = undefined; // CANVAS_PROVIDER_TYPE=none

    const ctx = createMockContext({ errors: openmeteoGetForecastTool.errors });
    const input = openmeteoGetForecastTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      forecast_days: 16,
      past_days: 92,
      hourly_variables: ['temperature_2m', 'precipitation'],
    });
    const result = await openmeteoGetForecastTool.handler(input, ctx);

    expect(result.truncated).toBe(true);
    expect(Date.parse(String(result.hourly?.[0]?.time))).toBe(
      instantOf(time[firstUseful] as string),
    );
    expect(result.hourly?.[0]?.temperature_2m).not.toBeNull();
    // The skipped rows still count toward the upstream total.
    expect(result.record_count).toBe(time.length);
  });

  it('returns inline without touching a canvas when the window fits', async () => {
    mockGetForecast.mockResolvedValue(MOCK_RESPONSE);
    const acquire = vi.fn();
    mockCanvasInstance = { acquire };

    const ctx = createMockContext({ errors: openmeteoGetForecastTool.errors });
    const input = openmeteoGetForecastTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: ['temperature_2m', 'precipitation'],
    });
    const result = await openmeteoGetForecastTool.handler(input, ctx);

    expect(result.truncated).toBe(false);
    expect(result.record_count).toBe(2);
    expect(result.canvas_id).toBeUndefined();
    expect(result.table_name).toBeUndefined();
    // A result that fits must not mint a canvas — an acquired-but-unused canvas
    // holds a per-tenant slot the caller never learns about.
    expect(acquire).not.toHaveBeenCalled();
    expect(mockSpillover).not.toHaveBeenCalled();
  });

  it('carries daily rows in the canvas-branch preview of a wide hourly window (#36)', async () => {
    /*
     * The canvas branch used to split spillover()'s previewRows by timestamp shape.
     * Those rows are drained from the head of the concatenated [...hourly, ...daily]
     * array, so on a wide hourly window every one of them is hourly and `daily` came
     * back empty even though the staged table held all 108 daily rows.
     */
    const hourlyTime = hourlyTimes(2592);
    const dailyTime = Array.from(
      { length: 108 },
      (_, i) =>
        `2026-${String(Math.floor(i / 28) + 1).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}`,
    );
    mockGetForecast.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly: wideHourlyBlock(hourlyTime),
      daily_units: { time: 'iso8601', temperature_2m_max: '°C', precipitation_sum: 'mm' },
      daily: {
        time: dailyTime,
        temperature_2m_max: dailyTime.map((_, i) => 15 + (i % 12)),
        precipitation_sum: dailyTime.map((_, i) => (i % 3 === 0 ? 1.2 : 0)),
      },
    });
    // What spillover() actually drains here: a budget's worth of leading hourly rows,
    // no daily row among them.
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: hourlyTime.length + dailyTime.length, tableName: 'spilled_fc_mix' },
      previewRows: hourlyTime.slice(0, 300).map((t) => ({ time: t, temperature_2m: 5.1 })),
    });
    mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-fc-mix' }) };

    const ctx = createMockContext({ errors: openmeteoGetForecastTool.errors });
    const input = openmeteoGetForecastTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      forecast_days: 16,
      past_days: 92,
      hourly_variables: ['temperature_2m'],
      daily_variables: ['temperature_2m_max', 'precipitation_sum'],
    });
    const result = await openmeteoGetForecastTool.handler(input, ctx);

    expect(result.truncated).toBe(true);
    expect(result.canvas_id).toBe('canvas-fc-mix');
    // Both cadences carry rows, and the daily side is real daily data.
    expect(result.daily?.length ?? 0).toBeGreaterThan(0);
    expect(result.daily?.[0]).toMatchObject({ time: dailyTime[0], temperature_2m_max: 15 });
    expect(result.hourly?.length ?? 0).toBeGreaterThan(0);
    expect(Date.parse(String(result.hourly?.[0]?.time))).toBe(instantOf(hourlyTime[0] as string));
    // One shared budget across both cadences.
    expect(
      JSON.stringify(result.hourly ?? []).length + JSON.stringify(result.daily ?? []).length,
    ).toBeLessThanOrEqual(rowBudgetFor(result));
    // record_count stays the staged total, not the preview length.
    expect(result.record_count).toBe(hourlyTime.length + dailyTime.length);

    // format() renders the daily section the empty array used to gate away.
    const text = firstText(openmeteoGetForecastTool.format!(result));
    expect(text).toContain('### Daily');
    expect(text).toContain(`of ${hourlyTime.length + dailyTime.length} total rows on canvas`);
  });

  it('renders the canvas handles in the truncated format()', () => {
    const text = firstText(
      openmeteoGetForecastTool.format!({
        latitude: 47.6,
        longitude: -122.3,
        elevation: 59,
        timezone: 'America/Los_Angeles',
        utc_offset_seconds: -25200,
        record_count: 2592,
        hourly: [{ time: '2026-03-01T00:00', temperature_2m: 5.1 }],
        hourly_units: { temperature_2m: '°C' },
        canvas_id: 'canvas-fc-1',
        table_name: 'spilled_fc123',
        truncated: true,
      }),
    );
    expect(text).toContain('canvas-fc-1');
    expect(text).toContain('spilled_fc123');
    expect(text).toContain('**Records:** 2592');
    expect(text).toContain('1 shown of 2592 total rows on canvas');
  });

  it('names the disabled canvas and the narrowing levers in the truncated no-canvas format()', () => {
    const text = firstText(
      openmeteoGetForecastTool.format!({
        latitude: 47.6,
        longitude: -122.3,
        elevation: 59,
        timezone: 'America/Los_Angeles',
        utc_offset_seconds: -25200,
        record_count: 2592,
        hourly: [{ time: '2026-03-01T00:00', temperature_2m: 5.1 }],
        hourly_units: { temperature_2m: '°C' },
        canvas_id: undefined,
        table_name: undefined,
        truncated: true,
      }),
    );
    // The short line only (#55) — the full disclosure reaches content[] via the notice trailer.
    expect(text).toContain('bounded preview only; no canvas_id (DataCanvas disabled)');
    expect(text).not.toContain('CANVAS_PROVIDER_TYPE');
    expect(text).toContain('fewer past_days / forecast_days');
    // Heading reports the upstream total and does not claim a canvas holds it.
    expect(text).toContain('1 shown of 2592 total rows)');
    expect(text).not.toContain('total rows on canvas');
  });

  // --- inline size ceiling (#41), canvas pointer (#44), coverage gaps (#40) ---

  /** The six-variable block from #41 Case B. */
  const caseBBlock = (
    time: string[],
    valueAt: (row: number, variable: number) => number | null = (row) => 100.5 + (row % 17),
  ): Record<string, (number | null)[] | string[]> => {
    const block: Record<string, (number | null)[] | string[]> = { time };
    [
      'temperature_2m',
      'precipitation',
      'wind_speed_10m',
      'relative_humidity_2m',
      'cloud_cover',
      'uv_index',
    ].forEach((variable, index) => {
      block[variable] = time.map((_, row) => valueAt(row, index));
    });
    return block;
  };

  const CASE_B_UNITS = {
    time: 'iso8601',
    temperature_2m: '°C',
    precipitation: 'mm',
    wind_speed_10m: 'km/h',
    relative_humidity_2m: '%',
    cloud_cover: '%',
    uv_index: '',
  };

  const caseBInput = () =>
    openmeteoGetForecastTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      hourly_variables: [
        'temperature_2m',
        'precipitation',
        'wind_speed_10m',
        'relative_humidity_2m',
        'cloud_cover',
        'uv_index',
      ],
      forecast_days: 16,
      past_days: 92,
    });

  it('keeps both inline surfaces inside the ceiling with canvas disabled (#41)', async () => {
    // Case B, as reported: 108 days of six hourly variables, 2,592 rows, no canvas.
    // The preview selector summed each row's own serialized length and never counted
    // the comma joining it to the next, so a several-hundred-row preview overshot on
    // both surfaces.
    const time = hourlyTimes(2592);
    mockGetForecast.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly_units: CASE_B_UNITS,
      hourly: caseBBlock(time),
    });
    mockCanvasInstance = undefined; // CANVAS_PROVIDER_TYPE=none

    const ctx = createMockContext({ errors: openmeteoGetForecastTool.errors });
    const result = await openmeteoGetForecastTool.handler(caseBInput(), ctx);

    expect(result.truncated).toBe(true);
    expect(result.record_count).toBe(2592);
    expect(structuredSize(result, ctx)).toBeLessThanOrEqual(INLINE_CHARS);
    expect(firstText(openmeteoGetForecastTool.format!(result)).length).toBeLessThanOrEqual(
      INLINE_CHARS,
    );
  });

  it('keeps both inline surfaces inside the ceiling when the spill stages (#41)', async () => {
    const time = hourlyTimes(2592);
    mockGetForecast.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly_units: CASE_B_UNITS,
      hourly: caseBBlock(time),
    });
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: 2592, tableName: 'spilled_fc41' },
      previewRows: [],
    });
    mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-fc-41' }) };

    const ctx = createMockContext({ errors: openmeteoGetForecastTool.errors });
    const result = await openmeteoGetForecastTool.handler(caseBInput(), ctx);

    expect(result.truncated).toBe(true);
    expect(structuredSize(result, ctx)).toBeLessThanOrEqual(INLINE_CHARS);
    expect(firstText(openmeteoGetForecastTool.format!(result)).length).toBeLessThanOrEqual(
      INLINE_CHARS,
    );
  });

  it('names openmeteo_dataframe_describe before openmeteo_dataframe_query on both surfaces (#44)', async () => {
    const time = hourlyTimes(2592);
    mockGetForecast.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly_units: CASE_B_UNITS,
      hourly: caseBBlock(time),
    });
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: 2592, tableName: 'spilled_fc44' },
      previewRows: [],
    });
    mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-fc-44' }) };

    const ctx = createMockContext({ errors: openmeteoGetForecastTool.errors });
    const result = await openmeteoGetForecastTool.handler(caseBInput(), ctx);

    const notice = String(getEnrichment(ctx).notice);
    expect(notice).toContain('spilled_fc44');
    expect(notice.indexOf('openmeteo_dataframe_describe')).toBeGreaterThanOrEqual(0);
    expect(notice.indexOf('openmeteo_dataframe_describe')).toBeLessThan(
      notice.indexOf('openmeteo_dataframe_query'),
    );

    const text = firstText(openmeteoGetForecastTool.format!(result));
    expect(text.indexOf('openmeteo_dataframe_describe')).toBeGreaterThanOrEqual(0);
    expect(text.indexOf('openmeteo_dataframe_describe')).toBeLessThan(
      text.indexOf('openmeteo_dataframe_query'),
    );
  });

  it('keeps the unserved-column warning when the canvas pointer fires in the same call (#44)', async () => {
    const time = hourlyTimes(2592);
    mockGetForecast.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly_units: { ...CASE_B_UNITS, soil_moisture_0_to_1cm: 'undefined' },
      hourly: { ...caseBBlock(time), soil_moisture_0_to_1cm: time.map(() => null) },
    });
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: 2592, tableName: 'spilled_fc44b' },
      previewRows: [],
    });
    mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-fc-44b' }) };

    const ctx = createMockContext({ errors: openmeteoGetForecastTool.errors });
    await openmeteoGetForecastTool.handler(caseBInput(), ctx);

    const notice = String(getEnrichment(ctx).notice);
    expect(notice).toContain('soil_moisture_0_to_1cm returned no data');
    expect(notice).toContain('openmeteo_dataframe_describe');
  });

  // --- no-canvas disclosure (#51), unrequested cadence (#53) -----------------

  /** A daily-only block wide enough to truncate: 108 days across 40 daily variables. */
  const wideDailyBlock = (time: string[]): Record<string, (number | null)[] | string[]> => {
    const block: Record<string, (number | null)[] | string[]> = { time };
    for (let v = 0; v < 40; v++) {
      block[`daily_variable_number_${v}`] = time.map((_, row) => 10.5 + ((row + v) % 13));
    }
    return block;
  };

  /** `count` consecutive ISO dates from `from`. */
  const dailyDates = (count: number, from = '2026-01-01'): string[] =>
    Array.from({ length: count }, (_, i) => {
      const d = new Date(`${from}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() + i);
      return d.toISOString().slice(0, 10);
    });

  const stageOnCanvas = (rowCount: number) => {
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount, tableName: 'spilled_fc53' },
      previewRows: [],
    });
    mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-fc-53' }) };
  };

  it.each([
    ['canvas enabled', true],
    ['canvas disabled', false],
  ])('omits daily on a truncated hourly-only request — %s (#53)', async (_label, canvasEnabled) => {
    // boundedPreviewByCadence used to receive `dailyRecords ?? []` and hand back a
    // plain array, so the truncated response published `daily: []` where the schema
    // promises the key is absent when no daily_variables were requested.
    const time = hourlyTimes(2592);
    mockGetForecast.mockResolvedValue({ ...MOCK_RESPONSE, hourly: wideHourlyBlock(time) });
    if (canvasEnabled) stageOnCanvas(time.length);
    else mockCanvasInstance = undefined;

    const ctx = createMockContext({ errors: openmeteoGetForecastTool.errors });
    const result = await openmeteoGetForecastTool.handler(
      openmeteoGetForecastTool.input.parse({
        latitude: 47.6062,
        longitude: -122.3321,
        forecast_days: 16,
        past_days: 92,
        hourly_variables: ['temperature_2m', 'precipitation'],
      }),
      ctx,
    );

    expect(result.truncated).toBe(true);
    expect(result.daily).toBeUndefined();
    expect(result.hourly?.length ?? 0).toBeGreaterThan(0);
    // format() renders no daily section for an absent cadence.
    expect(firstText(openmeteoGetForecastTool.format!(result))).not.toContain('### Daily');
  });

  it.each([
    ['canvas enabled', true],
    ['canvas disabled', false],
  ])('omits hourly on a truncated daily-only request — %s (#53)', async (_label, canvasEnabled) => {
    const time = dailyDates(108);
    mockGetForecast.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly_units: undefined,
      hourly: undefined,
      daily_units: { time: 'iso8601' },
      daily: wideDailyBlock(time),
    });
    if (canvasEnabled) stageOnCanvas(time.length);
    else mockCanvasInstance = undefined;

    const ctx = createMockContext({ errors: openmeteoGetForecastTool.errors });
    const result = await openmeteoGetForecastTool.handler(
      openmeteoGetForecastTool.input.parse({
        latitude: 47.6062,
        longitude: -122.3321,
        forecast_days: 16,
        past_days: 92,
        daily_variables: Array.from({ length: 40 }, (_, v) => `daily_variable_number_${v}`),
      }),
      ctx,
    );

    expect(result.truncated).toBe(true);
    expect(result.hourly).toBeUndefined();
    expect(result.daily?.length ?? 0).toBeGreaterThan(0);
    expect(firstText(openmeteoGetForecastTool.format!(result))).not.toContain('### Hourly');
  });

  it('discloses the disabled canvas in the notice and once across content[] (#51, #55)', async () => {
    mockGetForecast.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly: wideHourlyBlock(hourlyTimes(2592)),
    });
    mockCanvasInstance = undefined; // CANVAS_PROVIDER_TYPE=none

    const result = await runToolContract(openmeteoGetForecastTool, {
      latitude: 47.6062,
      longitude: -122.3321,
      forecast_days: 16,
      past_days: 92,
      hourly_variables: ['temperature_2m', 'precipitation'],
    });

    expectNoCanvasDisclosureOnce(result, 'fewer past_days / forecast_days');
  });

  it('keeps the coverage-gap sentence alongside the no-canvas disclosure (#51)', async () => {
    // Both notice sources fire on one response, and the composer rewrites the whole
    // string each time — neither may silently drop the other.
    const time = hourlyTimes(2592);
    mockGetForecast.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly_units: CASE_B_UNITS,
      hourly: caseBBlock(time, (row) => (row < 733 ? null : 100.5 + (row % 17))),
    });
    mockCanvasInstance = undefined;

    const ctx = createMockContext({ errors: openmeteoGetForecastTool.errors });
    await openmeteoGetForecastTool.handler(caseBInput(), ctx);

    const notice = String(getEnrichment(ctx).notice);
    expect(notice).toContain('Partial hourly coverage for temperature_2m');
    expect(notice).toContain('There is no canvas_id because DataCanvas is disabled');
  });

  it('says nothing about a disabled canvas when the spill actually staged (#51)', async () => {
    const time = hourlyTimes(2592);
    mockGetForecast.mockResolvedValue({ ...MOCK_RESPONSE, hourly: wideHourlyBlock(time) });
    stageOnCanvas(time.length);

    const ctx = createMockContext({ errors: openmeteoGetForecastTool.errors });
    await openmeteoGetForecastTool.handler(
      openmeteoGetForecastTool.input.parse({
        latitude: 47.6062,
        longitude: -122.3321,
        forecast_days: 16,
        past_days: 92,
        hourly_variables: ['temperature_2m', 'precipitation'],
      }),
      ctx,
    );

    const notice = String(getEnrichment(ctx).notice);
    expect(notice).toContain('spilled_fc53');
    expect(notice).not.toContain('DataCanvas is disabled');
  });

  it('reports the leading-null head a past_days window longer than the API serves returns (#40)', async () => {
    // The forecast API serves fewer past days than past_days: 92 allows, so the
    // unserved head comes back null with real units — a coverage gap, not an
    // unserved name.
    const time = hourlyTimes(240);
    mockGetForecast.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly_units: { time: 'iso8601', temperature_2m: '°C' },
      hourly: {
        time,
        temperature_2m: time.map((_, row) => (row < 48 ? null : 10 + (row % 9))),
      },
    });

    const ctx = createMockContext({ errors: openmeteoGetForecastTool.errors });
    const result = await openmeteoGetForecastTool.handler(
      openmeteoGetForecastTool.input.parse({
        latitude: 47.6062,
        longitude: -122.3321,
        hourly_variables: ['temperature_2m'],
        past_days: 92,
      }),
      ctx,
    );

    const notice = String(getEnrichment(ctx).notice);
    expect(notice).toContain('Partial hourly coverage for temperature_2m');
    // The notice names the rows by the strings the records carry.
    expect(notice).toContain(
      `data runs ${result.hourly?.[48]?.time} to ${result.hourly?.[239]?.time}`,
    );
    expect(Date.parse(String(result.hourly?.[48]?.time))).toBe(instantOf(time[48] as string));
    expect(notice).toContain('48 of 240 rows are null');
    // The response is small enough to return whole — the gap is reported anyway.
    expect(result.truncated).toBe(false);
    expect(result.record_count).toBe(240);
  });
});

describe('openmeteoGetForecastTool model comparison (#80)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCanvasInstance = undefined;
    mockSpillover.mockResolvedValue({ spilled: false, previewRows: [] });
  });

  const SEATTLE = { latitude: 47.6062, longitude: -122.3321 };

  /** The upstream params the handler sent on its one call. */
  const sentParams = () => mockGetForecast.mock.calls[0]?.[2] as Record<string, unknown>;

  it('sends no models parameter and leaves the output unchanged when models is omitted', async () => {
    mockGetForecast.mockResolvedValue(MOCK_RESPONSE);

    const result = await runToolContract(openmeteoGetForecastTool, {
      ...SEATTLE,
      hourly_variables: ['temperature_2m', 'precipitation'],
    });

    expect(result.isError).toBeFalsy();
    // The service omits an undefined models value from the URL (pinned in its own suite).
    expect(sentParams().models).toBeUndefined();
    // Serialized, as the wire carries it: an undefined value leaves no key behind.
    const wire = JSON.parse(JSON.stringify(result.structuredContent)) as Record<string, unknown>;
    expect(wire).not.toHaveProperty('models');
    expect(wire).not.toHaveProperty('notice');
    expect(firstText(result.content)).toBe(
      [
        '## Weather forecast',
        '**Location:** 47.595562, -122.32443 | **Elevation:** 59m',
        '**Timezone:** America/Los_Angeles | **utc_offset_seconds:** -25200',
        '**Records:** 2 | **Truncated:** false',
        '',
        '**Hourly units:** time: iso8601 | temperature_2m: °C | precipitation: mm',
        '',
        '### Hourly (2 records)',
        '**2026-05-30T00:00-07:00** — temperature_2m: 10.1 | precipitation: 0',
        '**2026-05-30T01:00-07:00** — temperature_2m: 9.4 | precipitation: 0',
        '',
        '_Weather data by Open-Meteo.com_',
      ].join('\n'),
    );
  });

  /** Live Seattle shape for gfs_seamless,ecmwf_ifs025,icon_seamless — every key suffixed. */
  const THREE_MODELS = ['gfs_seamless', 'ecmwf_ifs025', 'icon_seamless'];
  const THREE_MODEL_RESPONSE = {
    ...MOCK_RESPONSE,
    hourly_units: {
      time: 'iso8601',
      temperature_2m_gfs_seamless: '°C',
      temperature_2m_ecmwf_ifs025: '°C',
      temperature_2m_icon_seamless: '°C',
    },
    hourly: {
      time: ['2026-10-24T00:00', '2026-10-24T01:00'],
      temperature_2m_gfs_seamless: [5.9, 5.6],
      temperature_2m_ecmwf_ifs025: [6.8, 6.6],
      temperature_2m_icon_seamless: [6.3, 5.2],
    },
    daily_units: {
      time: 'iso8601',
      temperature_2m_max_gfs_seamless: '°C',
      temperature_2m_max_ecmwf_ifs025: '°C',
      temperature_2m_max_icon_seamless: '°C',
    },
    daily: {
      time: ['2026-10-24'],
      temperature_2m_max_gfs_seamless: [13.6],
      temperature_2m_max_ecmwf_ifs025: [13.1],
      temperature_2m_max_icon_seamless: [12.3],
    },
  };

  it('forwards three models and returns suffixed columns and unit keys, echoing models on both surfaces', async () => {
    mockGetForecast.mockResolvedValue(THREE_MODEL_RESPONSE);

    const result = await runToolContract(openmeteoGetForecastTool, {
      ...SEATTLE,
      hourly_variables: ['temperature_2m'],
      daily_variables: ['temperature_2m_max'],
      models: THREE_MODELS,
    });

    expect(result.isError).toBeFalsy();
    expect(sentParams().models).toEqual(THREE_MODELS);
    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured.models).toEqual(THREE_MODELS);
    expect(structured.hourly).toEqual([
      {
        time: '2026-10-24T00:00-07:00',
        temperature_2m_gfs_seamless: 5.9,
        temperature_2m_ecmwf_ifs025: 6.8,
        temperature_2m_icon_seamless: 6.3,
      },
      {
        time: '2026-10-24T01:00-07:00',
        temperature_2m_gfs_seamless: 5.6,
        temperature_2m_ecmwf_ifs025: 6.6,
        temperature_2m_icon_seamless: 5.2,
      },
    ]);
    expect(structured.daily_units).toEqual(THREE_MODEL_RESPONSE.daily_units);
    // Every requested model is present, so there is nothing to disclose.
    expect(structured).not.toHaveProperty('notice');

    const text = firstText(result.content);
    expect(text).toContain('**Models:** gfs_seamless, ecmwf_ifs025, icon_seamless\n');
    expect(text).toContain('temperature_2m_max_icon_seamless: 12.3');
    expect(text).toContain('temperature_2m_ecmwf_ifs025: °C');
  });

  it('forwards a single model, keeps its plain column names, and echoes it', async () => {
    mockGetForecast.mockResolvedValue(MOCK_RESPONSE);

    const result = await runToolContract(openmeteoGetForecastTool, {
      ...SEATTLE,
      hourly_variables: ['temperature_2m', 'precipitation'],
      models: ['gfs_seamless'],
    });

    expect(sentParams().models).toEqual(['gfs_seamless']);
    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured.models).toEqual(['gfs_seamless']);
    expect(structured).not.toHaveProperty('notice');
    expect(firstText(result.content)).toContain('**Models:** gfs_seamless\n');
  });

  it.each([[[]], [['', ' ']]])('treats a blank models list %j as omitted', async (models) => {
    mockGetForecast.mockResolvedValue(MOCK_RESPONSE);

    const result = await runToolContract(openmeteoGetForecastTool, {
      ...SEATTLE,
      hourly_variables: ['temperature_2m'],
      models,
    });

    expect(sentParams().models).toBeUndefined();
    expect(JSON.stringify(result.structuredContent)).not.toContain('"models"');
  });

  it('leaves models uncapped by default (#127) and caps at the documented count under OPENMETEO_CLAMP_LIMITS=false', async () => {
    const parse = (tool: typeof openmeteoGetForecastTool, count: number) =>
      tool.input.safeParse({
        ...SEATTLE,
        hourly_variables: ['temperature_2m'],
        models: Array.from({ length: count }, (_, i) => `m${i}`),
      }).success;
    expect(parse(openmeteoGetForecastTool, 57)).toBe(true);
    expect(parse(openmeteoGetForecastTool, 58)).toBe(true);

    vi.stubEnv('OPENMETEO_CLAMP_LIMITS', 'false');
    try {
      vi.resetModules();
      const { openmeteoGetForecastTool: strictTool } = await import(
        '@/mcp-server/tools/definitions/get-forecast.tool.js'
      );
      expect(parse(strictTool, 57)).toBe(true);
      expect(parse(strictTool, 58)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it('names a model upstream dropped from a partly out-of-domain list', async () => {
    // Live: gfs_seamless,ecmwf_ifs025,icon_d2 at Seattle answers HTTP 200 with two
    // suffixed columns — icon_d2 is left out without a word.
    mockGetForecast.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly_units: {
        time: 'iso8601',
        temperature_2m_gfs_seamless: '°C',
        temperature_2m_ecmwf_ifs025: '°C',
      },
      hourly: {
        time: ['2026-10-24T00:00', '2026-10-24T01:00'],
        temperature_2m_gfs_seamless: [5.9, 5.6],
        temperature_2m_ecmwf_ifs025: [6.8, 6.6],
      },
    });

    const result = await runToolContract(openmeteoGetForecastTool, {
      ...SEATTLE,
      hourly_variables: ['temperature_2m'],
      models: ['gfs_seamless', 'ecmwf_ifs025', 'icon_d2'],
    });

    expect(result.isError).toBeFalsy();
    const notice = (result.structuredContent as { notice?: string }).notice ?? '';
    expect(notice).toContain('Open-Meteo returned no columns for icon_d2');
    expect(notice).toContain('compares only gfs_seamless, ecmwf_ifs025');
    expect(result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n')).toContain(
      'Open-Meteo returned no columns for icon_d2',
    );
  });

  it('reads the daily block for a dropped model on a daily-only request', async () => {
    mockGetForecast.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly_units: undefined,
      hourly: undefined,
      daily_units: {
        time: 'iso8601',
        temperature_2m_max_gfs_seamless: '°C',
        temperature_2m_max_ecmwf_ifs025: '°C',
      },
      daily: {
        time: ['2026-10-24'],
        temperature_2m_max_gfs_seamless: [13.6],
        temperature_2m_max_ecmwf_ifs025: [13.1],
      },
    });

    const result = await runToolContract(openmeteoGetForecastTool, {
      ...SEATTLE,
      daily_variables: ['temperature_2m_max'],
      models: ['gfs_seamless', 'ecmwf_ifs025', 'icon_d2'],
    });

    expect(result.isError).toBeFalsy();
    const notice = (result.structuredContent as { notice?: string }).notice ?? '';
    expect(notice).toContain(
      'Open-Meteo returned no columns for icon_d2 — it leaves a requested model out of the response when it has no data at this coordinate',
    );
    expect(notice).toContain('compares only gfs_seamless, ecmwf_ifs025.');
  });

  it('calls the unsuffixed columns of a 2-model request unattributable', async () => {
    // Live: gfs_seamless,icon_d2 at Seattle — icon_d2 dropped, plain column names.
    mockGetForecast.mockResolvedValue(MOCK_RESPONSE);

    const result = await runToolContract(openmeteoGetForecastTool, {
      ...SEATTLE,
      hourly_variables: ['temperature_2m', 'precipitation'],
      models: ['gfs_seamless', 'icon_d2'],
    });

    const notice = (result.structuredContent as { notice?: string }).notice ?? '';
    expect(notice).toContain(
      'temperature_2m, precipitation came back without a model suffix although 2 models were requested',
    );
    expect(notice).toContain('unattributable');
    expect(notice).toContain('one of gfs_seamless, icon_d2');
  });

  it('rejects current_variables with two models before any request (current_multi_model)', async () => {
    const error = await wireError(openmeteoGetForecastTool, {
      ...SEATTLE,
      current_variables: ['temperature_2m'],
      hourly_variables: ['temperature_2m'],
      models: ['gfs_seamless', 'ecmwf_ifs025'],
    });

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'current_multi_model',
        recovery: { hint: expect.stringContaining('at most one model') },
      },
    });
    expect(error.message).toContain('2 models (gfs_seamless, ecmwf_ifs025)');
    expect(mockGetForecast).not.toHaveBeenCalled();
  });

  it('rejects current_variables with two models as current_multi_model before a misplaced current name', async () => {
    // temperature_2m_mean is filed under daily alone, so at current it is also a cadence fault.
    const error = await wireError(openmeteoGetForecastTool, {
      ...SEATTLE,
      current_variables: ['temperature_2m_mean'],
      models: ['gfs_seamless', 'ecmwf_ifs025'],
    });

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'current_multi_model' },
    });
    expect(mockGetForecast).not.toHaveBeenCalled();
  });

  it.each([
    ['named twice', ['gfs_seamless', 'gfs_seamless']],
    ['repeated inside one element', ['gfs_seamless,gfs_seamless']],
  ])('answers current_variables beside one model %s, in one request', async (_, models) => {
    // Shaped on the live marine answer to a model named twice: the current block
    // unsuffixed, and each hourly variable as one column suffixed with that model.
    mockGetForecast.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly_units: { time: 'iso8601', temperature_2m_gfs_seamless: '°C' },
      hourly: {
        time: ['2026-05-30T00:00', '2026-05-30T01:00'],
        temperature_2m_gfs_seamless: [10.1, 9.4],
      },
      current_units: { time: 'iso8601', interval: 'seconds', temperature_2m: '°C' },
      current: { time: '2026-05-30T00:15', interval: 900, temperature_2m: 10 },
    });

    const result = await runToolContract(openmeteoGetForecastTool, {
      ...SEATTLE,
      current_variables: ['temperature_2m'],
      hourly_variables: ['temperature_2m'],
      models,
    });

    expect(result.isError).toBeFalsy();
    expect(mockGetForecast).toHaveBeenCalledTimes(1);
    expect(sentParams()).toMatchObject({
      current: ['temperature_2m'],
      models: ['gfs_seamless', 'gfs_seamless'],
    });
    const wire = JSON.parse(JSON.stringify(result.structuredContent)) as Record<string, unknown>;
    expect(wire).toMatchObject({
      current: { temperature_2m: 10 },
      hourly: [{ temperature_2m_gfs_seamless: 10.1 }, { temperature_2m_gfs_seamless: 9.4 }],
    });
    expect(wire).not.toHaveProperty('notice');
    expect(result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n')).not.toMatch(
      /returned no columns|without a model suffix|unattributable/,
    );
  });

  it('accepts current_variables with one model and forwards both', async () => {
    mockGetForecast.mockResolvedValue({
      ...MOCK_RESPONSE,
      current_units: { time: 'iso8601', interval: 'seconds', temperature_2m: '°C' },
      current: { time: '2026-10-24T00:15', interval: 900, temperature_2m: 6.7 },
    });

    const result = await runToolContract(openmeteoGetForecastTool, {
      ...SEATTLE,
      current_variables: ['temperature_2m'],
      models: ['ecmwf_ifs025'],
    });

    expect(result.isError).toBeFalsy();
    expect(sentParams()).toMatchObject({ current: ['temperature_2m'], models: ['ecmwf_ifs025'] });
    expect((result.structuredContent as { current: unknown }).current).toMatchObject({
      temperature_2m: 6.7,
    });
  });

  it('frames an unknown model as a variable-or-model rejection and lists the forecast models', async () => {
    mockGetForecast.mockResolvedValue({
      error: true,
      reason:
        'Invalid value: Cannot initialize MultiDomains from invalid String value bogus_model_xyz',
    });

    const error = await wireError(openmeteoGetForecastTool, {
      ...SEATTLE,
      hourly_variables: ['temperature_2m'],
      models: ['gfs_seamless', 'bogus_model_xyz'],
    });

    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.data?.reason).toBe('invalid_variable');
    expect(error.message).toMatch(/^Unknown variable or model name: bogus_model_xyz\./);
    expect(error.data?.recovery?.hint).toContain('ncep_gfs_seamless');
    expect(error.data?.recovery?.hint).toContain('ecmwf_ifs025');
  });

  it('keeps the variable-only framing for an unknown name when models is omitted', async () => {
    mockGetForecast.mockResolvedValue({
      error: true,
      reason: 'Cannot initialize ForecastVariable from invalid String value not_a_variable',
    });

    const result = await runToolContract(openmeteoGetForecastTool, {
      ...SEATTLE,
      hourly_variables: ['not_a_variable'],
    });
    const error = (result.structuredContent as { error: WireError }).error;

    expect(error.message).toMatch(/^Unknown variable name: not_a_variable\./);
    // No models went upstream, so the rejected name is a variable: the hint names variables only.
    const hint = error.data?.recovery?.hint ?? '';
    expect(hint).toMatch(/^Check the variable name against Open-Meteo docs\./);
    expect(hint).not.toContain('Documented models');
    for (const model of FORECAST_MODELS) expect(hint).not.toContain(model);
    expect(firstText(result.content)).toContain(hint);
    expect(firstText(result.content)).not.toContain('Documented models');
  });

  it('says a model does not serve a variable when its suffixed column has the unit "undefined"', async () => {
    // Live: lightning_potential across gfs_hrrr,icon_seamless at Seattle — gfs_hrrr's
    // column carries the unit "undefined", icon_seamless's a real J/kg over nulls.
    const time = hourlyTimes(24, '2026-10-24T00:00');
    mockGetForecast.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly_units: {
        time: 'iso8601',
        lightning_potential_gfs_hrrr: 'undefined',
        lightning_potential_icon_seamless: 'J/kg',
      },
      hourly: {
        time,
        lightning_potential_gfs_hrrr: time.map(() => null),
        lightning_potential_icon_seamless: time.map(() => null),
      },
    });

    const result = await runToolContract(openmeteoGetForecastTool, {
      ...SEATTLE,
      hourly_variables: ['lightning_potential'],
      models: ['gfs_hrrr', 'icon_seamless'],
    });

    const notice = (result.structuredContent as { notice?: string }).notice ?? '';
    expect(notice).toContain(
      'gfs_hrrr does not serve lightning_potential. Read it from a model that serves it.',
    );
    expect(notice).not.toContain('cadence');
    // icon_seamless serves it under a real unit, so its nulls are a coverage gap.
    expect(notice).toContain('No hourly data for lightning_potential_icon_seamless');
    expect(notice).not.toContain('icon_seamless does not serve');
  });

  it('names the selected model as a cause of an "undefined" unit on a single-model call', async () => {
    // Live: models=gfs_hrrr alone answers lightning_potential with a plain column, unit "undefined".
    mockGetForecast.mockResolvedValue({
      ...MOCK_RESPONSE,
      hourly_units: { time: 'iso8601', lightning_potential: 'undefined' },
      hourly: { time: ['2026-10-24T00:00'], lightning_potential: [null] },
    });

    const result = await runToolContract(openmeteoGetForecastTool, {
      ...SEATTLE,
      hourly_variables: ['lightning_potential'],
      models: ['gfs_hrrr'],
    });

    const notice = (result.structuredContent as { notice?: string }).notice ?? '';
    expect(notice).toContain('lightning_potential returned no data');
    expect(notice).toContain('or the selected model (gfs_hrrr) does not serve it');
  });

  /** A 3-model, 16-day hourly block wide enough to overflow the inline budget. */
  const threeModelWideBlock = () => {
    const time = hourlyTimes(16 * 24, '2026-10-24T00:00');
    const block: Record<string, (number | null)[] | string[]> = { time };
    const units: Record<string, string> = { time: 'iso8601' };
    for (const variable of ['temperature_2m', 'precipitation', 'wind_speed_10m', 'cloud_cover']) {
      for (const model of THREE_MODELS) {
        block[`${variable}_${model}`] = time.map((_, i) => 100.5 + (i % 17));
        units[`${variable}_${model}`] = '°C';
      }
    }
    return { time, block, units };
  };

  it('stages every suffixed column on the canvas spill and keeps them in the preview', async () => {
    const { time, block, units } = threeModelWideBlock();
    mockGetForecast.mockResolvedValue({ ...MOCK_RESPONSE, hourly_units: units, hourly: block });
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: time.length, tableName: 'spilled_models' },
      previewRows: [],
    });
    mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-models' }) };

    const result = await runToolContract(openmeteoGetForecastTool, {
      ...SEATTLE,
      forecast_days: 16,
      hourly_variables: ['temperature_2m', 'precipitation', 'wind_speed_10m', 'cloud_cover'],
      models: THREE_MODELS,
    });

    const structured = result.structuredContent as {
      hourly: Record<string, unknown>[];
      hourly_units: Record<string, string>;
      models: string[];
      truncated: boolean;
      notice?: string;
    };
    expect(structured.truncated).toBe(true);
    expect(structured.models).toEqual(THREE_MODELS);
    // The staged schema carries one column per variable per model.
    const [opts] = mockSpillover.mock.calls[0] as [{ schema: { name: string }[] }];
    const staged = opts.schema.map((c) => c.name);
    expect(staged).toHaveLength(1 + 4 * THREE_MODELS.length);
    expect(staged).toContain('cloud_cover_icon_seamless');
    // The bounded preview rows and the unit map keep the suffixed keys.
    expect(structured.hourly.length).toBeGreaterThan(0);
    expect(structured.hourly.length).toBeLessThan(time.length);
    expect(Object.keys(structured.hourly[0] ?? {})).toEqual(Object.keys(block));
    expect(structured.hourly_units).toEqual(units);
    // All three models came back, so the only notice part is the canvas pointer.
    expect(structured.notice).toMatch(/^Staged 384 rows to table "spilled_models"/);
  });

  it('keeps suffixed columns in the canvas-less preview and offers fewer models as a lever', async () => {
    const { time, block, units } = threeModelWideBlock();
    mockGetForecast.mockResolvedValue({ ...MOCK_RESPONSE, hourly_units: units, hourly: block });

    const result = await runToolContract(openmeteoGetForecastTool, {
      ...SEATTLE,
      forecast_days: 16,
      hourly_variables: ['temperature_2m', 'precipitation', 'wind_speed_10m', 'cloud_cover'],
      models: THREE_MODELS,
    });

    const structured = result.structuredContent as {
      hourly: Record<string, unknown>[];
      truncated: boolean;
      notice?: string;
    };
    expect(structured.truncated).toBe(true);
    expect(structured.hourly.length).toBeLessThan(time.length);
    expect(Object.keys(structured.hourly[0] ?? {})).toEqual(Object.keys(block));
    expect(structured.notice).toContain('or fewer models.');
    expect(firstText(result.content)).toContain('or fewer models.');
  });

  it('leaves models out of the narrowing levers when none were requested', async () => {
    const time = hourlyTimes(2592);
    mockGetForecast.mockResolvedValue({ ...MOCK_RESPONSE, hourly: wideHourlyBlock(time) });

    const result = await runToolContract(openmeteoGetForecastTool, {
      ...SEATTLE,
      past_days: 92,
      forecast_days: 16,
      hourly_variables: ['temperature_2m'],
    });

    const notice = (result.structuredContent as { notice?: string }).notice ?? '';
    expect(notice).toContain('narrow the request: fewer past_days');
    expect(notice).not.toContain('models');
  });
});

describe('openmeteoGetForecastTool current conditions (#42)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCanvasInstance = undefined;
    mockSpillover.mockResolvedValue({ spilled: false, previewRows: [] });
  });

  /** Live upstream shape: `current` carries time + interval alongside the variables. */
  const CURRENT_BLOCK = {
    current_units: {
      time: 'iso8601',
      interval: 'seconds',
      temperature_2m: '°C',
      precipitation: 'mm',
      wind_speed_10m: 'km/h',
    },
    current: {
      time: '2026-05-30T14:15',
      interval: 900,
      temperature_2m: 16.3,
      precipitation: 0.0,
      wind_speed_10m: 11.2,
    },
  };

  const run = async (input: Record<string, unknown>, upstream: object) => {
    mockGetForecast.mockResolvedValue(upstream);
    const ctx = createMockContext({ errors: openmeteoGetForecastTool.errors });
    const parsed = openmeteoGetForecastTool.input.parse({
      latitude: 47.6062,
      longitude: -122.3321,
      ...input,
    });
    const result = await openmeteoGetForecastTool.handler(parsed, ctx);
    return { ctx, result, params: mockGetForecast.mock.calls[0]?.[2] as { current?: string[] } };
  };

  it('forwards current_variables as the upstream current parameter', async () => {
    const { params } = await run(
      { current_variables: ['temperature_2m', 'precipitation', 'wind_speed_10m'] },
      { ...MOCK_RESPONSE, ...CURRENT_BLOCK },
    );
    expect(params.current).toEqual(['temperature_2m', 'precipitation', 'wind_speed_10m']);
  });

  it('accepts a current-only call — current_variables alone satisfies the variable contract', async () => {
    const { result } = await run(
      { current_variables: ['temperature_2m'] },
      {
        latitude: 47.595562,
        longitude: -122.32443,
        elevation: 59.0,
        utc_offset_seconds: -25200,
        timezone: 'America/Los_Angeles',
        timezone_abbreviation: 'GMT-7',
        generationtime_ms: 0.2,
        ...CURRENT_BLOCK,
      },
    );
    expect(result.hourly).toBeUndefined();
    expect(result.daily).toBeUndefined();
    expect(result.current).toMatchObject({ time: '2026-05-30T14:15-07:00', interval: 900 });
    expect(() => openmeteoGetForecastTool.output.parse(result)).not.toThrow();
  });

  it('carries the current values and unit map through verbatim', async () => {
    const { result } = await run(
      { current_variables: ['temperature_2m', 'precipitation', 'wind_speed_10m'] },
      { ...MOCK_RESPONSE, ...CURRENT_BLOCK },
    );
    // Only time changes: it gains the offset its instant observes (#109).
    const current = { ...CURRENT_BLOCK.current, time: '2026-05-30T14:15-07:00' };
    expect(result.current).toEqual(current);
    expect(result.current_units).toEqual(CURRENT_BLOCK.current_units);
    // The output schema must carry the variable keys through, not just time/interval —
    // a bare z.object() would validate and then strip every requested value.
    expect(openmeteoGetForecastTool.output.parse(result).current).toEqual(current);
  });

  it('omits current and current_units entirely when current_variables was not requested', async () => {
    const { result, params } = await run({ hourly_variables: ['temperature_2m'] }, MOCK_RESPONSE);
    expect(params.current).toBeUndefined();
    expect(result.current).toBeUndefined();
    expect(result.current_units).toBeUndefined();
    expect('current' in result ? result.current : undefined).toBeUndefined();
  });

  it('renders a distinct current-conditions section on content[], with interval as metadata', async () => {
    const { result } = await run(
      { current_variables: ['temperature_2m', 'precipitation', 'wind_speed_10m'] },
      { ...MOCK_RESPONSE, ...CURRENT_BLOCK },
    );
    const text = firstText(openmeteoGetForecastTool.format!(result));
    expect(text).toMatch(/### Current conditions/);
    expect(text).toContain('2026-05-30T14:15');
    expect(text).toContain('temperature_2m: 16.3');
    // interval is the block's aggregation interval, not a requested variable — it must not
    // appear in the per-variable list the way formatRecord would put it there.
    expect(text).not.toContain('| interval: 900');
    expect(text).toMatch(/interval/);
    // Unit map reaches content[] too, so both surfaces carry the same data.
    expect(text).toContain('**Current units:**');
    expect(text).toContain('wind_speed_10m: km/h');
  });

  it('renders no current section when none was requested', async () => {
    const { result } = await run({ hourly_variables: ['temperature_2m'] }, MOCK_RESPONSE);
    const text = firstText(openmeteoGetForecastTool.format!(result));
    expect(text).not.toMatch(/Current conditions/);
    expect(text).not.toContain('**Current units:**');
  });

  it('still rejects a call with no variables at all, naming current_variables', async () => {
    mockGetForecast.mockResolvedValue(MOCK_RESPONSE);
    const ctx = createMockContext({ errors: openmeteoGetForecastTool.errors });
    const input = openmeteoGetForecastTool.input.parse({ latitude: 47.6, longitude: -122.3 });
    await expect(openmeteoGetForecastTool.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'no_variables_requested' },
    });
    const contract = openmeteoGetForecastTool.errors?.find(
      (e) => e.reason === 'no_variables_requested',
    );
    expect(contract?.when).toContain('current_variables');
    expect(contract?.when).toContain('minutely_15_variables');
    expect(contract?.recovery).toContain('current_variables');
    expect(contract?.recovery).toContain('minutely_15_variables');
  });

  it('treats an empty current_variables array as no request', async () => {
    mockGetForecast.mockResolvedValue(MOCK_RESPONSE);
    const ctx = createMockContext({ errors: openmeteoGetForecastTool.errors });
    const input = openmeteoGetForecastTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      current_variables: [],
    });
    await expect(openmeteoGetForecastTool.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'no_variables_requested' },
    });
  });

  it('rejects a daily-only current name before any request, naming daily_variables', async () => {
    // Live, 2026-11-17: every name the forecast catalog files under daily alone draws this
    // HTTP 400 at `current`, which read as an unknown name.
    mockGetForecast.mockResolvedValue({
      error: true,
      reason:
        'Invalid value: Cannot initialize SurfacePressureAndHeightVariable<VariableAndPreviousDay, VariableOrSpread<ForecastPressureVariable>, ForecastHeightVariable> from invalid String value precipitation_sum',
    });

    const error = await wireError(openmeteoGetForecastTool, {
      latitude: 47.6,
      longitude: -122.3,
      current_variables: ['temperature_2m', 'precipitation_sum'],
    });

    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.data?.reason).toBe('variable_wrong_cadence');
    expect(error.message).toContain(
      'precipitation_sum is not valid in current_variables — Open-Meteo publishes it as a daily variable. Move it to daily_variables',
    );
    expect(mockGetForecast).not.toHaveBeenCalled();
  });

  it('answers a name the catalog files under both cadences in current_variables', async () => {
    // Live, 2026-11-17: `current=temperature_2m_max` is served with a real unit and value.
    const { result, params } = await run(
      { current_variables: ['temperature_2m_max'] },
      {
        ...MOCK_RESPONSE,
        current_units: { time: 'iso8601', interval: 'seconds', temperature_2m_max: '°C' },
        current: { time: '2026-11-17T20:45', interval: 900, temperature_2m_max: 6 },
      },
    );

    expect(params.current).toEqual(['temperature_2m_max']);
    // MOCK_RESPONSE answers at PDT; a November instant observes PST, an hour earlier.
    expect(result.current).toEqual({
      time: '2026-11-17T19:45-08:00',
      interval: 900,
      temperature_2m_max: 6,
    });
  });

  /**
   * Live, 2026-11-17: `current=temperature_2m,wave_height` on the forecast endpoint — a
   * marine name outside the forecast catalogs — answers HTTP 200 with wave_height null
   * under the unit "undefined".
   */
  const UNSERVED_CURRENT = {
    ...MOCK_RESPONSE,
    current_units: {
      time: 'iso8601',
      interval: 'seconds',
      temperature_2m: '°C',
      wave_height: 'undefined',
    },
    current: {
      time: '2026-11-17T20:45',
      interval: 900,
      temperature_2m: 6,
      wave_height: null,
    },
  };

  it('surfaces an unserved current name through the existing "undefined"-unit backstop', async () => {
    const { ctx } = await run(
      { current_variables: ['temperature_2m', 'wave_height'] },
      UNSERVED_CURRENT,
    );
    expect(String(getEnrichment(ctx).notice)).toContain('wave_height returned no data');
  });

  // --- null current values under a real unit (#63) ----------------------------

  /** Live at 47.6062,-122.3321: lightning_potential comes back null under J/kg. */
  const NULL_LIGHTNING = {
    current_units: {
      time: 'iso8601',
      interval: 'seconds',
      temperature_2m: '°C',
      lightning_potential: 'J/kg',
    },
    current: {
      time: '2026-10-12T10:15',
      interval: 900,
      temperature_2m: 8.6,
      lightning_potential: null,
    },
  };

  it('names a null current value under a real unit on both surfaces, keeping the null (#63)', async () => {
    const { hourly: _hourly, hourly_units: _hourlyUnits, ...envelope } = MOCK_RESPONSE;
    mockGetForecast.mockResolvedValue({ ...envelope, ...NULL_LIGHTNING });

    const result = await runToolContract(openmeteoGetForecastTool, {
      latitude: 47.6062,
      longitude: -122.3321,
      current_variables: ['temperature_2m', 'lightning_potential'],
    });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as {
      current: Record<string, unknown>;
      notice?: string;
      record_count: number;
    };
    expect(structured.notice).toContain('No current value for lightning_potential');
    expect(structured.notice).not.toContain('interval');
    // The null is preserved, never coerced to zero, and the row count is untouched.
    expect(structured.current).toEqual({
      ...NULL_LIGHTNING.current,
      time: '2026-10-12T10:15-07:00',
    });
    expect(structured.record_count).toBe(0);
    const allText = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
    expect(allText).toContain('No current value for lightning_potential');
  });

  it('adds no current-gap sentence for a fully populated current block (#63)', async () => {
    const { ctx } = await run(
      { current_variables: ['temperature_2m', 'precipitation', 'wind_speed_10m'] },
      { ...MOCK_RESPONSE, ...CURRENT_BLOCK },
    );
    expect(String(getEnrichment(ctx).notice ?? '')).not.toContain('No current value');
  });

  it('reports an "undefined"-unit current name once, through its own notice only (#63)', async () => {
    const { ctx } = await run(
      { current_variables: ['temperature_2m', 'wave_height'] },
      UNSERVED_CURRENT,
    );
    const notice = String(getEnrichment(ctx).notice);
    expect(notice.match(/wave_height returned no data/g)).toHaveLength(1);
    expect(notice).not.toContain('No current value');
  });

  // --- interval is an aggregation interval, not an update cadence (#67) --------

  const intervalDescription = () =>
    openmeteoGetForecastTool.output.shape.current.unwrap().shape.interval.description ?? '';

  it('describes current.interval as the aggregation interval ending at current.time (#67)', () => {
    const text = intervalDescription();
    expect(text).not.toMatch(/cadence|how often|refresh|updates?\b/i);
    expect(text).toMatch(/aggregation interval/i);
    expect(text).toContain('900');
    expect(text).toMatch(/preceding interval seconds ending at current\.time/);
    expect(text).toMatch(/instantaneous[^.]*valid at current\.time/);
  });

  it('forwards the provider’s interval verbatim and renders it as metadata (#67)', async () => {
    const { result } = await run(
      { current_variables: ['temperature_2m', 'precipitation', 'wind_speed_10m'] },
      { ...MOCK_RESPONSE, ...CURRENT_BLOCK },
    );
    expect(openmeteoGetForecastTool.output.parse(result).current?.interval).toBe(900);
    const text = firstText(openmeteoGetForecastTool.format!(result));
    expect(text).toContain('(interval: 900s)');
    expect(text).not.toContain('| interval: 900');
  });

  it('routes an unrecognized current name through the existing invalid_variable path', async () => {
    mockGetForecast.mockResolvedValue({
      error: true,
      reason: 'Cannot initialize ForecastVariable from invalid String value totally_not_a_variable',
    });
    const ctx = createMockContext({ errors: openmeteoGetForecastTool.errors });
    const input = openmeteoGetForecastTool.input.parse({
      latitude: 47.6,
      longitude: -122.3,
      current_variables: ['totally_not_a_variable'],
    });
    await expect(openmeteoGetForecastTool.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'invalid_variable' },
    });
  });

  it('counts a wide current block against the inline budget', async () => {
    /*
     * 65 current variables measured 3,927 characters of current + current_units — more
     * than the whole scaffold reserve — so the rows have to be measured against a budget
     * that has already paid for them. The input caps at 50, as hourly_variables does.
     */
    const names = Array.from({ length: 50 }, (_, i) => `current_variable_number_${i}`);
    const wideCurrent: Record<string, number | string> = {
      time: '2026-05-30T14:15',
      interval: 900,
    };
    const wideCurrentUnits: Record<string, string> = { time: 'iso8601', interval: 'seconds' };
    for (const [i, name] of names.entries()) {
      wideCurrent[name] = 100.5 + i;
      wideCurrentUnits[name] = 'μg/m³';
    }

    const time = hourlyTimes(24 * 92);
    const { ctx, result } = await run(
      { current_variables: names, hourly_variables: ['temperature_2m'], past_days: 92 },
      {
        ...MOCK_RESPONSE,
        current: wideCurrent,
        current_units: wideCurrentUnits,
        hourly_units: { time: 'iso8601', temperature_2m: '°C' },
        hourly: wideHourlyBlock(time),
      },
    );

    expect(result.truncated).toBe(true);
    expect(structuredSize(result, ctx)).toBeLessThanOrEqual(INLINE_CHARS);
    expect(firstText(openmeteoGetForecastTool.format!(result)).length).toBeLessThanOrEqual(
      INLINE_CHARS,
    );
    // The rows were bounded against the budget the current block left behind.
    expect(rowBudgetFor(result)).toBeLessThan(
      rowBudgetFor({ hourly_units: result.hourly_units, daily_units: result.daily_units }),
    );
  });
});

/*
 * Wiring only: the bounds and every branch of the notice are tabled in
 * tests/tools/tilt-input.test.ts, and the URL in tests/services/open-meteo-service.test.ts.
 */
describe('openmeteoGetForecastTool tilt and azimuth (#101)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCanvasInstance = undefined;
    mockSpillover.mockResolvedValue({ spilled: false, previewRows: [] });
  });

  const PHOENIX = { latitude: 33.45, longitude: -112.07, timezone: 'America/Phoenix' };

  /** Live, Phoenix 2026-11-16 11:00–13:00, no tilt sent: the tilted column is the horizontal one. */
  const UNTILTED = {
    latitude: 33.440266,
    longitude: -112.06021,
    elevation: 335,
    generationtime_ms: 0.14,
    utc_offset_seconds: -25200,
    timezone: 'America/Phoenix',
    timezone_abbreviation: 'GMT-7',
    hourly_units: {
      time: 'iso8601',
      shortwave_radiation: 'W/m²',
      global_tilted_irradiance: 'W/m²',
    },
    hourly: {
      time: ['2026-11-16T11:00', '2026-11-16T12:00', '2026-11-16T13:00'],
      shortwave_radiation: [536, 594, 616],
      global_tilted_irradiance: [536, 594, 616],
    },
  };

  /** The same hours with tilt=33&azimuth=0 sent: only the tilted column moves. */
  const TILTED = {
    ...UNTILTED,
    hourly: { ...UNTILTED.hourly, global_tilted_irradiance: [806.5, 858.2, 889.5] },
  };

  const GTI_CALL = {
    ...PHOENIX,
    forecast_days: 1,
    hourly_variables: ['shortwave_radiation', 'global_tilted_irradiance'],
  };

  const HORIZONTAL =
    'global_tilted_irradiance was computed for a horizontal surface because tilt was not set: the same irradiance as shortwave_radiation. Set tilt (degrees from horizontal, 0–90) and azimuth (0 south, -90 east, 90 west, ±180 north) for the plane of a tilted panel.';

  /** The params object the handler handed the service. */
  const sentParams = () => mockGetForecast.mock.calls[0]?.[2] as Record<string, unknown>;

  const noticeOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    (result.structuredContent as { notice?: string }).notice;

  const hourlyOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    (result.structuredContent as { hourly: Record<string, unknown>[] }).hourly;

  it('passes the tilted column through and sends neither parameter when both are omitted', async () => {
    mockGetForecast.mockResolvedValue(UNTILTED);

    const result = await runToolContract(openmeteoGetForecastTool, GTI_CALL);

    expect(result.isError).toBeFalsy();
    expect(sentParams().tilt).toBeUndefined();
    expect(sentParams().azimuth).toBeUndefined();
    expect(hourlyOf(result).map((row) => row.global_tilted_irradiance)).toEqual([536, 594, 616]);
  });

  it('names the horizontal surface when a tilted hourly variable is requested without tilt', async () => {
    mockGetForecast.mockResolvedValue(UNTILTED);

    const result = await runToolContract(openmeteoGetForecastTool, GTI_CALL);

    expect(noticeOf(result)).toBe(HORIZONTAL);
  });

  it('names the horizontal surface for a tilted current variable', async () => {
    mockGetForecast.mockResolvedValue({
      ...UNTILTED,
      hourly_units: undefined,
      hourly: undefined,
      current_units: { time: 'iso8601', interval: 'seconds', global_tilted_irradiance: 'W/m²' },
      current: { time: '2026-11-16T13:00', interval: 900, global_tilted_irradiance: 616 },
    });

    const result = await runToolContract(openmeteoGetForecastTool, {
      ...PHOENIX,
      current_variables: ['global_tilted_irradiance'],
    });

    expect(noticeOf(result)).toBe(HORIZONTAL);
  });

  it('forwards tilt and azimuth and adds no notice when the caller set the plane', async () => {
    mockGetForecast.mockResolvedValue(TILTED);

    const result = await runToolContract(openmeteoGetForecastTool, {
      ...GTI_CALL,
      tilt: 33,
      azimuth: 0,
    });

    expect(result.isError).toBeFalsy();
    expect(sentParams()).toMatchObject({ tilt: 33, azimuth: 0 });
    expect(noticeOf(result)).toBeUndefined();
    expect(hourlyOf(result).at(-1)).toEqual({
      time: '2026-11-16T13:00-07:00',
      shortwave_radiation: 616,
      global_tilted_irradiance: 889.5,
    });
  });

  it('forwards tilt and azimuth with no tilted variable requested, adding no notice', async () => {
    mockGetForecast.mockResolvedValue({
      ...UNTILTED,
      hourly_units: { time: 'iso8601', shortwave_radiation: 'W/m²' },
      hourly: { time: UNTILTED.hourly.time, shortwave_radiation: [536, 594, 616] },
    });

    const result = await runToolContract(openmeteoGetForecastTool, {
      ...PHOENIX,
      forecast_days: 1,
      hourly_variables: ['shortwave_radiation'],
      tilt: 33,
      azimuth: -90,
    });

    expect(result.isError).toBeFalsy();
    expect(sentParams()).toMatchObject({ tilt: 33, azimuth: -90 });
    expect(noticeOf(result)).toBeUndefined();
    expect(hourlyOf(result).map((row) => row.shortwave_radiation)).toEqual([536, 594, 616]);
  });

  it.each([
    ['tilt', 91],
    ['azimuth', -181],
  ])('rejects %s %s at argument validation, before any request', async (field, value) => {
    const error = await wireError(openmeteoGetForecastTool, { ...GTI_CALL, [field]: value });

    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.message).toContain(field);
    expect(error.message).not.toContain('Unrecognized key');
    expect(mockGetForecast).not.toHaveBeenCalled();
  });

  it('keeps the tilt sentence beside the response’s other notices, on both surfaces', async () => {
    mockGetForecast.mockResolvedValue({
      ...UNTILTED,
      hourly_units: {
        ...UNTILTED.hourly_units,
        soil_moisture_0_to_1cm: 'undefined',
        visibility: 'm',
      },
      hourly: {
        ...UNTILTED.hourly,
        soil_moisture_0_to_1cm: [null, null, null],
        visibility: [24140, null, null],
      },
    });

    const result = await runToolContract(openmeteoGetForecastTool, {
      ...GTI_CALL,
      hourly_variables: [...GTI_CALL.hourly_variables, 'soil_moisture_0_to_1cm', 'visibility'],
    });

    const notice = noticeOf(result) ?? '';
    expect(notice).toContain('soil_moisture_0_to_1cm returned no data');
    expect(notice).toContain('Partial hourly coverage for visibility');
    expect(notice).toContain(HORIZONTAL);
    expect(renderedText(trailerOf(result))).toBe(notice);
  });

  /** A 108-day hourly window wide enough to spill, with the tilted column in it. */
  const wideTiltedResponse = () => {
    const time = hourlyTimes(2592);
    return {
      time,
      response: {
        ...MOCK_RESPONSE,
        hourly: {
          ...wideHourlyBlock(time),
          global_tilted_irradiance: time.map((_, row) => (row % 24) * 10),
        },
      },
    };
  };

  const WIDE_GTI_CALL = {
    latitude: 47.6062,
    longitude: -122.3321,
    forecast_days: 16,
    past_days: 92,
    hourly_variables: ['temperature_2m', 'global_tilted_irradiance'],
  };

  it('puts the tilt sentence ahead of the canvas pointer when the result spills', async () => {
    const { time, response } = wideTiltedResponse();
    mockGetForecast.mockResolvedValue(response);
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: time.length, tableName: 'spilled_fc101' },
      previewRows: [],
    });
    mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-fc-101' }) };

    const ctx = createMockContext({ errors: openmeteoGetForecastTool.errors });
    const result = await openmeteoGetForecastTool.handler(
      openmeteoGetForecastTool.input.parse(WIDE_GTI_CALL),
      ctx,
    );

    expect(result.truncated).toBe(true);
    expect(result.canvas_id).toBe('canvas-fc-101');
    const notice = String(getEnrichment(ctx).notice);
    expect(notice.startsWith(`${HORIZONTAL} `)).toBe(true);
    expect(notice).toContain('spilled_fc101');
  });

  it('keeps the tilt sentence beside the no-canvas disclosure, on both surfaces', async () => {
    const { response } = wideTiltedResponse();
    mockGetForecast.mockResolvedValue(response);
    mockCanvasInstance = undefined; // CANVAS_PROVIDER_TYPE=none

    const result = await runToolContract(openmeteoGetForecastTool, WIDE_GTI_CALL);

    expectNoCanvasDisclosureOnce(result, 'fewer past_days / forecast_days');
    const notice = noticeOf(result) ?? '';
    expect(notice.startsWith(`${HORIZONTAL} `)).toBe(true);
    expect(renderedText(trailerOf(result))).toBe(notice);
  });
});

describe('openmeteoGetForecastTool date range (#108)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCanvasInstance = undefined;
    mockSpillover.mockResolvedValue({ spilled: false, previewRows: [] });
  });

  const SEATTLE = { latitude: 47.6062, longitude: -122.3321 };
  const RANGE = { start_date: '2026-12-04', end_date: '2026-12-07' };

  /** The upstream params the handler sent on its one call. */
  const sentParams = () => mockGetForecast.mock.calls[0]?.[2] as Record<string, unknown>;

  /**
   * Upstream's answer to `RANGE`: the first two hours of its first day and its four days,
   * answered at PST, the offset Seattle observes when the range is requested and on its dates.
   */
  const RANGE_RESPONSE = {
    ...MOCK_RESPONSE,
    utc_offset_seconds: -28800,
    timezone_abbreviation: 'GMT-8',
    hourly_units: { time: 'iso8601', temperature_2m: '°C' },
    hourly: { time: ['2026-12-04T00:00', '2026-12-04T01:00'], temperature_2m: [6.1, 5.8] },
    daily_units: { time: 'iso8601', temperature_2m_max: '°C' },
    daily: {
      time: ['2026-12-04', '2026-12-05', '2026-12-06', '2026-12-07'],
      temperature_2m_max: [8.7, 7.3, 6.8, 8.2],
    },
  };

  // --- the forecast window, as every existing call sends it -------------------

  it('sends forecast_days 7 and past_days 0 when a call names no window input', async () => {
    mockGetForecast.mockResolvedValue(MOCK_RESPONSE);
    const result = await runToolContract(openmeteoGetForecastTool, {
      ...SEATTLE,
      hourly_variables: ['temperature_2m'],
    });

    expect(result.isError).toBeFalsy();
    expect(sentParams()).toMatchObject({ forecast_days: 7, past_days: 0 });
    expect(sentParams()).not.toHaveProperty('start_date');
    expect(sentParams()).not.toHaveProperty('end_date');
  });

  it.each([
    [{ forecast_days: 3 }, { forecast_days: 3, past_days: 0 }],
    [{ past_days: 2 }, { forecast_days: 7, past_days: 2 }],
    [{ forecast_days: 7 }, { forecast_days: 7, past_days: 0 }],
    [
      { forecast_days: 16, past_days: 92 },
      { forecast_days: 16, past_days: 92 },
    ],
  ])('forwards %o as the forecast window %o', async (window, sent) => {
    mockGetForecast.mockResolvedValue(MOCK_RESPONSE);
    const result = await runToolContract(openmeteoGetForecastTool, {
      ...SEATTLE,
      hourly_variables: ['temperature_2m'],
      ...window,
    });

    expect(result.isError).toBeFalsy();
    expect(sentParams()).toMatchObject(sent);
    expect(sentParams()).not.toHaveProperty('start_date');
  });

  it('advertises forecast_days without a default, so an omitted value is not a sent one', () => {
    const schema = z.toJSONSchema(openmeteoGetForecastTool.input) as {
      properties: Record<string, Record<string, unknown>>;
    };
    expect(schema.properties.forecast_days).not.toHaveProperty('default');
    expect(schema.properties.forecast_days).toMatchObject({ minimum: 1, maximum: 16 });
    expect(openmeteoGetForecastTool.input.parse({ ...SEATTLE }).forecast_days).toBeUndefined();
  });

  // --- a date range -----------------------------------------------------------

  it('forwards a date pair as the window and sends neither forecast_days nor past_days', async () => {
    mockGetForecast.mockResolvedValue(RANGE_RESPONSE);
    const result = await runToolContract(openmeteoGetForecastTool, {
      ...SEATTLE,
      ...RANGE,
      daily_variables: ['temperature_2m_max'],
    });

    expect(result.isError).toBeFalsy();
    expect(sentParams()).toMatchObject(RANGE);
    expect(sentParams()).not.toHaveProperty('forecast_days');
    expect(sentParams()).not.toHaveProperty('past_days');
  });

  it('returns exactly the range rows, hourly and daily, on both surfaces', async () => {
    mockGetForecast.mockResolvedValue(RANGE_RESPONSE);
    const result = await runToolContract(openmeteoGetForecastTool, {
      ...SEATTLE,
      ...RANGE,
      hourly_variables: ['temperature_2m'],
      daily_variables: ['temperature_2m_max'],
    });

    const structured = result.structuredContent as {
      daily: { time: string }[];
      hourly: { time: string }[];
      record_count: number;
      truncated: boolean;
    };
    expect(structured.daily.map((row) => row.time)).toEqual(RANGE_RESPONSE.daily.time);
    expect(structured.hourly.map((row) => row.time)).toEqual([
      '2026-12-04T00:00-08:00',
      '2026-12-04T01:00-08:00',
    ]);
    expect(structured).toMatchObject({ record_count: 6, truncated: false });

    const text = firstText(result.content);
    expect(text).toContain('### Daily summary (4 records)');
    expect(text).toContain('### Hourly (2 records)');
    for (const day of RANGE_RESPONSE.daily.time) expect(text).toContain(day);
    for (const hour of RANGE_RESPONSE.hourly.time) expect(text).toContain(hour);
  });

  it('returns the current block beside the range rows', async () => {
    const current = { time: '2026-11-29T20:45', interval: 900, temperature_2m: 7.4 };
    mockGetForecast.mockResolvedValue({
      ...RANGE_RESPONSE,
      current_units: { time: 'iso8601', interval: 'seconds', temperature_2m: '°C' },
      current,
    });
    const result = await runToolContract(openmeteoGetForecastTool, {
      ...SEATTLE,
      ...RANGE,
      current_variables: ['temperature_2m'],
      daily_variables: ['temperature_2m_max'],
    });

    expect(result.isError).toBeFalsy();
    expect(sentParams()).toMatchObject({ ...RANGE, current: ['temperature_2m'] });
    expect(result.structuredContent).toMatchObject({
      current: { ...current, time: '2026-11-29T20:45-08:00' },
    });
    const text = firstText(result.content);
    expect(text).toContain('### Current conditions');
    expect(text).toContain('### Daily summary (4 records)');
  });

  it('accepts a single-day range and an explicit past_days 0 beside it, sending neither window count', async () => {
    mockGetForecast.mockResolvedValue(RANGE_RESPONSE);
    const result = await runToolContract(openmeteoGetForecastTool, {
      ...SEATTLE,
      start_date: '2026-12-04',
      end_date: '2026-12-04',
      past_days: 0,
      daily_variables: ['temperature_2m_max'],
    });

    expect(result.isError).toBeFalsy();
    expect(sentParams()).toMatchObject({ start_date: '2026-12-04', end_date: '2026-12-04' });
    expect(sentParams()).not.toHaveProperty('forecast_days');
    expect(sentParams()).not.toHaveProperty('past_days');
  });

  it.each([
    ['forecast_days 7 + a paired range', { forecast_days: 7, ...RANGE }],
    ['forecast_days 3 + a lone start_date', { forecast_days: 3, start_date: '2026-12-04' }],
    ['past_days 2 + a paired range', { past_days: 2, ...RANGE }],
    ['past_days 2 + a lone end_date', { past_days: 2, end_date: '2026-12-07' }],
  ])('throws forecast_window_conflict for %s, before any request', async (_label, window) => {
    const error = await wireError(openmeteoGetForecastTool, {
      ...SEATTLE,
      daily_variables: ['temperature_2m_max'],
      ...window,
    } as never);

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: expect.stringContaining('forecast_days/past_days cannot be combined'),
      data: {
        reason: 'forecast_window_conflict',
        recovery: { hint: expect.stringContaining('start_date') },
      },
    });
    expect(mockGetForecast).not.toHaveBeenCalled();
  });

  it.each([
    ['start_date only', { start_date: '2026-12-04' }, 'start_date'],
    ['end_date only', { end_date: '2026-12-07' }, 'end_date'],
  ])('throws date_range_incomplete with %s, before any request', async (_label, dates, named) => {
    const error = await wireError(openmeteoGetForecastTool, {
      ...SEATTLE,
      daily_variables: ['temperature_2m_max'],
      ...dates,
    } as never);

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: expect.stringContaining(`only ${named} was provided`),
      data: {
        reason: 'date_range_incomplete',
        recovery: { hint: expect.stringContaining('forecast_days') },
      },
    });
    expect(mockGetForecast).not.toHaveBeenCalled();
  });

  it('throws date_order_invalid for a reversed pair, before any request', async () => {
    const error = await wireError(openmeteoGetForecastTool, {
      ...SEATTLE,
      start_date: '2026-12-07',
      end_date: '2026-12-04',
      daily_variables: ['temperature_2m_max'],
    });

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: 'end_date (2026-12-04) is before start_date (2026-12-07).',
      data: {
        reason: 'date_order_invalid',
        recovery: { hint: 'Ensure end_date is on or after start_date.' },
      },
    });
    expect(mockGetForecast).not.toHaveBeenCalled();
  });

  it('reports the window conflict, not the pairing or the order, when both windows arrive', async () => {
    for (const dates of [
      { start_date: '2026-12-04' },
      { start_date: '2026-12-07', end_date: '2026-12-04' },
    ]) {
      const error = await wireError(openmeteoGetForecastTool, {
        ...SEATTLE,
        forecast_days: 7,
        daily_variables: ['temperature_2m_max'],
        ...dates,
      } as never);
      expect(error.data?.reason).toBe('forecast_window_conflict');
    }
    expect(mockGetForecast).not.toHaveBeenCalled();
  });

  it('names a shorter date range among the narrowing levers when upstream refuses the volume', async () => {
    mockGetForecast.mockResolvedValue({
      ...MOCK_RESPONSE,
      error: true,
      reason: TOO_MUCH_DATA_REASON,
    });
    const error = await wireError(openmeteoGetForecastTool, {
      ...SEATTLE,
      ...RANGE,
      hourly_variables: ['temperature_2m'],
    });

    expect(error.data?.reason).toBe('request_too_large');
    expect(error.message).toContain('a shorter start_date–end_date range');
    expect(error.data?.recovery?.hint).toContain('a shorter start_date–end_date range');
  });

  it('spills a wide date range to DataCanvas like a wide past_days window', async () => {
    const time = hourlyTimes(2616, '2026-08-29T00:00');
    mockGetForecast.mockResolvedValue({ ...MOCK_RESPONSE, hourly: wideHourlyBlock(time) });
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: time.length, tableName: 'spilled_fc108' },
      previewRows: [],
    });
    mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-fc-108' }) };

    const ctx = createMockContext({ errors: openmeteoGetForecastTool.errors });
    const result = await openmeteoGetForecastTool.handler(
      openmeteoGetForecastTool.input.parse({
        ...SEATTLE,
        start_date: '2026-08-29',
        end_date: '2026-12-15',
        hourly_variables: ['temperature_2m', 'precipitation'],
      }),
      ctx,
    );

    expect(result).toMatchObject({
      truncated: true,
      canvas_id: 'canvas-fc-108',
      table_name: 'spilled_fc108',
      record_count: 2616,
    });
    expect(String(getEnrichment(ctx).notice)).toContain('spilled_fc108');
  });

  it('names the range, not past_days / forecast_days, as the lever of a canvas-less range preview', async () => {
    const time = hourlyTimes(2616, '2026-08-29T00:00');
    mockGetForecast.mockResolvedValue({ ...MOCK_RESPONSE, hourly: wideHourlyBlock(time) });
    mockCanvasInstance = undefined; // CANVAS_PROVIDER_TYPE=none

    const result = await runToolContract(openmeteoGetForecastTool, {
      ...SEATTLE,
      start_date: '2026-08-29',
      end_date: '2026-12-15',
      hourly_variables: ['temperature_2m', 'precipitation'],
    });

    expectNoCanvasDisclosureOnce(result, 'a shorter start_date–end_date range');
    const notice = (result.structuredContent as { notice?: string }).notice ?? '';
    expect(notice).not.toContain('past_days');
    expect(firstText(result.content)).not.toContain('fewer past_days');
  });

  it('echoes the range on both surfaces, and a call without one carries neither key', async () => {
    mockGetForecast.mockResolvedValue(RANGE_RESPONSE);
    const ranged = await runToolContract(openmeteoGetForecastTool, {
      ...SEATTLE,
      ...RANGE,
      daily_variables: ['temperature_2m_max'],
    });
    expect(ranged.structuredContent).toMatchObject(RANGE);
    expect(firstText(ranged.content)).toContain('**Date range:** 2026-12-04 to 2026-12-07');

    mockGetForecast.mockResolvedValue(MOCK_RESPONSE);
    const windowed = await runToolContract(openmeteoGetForecastTool, {
      ...SEATTLE,
      hourly_variables: ['temperature_2m'],
    });
    // Serialized, as the wire carries it: an undefined value leaves no key behind.
    const wire = JSON.parse(JSON.stringify(windowed.structuredContent)) as Record<string, unknown>;
    expect(wire).not.toHaveProperty('start_date');
    expect(wire).not.toHaveProperty('end_date');
    expect(firstText(windowed.content)).not.toContain('Date range');
  });

  // --- days, Open-Meteo-adjacent shorthand for forecast_days -----------------

  it('sends days as forecast_days', async () => {
    mockGetForecast.mockResolvedValue(MOCK_RESPONSE);
    const result = await runToolContract(openmeteoGetForecastTool, {
      ...SEATTLE,
      days: 3,
      hourly_variables: ['temperature_2m'],
    } as never);

    expect(result.isError).toBeFalsy();
    expect(sentParams()).toMatchObject({ forecast_days: 3, past_days: 0 });
  });

  it('rejects days sent beside forecast_days as an alias of it', async () => {
    const error = await wireError(openmeteoGetForecastTool, {
      ...SEATTLE,
      days: 3,
      forecast_days: 5,
      hourly_variables: ['temperature_2m'],
    } as never);

    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.data?.recovery?.hint).toBe(
      'days is an alias of forecast_days; send one of them, not both.',
    );
    expect(mockGetForecast).not.toHaveBeenCalled();
  });

  it('treats days beside a date range as the forecast_days conflict it stands for', async () => {
    const error = await wireError(openmeteoGetForecastTool, {
      ...SEATTLE,
      ...RANGE,
      days: 3,
      daily_variables: ['temperature_2m_max'],
    } as never);

    expect(error.data?.reason).toBe('forecast_window_conflict');
    expect(mockGetForecast).not.toHaveBeenCalled();
  });
});

/*
 * Wiring only: the conversion's value table (both DST directions, the repeated hour,
 * GMT, zones the runtime cannot resolve, sub-minute offsets, the lookup bound) lives in
 * tests/tools/instant-offsets.test.ts, and the notice's in tests/tools/response-notice.test.ts.
 */
describe('openmeteoGetForecastTool offset-suffixed instants (#109)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCanvasInstance = undefined;
    mockSpillover.mockResolvedValue({ spilled: false, previewRows: [] });
  });

  const SEATTLE = { latitude: 47.6062, longitude: -122.3321, timezone: 'America/Los_Angeles' };

  /**
   * Live capture, Seattle past_days 31 + forecast_days 2, answered on 2026-11-29 (PST):
   * upstream labels every time at the request-time offset, −28800, so the rows around the
   * 2026-11-01 fall-back change carry no repeated hour. Sliced to the change.
   */
  const FALL_BACK = {
    latitude: 47.595562,
    longitude: -122.32443,
    generationtime_ms: 0.96,
    utc_offset_seconds: -28800,
    timezone: 'America/Los_Angeles',
    timezone_abbreviation: 'GMT-8',
    elevation: 59,
    current_units: { time: 'iso8601', interval: 'seconds', temperature_2m: '°C' },
    current: { time: '2026-11-29T21:00', interval: 900, temperature_2m: 7.8 },
    hourly_units: { time: 'iso8601', temperature_2m: '°C' },
    hourly: {
      time: [
        '2026-10-31T23:00',
        '2026-11-01T00:00',
        '2026-11-01T01:00',
        '2026-11-01T02:00',
        '2026-11-01T03:00',
      ],
      temperature_2m: [4.9, 4.7, 5.7, 5.6, 6.0],
    },
    daily_units: {
      time: 'iso8601',
      sunrise: 'iso8601',
      sunset: 'iso8601',
      temperature_2m_max: '°C',
    },
    daily: {
      time: ['2026-10-29', '2026-10-30', '2026-10-31', '2026-11-01', '2026-11-02'],
      sunrise: [
        '2026-10-29T06:49',
        '2026-10-30T06:50',
        '2026-10-31T06:52',
        '2026-11-01T06:53',
        '2026-11-02T06:55',
      ],
      sunset: [
        '2026-10-29T16:56',
        '2026-10-30T16:54',
        '2026-10-31T16:53',
        '2026-11-01T16:51',
        '2026-11-02T16:50',
      ],
      temperature_2m_max: [12.3, 8.8, 10.7, 9.0, 9.0],
    },
  };

  const FALL_BACK_INPUT = {
    ...SEATTLE,
    current_variables: ['temperature_2m'],
    hourly_variables: ['temperature_2m'],
    daily_variables: ['sunrise', 'sunset', 'temperature_2m_max'],
    past_days: 31,
    forecast_days: 2,
  };

  /** The daily-boundary sentence for FALL_BACK: 10-29 through 11-01 start at PDT, not −08:00. */
  const FALL_BACK_DAILY_NOTICE =
    'Daily values for 4 dates (2026-10-29 to 2026-11-01) are bounded at UTC-08:00, the offset Open-Meteo applied when it answered (utc_offset_seconds -28800), not at the offset those dates observe, so their aggregates do not run midnight to midnight local time. Each timestamp carries the offset of its own instant.';

  interface TimedPayload {
    current: Record<string, unknown>;
    current_units: Record<string, string>;
    daily: Record<string, unknown>[];
    daily_units: Record<string, string>;
    hourly: Record<string, unknown>[];
    hourly_units: Record<string, string>;
    notice?: string;
    truncated: boolean;
    utc_offset_seconds: number;
  }
  const structuredOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    result.structuredContent as unknown as TimedPayload;

  it('renders hourly, current, sunrise, and sunset at the offset each instant observes (step 2)', async () => {
    mockGetForecast.mockResolvedValue(FALL_BACK);

    const result = await runToolContract(openmeteoGetForecastTool, FALL_BACK_INPUT);

    expect(result.isError).toBeFalsy();
    const structured = structuredOf(result);
    // The repeated fall-back hour is two strings; the rows before the change move an hour.
    expect(structured.hourly.map((row) => row.time)).toEqual([
      '2026-11-01T00:00-07:00',
      '2026-11-01T01:00-07:00',
      '2026-11-01T01:00-08:00',
      '2026-11-01T02:00-08:00',
      '2026-11-01T03:00-08:00',
    ]);
    expect(structured.hourly.map((row) => row.temperature_2m)).toEqual(
      FALL_BACK.hourly.temperature_2m,
    );
    // In the request-time season: upstream's wall clock plus the suffix.
    expect(structured.current.time).toBe('2026-11-29T21:00-08:00');
    expect(structured.daily).toEqual([
      {
        time: '2026-10-29',
        sunrise: '2026-10-29T07:49-07:00',
        sunset: '2026-10-29T17:56-07:00',
        temperature_2m_max: 12.3,
      },
      {
        time: '2026-10-30',
        sunrise: '2026-10-30T07:50-07:00',
        sunset: '2026-10-30T17:54-07:00',
        temperature_2m_max: 8.8,
      },
      {
        time: '2026-10-31',
        sunrise: '2026-10-31T07:52-07:00',
        sunset: '2026-10-31T17:53-07:00',
        temperature_2m_max: 10.7,
      },
      {
        time: '2026-11-01',
        sunrise: '2026-11-01T06:53-08:00',
        sunset: '2026-11-01T16:51-08:00',
        temperature_2m_max: 9.0,
      },
      {
        time: '2026-11-02',
        sunrise: '2026-11-02T06:55-08:00',
        sunset: '2026-11-02T16:50-08:00',
        temperature_2m_max: 9.0,
      },
    ]);
    expect(structured.utc_offset_seconds).toBe(-28800);
    expect(structured.hourly_units).toEqual(FALL_BACK.hourly_units);
    expect(structured.daily_units).toEqual(FALL_BACK.daily_units);
    expect(structured.current_units).toEqual(FALL_BACK.current_units);
    expect(structured.notice).toBe(FALL_BACK_DAILY_NOTICE);

    const text = firstText(result.content);
    expect(text).toContain('**2026-11-01T01:00-07:00** — temperature_2m: 4.7');
    expect(text).toContain('**2026-11-01T01:00-08:00** — temperature_2m: 5.7');
    expect(text).toContain('**2026-11-29T21:00-08:00** (interval: 900s) — temperature_2m: 7.8');
    expect(text).toContain(
      '**2026-10-29** — sunrise: 2026-10-29T07:49-07:00 | sunset: 2026-10-29T17:56-07:00 | temperature_2m_max: 12.3',
    );
    expect(text).toContain('**utc_offset_seconds:** -28800');
    expect(renderedText(trailerOf(result))).toBe(FALL_BACK_DAILY_NOTICE);
  });

  it('says nothing about daily boundaries when only sunrise and sunset are requested', async () => {
    const { temperature_2m_max: _max, ...daily } = FALL_BACK.daily;
    const { temperature_2m_max: _unit, ...dailyUnits } = FALL_BACK.daily_units;
    mockGetForecast.mockResolvedValue({
      ...FALL_BACK,
      current: undefined,
      current_units: undefined,
      hourly: undefined,
      hourly_units: undefined,
      daily,
      daily_units: dailyUnits,
    });

    const result = await runToolContract(openmeteoGetForecastTool, {
      ...SEATTLE,
      daily_variables: ['sunrise', 'sunset'],
      past_days: 31,
      forecast_days: 2,
    });

    expect(result.isError).toBeFalsy();
    const structured = structuredOf(result);
    expect(structured.daily[0]?.sunrise).toBe('2026-10-29T07:49-07:00');
    expect(structured).not.toHaveProperty('notice');
  });

  it('reads coverage notices off the converted times, and the daily-boundary sentence after them', async () => {
    mockGetForecast.mockResolvedValue({
      ...FALL_BACK,
      current: undefined,
      current_units: undefined,
      hourly: { ...FALL_BACK.hourly, temperature_2m: [null, 4.7, 5.7, 5.6, null] },
    });

    const result = await runToolContract(openmeteoGetForecastTool, {
      ...FALL_BACK_INPUT,
      current_variables: undefined,
    });

    expect(structuredOf(result).notice).toBe(
      `Partial hourly coverage for temperature_2m: data runs 2026-11-01T01:00-07:00 to 2026-11-01T02:00-08:00, and 2 of 5 rows are null. ${FALL_BACK_DAILY_NOTICE}`,
    );
  });

  it('renders at utc_offset_seconds and says so when the runtime cannot resolve the echoed zone', async () => {
    // Stands in for a zone Open-Meteo accepts and this runtime's Intl rejects (Bun rejects
    // PST8PDT and EST5EDT); a name no runtime resolves keeps the case runtime-independent.
    mockGetForecast.mockResolvedValue({ ...FALL_BACK, timezone: 'Zone/NotInIntl' });

    const result = await runToolContract(openmeteoGetForecastTool, FALL_BACK_INPUT);

    expect(result.isError).toBeFalsy();
    const structured = structuredOf(result);
    expect(structured.hourly.map((row) => row.time)).toEqual(
      FALL_BACK.hourly.time.map((time) => `${time}-08:00`),
    );
    expect(structured.current.time).toBe('2026-11-29T21:00-08:00');
    expect(structured.daily[0]?.sunrise).toBe('2026-10-29T06:49-08:00');
    expect(structured.notice).toBe(
      'This server cannot resolve the time zone Zone/NotInIntl, so per-instant offsets are unavailable and every time in this response is given at UTC-08:00, the offset Open-Meteo applied when it answered (utc_offset_seconds -28800): each timestamp still names the right instant, but on a date that observes another offset its clock time is not local time. A region-based IANA name for the same zone (Continent/City) gets each instant its own offset.',
    );
  });

  /*
   * The service stamps each answer with its Date header; at that instant utc_offset_seconds
   * is the zone's offset by Open-Meteo's own data. FALL_BACK is answered at −08:00, which
   * every runtime gives Seattle in November and none gives it in July: a July stamp is a
   * disagreement this test controls, whatever tz data the runtime carries.
   */
  const NOVEMBER_ANSWER = new Date('2026-11-30T05:00:00Z');
  const JULY_ANSWER = new Date('2026-07-01T19:00:00Z');

  /** What the response says when this server's zone data gives Seattle −07:00 at JULY_ANSWER. */
  const DISAGREEING_ZONE_NOTICE =
    "This server's time-zone data gives America/Los_Angeles UTC-07:00 at the moment Open-Meteo answered, where Open-Meteo applied UTC-08:00 (utc_offset_seconds -28800), so per-instant offsets are not applied and every time in this response is given at UTC-08:00: each timestamp still names the right instant, but on a date that observes another offset its clock time is not local time.";

  it('keeps upstream’s offset on every time, on both surfaces, when this server’s zone data disagrees at the answering instant (F-1)', async () => {
    mockGetForecast.mockResolvedValue({ ...FALL_BACK, answeredAt: JULY_ANSWER });

    const result = await runToolContract(openmeteoGetForecastTool, FALL_BACK_INPUT);

    expect(result.isError).toBeFalsy();
    const structured = structuredOf(result);
    expect(structured.hourly.map((row) => row.time)).toEqual(
      FALL_BACK.hourly.time.map((time) => `${time}-08:00`),
    );
    expect(structured.current.time).toBe('2026-11-29T21:00-08:00');
    expect(structured.daily.map((row) => row.sunrise)).toEqual(
      FALL_BACK.daily.sunrise.map((time) => `${time}-08:00`),
    );
    expect(structured.utc_offset_seconds).toBe(-28800);
    // The daily-boundary sentence reads off the zone data that disagrees, so it stays out.
    expect(structured.notice).toBe(DISAGREEING_ZONE_NOTICE);

    const text = firstText(result.content);
    expect(text).toContain('**2026-11-01T01:00-08:00** — temperature_2m: 5.7');
    expect(text).toContain('**2026-11-29T21:00-08:00** (interval: 900s) — temperature_2m: 7.8');
    expect(text).toContain('sunrise: 2026-10-29T06:49-08:00');
    expect(renderedText(trailerOf(result))).toBe(DISAGREEING_ZONE_NOTICE);
  });

  it('converts per instant exactly as an unstamped answer does when the zone data agrees at the answering instant', async () => {
    mockGetForecast.mockResolvedValue(FALL_BACK);
    const unstamped = await runToolContract(openmeteoGetForecastTool, FALL_BACK_INPUT);
    mockGetForecast.mockResolvedValue({ ...FALL_BACK, answeredAt: NOVEMBER_ANSWER });
    const stamped = await runToolContract(openmeteoGetForecastTool, FALL_BACK_INPUT);

    expect(stamped).toEqual(unstamped);
    expect(structuredOf(stamped).hourly[1]?.time).toBe('2026-11-01T01:00-07:00');
    expect(structuredOf(stamped).notice).toBe(FALL_BACK_DAILY_NOTICE);
  });

  it('skips the check for an answer with no answering instant', async () => {
    // Same off-season fixture as the July case: with nothing to check against, per instant.
    mockGetForecast.mockResolvedValue({ ...FALL_BACK, answeredAt: undefined });

    const result = await runToolContract(openmeteoGetForecastTool, FALL_BACK_INPUT);

    expect(structuredOf(result).hourly[0]?.time).toBe('2026-11-01T00:00-07:00');
    expect(structuredOf(result).notice).toBe(FALL_BACK_DAILY_NOTICE);
  });

  it('keeps Havana at Open-Meteo’s UTC-04:00 whether or not the runtime agrees (live capture, F-1)', async () => {
    // Forecast, America/Havana, forecast_days 1, answered `Date: Mon, 30 Nov 2026 06:49:43 GMT`.
    const answeredAt = new Date('Mon, 30 Nov 2026 06:49:43 GMT');
    const time = fixedOffsetHours(24, '2026-11-30T00:00');
    mockGetForecast.mockResolvedValue({
      latitude: 23.093145,
      longitude: -82.37448,
      generationtime_ms: 0.09,
      utc_offset_seconds: -14400,
      timezone: 'America/Havana',
      timezone_abbreviation: 'GMT-4',
      elevation: 14,
      current_units: { time: 'iso8601', interval: 'seconds', temperature_2m: '°C' },
      current: { time: '2026-11-30T02:45', interval: 900, temperature_2m: 23.1 },
      hourly_units: { time: 'iso8601', temperature_2m: '°C' },
      hourly: { time, temperature_2m: time.map((_, i) => 23 + (i % 7) / 10) },
      daily_units: { time: 'iso8601', sunrise: 'iso8601', temperature_2m_max: '°C' },
      daily: { time: ['2026-11-30'], sunrise: ['2026-11-30T07:53'], temperature_2m_max: [29.5] },
      answeredAt,
    });

    const result = await runToolContract(openmeteoGetForecastTool, {
      latitude: 23.11,
      longitude: -82.37,
      current_variables: ['temperature_2m'],
      hourly_variables: ['temperature_2m'],
      daily_variables: ['sunrise', 'temperature_2m_max'],
      forecast_days: 1,
      timezone: 'America/Havana',
    });

    expect(result.isError).toBeFalsy();
    const structured = structuredOf(result);
    expect(structured.current.time).toBe('2026-11-30T02:45-04:00');
    expect(structured.hourly.map((row) => row.time)).toEqual(time.map((t) => `${t}-04:00`));
    expect(structured.daily[0]?.sunrise).toBe('2026-11-30T07:53-04:00');

    // Node 26.13.1 (tz 2026e) gives Havana UTC-05:00 then; tz 2026f and Open-Meteo, UTC-04:00.
    const runtimeOffset = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Havana',
      timeZoneName: 'longOffset',
    })
      .formatToParts(answeredAt)
      .find((part) => part.type === 'timeZoneName')?.value;
    if (runtimeOffset === 'GMT-04:00') {
      expect(structured).not.toHaveProperty('notice');
    } else {
      expect(structured.notice).toContain(
        `This server's time-zone data gives America/Havana UTC${runtimeOffset?.slice(3)} at the moment Open-Meteo answered, where Open-Meteo applied UTC-04:00 (utc_offset_seconds -14400)`,
      );
    }
  });

  it.each([
    ['canvas enabled', true],
    ['canvas disabled', false],
  ])(
    'stages and previews the converted times on a spilled response — %s',
    async (_label, canvasEnabled) => {
      // past_days 92 + forecast_days 16 from 2026-11-29: 108 days across the fall-back change.
      const time = fixedOffsetHours(2592, '2026-08-29T00:00');
      mockGetForecast.mockResolvedValue({
        ...FALL_BACK,
        current: undefined,
        current_units: undefined,
        hourly: { time, temperature_2m: time.map((_, i) => 10 + (i % 17) / 10) },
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

      const result = await runToolContract(openmeteoGetForecastTool, {
        ...SEATTLE,
        hourly_variables: ['temperature_2m'],
        past_days: 92,
        forecast_days: 16,
      });

      const structured = structuredOf(result);
      expect(structured.truncated).toBe(true);
      expect(structured.utc_offset_seconds).toBe(-28800);
      // Upstream's first label, 2026-08-29T00:00 at −08:00, is 01:00 under PDT.
      expect(structured.hourly[0]?.time).toBe('2026-08-29T01:00-07:00');
      expect(firstText(result.content)).toContain(
        '**2026-08-29T01:00-07:00** — temperature_2m: 10',
      );
      if (!canvasEnabled) return;
      const [{ source }] = mockSpillover.mock.calls[0] as [{ source: Record<string, unknown>[] }];
      const staged = source.map((row) => row.time);
      expect(staged).toHaveLength(2592);
      expect(staged.filter((t) => String(t).startsWith('2026-11-01T01:'))).toEqual([
        '2026-11-01T01:00-07:00',
        '2026-11-01T01:00-08:00',
      ]);
      expect(staged.at(-1)).toBe('2026-12-14T23:00-08:00');
    },
  );

  it('describes the offset-suffixed times and utc_offset_seconds on its schema', () => {
    const { shape } = openmeteoGetForecastTool.output;
    expect(shape.utc_offset_seconds.description).toMatch(/window and each daily row/);
    expect(shape.hourly.description).toContain('"2024-03-10T03:00-07:00"');
    expect(shape.daily.description).toMatch(
      /sunrise, sunset, moonrise, and moonset carry the UTC offset/,
    );
    expect(shape.current.unwrap().shape.time.description).toContain('2026-11-29T14:15-08:00');
    expect(openmeteoGetForecastTool.description).toMatch(/UTC offset that instant observes/);
  });
});

describe('openmeteoGetForecastTool precipitation_hours masking (#117)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCanvasInstance = undefined;
    mockSpillover.mockResolvedValue({ spilled: false, previewRows: [] });
  });

  // Live capture: req14-forecast-hrrr.json (Seattle, ncep_hrrr_conus, 5 days).
  const HRRR_CAPTURE = {
    latitude: 47.621212,
    longitude: -122.33495,
    generationtime_ms: 0.06,
    utc_offset_seconds: 0,
    timezone: 'GMT',
    timezone_abbreviation: 'GMT',
    elevation: 72,
    daily_units: { time: 'iso8601', precipitation_hours: 'h', precipitation_sum: 'mm' },
    daily: {
      time: ['2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19'],
      precipitation_hours: [3, 0, 1, 0, 0],
      precipitation_sum: [4.4, 0, null, null, null],
    },
  };

  it('nulls partial cutoff and past-horizon days while keeping dry days at 0 and stripping added precipitation_sum', async () => {
    mockGetForecast.mockResolvedValue(HRRR_CAPTURE);

    const result = await runToolContract(openmeteoGetForecastTool, {
      latitude: 47.61,
      longitude: -122.33,
      timezone: 'GMT',
      forecast_days: 5,
      models: ['ncep_hrrr_conus'],
      daily_variables: ['precipitation_hours'],
    });

    expect(mockGetForecast).toHaveBeenCalledTimes(1);
    const [, , params] = mockGetForecast.mock.calls[0] as [number, number, { daily?: string[] }];
    expect(params.daily).toEqual(['precipitation_hours', 'precipitation_sum']);

    const structured = result.structuredContent as unknown as {
      daily: Record<string, unknown>[];
      daily_units: Record<string, string>;
      notice?: string;
    };
    expect(structured.daily).toEqual([
      { time: '2026-12-15', precipitation_hours: 3 },
      { time: '2026-12-16', precipitation_hours: 0 },
      { time: '2026-12-17', precipitation_hours: null },
      { time: '2026-12-18', precipitation_hours: null },
      { time: '2026-12-19', precipitation_hours: null },
    ]);
    expect(structured.daily_units).toEqual({ time: 'iso8601', precipitation_hours: 'h' });
    expect(structured.notice).toContain(
      'Partial daily coverage for precipitation_hours: data runs 2026-12-15 to 2026-12-16, and 3 of 5 rows are null.',
    );
    expect(renderedText(trailerOf(result))).toBe(structured.notice);
    expect(firstText(result.content)).not.toContain('precipitation_sum');
  });

  it('retains caller-requested precipitation_sum alongside masked precipitation_hours in one request', async () => {
    mockGetForecast.mockResolvedValue(HRRR_CAPTURE);

    const result = await runToolContract(openmeteoGetForecastTool, {
      latitude: 47.61,
      longitude: -122.33,
      timezone: 'GMT',
      forecast_days: 5,
      models: ['ncep_hrrr_conus'],
      daily_variables: ['precipitation_hours', 'precipitation_sum'],
    });

    expect(mockGetForecast).toHaveBeenCalledTimes(1);
    const [, , params] = mockGetForecast.mock.calls[0] as [number, number, { daily?: string[] }];
    expect(params.daily).toEqual(['precipitation_hours', 'precipitation_sum']);

    const structured = result.structuredContent as unknown as {
      daily: Record<string, unknown>[];
      daily_units: Record<string, string>;
    };
    expect(structured.daily).toEqual([
      { time: '2026-12-15', precipitation_hours: 3, precipitation_sum: 4.4 },
      { time: '2026-12-16', precipitation_hours: 0, precipitation_sum: 0 },
      { time: '2026-12-17', precipitation_hours: null, precipitation_sum: null },
      { time: '2026-12-18', precipitation_hours: null, precipitation_sum: null },
      { time: '2026-12-19', precipitation_hours: null, precipitation_sum: null },
    ]);
    expect(structured.daily_units).toEqual({
      time: 'iso8601',
      precipitation_hours: 'h',
      precipitation_sum: 'mm',
    });
  });

  it('stages masked precipitation_hours nulls onto the canvas without leaking internally added precipitation_sum', async () => {
    const hourlyTime = hourlyTimes(2592, '2026-08-29T00:00');
    mockGetForecast.mockResolvedValue({
      ...HRRR_CAPTURE,
      hourly_units: { time: 'iso8601', temperature_2m: '°C' },
      hourly: { time: hourlyTime, temperature_2m: hourlyTime.map(() => 10) },
    });
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: hourlyTime.length + 5, tableName: 'spilled_forecast_precip' },
      previewRows: [],
    });
    mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-fc-precip' }) };

    const result = await runToolContract(openmeteoGetForecastTool, {
      latitude: 47.61,
      longitude: -122.33,
      timezone: 'GMT',
      past_days: 92,
      forecast_days: 5,
      models: ['ncep_hrrr_conus'],
      hourly_variables: ['temperature_2m'],
      daily_variables: ['precipitation_hours'],
    });

    const structured = result.structuredContent as unknown as {
      daily_units: Record<string, string>;
      truncated: boolean;
    };
    expect(structured.truncated).toBe(true);
    expect(structured.daily_units).toEqual({ time: 'iso8601', precipitation_hours: 'h' });
    const [{ source }] = mockSpillover.mock.calls[0] as [{ source: Record<string, unknown>[] }];
    const dailyStaged = source.slice(-5);
    expect(dailyStaged).toEqual([
      { time: '2026-12-15', precipitation_hours: 3 },
      { time: '2026-12-16', precipitation_hours: 0 },
      { time: '2026-12-17', precipitation_hours: null },
      { time: '2026-12-18', precipitation_hours: null },
      { time: '2026-12-19', precipitation_hours: null },
    ]);
    expect(source.every((row) => !('precipitation_sum' in row))).toBe(true);
  });
});

describe('openmeteoGetForecastTool evapotranspiration masking (#143)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCanvasInstance = undefined;
    mockSpillover.mockResolvedValue({ spilled: false, previewRows: [] });
  });

  const KANSAS = {
    latitude: 39.01056,
    longitude: -95.006645,
    generationtime_ms: 0.07,
    utc_offset_seconds: 0,
    timezone: 'GMT',
    timezone_abbreviation: 'GMT',
    elevation: 241,
  };
  const CALL = { latitude: 39, longitude: -95, timezone: 'GMT' } as const;

  /** The variable lists the one upstream request carried. */
  const sentLists = () => {
    expect(mockGetForecast).toHaveBeenCalledTimes(1);
    const [, , params] = mockGetForecast.mock.calls[0] as [
      number,
      number,
      { current?: string[]; hourly?: string[] },
    ];
    return { current: params.current, hourly: params.hourly };
  };

  it('masks best_match hourly and current values against a flux the caller never sees', async () => {
    // Live captures at 39, -95: best_match hours 1–6 of 2026-12-28, and current on 2026-12-27.
    mockGetForecast.mockResolvedValue({
      ...KANSAS,
      current_units: {
        time: 'iso8601',
        interval: 'seconds',
        evapotranspiration: 'mm',
        latent_heat_flux: 'W/m²',
      },
      current: {
        time: '2026-12-27T17:15',
        interval: 900,
        evapotranspiration: 0,
        latent_heat_flux: 83.3,
      },
      hourly_units: { time: 'iso8601', evapotranspiration: 'mm', latent_heat_flux: 'W/m²' },
      hourly: {
        time: hourlyTimes(6, '2026-12-28T01:00Z'),
        evapotranspiration: [0.01, 0.01, 0, 0, 0, 0],
        latent_heat_flux: [-6.9, -6.9, 0, 0, 0, 6.9],
      },
    });

    const result = await runToolContract(openmeteoGetForecastTool, {
      ...CALL,
      hourly_variables: ['evapotranspiration'],
      current_variables: ['evapotranspiration'],
      forecast_days: 1,
    });

    expect(sentLists()).toEqual({
      current: ['evapotranspiration', 'latent_heat_flux'],
      hourly: ['evapotranspiration', 'latent_heat_flux'],
    });
    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured.hourly).toEqual([
      { time: '2026-12-28T01:00+00:00', evapotranspiration: 0.01 },
      { time: '2026-12-28T02:00+00:00', evapotranspiration: 0.01 },
      { time: '2026-12-28T03:00+00:00', evapotranspiration: 0 },
      { time: '2026-12-28T04:00+00:00', evapotranspiration: 0 },
      { time: '2026-12-28T05:00+00:00', evapotranspiration: 0 },
      { time: '2026-12-28T06:00+00:00', evapotranspiration: null },
    ]);
    expect(structured.hourly_units).toEqual({ time: 'iso8601', evapotranspiration: 'mm' });
    expect(structured.current).toEqual({
      time: '2026-12-27T17:15+00:00',
      interval: 900,
      evapotranspiration: null,
    });
    expect(structured.current_units).toEqual({
      time: 'iso8601',
      interval: 'seconds',
      evapotranspiration: 'mm',
    });
    // The whole notice: no sentence puts the nulls on coverage.
    expect(structured.notice).toBe(
      '1 of 6 hourly evapotranspiration values and the current one are withheld as null: Open-Meteo computes them from latent_heat_flux as if negative meant evaporation, and NCEP models, which best_match mixes in without saying where, send the opposite sign, so their evaporation comes back as 0 and their condensation as evaporation. Values above 0 left in the same columns can be that condensation. Read latent_heat_flux from ncep_gfs_seamless instead (the raw flux, where positive is evaporation and 1 W/m² is 0.00144 mm an hour), evapotranspiration from dwd_icon_seamless (about 7 days ahead), or et0_fao_evapotranspiration (for a reference grass surface).',
    );
    expect(renderedText(trailerOf(result))).toBe(structured.notice);
    const text = firstText(result.content);
    expect(text).toContain(
      '**2026-12-27T17:15+00:00** (interval: 900s) — evapotranspiration: null',
    );
    expect(text).toContain('**2026-12-28T06:00+00:00** — evapotranspiration: null');
    expect(text).not.toContain('latent_heat_flux');
  });

  it('keeps a requested flux and sends nothing extra, per list', async () => {
    mockGetForecast.mockResolvedValue({
      ...KANSAS,
      current_units: {
        time: 'iso8601',
        interval: 'seconds',
        evapotranspiration: 'mm',
        latent_heat_flux: 'W/m²',
      },
      current: {
        time: '2026-12-27T17:15',
        interval: 900,
        evapotranspiration: 0,
        latent_heat_flux: 83.3,
      },
      hourly_units: { time: 'iso8601', evapotranspiration: 'mm', latent_heat_flux: 'W/m²' },
      hourly: {
        time: hourlyTimes(3, '2026-12-28T02:00Z'),
        evapotranspiration: [0.01, 0, 0],
        latent_heat_flux: [-6.9, 0, 48.6],
      },
    });

    const result = await runToolContract(openmeteoGetForecastTool, {
      ...CALL,
      models: ['ncep_gfs_seamless'],
      hourly_variables: ['latent_heat_flux', 'evapotranspiration'],
      current_variables: ['evapotranspiration'],
      forecast_days: 1,
    });

    expect(sentLists()).toEqual({
      current: ['evapotranspiration', 'latent_heat_flux'],
      hourly: ['latent_heat_flux', 'evapotranspiration'],
    });
    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured.hourly).toEqual([
      { time: '2026-12-28T02:00+00:00', evapotranspiration: null, latent_heat_flux: -6.9 },
      { time: '2026-12-28T03:00+00:00', evapotranspiration: 0, latent_heat_flux: 0 },
      { time: '2026-12-28T04:00+00:00', evapotranspiration: null, latent_heat_flux: 48.6 },
    ]);
    expect(structured.hourly_units).toEqual({
      time: 'iso8601',
      evapotranspiration: 'mm',
      latent_heat_flux: 'W/m²',
    });
    expect(structured.current).not.toHaveProperty('latent_heat_flux');
    expect(structured.current_units).not.toHaveProperty('latent_heat_flux');
    expect(structured.notice).toMatch(
      /^2 of 3 hourly evapotranspiration values and the current one are withheld as null: /,
    );
  });

  it('reads _previous_day0 in inches and keeps the caller’s latent_heat_flux_previous_day1', async () => {
    // Previous Runs shape at 39, -95: lead day 0 comes back under the plain name.
    mockGetForecast.mockResolvedValue({
      ...KANSAS,
      hourly_units: {
        time: 'iso8601',
        evapotranspiration: 'inch',
        latent_heat_flux_previous_day1: 'W/m²',
        latent_heat_flux: 'W/m²',
      },
      hourly: {
        time: hourlyTimes(3, '2026-12-27T15:00Z'),
        evapotranspiration: [0, 0, 0],
        latent_heat_flux_previous_day1: [null, null, null],
        latent_heat_flux: [0, 48.6, 83.3],
      },
    });

    const result = await runToolContract(openmeteoGetForecastTool, {
      ...CALL,
      hourly_variables: ['evapotranspiration_previous_day0', 'latent_heat_flux_previous_day1'],
      precipitation_unit: 'inch',
      forecast_days: 1,
    });

    expect(sentLists().hourly).toEqual([
      'evapotranspiration_previous_day0',
      'latent_heat_flux_previous_day1',
      'latent_heat_flux',
    ]);
    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured.hourly).toEqual([
      {
        time: '2026-12-27T15:00+00:00',
        evapotranspiration: 0,
        latent_heat_flux_previous_day1: null,
      },
      {
        time: '2026-12-27T16:00+00:00',
        evapotranspiration: null,
        latent_heat_flux_previous_day1: null,
      },
      {
        time: '2026-12-27T17:00+00:00',
        evapotranspiration: null,
        latent_heat_flux_previous_day1: null,
      },
    ]);
    expect(structured.hourly_units).toEqual({
      time: 'iso8601',
      evapotranspiration: 'inch',
      latent_heat_flux_previous_day1: 'W/m²',
    });
    expect(structured.notice).toContain(
      '2 of 3 hourly evapotranspiration values are withheld as null: ',
    );
  });

  it('never sends the caller to a model for values it withholds', async () => {
    // Past ICON's horizon only GFS has values, and its evapotranspiration has the wrong sign.
    mockGetForecast.mockResolvedValue({
      ...KANSAS,
      hourly_units: {
        time: 'iso8601',
        evapotranspiration_dwd_icon_seamless: 'mm',
        temperature_2m_dwd_icon_seamless: '°C',
        latent_heat_flux_dwd_icon_seamless: 'W/m²',
        evapotranspiration_ncep_gfs_seamless: 'mm',
        temperature_2m_ncep_gfs_seamless: '°C',
        latent_heat_flux_ncep_gfs_seamless: 'W/m²',
      },
      hourly: {
        time: hourlyTimes(3, '2027-01-05T15:00Z'),
        evapotranspiration_dwd_icon_seamless: [null, null, null],
        temperature_2m_dwd_icon_seamless: [null, null, null],
        latent_heat_flux_dwd_icon_seamless: [null, null, null],
        evapotranspiration_ncep_gfs_seamless: [0, 0, 0],
        temperature_2m_ncep_gfs_seamless: [3.1, 4.2, 4.4],
        latent_heat_flux_ncep_gfs_seamless: [6.9, 48.6, 83.3],
      },
    });

    const result = await runToolContract(openmeteoGetForecastTool, {
      ...CALL,
      hourly_variables: ['evapotranspiration', 'temperature_2m'],
      models: ['dwd_icon_seamless', 'ncep_gfs_seamless'],
      start_date: '2027-01-05',
      end_date: '2027-01-05',
    });

    const { notice } = result.structuredContent as unknown as { notice: string };
    expect(notice).toContain(
      'dwd_icon_seamless returned no hourly data for evapotranspiration_dwd_icon_seamless — all 3 values are null, while ncep_gfs_seamless returned values for the same variable. dwd_icon_seamless returned no hourly data for temperature_2m_dwd_icon_seamless — all 3 values are null, while ncep_gfs_seamless returned values for the same variable. Read it from ncep_gfs_seamless. 3 of 3 hourly evapotranspiration values from ncep_gfs_seamless are withheld as null: ',
    );
  });

  it('reports a 0 beside a null flux as missing data', async () => {
    mockGetForecast.mockResolvedValue({
      ...KANSAS,
      current_units: {
        time: 'iso8601',
        interval: 'seconds',
        evapotranspiration: 'mm',
        latent_heat_flux: 'W/m²',
      },
      current: {
        time: '2026-12-27T17:15',
        interval: 900,
        evapotranspiration: 0,
        latent_heat_flux: null,
      },
    });

    const result = await runToolContract(openmeteoGetForecastTool, {
      ...CALL,
      current_variables: ['evapotranspiration'],
    });

    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured.current).toHaveProperty('evapotranspiration', null);
    expect(structured.notice).toBe(
      'No current value for evapotranspiration — the value is null even though the unit is real, so it has no coverage at this location and time rather than the name being unserved.',
    );
  });

  it('stages masked rows without the added flux and says why the preview starts late', async () => {
    const time = hourlyTimes(2592, '2026-09-25T00:00Z');
    mockGetForecast.mockResolvedValue({
      ...KANSAS,
      hourly_units: { time: 'iso8601', evapotranspiration: 'mm', latent_heat_flux: 'W/m²' },
      hourly: {
        time,
        evapotranspiration: time.map(() => 0),
        latent_heat_flux: time.map((_, row) => (row < 30 ? 48.6 : 0)),
      },
    });
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: time.length, tableName: 'spilled_forecast_et' },
      previewRows: [],
    });
    mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-fc-et' }) };

    const result = await runToolContract(openmeteoGetForecastTool, {
      ...CALL,
      past_days: 92,
      forecast_days: 16,
      hourly_variables: ['evapotranspiration'],
    });

    const structured = result.structuredContent as unknown as {
      hourly: Record<string, unknown>[];
      hourly_units: Record<string, string>;
      notice: string;
      truncated: boolean;
    };
    expect(structured.truncated).toBe(true);
    expect(structured.hourly_units).toEqual({ time: 'iso8601', evapotranspiration: 'mm' });
    const [{ schema, source }] = mockSpillover.mock.calls[0] as [
      { schema: { name: string }[]; source: Record<string, unknown>[] },
    ];
    expect(schema.map(({ name }) => name)).toEqual(['time', 'evapotranspiration']);
    expect(source).toHaveLength(2592);
    expect(source.every((row) => !('latent_heat_flux' in row))).toBe(true);
    expect(source.filter((row) => row.evapotranspiration === null)).toHaveLength(30);

    expect(structured.hourly[0]).toEqual({
      time: '2026-09-26T06:00+00:00',
      evapotranspiration: 0,
    });
    expect(structured.notice).toContain(
      '30 of 2592 hourly evapotranspiration values are withheld as null: ',
    );
    expect(structured.notice).toContain(
      'The hourly preview starts at 2026-09-26T06:00+00:00: the 30 rows before it hold no model value once evapotranspiration is withheld.',
    );
    expect(structured.notice).not.toContain('model data');
  });

  it('says why the preview starts late with no canvas too, inside the inline ceiling', async () => {
    const time = hourlyTimes(2592, '2026-09-25T00:00Z');
    mockGetForecast.mockResolvedValue({
      ...KANSAS,
      hourly_units: { time: 'iso8601', evapotranspiration: 'mm', latent_heat_flux: 'W/m²' },
      hourly: {
        time,
        evapotranspiration: time.map(() => 0),
        latent_heat_flux: time.map((_, row) => (row < 30 ? 48.6 : 0)),
      },
    });

    const ctx = createMockContext({ errors: openmeteoGetForecastTool.errors });
    const result = await openmeteoGetForecastTool.handler(
      openmeteoGetForecastTool.input.parse({
        ...CALL,
        past_days: 92,
        forecast_days: 16,
        hourly_variables: ['evapotranspiration'],
      }),
      ctx,
    );

    expect(result.truncated).toBe(true);
    expect(result.canvas_id).toBeUndefined();
    expect(result.hourly?.[0]).toEqual({
      time: '2026-09-26T06:00+00:00',
      evapotranspiration: 0,
    });
    expect(getEnrichment(ctx).notice).toContain(
      'The hourly preview starts at 2026-09-26T06:00+00:00: the 30 rows before it hold no model value once evapotranspiration is withheld.',
    );
    expect(structuredSize(result, ctx)).toBeLessThanOrEqual(INLINE_CHARS);
  });

  it('describes the withheld values on the notice field', () => {
    expect(openmeteoGetForecastTool.enrichment?.notice.description).toContain(
      'evapotranspiration values withheld as null because Open-Meteo reads NCEP models’ latent heat flux (best_match’s included) with the wrong sign, with how many and what to read instead',
    );
  });

  // --- #151: NCEP current condensation & condensation-only columns -----------

  it('nulls current NCEP condensation when hourly in the same call proves reversed sign (#151)', async () => {
    // Live capture: issue-151/captures/p1-yellowstone-gfs.json (44.5, -110.6, 2026-12-29T14:00Z).
    mockGetForecast.mockResolvedValue({
      latitude: 44.50871,
      longitude: -110.60442,
      generationtime_ms: 0.16,
      utc_offset_seconds: 0,
      timezone: 'GMT',
      timezone_abbreviation: 'GMT',
      elevation: 2560,
      current_units: {
        time: 'iso8601',
        interval: 'seconds',
        evapotranspiration: 'mm',
        latent_heat_flux: 'W/m²',
      },
      current: {
        time: '2026-12-29T14:00',
        interval: 900,
        evapotranspiration: 0.02,
        latent_heat_flux: -13.9,
      },
      hourly_units: { time: 'iso8601', evapotranspiration: 'mm', latent_heat_flux: 'W/m²' },
      hourly: {
        time: hourlyTimes(24, '2026-12-29T00:00Z'),
        evapotranspiration: [
          0, 0, 0, 0, 0.01, 0.01, 0.01, 0.01, 0, 0.01, 0.01, 0.01, 0, 0.01, 0.02, 0, 0, 0, 0, 0, 0,
          0, 0, 0,
        ],
        latent_heat_flux: [
          0, 0, 0, 0, -6.9, -6.9, -6.9, -6.9, 0, -6.9, -6.9, -6.9, 0, -6.9, -13.9, 0, 6.9, 20.8,
          48.6, 76.4, 83.3, 69.4, 48.6, 20.8,
        ],
      },
    });

    const result = await runToolContract(openmeteoGetForecastTool, {
      latitude: 44.5,
      longitude: -110.6,
      models: ['ncep_gfs_seamless'],
      current_variables: ['evapotranspiration'],
      hourly_variables: ['evapotranspiration'],
      forecast_days: 1,
      timezone: 'GMT',
    });

    const structured = result.structuredContent as unknown as {
      current: Record<string, unknown>;
      hourly: Record<string, unknown>[];
      notice: string;
    };
    expect(structured.current).toEqual({
      time: '2026-12-29T14:00+00:00',
      interval: 900,
      evapotranspiration: null,
    });
    expect(structured.hourly[14]).toEqual({
      time: '2026-12-29T14:00+00:00',
      evapotranspiration: null,
    });
    expect(structured.notice).toBe(
      '17 of 24 hourly evapotranspiration values and the current one are withheld as null: Open-Meteo computes them from latent_heat_flux as if negative meant evaporation, and NCEP models send the opposite sign, so their evaporation comes back as 0 and their condensation as evaporation. Read latent_heat_flux instead (the raw flux: on NCEP models positive is evaporation, and 1 W/m² is 0.00144 mm an hour), evapotranspiration from dwd_icon_seamless (about 7 days ahead), or et0_fao_evapotranspiration (for a reference grass surface).',
    );
    expect(structured.notice).not.toMatch(/No current value|coverage/);
    expect(renderedText(trailerOf(result))).toBe(structured.notice);
    const text = firstText(result.content);
    expect(text).toContain(
      '**2026-12-29T14:00+00:00** (interval: 900s) — evapotranspiration: null',
    );
    expect(text).not.toContain('latent_heat_flux');
  });

  it('keeps standalone current NCEP condensation non-null with a notice and zero extra requests (#151)', async () => {
    mockGetForecast.mockResolvedValue({
      latitude: 44.50871,
      longitude: -110.60442,
      generationtime_ms: 0.16,
      utc_offset_seconds: 0,
      timezone: 'GMT',
      timezone_abbreviation: 'GMT',
      elevation: 2560,
      current_units: {
        time: 'iso8601',
        interval: 'seconds',
        evapotranspiration: 'mm',
        latent_heat_flux: 'W/m²',
      },
      current: {
        time: '2026-12-29T14:00',
        interval: 900,
        evapotranspiration: 0.02,
        latent_heat_flux: -13.9,
      },
    });

    const result = await runToolContract(openmeteoGetForecastTool, {
      latitude: 44.5,
      longitude: -110.6,
      models: ['ncep_gfs_seamless'],
      current_variables: ['evapotranspiration'],
      timezone: 'GMT',
    });

    expect(sentLists()).toEqual({
      current: ['evapotranspiration', 'latent_heat_flux'],
      hourly: undefined,
    });
    const structured = result.structuredContent as unknown as {
      current: Record<string, unknown>;
      notice: string;
    };
    expect(structured.current).toEqual({
      time: '2026-12-29T14:00+00:00',
      interval: 900,
      evapotranspiration: 0.02,
    });
    expect(structured.notice).toBe(
      'The current evapotranspiration value is left in place but can be condensation rather than evaporation: Open-Meteo computes it from latent_heat_flux as if negative meant evaporation, and NCEP models send the opposite sign, so their evaporation comes back as 0 and their condensation as evaporation. Read latent_heat_flux instead (the raw flux: on NCEP models positive is evaporation, and 1 W/m² is 0.00144 mm an hour), evapotranspiration from dwd_icon_seamless (about 7 days ahead), or et0_fao_evapotranspiration (for a reference grass surface).',
    );
    expect(renderedText(trailerOf(result))).toBe(structured.notice);
    expect(firstText(result.content)).toContain(
      '**2026-12-29T14:00+00:00** (interval: 900s) — evapotranspiration: 0.02',
    );
  });

  it('nulls plain current NCEP condensation using repeated-model suffixed hourly flux (#151)', async () => {
    mockGetForecast.mockResolvedValue({
      latitude: 44.50871,
      longitude: -110.60442,
      generationtime_ms: 0.16,
      utc_offset_seconds: 0,
      timezone: 'GMT',
      timezone_abbreviation: 'GMT',
      elevation: 2560,
      current_units: {
        time: 'iso8601',
        interval: 'seconds',
        evapotranspiration: 'mm',
        latent_heat_flux: 'W/m²',
      },
      current: {
        time: '2026-12-29T14:00',
        interval: 900,
        evapotranspiration: 0.02,
        latent_heat_flux: -13.9,
      },
      hourly_units: {
        time: 'iso8601',
        evapotranspiration_ncep_gfs_seamless: 'mm',
        latent_heat_flux_ncep_gfs_seamless: 'W/m²',
      },
      hourly: {
        time: hourlyTimes(3, '2026-12-29T14:00Z'),
        evapotranspiration_ncep_gfs_seamless: [0.02, 0, 0],
        latent_heat_flux_ncep_gfs_seamless: [-13.9, 0, 48.6],
      },
    });

    const result = await runToolContract(openmeteoGetForecastTool, {
      latitude: 44.5,
      longitude: -110.6,
      models: ['ncep_gfs_seamless', 'ncep_gfs_seamless'],
      current_variables: ['evapotranspiration'],
      hourly_variables: ['evapotranspiration'],
      forecast_days: 1,
      timezone: 'GMT',
    });

    const structured = result.structuredContent as unknown as {
      current: Record<string, unknown>;
      notice: string;
    };
    expect(structured.current).toEqual({
      time: '2026-12-29T14:00+00:00',
      interval: 900,
      evapotranspiration: null,
    });
    expect(structured.notice).toMatch(
      /^2 of 3 hourly evapotranspiration values and the current one are withheld as null: /,
    );
    expect(structured.notice).not.toMatch(/No current value|coverage/);
  });

  it('leaves ICON and right-sign best_match untouched with no notice (#151)', async () => {
    // Live capture: issue-151/captures/p4-yellowstone-icon.json (dwd_icon_seamless).
    const iconEnvelope = {
      latitude: 44.53153,
      longitude: -110.62148,
      generationtime_ms: 0.12,
      utc_offset_seconds: 0,
      timezone: 'GMT',
      timezone_abbreviation: 'GMT',
      elevation: 2560,
      current_units: {
        time: 'iso8601',
        interval: 'seconds',
        evapotranspiration: 'mm',
        latent_heat_flux: 'W/m²',
      },
      current: {
        time: '2026-12-29T17:00',
        interval: 900,
        evapotranspiration: 0.01,
        latent_heat_flux: -6.9,
      },
      hourly_units: { time: 'iso8601', evapotranspiration: 'mm', latent_heat_flux: 'W/m²' },
      hourly: {
        time: hourlyTimes(4, '2026-12-29T17:00Z'),
        evapotranspiration: [0.01, 0.03, 0.08, 0.05],
        latent_heat_flux: [-6.9, -20.8, -55.6, -34.7],
      },
    };
    mockGetForecast.mockResolvedValue(iconEnvelope);
    const iconResult = await runToolContract(openmeteoGetForecastTool, {
      latitude: 44.5,
      longitude: -110.6,
      models: ['dwd_icon_seamless'],
      current_variables: ['evapotranspiration'],
      hourly_variables: ['evapotranspiration'],
      forecast_days: 1,
      timezone: 'GMT',
    });
    expect(iconResult.structuredContent).not.toHaveProperty('notice');
    expect((iconResult.structuredContent as { current: unknown }).current).toEqual({
      time: '2026-12-29T17:00+00:00',
      interval: 900,
      evapotranspiration: 0.01,
    });

    // best_match with count === 0 (pure ICON rows) must stay completely quiet too.
    mockGetForecast.mockResolvedValue(iconEnvelope);
    const blendResult = await runToolContract(openmeteoGetForecastTool, {
      latitude: 48.1,
      longitude: 11.6,
      current_variables: ['evapotranspiration'],
      hourly_variables: ['evapotranspiration'],
      forecast_days: 1,
      timezone: 'GMT',
    });
    expect(blendResult.structuredContent).not.toHaveProperty('notice');
  });
});

describe('openmeteoGetForecastTool Previous Runs API (#130)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCanvasInstance = undefined;
    mockSpillover.mockResolvedValue({ spilled: false, previewRows: [] });
  });

  // Live capture: issue-130/captures/01-exact-with-daily-current.txt
  const COMBINED_CAPTURE = {
    latitude: 47.5,
    longitude: -122.25,
    generationtime_ms: 0.29,
    utc_offset_seconds: 0,
    timezone: 'GMT',
    timezone_abbreviation: 'GMT',
    elevation: 72.0,
    current_units: { time: 'iso8601', interval: 'seconds', temperature_2m: '°C' },
    current: { time: '2026-12-15T05:30', interval: 900, temperature_2m: 10.1 },
    hourly_units: {
      time: 'iso8601',
      temperature_2m: '°C',
      temperature_2m_previous_day1: '°C',
      temperature_2m_previous_day3: '°C',
    },
    hourly: {
      time: ['2026-12-10T00:00', '2026-12-10T01:00'],
      temperature_2m: [11.1, 11.2],
      temperature_2m_previous_day1: [11.8, 11.7],
      temperature_2m_previous_day3: [11.8, 11.7],
    },
    daily_units: { time: 'iso8601', temperature_2m_max: '°C' },
    daily: { time: ['2026-12-10'], temperature_2m_max: [12.9] },
  };

  it('returns hourly, daily, and current from one call with the Previous Runs notice on both surfaces', async () => {
    mockGetForecast.mockResolvedValue(COMBINED_CAPTURE);

    const result = await runToolContract(openmeteoGetForecastTool, {
      latitude: 47.61,
      longitude: -122.33,
      hourly_variables: [
        'temperature_2m',
        'temperature_2m_previous_day1',
        'temperature_2m_previous_day3',
      ],
      daily_variables: ['temperature_2m_max'],
      current_variables: ['temperature_2m'],
      start_date: '2026-12-10',
      end_date: '2026-12-10',
      timezone: 'GMT',
      models: ['ecmwf_ifs025'],
    });

    expect(result.isError).toBeFalsy();
    expect(mockGetForecast).toHaveBeenCalledTimes(1);
    const structured = result.structuredContent as unknown as {
      current: Record<string, unknown>;
      daily: Record<string, unknown>[];
      hourly: Record<string, unknown>[];
      notice?: string;
    };
    expect(structured.hourly[0]).toEqual({
      time: '2026-12-10T00:00+00:00',
      temperature_2m: 11.1,
      temperature_2m_previous_day1: 11.8,
      temperature_2m_previous_day3: 11.8,
    });
    expect(structured.daily).toEqual([{ time: '2026-12-10', temperature_2m_max: 12.9 }]);
    expect(structured.current).toEqual({
      time: '2026-12-15T05:30+00:00',
      interval: 900,
      temperature_2m: 10.1,
    });
    expect(structured.notice).toContain('Previous Runs API');
    expect(structured.notice).toContain('valid time');
    expect(structured.notice).toContain('predicted N days earlier');
    expect(renderedText(trailerOf(result))).toBe(structured.notice);
  });

  it.each([
    // Column names as the Previous Runs API returned them on 2026-12-22.
    {
      call: { hourly_variables: ['temperature_2m_previous_day0'] },
      block: { hourly: { time: ['2026-12-10T00:00'], temperature_2m: [11.1] } },
      sentence: 'temperature_2m_previous_day0 is the temperature_2m column.',
    },
    {
      call: { current_variables: ['wind_speed_10m', 'temperature_2m_previous_day0'] },
      block: {
        current: { time: '2026-12-15T05:30', interval: 900, wind_speed_10m: 4, temperature_2m: 10 },
      },
      sentence: 'temperature_2m_previous_day0 is the temperature_2m column.',
    },
    {
      call: {
        hourly_variables: ['temperature_2m_previous_day0'],
        models: ['ecmwf_ifs025', 'ncep_gfs_global'],
      },
      block: {
        hourly: {
          time: ['2026-12-10T00:00'],
          temperature_2m_ecmwf_ifs025: [11.1],
          temperature_2m_ncep_gfs_global: [10.9],
        },
      },
      sentence: 'temperature_2m_previous_day0 is the temperature_2m column of each model.',
    },
  ])(
    'says which column holds a _previous_day0 variable for $call',
    async ({ call, block, sentence }) => {
      const { latitude, longitude, timezone, utc_offset_seconds, elevation } = COMBINED_CAPTURE;
      mockGetForecast.mockResolvedValue({
        latitude,
        longitude,
        timezone,
        utc_offset_seconds,
        elevation,
        ...block,
      });

      const result = await runToolContract(openmeteoGetForecastTool, {
        latitude: 47.61,
        longitude: -122.33,
        timezone: 'GMT',
        ...call,
      });

      const { notice } = result.structuredContent as { notice?: string };
      expect(notice).toContain(
        `for that valid time. Open-Meteo leaves _previous_day0 off the column name, so ${sentence}`,
      );
      expect(renderedText(trailerOf(result))).toBe(notice);
    },
  );

  it('says nothing about _previous_day0 when only other lead days were requested', async () => {
    mockGetForecast.mockResolvedValue(COMBINED_CAPTURE);

    const result = await runToolContract(openmeteoGetForecastTool, {
      latitude: 47.61,
      longitude: -122.33,
      hourly_variables: ['temperature_2m', 'temperature_2m_previous_day1'],
      timezone: 'GMT',
    });

    expect((result.structuredContent as { notice?: string }).notice).not.toContain('leaves');
  });

  it('emits the Previous Runs notice when current_variables alone carries _previous_day0–_previous_day7', async () => {
    // Live capture: issue-130/captures/05-current-previous-day1.txt
    mockGetForecast.mockResolvedValue({
      latitude: 47.5,
      longitude: -122.25,
      generationtime_ms: 0.06,
      utc_offset_seconds: 0,
      timezone: 'GMT',
      timezone_abbreviation: 'GMT',
      elevation: 72.0,
      current_units: { time: 'iso8601', interval: 'seconds', temperature_2m_previous_day1: '°C' },
      current: { time: '2026-12-15T05:30', interval: 900, temperature_2m_previous_day1: 10.2 },
    });

    const result = await runToolContract(openmeteoGetForecastTool, {
      latitude: 47.61,
      longitude: -122.33,
      current_variables: ['temperature_2m_previous_day1'],
      models: ['ecmwf_ifs025'],
      timezone: 'GMT',
    });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as unknown as {
      current: Record<string, unknown>;
      notice?: string;
    };
    expect(structured.current.temperature_2m_previous_day1).toBe(10.2);
    expect(structured.notice).toContain('Previous Runs API');
    expect(renderedText(trailerOf(result))).toBe(structured.notice);
  });

  it('handles 2-model Previous Runs columns with elevation cleanly and emits no dropped-model or gap warning', async () => {
    // Live capture: issue-130/captures/02-two-models-2024-elevation.txt
    mockGetForecast.mockResolvedValue({
      latitude: 47.5,
      longitude: -122.25,
      generationtime_ms: 0.28,
      utc_offset_seconds: 0,
      timezone: 'GMT',
      timezone_abbreviation: 'GMT',
      elevation: 500.0,
      hourly_units: {
        time: 'iso8601',
        temperature_2m_ecmwf_ifs025: '°C',
        temperature_2m_previous_day1_ecmwf_ifs025: '°C',
        temperature_2m_previous_day7_ecmwf_ifs025: '°C',
        temperature_2m_ncep_gfs_seamless: '°C',
        temperature_2m_previous_day1_ncep_gfs_seamless: '°C',
        temperature_2m_previous_day7_ncep_gfs_seamless: '°C',
      },
      hourly: {
        time: ['2024-03-10T00:00'],
        temperature_2m_ecmwf_ifs025: [4.8],
        temperature_2m_previous_day1_ecmwf_ifs025: [4.9],
        temperature_2m_previous_day7_ecmwf_ifs025: [4.2],
        temperature_2m_ncep_gfs_seamless: [5.4],
        temperature_2m_previous_day1_ncep_gfs_seamless: [2.5],
        temperature_2m_previous_day7_ncep_gfs_seamless: [3.7],
      },
    });

    const result = await runToolContract(openmeteoGetForecastTool, {
      latitude: 47.61,
      longitude: -122.33,
      elevation: 500,
      start_date: '2024-03-10',
      end_date: '2024-03-10',
      models: ['ecmwf_ifs025', 'ncep_gfs_seamless'],
      hourly_variables: [
        'temperature_2m',
        'temperature_2m_previous_day1',
        'temperature_2m_previous_day7',
      ],
      timezone: 'GMT',
    });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as unknown as {
      elevation: number;
      notice?: string;
    };
    expect(structured.elevation).toBe(500);
    expect(firstText(result.content)).toContain('**Elevation:** 500m');
    expect(structured.notice).toContain('Previous Runs API');
    expect(structured.notice).not.toContain('returned no columns');
    expect(structured.notice).not.toContain('No hourly data');
  });

  it('documents Previous Runs suffixes, daily_variables limitation, and date_out_of_range recovery', () => {
    expect(openmeteoGetForecastTool.description).toContain('Previous Runs');
    expect(openmeteoGetForecastTool.description).toContain('_previous_day0');
    expect(openmeteoGetForecastTool.input.shape.hourly_variables.description).toContain(
      '_previous_day0',
    );
    expect(openmeteoGetForecastTool.input.shape.current_variables.description).toContain(
      '_previous_day0',
    );
    expect(openmeteoGetForecastTool.input.shape.daily_variables.description).toMatch(
      /does not support _previous_dayN/i,
    );
    const dateErr = openmeteoGetForecastTool.errors?.find((e) => e.reason === 'date_out_of_range');
    expect(dateErr?.recovery).toContain('Previous Runs');
    expect(dateErr?.recovery).toContain('January 2024');
    expect(dateErr?.recovery).toContain('_previous_day0');
  });
});

describe('openmeteoGetForecastTool ensemble mean redirect (#156)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCanvasInstance = undefined;
    mockSpillover.mockResolvedValue({ spilled: false, previewRows: [] });
  });

  const SEATTLE = { latitude: 47.61, longitude: -122.33, timezone: 'GMT' };

  it('redirects a single all-null ensemble-only mean model (hourly & daily) to openmeteo_get_ensemble on both surfaces', async () => {
    // Live capture slice: issue-156/captures/forecast-weathernext3-single.json
    mockGetForecast.mockResolvedValue({
      latitude: 47.600006,
      longitude: -122.35,
      generationtime_ms: 0.06,
      utc_offset_seconds: 0,
      timezone: 'GMT',
      timezone_abbreviation: 'GMT',
      elevation: 72.0,
      hourly_units: { time: 'iso8601', temperature_2m: '°C' },
      hourly: { time: ['2026-12-29T00:00', '2026-12-29T01:00'], temperature_2m: [null, null] },
      daily_units: { time: 'iso8601', temperature_2m_max: '°C' },
      daily: { time: ['2026-12-29'], temperature_2m_max: [null] },
    });

    const result = await runToolContract(openmeteoGetForecastTool, {
      ...SEATTLE,
      hourly_variables: ['temperature_2m'],
      daily_variables: ['temperature_2m_max'],
      models: ['google_weathernext3_ensemble_mean'],
      forecast_days: 1,
    });

    const notice = String((result.structuredContent as { notice?: string }).notice);
    expect(notice).toContain('google_weathernext3_ensemble_mean is an ensemble mean model');
    expect(notice).toContain('openmeteo_get_ensemble');
    expect(notice).not.toContain('this location');
    expect(renderedText(trailerOf(result))).toBe(notice);
  });

  it('redirects _ensemble_mean_seamless models on forecast to openmeteo_get_ensemble', async () => {
    mockGetForecast.mockResolvedValue({
      ...MOCK_RESPONSE,
      utc_offset_seconds: 0,
      timezone: 'GMT',
      hourly_units: { time: 'iso8601', temperature_2m: '°C' },
      hourly: { time: ['2026-12-29T00:00', '2026-12-29T01:00'], temperature_2m: [null, null] },
    });

    const result = await runToolContract(openmeteoGetForecastTool, {
      ...SEATTLE,
      hourly_variables: ['temperature_2m'],
      models: ['dwd_icon_eps_ensemble_mean_seamless'],
      forecast_days: 1,
    });

    const notice = String((result.structuredContent as { notice?: string }).notice);
    expect(notice).toContain('dwd_icon_eps_ensemble_mean_seamless is an ensemble mean model');
    expect(notice).toContain('openmeteo_get_ensemble');
    expect(renderedText(trailerOf(result))).toBe(notice);
  });

  it('redirects current_variables-only calls for an ensemble-only mean model to openmeteo_get_ensemble', async () => {
    // Live capture slice: issue-156/captures/forecast-weathernext3-single.json (current only)
    mockGetForecast.mockResolvedValue({
      latitude: 47.600006,
      longitude: -122.35,
      generationtime_ms: 0.06,
      utc_offset_seconds: 0,
      timezone: 'GMT',
      timezone_abbreviation: 'GMT',
      elevation: 72.0,
      current_units: { time: 'iso8601', interval: 'seconds', temperature_2m: '°C' },
      current: { time: '2026-12-29T14:00', interval: 900, temperature_2m: null },
    });

    const result = await runToolContract(openmeteoGetForecastTool, {
      ...SEATTLE,
      current_variables: ['temperature_2m'],
      models: ['google_weathernext3_ensemble_mean'],
    });

    const notice = String((result.structuredContent as { notice?: string }).notice);
    expect(notice).toContain('google_weathernext3_ensemble_mean is an ensemble mean model');
    expect(notice).toContain('openmeteo_get_ensemble using hourly_variables or daily_variables');
    expect(notice).not.toContain('no coverage at this location');
    expect(renderedText(trailerOf(result))).toBe(notice);
  });

  it('redirects ensemble-only mean models mixed beside a serving deterministic model (forecast-mixed-det-mean.json)', async () => {
    mockGetForecast.mockResolvedValue({
      latitude: 47.5,
      longitude: -122.25,
      generationtime_ms: 0.12,
      utc_offset_seconds: 0,
      timezone: 'GMT',
      timezone_abbreviation: 'GMT',
      elevation: 72.0,
      hourly_units: {
        time: 'iso8601',
        temperature_2m_ecmwf_ifs025: '°C',
        temperature_2m_google_weathernext3_ensemble_mean: '°C',
        temperature_2m_ecmwf_ifs025_ensemble_mean: '°C',
      },
      hourly: {
        time: ['2026-12-29T00:00', '2026-12-29T01:00'],
        temperature_2m_ecmwf_ifs025: [9.6, 8.8],
        temperature_2m_google_weathernext3_ensemble_mean: [null, null],
        temperature_2m_ecmwf_ifs025_ensemble_mean: [null, null],
      },
    });

    const result = await runToolContract(openmeteoGetForecastTool, {
      ...SEATTLE,
      hourly_variables: ['temperature_2m'],
      models: ['ecmwf_ifs025', 'google_weathernext3_ensemble_mean', 'ecmwf_ifs025_ensemble_mean'],
      forecast_days: 1,
    });

    const notice = String((result.structuredContent as { notice?: string }).notice);
    expect(notice).toContain(
      'google_weathernext3_ensemble_mean is an ensemble mean model served by Open-Meteo’s Ensemble API rather than the Forecast API: request it from openmeteo_get_ensemble or read it from ecmwf_ifs025.',
    );
    expect(notice).toContain(
      'ecmwf_ifs025_ensemble_mean is an ensemble mean model served by Open-Meteo’s Ensemble API rather than the Forecast API: request it from openmeteo_get_ensemble or read it from ecmwf_ifs025.',
    );
    expect(renderedText(trailerOf(result))).toBe(notice);
  });

  it('serves live-shape ncep_hgefs025_ensemble_mean and ncep_aigefs025_ensemble_mean with no redirect and never redirects them even when all-null', async () => {
    // Live capture slice: issue-156/captures/forecast-ncep-hgefs-aigefs.json
    mockGetForecast.mockResolvedValue({
      latitude: 47.5,
      longitude: -122.25,
      generationtime_ms: 83.5,
      utc_offset_seconds: 0,
      timezone: 'GMT',
      timezone_abbreviation: 'GMT',
      elevation: 72.0,
      hourly_units: {
        time: 'iso8601',
        temperature_2m_ncep_hgefs025_ensemble_mean: '°C',
        temperature_2m_ncep_aigefs025_ensemble_mean: '°C',
      },
      hourly: {
        time: ['2026-12-29T00:00', '2026-12-29T01:00'],
        temperature_2m_ncep_hgefs025_ensemble_mean: [8.0, 7.8],
        temperature_2m_ncep_aigefs025_ensemble_mean: [6.9, 6.8],
      },
    });

    const live = await runToolContract(openmeteoGetForecastTool, {
      ...SEATTLE,
      hourly_variables: ['temperature_2m'],
      models: ['ncep_hgefs025_ensemble_mean', 'ncep_aigefs025_ensemble_mean'],
      forecast_days: 1,
    });
    expect(live.isError).toBeFalsy();
    expect((live.structuredContent as { notice?: string }).notice).toBeUndefined();

    // Even when mocked all-null, neither model triggers the openmeteo_get_ensemble redirect.
    for (const model of ['ncep_hgefs025_ensemble_mean', 'ncep_aigefs025_ensemble_mean']) {
      mockGetForecast.mockResolvedValue({
        latitude: 47.5,
        longitude: -122.25,
        generationtime_ms: 0.1,
        utc_offset_seconds: 0,
        timezone: 'GMT',
        timezone_abbreviation: 'GMT',
        elevation: 72.0,
        hourly_units: { time: 'iso8601', temperature_2m: '°C' },
        hourly: { time: ['2026-12-29T00:00'], temperature_2m: [null] },
      });
      const nullRes = await runToolContract(openmeteoGetForecastTool, {
        ...SEATTLE,
        hourly_variables: ['temperature_2m'],
        models: [model],
        forecast_days: 1,
      });
      const notice = String((nullRes.structuredContent as { notice?: string }).notice);
      expect(notice).not.toContain('openmeteo_get_ensemble');
      expect(notice).toContain('Try another model, or omit models to use the default.');
    }
  });

  it('documents the ensemble-mean redirect in enrichment.notice description', () => {
    expect(openmeteoGetForecastTool.enrichment?.notice.description).toContain(
      'openmeteo_get_ensemble',
    );
  });
});

describe('openmeteoGetForecastTool minutely_15_variables (#155)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCanvasInstance = undefined;
    mockSpillover.mockResolvedValue({ spilled: false, previewRows: [] });
  });

  const NOLA = { latitude: 29.95, longitude: -90.07 };
  const SEATTLE = { latitude: 47.61, longitude: -122.33 };

  /** `count` consecutive 15-minute timestamps from `from`. */
  const quarterHours = (count: number, from = '2026-12-27T00:00'): string[] => {
    const start = Date.parse(`${from}:00Z`);
    return Array.from({ length: count }, (_, i) =>
      new Date(start + i * 900_000).toISOString().slice(0, 16),
    );
  };

  /** Live capture: issue-155/captures/m1b-nola-daily-alone.json (unmutated 0.4 mm). */
  const NOLA_DAILY_ALONE = {
    latitude: 29.95653,
    longitude: -90.07374,
    generationtime_ms: 0.16,
    utc_offset_seconds: 0,
    timezone: 'GMT',
    timezone_abbreviation: 'GMT',
    elevation: 21.0,
    daily_units: { time: 'iso8601', precipitation_sum: 'mm', temperature_2m_max: '°C' },
    daily: { time: ['2026-12-27'], precipitation_sum: [0.4], temperature_2m_max: [15.8] },
  };

  /** Live capture: issue-155/captures/m1c-nola-minutely15-alone.json (96 rows, sum 19.1 mm). */
  const NOLA_M15_ALONE = {
    latitude: 29.95653,
    longitude: -90.07374,
    generationtime_ms: 0.04,
    utc_offset_seconds: 0,
    timezone: 'GMT',
    timezone_abbreviation: 'GMT',
    elevation: 21.0,
    minutely_15_units: { time: 'iso8601', precipitation: 'mm', temperature_2m: '°C' },
    minutely_15: {
      time: quarterHours(96, '2026-12-27T00:00'),
      precipitation: Array.from({ length: 96 }, (_, i) =>
        i === 37 ? 0.7 : i === 38 ? 18.3 : i === 39 ? 0.1 : 0.0,
      ),
      temperature_2m: Array.from({ length: 96 }, (_, i) => 12.0 + (i % 5) * 0.2),
    },
  };

  it('characterization: preserves v0.8.0 single-call behavior and omits minutely_15 keys when minutely_15_variables is omitted', async () => {
    mockGetForecast.mockResolvedValue(MOCK_RESPONSE);

    const result = await runToolContract(openmeteoGetForecastTool, {
      ...SEATTLE,
      hourly: ' temperature_2m , precipitation ',
      days: 2,
    } as never);

    expect(result.isError).toBeFalsy();
    expect(mockGetForecast).toHaveBeenCalledTimes(1);
    const params = mockGetForecast.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(params).not.toHaveProperty('minutely_15');
    expect(params.hourly).toEqual(['temperature_2m', 'precipitation']);
    expect(params.forecast_days).toBe(2);
    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured).not.toHaveProperty('minutely_15');
    expect(structured).not.toHaveProperty('minutely_15_units');
    expect(structured).not.toHaveProperty('notice');
    expect(firstText(result.content)).not.toContain('15-minute');
  });

  it('fetches minutely_15_variables alone (and via minutely_15 alias) in 1 request with native-coverage notice and format parity', async () => {
    mockGetForecast.mockResolvedValue(NOLA_M15_ALONE);

    const canonical = await runToolContract(openmeteoGetForecastTool, {
      ...NOLA,
      minutely_15_variables: ['precipitation', 'temperature_2m'],
      start_date: '2026-12-27',
      end_date: '2026-12-27',
      timezone: 'GMT',
    });
    const aliased = await runToolContract(openmeteoGetForecastTool, {
      ...NOLA,
      minutely_15: 'precipitation,temperature_2m',
      start_date: '2026-12-27',
      end_date: '2026-12-27',
      timezone: 'GMT',
    } as never);

    expect(canonical.isError).toBeFalsy();
    expect(aliased).toEqual(canonical);
    expect(mockGetForecast).toHaveBeenCalledTimes(2);
    expect(mockGetForecast.mock.calls[0]?.[2]).toMatchObject({
      minutely_15: ['precipitation', 'temperature_2m'],
      start_date: '2026-12-27',
      end_date: '2026-12-27',
    });

    const structured = canonical.structuredContent as {
      hourly?: unknown;
      minutely_15?: Record<string, unknown>[];
      minutely_15_units?: Record<string, string>;
      notice?: string;
      record_count: number;
      truncated: boolean;
    };
    expect(structured.hourly).toBeUndefined();
    expect(structured.record_count).toBe(96);
    expect(structured.truncated).toBe(false);
    expect(structured.minutely_15).toHaveLength(96);
    expect(structured.minutely_15?.[38]).toMatchObject({
      time: '2026-12-27T09:30+00:00',
      precipitation: 18.3,
    });
    expect(structured.minutely_15_units).toEqual(NOLA_M15_ALONE.minutely_15_units);
    expect(structured.notice).toContain('North America, Central Europe, and France');
    expect(structured.notice).toContain('about 2 days ahead');
    expect(renderedText(trailerOf(canonical))).toBe(structured.notice);

    const text = firstText(canonical.content);
    expect(text).toContain(
      '**15-minute units:** time: iso8601 | precipitation: mm | temperature_2m: °C',
    );
    expect(text).toContain('### 15-minute (96 records)');
    expect(text).toContain('**2026-12-27T09:30+00:00** — precipitation: 18.3');
  });

  it('sends 1 request for minutely_15_variables + current_variables without daily_variables', async () => {
    // Live shape: issue-155/captures/m2b-nola-minutely15-current.json
    mockGetForecast.mockResolvedValue({
      ...NOLA_M15_ALONE,
      current_units: { time: 'iso8601', interval: 'seconds', temperature_2m: '°C' },
      current: { time: '2026-12-29T14:00', interval: 900, temperature_2m: 4.7 },
    });

    const result = await runToolContract(openmeteoGetForecastTool, {
      ...NOLA,
      minutely_15_variables: ['precipitation', 'temperature_2m'],
      current_variables: ['temperature_2m'],
      forecast_days: 1,
      timezone: 'GMT',
    });

    expect(result.isError).toBeFalsy();
    expect(mockGetForecast).toHaveBeenCalledTimes(1);
    expect(mockGetForecast.mock.calls[0]?.[2]).toMatchObject({
      minutely_15: ['precipitation', 'temperature_2m'],
      current: ['temperature_2m'],
    });
    const structured = result.structuredContent as {
      current?: Record<string, unknown>;
      minutely_15?: Record<string, unknown>[];
    };
    expect(structured.current).toEqual({
      time: '2026-12-29T14:00+00:00',
      interval: 900,
      temperature_2m: 4.7,
    });
    expect(structured.minutely_15).toHaveLength(96);
  });

  it('sends 2 concurrent requests for minutely_15_variables + daily_variables (+ optional current), keeping daily unmutated', async () => {
    // Live proof: New Orleans 2026-12-27 daily alone has 0.4 mm vs 19.1 mm when combined upstream.
    let inFlight = 0;
    let maxInFlight = 0;
    mockGetForecast.mockImplementation(async (_lat, _lon, params: Record<string, unknown>) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await Promise.resolve();
      inFlight -= 1;
      if (params.minutely_15) return NOLA_M15_ALONE;
      return {
        ...NOLA_DAILY_ALONE,
        current_units: { time: 'iso8601', interval: 'seconds', temperature_2m: '°C' },
        current: { time: '2026-12-27T14:00', interval: 900, temperature_2m: 14.4 },
      };
    });

    const result = await runToolContract(openmeteoGetForecastTool, {
      ...NOLA,
      minutely_15_variables: ['precipitation', 'temperature_2m'],
      daily_variables: ['precipitation_sum', 'temperature_2m_max'],
      current_variables: ['temperature_2m'],
      start_date: '2026-12-27',
      end_date: '2026-12-27',
      timezone: 'GMT',
    });

    expect(result.isError).toBeFalsy();
    expect(mockGetForecast).toHaveBeenCalledTimes(2);
    expect(maxInFlight).toBe(2);

    const callA = mockGetForecast.mock.calls[0]?.[2] as Record<string, unknown>;
    const callB = mockGetForecast.mock.calls[1]?.[2] as Record<string, unknown>;
    expect(callA.minutely_15).toEqual(['precipitation', 'temperature_2m']);
    expect(callA.daily).toBeUndefined();
    expect(callA.current).toBeUndefined();
    expect(callB.daily).toEqual(['precipitation_sum', 'temperature_2m_max']);
    expect(callB.current).toEqual(['temperature_2m']);
    expect(callB.minutely_15).toBeUndefined();

    const structured = result.structuredContent as {
      current?: Record<string, unknown>;
      daily?: Record<string, unknown>[];
      minutely_15?: Record<string, unknown>[];
      record_count: number;
    };
    expect(structured.record_count).toBe(97);
    expect(structured.daily?.[0]?.precipitation_sum).toBe(0.4);
    const m15Sum = (structured.minutely_15 ?? []).reduce(
      (sum, row) => sum + Number(row.precipitation ?? 0),
      0,
    );
    expect(m15Sum).toBeCloseTo(19.1, 5);
    expect(structured.current?.temperature_2m).toBe(14.4);

    const text = firstText(result.content);
    expect(text).toContain('**15-minute units:**');
    expect(text).toContain('**Daily units:**');
    expect(text).toContain('### Daily summary (1 records)');
    expect(text).toContain('### 15-minute (96 records)');
  });

  it.each([
    [
      'hourly_variables',
      {
        minutely_15_variables: ['precipitation'],
        hourly_variables: ['temperature_2m'],
      },
    ],
    [
      '_previous_day1 in minutely_15_variables',
      {
        minutely_15_variables: ['temperature_2m_previous_day1'],
      },
    ],
    [
      '_previous_day0 in current_variables',
      {
        minutely_15_variables: ['precipitation'],
        current_variables: ['temperature_2m_previous_day0'],
      },
    ],
    [
      '_previous_day8 in minutely_15_variables',
      {
        minutely_15_variables: ['temperature_2m_previous_day8'],
      },
    ],
  ])(
    'rejects minutely_15_variables combined with %s as non-retryable minutely_15_conflict before any request',
    async (_label, extra) => {
      const error = await wireError(openmeteoGetForecastTool, {
        ...SEATTLE,
        ...extra,
      } as never);

      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.data?.reason).toBe('minutely_15_conflict');
      expect(error.data?.retryable).toBe(false);
      expect(error.data?.recovery?.hint).toContain('two separate');
      expect(mockGetForecast).not.toHaveBeenCalled();
    },
  );

  it('rejects daily-only variables in minutely_15_variables as variable_wrong_cadence before any request', async () => {
    const error = await wireError(openmeteoGetForecastTool, {
      ...SEATTLE,
      minutely_15_variables: ['precipitation_sum'],
    });

    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.data?.reason).toBe('variable_wrong_cadence');
    expect(error.message).toContain(
      'precipitation_sum is not valid in minutely_15_variables — Open-Meteo publishes it as a daily variable. Move it to daily_variables',
    );
    expect(mockGetForecast).not.toHaveBeenCalled();
  });

  it('rejects delimiter-only minutely_15_variables beside daily_variables as invalid_variable', async () => {
    const error = await wireError(openmeteoGetForecastTool, {
      ...SEATTLE,
      minutely_15_variables: [',,,'],
      daily_variables: ['precipitation_sum'],
    });

    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.data?.reason).toBe('invalid_variable');
    expect(error.message).toContain('minutely_15_variables');
    expect(mockGetForecast).not.toHaveBeenCalled();
  });

  it('aborts the in-flight sibling when one 2-call request throws or returns { error: true }', async () => {
    // 1. Call A throws coverage_gap while Call B hangs until its signal aborts.
    let siblingAborted = false;
    mockGetForecast.mockImplementation(
      (_lat, _lon, params: Record<string, unknown>, childCtx: { signal: AbortSignal }) => {
        if (params.minutely_15) {
          return Promise.reject(
            validationError('Open-Meteo returned no data for this location.', {
              reason: 'coverage_gap',
            }),
          );
        }
        return new Promise((_resolve, reject) => {
          const onAbort = () => {
            siblingAborted = true;
            reject(childCtx.signal.reason ?? new DOMException('Aborted', 'AbortError'));
          };
          if (childCtx.signal.aborted) onAbort();
          else childCtx.signal.addEventListener('abort', onAbort, { once: true });
        });
      },
    );

    const errA = await wireError(openmeteoGetForecastTool, {
      ...NOLA,
      minutely_15_variables: ['precipitation'],
      daily_variables: ['precipitation_sum'],
    });
    expect(errA.data?.reason).toBe('coverage_gap');
    expect(siblingAborted).toBe(true);

    // 2. Call B returns { error: true } (invalid_variable) while Call A hangs until aborted.
    siblingAborted = false;
    mockGetForecast.mockImplementation(
      (_lat, _lon, params: Record<string, unknown>, childCtx: { signal: AbortSignal }) => {
        if (params.daily) {
          return Promise.resolve({
            error: true,
            reason: 'Invalid value: Cannot initialize Daily from invalid String value bogus_daily',
          });
        }
        return new Promise((_resolve, reject) => {
          const onAbort = () => {
            siblingAborted = true;
            reject(new DOMException('Aborted', 'AbortError'));
          };
          if (childCtx.signal.aborted) onAbort();
          else childCtx.signal.addEventListener('abort', onAbort, { once: true });
        });
      },
    );

    const errB = await wireError(openmeteoGetForecastTool, {
      ...NOLA,
      minutely_15_variables: ['precipitation'],
      daily_variables: ['bogus_daily'],
    });
    expect(errB.data?.reason).toBe('invalid_variable');
    expect(errB.message).toContain('bogus_daily');
    expect(siblingAborted).toBe(true);
  });

  it('prefers permanent input/validation errors over transient 5xx/timeout errors when both 2-call requests fail', async () => {
    // 1. Call A fails transient upstream_timeout; Call B returns { error: true } (invalid_timezone).
    mockGetForecast.mockImplementation((_lat, _lon, params: Record<string, unknown>) => {
      if (params.minutely_15) {
        return Promise.reject(
          serviceUnavailable('Open-Meteo API unavailable after 3 attempts.', {
            reason: 'upstream_timeout',
          }),
        );
      }
      return Promise.resolve({
        error: true,
        reason: 'Invalid timezone Mars/Olympus',
      });
    });

    const tzErr = await wireError(openmeteoGetForecastTool, {
      ...NOLA,
      minutely_15_variables: ['precipitation'],
      daily_variables: ['precipitation_sum'],
      timezone: 'Mars/Olympus',
    });
    expect(tzErr.data?.reason).toBe('invalid_timezone');

    // 2. Call A fails transient upstream_unavailable; Call B throws permanent coverage_gap.
    mockGetForecast.mockImplementation((_lat, _lon, params: Record<string, unknown>) => {
      if (params.minutely_15) {
        return Promise.reject(
          serviceUnavailable('Open-Meteo API unavailable after 3 attempts.', {
            reason: 'upstream_unavailable',
          }),
        );
      }
      return Promise.reject(
        validationError('Open-Meteo returned no data for this location.', {
          reason: 'coverage_gap',
        }),
      );
    });

    const gapErr = await wireError(openmeteoGetForecastTool, {
      ...NOLA,
      minutely_15_variables: ['precipitation'],
      daily_variables: ['precipitation_sum'],
    });
    expect(gapErr.data?.reason).toBe('coverage_gap');

    // 3. Call A succeeds, Call B throws upstream_timeout -> no silent partial response.
    mockGetForecast.mockImplementation((_lat, _lon, params: Record<string, unknown>) => {
      if (params.minutely_15) return Promise.resolve(NOLA_M15_ALONE);
      return Promise.reject(
        serviceUnavailable('Open-Meteo API unavailable after 3 attempts.', {
          reason: 'upstream_timeout',
        }),
      );
    });

    const partialFail = await wireError(openmeteoGetForecastTool, {
      ...NOLA,
      minutely_15_variables: ['precipitation'],
      daily_variables: ['precipitation_sum'],
    });
    expect(partialFail.data?.reason).toBe('upstream_timeout');
  });

  it('propagates caller cancellation on the 2-call path without swallowing it', async () => {
    const caller = new AbortController();
    mockGetForecast.mockImplementation(
      (_lat, _lon, _params, childCtx: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          const onAbort = () =>
            reject(new McpError(JsonRpcErrorCode.RequestCancelled, 'Cancelled'));
          if (childCtx.signal.aborted) onAbort();
          else childCtx.signal.addEventListener('abort', onAbort, { once: true });
        }),
    );

    const ctx = createMockContext({
      errors: openmeteoGetForecastTool.errors,
      signal: caller.signal,
    });
    const parsed = openmeteoGetForecastTool.input.parse({
      ...NOLA,
      minutely_15_variables: ['precipitation'],
      daily_variables: ['precipitation_sum'],
    });
    const pending = openmeteoGetForecastTool.handler(parsed, ctx);
    caller.abort();
    await expect(pending).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
  });

  it('runs readPolarDays and applyInstantOffsets per response before merge and notes snapped coordinate mismatch', async () => {
    // Polar day on daily response (UTC+02:00) + minutely_15 response with different offset & snapped cell.
    mockGetForecast.mockImplementation((_lat, _lon, params: Record<string, unknown>) => {
      if (params.minutely_15) {
        return Promise.resolve({
          latitude: 69.661,
          longitude: 18.962,
          elevation: 15,
          generationtime_ms: 0.1,
          utc_offset_seconds: 3600,
          timezone: 'Europe/Oslo',
          timezone_abbreviation: 'GMT+1',
          minutely_15_units: { time: 'iso8601', temperature_2m: '°C' },
          minutely_15: {
            // At utc_offset_seconds 3600 (+01:00), 2026-06-21T00:00 is 23:00Z = 01:00+02:00 in Oslo CEST!
            time: ['2026-06-21T00:00', '2026-06-21T00:15'],
            temperature_2m: [11.2, 11.4],
          },
        });
      }
      return Promise.resolve({
        latitude: 69.65,
        longitude: 18.95,
        elevation: 12,
        generationtime_ms: 0.1,
        utc_offset_seconds: 7200,
        timezone: 'Europe/Oslo',
        timezone_abbreviation: 'GMT+2',
        daily_units: { time: 'iso8601', sunrise: 'iso8601', sunset: 'iso8601' },
        daily: {
          time: ['2026-06-21'],
          sunrise: ['2026-06-21T00:00'],
          sunset: ['2026-06-22T00:00'],
        },
      });
    });

    const result = await runToolContract(openmeteoGetForecastTool, {
      latitude: 69.65,
      longitude: 18.96,
      minutely_15_variables: ['temperature_2m'],
      daily_variables: ['sunrise'],
      start_date: '2026-06-21',
      end_date: '2026-06-21',
      timezone: 'Europe/Oslo',
    });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as {
      daily?: Record<string, unknown>[];
      latitude: number;
      longitude: number;
      minutely_15?: Record<string, unknown>[];
      notice?: string;
      utc_offset_seconds: number;
    };
    // Top-level coords and utc_offset_seconds come from the daily response.
    expect(structured.latitude).toBe(69.65);
    expect(structured.longitude).toBe(18.95);
    expect(structured.utc_offset_seconds).toBe(7200);
    // Minutely_15 instant was converted using its OWN utc_offset_seconds (3600 -> +02:00 CEST).
    expect(structured.minutely_15?.[0]?.time).toBe('2026-06-21T01:00+02:00');
    // Polar day read from daily response's raw sunrise+sunset (and added sunset dropped).
    expect(structured.daily?.[0]).toEqual({
      time: '2026-06-21',
      sunrise: '2026-06-21T00:00+02:00',
    });
    expect(structured.notice).toContain('The sun stays up on 2026-06-21.');
    expect(structured.notice).toContain('(69.661, 18.962)');
    expect(structured.notice).toContain('(69.65, 18.95)');
  });

  it('preserves distinct repeated DST fall-back quarter-hours (m10-seattle-dst-fallback-m15.json)', async () => {
    mockGetForecast.mockResolvedValue({
      latitude: 47.595562,
      longitude: -122.32443,
      generationtime_ms: 0.09,
      utc_offset_seconds: -28800,
      timezone: 'America/Los_Angeles',
      timezone_abbreviation: 'GMT-8',
      elevation: 59.0,
      minutely_15_units: { time: 'iso8601', temperature_2m: '°C', precipitation: 'mm' },
      minutely_15: {
        time: quarterHours(8, '2026-11-01T00:00'),
        temperature_2m: [4.7, 5.1, 5.3, 5.3, 5.7, 6.0, 6.1, 6.0],
        precipitation: [0, 0, 0, 0, 0, 0, 0, 0],
      },
    });

    const result = await runToolContract(openmeteoGetForecastTool, {
      ...SEATTLE,
      minutely_15_variables: ['temperature_2m', 'precipitation'],
      start_date: '2026-11-01',
      end_date: '2026-11-01',
      timezone: 'America/Los_Angeles',
    });

    const rows = (result.structuredContent as { minutely_15: { time: string }[] }).minutely_15;
    expect(rows.map((r) => r.time)).toEqual([
      '2026-11-01T01:00-07:00',
      '2026-11-01T01:15-07:00',
      '2026-11-01T01:30-07:00',
      '2026-11-01T01:45-07:00',
      '2026-11-01T01:00-08:00',
      '2026-11-01T01:15-08:00',
      '2026-11-01T01:30-08:00',
      '2026-11-01T01:45-08:00',
    ]);
  });

  it('masks minutely_15 evapotranspiration and hands off reversed sign to current across the 2-call merge', async () => {
    mockGetForecast.mockImplementation((_lat, _lon, params: Record<string, unknown>) => {
      if (params.minutely_15) {
        expect(params.minutely_15).toEqual(['evapotranspiration', 'latent_heat_flux']);
        return Promise.resolve({
          ...NOLA_M15_ALONE,
          minutely_15_units: {
            time: 'iso8601',
            evapotranspiration: 'mm',
            latent_heat_flux: 'W/m²',
          },
          minutely_15: {
            time: quarterHours(4, '2026-12-29T12:00'),
            evapotranspiration: [0.01, 0, 0, 0],
            latent_heat_flux: [-6.9, 41.7, 55.6, 62.5],
          },
        });
      }
      expect(params.current).toEqual(['evapotranspiration', 'latent_heat_flux']);
      return Promise.resolve({
        ...NOLA_DAILY_ALONE,
        current_units: {
          time: 'iso8601',
          interval: 'seconds',
          evapotranspiration: 'mm',
          latent_heat_flux: 'W/m²',
        },
        current: {
          time: '2026-12-29T12:15',
          interval: 900,
          evapotranspiration: 0.01,
          latent_heat_flux: -6.9,
        },
      });
    });

    const result = await runToolContract(openmeteoGetForecastTool, {
      ...NOLA,
      minutely_15_variables: ['evapotranspiration'],
      daily_variables: ['precipitation_sum'],
      current_variables: ['evapotranspiration'],
      models: ['ncep_gfs_seamless'],
      start_date: '2026-12-29',
      end_date: '2026-12-29',
      timezone: 'GMT',
    });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as {
      current?: Record<string, unknown>;
      minutely_15?: Record<string, unknown>[];
      minutely_15_units?: Record<string, string>;
      notice?: string;
    };
    expect(structured.minutely_15?.every((row) => row.evapotranspiration === null)).toBe(true);
    expect(structured.minutely_15_units?.latent_heat_flux).toBeUndefined();
    // Reversed-sign handoff from merged minutely_15 nulled current positive ET beside negative flux!
    expect(structured.current?.evapotranspiration).toBeNull();
    expect(structured.current).not.toHaveProperty('latent_heat_flux');
    expect(structured.notice).toContain(
      '4 of 4 15-minute evapotranspiration values and the current one are withheld as null:',
    );
  });

  it('wires tiltNotice, dropped models (m7b), and undefined units for minutely_15', async () => {
    // Live shape: issue-155/captures/m7b-seattle-icond2-gfs-drop.json (dwd_icon_d2 dropped -> bare keys)
    mockGetForecast.mockResolvedValue({
      latitude: 47.60265,
      longitude: -122.28637,
      generationtime_ms: 0.05,
      utc_offset_seconds: 0,
      timezone: 'GMT',
      timezone_abbreviation: 'GMT',
      elevation: 93.0,
      minutely_15_units: {
        time: 'iso8601',
        global_tilted_irradiance: 'W/m²',
        pm2_5: 'undefined',
      },
      minutely_15: {
        time: quarterHours(2, '2026-12-29T15:00'),
        global_tilted_irradiance: [116, 120],
        pm2_5: [null, null],
      },
    });

    const result = await runToolContract(openmeteoGetForecastTool, {
      ...SEATTLE,
      minutely_15_variables: ['global_tilted_irradiance', 'pm2_5'],
      models: ['dwd_icon_d2', 'ncep_gfs_seamless'],
      forecast_days: 1,
      timezone: 'GMT',
    });

    const notice = String((result.structuredContent as { notice?: string }).notice);
    expect(notice).toContain('pm2_5 returned no data');
    expect(notice).toContain('unattributable');
    expect(notice).toContain('global_tilted_irradiance was computed for a horizontal surface');
    expect(notice).toContain('North America, Central Europe, and France');
  });

  it('spills oversized minutely_15 + daily to DataCanvas, skips leading nulls cleanly, and supports canvas-less + stage: true + empty boundary', async () => {
    const bigTimes = quarterHours(1728, '2026-12-27T00:00');
    const bigM15: Record<string, (number | null)[] | string[]> = { time: bigTimes };
    for (const v of [
      'temperature_2m',
      'precipitation',
      'wind_speed_10m',
      'relative_humidity_2m',
      'cloud_cover',
      'uv_index',
      'apparent_temperature',
      'dew_point_2m',
      'surface_pressure',
      'visibility',
      'wind_gusts_10m',
      'wind_direction_10m',
    ]) {
      bigM15[v] = bigTimes.map((_, i) => (i < 4 ? null : 10.5 + (i % 7)));
    }
    const bigM15Units = {
      time: 'iso8601',
      ...Object.fromEntries(
        Object.keys(bigM15)
          .filter((k) => k !== 'time')
          .map((k) => [k, 'u']),
      ),
    };

    mockGetForecast.mockImplementation((_lat, _lon, params: Record<string, unknown>) => {
      if (params.minutely_15) {
        return Promise.resolve({
          ...NOLA_M15_ALONE,
          minutely_15_units: bigM15Units,
          minutely_15: bigM15,
        });
      }
      return Promise.resolve(NOLA_DAILY_ALONE);
    });

    // 1. Canvas-enabled spill
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: bigTimes.length + 1, tableName: 'spilled_m15' },
      previewRows: [],
    });
    mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-m15-1' }) };

    const spilled = await runToolContract(openmeteoGetForecastTool, {
      ...NOLA,
      minutely_15_variables: Object.keys(bigM15).filter((k) => k !== 'time'),
      daily_variables: ['precipitation_sum', 'temperature_2m_max'],
      forecast_days: 16,
      past_days: 2,
      timezone: 'GMT',
    });

    expect(spilled.isError).toBeFalsy();
    const s = spilled.structuredContent as {
      canvas_id?: string;
      daily?: Record<string, unknown>[];
      minutely_15?: Record<string, unknown>[];
      notice?: string;
      record_count: number;
      table_name?: string;
      truncated: boolean;
    };
    expect(s.truncated).toBe(true);
    expect(s.canvas_id).toBe('canvas-m15-1');
    expect(s.table_name).toBe('spilled_m15');
    expect(s.record_count).toBe(bigTimes.length + 1);
    expect(s.daily).toHaveLength(1);
    expect(s.minutely_15?.[0]?.time).toBe('2026-12-27T01:00+00:00');
    expect(s.notice).toContain(
      'The 15-minute preview starts at 2026-12-27T01:00+00:00, the first row with model data; the 4 rows before it have none and are on the canvas.',
    );
    expect(firstText(spilled.content)).toContain('### 15-minute (preview —');

    // 2. Canvas-less spill
    mockCanvasInstance = undefined;
    const noCanvas = await runToolContract(openmeteoGetForecastTool, {
      ...NOLA,
      minutely_15_variables: Object.keys(bigM15).filter((k) => k !== 'time'),
      daily_variables: ['precipitation_sum', 'temperature_2m_max'],
      forecast_days: 16,
      past_days: 2,
      timezone: 'GMT',
    });
    const nc = noCanvas.structuredContent as {
      canvas_id?: string;
      daily?: Record<string, unknown>[];
      minutely_15?: Record<string, unknown>[];
      truncated: boolean;
    };
    expect(nc.truncated).toBe(true);
    expect(nc.canvas_id).toBeUndefined();
    expect(nc.daily).toHaveLength(1);
    expect((nc.minutely_15 ?? []).length).toBeGreaterThan(0);

    // 3. Explicit stage: true on small minutely_15 response
    mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-m15-2' }) };
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: 96, tableName: 'spilled_m15_inline' },
      previewRows: [],
    });
    mockGetForecast.mockResolvedValue(NOLA_M15_ALONE);
    const stagedInline = await runToolContract(openmeteoGetForecastTool, {
      ...NOLA,
      minutely_15_variables: ['precipitation', 'temperature_2m'],
      start_date: '2026-12-27',
      end_date: '2026-12-27',
      timezone: 'GMT',
      stage: true,
    });
    expect(stagedInline.structuredContent).toMatchObject({
      canvas_id: 'canvas-m15-2',
      table_name: 'spilled_m15_inline',
      truncated: false,
      record_count: 96,
    });

    // 4. Empty minutely_15 rows boundary (time: [])
    mockCanvasInstance = undefined;
    mockGetForecast.mockResolvedValue({
      ...NOLA_M15_ALONE,
      minutely_15: { time: [], precipitation: [] },
    });
    const emptyRes = await runToolContract(openmeteoGetForecastTool, {
      ...NOLA,
      minutely_15_variables: ['precipitation'],
      forecast_days: 1,
      timezone: 'GMT',
    });
    expect(emptyRes.isError).toBeFalsy();
    expect(emptyRes.structuredContent).toMatchObject({
      minutely_15: [],
      record_count: 0,
      truncated: false,
    });
  });

  it('suppresses duplicate stagedPreviewSkipNotice when ET withholding causes leading minutely_15 nulls on spill', async () => {
    const bigTimes = quarterHours(1728, '2026-12-27T00:00');
    const bigM15: Record<string, (number | null)[] | string[]> = {
      time: bigTimes,
      evapotranspiration: bigTimes.map((_, i) => (i < 4 ? 0 : 0.02)),
      latent_heat_flux: bigTimes.map((_, i) => (i < 4 ? 50 : -13.9)),
    };
    for (const v of [
      'temperature_2m',
      'precipitation',
      'wind_speed_10m',
      'relative_humidity_2m',
      'cloud_cover',
      'uv_index',
      'apparent_temperature',
      'dew_point_2m',
      'surface_pressure',
      'visibility',
    ]) {
      bigM15[v] = bigTimes.map((_, i) => (i < 4 ? null : 10.5));
    }
    const bigM15Units = {
      time: 'iso8601',
      evapotranspiration: 'mm',
      latent_heat_flux: 'W/m²',
      ...Object.fromEntries(
        Object.keys(bigM15)
          .filter((k) => !['time', 'evapotranspiration', 'latent_heat_flux'].includes(k))
          .map((k) => [k, 'u']),
      ),
    };
    mockGetForecast.mockResolvedValue({
      ...NOLA_M15_ALONE,
      minutely_15_units: bigM15Units,
      minutely_15: bigM15,
    });
    mockSpillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: bigTimes.length, tableName: 'spilled_m15_et' },
      previewRows: [],
    });
    mockCanvasInstance = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-m15-et' }) };

    const result = await runToolContract(openmeteoGetForecastTool, {
      ...NOLA,
      minutely_15_variables: Object.keys(bigM15).filter(
        (k) => k !== 'time' && k !== 'latent_heat_flux',
      ),
      forecast_days: 16,
      past_days: 2,
      timezone: 'GMT',
    });

    const notice = String((result.structuredContent as { notice?: string }).notice);
    expect(notice).toContain(
      'The 15-minute preview starts at 2026-12-27T01:00+00:00: the 4 rows before it hold no model value once evapotranspiration is withheld.',
    );
    expect(notice).not.toContain('the first row with model data');
  });

  it('documents native 15-minute models, four-equal-quarter models, ~2-day horizon, and exclusions', () => {
    const combined = `${openmeteoGetForecastTool.description}\n${openmeteoGetForecastTool.input.shape.minutely_15_variables.description}`;
    for (const token of [
      'best_match',
      'ncep_gfs_seamless',
      'ncep_hrrr_conus',
      'dwd_icon_seamless',
      'dwd_icon_d2',
      'meteofrance_seamless',
      'ecmwf_ifs',
      'dwd_icon_eu',
      'ncep_rrfs_conus',
      'ncep_nbm_conus',
      'meteofrance_arome_france_hd',
      '2 days',
      'hourly_variables',
      '_previous_day',
    ]) {
      expect(combined, `missing ${token} in descriptions`).toContain(token);
    }
    expect(openmeteoGetForecastTool.input.shape.models.description).toContain(
      'every hourly, 15-minute, and daily column and unit key',
    );
  });
});

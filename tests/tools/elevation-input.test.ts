/**
 * @fileoverview Per-tool wiring for `elevation` on the four atmospheric weather tools:
 * forecast, historical, ensemble, and climate. Each call runs through `runToolContract`
 * over the real service with only `fetch` stubbed, so the input schema, handler
 * pass-through, URL builder, and both response surfaces (`structuredContent` + `content[]`)
 * are under test together. Non-goal tools (marine, air quality, flood) are verified to
 * reject `elevation` before any upstream request.
 * @module tests/tools/elevation-input.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as definitions from '@/mcp-server/tools/definitions/index.js';
import { initOpenMeteoService } from '@/services/open-meteo/open-meteo-service.js';
import { firstText } from '../helpers/content.js';
import type { WireError } from '../helpers/wire-error.js';

const fetchMock = vi.fn();

/** The requested URLs, in call order. */
const requestedUrls = (): string[] => fetchMock.mock.calls.map(([url]) => String(url));

/** Mount Rainier (46.85, -121.76), where terrain DEM elevation (~4366 m) differs sharply from site heights. */
const point = { latitude: 46.85, longitude: -121.76 };

const envelope = (elevation: number) => ({
  latitude: 46.75,
  longitude: -121.75,
  elevation,
  timezone: 'GMT',
  utc_offset_seconds: 0,
});

/**
 * One call per tool that accepts `elevation`, the body builder for its endpoint, and the
 * exact URL that call sends when `elevation` is omitted.
 */
const CALLS = [
  {
    tool: definitions.openmeteoGetForecastTool,
    input: { ...point, daily_variables: ['temperature_2m_min'], forecast_days: 1, timezone: 'GMT' },
    body: (elevation: number) => ({
      ...envelope(elevation),
      daily_units: { time: 'iso8601', temperature_2m_min: '°C' },
      daily: { time: ['2026-12-15'], temperature_2m_min: [-20.3] },
    }),
    omittedUrl:
      'https://api.open-meteo.com/v1/forecast?latitude=46.85&longitude=-121.76&daily=temperature_2m_min&forecast_days=1&past_days=0&temperature_unit=celsius&wind_speed_unit=kmh&precipitation_unit=mm&timezone=GMT',
  },
  {
    tool: definitions.openmeteoGetHistoricalTool,
    input: {
      ...point,
      start_date: '2024-11-01',
      end_date: '2024-11-02',
      models: ['era5'],
      daily_variables: ['temperature_2m_min'],
      timezone: 'GMT',
    },
    // Live capture: issue-129/captures/02-historical-era5-3400.txt
    body: (elevation: number) => ({
      ...envelope(elevation),
      daily_units: { time: 'iso8601', temperature_2m_min: '°C' },
      daily: { time: ['2024-11-01', '2024-11-02'], temperature_2m_min: [-13.7, -13.3] },
    }),
    omittedUrl:
      'https://archive-api.open-meteo.com/v1/archive?latitude=46.85&longitude=-121.76&daily=temperature_2m_min&models=era5&start_date=2024-11-01&end_date=2024-11-02&temperature_unit=celsius&wind_speed_unit=kmh&precipitation_unit=mm&timezone=GMT',
  },
  {
    tool: definitions.openmeteoGetEnsembleTool,
    input: {
      ...point,
      daily_variables: ['temperature_2m_min'],
      models: ['gem_global_ensemble'],
      forecast_days: 1,
      timezone: 'GMT',
    },
    body: (elevation: number) => ({
      ...envelope(elevation),
      daily_units: {
        time: 'iso8601',
        temperature_2m_min: '°C',
        temperature_2m_min_member01: '°C',
      },
      daily: {
        time: ['2026-12-15'],
        temperature_2m_min: [-16.6],
        temperature_2m_min_member01: [-15.8],
      },
    }),
    omittedUrl:
      'https://ensemble-api.open-meteo.com/v1/ensemble?latitude=46.85&longitude=-121.76&daily=temperature_2m_min&models=gem_global_ensemble&forecast_days=1&past_days=0&temperature_unit=celsius&wind_speed_unit=kmh&precipitation_unit=mm&timezone=GMT',
  },
  {
    tool: definitions.openmeteoGetClimateTool,
    input: {
      ...point,
      start_date: '2040-07-01',
      end_date: '2040-07-01',
      models: ['MRI_AGCM3_2_S'],
      daily_variables: ['temperature_2m_max'],
      timezone: 'GMT',
    },
    body: (elevation: number) => ({
      ...envelope(elevation),
      daily_units: { time: 'iso8601', temperature_2m_max: '°C' },
      daily: { time: ['2040-07-01'], temperature_2m_max: [28.7] },
    }),
    omittedUrl:
      'https://climate-api.open-meteo.com/v1/climate?latitude=46.85&longitude=-121.76&start_date=2040-07-01&end_date=2040-07-01&daily=temperature_2m_max&models=MRI_AGCM3_2_S&temperature_unit=celsius&wind_speed_unit=kmh&precipitation_unit=mm&timezone=GMT',
  },
] as const;

/** The three tools whose endpoints do not accept an elevation override. */
const WITHOUT_ELEVATION = [
  {
    tool: definitions.openmeteoGetMarineTool,
    input: { latitude: 37.49, longitude: -122.5, hourly_variables: ['wave_height'] },
  },
  {
    tool: definitions.openmeteoGetAirQualityTool,
    input: { latitude: 47.61, longitude: -122.33, hourly_variables: ['pm2_5'] },
  },
  {
    tool: definitions.openmeteoGetFloodTool,
    input: { latitude: 47.61, longitude: -122.33, daily_variables: ['river_discharge'] },
  },
] as const;

type AnyDefinition = Parameters<typeof runToolContract>[0];

/** Runs `tool` with `input` through the production-shaped pipeline. */
const call = (tool: AnyDefinition, input: Record<string, unknown>) =>
  runToolContract(tool, input as Parameters<typeof runToolContract>[1]);

describe('elevation input wiring (#129)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', fetchMock);
    initOpenMeteoService();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(CALLS)(
    '$tool.name sends the exact same upstream URL when elevation is omitted',
    async ({ tool, input, body, omittedUrl }) => {
      fetchMock.mockImplementation(() => Promise.resolve(Response.json(body(4366))));

      const result = await call(tool, input);

      expect(result.isError).toBeFalsy();
      expect(requestedUrls()).toEqual([omittedUrl]);
    },
  );

  it.each(
    CALLS.flatMap((toolCall) =>
      [0, -430, -500, 3400, 3400.5, 9000].map((elevation) => ({ ...toolCall, elevation })),
    ),
  )(
    '$tool.name forwards elevation=$elevation verbatim and renders it on both surfaces',
    async ({ tool, input, body, elevation }) => {
      fetchMock.mockImplementation(() => Promise.resolve(Response.json(body(elevation))));

      const result = await call(tool, { ...input, elevation });

      expect(result.isError).toBeFalsy();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const sent = new URL(requestedUrls()[0] ?? '');
      expect(sent.searchParams.getAll('elevation')).toEqual([String(elevation)]);
      expect((result.structuredContent as { elevation: number }).elevation).toBe(elevation);
      expect(firstText(result.content)).toContain(`**Elevation:** ${elevation}m`);
    },
  );

  it.each(
    CALLS.flatMap((toolCall) => [
      { ...toolCall, elevation: -500.1, bound: '-500' },
      { ...toolCall, elevation: 9000.1, bound: '9000' },
    ]),
  )(
    '$tool.name rejects out-of-range elevation=$elevation naming bound $bound before any request',
    async ({ tool, input, elevation, bound }) => {
      const result = await call(tool, { ...input, elevation });

      expect(result.isError).toBe(true);
      const error = (result.structuredContent as { error: WireError }).error;
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.message).toContain('elevation');
      expect(error.message).toContain(bound);
      expect(error.message).not.toContain('Unrecognized key');
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it.each(CALLS)(
    '$tool.name rejects string "nan" for elevation before any request (non-goal)',
    async ({ tool, input }) => {
      const result = await call(tool, { ...input, elevation: 'nan' });

      expect(result.isError).toBe(true);
      const error = (result.structuredContent as { error: WireError }).error;
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.message).toContain('elevation');
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it.each(CALLS)('$tool.name describes input and output elevation accurately', ({ tool }) => {
    const inputDesc = tool.input.shape.elevation?.description ?? '';
    expect(inputDesc).toContain('-500');
    expect(inputDesc).toContain('9000');
    // What moves with the height, and what decides whether another cell answers (#134).
    expect(inputDesc).not.toMatch(/unaffected/i);
    expect(inputDesc).toContain('about 0.65 °C per 100 m');
    expect(inputDesc).toContain('dew point and surface pressure move with it');
    expect(inputDesc).toContain(
      'On most forecast, historical, and ensemble models, rain and snowfall are split again at the adjusted temperature',
    );
    expect(inputDesc).toContain(
      'can change any variable, wind and total precipitation included; cell_selection "nearest" keeps the cell fixed',
    );
    // One description serves all four tools, and each takes the input it points to.
    expect(inputDesc).toBe(definitions.openmeteoGetForecastTool.input.shape.elevation.description);
    expect(tool.input.shape.cell_selection.description).toContain('nearest');

    const outputDesc = tool.output.shape.elevation.description ?? '';
    expect(outputDesc).toMatch(/downscaling/i);
    expect(outputDesc).toMatch(/requested/i);
    expect(outputDesc).toMatch(/terrain/i);
  });

  it.each(WITHOUT_ELEVATION)(
    '$tool.name still rejects elevation by name and sends nothing',
    async ({ tool, input }) => {
      const result = await call(tool, { ...input, elevation: 1000 });

      expect(result.isError).toBe(true);
      const error = (result.structuredContent as { error: WireError }).error;
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.message).toContain('Unrecognized key: "elevation"');
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );
});

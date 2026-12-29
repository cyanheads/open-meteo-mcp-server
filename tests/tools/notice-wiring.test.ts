/**
 * @fileoverview Per-tool wiring of the notice mechanisms `response-notice.ts` owns. Each
 * of the seven weather tools renders its `notice` into `content[]` through
 * `renderNotice`, so a CommonMark parse reads back exactly `structuredContent.notice`;
 * historical, forecast, climate, marine, and ensemble hand the caller's model selection to the
 * coverage analysis, so a model that returned nothing for a variable another selected model
 * served is named instead of the location or window, and climate hands over its closed model
 * set, so a call naming every model is offered no other; a horizon or archive-start gap
 * under six null rows reaches the notice through each tool it was measured on; and the
 * daily-boundary and unresolvable-zone sentences of offset-suffixed timestamps reach it
 * through each tool that renders them; and the six tools that serve sunrise and sunset name
 * the polar dates, asking upstream for both from one request and returning only what the
 * caller asked for; and forecast and ensemble explain an `evapotranspiration` value withheld
 * for its sign without blaming coverage. The full value tables live in
 * `response-notice.test.ts`, `instant-offsets.test.ts`, `polar-days.test.ts`, and
 * `evapotranspiration.test.ts`; this file proves one case per side of each branch, per tool.
 * @module tests/tools/notice-wiring.test
 */

import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openmeteoGetAirQualityTool } from '@/mcp-server/tools/definitions/get-air-quality.tool.js';
import { openmeteoGetClimateTool } from '@/mcp-server/tools/definitions/get-climate.tool.js';
import { openmeteoGetEnsembleTool } from '@/mcp-server/tools/definitions/get-ensemble.tool.js';
import { openmeteoGetFloodTool } from '@/mcp-server/tools/definitions/get-flood.tool.js';
import { openmeteoGetForecastTool } from '@/mcp-server/tools/definitions/get-forecast.tool.js';
import { openmeteoGetHistoricalTool } from '@/mcp-server/tools/definitions/get-historical.tool.js';
import { openmeteoGetMarineTool } from '@/mcp-server/tools/definitions/get-marine.tool.js';
import { openmeteoGetSeasonalTool } from '@/mcp-server/tools/definitions/get-seasonal.tool.js';
import {
  ARCHIVE_MODELS,
  CLIMATE_MODELS,
  ENSEMBLE_MODELS,
  FORECAST_MODELS,
  MARINE_MODELS,
} from '@/mcp-server/tools/model-catalog.js';
import { renderedText } from '../helpers/commonmark.js';
import { trailerOf } from '../helpers/content.js';

const service = vi.hoisted(() => ({
  getAirQuality: vi.fn(),
  getClimate: vi.fn(),
  getEnsemble: vi.fn(),
  getFlood: vi.fn(),
  getForecast: vi.fn(),
  getHistorical: vi.fn(),
  getMarine: vi.fn(),
  getSeasonal: vi.fn(),
}));

vi.mock('@/services/open-meteo/open-meteo-service.js', () => ({
  getOpenMeteoService: () => service,
}));

// No canvas unless a test sets one: every fixture here is small enough to return inline.
let canvas: { acquire: ReturnType<typeof vi.fn> } | undefined;
const spillover = vi.fn();
vi.mock('@/services/canvas-accessor.js', () => ({ getCanvas: () => canvas }));
vi.mock('@cyanheads/mcp-ts-core/canvas', async (importActual) => ({
  ...(await importActual<typeof import('@cyanheads/mcp-ts-core/canvas')>()),
  spillover: (...args: unknown[]) => spillover(...args),
}));

type CallToolResult = Awaited<ReturnType<typeof runToolContract>>;

/** `count` consecutive ISO dates from `from`. */
const dates = (count: number, from: string): string[] => {
  const start = new Date(`${from}T00:00:00Z`).getTime();
  return Array.from({ length: count }, (_, i) =>
    new Date(start + i * 86_400_000).toISOString().slice(0, 10),
  );
};

/** `count` consecutive hourly ISO timestamps from `from`. */
const hours = (count: number, from: string): string[] => {
  const start = new Date(`${from}:00Z`).getTime();
  return Array.from({ length: count }, (_, i) =>
    new Date(start + i * 3_600_000).toISOString().slice(0, 16),
  );
};

const ENVELOPE = {
  latitude: 47.6,
  longitude: -122.33,
  elevation: 50,
  generationtime_ms: 1,
  utc_offset_seconds: 0,
  timezone: 'GMT',
  timezone_abbreviation: 'GMT',
};

const POINT = { latitude: 47.6, longitude: -122.33 };

/** The `structuredContent.notice` a result carries, failing the test when it has none. */
const noticeOf = (result: CallToolResult): string => {
  expect(result.isError).toBeFalsy();
  const notice = (result.structuredContent as { notice?: unknown }).notice;
  expect(typeof notice).toBe('string');
  return notice as string;
};

// --- notice rendering --------------------------------------------------------

/**
 * One call per tool whose response carries a column upstream reported with the unit
 * "undefined" under a Markdown-active name. `_x_` is emphasis to a CommonMark parse when
 * it sits between spaces, so a notice echoing it unescaped reads back as `x`.
 */
const EMPHASIS_NAME = '_x_';

const daily2 = dates(2, '2026-11-09');
const hourly2 = hours(2, '2026-11-09T00:00');

const RENDER_CASES = [
  {
    name: 'openmeteo_get_forecast',
    run: () => {
      service.getForecast.mockResolvedValue({
        ...ENVELOPE,
        daily_units: { time: 'iso8601', temperature_2m_max: '°C', [EMPHASIS_NAME]: 'undefined' },
        daily: { time: daily2, temperature_2m_max: [10, 11], [EMPHASIS_NAME]: [null, null] },
      });
      return runToolContract(openmeteoGetForecastTool, {
        ...POINT,
        daily_variables: ['temperature_2m_max'],
        forecast_days: 2,
      });
    },
  },
  {
    name: 'openmeteo_get_historical',
    run: () => {
      service.getHistorical.mockResolvedValue({
        ...ENVELOPE,
        daily_units: { time: 'iso8601', temperature_2m_max: '°C', [EMPHASIS_NAME]: 'undefined' },
        daily: { time: daily2, temperature_2m_max: [10, 11], [EMPHASIS_NAME]: [null, null] },
      });
      return runToolContract(openmeteoGetHistoricalTool, {
        ...POINT,
        start_date: daily2[0] as string,
        end_date: daily2[1] as string,
        daily_variables: ['temperature_2m_max'],
      });
    },
  },
  {
    name: 'openmeteo_get_marine',
    run: () => {
      service.getMarine.mockResolvedValue({
        ...ENVELOPE,
        daily_units: { time: 'iso8601', wave_height_max: 'm', [EMPHASIS_NAME]: 'undefined' },
        daily: { time: daily2, wave_height_max: [1.2, 1.4], [EMPHASIS_NAME]: [null, null] },
      });
      return runToolContract(openmeteoGetMarineTool, {
        ...POINT,
        daily_variables: ['wave_height_max'],
        forecast_days: 2,
      });
    },
  },
  {
    name: 'openmeteo_get_air_quality',
    run: () => {
      service.getAirQuality.mockResolvedValue({
        ...ENVELOPE,
        hourly_units: { time: 'iso8601', pm2_5: 'μg/m³', [EMPHASIS_NAME]: 'undefined' },
        hourly: { time: hourly2, pm2_5: [4.1, 4.2], [EMPHASIS_NAME]: [null, null] },
      });
      return runToolContract(openmeteoGetAirQualityTool, {
        ...POINT,
        hourly_variables: ['pm2_5'],
        forecast_days: 1,
      });
    },
  },
  {
    name: 'openmeteo_get_ensemble',
    run: () => {
      service.getEnsemble.mockResolvedValue({
        ...ENVELOPE,
        daily_units: {
          time: 'iso8601',
          temperature_2m_max: '°C',
          temperature_2m_max_member01: '°C',
          [EMPHASIS_NAME]: 'undefined',
        },
        daily: {
          time: daily2,
          temperature_2m_max: [10, 11],
          temperature_2m_max_member01: [10.5, 11.5],
          [EMPHASIS_NAME]: [null, null],
        },
      });
      return runToolContract(openmeteoGetEnsembleTool, {
        ...POINT,
        daily_variables: ['temperature_2m_max'],
        forecast_days: 2,
      });
    },
  },
  {
    name: 'openmeteo_get_flood',
    run: () => {
      service.getFlood.mockResolvedValue({
        ...ENVELOPE,
        daily_units: { time: 'iso8601', river_discharge: 'm³/s', [EMPHASIS_NAME]: 'undefined' },
        daily: { time: daily2, river_discharge: [120, 118], [EMPHASIS_NAME]: [null, null] },
      });
      return runToolContract(openmeteoGetFloodTool, {
        ...POINT,
        daily_variables: ['river_discharge'],
        forecast_days: 2,
      });
    },
  },
  {
    name: 'openmeteo_get_climate',
    run: () => {
      service.getClimate.mockResolvedValue({
        ...ENVELOPE,
        daily_units: { time: 'iso8601', temperature_2m_max: '°C', [EMPHASIS_NAME]: 'undefined' },
        daily: { time: daily2, temperature_2m_max: [10, 11], [EMPHASIS_NAME]: [null, null] },
      });
      return runToolContract(openmeteoGetClimateTool, {
        ...POINT,
        start_date: daily2[0] as string,
        end_date: daily2[1] as string,
        daily_variables: ['temperature_2m_max'],
      });
    },
  },
  {
    // The seasonal endpoint never answers with the unit "undefined"; a null column is named.
    name: 'openmeteo_get_seasonal',
    run: () => {
      service.getSeasonal.mockResolvedValue({
        ...ENVELOPE,
        monthly_units: { time: 'iso8601', temperature_2m_anomaly: 'K', [EMPHASIS_NAME]: 'K' },
        monthly: {
          time: ['2026-12-01', '2027-01-01'],
          temperature_2m_anomaly: [1.6, 1.3],
          [EMPHASIS_NAME]: [null, null],
        },
      });
      return runToolContract(openmeteoGetSeasonalTool, {
        ...POINT,
        monthly_variables: ['temperature_2m_anomaly', EMPHASIS_NAME],
      });
    },
  },
] as const;

describe('notice rendering in content[]', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('quotes a notice with no Markdown-active text as it always has', async () => {
    service.getHistorical.mockResolvedValue({
      ...ENVELOPE,
      daily_units: { time: 'iso8601', temperature_2m_max: '°C', uv_index_max: 'undefined' },
      daily: { time: daily2, temperature_2m_max: [10, 11], uv_index_max: [null, null] },
    });
    const result = await runToolContract(openmeteoGetHistoricalTool, {
      ...POINT,
      start_date: daily2[0] as string,
      end_date: daily2[1] as string,
      daily_variables: ['temperature_2m_max'],
    });

    const notice = noticeOf(result);
    expect(notice).toBe(
      'uv_index_max returned no data — Open-Meteo reported the unit as "undefined", which means the archive parsed that name but serves no data for it. Drop it, or request it from the tool that serves that kind of variable: forecast-only variables (cape, visibility, uv_index, precipitation_probability, lifted_index, freezing_level_height, …) from archived forecast models in models here past 92 days (e.g. ncep_gfs_seamless, ukmo_seamless, dwd_icon_seamless, ecmwf_ifs025) or openmeteo_get_forecast (its past_days reaches 92 days back), historical uv_index also from openmeteo_get_air_quality with start_date/end_date (from August 2022, auto/cams_global), marine variables (wave_height, ocean_current_velocity, …) from openmeteo_get_marine, air-quality variables (pm2_5, ozone, …) from openmeteo_get_air_quality.',
    );
    expect(trailerOf(result)).toBe(`\n\n> ${notice}`);
  });

  it.each(RENDER_CASES)(
    '$name: content[] reads back exactly the stored notice',
    async ({ run }) => {
      const result = await run();

      const notice = noticeOf(result);
      // Stored as composed: the name as upstream returned it, nothing added for rendering.
      expect(notice).toContain(`${EMPHASIS_NAME} returned no data`);
      expect(notice).not.toMatch(/[\\`]/);
      expect(renderedText(trailerOf(result))).toBe(notice);
    },
  );
});

// --- model attribution of an all-null gap (#90) --------------------------------

describe('model attribution of an all-null coverage gap (#90)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const week = dates(7, '2020-06-01');
  const filled = (base: number) => week.map((_, row) => base + row);
  const empty = week.map(() => null);

  it('openmeteo_get_historical: names the empty model and the one that served the variable', async () => {
    // Live shape: era5_land carries no precipitation; era5 does. The second model also
    // returns snowfall_sum under the unit "undefined", which has its own sentence.
    service.getHistorical.mockResolvedValue({
      ...ENVELOPE,
      daily_units: {
        time: 'iso8601',
        temperature_2m_max_era5_land: '°C',
        precipitation_sum_era5_land: 'mm',
        snowfall_sum_era5_land: 'undefined',
        temperature_2m_max_era5: '°C',
        precipitation_sum_era5: 'mm',
        snowfall_sum_era5: 'cm',
      },
      daily: {
        time: week,
        temperature_2m_max_era5_land: filled(28),
        precipitation_sum_era5_land: empty,
        snowfall_sum_era5_land: empty,
        temperature_2m_max_era5: filled(27),
        precipitation_sum_era5: filled(0),
        snowfall_sum_era5: filled(0),
      },
    });

    const result = await runToolContract(openmeteoGetHistoricalTool, {
      ...POINT,
      start_date: week[0] as string,
      end_date: week[6] as string,
      daily_variables: ['temperature_2m_max', 'precipitation_sum', 'snowfall_sum'],
      models: ['era5_land', 'era5'],
    });

    expect(noticeOf(result)).toBe(
      'snowfall_sum_era5_land returned no data — Open-Meteo reported the unit as "undefined", ' +
        'which on a model-suffixed column means that model does not serve the variable: ' +
        'era5_land does not serve snowfall_sum. Read it from a model that serves it. ' +
        'era5_land returned no daily data for precipitation_sum_era5_land — all 7 values are ' +
        'null, while era5 returned values for the same variable. Read it from era5.',
    );
    expect(renderedText(trailerOf(result))).toBe(noticeOf(result));
  });

  it('openmeteo_get_historical: attributes the archive’s _archive_best_match columns to best_match', async () => {
    // Live shape: beside another model the archive suffixes Best Match `_archive_best_match`.
    service.getHistorical.mockResolvedValue({
      ...ENVELOPE,
      daily_units: {
        time: 'iso8601',
        temperature_2m_max_archive_best_match: '°C',
        temperature_2m_max_era5: '°C',
      },
      daily: {
        time: week,
        temperature_2m_max_archive_best_match: filled(28),
        temperature_2m_max_era5: filled(27),
      },
    });

    const result = await runToolContract(openmeteoGetHistoricalTool, {
      ...POINT,
      start_date: week[0] as string,
      end_date: week[6] as string,
      daily_variables: ['temperature_2m_max'],
      models: ['best_match', 'era5'],
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).not.toHaveProperty('notice');
  });

  it('openmeteo_get_historical: keeps the location-or-window sentence when no models were sent', async () => {
    service.getHistorical.mockResolvedValue({
      ...ENVELOPE,
      daily_units: { time: 'iso8601', temperature_2m_max: '°C', precipitation_sum: 'mm' },
      daily: { time: week, temperature_2m_max: filled(28), precipitation_sum: empty },
    });

    const result = await runToolContract(openmeteoGetHistoricalTool, {
      ...POINT,
      start_date: week[0] as string,
      end_date: week[6] as string,
      daily_variables: ['temperature_2m_max', 'precipitation_sum'],
    });

    expect(noticeOf(result)).toBe(
      'No daily data for precipitation_sum anywhere in the requested window — all 7 values are ' +
        'null even though the units are real, so this location or the requested window falls ' +
        'outside this dataset’s coverage rather than the names being unserved.',
    );
  });

  const day = hours(24, '2026-11-09T00:00');

  it('openmeteo_get_forecast: names the empty model and the one that served the variable', async () => {
    service.getForecast.mockResolvedValue({
      ...ENVELOPE,
      hourly_units: {
        time: 'iso8601',
        temperature_2m_dwd_icon_seamless: '°C',
        visibility_dwd_icon_seamless: 'm',
        temperature_2m_ncep_hrrr_conus: '°C',
        visibility_ncep_hrrr_conus: 'm',
      },
      hourly: {
        time: day,
        temperature_2m_dwd_icon_seamless: day.map(() => 9),
        visibility_dwd_icon_seamless: day.map(() => null),
        temperature_2m_ncep_hrrr_conus: day.map(() => 9.5),
        visibility_ncep_hrrr_conus: day.map(() => 16_200),
      },
    });

    const result = await runToolContract(openmeteoGetForecastTool, {
      ...POINT,
      hourly_variables: ['temperature_2m', 'visibility'],
      models: ['dwd_icon_seamless', 'ncep_hrrr_conus'],
      forecast_days: 1,
    });

    expect(noticeOf(result)).toBe(
      'dwd_icon_seamless returned no hourly data for visibility_dwd_icon_seamless — all 24 values ' +
        'are null, while ncep_hrrr_conus returned values for the same variable. Read it from ' +
        'ncep_hrrr_conus.',
    );
  });

  it('openmeteo_get_forecast: keeps the location-or-window sentence when no models were sent', async () => {
    service.getForecast.mockResolvedValue({
      ...ENVELOPE,
      hourly_units: { time: 'iso8601', temperature_2m: '°C', visibility: 'm' },
      hourly: { time: day, temperature_2m: day.map(() => 9), visibility: day.map(() => null) },
    });

    const result = await runToolContract(openmeteoGetForecastTool, {
      ...POINT,
      hourly_variables: ['temperature_2m', 'visibility'],
      forecast_days: 1,
    });

    expect(noticeOf(result)).toBe(
      'No hourly data for visibility anywhere in the requested window — all 24 values are null ' +
        'even though the units are real, so this location or the requested window falls outside ' +
        'this dataset’s coverage rather than the names being unserved.',
    );
  });

  it('openmeteo_get_climate: names the empty model and the one that served the variables', async () => {
    service.getClimate.mockResolvedValue({
      ...ENVELOPE,
      daily_units: {
        time: 'iso8601',
        temperature_2m_max_CMCC_CM2_VHR4: '°C',
        rain_sum_CMCC_CM2_VHR4: 'mm',
        shortwave_radiation_sum_CMCC_CM2_VHR4: 'MJ/m²',
        temperature_2m_max_MRI_AGCM3_2_S: '°C',
        rain_sum_MRI_AGCM3_2_S: 'mm',
        shortwave_radiation_sum_MRI_AGCM3_2_S: 'MJ/m²',
      },
      daily: {
        time: week,
        temperature_2m_max_CMCC_CM2_VHR4: filled(28),
        rain_sum_CMCC_CM2_VHR4: empty,
        shortwave_radiation_sum_CMCC_CM2_VHR4: empty,
        temperature_2m_max_MRI_AGCM3_2_S: filled(27),
        rain_sum_MRI_AGCM3_2_S: filled(0),
        shortwave_radiation_sum_MRI_AGCM3_2_S: filled(20),
      },
    });

    const result = await runToolContract(openmeteoGetClimateTool, {
      ...POINT,
      start_date: week[0] as string,
      end_date: week[6] as string,
      daily_variables: ['temperature_2m_max', 'rain_sum', 'shortwave_radiation_sum'],
      models: ['CMCC_CM2_VHR4', 'MRI_AGCM3_2_S'],
    });

    expect(noticeOf(result)).toBe(
      'CMCC_CM2_VHR4 returned no daily data for rain_sum_CMCC_CM2_VHR4, ' +
        'shortwave_radiation_sum_CMCC_CM2_VHR4 — all 7 values are null, while MRI_AGCM3_2_S ' +
        'returned values for the same variables. Read them from MRI_AGCM3_2_S.',
    );
  });

  it('openmeteo_get_climate: keeps the location-or-window sentence when no models were sent', async () => {
    service.getClimate.mockResolvedValue({
      ...ENVELOPE,
      daily_units: { time: 'iso8601', temperature_2m_max: '°C', rain_sum: 'mm' },
      daily: { time: week, temperature_2m_max: filled(28), rain_sum: empty },
    });

    const result = await runToolContract(openmeteoGetClimateTool, {
      ...POINT,
      start_date: week[0] as string,
      end_date: week[6] as string,
      daily_variables: ['temperature_2m_max', 'rain_sum'],
    });

    expect(noticeOf(result)).toBe(
      'No daily data for rain_sum anywhere in the requested window — all 7 values are null even ' +
        'though the units are real, so this location or the requested window falls outside this ' +
        'dataset’s coverage rather than the names being unserved.',
    );
  });

  it('openmeteo_get_ensemble: names the empty model and the one that served the variable (#98)', async () => {
    // Beside another model each column ends in its model's name, the member token first;
    // ncep_gefs025's snow_depth columns come back all null under a real unit.
    service.getEnsemble.mockResolvedValue({
      ...ENVELOPE,
      hourly_units: {
        time: 'iso8601',
        snow_depth_ecmwf_ifs025_ensemble: 'm',
        snow_depth_member01_ecmwf_ifs025_ensemble: 'm',
        snow_depth_ncep_gefs025: 'm',
        snow_depth_member01_ncep_gefs025: 'm',
      },
      hourly: {
        time: day,
        snow_depth_ecmwf_ifs025_ensemble: day.map(() => 0.2),
        snow_depth_member01_ecmwf_ifs025_ensemble: day.map(() => 0.3),
        snow_depth_ncep_gefs025: day.map(() => null),
        snow_depth_member01_ncep_gefs025: day.map(() => null),
      },
    });

    const result = await runToolContract(openmeteoGetEnsembleTool, {
      ...POINT,
      hourly_variables: ['snow_depth'],
      models: 'ecmwf_ifs025_ensemble,ncep_gefs025',
      forecast_days: 1,
    });

    expect(noticeOf(result)).toBe(
      'This response carries 2 ensemble models, so every column ends in the name of its model: ' +
        'snow_depth_ecmwf_ifs025_ensemble is the control run of ecmwf_ifs025_ensemble and ' +
        'snow_depth_member01_ecmwf_ifs025_ensemble its member 01. Members per model, control ' +
        'runs not counted: ecmwf_ifs025_ensemble 1, ncep_gefs025 1; member_count is their sum. ' +
        'ncep_gefs025 returned no hourly data for snow_depth_ncep_gefs025 — all 24 values are ' +
        'null, while ecmwf_ifs025_ensemble returned values for the same variable. Read it from ' +
        'ecmwf_ifs025_ensemble.',
    );
    expect(renderedText(trailerOf(result))).toBe(noticeOf(result));
  });

  it('openmeteo_get_ensemble: keeps the location-or-window sentence for one model', async () => {
    service.getEnsemble.mockResolvedValue({
      ...ENVELOPE,
      hourly_units: {
        time: 'iso8601',
        temperature_2m: '°C',
        temperature_2m_member01: '°C',
        snow_depth: 'm',
        snow_depth_member01: 'm',
      },
      hourly: {
        time: day,
        temperature_2m: day.map(() => 9),
        temperature_2m_member01: day.map(() => 9.5),
        snow_depth: day.map(() => null),
        snow_depth_member01: day.map(() => null),
      },
    });

    const result = await runToolContract(openmeteoGetEnsembleTool, {
      ...POINT,
      hourly_variables: ['temperature_2m', 'snow_depth'],
      forecast_days: 1,
    });

    expect(noticeOf(result)).toBe(
      'No hourly data for snow_depth anywhere in the requested window — all 24 values are null ' +
        'even though the units are real, so this location or the requested window falls outside ' +
        'this dataset’s coverage rather than the names being unserved.',
    );
  });

  /*
   * Each tool hands its default model to the coverage analysis: a call naming that model
   * is not told to omit models, which would read the same model again; a call naming
   * another model still is.
   */
  const ANOTHER = 'Try another model.';
  const OR_OMIT = 'Try another model, or omit models to use the default.';
  const window = { start_date: week[0] as string, end_date: week[6] as string };

  /** One daily variable, every value null under a real unit. */
  const emptyDaily = (variable: string, unit: string) => ({
    ...ENVELOPE,
    daily_units: { time: 'iso8601', [variable]: unit },
    daily: { time: week, [variable]: empty },
  });

  const callClimate = (models: string[]) => {
    service.getClimate.mockResolvedValue(emptyDaily('rain_sum', 'mm'));
    return runToolContract(openmeteoGetClimateTool, {
      ...POINT,
      ...window,
      daily_variables: ['rain_sum'],
      models,
    });
  };
  const callHistorical = (models: string[]) => {
    service.getHistorical.mockResolvedValue(emptyDaily('precipitation_sum', 'mm'));
    return runToolContract(openmeteoGetHistoricalTool, {
      ...POINT,
      ...window,
      daily_variables: ['precipitation_sum'],
      models,
    });
  };
  const callForecast = (models: string[]) => {
    service.getForecast.mockResolvedValue(emptyDaily('precipitation_sum', 'mm'));
    return runToolContract(openmeteoGetForecastTool, {
      ...POINT,
      daily_variables: ['precipitation_sum'],
      forecast_days: 7,
      models,
    });
  };
  const callMarine = (models: string[]) => {
    service.getMarine.mockResolvedValue(emptyDaily('wave_height_max', 'm'));
    return runToolContract(openmeteoGetMarineTool, {
      ...POINT,
      daily_variables: ['wave_height_max'],
      forecast_days: 7,
      models,
    });
  };
  /** Two models, each with its control run and one member null under a real unit. */
  const callEnsemble = (models: string[]) => {
    const columns = models.flatMap((model) => [
      `snow_depth_${model}`,
      `snow_depth_member01_${model}`,
    ]);
    service.getEnsemble.mockResolvedValue({
      ...ENVELOPE,
      hourly_units: { time: 'iso8601', ...Object.fromEntries(columns.map((c) => [c, 'm'])) },
      hourly: { time: day, ...Object.fromEntries(columns.map((c) => [c, day.map(() => null)])) },
    });
    return runToolContract(openmeteoGetEnsembleTool, {
      ...POINT,
      hourly_variables: ['snow_depth'],
      models: models.join(','),
      forecast_days: 1,
    });
  };

  it.each([
    ['openmeteo_get_climate', ['MRI_AGCM3_2_S'], callClimate, ANOTHER],
    ['openmeteo_get_climate', ['EC_Earth3P_HR'], callClimate, OR_OMIT],
    ['openmeteo_get_historical', ['best_match'], callHistorical, ANOTHER],
    ['openmeteo_get_historical', ['era5_land'], callHistorical, OR_OMIT],
    ['openmeteo_get_forecast', ['best_match'], callForecast, ANOTHER],
    ['openmeteo_get_forecast', ['ecmwf_ifs025'], callForecast, OR_OMIT],
    ['openmeteo_get_marine', ['best_match'], callMarine, ANOTHER],
    ['openmeteo_get_marine', ['ecmwf_wam'], callMarine, OR_OMIT],
    ['openmeteo_get_ensemble', ['ecmwf_ifs025_ensemble', 'ncep_gefs025'], callEnsemble, ANOTHER],
    ['openmeteo_get_ensemble', ['gem_global_ensemble', 'ncep_gefs025'], callEnsemble, OR_OMIT],
  ] as const)(
    '%s: models %j gives an empty variable only remedies that change the request',
    async (_tool, models, call, remedy) => {
      const result = await call([...models]);

      // Every fixture empties one column per model, so the sentence names each model once.
      const carry = models.length === 1 ? 'does not carry it' : 'do not carry them';
      const notice = noticeOf(result);
      expect(notice).toContain(`or ${models.join(', ')} ${carry}. ${remedy}`);
      if (remedy === ANOTHER) expect(notice).not.toContain('omit models');
      expect(renderedText(trailerOf(result))).toBe(notice);
    },
  );

  /*
   * The climate tool hands over its closed set of seven CMIP6 models, so a call naming all
   * of them is offered no other model. Every other tool's catalog is open — upstream serves
   * names it does not list — so a call naming each documented model keeps the remedy.
   */
  const window3 = dates(3, '2040-01-01');

  /** Live shape: 0, -140 with cell_selection "sea" — every model's soil moisture null under m³/m³. */
  const callClimateAtSea = (models: readonly string[]) => {
    const columns = models.flatMap((model) => [
      [`temperature_2m_max_${model}`, '°C', [26.6, 26.7, 26.6]],
      [`soil_moisture_0_to_10cm_mean_${model}`, 'm³/m³', [null, null, null]],
    ]);
    service.getClimate.mockResolvedValue({
      ...ENVELOPE,
      daily_units: {
        time: 'iso8601',
        ...Object.fromEntries(columns.map(([column, unit]) => [column, unit])),
      },
      daily: {
        time: window3,
        ...Object.fromEntries(columns.map(([column, , values]) => [column, values])),
      },
    });
    return runToolContract(openmeteoGetClimateTool, {
      latitude: 0,
      longitude: -140,
      start_date: '2040-01-01',
      end_date: '2040-01-03',
      daily_variables: ['temperature_2m_max', 'soil_moisture_0_to_10cm_mean'],
      models: [...models],
      cell_selection: 'sea',
    });
  };

  const SOIL_ALL_NULL =
    'No daily data for soil_moisture_0_to_10cm_mean_CMCC_CM2_VHR4, soil_moisture_0_to_10cm_mean_FGOALS_f3_H, soil_moisture_0_to_10cm_mean_HiRAM_SIT_HR, soil_moisture_0_to_10cm_mean_MRI_AGCM3_2_S, and';

  it('openmeteo_get_climate: a call naming all seven models gets no other model to try', async () => {
    const result = await callClimateAtSea(CLIMATE_MODELS);

    expect(noticeOf(result)).toBe(
      `${SOIL_ALL_NULL} 3 more anywhere in the requested window — all 3 values are null even though the units are real, so this location or the requested window falls outside this dataset’s coverage, or CMCC_CM2_VHR4, FGOALS_f3_H, HiRAM_SIT_HR, MRI_AGCM3_2_S, and 3 more do not carry them.`,
    );
    expect(renderedText(trailerOf(result))).toBe(noticeOf(result));
  });

  it('openmeteo_get_climate: a call naming six of the seven models keeps another model', async () => {
    const result = await callClimateAtSea(CLIMATE_MODELS.filter((m) => m !== 'NICAM16_8S'));

    expect(noticeOf(result)).toBe(
      `${SOIL_ALL_NULL} 2 more anywhere in the requested window — all 3 values are null even though the units are real, so this location or the requested window falls outside this dataset’s coverage, or CMCC_CM2_VHR4, FGOALS_f3_H, HiRAM_SIT_HR, MRI_AGCM3_2_S, and 2 more do not carry them. ${ANOTHER}`,
    );
    expect(renderedText(trailerOf(result))).toBe(noticeOf(result));
  });

  /** One daily variable, every requested model's column null under a real unit. */
  const emptyDailyPerModel = (variable: string, unit: string, models: readonly string[]) => ({
    ...ENVELOPE,
    daily_units: {
      time: 'iso8601',
      ...Object.fromEntries(models.map((model) => [`${variable}_${model}`, unit])),
    },
    daily: {
      time: week,
      ...Object.fromEntries(models.map((model) => [`${variable}_${model}`, empty])),
    },
  });

  it.each([
    [
      'openmeteo_get_historical',
      ARCHIVE_MODELS.map((m) => m.name),
      (models: string[]) => {
        service.getHistorical.mockResolvedValue(
          emptyDailyPerModel('precipitation_sum', 'mm', models),
        );
        return runToolContract(openmeteoGetHistoricalTool, {
          ...POINT,
          ...window,
          daily_variables: ['precipitation_sum'],
          models,
        });
      },
    ],
    [
      'openmeteo_get_forecast',
      [...FORECAST_MODELS],
      (models: string[]) => {
        service.getForecast.mockResolvedValue(
          emptyDailyPerModel('precipitation_sum', 'mm', models),
        );
        return runToolContract(openmeteoGetForecastTool, {
          ...POINT,
          daily_variables: ['precipitation_sum'],
          forecast_days: 7,
          models,
        });
      },
    ],
    [
      'openmeteo_get_marine',
      MARINE_MODELS.map((m) => m.name),
      (models: string[]) => {
        service.getMarine.mockResolvedValue(emptyDailyPerModel('wave_height_max', 'm', models));
        return runToolContract(openmeteoGetMarineTool, {
          ...POINT,
          daily_variables: ['wave_height_max'],
          forecast_days: 7,
          models,
        });
      },
    ],
    ['openmeteo_get_ensemble', ENSEMBLE_MODELS.map((m) => m.name), callEnsemble],
  ] as const)(
    '%s: a call naming every documented model keeps another model, since its catalog is open',
    async (_tool, models, call) => {
      const result = await call([...models]);

      const notice = noticeOf(result);
      expect(notice).toContain(` more do not carry them. ${ANOTHER}`);
      expect(notice).not.toContain('omit models');
      expect(renderedText(trailerOf(result))).toBe(notice);
    },
  );
});

// --- short-window edge gaps (#91) --------------------------------------------

describe('a horizon or archive-start gap under six null rows (#91)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('openmeteo_get_ensemble: names where a 35-day pull’s data ends (1 trailing row of 35)', async () => {
    // Live: ncep_gefs05 over 35 days leaves the last daily row null on every member.
    const time = dates(35, '2026-11-09');
    const member = (base: number) => time.map((_, row) => (row < 34 ? base + row / 10 : null));
    service.getEnsemble.mockResolvedValue({
      ...ENVELOPE,
      daily_units: {
        time: 'iso8601',
        temperature_2m_max: '°C',
        temperature_2m_max_member01: '°C',
        temperature_2m_max_member02: '°C',
      },
      daily: {
        time,
        temperature_2m_max: member(8),
        temperature_2m_max_member01: member(9),
        temperature_2m_max_member02: member(10),
      },
    });

    const result = await runToolContract(openmeteoGetEnsembleTool, {
      ...POINT,
      daily_variables: ['temperature_2m_max'],
      models: 'ncep_gefs05',
      forecast_days: 35,
    });

    expect(noticeOf(result)).toBe(
      'Partial daily coverage for temperature_2m_max: data runs 2026-11-09 to 2026-12-12, and 1 ' +
        'of 35 rows is null.',
    );
  });

  it('openmeteo_get_forecast: names a regional model’s horizon on a 3-day pull (1 trailing row of 3)', async () => {
    const time = dates(3, '2026-11-09');
    service.getForecast.mockResolvedValue({
      ...ENVELOPE,
      daily_units: {
        time: 'iso8601',
        temperature_2m_max_ecmwf_ifs025: '°C',
        temperature_2m_max_ncep_hrrr_conus: '°C',
      },
      daily: {
        time,
        temperature_2m_max_ecmwf_ifs025: [9, 10, 11],
        temperature_2m_max_ncep_hrrr_conus: [9.5, 10.5, null],
      },
    });

    const result = await runToolContract(openmeteoGetForecastTool, {
      ...POINT,
      daily_variables: ['temperature_2m_max'],
      models: ['ecmwf_ifs025', 'ncep_hrrr_conus'],
      forecast_days: 3,
    });

    expect(noticeOf(result)).toBe(
      'Partial daily coverage for temperature_2m_max_ncep_hrrr_conus: data runs 2026-11-09 to ' +
        '2026-11-10, and 1 of 3 rows is null.',
    );
  });

  it('openmeteo_get_historical: names where ERA5’s lag ends a 100-day window (5 trailing rows)', async () => {
    const time = dates(100, '2026-08-01');
    service.getHistorical.mockResolvedValue({
      ...ENVELOPE,
      daily_units: { time: 'iso8601', temperature_2m_max: '°C' },
      daily: { time, temperature_2m_max: time.map((_, row) => (row < 95 ? 20 : null)) },
    });

    const result = await runToolContract(openmeteoGetHistoricalTool, {
      ...POINT,
      start_date: time[0] as string,
      end_date: time[99] as string,
      daily_variables: ['temperature_2m_max'],
      models: ['era5'],
    });

    expect(noticeOf(result)).toBe(
      'Partial daily coverage for temperature_2m_max: data runs 2026-08-01 to 2026-11-03, and 5 ' +
        'of 100 rows are null.',
    );
  });
});

// --- the plane of a tilted variable (#101) ------------------------------------

/*
 * `tiltNotice` lives in `tilt-input.ts`, beside the inputs, and is tabled in
 * tilt-input.test.ts. Here: each tool that serves global_tilted_irradiance composes it
 * into the notice, and content[] reads it back exactly — underscores and all.
 */
describe('the plane of a tilted variable (#101)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const HORIZONTAL =
    'global_tilted_irradiance was computed for a horizontal surface because tilt was not set: the same irradiance as shortwave_radiation. Set tilt (degrees from horizontal, 0–90) and azimuth (0 south, -90 east, 90 west, ±180 north) for the plane of a tilted panel.';

  /** Two hours of an untilted global_tilted_irradiance column from `from`. */
  const tiltedBlock = (from: string) => ({
    hourly_units: { time: 'iso8601', global_tilted_irradiance: 'W/m²' },
    hourly: { time: hours(2, from), global_tilted_irradiance: [594, 616] },
  });

  it('openmeteo_get_forecast: names the horizontal surface on both surfaces', async () => {
    service.getForecast.mockResolvedValue({ ...ENVELOPE, ...tiltedBlock('2026-11-16T12:00') });

    const result = await runToolContract(openmeteoGetForecastTool, {
      ...POINT,
      hourly_variables: ['global_tilted_irradiance'],
      forecast_days: 1,
    });

    expect(noticeOf(result)).toBe(HORIZONTAL);
    expect(renderedText(trailerOf(result))).toBe(HORIZONTAL);
  });

  it('openmeteo_get_historical: names the horizontal surface on both surfaces', async () => {
    service.getHistorical.mockResolvedValue({ ...ENVELOPE, ...tiltedBlock('2025-12-21T12:00') });

    const result = await runToolContract(openmeteoGetHistoricalTool, {
      ...POINT,
      start_date: '2025-12-21',
      end_date: '2025-12-21',
      hourly_variables: ['global_tilted_irradiance'],
    });

    expect(noticeOf(result)).toBe(HORIZONTAL);
    expect(renderedText(trailerOf(result))).toBe(HORIZONTAL);
  });

  it('openmeteo_get_ensemble: names the horizontal surface on both surfaces', async () => {
    // Every member's column carries the plane; the notice names the variable once.
    const time = hours(2, '2026-11-18T12:00');
    service.getEnsemble.mockResolvedValue({
      ...ENVELOPE,
      hourly_units: {
        time: 'iso8601',
        global_tilted_irradiance: 'W/m²',
        global_tilted_irradiance_member01: 'W/m²',
      },
      hourly: {
        time,
        global_tilted_irradiance: [626, 640],
        global_tilted_irradiance_member01: [631, 645],
      },
    });

    const result = await runToolContract(openmeteoGetEnsembleTool, {
      ...POINT,
      hourly_variables: ['global_tilted_irradiance'],
      forecast_days: 1,
    });

    expect(noticeOf(result)).toBe(HORIZONTAL);
    expect(renderedText(trailerOf(result))).toBe(HORIZONTAL);
  });
});

// --- offset-suffixed timestamps (#109) -----------------------------------------

describe('daily boundaries and unresolvable zones of offset-suffixed timestamps (#109)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  /** Seattle answered in PST, as the archive returns it for a request made in winter. */
  const SEATTLE_PST = {
    ...ENVELOPE,
    utc_offset_seconds: -28800,
    timezone: 'America/Los_Angeles',
    timezone_abbreviation: 'GMT-8',
  };
  const october = dates(31, '2025-10-01');

  it('openmeteo_get_historical: names the PDT dates of an aggregate answered in PST, on both surfaces', async () => {
    service.getHistorical.mockResolvedValue({
      ...SEATTLE_PST,
      daily_units: { time: 'iso8601', precipitation_sum: 'mm' },
      daily: { time: october, precipitation_sum: october.map((_, i) => i / 10) },
    });

    const result = await runToolContract(openmeteoGetHistoricalTool, {
      ...POINT,
      start_date: '2025-10-01',
      end_date: '2025-10-31',
      daily_variables: ['precipitation_sum'],
      timezone: 'America/Los_Angeles',
    });

    expect(noticeOf(result)).toBe(
      'Daily values for 31 dates (2025-10-01 to 2025-10-31) are bounded at UTC-08:00, the offset Open-Meteo applied when it answered (utc_offset_seconds -28800), not at the offset those dates observe, so their aggregates do not run midnight to midnight local time. Each timestamp carries the offset of its own instant.',
    );
    expect(renderedText(trailerOf(result))).toBe(noticeOf(result));
  });

  it('openmeteo_get_historical: says nothing for sunrise and sunset on those dates', async () => {
    service.getHistorical.mockResolvedValue({
      ...SEATTLE_PST,
      daily_units: { time: 'iso8601', sunrise: 'iso8601', sunset: 'iso8601' },
      daily: {
        time: october,
        sunrise: october.map((d) => `${d}T06:12`),
        sunset: october.map((d) => `${d}T17:45`),
      },
    });

    const result = await runToolContract(openmeteoGetHistoricalTool, {
      ...POINT,
      start_date: '2025-10-01',
      end_date: '2025-10-31',
      daily_variables: ['sunrise', 'sunset'],
      timezone: 'America/Los_Angeles',
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).not.toHaveProperty('notice');
  });

  it('openmeteo_get_historical: renders at utc_offset_seconds and says so for a zone Intl cannot resolve', async () => {
    // A name neither runtime's Intl knows stands in for EST5EDT on Bun, on either lane.
    service.getHistorical.mockResolvedValue({
      ...ENVELOPE,
      utc_offset_seconds: -18000,
      timezone: 'Mars/Olympus',
      daily_units: { time: 'iso8601', sunrise: 'iso8601', precipitation_sum: 'mm' },
      daily: { time: ['2025-07-04'], sunrise: ['2025-07-04T04:30'], precipitation_sum: [0] },
    });

    const result = await runToolContract(openmeteoGetHistoricalTool, {
      ...POINT,
      start_date: '2025-07-04',
      end_date: '2025-07-04',
      daily_variables: ['sunrise', 'precipitation_sum'],
    });

    const notice = noticeOf(result);
    expect(notice).toContain('This server cannot resolve the time zone Mars/Olympus');
    expect(notice).toContain('utc_offset_seconds -18000');
    expect(renderedText(trailerOf(result))).toBe(notice);
    const daily = (result.structuredContent as { daily: Record<string, unknown>[] }).daily;
    expect(daily[0]?.sunrise).toBe('2025-07-04T04:30-05:00');
  });
});

// --- forecast rows (#113), precipitation_hours (#117), isolated nulls (#118) ---

describe('forecast rows, precipitation_hours masking, and isolated nulls (#113, #117, #118)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('openmeteo_get_historical: renders forecast-rows notice on both surfaces (#113)', async () => {
    service.getHistorical.mockResolvedValue({
      ...ENVELOPE,
      utc_offset_seconds: -28800,
      timezone: 'America/Los_Angeles',
      timezone_abbreviation: 'GMT-8',
      answeredAt: new Date('2026-12-15T05:41:00Z'),
      daily_units: { time: 'iso8601', temperature_2m_max: '°C' },
      daily: {
        time: ['2026-12-13', '2026-12-14', '2026-12-15'],
        temperature_2m_max: [9.1, 12.0, 9.4],
      },
    });

    const result = await runToolContract(openmeteoGetHistoricalTool, {
      ...POINT,
      start_date: '2026-12-13',
      end_date: '2026-12-15',
      daily_variables: ['temperature_2m_max'],
    });

    const notice = noticeOf(result);
    expect(notice).toContain(
      'This archive response includes forecast data (Open-Meteo answered at 2026-12-15T05:41:00Z)',
    );
    expect(notice).toContain('daily row 2026-12-14');
    expect(notice).toContain('daily row 2026-12-15');
    expect(renderedText(trailerOf(result))).toBe(notice);
  });

  it('openmeteo_get_historical: masks era5_land precipitation_hours and emits the all-null notice on both surfaces (#117)', async () => {
    service.getHistorical.mockResolvedValue({
      ...ENVELOPE,
      daily_units: { time: 'iso8601', precipitation_hours: 'h', precipitation_sum: 'mm' },
      daily: {
        time: ['2024-10-06', '2024-10-07'],
        precipitation_hours: [0, 0],
        precipitation_sum: [null, null],
      },
    });

    const result = await runToolContract(openmeteoGetHistoricalTool, {
      ...POINT,
      start_date: '2024-10-06',
      end_date: '2024-10-07',
      models: ['era5_land'],
      daily_variables: ['precipitation_hours'],
    });

    const notice = noticeOf(result);
    expect(notice).toContain('No daily data for precipitation_hours');
    expect(notice).toContain('era5_land');
    expect(renderedText(trailerOf(result))).toBe(notice);
  });

  it('openmeteo_get_historical: emits compact Isolated nulls notice for under-floor 1940-01-01 leading null (#118)', async () => {
    const time = dates(121, '1940-01-01');
    service.getHistorical.mockResolvedValue({
      ...ENVELOPE,
      daily_units: { time: 'iso8601', precipitation_sum: 'mm' },
      daily: { time, precipitation_sum: time.map((_, row) => (row === 0 ? null : 1.1)) },
    });

    const result = await runToolContract(openmeteoGetHistoricalTool, {
      ...POINT,
      start_date: '1940-01-01',
      end_date: '1940-04-30',
      models: ['era5'],
      daily_variables: ['precipitation_sum'],
    });

    const notice = noticeOf(result);
    expect(notice).toBe(
      'Isolated nulls: precipitation_sum 1 of 121 rows (data starts 1940-01-02).',
    );
    expect(renderedText(trailerOf(result))).toBe(notice);
  });
});

// --- evapotranspiration withheld for its sign (#143) --------------------------

describe('evapotranspiration withheld for its sign (#143)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  /** A column in which every value is evaporation upstream clamped to 0. */
  const ALL_FALSE = {
    ...ENVELOPE,
    hourly_units: { time: 'iso8601', evapotranspiration: 'mm', latent_heat_flux: 'W/m²' },
    hourly: {
      time: hours(3, '2026-12-28T16:00'),
      evapotranspiration: [0, 0, 0],
      latent_heat_flux: [48.6, 83.3, 97.2],
    },
  };

  it.each([
    {
      name: 'openmeteo_get_forecast',
      run: () => {
        service.getForecast.mockResolvedValue({
          ...ALL_FALSE,
          current_units: {
            time: 'iso8601',
            interval: 'seconds',
            evapotranspiration: 'mm',
            latent_heat_flux: 'W/m²',
          },
          current: {
            time: '2026-12-28T17:15',
            interval: 900,
            evapotranspiration: 0,
            latent_heat_flux: 83.3,
          },
        });
        return runToolContract(openmeteoGetForecastTool, {
          ...POINT,
          timezone: 'GMT',
          models: ['ncep_gfs_seamless'],
          hourly_variables: ['evapotranspiration'],
          current_variables: ['evapotranspiration'],
        });
      },
      opens: '3 of 3 hourly evapotranspiration values and the current one are withheld as null: ',
      iconAlternative: 'dwd_icon_seamless (about 7 days ahead)',
    },
    {
      name: 'openmeteo_get_historical',
      run: () => {
        service.getHistorical.mockResolvedValue(ALL_FALSE);
        return runToolContract(openmeteoGetHistoricalTool, {
          ...POINT,
          timezone: 'GMT',
          start_date: '2026-12-28',
          end_date: '2026-12-28',
          models: ['ncep_gfs_seamless'],
          hourly_variables: ['evapotranspiration'],
        });
      },
      opens: '3 of 3 hourly evapotranspiration values are withheld as null: ',
      iconAlternative: 'dwd_icon_seamless (from November 2022 on)',
    },
    {
      name: 'openmeteo_get_ensemble',
      run: () => {
        service.getEnsemble.mockResolvedValue(ALL_FALSE);
        return runToolContract(openmeteoGetEnsembleTool, {
          ...POINT,
          timezone: 'GMT',
          models: ['ncep_gefs025'],
          hourly_variables: ['evapotranspiration'],
        });
      },
      opens: '3 of 3 hourly evapotranspiration values are withheld as null: ',
      iconAlternative: undefined,
    },
  ])(
    '$name: puts a wholly withheld column on its sign alone, and offers only what it serves',
    async ({ run, opens, iconAlternative }) => {
      const result = await run();
      const notice = noticeOf(result);
      expect(notice.slice(0, opens.length)).toBe(opens);
      expect(notice).not.toMatch(/coverage|No hourly data|No current value/);
      if (iconAlternative) {
        expect(notice).toContain(`evapotranspiration from ${iconAlternative}`);
      } else {
        expect(notice).not.toContain('dwd_icon_seamless');
      }
      expect(notice).toContain('et0_fao_evapotranspiration');
      expect(renderedText(trailerOf(result))).toBe(notice);
    },
  );

  it('openmeteo_get_historical: asks for no flux when models is omitted, which the archive does not serve either', async () => {
    service.getHistorical.mockResolvedValue({
      ...ENVELOPE,
      hourly_units: { time: 'iso8601', evapotranspiration: 'undefined' },
      hourly: { time: hours(2, '2026-12-01T00:00'), evapotranspiration: [null, null] },
    });

    const result = await runToolContract(openmeteoGetHistoricalTool, {
      ...POINT,
      timezone: 'GMT',
      start_date: '2026-12-01',
      end_date: '2026-12-01',
      hourly_variables: ['evapotranspiration'],
    });

    const [, , params] = service.getHistorical.mock.calls[0] as [
      number,
      number,
      { hourly?: string[] },
    ];
    expect(params.hourly).toEqual(['evapotranspiration']);
    expect(noticeOf(result)).toContain('evapotranspiration returned no data');
  });

  it.each([
    {
      name: 'openmeteo_get_forecast (standalone current)',
      run: () => {
        service.getForecast.mockResolvedValue({
          ...ENVELOPE,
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
        return runToolContract(openmeteoGetForecastTool, {
          ...POINT,
          timezone: 'GMT',
          models: ['ncep_gfs_seamless'],
          current_variables: ['evapotranspiration'],
        });
      },
      opens:
        'The current evapotranspiration value is left in place but can be condensation rather than evaporation: ',
    },
    {
      name: 'openmeteo_get_historical (condensation-only hourly)',
      run: () => {
        service.getHistorical.mockResolvedValue({
          ...ENVELOPE,
          hourly_units: { time: 'iso8601', evapotranspiration: 'mm', latent_heat_flux: 'W/m²' },
          hourly: {
            time: hours(3, '2026-12-19T06:00'),
            evapotranspiration: [0, 0.01, 0],
            latent_heat_flux: [0, -6.9, 0],
          },
        });
        return runToolContract(openmeteoGetHistoricalTool, {
          ...POINT,
          timezone: 'GMT',
          start_date: '2026-12-19',
          end_date: '2026-12-19',
          models: ['ncep_gfs_seamless'],
          hourly_variables: ['evapotranspiration'],
        });
      },
      opens:
        'Hourly evapotranspiration values above 0 are left in place but can be condensation rather than evaporation: ',
    },
    {
      name: 'openmeteo_get_ensemble (condensation-only hourly)',
      run: () => {
        service.getEnsemble.mockResolvedValue({
          ...ENVELOPE,
          hourly_units: { time: 'iso8601', evapotranspiration: 'mm', latent_heat_flux: 'W/m²' },
          hourly: {
            time: hours(3, '2026-12-29T10:00'),
            evapotranspiration: [0, 0.01, 0],
            latent_heat_flux: [0, -6.9, 0],
          },
        });
        return runToolContract(openmeteoGetEnsembleTool, {
          ...POINT,
          timezone: 'GMT',
          models: ['ncep_gefs025'],
          hourly_variables: ['evapotranspiration'],
        });
      },
      opens:
        'Hourly evapotranspiration values above 0 are left in place but can be condensation rather than evaporation: ',
    },
  ])(
    '$name: renders unwithheld NCEP condensation caveat on both surfaces (#151)',
    async ({ run, opens }) => {
      const result = await run();
      const notice = noticeOf(result);
      expect(notice.slice(0, opens.length)).toBe(opens);
      expect(renderedText(trailerOf(result))).toBe(notice);
    },
  );
});

// --- Previous Runs API routing and lead-column notices (#130) -----------------

describe('Previous Runs routing and lead-column notices (#130)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('openmeteo_get_forecast: renders Previous Runs valid-time notice and lead all-null wording on both surfaces', async () => {
    const time = ['2023-12-01T00:00', '2023-12-01T01:00'];
    service.getForecast.mockResolvedValue({
      ...ENVELOPE,
      hourly_units: { time: 'iso8601', temperature_2m_previous_day7: '°C' },
      hourly: { time, temperature_2m_previous_day7: [null, null] },
    });

    const result = await runToolContract(openmeteoGetForecastTool, {
      ...POINT,
      start_date: '2023-12-01',
      end_date: '2023-12-01',
      timezone: 'GMT',
      models: ['ecmwf_ifs025'],
      hourly_variables: ['temperature_2m_previous_day7'],
    });

    const notice = noticeOf(result);
    expect(notice).toContain('Previous Runs API');
    expect(notice).toContain('valid time');
    expect(notice).toContain('predicted N days earlier');
    expect(notice).toContain('forecast horizon');
    expect(notice).toContain('January 2024');
    expect(notice).toContain('0–7');
    expect(notice).not.toContain('this location');
    expect(renderedText(trailerOf(result))).toBe(notice);
  });

  it('openmeteo_get_forecast: omits Previous Runs notice on standard forecast calls', async () => {
    service.getForecast.mockResolvedValue({
      ...ENVELOPE,
      hourly_units: { time: 'iso8601', temperature_2m: '°C' },
      hourly: { time: ['2026-12-10T00:00'], temperature_2m: [11.1] },
    });

    const result = await runToolContract(openmeteoGetForecastTool, {
      ...POINT,
      timezone: 'GMT',
      hourly_variables: ['temperature_2m'],
    });

    expect(result.isError).toBeFalsy();
    expect((result.structuredContent as { notice?: unknown }).notice).toBeUndefined();
  });
});

// --- polar day and polar night (#136) -----------------------------------------

/**
 * Live captures at 69.65, 18.96 (Europe/Oslo, answered at UTC+01:00): the forecast tools and
 * flood in polar night on 2026-12-23, archive and climate in polar day on 2026-06-20.
 * Upstream writes the row's own 00:00 for both in polar night, and for sunset the next
 * date's 00:00 in polar day.
 */
const POLAR_NIGHT = {
  time: ['2026-12-23', '2026-12-24'],
  sunrise: ['2026-12-23T00:00', '2026-12-24T00:00'],
  sunset: ['2026-12-23T00:00', '2026-12-24T00:00'],
};
const POLAR_DAY = {
  time: ['2026-06-20', '2026-06-21'],
  sunrise: ['2026-06-20T00:00', '2026-06-21T00:00'],
  sunset: ['2026-06-21T00:00', '2026-06-22T00:00'],
};
const TROMSO = {
  ...ENVELOPE,
  latitude: 69.65,
  longitude: 18.96,
  utc_offset_seconds: 3600,
  timezone: 'Europe/Oslo',
  timezone_abbreviation: 'GMT+1',
};
const TROMSO_POINT = { latitude: 69.65, longitude: 18.96, timezone: 'auto' };

type SunEvent = 'sunrise' | 'sunset';

/** The upstream answer to a request for exactly `variables`, as each endpoint returns it. */
const sunAnswer = (
  block: { time: string[] } & Record<SunEvent, string[]>,
  variables: readonly string[],
) => {
  const sent = (['sunrise', 'sunset'] as const).filter((name) => variables.includes(name));
  return {
    ...TROMSO,
    daily_units: {
      time: 'iso8601',
      ...Object.fromEntries(sent.map((name) => [name, 'iso8601'])),
    },
    daily: { time: block.time, ...Object.fromEntries(sent.map((name) => [name, block[name]])) },
  };
};

const IN_JUNE = { start_date: '2026-06-20', end_date: '2026-06-21' };
const DOWN = 'The sun stays down on 2 dates (2026-12-23 to 2026-12-24).';
const UP = 'The sun stays up on 2 dates (2026-06-20 to 2026-06-21).';

const SUN_TOOLS = [
  {
    name: 'openmeteo_get_forecast',
    tool: openmeteoGetForecastTool,
    method: 'getForecast',
    args: { forecast_days: 2 },
    block: POLAR_NIGHT,
    says: DOWN,
  },
  {
    name: 'openmeteo_get_historical',
    tool: openmeteoGetHistoricalTool,
    method: 'getHistorical',
    args: IN_JUNE,
    block: POLAR_DAY,
    says: UP,
  },
  {
    name: 'openmeteo_get_marine',
    tool: openmeteoGetMarineTool,
    method: 'getMarine',
    args: { forecast_days: 2 },
    block: POLAR_NIGHT,
    says: DOWN,
  },
  {
    name: 'openmeteo_get_ensemble',
    tool: openmeteoGetEnsembleTool,
    method: 'getEnsemble',
    args: { forecast_days: 2 },
    block: POLAR_NIGHT,
    says: DOWN,
  },
  {
    name: 'openmeteo_get_climate',
    tool: openmeteoGetClimateTool,
    method: 'getClimate',
    args: IN_JUNE,
    block: POLAR_DAY,
    says: UP,
  },
  {
    name: 'openmeteo_get_flood',
    tool: openmeteoGetFloodTool,
    method: 'getFlood',
    args: { forecast_days: 2 },
    block: POLAR_NIGHT,
    says: DOWN,
  },
] as const;

describe('polar day and polar night in daily sunrise and sunset (#136)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    canvas = undefined;
    // Answers what was asked for, as upstream does: a twin the tool did not send is absent.
    for (const { method, block } of SUN_TOOLS) {
      service[method].mockImplementation((_lat: number, _lon: number, params: unknown) =>
        Promise.resolve(sunAnswer(block, (params as { daily: string[] }).daily)),
      );
    }
  });

  const run = (
    { tool, args }: Pick<(typeof SUN_TOOLS)[number], 'args' | 'tool'>,
    daily_variables: readonly string[],
    extra: Record<string, unknown> = {},
  ) =>
    runToolContract(tool as Parameters<typeof runToolContract>[0], {
      ...TROMSO_POINT,
      ...args,
      daily_variables,
      ...extra,
    });

  /** The daily list a tool sent upstream, failing the test on anything but one request. */
  const sentDaily = (method: (typeof SUN_TOOLS)[number]['method']): string[] => {
    expect(service[method]).toHaveBeenCalledTimes(1);
    const [[, , params]] = service[method].mock.calls as [[number, number, { daily: string[] }]];
    return params.daily;
  };

  it.each(SUN_TOOLS)('$name: names the dates when both are requested', async (entry) => {
    const result = await run(entry, ['sunrise', 'sunset']);

    expect(noticeOf(result)).toBe(
      `${entry.says} On those dates sunrise and sunset are both 00:00 at UTC+01:00: placeholders, not events.`,
    );
    expect(renderedText(trailerOf(result))).toBe(noticeOf(result));
    expect(sentDaily(entry.method)).toEqual(['sunrise', 'sunset']);
  });

  it.each(
    SUN_TOOLS.flatMap((entry) => [
      { ...entry, asked: 'sunrise', twin: 'sunset' } as const,
      { ...entry, asked: 'sunset', twin: 'sunrise' } as const,
    ]),
  )(
    '$name: answers $asked alone from one request, with $twin nowhere in the response',
    async ({ asked, twin, ...entry }) => {
      const result = await run(entry, [asked]);

      expect(noticeOf(result)).toBe(
        `${entry.says} On those dates ${asked} is 00:00 at UTC+01:00: a placeholder, not an event.`,
      );
      expect(sentDaily(entry.method)).toEqual([asked, twin]);

      const { daily, daily_units } = result.structuredContent as {
        daily: Record<string, unknown>[];
        daily_units: Record<string, string>;
      };
      expect(daily.map((row) => Object.keys(row))).toEqual([
        ['time', asked],
        ['time', asked],
      ]);
      expect(daily_units).toEqual({ time: 'iso8601', [asked]: 'iso8601' });
      expect(JSON.stringify(result.structuredContent)).not.toContain(twin);
      expect(result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n')).not.toContain(
        twin,
      );
    },
  );

  it.each(SUN_TOOLS)('$name: stages sunset alone without the added sunrise', async (entry) => {
    canvas = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-polar' }) };
    spillover.mockResolvedValue({
      spilled: true,
      handle: { rowCount: 2, tableName: 'spilled_polar' },
      previewRows: [],
    });

    const result = await run(entry, ['sunset'], { stage: true });

    expect(noticeOf(result)).toContain('Staged 2 rows to table "spilled_polar"');
    expect(sentDaily(entry.method)).toEqual(['sunset', 'sunrise']);
    const [staged] = spillover.mock.calls[0] as [
      { schema: { name: string }[]; source: Iterable<Record<string, unknown>> },
    ];
    expect(staged.schema.map((column) => column.name)).toEqual(['time', 'sunset']);
    expect([...staged.source].map((row) => Object.keys(row))).toEqual([
      ['time', 'sunset'],
      ['time', 'sunset'],
    ]);
  });

  it.each(SUN_TOOLS)('$name: says nothing when the sun rises and sets', async (entry) => {
    service[entry.method].mockImplementation((_lat: number, _lon: number, params: unknown) =>
      Promise.resolve(
        sunAnswer(
          {
            time: [...entry.block.time],
            sunrise: entry.block.time.map((date) => `${date}T00:18`),
            sunset: entry.block.time.map((date) => `${date}T23:25`),
          },
          (params as { daily: string[] }).daily,
        ),
      ),
    );

    const result = await run(entry, ['sunrise']);

    expect(result.isError).toBeFalsy();
    expect(sentDaily(entry.method)).toEqual(['sunrise', 'sunset']);
    expect(result.structuredContent).not.toHaveProperty('notice');
  });

  it.each([
    { ...SUN_TOOLS[0], pair: ['ecmwf_ifs025', 'dwd_icon_seamless'] },
    { ...SUN_TOOLS[1], pair: ['era5', 'ecmwf_ifs'] },
    { ...SUN_TOOLS[2], pair: ['ecmwf_wam', 'ncep_gfswave025'] },
    { ...SUN_TOOLS[3], pair: ['ecmwf_ifs025_ensemble', 'ncep_gefs025'] },
    { ...SUN_TOOLS[4], pair: ['MRI_AGCM3_2_S', 'EC_Earth3P_HR'] },
    { ...SUN_TOOLS[5], pair: ['seamless_v4', 'consolidated_v4'] },
  ])('$name: names the models whose dates differ', async ({ pair, ...entry }) => {
    // Live shape of an edge, era5 beside ecmwf_ifs on 2026-11-27: only one is in polar night.
    const [polar, sunlit] = pair as [string, string];
    service[entry.method].mockResolvedValue({
      ...TROMSO,
      daily_units: {
        time: 'iso8601',
        [`sunrise_${polar}`]: 'iso8601',
        [`sunset_${polar}`]: 'iso8601',
        [`sunrise_${sunlit}`]: 'iso8601',
        [`sunset_${sunlit}`]: 'iso8601',
      },
      daily: {
        time: ['2026-11-27', '2026-11-28'],
        [`sunrise_${polar}`]: ['2026-11-27T00:00', '2026-11-28T00:00'],
        [`sunset_${polar}`]: ['2026-11-27T00:00', '2026-11-28T00:00'],
        [`sunrise_${sunlit}`]: ['2026-11-27T11:14', '2026-11-28T00:00'],
        [`sunset_${sunlit}`]: ['2026-11-27T11:47', '2026-11-28T00:00'],
      },
    });

    const result = await run(entry, ['sunset'], { models: pair });

    expect(noticeOf(result)).toContain(
      `The sun stays down on 2 dates (2026-11-27 to 2026-11-28) in ${polar}; on 2026-11-28 in ${sunlit}. On the dates given for each model its sunset is 00:00 at UTC+01:00: a placeholder, not an event.`,
    );
    expect(noticeOf(result)).not.toContain('sunrise');
    const { daily, daily_units } = result.structuredContent as {
      daily: Record<string, unknown>[];
      daily_units: Record<string, string>;
    };
    expect(Object.keys(daily[0] ?? {})).toEqual(['time', `sunset_${polar}`, `sunset_${sunlit}`]);
    expect(Object.keys(daily_units)).toEqual(['time', `sunset_${polar}`, `sunset_${sunlit}`]);
  });
});

// --- rows without a moonrise or moonset (#141) ----------------------------------

describe('a null moonrise or moonset (#141)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    canvas = undefined;
  });

  /** Live capture at 47.6, -122.3 in America/Los_Angeles, answered in PST: no moonrise on 12-01. */
  const DECEMBER = ['2026-12-01', '2026-12-02'];
  const SEATTLE = { ...ENVELOPE, utc_offset_seconds: -28800, timezone: 'America/Los_Angeles' };
  const NO_RISE =
    'moonrise is null for 2026-12-01. That is not missing data: the moon did not rise in the 24 hours that row covers, from 00:00 at UTC-08:00.';

  const answer = (
    columns: Record<string, readonly (number | string | null)[]>,
    units: Record<string, string>,
  ) => ({
    ...SEATTLE,
    daily_units: { time: 'iso8601', ...units },
    daily: { time: DECEMBER, ...columns },
  });

  const run = (
    { tool, args }: Pick<(typeof SUN_TOOLS)[number], 'args' | 'tool'>,
    daily_variables: readonly string[],
    extra: Record<string, unknown> = {},
  ) =>
    runToolContract(tool as Parameters<typeof runToolContract>[0], {
      ...POINT,
      timezone: 'America/Los_Angeles',
      ...args,
      ...(args === IN_JUNE && { start_date: DECEMBER[0], end_date: DECEMBER[1] }),
      daily_variables,
      ...extra,
    });

  it.each(SUN_TOOLS)('$name: says there was no moonrise, on both surfaces', async (entry) => {
    service[entry.method].mockResolvedValue(
      answer({ moonrise: [null, '2026-12-02T00:58'] }, { moonrise: 'iso8601' }),
    );

    const result = await run(entry, ['moonrise']);

    expect(noticeOf(result)).toBe(NO_RISE);
    expect(renderedText(trailerOf(result))).toBe(NO_RISE);
    const { daily } = result.structuredContent as { daily: Record<string, unknown>[] };
    expect(daily).toEqual([
      { time: '2026-12-01', moonrise: null },
      { time: '2026-12-02', moonrise: '2026-12-02T00:58-08:00' },
    ]);
  });

  it.each(SUN_TOOLS)('$name: says nothing when every row has the event', async (entry) => {
    service[entry.method].mockResolvedValue(
      answer(
        { moonrise: ['2026-12-01T23:59', '2026-12-02T00:58'], moon_phase: [0.7, 0.75] },
        { moonrise: 'iso8601', moon_phase: 'fraction' },
      ),
    );

    const result = await run(entry, ['moonrise', 'moon_phase']);

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).not.toHaveProperty('notice');
  });

  it.each(SUN_TOOLS)('$name: still reports a null value of another variable', async (entry) => {
    service[entry.method].mockResolvedValue(
      answer(
        { moonrise: [null, '2026-12-02T00:58'], temperature_2m_max: [null, 7.1] },
        { moonrise: 'iso8601', temperature_2m_max: '°C' },
      ),
    );

    const notice = noticeOf(await run(entry, ['moonrise', 'temperature_2m_max']));

    expect(notice).toBe(
      `Partial daily coverage for temperature_2m_max: data runs 2026-12-02 to 2026-12-02, and 1 of 2 rows is null. ${NO_RISE}`,
    );
  });

  it('openmeteo_get_historical: keeps the sun’s placeholders and the moon’s nulls apart on one polar date', async () => {
    // Live at 78.22, 15.65 in polar night, the moon circumpolar from 2026-11-22.
    service.getHistorical.mockResolvedValue({
      ...TROMSO,
      daily_units: {
        time: 'iso8601',
        sunrise: 'iso8601',
        sunset: 'iso8601',
        moonrise: 'iso8601',
        moonset: 'iso8601',
      },
      daily: {
        time: ['2026-11-21', '2026-11-22'],
        sunrise: ['2026-11-21T00:00', '2026-11-22T00:00'],
        sunset: ['2026-11-21T00:00', '2026-11-22T00:00'],
        moonrise: ['2026-11-21T11:07', null],
        moonset: ['2026-11-21T05:35', null],
      },
    });

    const result = await runToolContract(openmeteoGetHistoricalTool, {
      latitude: 78.22,
      longitude: 15.65,
      start_date: '2026-11-21',
      end_date: '2026-11-22',
      daily_variables: ['sunrise', 'moonrise', 'moonset'],
    });

    expect(noticeOf(result)).toBe(
      'The sun stays down on 2 dates (2026-11-21 to 2026-11-22). On those dates sunrise is 00:00 at UTC+01:00: a placeholder, not an event. moonrise and moonset are both null for 2026-11-22. That is not missing data: the moon neither rose nor set in the 24 hours that row covers, from 00:00 at UTC+01:00. Where both are null the moon stayed above or below the horizon throughout, and the row does not say which: above if the next event after it is a moonset, below if a moonrise.',
    );
  });

  it.each([
    { ...SUN_TOOLS[0], pair: ['ecmwf_ifs025', 'dwd_icon_seamless'] },
    { ...SUN_TOOLS[1], pair: ['era5', 'ecmwf_ifs'] },
    { ...SUN_TOOLS[2], pair: ['ecmwf_wam', 'ncep_gfswave025'] },
    { ...SUN_TOOLS[3], pair: ['ecmwf_ifs025_ensemble', 'ncep_gefs025'] },
    { ...SUN_TOOLS[4], pair: ['MRI_AGCM3_2_S', 'EC_Earth3P_HR'] },
    { ...SUN_TOOLS[5], pair: ['seamless_v4', 'consolidated_v4'] },
  ])('$name: names the models whose dates differ', async ({ pair, ...entry }) => {
    const [first, second] = pair as [string, string];
    service[entry.method].mockResolvedValue(
      answer(
        {
          [`moonrise_${first}`]: [null, '2026-12-02T00:01'],
          [`moonrise_${second}`]: ['2026-12-01T23:59', null],
        },
        { [`moonrise_${first}`]: 'iso8601', [`moonrise_${second}`]: 'iso8601' },
      ),
    );

    const notice = noticeOf(await run(entry, ['moonrise'], { models: pair }));

    expect(notice).toContain(
      `moonrise is null for 2026-12-01 in ${first}; for 2026-12-02 in ${second}. That is not missing data: the moon did not rise in the 24 hours that row covers, from 00:00 at UTC-08:00.`,
    );
    expect(notice).not.toMatch(/coverage|No daily data|Read it from/);
  });
});

// --- models Open-Meteo has discontinued (#135) ----------------------------------

describe('nulls of a model Open-Meteo has discontinued (#135)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    canvas = undefined;
  });

  const KMA =
    'Open-Meteo lists kma_gdps as discontinued on 2026-03-31, so it has no current or forecast data.';
  const NAM =
    'Open-Meteo lists ncep_nam_conus as discontinued on 2026-11-01, so it has no current or forecast data.';
  const REMEDY = 'Try another model, or omit models to use the default.';
  const ENDED = ['2026-12-23', '2026-12-24'];

  const run = (
    { tool, args }: Pick<(typeof SUN_TOOLS)[number], 'args' | 'tool'>,
    extra: Record<string, unknown>,
  ) =>
    runToolContract(tool as Parameters<typeof runToolContract>[0], {
      ...POINT,
      timezone: 'GMT',
      ...args,
      ...(args === IN_JUNE && { start_date: ENDED[0], end_date: ENDED[1] }),
      ...extra,
    });

  /*
   * Live on 2026-12-22: every one of the six endpoints answers kma_gdps with HTTP 200 and
   * nulls under °C, and fills sunrise, moon_phase, and the other variables it computes from
   * the date whatever the model holds.
   */
  it.each(SUN_TOOLS)('$name: gives the discontinuation as the only cause', async (entry) => {
    service[entry.method].mockResolvedValue({
      ...ENVELOPE,
      daily_units: { time: 'iso8601', temperature_2m_max: '°C', moon_phase: 'fraction' },
      daily: { time: ENDED, temperature_2m_max: [null, null], moon_phase: [0.45, 0.49] },
    });

    const result = await run(entry, {
      daily_variables: ['temperature_2m_max', 'moon_phase'],
      models: ['kma_gdps'],
    });

    expect(noticeOf(result)).toBe(`No daily data for temperature_2m_max: ${KMA} ${REMEDY}`);
    expect(renderedText(trailerOf(result))).toBe(noticeOf(result));
  });

  it.each(SUN_TOOLS)(
    '$name: says nothing of it once values run past the last known data',
    async (entry) => {
      service[entry.method].mockResolvedValue({
        ...ENVELOPE,
        daily_units: { time: 'iso8601', temperature_2m_max: '°C', rain_sum: 'mm' },
        daily: { time: ENDED, temperature_2m_max: [4.1, 3.8], rain_sum: [null, null] },
      });

      const result = await run(entry, {
        daily_variables: ['temperature_2m_max', 'rain_sum'],
        models: ['kma_gdps'],
      });

      expect(noticeOf(result)).toContain('No daily data for rain_sum');
      expect(noticeOf(result)).not.toContain('discontinued');
    },
  );

  it('openmeteo_get_forecast: gives it as the only cause of a null current value', async () => {
    service.getForecast.mockResolvedValue({
      ...ENVELOPE,
      current_units: {
        time: 'iso8601',
        interval: 'seconds',
        temperature_2m: '°C',
        temperature_2m_previous_day1: '°C',
        is_day: '',
      },
      current: {
        time: '2026-12-23T05:00',
        interval: 900,
        temperature_2m: null,
        temperature_2m_previous_day1: null,
        is_day: 1,
      },
    });

    const result = await runToolContract(openmeteoGetForecastTool, {
      ...POINT,
      timezone: 'GMT',
      current_variables: ['temperature_2m', 'temperature_2m_previous_day1', 'is_day'],
      models: ['kma_gdps'],
    });

    expect(noticeOf(result)).toMatch(/^Routed to the Open-Meteo Previous Runs API[^.]*\. No /);
    expect(noticeOf(result)).toContain(
      ` No current value for temperature_2m, temperature_2m_previous_day1: ${KMA} ${REMEDY}`,
    );
    expect(noticeOf(result)).not.toMatch(/coverage at this location|lead time/);
  });

  it('openmeteo_get_forecast: adds it once beside the partial and lead-time sentences of a window it ends in', async () => {
    // Live shape, ncep_nam_conus at 37.69, -97.34: runs of 60 hours, so lead day 3 never had a value.
    const time = hours(24 * 16, '2026-10-28T00:00');
    const last = time.indexOf('2026-11-05T12:00');
    service.getForecast.mockResolvedValue({
      ...ENVELOPE,
      hourly_units: {
        time: 'iso8601',
        temperature_2m_previous_day1: '°C',
        temperature_2m_previous_day3: '°C',
      },
      hourly: {
        time,
        temperature_2m_previous_day1: time.map((_, row) => (row <= last ? 12 : null)),
        temperature_2m_previous_day3: time.map(() => null),
      },
      current_units: { time: 'iso8601', interval: 'seconds', temperature_2m: '°C' },
      current: { time: '2026-12-23T05:00', interval: 900, temperature_2m: null },
    });

    const call = {
      ...POINT,
      timezone: 'GMT',
      hourly_variables: ['temperature_2m_previous_day1', 'temperature_2m_previous_day3'],
      models: ['ncep_nam_conus'],
      start_date: '2026-10-28',
      end_date: '2026-11-12',
    };
    const notice = noticeOf(
      await runToolContract(openmeteoGetForecastTool, {
        ...call,
        current_variables: ['temperature_2m'],
      }),
    );

    expect(notice).toContain(
      'Partial hourly coverage for temperature_2m_previous_day1: data runs 2026-10-28T00:00+00:00 to 2026-11-05T12:00+00:00, and 179 of 384 rows are null. No hourly data for temperature_2m_previous_day3 anywhere in the requested window',
    );
    expect(notice).toContain('falls outside the forecast horizon of ncep_nam_conus');
    expect(notice).toContain(` No current value for temperature_2m: ${NAM} ${REMEDY}`);
    expect(notice.match(/discontinued/g)).toHaveLength(1);
  });

  it('openmeteo_get_ensemble: names it for one model and all its members', async () => {
    const columns = ['temperature_2m_max', 'temperature_2m_max_member01'];
    service.getEnsemble.mockResolvedValue({
      ...ENVELOPE,
      daily_units: { time: 'iso8601', ...Object.fromEntries(columns.map((c) => [c, '°C'])) },
      daily: { time: ENDED, ...Object.fromEntries(columns.map((c) => [c, [null, null]])) },
    });

    const result = await runToolContract(openmeteoGetEnsembleTool, {
      ...POINT,
      timezone: 'GMT',
      daily_variables: ['temperature_2m_max'],
      models: ['bom_access_global_ensemble'],
      forecast_days: 2,
    });

    expect(noticeOf(result)).toBe(
      `No daily data for temperature_2m_max: Open-Meteo lists bom_access_global_ensemble as discontinued on 2025-06-26, so it has no current or forecast data. ${REMEDY}`,
    );
  });

  it('openmeteo_get_forecast: keeps the model that has the variable, and reads _previous_day0 columns as their model’s', async () => {
    // Live: lead day 0 comes back under the plain variable name, so its columns are <variable>_<model>.
    const time = hours(24, '2026-12-23T00:00');
    service.getForecast.mockResolvedValue({
      ...ENVELOPE,
      hourly_units: {
        time: 'iso8601',
        temperature_2m_kma_gdps: '°C',
        temperature_2m_ecmwf_ifs025: '°C',
      },
      hourly: {
        time,
        temperature_2m_kma_gdps: time.map(() => null),
        temperature_2m_ecmwf_ifs025: time.map(() => 3),
      },
    });

    const result = await runToolContract(openmeteoGetForecastTool, {
      ...POINT,
      timezone: 'GMT',
      hourly_variables: ['temperature_2m_previous_day0'],
      models: ['kma_gdps', 'ecmwf_ifs025'],
      forecast_days: 1,
    });

    expect(noticeOf(result)).toContain(
      `kma_gdps returned no hourly data for temperature_2m_kma_gdps — all 24 values are null, while ecmwf_ifs025 returned values for the same variable. Read it from ecmwf_ifs025. ${KMA}`,
    );
  });
});

// --- instants on the two tools whose daily rows are fixed model days ------------

const MODEL_DAY_TOOLS = [
  {
    name: 'openmeteo_get_climate',
    tool: openmeteoGetClimateTool,
    method: 'getClimate',
    model: { column: 'temperature_2m_max', unit: '°C' },
  },
  {
    name: 'openmeteo_get_flood',
    tool: openmeteoGetFloodTool,
    method: 'getFlood',
    model: { column: 'river_discharge', unit: 'm³/s' },
  },
] as const;

describe('sun and moon events on the daily-only model tools', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    canvas = undefined;
  });

  /**
   * Live capture, 47.6, -122.3 in America/Los_Angeles, answered in PST on 2026-12-23: both
   * endpoints put Seattle's July sunrise at 04:19, an hour before the 05:19 PDT it rose at.
   * Moonset is given at the same offset; the model column is per tool.
   */
  const JULY = {
    time: ['2026-07-07', '2026-07-08'],
    sunrise: ['2026-07-07T04:19', '2026-07-08T04:20'],
    sunset: ['2026-07-07T20:07', '2026-07-08T20:07'],
    moonset: ['2026-07-07T12:43', '2026-07-08T14:02'],
  };
  const JULY_UNITS = { sunrise: 'iso8601', sunset: 'iso8601', moonset: 'iso8601' };
  const SEATTLE = { ...ENVELOPE, utc_offset_seconds: -28800, timezone: 'America/Los_Angeles' };
  const IN_JULY = { ...POINT, start_date: '2026-07-07', end_date: '2026-07-08' };

  const run = (
    { tool }: (typeof MODEL_DAY_TOOLS)[number],
    daily_variables: readonly string[],
    timezone: string,
  ) =>
    runToolContract(tool as Parameters<typeof runToolContract>[0], {
      ...IN_JULY,
      daily_variables,
      timezone,
    });

  it.each(MODEL_DAY_TOOLS)(
    '$name: gives each instant its own offset, and claims no local-midnight boundary for the model days',
    async (entry) => {
      const { column, unit } = entry.model;
      service[entry.method].mockResolvedValue({
        ...SEATTLE,
        daily_units: { time: 'iso8601', ...JULY_UNITS, [column]: unit },
        daily: { ...JULY, [column]: [26.1, 26.9] },
      });

      const result = await run(
        entry,
        ['sunrise', 'sunset', 'moonset', column],
        'America/Los_Angeles',
      );

      expect(result.isError).toBeFalsy();
      const { daily } = result.structuredContent as { daily: Record<string, unknown>[] };
      expect(daily).toEqual([
        {
          time: '2026-07-07',
          sunrise: '2026-07-07T05:19-07:00',
          sunset: '2026-07-07T21:07-07:00',
          moonset: '2026-07-07T13:43-07:00',
          [column]: 26.1,
        },
        {
          time: '2026-07-08',
          sunrise: '2026-07-08T05:20-07:00',
          sunset: '2026-07-08T21:07-07:00',
          moonset: '2026-07-08T15:02-07:00',
          [column]: 26.9,
        },
      ]);
      expect(result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n')).toContain(
        'sunrise: 2026-07-08T05:20-07:00 | sunset: 2026-07-08T21:07-07:00',
      );
      // Two PDT dates of an aggregate answered in PST would earn the archive a boundary sentence.
      expect(result.structuredContent).not.toHaveProperty('notice');
    },
  );

  it.each(MODEL_DAY_TOOLS)(
    '$name: says when every instant is at the request-time offset, by cause',
    async (entry) => {
      const { column, unit } = entry.model;
      const answer = {
        ...SEATTLE,
        daily_units: { time: 'iso8601', ...JULY_UNITS, [column]: unit },
        daily: { ...JULY, [column]: [26.1, 26.9] },
      };
      const variables = ['sunrise', 'sunset', 'moonset', column];

      service[entry.method].mockResolvedValue({ ...answer, timezone: 'Mars/Olympus' });
      const unresolved = await run(entry, variables, 'auto');
      expect(noticeOf(unresolved)).toBe(
        'This server cannot resolve the time zone Mars/Olympus, so per-instant offsets are unavailable and every time in this response is given at UTC-08:00, the offset Open-Meteo applied when it answered (utc_offset_seconds -28800): each timestamp still names the right instant, but on a date that observes another offset its clock time is not local time. A region-based IANA name for the same zone (Continent/City) gets each instant its own offset.',
      );

      // Answered in July, when every runtime puts Seattle at UTC-07:00, yet given at UTC-08:00.
      service[entry.method].mockResolvedValue({
        ...answer,
        answeredAt: new Date('2026-07-08T19:00:00Z'),
      });
      const disagreeing = await run(entry, variables, 'auto');
      expect(noticeOf(disagreeing)).toContain(
        "This server's time-zone data gives America/Los_Angeles UTC-07:00 at the moment Open-Meteo answered, where Open-Meteo applied UTC-08:00",
      );
      const { daily } = disagreeing.structuredContent as { daily: Record<string, unknown>[] };
      expect(daily[0]?.sunrise).toBe('2026-07-07T04:19-08:00');
    },
  );

  it.each(MODEL_DAY_TOOLS)(
    '$name: says nothing about offsets when the response holds no instant',
    async (entry) => {
      const { column, unit } = entry.model;
      service[entry.method].mockResolvedValue({
        ...SEATTLE,
        timezone: 'Mars/Olympus',
        answeredAt: new Date('2026-07-08T19:00:00Z'),
        daily_units: { time: 'iso8601', [column]: unit },
        daily: { time: JULY.time, [column]: [26.1, 26.9] },
      });

      const result = await run(entry, [column], 'auto');

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).not.toHaveProperty('notice');
    },
  );

  it.each(MODEL_DAY_TOOLS)(
    '$name: dates only model values a day late at a positive offset, never sunrise and sunset',
    async (entry) => {
      const { column, unit } = entry.model;
      // Live capture, climate at 48.1, 11.6: these are the sunrises of the dates they sit on.
      const berlin = {
        ...ENVELOPE,
        utc_offset_seconds: 3600,
        timezone: 'Europe/Berlin',
        daily_units: { time: 'iso8601', sunrise: 'iso8601', sunset: 'iso8601' },
        daily: {
          time: ['2030-03-20', '2030-03-21'],
          sunrise: ['2030-03-20T06:16', '2030-03-21T06:14'],
          sunset: ['2030-03-20T18:26', '2030-03-21T18:27'],
        },
      };
      service[entry.method].mockResolvedValue(berlin);
      const sunOnly = await run(entry, ['sunrise', 'sunset'], 'Europe/Berlin');
      expect(sunOnly.isError).toBeFalsy();
      expect(sunOnly.structuredContent).not.toHaveProperty('notice');

      service[entry.method].mockResolvedValue({
        ...berlin,
        daily_units: { ...berlin.daily_units, [column]: unit },
        daily: { ...berlin.daily, [column]: [9.1, 9.4] },
      });
      const mixed = await run(entry, ['sunrise', 'sunset', column], 'Europe/Berlin');
      expect(noticeOf(mixed)).toBe(
        'This response used Europe/Berlin (UTC+01:00, positive UTC offset): Open-Meteo serves fixed daily model rows on this endpoint, so a positive UTC offset labels each daily model value one day after its model date. Pass timezone: "GMT" (or omit timezone) to keep the original model dates.',
      );
    },
  );
});

describe('satellite radiation notices on openmeteo_get_historical (#157)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders mixed-model and radiation-only notices identically on structuredContent and content[]', async () => {
    service.getHistorical.mockResolvedValue({
      ...ENVELOPE,
      daily_units: {
        time: 'iso8601',
        temperature_2m_max_noaa_goes19: 'undefined',
        shortwave_radiation_sum_noaa_goes19: 'MJ/m²',
        temperature_2m_max_ecmwf_ifs: '°C',
        shortwave_radiation_sum_ecmwf_ifs: 'MJ/m²',
      },
      daily: {
        time: ['2025-06-10'],
        temperature_2m_max_noaa_goes19: [null],
        shortwave_radiation_sum_noaa_goes19: [null],
        temperature_2m_max_ecmwf_ifs: [31.6],
        shortwave_radiation_sum_ecmwf_ifs: [29.13],
      },
    });

    const result = await runToolContract(openmeteoGetHistoricalTool, {
      ...POINT,
      start_date: '2025-06-10',
      end_date: '2025-06-10',
      daily_variables: ['temperature_2m_max', 'shortwave_radiation_sum'],
      models: ['noaa_goes19', 'ecmwf_ifs'],
      timezone: 'GMT',
    });

    const notice = noticeOf(result);
    expect(notice).toContain('stayed on the Open-Meteo archive host');
    expect(notice).toContain('temperature_2m_max_noaa_goes19 returned no data');
    expect(notice).toContain('solar radiation variables only');
    expect(renderedText(trailerOf(result))).toBe(notice);
  });

  it('escapes a Markdown-active non-radiation variable name in the satellite radiation-only notice', async () => {
    service.getHistorical.mockResolvedValue({
      ...ENVELOPE,
      daily_units: {
        time: 'iso8601',
        shortwave_radiation_sum: 'MJ/m²',
        [EMPHASIS_NAME]: 'undefined',
      },
      daily: {
        time: ['2025-06-10'],
        shortwave_radiation_sum: [27.32],
        [EMPHASIS_NAME]: [null],
      },
    });

    const result = await runToolContract(openmeteoGetHistoricalTool, {
      ...POINT,
      start_date: '2025-06-10',
      end_date: '2025-06-10',
      daily_variables: ['shortwave_radiation_sum', EMPHASIS_NAME],
      models: ['eumetsat_sarah3'],
      timezone: 'GMT',
    });

    const notice = noticeOf(result);
    expect(notice).toContain(`${EMPHASIS_NAME} returned no data`);
    expect(notice).toContain('solar radiation variables only');
    expect(renderedText(trailerOf(result))).toBe(notice);
  });
});

describe('ensemble mean redirect wiring across model-taking tools (#156)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    canvas = undefined;
  });

  const DAY = hours(4, '2026-12-29T00:00');
  const DATES = dates(2, '2026-12-29');

  it('openmeteo_get_forecast sets ensembleMeanRedirect for single (hourly, minutely_15, current-only) and mixed calls on both surfaces', async () => {
    // 1. Single hourly all-null
    service.getForecast.mockResolvedValue({
      ...ENVELOPE,
      hourly_units: { time: 'iso8601', temperature_2m: '°C' },
      hourly: { time: DAY, temperature_2m: DAY.map(() => null) },
    });
    const hourlyRes = await runToolContract(openmeteoGetForecastTool, {
      ...POINT,
      timezone: 'GMT',
      hourly_variables: ['temperature_2m'],
      models: ['google_weathernext3_ensemble_mean'],
      forecast_days: 1,
    });
    const hourlyNotice = noticeOf(hourlyRes);
    expect(hourlyNotice).toContain('openmeteo_get_ensemble');
    expect(renderedText(trailerOf(hourlyRes))).toBe(hourlyNotice);

    // 2. Single current_variables-only all-null
    service.getForecast.mockResolvedValue({
      ...ENVELOPE,
      current_units: { time: 'iso8601', interval: 'seconds', temperature_2m: '°C' },
      current: { time: '2026-12-29T14:00', interval: 900, temperature_2m: null },
    });
    const currentRes = await runToolContract(openmeteoGetForecastTool, {
      ...POINT,
      timezone: 'GMT',
      current_variables: ['temperature_2m'],
      models: ['google_weathernext3_ensemble_mean'],
    });
    const currentNotice = noticeOf(currentRes);
    expect(currentNotice).toContain('openmeteo_get_ensemble');
    expect(renderedText(trailerOf(currentRes))).toBe(currentNotice);

    // 3. Single minutely_15 all-null (#155 + #156)
    const m15 = ['2026-12-29T00:00', '2026-12-29T00:15', '2026-12-29T00:30', '2026-12-29T00:45'];
    service.getForecast.mockResolvedValue({
      ...ENVELOPE,
      minutely_15_units: { time: 'iso8601', precipitation: 'mm' },
      minutely_15: { time: m15, precipitation: m15.map(() => null) },
    });
    const m15Res = await runToolContract(openmeteoGetForecastTool, {
      ...POINT,
      timezone: 'GMT',
      minutely_15_variables: ['precipitation'],
      models: ['google_weathernext3_ensemble_mean'],
      forecast_days: 1,
    });
    const m15Notice = noticeOf(m15Res);
    expect(m15Notice).toContain('No 15-minute data for precipitation');
    expect(m15Notice).toContain('openmeteo_get_ensemble');
    expect(renderedText(trailerOf(m15Res))).toBe(m15Notice);

    // 4. Mixed ecmwf_ifs025 + google_weathernext3_ensemble_mean
    service.getForecast.mockResolvedValue({
      ...ENVELOPE,
      hourly_units: {
        time: 'iso8601',
        temperature_2m_ecmwf_ifs025: '°C',
        temperature_2m_google_weathernext3_ensemble_mean: '°C',
      },
      hourly: {
        time: DAY,
        temperature_2m_ecmwf_ifs025: DAY.map(() => 8.5),
        temperature_2m_google_weathernext3_ensemble_mean: DAY.map(() => null),
      },
    });
    const mixedRes = await runToolContract(openmeteoGetForecastTool, {
      ...POINT,
      timezone: 'GMT',
      hourly_variables: ['temperature_2m'],
      models: ['ecmwf_ifs025', 'google_weathernext3_ensemble_mean'],
      forecast_days: 1,
    });
    const mixedNotice = noticeOf(mixedRes);
    expect(mixedNotice).toContain('openmeteo_get_ensemble');
    expect(mixedNotice).toContain('read it from ecmwf_ifs025');
    expect(renderedText(trailerOf(mixedRes))).toBe(mixedNotice);
  });

  it.each(['ncep_hgefs025_ensemble_mean', 'ncep_aigefs025_ensemble_mean'])(
    'openmeteo_get_forecast excludes %s from ensembleMeanRedirect even when all-null',
    async (model) => {
      service.getForecast.mockResolvedValue({
        ...ENVELOPE,
        hourly_units: { time: 'iso8601', temperature_2m: '°C' },
        hourly: { time: DAY, temperature_2m: DAY.map(() => null) },
      });

      const result = await runToolContract(openmeteoGetForecastTool, {
        ...POINT,
        timezone: 'GMT',
        hourly_variables: ['temperature_2m'],
        models: [model],
        forecast_days: 1,
      });

      const notice = noticeOf(result);
      expect(notice).toContain('Try another model, or omit models to use the default.');
      expect(notice).not.toContain('openmeteo_get_ensemble');
      expect(renderedText(trailerOf(result))).toBe(notice);
    },
  );

  it('openmeteo_get_ensemble never sets ensembleMeanRedirect when google_weathernext3_ensemble_mean is all-null', async () => {
    service.getEnsemble.mockResolvedValue({
      ...ENVELOPE,
      hourly_units: { time: 'iso8601', temperature_2m: '°C' },
      hourly: { time: DAY, temperature_2m: DAY.map(() => null) },
    });

    const result = await runToolContract(openmeteoGetEnsembleTool, {
      ...POINT,
      timezone: 'GMT',
      hourly_variables: ['temperature_2m'],
      models: ['google_weathernext3_ensemble_mean'],
      forecast_days: 1,
    });

    const notice = noticeOf(result);
    expect(notice).not.toContain('openmeteo_get_ensemble');
    expect(renderedText(trailerOf(result))).toBe(notice);
  });

  it.each([
    {
      name: 'openmeteo_get_historical',
      run: () => {
        service.getHistorical.mockResolvedValue({
          ...ENVELOPE,
          daily_units: { time: 'iso8601', temperature_2m_max: '°C' },
          daily: { time: DATES, temperature_2m_max: [null, null] },
        });
        return runToolContract(openmeteoGetHistoricalTool, {
          ...POINT,
          timezone: 'GMT',
          start_date: DATES[0] as string,
          end_date: DATES[1] as string,
          daily_variables: ['temperature_2m_max'],
          models: ['google_weathernext3_ensemble_mean'],
        });
      },
    },
    {
      name: 'openmeteo_get_marine',
      run: () => {
        service.getMarine.mockResolvedValue({
          ...ENVELOPE,
          daily_units: { time: 'iso8601', wave_height_max: 'm' },
          daily: { time: DATES, wave_height_max: [null, null] },
        });
        return runToolContract(openmeteoGetMarineTool, {
          ...POINT,
          timezone: 'GMT',
          daily_variables: ['wave_height_max'],
          models: ['custom_marine_ensemble_mean'],
          forecast_days: 2,
        });
      },
    },
    {
      name: 'openmeteo_get_flood',
      run: () => {
        service.getFlood.mockResolvedValue({
          ...ENVELOPE,
          daily_units: { time: 'iso8601', river_discharge: 'm³/s' },
          daily: { time: DATES, river_discharge: [null, null] },
        });
        return runToolContract(openmeteoGetFloodTool, {
          ...POINT,
          timezone: 'GMT',
          daily_variables: ['river_discharge'],
          models: ['custom_flood_ensemble_mean'],
          forecast_days: 2,
        });
      },
    },
    {
      name: 'openmeteo_get_climate',
      run: () => {
        service.getClimate.mockResolvedValue({
          ...ENVELOPE,
          daily_units: { time: 'iso8601', temperature_2m_max: '°C' },
          daily: { time: DATES, temperature_2m_max: [null, null] },
        });
        return runToolContract(openmeteoGetClimateTool, {
          ...POINT,
          timezone: 'GMT',
          start_date: DATES[0] as string,
          end_date: DATES[1] as string,
          daily_variables: ['temperature_2m_max'],
          models: ['custom_climate_ensemble_mean'],
        });
      },
    },
  ])(
    '$name does not set ensembleMeanRedirect on an all-null _ensemble_mean model',
    async ({ run }) => {
      const result = await run();
      const notice = noticeOf(result);
      expect(notice).not.toContain('openmeteo_get_ensemble');
      expect(renderedText(trailerOf(result))).toBe(notice);
    },
  );
});

describe('minutely_15 notice wiring on openmeteo_get_forecast (#155)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    canvas = undefined;
  });

  it('renders native-coverage, tilt, dropped-model, and evapotranspiration notices identically on both surfaces', async () => {
    const m15 = ['2026-12-29T10:00', '2026-12-29T10:15', '2026-12-29T10:30', '2026-12-29T10:45'];
    service.getForecast.mockResolvedValue({
      ...ENVELOPE,
      minutely_15_units: {
        time: 'iso8601',
        global_tilted_irradiance: 'W/m²',
        evapotranspiration: 'mm',
        latent_heat_flux: 'W/m²',
      },
      minutely_15: {
        time: m15,
        global_tilted_irradiance: [100, 110, 120, 130],
        evapotranspiration: [0, 0, 0.01, 0],
        latent_heat_flux: [20, 30, -6.9, 10],
      },
    });

    const result = await runToolContract(openmeteoGetForecastTool, {
      ...POINT,
      timezone: 'GMT',
      minutely_15_variables: ['global_tilted_irradiance', 'evapotranspiration'],
      models: ['dwd_icon_d2', 'ncep_gfs_seamless'],
      forecast_days: 1,
    });

    const notice = noticeOf(result);
    expect(notice).toContain('North America, Central Europe, and France');
    expect(notice).toContain('global_tilted_irradiance was computed for a horizontal surface');
    expect(notice).toContain('unattributable');
    expect(notice).toContain('15-minute evapotranspiration values');
    expect(renderedText(trailerOf(result))).toBe(notice);
  });
});

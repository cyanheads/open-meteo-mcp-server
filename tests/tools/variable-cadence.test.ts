/**
 * @fileoverview Tests for the cadence catalogs and the "undefined" unit tell.
 * @module tests/tools/variable-cadence.test
 */

import { describe, expect, it } from 'vitest';
import {
  describeCadenceMismatches,
  ENSEMBLE_CADENCE,
  FORECAST_CADENCE,
  findCadenceMismatches,
  findSeasonalMismatches,
  HISTORICAL_CADENCE,
  MARINE_CADENCE,
  undefinedUnitColumns,
} from '@/mcp-server/tools/variable-cadence.js';
import { BOTH_LISTS, MONTHLY_ONLY, WEEKLY_ONLY } from '../helpers/seasonal-names.js';

describe('findSeasonalMismatches', () => {
  it('reports each of the 67 single-list names in the other list and none in its own', () => {
    const wrong = findSeasonalMismatches(WEEKLY_ONLY, MONTHLY_ONLY);
    expect(wrong.map(({ variable, belongsIn }) => [variable, belongsIn])).toEqual([
      ...WEEKLY_ONLY.map((name) => [name, 'weekly_variables']),
      ...MONTHLY_ONLY.map((name) => [name, 'monthly_variables']),
    ]);
    expect(wrong).toHaveLength(67);
    expect(findSeasonalMismatches(MONTHLY_ONLY, WEEKLY_ONLY)).toEqual([]);
  });

  it('passes the 35 names in both lists and an unknown name either way', () => {
    const names = [...BOTH_LISTS, 'a_variable_open_meteo_added_later'];
    expect(BOTH_LISTS).toHaveLength(35);
    expect(findSeasonalMismatches(names, names)).toEqual([]);
  });

  it('offers no alternative the tool would refuse as mislabeled', () => {
    const offered = findSeasonalMismatches(WEEKLY_ONLY, MONTHLY_ONLY).flatMap(
      ({ alternatives }) => alternatives,
    );
    expect(new Set(offered)).toEqual(
      new Set(['temperature_2m_anomaly', 'precipitation_anomaly', 'pressure_msl_anomaly']),
    );
  });
});

describe('findCadenceMismatches', () => {
  it.each([
    ['forecast', FORECAST_CADENCE],
    ['historical', HISTORICAL_CADENCE],
    ['marine', MARINE_CADENCE],
    ['ensemble', ENSEMBLE_CADENCE],
  ])('knows the three moon variables as daily on the %s endpoint (#141)', (_endpoint, catalog) => {
    const moon = ['moonrise', 'moonset', 'moon_phase'];

    expect(findCadenceMismatches(catalog, undefined, moon)).toEqual([]);
    expect(findCadenceMismatches(catalog, moon, undefined)).toEqual(
      moon.map((variable) => ({
        variable,
        passedIn: 'hourly_variables',
        belongsIn: 'daily_variables',
        alternatives: [],
      })),
    );
  });

  it('knows the six archive soil names served hourly only (#141)', () => {
    const soil = [
      'soil_temperature_0_to_100cm',
      'soil_moisture_0_to_100cm',
      'soil_moisture_index_0_to_7cm',
      'soil_moisture_index_7_to_28cm',
      'soil_moisture_index_28_to_100cm',
      'soil_moisture_index_0_to_100cm',
    ];

    expect(findCadenceMismatches(HISTORICAL_CADENCE, soil, undefined)).toEqual([]);
    expect(
      findCadenceMismatches(HISTORICAL_CADENCE, undefined, soil).map(({ variable, belongsIn }) => [
        variable,
        belongsIn,
      ]),
    ).toEqual(soil.map((name) => [name, 'hourly_variables']));
  });

  it('isolates the single offender out of a list of valid daily siblings (#26)', () => {
    const mismatches = findCadenceMismatches(FORECAST_CADENCE, undefined, [
      'sunrise',
      'sunset',
      'temperature_2m_max',
      'temperature_2m_min',
      'precipitation_sum',
      'cloud_cover',
      'weather_code',
      'uv_index_max',
    ]);

    expect(mismatches).toHaveLength(1);
    expect(mismatches[0]).toMatchObject({
      variable: 'cloud_cover',
      passedIn: 'daily_variables',
      belongsIn: 'hourly_variables',
    });
  });

  it('catches a daily variable in hourly_variables (#26)', () => {
    const mismatches = findCadenceMismatches(FORECAST_CADENCE, ['precipitation_sum'], undefined);

    expect(mismatches).toHaveLength(1);
    expect(mismatches[0]).toMatchObject({
      variable: 'precipitation_sum',
      passedIn: 'hourly_variables',
      belongsIn: 'daily_variables',
    });
  });

  it('accepts at hourly cadence the daily names forecast and archive also serve hourly', () => {
    expect(
      findCadenceMismatches(
        FORECAST_CADENCE,
        ['temperature_2m_max', 'temperature_2m_min', 'growing_degree_days_base_0_limit_50'],
        undefined,
      ),
    ).toEqual([]);
    expect(
      findCadenceMismatches(
        HISTORICAL_CADENCE,
        ['temperature_2m_max', 'temperature_2m_min'],
        undefined,
      ),
    ).toEqual([]);
  });

  it('accepts at daily cadence the hourly names the ensemble API also serves daily', () => {
    expect(
      findCadenceMismatches(ENSEMBLE_CADENCE, undefined, ['sunshine_duration', 'weather_code']),
    ).toEqual([]);
  });

  it.each([
    ['forecast', FORECAST_CADENCE],
    ['archive', HISTORICAL_CADENCE],
  ])('still rejects on the %s catalog the daily names refused at hourly cadence', (_e, catalog) => {
    const refused = ['precipitation_sum', 'wind_speed_10m_max', 'temperature_2m_mean'];

    expect(findCadenceMismatches(catalog, refused, undefined).map((m) => m.variable)).toEqual(
      refused,
    );
  });

  it('passes an unknown name through — the catalogs are not an allowlist (#7)', () => {
    expect(
      findCadenceMismatches(
        FORECAST_CADENCE,
        ['temperature_2m', 'a_variable_open_meteo_added_later'],
        ['temperature_2m_max', 'another_new_daily_variable'],
      ),
    ).toEqual([]);
  });

  it('never reports a name the endpoint publishes under both cadences', () => {
    // weather_code and sunshine_duration are documented as hourly AND daily.
    expect(
      findCadenceMismatches(
        FORECAST_CADENCE,
        ['weather_code', 'sunshine_duration'],
        ['weather_code', 'sunshine_duration'],
      ),
    ).toEqual([]);
  });

  it('reports every offender in one pass so the caller converges in a single retry', () => {
    const mismatches = findCadenceMismatches(
      FORECAST_CADENCE,
      ['precipitation_sum'],
      ['cloud_cover'],
    );

    expect(mismatches.map((m) => m.variable)).toEqual(['precipitation_sum', 'cloud_cover']);
  });

  it('uses a per-endpoint catalog: a name another endpoint files is unknown here', () => {
    // precipitation_sum is a forecast daily name; the marine catalog does not carry it,
    // so it goes to the marine endpoint unchecked.
    expect(findCadenceMismatches(MARINE_CADENCE, ['precipitation_sum'], undefined)).toEqual([]);
    expect(findCadenceMismatches(FORECAST_CADENCE, ['precipitation_sum'], undefined)).toHaveLength(
      1,
    );
  });

  it('covers the marine and archive catalogs in both directions', () => {
    expect(
      findCadenceMismatches(MARINE_CADENCE, ['wave_height_max'], ['wave_height']).map(
        (m) => m.variable,
      ),
    ).toEqual(['wave_height_max', 'wave_height']);
    expect(
      findCadenceMismatches(HISTORICAL_CADENCE, ['precipitation_sum'], ['temperature_2m']).map(
        (m) => m.variable,
      ),
    ).toEqual(['precipitation_sum', 'temperature_2m']);
  });

  it('checks current_variables against the hourly set and points a daily name at daily_variables (#81)', () => {
    const mismatches = findCadenceMismatches(MARINE_CADENCE, undefined, undefined, [
      'wave_height',
      'wave_height_max',
      'a_variable_open_meteo_added_later',
    ]);

    expect(mismatches).toEqual([
      {
        variable: 'wave_height_max',
        passedIn: 'current_variables',
        belongsIn: 'daily_variables',
        alternatives: ['wave_height'],
      },
    ]);
    expect(describeCadenceMismatches(mismatches)).toBe(
      'wave_height_max is not valid in current_variables — Open-Meteo publishes it as a daily variable. Move it to daily_variables, or stay in current_variables with wave_height.',
    );
  });

  it('reports current offenders after the hourly and daily ones (#81)', () => {
    expect(
      findCadenceMismatches(
        MARINE_CADENCE,
        ['wave_period_max'],
        ['wave_period'],
        ['wave_direction_dominant'],
      ).map((m) => [m.variable, m.passedIn]),
    ).toEqual([
      ['wave_period_max', 'hourly_variables'],
      ['wave_period', 'daily_variables'],
      ['wave_direction_dominant', 'current_variables'],
    ]);
  });

  it('checks minutely_15_variables against the hourly set and points a daily name at daily_variables (#155)', () => {
    const mismatches = findCadenceMismatches(FORECAST_CADENCE, undefined, undefined, undefined, [
      'temperature_2m',
      'precipitation_sum',
      'a_variable_open_meteo_added_later',
    ]);

    expect(mismatches).toEqual([
      {
        variable: 'precipitation_sum',
        passedIn: 'minutely_15_variables',
        belongsIn: 'daily_variables',
        alternatives: ['precipitation'],
      },
    ]);
    expect(describeCadenceMismatches(mismatches)).toBe(
      'precipitation_sum is not valid in minutely_15_variables — Open-Meteo publishes it as a daily variable. Move it to daily_variables, or stay in minutely_15_variables with precipitation.',
    );
  });

  it('reports minutely_15 offenders after current ones (#155)', () => {
    expect(
      findCadenceMismatches(
        FORECAST_CADENCE,
        ['precipitation_sum'],
        ['cloud_cover'],
        ['wind_speed_10m_max'],
        ['sunrise'],
      ).map((m) => [m.variable, m.passedIn]),
    ).toEqual([
      ['precipitation_sum', 'hourly_variables'],
      ['cloud_cover', 'daily_variables'],
      ['wind_speed_10m_max', 'current_variables'],
      ['sunrise', 'minutely_15_variables'],
    ]);
  });

  it('returns nothing when both fields are omitted', () => {
    expect(findCadenceMismatches(FORECAST_CADENCE, undefined, undefined)).toEqual([]);
  });
});

describe('describeCadenceMismatches', () => {
  it('names the value, the field it arrived in, and the field it belongs in', () => {
    const text = describeCadenceMismatches(
      findCadenceMismatches(FORECAST_CADENCE, undefined, ['cloud_cover']),
    );

    expect(text).toContain('cloud_cover is not valid in daily_variables');
    expect(text).toContain('Move it to hourly_variables');
  });

  it('offers the same-cadence aggregates so a caller who wanted daily can stay daily', () => {
    const text = describeCadenceMismatches(
      findCadenceMismatches(FORECAST_CADENCE, undefined, ['cloud_cover']),
    );

    expect(text).toContain('cloud_cover_max');
    expect(text).toContain('cloud_cover_mean');
    expect(text).toContain('cloud_cover_min');
  });

  it('offers the base variable for a misplaced aggregate', () => {
    const text = describeCadenceMismatches(
      findCadenceMismatches(FORECAST_CADENCE, ['precipitation_sum'], undefined),
    );

    expect(text).toContain('precipitation_sum is not valid in hourly_variables');
    expect(text).toContain('Move it to daily_variables');
    expect(text).toContain('stay in hourly_variables with precipitation.');
  });

  it('words an hourly variable in daily_variables, and one with no counterpart after it, exactly', () => {
    expect(
      describeCadenceMismatches(
        findCadenceMismatches(FORECAST_CADENCE, ['sunset'], ['cloud_cover', 'is_day']),
      ),
    ).toBe(
      'sunset is not valid in hourly_variables — Open-Meteo publishes it as a daily variable. Move it to daily_variables or remove it. cloud_cover is not valid in daily_variables — Open-Meteo publishes it as an hourly variable. Move it to hourly_variables, or stay in daily_variables with cloud_cover_max, cloud_cover_mean, cloud_cover_min. is_day is not valid in daily_variables — Open-Meteo publishes it as an hourly variable. Move it to hourly_variables or remove it.',
    );
  });

  it('falls back to "or remove it" when the endpoint publishes no counterpart', () => {
    const text = describeCadenceMismatches(
      findCadenceMismatches(FORECAST_CADENCE, ['sunrise'], undefined),
    );

    expect(text).toBe(
      'sunrise is not valid in hourly_variables — Open-Meteo publishes it as a daily variable. Move it to daily_variables or remove it.',
    );
  });
});

describe('undefinedUnitColumns', () => {
  it('flags a column whose unit came back as the literal string "undefined"', () => {
    expect(
      undefinedUnitColumns({
        time: 'iso8601',
        temperature_2m: '°C',
        temperature_2m_max: 'undefined',
      }),
    ).toEqual(['temperature_2m_max']);
  });

  it('does not flag dimensionless variables, which carry an empty unit', () => {
    expect(undefinedUnitColumns({ time: 'iso8601', is_day: '', uv_index: '' })).toEqual([]);
  });

  it('handles an absent units map', () => {
    expect(undefinedUnitColumns(undefined)).toEqual([]);
  });

  it('reports across both cadence maps in argument order', () => {
    expect(
      undefinedUnitColumns(
        { time: 'iso8601', temperature_2m: '°C', pm2_5: 'undefined' },
        { time: 'iso8601', wave_height_max: 'undefined' },
      ),
    ).toEqual(['pm2_5', 'wave_height_max']);
  });
});

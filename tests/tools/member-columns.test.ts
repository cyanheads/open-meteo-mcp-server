/**
 * @fileoverview The member-column parse `openmeteo_get_ensemble` and `openmeteo_get_flood`
 * share, tabled once at its own seam: which variable, member, and model a column spells,
 * how many members each model returned, and the sentence naming a multi-model table's
 * columns. Each tool's suite proves only its wiring.
 * @module tests/tools/member-columns.test
 */

import { describe, expect, it } from 'vitest';
import {
  countMembers,
  describeModelColumns,
  membersByModel,
  readColumn,
} from '@/mcp-server/tools/member-columns.js';

const PAIR = ['ecmwf_ifs025_ensemble', 'ncep_gefs025'];

describe('readColumn', () => {
  it.each([
    // One model: upstream leaves the model name off.
    ['temperature_2m', ['ncep_gefs025'], { variable: 'temperature_2m' }],
    ['temperature_2m_member07', ['ncep_gefs025'], { variable: 'temperature_2m', member: '07' }],
    ['river_discharge_member50', [], { variable: 'river_discharge', member: '50' }],
    ['river_discharge_p75', [], { variable: 'river_discharge_p75' }],
    // Several models: every column ends in its model's name.
    ['temperature_2m_ncep_gefs025', PAIR, { variable: 'temperature_2m', model: 'ncep_gefs025' }],
    [
      'temperature_2m_member01_ecmwf_ifs025_ensemble',
      PAIR,
      { variable: 'temperature_2m', member: '01', model: 'ecmwf_ifs025_ensemble' },
    ],
    [
      'river_discharge_member12_forecast_v4',
      ['seamless_v4', 'forecast_v4'],
      { variable: 'river_discharge', member: '12', model: 'forecast_v4' },
    ],
    [
      'river_discharge_p75_seamless_v4',
      ['seamless_v4', 'forecast_v4'],
      { variable: 'river_discharge_p75', model: 'seamless_v4' },
    ],
    // A plain column in a multi-model response: upstream dropped every model but one.
    ['temperature_2m_member03', PAIR, { variable: 'temperature_2m', member: '03' }],
    // The longest requested name a column ends in wins.
    [
      'temperature_2m_member02_ncep_gefs025',
      ['gefs025', 'ncep_gefs025'],
      { variable: 'temperature_2m', member: '02', model: 'ncep_gefs025' },
    ],
    [
      'temperature_2m_member02_gefs025',
      ['gefs025', 'ncep_gefs025'],
      { variable: 'temperature_2m', member: '02', model: 'gefs025' },
    ],
    // Best Match carries endpoint-specific suffixes beside another model (#150).
    [
      'latent_heat_flux_archive_best_match',
      ['best_match', 'ncep_gfs_seamless'],
      { variable: 'latent_heat_flux', model: 'best_match' },
    ],
    [
      'evapotranspiration_archive_best_match',
      ['best_match', 'ncep_gfs_seamless'],
      { variable: 'evapotranspiration', model: 'best_match' },
    ],
    [
      'latent_heat_flux_archive_best_match',
      ['best_match', 'best_match'],
      { variable: 'latent_heat_flux', model: 'best_match' },
    ],
    [
      'latent_heat_flux_previous_day1_archive_best_match',
      ['best_match', 'ncep_gfs_seamless'],
      { variable: 'latent_heat_flux_previous_day1', model: 'best_match' },
    ],
    [
      'wave_height_marine_best_match',
      ['best_match', 'ecmwf_wam025'],
      { variable: 'wave_height', model: 'best_match' },
    ],
    [
      'latent_heat_flux_best_match',
      ['best_match', 'ncep_gfs_seamless'],
      { variable: 'latent_heat_flux', model: 'best_match' },
    ],
  ])('reads %s against %j', (column, models, expected) => {
    expect(readColumn(column, models)).toStrictEqual(expected);
  });
});

describe('membersByModel', () => {
  it('counts each model’s members once across variables and blocks, keyed in response order', () => {
    const hourly = {
      time: ['t'],
      temperature_2m_ncep_gefs025: [1],
      temperature_2m_member01_ncep_gefs025: [1],
      temperature_2m_member02_ncep_gefs025: [1],
      temperature_2m_ecmwf_ifs025_ensemble: [1],
      temperature_2m_member01_ecmwf_ifs025_ensemble: [1],
    };
    const daily = {
      time: ['d'],
      precipitation_sum_member01_ncep_gefs025: [1],
      precipitation_sum_member03_ncep_gefs025: [1],
    };

    const members = membersByModel(PAIR, hourly, daily);

    expect([...members.keys()]).toEqual(['ncep_gefs025', 'ecmwf_ifs025_ensemble']);
    expect([...(members.get('ncep_gefs025') ?? [])]).toEqual(['01', '02', '03']);
    expect([...(members.get('ecmwf_ifs025_ensemble') ?? [])]).toEqual(['01']);
  });

  it('keys plain member columns by undefined and skips plain control and statistic columns', () => {
    const members = membersByModel([], {
      time: ['d'],
      river_discharge: [1],
      river_discharge_p75: [1],
      river_discharge_member01: [1],
      river_discharge_member02: [null],
    });

    expect([...members.keys()]).toEqual([undefined]);
    expect(members.get(undefined)?.size).toBe(2);
  });

  it('gives a model whose columns carry no member an empty entry', () => {
    const members = membersByModel(['consolidated_v4', 'forecast_v4'], {
      time: ['d'],
      river_discharge_consolidated_v4: [1],
      river_discharge_forecast_v4: [1],
      river_discharge_member01_forecast_v4: [1],
    });

    expect(members.get('consolidated_v4')?.size).toBe(0);
    expect(members.get('forecast_v4')?.size).toBe(1);
  });

  it('returns no entry for an absent or column-free block', () => {
    expect(membersByModel(PAIR, undefined, { time: [] }).size).toBe(0);
  });
});

describe('countMembers', () => {
  it('sums the members of every model', () => {
    const members = new Map([
      ['seamless_v4', new Set(['01', '02'])],
      ['forecast_v4', new Set(['01'])],
    ]);

    expect(countMembers(members)).toBe(3);
  });

  it('is undefined when no model carries a member', () => {
    expect(countMembers(new Map())).toBeUndefined();
    expect(countMembers(new Map([['consolidated_v4', new Set<string>()]]))).toBeUndefined();
  });
});

describe('describeModelColumns', () => {
  it('names the column scheme from the first member column, and every model’s count', () => {
    const models = ['seamless_v4', 'forecast_v4'];
    const daily = {
      time: ['d'],
      river_discharge_seamless_v4: [1],
      river_discharge_member01_seamless_v4: [1],
      river_discharge_member02_seamless_v4: [1],
      river_discharge_p75_seamless_v4: [1],
      river_discharge_forecast_v4: [1],
      river_discharge_member01_forecast_v4: [1],
    };

    expect(describeModelColumns(membersByModel(models, daily), models, daily)).toBe(
      'This response carries 2 ensemble models, so every column ends in the name of its model: river_discharge_seamless_v4 is the control run of seamless_v4 and river_discharge_member01_seamless_v4 its member 01. Members per model, control runs not counted: seamless_v4 2, forecast_v4 1; member_count is their sum.',
    );
  });

  it('passes over a variable upstream returns without members, in either cadence', () => {
    // Live shape: sunrise comes back once per model, never per member.
    const hourly = { time: ['t'], is_day_ecmwf_ifs025_ensemble: [1], is_day_ncep_gefs025: [1] };
    const daily = {
      time: ['d'],
      sunrise_ecmwf_ifs025_ensemble: ['2026-12-22T15:55'],
      temperature_2m_max_ecmwf_ifs025_ensemble: [7],
      temperature_2m_max_member01_ecmwf_ifs025_ensemble: [6],
      sunrise_ncep_gefs025: ['2026-12-22T15:55'],
      temperature_2m_max_ncep_gefs025: [8],
      temperature_2m_max_member01_ncep_gefs025: [9],
    };

    expect(describeModelColumns(membersByModel(PAIR, hourly, daily), PAIR, hourly, daily)).toBe(
      'This response carries 2 ensemble models, so every column ends in the name of its model: temperature_2m_max_ecmwf_ifs025_ensemble is the control run of ecmwf_ifs025_ensemble and temperature_2m_max_member01_ecmwf_ifs025_ensemble its member 01. Members per model, control runs not counted: ecmwf_ifs025_ensemble 1, ncep_gefs025 1; member_count is their sum.',
    );
  });

  it('takes the example from the model that has members when the first one has none', () => {
    const models = ['consolidated_v4', 'forecast_v4'];
    const daily = {
      time: ['d'],
      river_discharge_consolidated_v4: [1],
      river_discharge_forecast_v4: [1],
      river_discharge_member01_forecast_v4: [1],
    };

    expect(describeModelColumns(membersByModel(models, daily), models, daily)).toBe(
      'This response carries 2 ensemble models, so every column ends in the name of its model: river_discharge_forecast_v4 is the control run of forecast_v4 and river_discharge_member01_forecast_v4 its member 01. Members per model, control runs not counted: consolidated_v4 0, forecast_v4 1; member_count is their sum.',
    );
  });

  it('names no member column when no column carries individual members', () => {
    const daily = {
      time: ['d'],
      sunrise_ecmwf_ifs025_ensemble: ['2026-12-22T15:55'],
      sunrise_ncep_gefs025: ['2026-12-22T15:55'],
    };

    expect(describeModelColumns(membersByModel(PAIR, daily), PAIR, daily)).toBe(
      'This response carries 2 ensemble models, so every column ends in the name of its model. No column in this response carries individual members, so there is no member_count.',
    );
  });

  it('uses memberless wording for multiple ensemble mean models (#156)', () => {
    // Live shape: issue-156/captures/ensemble-5-mean-models.json
    const models = ['google_weathernext3_ensemble_mean', 'ecmwf_ifs025_ensemble_mean'];
    const hourly = {
      time: ['2026-12-29T00:00'],
      temperature_2m_google_weathernext3_ensemble_mean: [11.1],
      temperature_2m_spread_google_weathernext3_ensemble_mean: [1.5],
      temperature_2m_ecmwf_ifs025_ensemble_mean: [9.7],
      temperature_2m_spread_ecmwf_ifs025_ensemble_mean: [0.8],
    };

    const members = membersByModel(models, hourly);
    expect(countMembers(members)).toBeUndefined();
    expect(describeModelColumns(members, models, hourly)).toBe(
      'This response carries 2 ensemble models, so every column ends in the name of its model. No column in this response carries individual members, so there is no member_count.',
    );
  });

  it('counts only the member model when mixing an ensemble mean model with a member model (#156)', () => {
    // Live shape: issue-156/captures/ensemble-mixed-mean-member.json
    const models = ['google_weathernext3_ensemble_mean', 'ecmwf_ifs025_ensemble'];
    const hourly = {
      time: ['2026-12-29T00:00'],
      temperature_2m_google_weathernext3_ensemble_mean: [11.1],
      temperature_2m_spread_google_weathernext3_ensemble_mean: [1.5],
      temperature_2m_ecmwf_ifs025_ensemble: [10.4],
      temperature_2m_member01_ecmwf_ifs025_ensemble: [9.1],
      temperature_2m_member02_ecmwf_ifs025_ensemble: [9.7],
    };

    const members = membersByModel(models, hourly);
    expect(countMembers(members)).toBe(2);
    expect(describeModelColumns(members, models, hourly)).toBe(
      'This response carries 2 ensemble models, so every column ends in the name of its model: temperature_2m_ecmwf_ifs025_ensemble is the control run of ecmwf_ifs025_ensemble and temperature_2m_member01_ecmwf_ifs025_ensemble its member 01. Members per model, control runs not counted: google_weathernext3_ensemble_mean 0, ecmwf_ifs025_ensemble 2; member_count is their sum.',
    );
  });

  it('says nothing for plain columns alone, or for none', () => {
    const plain = { time: ['d'], temperature_2m: [1], temperature_2m_member01: [1] };

    expect(describeModelColumns(membersByModel(PAIR, plain), PAIR, plain)).toBeUndefined();
    expect(describeModelColumns(new Map(), PAIR)).toBeUndefined();
  });
});

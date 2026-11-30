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
  it('names the column scheme from the first variable and model, and every model’s count', () => {
    const members = new Map([
      ['seamless_v4', new Set(['01', '02'])],
      ['forecast_v4', new Set(['01'])],
    ]);

    expect(describeModelColumns(members, ['river_discharge', 'river_discharge_p75'])).toBe(
      'This response carries 2 ensemble models, so every column ends in the name of its model: river_discharge_seamless_v4 is the control run of seamless_v4 and river_discharge_member01_seamless_v4 its member 01. Members per model, control runs not counted: seamless_v4 2, forecast_v4 1; member_count is their sum.',
    );
  });

  it('says nothing for plain member columns alone, or with no variable to name', () => {
    expect(describeModelColumns(new Map([[undefined, new Set(['01'])]]), ['t'])).toBeUndefined();
    expect(describeModelColumns(new Map([['m', new Set(['01'])]]), [])).toBeUndefined();
  });
});

/**
 * @fileoverview Tests for what a null column owes to a model Open-Meteo has discontinued:
 * which requested models count, the two dates each case turns on, and the sentence. The
 * notice the cases compose into is tabled in `response-notice.test.ts`.
 * @module tests/tools/discontinued-models.test
 */

import { describe, expect, it } from 'vitest';
import {
  type DatedBlocks,
  discontinuedNulls,
  discontinuedSentence,
  findDiscontinued,
} from '@/mcp-server/tools/discontinued-models.js';
import { byEnsembleVariable } from '@/mcp-server/tools/response-notice.js';

const plain = (column: string) => column;

/** The discontinued models `findDiscontinued` reports for a request, by name. */
const endedIn = (
  models: string[] | undefined,
  blocks: Partial<DatedBlocks> = {},
  variables = ['temperature_2m', 'temperature_2m_max'],
) => {
  const found = findDiscontinued(
    { models, variables },
    { utcOffsetSeconds: 0, ...blocks },
    byEnsembleVariable,
  );
  return found && [...found.ended.keys()];
};

describe('findDiscontinued', () => {
  it('names the discontinued models of a request in the order asked, each once', () => {
    expect(endedIn(['ncep_nam_conus', 'ecmwf_ifs025', 'kma_gdps', 'ncep_nam_conus'])).toEqual([
      'ncep_nam_conus',
      'kma_gdps',
    ]);
  });

  it.each([
    ['only live models', ['ecmwf_ifs025', 'ncep_hrrr_conus']],
    ['no models', undefined],
  ])('is undefined for %s', (_what, models) => {
    expect(endedIn(models)).toBeUndefined();
  });

  /*
   * A value dated past the last known data means the model runs again. ncep_nam_conus last
   * held one on 2026-11-05 GMT, which is 2026-11-06 in a zone ahead of it.
   */
  const NAM = ['ncep_nam_conus'];
  const daily = (time: string[], columns: Record<string, (number | string | null)[]>) => ({
    daily: { time, ...columns },
  });

  it.each([
    ['on the last day', '2026-11-05', NAM],
    ['a day after it', '2026-11-06', NAM],
    ['two days after it', '2026-11-07', undefined],
  ])('reads a value %s', (_when, date, expected) => {
    expect(endedIn(NAM, daily([date], { temperature_2m_max: [14.2] }))).toEqual(expected);
  });

  it('reads the latest value, not the latest row', () => {
    const time = ['2026-11-04', '2026-11-05', '2026-11-20'];
    expect(endedIn(NAM, daily(time, { temperature_2m_max: [14.2, null, null] }))).toEqual(NAM);
    expect(endedIn(NAM, daily(time, { temperature_2m_max: [null, null, 0] }))).toBeUndefined();
  });

  it('reads hourly, minutely_15, and current blocks too', () => {
    const hourly = { time: ['2026-12-23T05:00-06:00'], temperature_2m: [3.5] };
    expect(endedIn(NAM, { hourly })).toBeUndefined();
    const minutely_15 = { time: ['2026-12-23T05:15-06:00'], temperature_2m: [3.5] };
    expect(endedIn(NAM, { minutely_15 })).toBeUndefined();
    expect(
      endedIn(NAM, {
        minutely_15: { time: ['2026-12-23T05:15-06:00'], temperature_2m: [null] },
      }),
    ).toEqual(NAM);
    const current = { time: '2026-12-23T05:00-06:00', interval: 900 };
    expect(endedIn(NAM, { current: { ...current, temperature_2m: 3.5 } })).toBeUndefined();
    expect(endedIn(NAM, { current: { ...current, temperature_2m: null } })).toEqual(NAM);
  });

  // Live on 2026-12-22: a discontinued model answers every one of these for any date.
  it.each([
    ['sunrise', '2026-12-23T07:43-06:00'],
    ['moonset', '2026-12-23T06:49-06:00'],
    ['moon_phase', 0.463],
    ['daylight_duration', 34463.09],
    ['terrestrial_radiation', 167.7],
    ['is_day', 1],
    ['evapotranspiration', 0],
    ['evapotranspiration_previous_day1', 0],
    ['precipitation_hours', 0],
  ])('does not take %s for a sign of a running model', (column, value) => {
    expect(endedIn(NAM, daily(['2026-12-23'], { [column]: [value] }), [column])).toEqual(NAM);
  });

  it('puts a suffixed value on its own model, and a member’s on the member’s', () => {
    const time = ['2026-12-23'];
    const models = ['kma_gdps', 'ecmwf_ifs025'];
    expect(
      endedIn(
        models,
        daily(time, { temperature_2m_max_ecmwf_ifs025: [3], temperature_2m_max_kma_gdps: [null] }),
      ),
    ).toEqual(['kma_gdps']);
    expect(endedIn(models, daily(time, { temperature_2m_max_kma_gdps: [3] }))).toBeUndefined();
    expect(
      endedIn(
        ['bom_access_global_ensemble', 'ncep_gefs025'],
        daily(time, { temperature_2m_max_member01_ncep_gefs025: [3] }),
      ),
    ).toEqual(['bom_access_global_ensemble']);
  });

  it('counts a plain value for every requested model, since any of them can have produced it', () => {
    const models = ['ncep_nam_conus', 'kma_gdps', 'dwd_icon_d2'];
    expect(endedIn(models, daily(['2026-11-04'], { temperature_2m_max: [16.7] }))).toEqual([
      'ncep_nam_conus',
    ]);
    expect(endedIn(models, daily(['2026-12-23'], { temperature_2m_max: [1] }))).toBeUndefined();
  });
});

describe('discontinuedNulls', () => {
  const at = (utcOffsetSeconds: number, ...models: string[]) => {
    const found = findDiscontinued({ models, variables: [] }, { utcOffsetSeconds }, plain);
    if (!found) throw new Error('no discontinued model in the fixture');
    return found;
  };
  const allNull = { model: undefined, servedByAnother: false, trailingNullRows: undefined };
  const NAM = { models: ['ncep_nam_conus'] };
  const ONLY = { ...NAM, onlyCause: true };

  /*
   * ncep_nam_conus: documented end 2026-11-01, last value 2026-11-05T18:00 GMT. A window that
   * starts the day after in GMT has nothing else to blame; one that reaches back to that day
   * has, and one that ends by it owes the discontinuation nothing.
   */
  it.each([
    ['daily in GMT, from the day after', 0, ['2026-11-06', '2026-11-08'], ONLY],
    ['daily in GMT, from the last day', 0, ['2026-11-05', '2026-11-08'], NAM],
    ['daily in GMT, to the last day', 0, ['2026-11-03', '2026-11-05'], undefined],
    ['daily in GMT, to the day after', 0, ['2026-11-03', '2026-11-06'], NAM],
    // UTC-06:00: the 11-05 row runs to 11-06T06:00 GMT, past the last value.
    ['daily behind GMT, from the day after', -21600, ['2026-11-06', '2026-11-08'], ONLY],
    ['daily behind GMT, on the last day', -21600, ['2026-11-05', '2026-11-05'], NAM],
    ['daily behind GMT, to the day before', -21600, ['2026-11-03', '2026-11-04'], undefined],
    // UTC+09:00: the 11-06 row starts at 11-05T15:00 GMT, before the last value.
    ['daily ahead of GMT, from the day after', 32400, ['2026-11-06', '2026-11-08'], NAM],
    ['daily ahead of GMT, two days after', 32400, ['2026-11-07', '2026-11-08'], ONLY],
    ['daily ahead of GMT, to the last day', 32400, ['2026-11-03', '2026-11-05'], undefined],
    [
      'hourly behind GMT, from the day after',
      -21600,
      ['2026-11-06T00:00-06:00', '2026-11-08T23:00-06:00'],
      ONLY,
    ],
    [
      'hourly behind GMT, on the last day',
      -21600,
      ['2026-11-05T00:00-06:00', '2026-11-05T23:00-06:00'],
      NAM,
    ],
    [
      'hourly ahead of GMT, from the day after',
      32400,
      ['2026-11-06T00:00+09:00', '2026-11-08T23:00+09:00'],
      NAM,
    ],
    [
      'hourly ahead of GMT, two days after',
      32400,
      ['2026-11-07T00:00+09:00', '2026-11-08T23:00+09:00'],
      ONLY,
    ],
  ])('reads an all-null window: %s', (_window, offset, times, expected) => {
    expect(discontinuedNulls(allNull, times, at(offset, 'ncep_nam_conus'))).toEqual(expected);
  });

  it.each([
    ['past the documented date', 3, ['2026-10-30', '2026-11-02'], NAM],
    // Ends before the last day anyone saw a value: a variable that stopped with its last run.
    ['past the documented date, before the last data', 1, ['2026-10-30', '2026-11-04'], NAM],
    ['to the documented date', 3, ['2026-10-30', '2026-11-01'], undefined],
    [
      'past it, with nulls only before or between values',
      0,
      ['2026-10-30', '2026-11-04'],
      undefined,
    ],
  ])('reads values then nulls: %s', (_window, trailingNullRows, times, expected) => {
    for (const offset of [0, -21600, 32400]) {
      expect(
        discontinuedNulls({ ...allNull, trailingNullRows }, times, at(offset, 'ncep_nam_conus')),
      ).toEqual(expected);
    }
  });

  it('is a fact, not the cause, where another requested model has the variable', () => {
    expect(
      discontinuedNulls(
        { model: 'ncep_nam_conus', servedByAnother: true, trailingNullRows: undefined },
        ['2026-12-23', '2026-12-24'],
        at(0, 'ncep_nam_conus', 'ecmwf_ifs025'),
      ),
    ).toEqual(NAM);
  });

  it('leaves a live model’s column alone', () => {
    expect(
      discontinuedNulls(
        { ...allNull, model: 'ecmwf_ifs025' },
        ['2026-12-23'],
        at(0, 'ncep_nam_conus', 'ecmwf_ifs025'),
      ),
    ).toBeUndefined();
  });

  it('is the only cause of a plain column only when every requested model has ended before the window', () => {
    const window = ['2026-12-23', '2026-12-24'];
    expect(discontinuedNulls(allNull, window, at(0, 'ncep_nam_conus', 'dwd_icon_d2'))).toEqual(NAM);
    expect(discontinuedNulls(allNull, window, at(0, 'ncep_nam_conus', 'kma_ldps'))).toEqual({
      models: ['ncep_nam_conus', 'kma_ldps'],
      onlyCause: true,
    });
    // On 2026-05-01 only the KMA model had ended.
    expect(
      discontinuedNulls(allNull, ['2026-05-01', '2026-05-02'], at(0, 'ncep_nam_conus', 'kma_ldps')),
    ).toEqual({ models: ['kma_ldps'] });
  });

  it('stands on the documented date for a model no value was ever found for', () => {
    const bom = at(0, 'bom_access_global_ensemble');
    const models = ['bom_access_global_ensemble'];
    expect(discontinuedNulls(allNull, ['2025-06-27'], bom)).toEqual({ models, onlyCause: true });
    expect(discontinuedNulls(allNull, ['2025-06-26', '2025-06-27'], bom)).toEqual({ models });
    expect(discontinuedNulls(allNull, ['2025-06-26'], bom)).toBeUndefined();
  });
});

describe('discontinuedSentence', () => {
  const found = findDiscontinued(
    { models: ['kma_gdps', 'ncep_nam_conus', 'bom_access_global'], variables: [] },
    { utcOffsetSeconds: 0 },
    plain,
  );

  it.each([
    [
      ['kma_gdps'],
      'Open-Meteo lists kma_gdps as discontinued on 2026-03-31, so it has no current or forecast data.',
    ],
    [
      ['ncep_nam_conus', 'kma_gdps'],
      'Open-Meteo lists kma_gdps as discontinued on 2026-03-31 and ncep_nam_conus on 2026-11-01, so they have no current or forecast data.',
    ],
    [
      ['kma_gdps', 'ncep_nam_conus', 'bom_access_global'],
      'Open-Meteo lists kma_gdps as discontinued on 2026-03-31, ncep_nam_conus on 2026-11-01 and bom_access_global on 2025-06-26, so they have no current or forecast data.',
    ],
  ])('names %j with the documented dates', (models, expected) => {
    if (!found) throw new Error('no discontinued model in the fixture');
    expect(discontinuedSentence(new Set(models), found)).toBe(expected);
  });
});

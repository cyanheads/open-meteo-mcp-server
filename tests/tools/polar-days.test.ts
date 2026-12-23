/**
 * @fileoverview Tests for reading polar day and polar night out of the daily `sunrise` and
 * `sunset` columns, and for the sun event added to a request and dropped from its answer
 * (#136). Rows are live captures unless a case says otherwise.
 * @module tests/tools/polar-days.test
 */

import { describe, expect, it } from 'vitest';
import type { DailyEnvelope } from '@/mcp-server/tools/instant-offsets.js';
import {
  type PolarDates,
  readPolarDays,
  withBothSunEvents,
} from '@/mcp-server/tools/polar-days.js';

type Row = readonly [date: string, sunrise: string | null, sunset: string | null];

/** One plain or model-suffixed pair of columns from its rows. */
const pair = (rows: readonly Row[], suffix = '') => ({
  [`sunrise${suffix}`]: rows.map(([, sunrise]) => sunrise),
  [`sunset${suffix}`]: rows.map(([, , sunset]) => sunset),
});

const envelope = (
  time: readonly string[],
  columns: Record<string, (string | number | null)[]>,
  utcOffsetSeconds = 0,
): DailyEnvelope => ({
  utc_offset_seconds: utcOffsetSeconds,
  daily_units: Object.fromEntries(
    ['time', ...Object.keys(columns)].map((column) => [
      column,
      /^(time|sun(rise|set))/.test(column) ? 'iso8601' : '°C',
    ]),
  ),
  daily: { time: [...time], ...columns },
});

const read = (rows: readonly Row[]): readonly PolarDates[] =>
  readPolarDays(
    envelope(
      rows.map(([date]) => date),
      pair(rows),
    ),
    undefined,
  ).polarDays.columns;

describe('withBothSunEvents', () => {
  it.each([
    ['sunrise', ['sunrise', 'temperature_2m_max'], 'sunset'],
    ['sunset', ['temperature_2m_max', 'sunset'], 'sunrise'],
  ])('adds the counterpart of %s last, in a list of its own', (_asked, daily, added) => {
    const before = [...daily];
    const result = withBothSunEvents(daily);

    expect(result).toEqual({ daily: [...before, added], addedSunEvent: added });
    expect(daily).toEqual(before);
  });

  it.each([
    ['both', ['sunset', 'sunrise']],
    ['neither', ['temperature_2m_max', 'daylight_duration']],
    ['no daily variables', undefined],
  ])('hands back the same list for %s', (_label, daily) => {
    const result = withBothSunEvents(daily);

    expect(result.daily).toBe(daily);
    expect(result.addedSunEvent).toBeUndefined();
  });
});

describe('readPolarDays: which rows are polar', () => {
  it.each<[string, readonly Row[], Pick<PolarDates, 'down' | 'up'>]>([
    [
      'the row’s own 00:00 twice: the sun stays down (Longyearbyen)',
      [['2026-12-21', '2026-12-21T00:00', '2026-12-21T00:00']],
      { down: ['2026-12-21'], up: [] },
    ],
    [
      'the row’s 00:00 and the next date’s: the sun stays up (McMurdo)',
      [['2026-12-22', '2026-12-22T00:00', '2026-12-23T00:00']],
      { down: [], up: ['2026-12-22'] },
    ],
    [
      'the last row of a year, a month, and a leap February (synthetic)',
      [
        ['2025-12-31', '2025-12-31T00:00', '2026-01-01T00:00'],
        ['2024-02-28', '2024-02-28T00:00', '2024-02-29T00:00'],
        ['2024-02-29', '2024-02-29T00:00', '2024-03-01T00:00'],
      ],
      { down: [], up: ['2025-12-31', '2024-02-28', '2024-02-29'] },
    ],
    [
      'both edges of Tromsø’s polar day, whose neighbours are real events minutes from midnight',
      [
        ['2026-05-17', '2026-05-17T00:18', '2026-05-17T23:25'],
        ['2026-05-18', '2026-05-18T00:00', '2026-05-19T00:00'],
        ['2026-07-25', '2026-07-25T00:00', '2026-07-26T00:00'],
        ['2026-07-26', '2026-07-26T00:07', '2026-07-26T23:12'],
      ],
      { down: [], up: ['2026-05-18', '2026-07-25'] },
    ],
    [
      'a day under a minute long: equal values away from 00:00 are a real sunrise and sunset',
      [
        ['2011-06-15', '2011-06-15T10:43', '2011-06-15T11:11'],
        ['2011-06-16', '2011-06-16T10:57', '2011-06-16T10:57'],
        ['2011-06-17', '2011-06-17T00:00', '2011-06-17T00:00'],
      ],
      { down: ['2011-06-17'], up: [] },
    ],
    [
      'the pole turning from night to day overnight',
      [
        ['2025-09-20', '2025-09-20T00:00', '2025-09-20T00:00'],
        ['2025-09-21', '2025-09-21T00:00', '2025-09-22T00:00'],
      ],
      { down: ['2025-09-20'], up: ['2025-09-21'] },
    ],
    [
      'a real sunrise the evening before its row, as 66.0, 18.96 has in GMT',
      [
        ['2025-06-29', '2025-06-29T00:00', '2025-06-30T00:00'],
        ['2025-06-30', '2025-06-29T22:53', '2025-06-30T22:29'],
      ],
      { down: [], up: ['2025-06-29'] },
    ],
    [
      'one boundary beside a real event (synthetic)',
      [
        ['2026-05-18', '2026-05-18T00:00', '2026-05-18T23:41'],
        ['2026-05-19', '2026-05-19T00:12', '2026-05-20T00:00'],
        // A day apart, but neither value sits on the row's own midnight.
        ['2026-05-20', '2026-05-20T01:00', '2026-05-21T01:00'],
      ],
      { down: [], up: [] },
    ],
    [
      'null in either column (synthetic)',
      [
        ['2026-12-21', null, null],
        ['2026-12-22', '2026-12-22T00:00', null],
        ['2026-12-23', null, '2026-12-23T00:00'],
      ],
      { down: [], up: [] },
    ],
  ])('%s', (_label, rows, expected) => {
    expect(read(rows)).toEqual([{ suffix: '', ...expected }]);
  });

  it('pairs each model’s columns by suffix, in response order', () => {
    // Live capture, era5 beside ecmwf_ifs at 69.65, 18.96 on 2026-11-27 and 11-28.
    const time = ['2026-11-27', '2026-11-28'];
    const { polarDays } = readPolarDays(
      envelope(
        time,
        {
          sunrise_era5: ['2026-11-27T00:00', '2026-11-28T00:00'],
          sunset_era5: ['2026-11-27T00:00', '2026-11-28T00:00'],
          sunrise_ecmwf_ifs: ['2026-11-27T11:14', '2026-11-28T00:00'],
          sunset_ecmwf_ifs: ['2026-11-27T11:47', '2026-11-28T00:00'],
        },
        3600,
      ),
      'sunset',
    );

    expect(polarDays).toEqual({
      columns: [
        { suffix: '_era5', up: [], down: time },
        { suffix: '_ecmwf_ifs', up: [], down: ['2026-11-28'] },
      ],
      events: ['sunrise'],
      utcOffsetSeconds: 3600,
    });
  });

  it.each([
    ['no daily block', { utc_offset_seconds: 0 }, []],
    ['no sun columns', envelope(['2026-12-21'], { temperature_2m_max: [-9] }), []],
    [
      'a sunrise column whose sunset is absent',
      envelope(['2026-12-21'], { sunrise: ['2026-12-21T00:00'] }),
      [{ suffix: '', up: [], down: [] }],
    ],
    ['a sunset column alone', envelope(['2026-12-21'], { sunset: ['2026-12-21T00:00'] }), []],
    ['no rows', envelope([], { sunrise: [], sunset: [] }), [{ suffix: '', up: [], down: [] }]],
  ])('finds no date in %s, without an error', (_label, input, expected) => {
    expect(readPolarDays(input, undefined).polarDays.columns).toEqual(expected);
  });
});

describe('readPolarDays: the sun event that was added', () => {
  const rows: readonly Row[] = [['2026-12-21', '2026-12-21T00:00', '2026-12-21T00:00']];

  it('drops the added column and its unit, plain and per model, and keeps the rest', () => {
    const input = envelope(['2026-12-21'], {
      temperature_2m_max_era5: [-9],
      ...pair(rows, '_era5'),
      ...pair(rows, '_archive_best_match'),
      sunshine_duration_era5: [0],
    });
    const before = structuredClone(input);

    const { data, polarDays } = readPolarDays(input, 'sunrise');

    const kept = [
      'time',
      'temperature_2m_max_era5',
      'sunset_era5',
      'sunset_archive_best_match',
      'sunshine_duration_era5',
    ];
    expect(Object.keys(data.daily ?? {})).toEqual(kept);
    expect(Object.keys(data.daily_units ?? {})).toEqual(kept);
    expect(polarDays.events).toEqual(['sunset']);
    expect(polarDays.columns).toHaveLength(2);
    expect(input).toEqual(before);
  });

  it('returns the envelope itself when nothing was added', () => {
    const input = envelope(['2026-12-21'], pair(rows));
    const { data, polarDays } = readPolarDays(input, undefined);

    expect(data).toBe(input);
    expect(polarDays.events).toEqual(['sunrise', 'sunset']);
  });

  it('adds no daily block or unit map the response did not carry', () => {
    const { data } = readPolarDays({ utc_offset_seconds: 3600 }, 'sunset');
    expect(data).toEqual({ utc_offset_seconds: 3600 });
  });
});

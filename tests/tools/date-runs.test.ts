/**
 * @fileoverview Tests for the phrase a notice uses for a list of daily dates: a lone date,
 * a count with ranges, and the cap on how many periods are written out.
 * @module tests/tools/date-runs.test
 */

import { describe, expect, it } from 'vitest';
import { describeDates, describeDatesByModel, nextDate } from '@/mcp-server/tools/date-runs.js';

describe('nextDate', () => {
  it.each([
    ['2026-06-21', '2026-06-22'],
    ['2026-02-28', '2026-03-01'],
    ['2024-02-28', '2024-02-29'],
    ['2025-12-31', '2026-01-01'],
    ['1950-01-01', '1950-01-02'],
    // The dates local clocks change on: a date is a label, so no zone shortens or stretches it.
    ['2026-03-29', '2026-03-30'],
    ['2026-10-25', '2026-10-26'],
  ])('%s → %s', (date, expected) => {
    expect(nextDate(date)).toBe(expected);
  });
});

describe('describeDates', () => {
  it.each([
    ['a lone date', ['2026-12-21'], '2026-12-21'],
    [
      'consecutive dates as one range',
      ['2026-12-21', '2026-12-22', '2026-12-23'],
      '3 dates (2026-12-21 to 2026-12-23)',
    ],
    [
      'a range across a leap day and a year end',
      ['2023-12-31', '2024-01-01', '2024-02-28', '2024-02-29', '2024-03-01'],
      '5 dates (2023-12-31 to 2024-01-01, 2024-02-28 to 2024-03-01)',
    ],
    [
      'dates that never touch',
      ['2026-01-03', '2026-02-02', '2026-03-04'],
      '3 dates (2026-01-03, 2026-02-02, 2026-03-04)',
    ],
    [
      'exactly four periods in full',
      ['2026-01-01', '2026-01-03', '2026-01-05', '2026-01-07', '2026-01-08'],
      '5 dates (2026-01-01, 2026-01-03, 2026-01-05, 2026-01-07 to 2026-01-08)',
    ],
    [
      'four periods, then one more',
      ['2026-01-01', '2026-01-03', '2026-01-05', '2026-01-07', '2026-01-09', '2026-01-10'],
      '6 dates (2026-01-01, 2026-01-03, 2026-01-05, 2026-01-07, and 1 more period)',
    ],
    [
      'four periods, then a count of the rest',
      ['2026-01-01', '2026-01-03', '2026-01-05', '2026-01-07', '2026-01-09', '2026-01-11'],
      '6 dates (2026-01-01, 2026-01-03, 2026-01-05, 2026-01-07, and 2 more periods)',
    ],
  ])('writes %s', (_label, dates, expected) => {
    expect(describeDates(dates)).toBe(expected);
  });
});

describe('describeDatesByModel', () => {
  const entries = [
    { dates: ['2026-12-01'], model: 'era5' },
    { dates: [], model: 'cerra' },
    { dates: ['2026-12-01', '2026-12-02'], model: 'ecmwf_ifs' },
    { dates: ['2026-12-01'], model: 'era5_land' },
  ];

  it('gives each list of dates once with the models that share it, leaving out a model with none', () => {
    expect(describeDatesByModel(entries, true)).toEqual([
      '2026-12-01 in era5, era5_land',
      '2 dates (2026-12-01 to 2026-12-02) in ecmwf_ifs',
    ]);
  });

  it('gives the dates alone when no model is to be named', () => {
    expect(describeDatesByModel(entries.slice(0, 2), false)).toEqual(['2026-12-01']);
  });

  it('gives nothing when no model holds a date', () => {
    expect(describeDatesByModel([{ dates: [], model: 'era5' }], true)).toEqual([]);
  });
});

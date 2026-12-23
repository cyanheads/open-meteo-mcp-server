/**
 * @fileoverview Tests for the notice's reading of a null `moonrise` or `moonset`: a row
 * without the event, never missing data. The dates and values are live captures of
 * 2026-12-22 unless a test says otherwise.
 * @module tests/tools/moon-events.test
 */

import { describe, expect, it } from 'vitest';
import { openmeteoGetClimateTool } from '@/mcp-server/tools/definitions/get-climate.tool.js';
import { openmeteoGetEnsembleTool } from '@/mcp-server/tools/definitions/get-ensemble.tool.js';
import { openmeteoGetFloodTool } from '@/mcp-server/tools/definitions/get-flood.tool.js';
import { openmeteoGetForecastTool } from '@/mcp-server/tools/definitions/get-forecast.tool.js';
import { openmeteoGetHistoricalTool } from '@/mcp-server/tools/definitions/get-historical.tool.js';
import { openmeteoGetMarineTool } from '@/mcp-server/tools/definitions/get-marine.tool.js';
import type { DailyEnvelope } from '@/mcp-server/tools/instant-offsets.js';
import { describeMoonlessRows, isMoonEventColumn } from '@/mcp-server/tools/moon-events.js';

/** `count` consecutive ISO dates from `from`. */
const dates = (count: number, from: string): string[] =>
  Array.from({ length: count }, (_, i) =>
    new Date(Date.parse(from) + i * 86_400_000).toISOString().slice(0, 10),
  );

/** Columns under the unit `iso8601`, null on the dates listed and holding an event on the rest. */
const envelope = (
  time: string[],
  nulls: Record<string, readonly string[]>,
  utc_offset_seconds = -28800,
): DailyEnvelope => ({
  daily: {
    time,
    ...Object.fromEntries(
      Object.entries(nulls).map(([column, on]) => [
        column,
        time.map((date) => (on.includes(date) ? null : `${date}T12:00-08:00`)),
      ]),
    ),
  },
  daily_units: {
    time: 'iso8601',
    ...Object.fromEntries(Object.keys(nulls).map((column) => [column, 'iso8601'])),
  },
  utc_offset_seconds,
});

const NOT_MISSING = 'That is not missing data: the moon';
const ROW = 'in the 24 hours that row covers, from 00:00 at';
const UP_OR_DOWN =
  'Where both are null the moon stayed above or below the horizon throughout, and the row does not say which: above if the next event after it is a moonset, below if a moonrise.';
const PER_MODEL =
  'Each model reads its own grid cell, so an event near midnight can fall on a different row.';

describe('isMoonEventColumn', () => {
  it.each([
    ['moonrise', true],
    ['moonset', true],
    ['moonrise_era5', true],
    ['moonset_marine_best_match', true],
    // Never null, so it stays in the coverage analysis.
    ['moon_phase', false],
    ['moon_phase_era5', false],
    ['sunrise', false],
    ['moonrises', false],
    ['x_moonrise', false],
  ])('%s: %s', (column, expected) => {
    expect(isMoonEventColumn(column)).toBe(expected);
  });
});

describe('describeMoonlessRows (#141)', () => {
  const december = dates(31, '2026-12-01');

  it('names a lone row, the event, and the offset the row starts at', () => {
    expect(
      describeMoonlessRows(envelope(['2026-12-01'], { moonrise: ['2026-12-01'] }), undefined),
    ).toBe(`moonrise is null for 2026-12-01. ${NOT_MISSING} did not rise ${ROW} UTC-08:00.`);
  });

  it('names the offset upstream applied, not the one the date observes', () => {
    // Seattle in July, asked in winter: the 07-08 row holds 2026-07-09T00:47-07:00.
    const text = describeMoonlessRows(
      envelope(dates(3, '2026-07-08'), { moonrise: ['2026-07-09'] }),
      undefined,
    );
    expect(text).toBe(
      `moonrise is null for 2026-07-09. ${NOT_MISSING} did not rise ${ROW} UTC-08:00.`,
    );
    expect(text).not.toMatch(/calendar day|that day|that date/);
  });

  it.each([
    ['GMT', 0, 'UTC+00:00'],
    ['a half-hour zone', 19800, 'UTC+05:30'],
    ['Kiritimati', 50400, 'UTC+14:00'],
  ])('writes the offset of %s', (_zone, seconds, offset) => {
    expect(
      describeMoonlessRows(envelope(december, { moonset: ['2026-12-18'] }, seconds), undefined),
    ).toBe(`moonset is null for 2026-12-18. ${NOT_MISSING} did not set ${ROW} ${offset}.`);
  });

  it('keeps the two events apart when they miss different rows', () => {
    // Seattle, December 2026.
    expect(
      describeMoonlessRows(
        envelope(december, { moonrise: ['2026-12-01', '2026-12-30'], moonset: ['2026-12-16'] }),
        undefined,
      ),
    ).toBe(
      `moonrise is null for 2 dates (2026-12-01, 2026-12-30). moonset is null for 2026-12-16. ${NOT_MISSING} did not rise, or did not set, ${ROW} UTC-08:00.`,
    );
  });

  it('gives rows with neither event as ranges, without saying whether the moon was up', () => {
    // 78.22, 15.65 from 2026-11-20 to 2026-12-21: circumpolar, then never rising.
    const both = [...dates(8, '2026-11-22'), ...dates(10, '2026-12-05'), ...dates(3, '2026-12-19')];
    const text = describeMoonlessRows(
      envelope(dates(32, '2026-11-20'), { moonrise: [...both, '2026-12-03'], moonset: both }, 3600),
      undefined,
    );
    expect(text).toBe(
      `moonrise is null for 2026-12-03. moonrise and moonset are both null for 21 dates (2026-11-22 to 2026-11-29, 2026-12-05 to 2026-12-14, 2026-12-19 to 2026-12-21). ${NOT_MISSING} did not rise, or did not set, ${ROW} UTC+01:00. ${UP_OR_DOWN}`,
    );
  });

  it('words a response of nothing but such rows', () => {
    const week = dates(3, '2026-11-23');
    expect(
      describeMoonlessRows(envelope(week, { moonrise: week, moonset: week }, 3600), undefined),
    ).toBe(
      `moonrise and moonset are both null for 3 dates (2026-11-23 to 2026-11-25). ${NOT_MISSING} neither rose nor set ${ROW} UTC+01:00. ${UP_OR_DOWN}`,
    );
  });

  it('claims only the event that was asked for on such rows', () => {
    const week = dates(3, '2026-11-23');
    expect(describeMoonlessRows(envelope(week, { moonset: week }, 3600), undefined)).toBe(
      `moonset is null for 3 dates (2026-11-23 to 2026-11-25). ${NOT_MISSING} did not set ${ROW} UTC+01:00.`,
    );
  });

  it('counts the periods past the fourth', () => {
    const year = dates(365, '2026-01-01');
    const monthly = year.filter((_, i) => i % 30 === 3);
    expect(describeMoonlessRows(envelope(year, { moonrise: monthly }), undefined)).toContain(
      'moonrise is null for 13 dates (2026-01-04, 2026-02-03, 2026-03-05, 2026-04-04, and 9 more periods).',
    );
  });

  describe('with several models', () => {
    const models = ['era5', 'ecmwf_ifs', 'best_match'];
    const rows = dates(3, '2026-12-01');

    it('gives the dates once, with no model name, when every model agrees', () => {
      expect(
        describeMoonlessRows(
          envelope(rows, { moonrise_era5: ['2026-12-01'], moonrise_ecmwf_ifs: ['2026-12-01'] }),
          models,
        ),
      ).toBe(`moonrise is null for 2026-12-01. ${NOT_MISSING} did not rise ${ROW} UTC-08:00.`);
    });

    it('names the models that share dates together when one is a row off', () => {
      expect(
        describeMoonlessRows(
          envelope(rows, {
            moonrise_era5: ['2026-12-01'],
            moonrise_ecmwf_ifs: ['2026-12-02'],
            moonrise_archive_best_match: ['2026-12-01'],
          }),
          models,
        ),
      ).toBe(
        `moonrise is null for 2026-12-01 in era5, best_match; for 2026-12-02 in ecmwf_ifs. ${NOT_MISSING} did not rise ${ROW} UTC-08:00. ${PER_MODEL}`,
      );
    });

    it('names the one model with such a row, and reads both events per model', () => {
      expect(
        describeMoonlessRows(
          envelope(rows, {
            moonrise_era5: ['2026-12-01'],
            moonset_era5: ['2026-12-01'],
            moonrise_ecmwf_ifs: ['2026-12-01'],
            moonset_ecmwf_ifs: [],
          }),
          models,
        ),
      ).toBe(
        `moonrise is null for 2026-12-01 in ecmwf_ifs. moonrise and moonset are both null for 2026-12-01 in era5. ${NOT_MISSING} did not rise, or did not set, ${ROW} UTC-08:00. ${UP_OR_DOWN} ${PER_MODEL}`,
      );
    });

    it('names models only for the event they differ on', () => {
      // As two ensembles did at 66.6, 18.96 in autumn 2026: they agreed on moonrise alone.
      expect(
        describeMoonlessRows(
          envelope(rows, {
            moonrise_era5: ['2026-12-01', '2026-12-03'],
            moonset_era5: ['2026-12-03'],
            moonrise_ecmwf_ifs: ['2026-12-01'],
            moonset_ecmwf_ifs: [],
          }),
          models,
        ),
      ).toBe(
        `moonrise is null for 2026-12-01. moonrise and moonset are both null for 2026-12-03 in era5. ${NOT_MISSING} did not rise, or did not set, ${ROW} UTC-08:00. ${UP_OR_DOWN} ${PER_MODEL}`,
      );
    });

    it('needs no model name when upstream kept one model’s plain columns', () => {
      expect(describeMoonlessRows(envelope(rows, { moonrise: ['2026-12-02'] }), models)).toBe(
        `moonrise is null for 2026-12-02. ${NOT_MISSING} did not rise ${ROW} UTC-08:00.`,
      );
    });
  });

  it.each([
    ['every row holds its events', envelope(december, { moonrise: [], moonset: [] })],
    ['no moon variable was asked for', envelope(december, { sunrise: december })],
    ['there is no daily block', { utc_offset_seconds: 0 }],
    [
      'the column came back under the unit "undefined"',
      {
        ...envelope(['2026-12-01'], { moonrise: ['2026-12-01'] }),
        daily_units: { time: 'iso8601', moonrise: 'undefined' },
      },
    ],
  ])('says nothing when %s', (_when, given) => {
    expect(describeMoonlessRows(given, undefined)).toBeUndefined();
  });
});

describe('what the tool descriptions say of the moon variables (#141)', () => {
  const withCatalog = [
    openmeteoGetForecastTool,
    openmeteoGetHistoricalTool,
    openmeteoGetMarineTool,
    openmeteoGetEnsembleTool,
  ];

  it.each(withCatalog)('$name names all three as daily, with the scale of moon_phase', (tool) => {
    expect(tool.input.shape.daily_variables.description).toContain(
      'moonrise, moonset, and moon_phase are daily names too; moon_phase runs from 0 to 1, where 0 and 1 are the new moon, 0.25 first quarter, 0.5 full, and 0.75 last quarter.',
    );
  });

  it.each([...withCatalog, openmeteoGetClimateTool, openmeteoGetFloodTool])(
    '$name says what a null moonrise or moonset means, in the rows and the notice',
    (tool) => {
      expect(tool.output.shape.daily.description).toContain(
        'a null moonrise or moonset means that event did not happen in the 24 hours that row covers',
      );
      expect(tool.enrichment?.notice.description).toContain(
        'the dates whose moonrise or moonset is null because that event did not happen in the 24 hours that row covers',
      );
    },
  );
});

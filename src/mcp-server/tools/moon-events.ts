/**
 * @fileoverview The daily rows with no moonrise or no moonset, which Open-Meteo answers
 * with `null` where every other daily variable's `null` is missing data.
 *
 * The moon rises about 50 minutes later each day, so roughly once a month a row holds no
 * moonrise and once no moonset, and at high latitudes neither happens for a week or more.
 * A row covers 24 hours from 00:00 at the response's `utc_offset_seconds` on every
 * endpoint, flood and climate included, whatever offset its date observes: asked in winter,
 * Seattle's 2026-07-09 row is null while the 2026-07-08 row holds
 * `2026-07-09T00:47-07:00`. So the notice speaks of those 24 hours, never of the calendar day.
 *
 * `moon_phase` is never null and is read as any other variable.
 *
 * @module mcp-server/tools/moon-events
 */

import { describeDatesByModel } from './date-runs.js';
import { type DailyEnvelope, formatUtcOffset } from './instant-offsets.js';
import { isVariableColumn, suffixModel } from './model-columns.js';

/** True for a `moonrise` or `moonset` column, plain or model-suffixed. */
export function isMoonEventColumn(column: string): boolean {
  return isVariableColumn(column, 'moonrise') || isVariableColumn(column, 'moonset');
}

/** The dates one model's rows hold no event on, each date under exactly one of the three. */
interface MoonlessDates {
  readonly both: string[];
  readonly moonrise: string[];
  readonly moonset: string[];
  readonly suffix: string;
}

/** The sentence each kind of row opens the notice with, in the order they are given. */
const KINDS = [
  ['moonrise', 'moonrise is null'],
  ['moonset', 'moonset is null'],
  ['both', 'moonrise and moonset are both null'],
] as const;

/** What the moon missed, where one kind of row is all there is. */
const MISSED = {
  both: 'neither rose nor set',
  moonrise: 'did not rise',
  moonset: 'did not set',
} as const;

/**
 * The sentences naming the rows whose `moonrise` or `moonset` is null and what that means,
 * or `undefined` when none is.
 *
 * Every model reads its own grid cell, so an event near midnight can sit on different rows
 * per model. The dates of each kind are given once, with no model name, when every model's
 * agree; otherwise each set of dates is followed by the models that share it.
 *
 * A row with neither event does not say whether the moon was up, and the notice gives the
 * rule instead: the first event after it. The last event before it looks as good and is not,
 * because a row holds only the first moonrise and the first moonset of its 24 hours and
 * near these stretches the moon can rise or set twice in one. Over 2025 at five
 * high-latitude points, the last event listed before a stretch pointed the wrong way for 11
 * of 130 stretches (78.2, 15.7: moonrise 00:20 and moonset 16:06 on 2025-05-23, then ten
 * days up).
 */
export function describeMoonlessRows(
  envelope: DailyEnvelope,
  models: readonly string[] | undefined,
): string | undefined {
  const columns = moonlessDates(envelope);
  const kinds = KINDS.flatMap(([kind, label]) => {
    const entries = columns.map(({ [kind]: dates, suffix }) => ({
      dates,
      model: suffixModel(suffix, models),
    }));
    const differs = new Set(entries.map(({ dates }) => dates.join())).size > 1;
    const parts = describeDatesByModel(entries, differs);
    if (parts.length === 0) return [];
    return [{ differs, kind, rows: `${label} ${parts.map((part) => `for ${part}`).join('; ')}.` }];
  });
  const [first, ...others] = kinds;
  if (!first) return;

  const missed = others.length > 0 ? 'did not rise, or did not set,' : MISSED[first.kind];
  const sentences = [
    ...kinds.map(({ rows }) => rows),
    `That is not missing data: the moon ${missed} in the 24 hours that row covers, from 00:00 at UTC${formatUtcOffset(envelope.utc_offset_seconds)}.`,
  ];
  if (kinds.some(({ kind }) => kind === 'both')) {
    sentences.push(
      'Where both are null the moon stayed above or below the horizon throughout, and the row does not say which: above if the next event after it is a moonset, below if a moonrise.',
    );
  }
  if (kinds.some(({ differs }) => differs)) {
    sentences.push(
      'Each model reads its own grid cell, so an event near midnight can fall on a different row.',
    );
  }
  return sentences.join(' ');
}

/** The {@link MoonlessDates} of every model the daily block carries a moon event column for. */
function moonlessDates({ daily, daily_units: units }: DailyEnvelope): MoonlessDates[] {
  if (!daily) return [];
  const served = (column: string) => (units?.[column] === 'undefined' ? undefined : daily[column]);
  const suffixes = new Set(
    Object.keys(daily)
      .filter(isMoonEventColumn)
      .map((column) => column.replace(/^moon(?:rise|set)/, '')),
  );
  return [...suffixes].map((suffix) => {
    const dates: MoonlessDates = { both: [], moonrise: [], moonset: [], suffix };
    const rises = served(`moonrise${suffix}`);
    const sets = served(`moonset${suffix}`);
    for (const [row, date] of daily.time.entries()) {
      const noRise = rises?.[row] === null;
      const noSet = sets?.[row] === null;
      if (noRise && noSet) dates.both.push(date);
      else if (noRise) dates.moonrise.push(date);
      else if (noSet) dates.moonset.push(date);
    }
    return dates;
  });
}

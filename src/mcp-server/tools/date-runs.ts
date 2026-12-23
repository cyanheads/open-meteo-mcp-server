/**
 * @fileoverview A list of daily dates, written short enough for a notice. A sentence about
 * the daily rows that share something (the sun never set on them, say) can hold one date or
 * thousands, mostly in unbroken stretches, so {@link describeDates} gives the count, the
 * first few stretches as ranges, and how many more there are.
 * @module mcp-server/tools/date-runs
 */

export const DAY_MS = 86_400_000;

/** Stretches written out before the rest are counted. */
const MAX_PERIODS = 4;

/** The `YYYY-MM-DD` date in GMT at `instant`, in epoch milliseconds. */
export function utcDate(instant: number): string {
  return new Date(instant).toISOString().slice(0, 10);
}

/** The calendar date after `date`, both `YYYY-MM-DD`. */
export function nextDate(date: string): string {
  return utcDate(Date.parse(date) + DAY_MS);
}

/**
 * `dates` (ascending `YYYY-MM-DD`, at least one) as a phrase that follows "on" or "for":
 * a lone date as itself, otherwise the number of dates and then the periods they fall in,
 * consecutive dates as a range. At most {@link MAX_PERIODS} periods are written out and the
 * rest counted: `112 dates (2025-01-01 to 2025-02-14, 2025-10-26 to 2025-12-31)`.
 */
export function describeDates(dates: readonly string[]): string {
  if (dates.length === 1) return dates.join();
  const periods: { readonly first: string; last: string }[] = [];
  for (const date of dates) {
    const open = periods.at(-1);
    if (open && nextDate(open.last) === date) open.last = date;
    else periods.push({ first: date, last: date });
  }
  const shown = periods
    .slice(0, MAX_PERIODS)
    .map(({ first, last }) => (first === last ? first : `${first} to ${last}`));
  const rest = periods.length - shown.length;
  const more = rest > 0 ? `, and ${rest} more ${rest === 1 ? 'period' : 'periods'}` : '';
  return `${dates.length} dates (${shown.join(', ')}${more})`;
}

/** One model's dates for {@link describeDatesByModel}. */
export interface ModelDates {
  readonly dates: readonly string[];
  readonly model: string;
}

/**
 * Each distinct list of dates once, as {@link describeDates} writes it: alone, or followed
 * by the models that share it when `named`. Models holding no date are left out.
 */
export function describeDatesByModel(entries: readonly ModelDates[], named: boolean): string[] {
  const groups = new Map<
    string,
    { readonly dates: readonly string[]; readonly models: string[] }
  >();
  for (const { dates, model } of entries) {
    if (dates.length === 0) continue;
    const key = dates.join();
    const group = groups.get(key) ?? { dates, models: [] };
    group.models.push(model);
    groups.set(key, group);
  }
  return [...groups.values()].map(
    ({ dates, models }) => `${describeDates(dates)}${named ? ` in ${models.join(', ')}` : ''}`,
  );
}

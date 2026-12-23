/**
 * @fileoverview The polar dates in Open-Meteo's daily `sunrise` and `sunset`.
 *
 * Where the sun does not cross the horizon Open-Meteo still fills both columns, with day
 * boundaries: `sunrise` is the row's own `<date>T00:00`, and `sunset` is the same string
 * while the sun stays down or the next date's `T00:00` while it stays up. Those read as
 * ordinary timestamps, so the notice names the dates that carry them.
 *
 * Telling them takes both columns and upstream's own strings:
 *   - A sunrise at the row's 00:00 is the same string in polar day and polar night, so
 *     {@link withBothSunEvents} adds whichever of the two the caller left out to the
 *     outgoing list, and {@link readPolarDays} drops it again before anything else reads
 *     the response. It asks for no `daylight_duration`: that is an aggregate, which would
 *     switch on the daily-boundary sentence, and it is short of 24 hours on some polar-day
 *     rows at a season's edge.
 *   - Equal values alone prove nothing. A day under a minute long has a real sunrise and
 *     sunset in the same minute: `era5` at -67.5, 15.75 (GMT) gives 10:57 for both on
 *     2011-06-16, the day before its polar night starts.
 *   - `applyInstantOffsets` moves a boundary on a date in the other season to 01:00 or
 *     23:00, so the read comes before it.
 *
 * Upstream decides each row by the solar day around its noon, not by the row's 24 hours: a
 * polar-day row can hold the next row's real sunrise (66.0, 18.96 in GMT, 2025-06-29, where
 * the next row's sunrise is `2025-06-29T22:53`).
 *
 * @module mcp-server/tools/polar-days
 */

import type { ColumnarBlock } from '@/services/open-meteo/types.js';
import { nextDate } from './date-runs.js';
import type { DailyEnvelope } from './instant-offsets.js';
import { isVariableColumn } from './model-columns.js';

/** The two daily variables a polar date is read from. */
export type SunEvent = 'sunrise' | 'sunset';

/** An outgoing daily list holding both sun events or neither, and the one that was added to it. */
export interface DailyVariablesWithSunEvents<D extends string[] | undefined> {
  readonly addedSunEvent: SunEvent | undefined;
  readonly daily: D | string[];
}

/**
 * Append the sun event the caller left out when `daily` names just one of the two, keeping
 * upstream traffic at one request per tool call. The caller's own list is untouched.
 */
export function withBothSunEvents<D extends string[] | undefined>(
  daily: D,
): DailyVariablesWithSunEvents<D> {
  const sunrise = daily?.includes('sunrise') ?? false;
  const sunset = daily?.includes('sunset') ?? false;
  if (!daily || sunrise === sunset) return { daily, addedSunEvent: undefined };
  const addedSunEvent = sunrise ? 'sunset' : 'sunrise';
  return { daily: [...daily, addedSunEvent], addedSunEvent };
}

/** The polar dates of one `sunrise<suffix>` and `sunset<suffix>` pair, each list in response order. */
export interface PolarDates {
  /** Dates the sun stays down. */
  readonly down: readonly string[];
  /** What follows the variable name: empty on plain columns, `_<model>` beside another model. */
  readonly suffix: string;
  /** Dates the sun stays up. */
  readonly up: readonly string[];
}

/** What {@link readPolarDays} found: the input of the notice's polar sentence. */
export interface PolarDays {
  /** One entry per pair the response carries, polar dates or not. */
  readonly columns: readonly PolarDates[];
  /** The sun events the caller asked for, without the one added internally. */
  readonly events: readonly SunEvent[];
  /** The offset every day boundary is 00:00 at. */
  readonly utcOffsetSeconds: number;
}

/**
 * Read the polar dates out of a success envelope and drop `addedSunEvent`'s columns and
 * units from it. Call it on upstream's own strings, before `applyInstantOffsets` and before
 * anything else reads the response.
 *
 * A `null` value and a column without its counterpart yield no date. The input envelope is
 * left untouched.
 */
export function readPolarDays<E extends DailyEnvelope>(
  envelope: E,
  addedSunEvent: SunEvent | undefined,
): { data: E; polarDays: PolarDays } {
  const { daily, daily_units: units, utc_offset_seconds: utcOffsetSeconds } = envelope;
  const polarDays: PolarDays = {
    columns: daily ? polarDates(daily) : [],
    events: (['sunrise', 'sunset'] as const).filter((event) => event !== addedSunEvent),
    utcOffsetSeconds,
  };
  if (!addedSunEvent) return { data: envelope, polarDays };

  const kept = <T>(columns: Record<string, T>): Record<string, T> =>
    Object.fromEntries(
      Object.entries(columns).filter(([column]) => !isVariableColumn(column, addedSunEvent)),
    );
  return {
    data: {
      ...envelope,
      ...(daily && { daily: { ...kept(daily), time: daily.time } }),
      ...(units && { daily_units: kept(units) }),
    },
    polarDays,
  };
}

/** The {@link PolarDates} of every sunrise column in `daily`, read against its sunset. */
function polarDates(daily: ColumnarBlock): PolarDates[] {
  return Object.keys(daily)
    .filter((column) => isVariableColumn(column, 'sunrise'))
    .map((column) => {
      const suffix = column.slice('sunrise'.length);
      const sunrises = daily[column];
      const sunsets = daily[`sunset${suffix}`];
      const up: string[] = [];
      const down: string[] = [];
      for (const [row, date] of daily.time.entries()) {
        const midnight = `${date}T00:00`;
        if (sunrises?.[row] !== midnight) continue;
        const sunset = sunsets?.[row];
        if (sunset === midnight) down.push(date);
        else if (sunset === `${nextDate(date)}T00:00`) up.push(date);
      }
      return { suffix, up, down };
    });
}

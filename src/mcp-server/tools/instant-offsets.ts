/**
 * @fileoverview Offset-suffixed instants for Open-Meteo responses.
 *
 * Open-Meteo renders every ISO 8601 timestamp of a response at one offset — the zone's
 * `utc_offset_seconds` when it answered — and ignores daylight-saving changes inside the
 * requested range. A date in the other season therefore reads an hour off, and a
 * spring-forward night carries a local hour that never occurred. {@link applyInstantOffsets}
 * recovers each instant (upstream's wall clock − `utc_offset_seconds`, exact because
 * upstream documents its strings as that sum, floored to the minute) and renders it at the
 * offset in effect at that instant in the echoed `timezone`, as `YYYY-MM-DDTHH:MM±HH:MM`.
 *
 * Offsets come from the runtime's `Intl` time-zone data through one formatter per call.
 * Offsets at UTC midnights are kept in a per-call map, and a UTC day whose two midnights
 * agree is answered from it, so lookups scale with the days a response spans, not its
 * rows; only the rows of a day whose offset changes are looked up one by one. That rests
 * on no UTC day changing offset and changing back, which held for every zone in tzdata
 * from 1940 through its last explicit transition. Nothing is cached across calls.
 *
 * The runtime's time-zone data can lag or lead Open-Meteo's: a tzdata release changes a
 * zone's rules, and the two sides adopt it at different times. `utc_offset_seconds` is the
 * zone's offset at the moment Open-Meteo answered, so given that moment, one lookup tells
 * whether the two agree. When they do not, every instant keeps upstream's own offset rather
 * than a local clock this server's data would get wrong. The check sees only that moment:
 * a disagreement confined to other dates in the window still renders by the runtime's data.
 *
 * Daily `time` and every `*_units` map stay exactly as upstream sent them: a daily date is
 * a label, not an instant, and upstream bounds every daily row at `utc_offset_seconds`,
 * which this change cannot move. What it reports instead is which daily dates that
 * boundary misplaces, for the notice to name — none on flood and climate, whose rows are
 * the model's fixed days ({@link DailyRows}).
 *
 * @module mcp-server/tools/instant-offsets
 */

import type { ColumnarBlock, CurrentBlock, UnitsMap } from '@/services/open-meteo/types.js';
import { DAY_MS } from './date-runs.js';

/** The envelope fields {@link applyInstantOffsets} reads; it rewrites `hourly`, `minutely_15`, `daily`, and `current`. */
export interface TimedEnvelope {
  /**
   * When Open-Meteo produced the response — not an upstream field: the service reads it
   * from the `Date` header onto its `Answered` envelopes. Absent, the runtime's zone data
   * is not checked against upstream's.
   */
  readonly answeredAt?: Date | undefined;
  current?: CurrentBlock;
  daily?: ColumnarBlock;
  daily_units?: UnitsMap;
  hourly?: ColumnarBlock;
  minutely_15?: ColumnarBlock;
  /** The zone upstream echoed — what offsets are resolved in, never the caller's input. */
  timezone: string;
  utc_offset_seconds: number;
}

/** The slice of an envelope that the readers of its daily rows take. */
export type DailyEnvelope = Pick<TimedEnvelope, 'daily' | 'daily_units' | 'utc_offset_seconds'>;

/**
 * How a response's instants were rendered.
 *   - `per-instant`: each at the offset its own instant observes in `timezone`.
 *     `unalignedDailyDates` are the daily dates, in response order, whose aggregates do
 *     not run midnight to midnight local time: upstream bounds each at
 *     `[date 00:00 at utcOffsetSeconds, +24 h)`, and on these dates that span starts or
 *     ends at another offset. Computed only when the daily block carries an aggregate — a
 *     column other than `time` whose unit is neither `iso8601` nor `"undefined"` — so it
 *     is empty for a response of hourly rows or sun and moon events alone, and always
 *     empty for `model-day` rows (see {@link DailyRows}).
 *   - `none`: a `model-day` response with no instant in it. Its dates are labels, so there is
 *     nothing to render and nothing an offset could put wrong.
 *   - `fixed`: every instant is rendered at `utcOffsetSeconds`, still the exact instant, at
 *     upstream's wall clock, for one of two causes:
 *       - `unresolved-zone`: the runtime's `Intl` does not resolve `timezone` (Bun rejects
 *         `EST5EDT`, `CST6CDT`, `MST7MDT`, and `PST8PDT`, which Open-Meteo accepts).
 *       - `zone-data-disagrees`: at the instant Open-Meteo answered, the runtime puts
 *         `timezone` at `runtimeOffsetSeconds`, not at the `utcOffsetSeconds` upstream
 *         applied, so its offsets for the zone cannot be trusted against upstream's.
 */
export type InstantOffsets =
  | {
      readonly kind: 'per-instant';
      readonly timezone: string;
      readonly unalignedDailyDates: readonly string[];
      readonly utcOffsetSeconds: number;
    }
  | { readonly kind: 'none' }
  | {
      readonly kind: 'fixed';
      readonly cause: 'unresolved-zone';
      readonly timezone: string;
      readonly utcOffsetSeconds: number;
    }
  | {
      readonly kind: 'fixed';
      readonly cause: 'zone-data-disagrees';
      readonly runtimeOffsetSeconds: number;
      readonly timezone: string;
      readonly utcOffsetSeconds: number;
    };

/**
 * What an endpoint's daily rows cover.
 *   - `local-day`: aggregates over `[date 00:00 at utc_offset_seconds, +24 h)`, computed for
 *     the zone asked for. Every endpoint with an hourly resolution serves these.
 *   - `model-day`: the model's own fixed days, whatever zone was asked for — flood and
 *     climate, whose data is daily to begin with. No local midnight bounds them, so no date
 *     of theirs is misplaced against one; `dailyDateShiftNotice` says what a zone does to
 *     their labels.
 */
export type DailyRows = 'local-day' | 'model-day';

/** {@link applyInstantOffsets}'s result: the rewritten envelope, and what the notice needs. */
export interface OffsetInstants<E extends TimedEnvelope> {
  readonly data: E;
  readonly offsets: InstantOffsets;
}

/** Upstream's instant shape: a wall clock at `utc_offset_seconds`, floored to the minute. */
const WALL_CLOCK = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;

/** A daily row's `time`. */
const CALENDAR_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** `Intl`'s `longOffset` name: `GMT`, `GMT+05:30`, or with seconds, `GMT-00:44:30`. */
const LONG_OFFSET = /^GMT(?:([+-])(\d{2}):(\d{2})(?::(\d{2}))?)?$/;

/**
 * Render every instant of an Open-Meteo response at the offset it observes.
 *
 * Converts the hourly block's `time`, `current.time`, and every daily column whose unit is
 * `iso8601` other than `time` (`sunrise`, `sunset`, `moonrise`, `moonset`, and their
 * model-suffixed forms); a `null`, which is what a day without a moonrise or moonset holds,
 * stays `null`, and member and model columns share their block's one `time`. Call
 * it once, on the success envelope, before anything reads the blocks — notices, the inline
 * budget, reshaping, canvas staging — so every surface carries the same strings. Only
 * `readPolarDays` comes first, since it reads upstream's own strings.
 *
 * `dailyRows` is what the endpoint's daily rows cover. Under `model-day` no daily date is
 * reported unaligned, and a response holding no instant comes back as it was given.
 *
 * When the envelope carries `answeredAt`, the runtime's offset for `timezone` at that
 * instant is read once and held against `utc_offset_seconds`; when they differ, every
 * instant is rendered at `utc_offset_seconds` instead (see {@link InstantOffsets}).
 * Without it nothing is checked.
 *
 * Returns a new envelope and leaves `envelope` untouched; unconverted columns, and
 * `answeredAt`, are shared, not copied.
 *
 * Throws when the envelope carries no `timezone` or `utc_offset_seconds` (`Intl` would
 * otherwise resolve a missing zone to the host's own), or when upstream sends an instant
 * outside `YYYY-MM-DDTHH:MM` or a daily date outside `YYYY-MM-DD` — contract changes no
 * offset can be read from.
 */
export function applyInstantOffsets<E extends TimedEnvelope>(
  envelope: E,
  dailyRows: DailyRows = 'local-day',
): OffsetInstants<E> {
  const {
    answeredAt,
    daily,
    daily_units: dailyUnits,
    timezone,
    utc_offset_seconds: fixed,
  } = envelope;
  if (dailyRows === 'model-day' && !hasInstant(daily, dailyUnits)) {
    return { data: envelope, offsets: { kind: 'none' } };
  }
  if (typeof timezone !== 'string' || !Number.isFinite(fixed)) {
    throw new Error(
      'Open-Meteo returned no timezone or utc_offset_seconds to read its timestamps against.',
    );
  }

  const lookup = offsetLookup(timezone);
  if (!lookup) {
    return {
      data: withInstants(envelope, fixed, undefined),
      offsets: { kind: 'fixed', cause: 'unresolved-zone', timezone, utcOffsetSeconds: fixed },
    };
  }
  if (answeredAt) {
    const runtimeOffsetSeconds = lookup(answeredAt.getTime());
    if (runtimeOffsetSeconds !== fixed) {
      return {
        data: withInstants(envelope, fixed, undefined),
        offsets: {
          kind: 'fixed',
          cause: 'zone-data-disagrees',
          runtimeOffsetSeconds,
          timezone,
          utcOffsetSeconds: fixed,
        },
      };
    }
  }

  const offsetAt = perDayOffsets(lookup);
  return {
    data: withInstants(envelope, fixed, offsetAt),
    offsets: {
      kind: 'per-instant',
      timezone,
      unalignedDailyDates:
        dailyRows === 'local-day' && daily && hasAggregate(daily, dailyUnits)
          ? unalignedDates(daily, fixed, offsetAt)
          : [],
      utcOffsetSeconds: fixed,
    },
  };
}

/**
 * An offset as an ISO 8601 suffix, `±HH:MM`, truncated toward zero to whole minutes:
 * `-28800` → `-08:00`, `19800` → `+05:30`, `0` → `+00:00`, `-2670` (Monrovia's −00:44:30
 * until 1972) → `-00:44`.
 */
export function formatUtcOffset(seconds: number): string {
  const minutes = Math.trunc(seconds / 60);
  const magnitude = Math.abs(minutes);
  const hh = String(Math.floor(magnitude / 60)).padStart(2, '0');
  const mm = String(magnitude % 60).padStart(2, '0');
  return `${minutes < 0 ? '-' : '+'}${hh}:${mm}`;
}

/**
 * The offset in seconds `timezone` observes at an instant, one `Intl` read per call, or
 * `undefined` when the runtime's `Intl` does not resolve the name.
 */
function offsetLookup(timezone: string): ((instant: number) => number) | undefined {
  const formatter = offsetFormatter(timezone);
  if (!formatter) return;

  return (instant) => {
    const name = formatter
      .formatToParts(instant)
      .find((part) => part.type === 'timeZoneName')?.value;
    const match = name === undefined ? null : LONG_OFFSET.exec(name);
    if (!match) {
      throw new Error(`Intl returned an offset name outside the GMT±HH:MM shape for ${timezone}.`);
    }
    const [, sign, hours, minutes, seconds] = match;
    if (!sign) return 0;
    const magnitude = Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds ?? 0);
    return sign === '-' ? -magnitude : magnitude;
  };
}

/**
 * `lookup` answered per day: one read per UTC midnight the response touches, kept in a map
 * that lives as long as this call. A day whose midnight and next midnight agree takes that
 * offset for every instant in it, and only a day whose offset changes is read per instant.
 */
function perDayOffsets(lookup: (instant: number) => number): (instant: number) => number {
  const midnights = new Map<number, number>();
  const atMidnight = (day: number): number => {
    const known = midnights.get(day);
    if (known !== undefined) return known;
    const offset = lookup(day * DAY_MS);
    midnights.set(day, offset);
    return offset;
  };

  return (instant) => {
    const day = Math.floor(instant / DAY_MS);
    const start = atMidnight(day);
    return start === atMidnight(day + 1) ? start : lookup(instant);
  };
}

/** A `longOffset` formatter for `timezone`, or `undefined` when `Intl` rejects the name. */
function offsetFormatter(timezone: string): Intl.DateTimeFormat | undefined {
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: timezone, timeZoneName: 'longOffset' });
  } catch (error) {
    if (error instanceof RangeError) return;
    throw error;
  }
}

/**
 * The envelope with every instant rendered: at the offset `offsetAt` gives each, or at
 * `fixed` throughout when there is no `offsetAt`.
 */
function withInstants<E extends TimedEnvelope>(
  envelope: E,
  fixed: number,
  offsetAt: ((instant: number) => number) | undefined,
): E {
  const render = (column: string) => (value: unknown) =>
    renderInstant(value, column, fixed, offsetAt);
  return {
    ...envelope,
    ...(envelope.hourly && {
      hourly: { ...envelope.hourly, time: envelope.hourly.time.map(render('hourly.time')) },
    }),
    ...(envelope.minutely_15 && {
      minutely_15: {
        ...envelope.minutely_15,
        time: envelope.minutely_15.time.map(render('minutely_15.time')),
      },
    }),
    ...(envelope.daily && {
      daily: withInstantColumns(envelope.daily, envelope.daily_units, render),
    }),
    ...(envelope.current && {
      current: { ...envelope.current, time: render('current.time')(envelope.current.time) },
    }),
  };
}

/**
 * One upstream wall clock as an offset-suffixed instant. When the instant's whole-minute
 * offset is the one upstream rendered at, upstream's string is kept and suffixed; otherwise
 * the instant is rendered at its own offset. `null` stays `null`.
 */
function renderInstant(
  value: unknown,
  column: string,
  fixed: number,
  offsetAt: ((instant: number) => number) | undefined,
): string | null {
  if (value === null) return null;
  const match = typeof value === 'string' && value.length === 16 ? WALL_CLOCK.exec(value) : null;
  if (!match) {
    throw new Error(
      `Open-Meteo returned a value in ${column} outside the YYYY-MM-DDTHH:MM shape its UTC offset is read from.`,
    );
  }
  const [wallClock, year, month, date, hour, minute] = match;
  const instant =
    Date.UTC(Number(year), Number(month) - 1, Number(date), Number(hour), Number(minute)) -
    fixed * 1000;
  const offset = Math.trunc((offsetAt ? offsetAt(instant) : fixed) / 60) * 60;
  const local =
    offset === fixed ? wallClock : new Date(instant + offset * 1000).toISOString().slice(0, 16);
  return `${local}${formatUtcOffset(offset)}`;
}

/** The daily block with every `iso8601` column other than `time` rendered as instants. */
function withInstantColumns(
  daily: ColumnarBlock,
  units: UnitsMap | undefined,
  render: (column: string) => (value: unknown) => string | null,
): ColumnarBlock {
  const converted: ColumnarBlock = { ...daily };
  for (const [column, values] of Object.entries(daily)) {
    if (isInstantColumn(column, units)) {
      converted[column] = values.map(render(`daily.${column}`));
    }
  }
  return converted;
}

/** True for a daily column of instants: `iso8601` values other than the row's own `time`. */
function isInstantColumn(column: string, units: UnitsMap | undefined): boolean {
  return column !== 'time' && units?.[column] === 'iso8601';
}

/** True when the daily block carries a column of instants. */
function hasInstant(daily: ColumnarBlock | undefined, units: UnitsMap | undefined): boolean {
  return Object.keys(daily ?? {}).some((column) => isInstantColumn(column, units));
}

/** True when the daily block carries a column bounded by the daily row: neither `time`, an instant, nor an unserved name. */
function hasAggregate(daily: ColumnarBlock, units: UnitsMap | undefined): boolean {
  return Object.keys(daily).some(
    (column) =>
      column !== 'time' && units?.[column] !== 'iso8601' && units?.[column] !== 'undefined',
  );
}

/** The daily dates whose upstream day starts or ends at an offset other than `fixed`. */
function unalignedDates(
  daily: ColumnarBlock,
  fixed: number,
  offsetAt: (instant: number) => number,
): string[] {
  return daily.time.filter((date) => {
    const match = date.length === 10 ? CALENDAR_DATE.exec(date) : null;
    if (!match) {
      throw new Error(
        'Open-Meteo returned a value in daily.time outside the YYYY-MM-DD shape its day boundary is read from.',
      );
    }
    const [, year, month, day] = match;
    const start = Date.UTC(Number(year), Number(month) - 1, Number(day)) - fixed * 1000;
    return offsetAt(start) !== fixed || offsetAt(start + DAY_MS) !== fixed;
  });
}

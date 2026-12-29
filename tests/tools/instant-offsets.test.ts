/**
 * @fileoverview Tests for the offset-suffixed instants every timed tool renders (#109).
 * Fixtures are live captures: Open-Meteo answered each in one fixed offset (its
 * `utc_offset_seconds` at request time), and the same request with `timeformat=unixtime`
 * gave the epoch of every instant — the independent fact each converted string is checked
 * against. The per-tool tests prove only the wiring.
 * @module tests/tools/instant-offsets.test
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyInstantOffsets,
  formatUtcOffset,
  type TimedEnvelope,
} from '@/mcp-server/tools/instant-offsets.js';
import { fixedOffsetHours } from '../helpers/fixed-offset-hours.js';

/** `count` consecutive epochs, in seconds, an hour apart: a unixtime capture's hourly `time`. */
const hourlyEpochs = (count: number, first: number): number[] =>
  Array.from({ length: count }, (_, i) => first + i * 3600);

/** The epoch an offset-suffixed string names, floored to the minute as upstream's strings are. */
const minuteOf = (epochSeconds: number): number => Math.floor(epochSeconds / 60) * 60_000;

const hourlyOf = (data: TimedEnvelope): string[] => (data.hourly?.time ?? []) as string[];

// --- live captures -------------------------------------------------------------

/** Archive, Seattle 2024-03-09..11 across the spring-forward, answered in PST. */
const SEATTLE_SPRING = {
  timezone: 'America/Los_Angeles',
  utc_offset_seconds: -28800,
  hourly: { time: fixedOffsetHours(72, '2024-03-09T00:00') },
  daily_units: { time: 'iso8601', sunrise: 'iso8601' },
  daily: {
    time: ['2024-03-09', '2024-03-10', '2024-03-11'],
    sunrise: ['2024-03-09T06:32', '2024-03-10T06:30', '2024-03-11T06:28'],
  },
} satisfies TimedEnvelope;
const SEATTLE_SPRING_EPOCHS = {
  hourly: hourlyEpochs(72, 1709971200),
  sunrise: [1709994769, 1710081051, 1710167333],
};

/** Archive, Sydney 2024-04-06..08 across the autumn fall-back, answered in AEDT. */
const SYDNEY_AUTUMN = {
  timezone: 'Australia/Sydney',
  utc_offset_seconds: 39600,
  hourly: { time: fixedOffsetHours(72, '2024-04-06T00:00') },
  daily_units: { time: 'iso8601', sunrise: 'iso8601', sunset: 'iso8601', temperature_2m_max: '°C' },
  daily: {
    time: ['2024-04-06', '2024-04-07', '2024-04-08'],
    sunrise: ['2024-04-06T07:11', '2024-04-07T07:11', '2024-04-08T07:12'],
    sunset: ['2024-04-06T18:43', '2024-04-07T18:42', '2024-04-08T18:41'],
    temperature_2m_max: [26.5, 25.2, 21.7],
  },
} satisfies TimedEnvelope;
const SYDNEY_AUTUMN_EPOCHS = {
  hourly: hourlyEpochs(72, 1712322000),
  sunrise: [1712347869, 1712434313, 1712520758],
  sunset: [1712389418, 1712475740, 1712562062],
};

/** Archive, Sydney 2024-10-05..07 across the spring-forward, answered in AEDT (unixtime capture). */
const SYDNEY_SPRING = {
  timezone: 'Australia/Sydney',
  utc_offset_seconds: 39600,
  hourly: { time: fixedOffsetHours(72, '2024-10-05T00:00') },
} satisfies TimedEnvelope;
const SYDNEY_SPRING_EPOCHS = hourlyEpochs(72, 1728046800);

/** Forecast, Seattle past_days 31 from 2026-11-29 (PST): the fall-back rows, `current`, and sunrise. */
const SEATTLE_FALL = {
  timezone: 'America/Los_Angeles',
  utc_offset_seconds: -28800,
  current: { time: '2026-11-29T21:00', interval: 900, temperature_2m: 7.8 },
  hourly: { time: fixedOffsetHours(8, '2026-10-31T22:00') },
  daily_units: { time: 'iso8601', sunrise: 'iso8601', sunset: 'iso8601', temperature_2m_max: '°C' },
  daily: {
    time: ['2026-10-29', '2026-11-01', '2026-11-02'],
    sunrise: ['2026-10-29T06:49', '2026-11-01T06:53', '2026-11-02T06:55'],
    sunset: ['2026-10-29T16:56', '2026-11-01T16:51', '2026-11-02T16:50'],
    temperature_2m_max: [12.3, 9.0, 9.0],
  },
} satisfies TimedEnvelope;
const SEATTLE_FALL_EPOCHS = {
  current: 1796014800,
  hourly: hourlyEpochs(8, 1793512800),
  sunrise: [1793285346, 1793544817, 1793631308],
  sunset: [1793321774, 1793580693, 1793667001],
};

describe('applyInstantOffsets on live captures (#109)', () => {
  it('names the exact instant upstream meant, on every converted string', () => {
    const cases: [TimedEnvelope, Record<string, number[] | number>][] = [
      [SEATTLE_SPRING, SEATTLE_SPRING_EPOCHS],
      [SYDNEY_AUTUMN, SYDNEY_AUTUMN_EPOCHS],
      [SYDNEY_SPRING, { hourly: SYDNEY_SPRING_EPOCHS }],
      [SEATTLE_FALL, SEATTLE_FALL_EPOCHS],
    ];
    let compared = 0;
    for (const [envelope, epochs] of cases) {
      const { data } = applyInstantOffsets(envelope);
      const pairs: [unknown, number][] = [];
      for (const [column, expected] of Object.entries(epochs)) {
        const actual =
          column === 'hourly'
            ? hourlyOf(data)
            : column === 'current'
              ? [data.current?.time]
              : (data.daily?.[column] ?? []);
        const wanted = typeof expected === 'number' ? [expected] : expected;
        expect(actual).toHaveLength(wanted.length);
        for (const [i, value] of actual.entries()) pairs.push([value, wanted[i] as number]);
      }
      for (const [value, epoch] of pairs) {
        expect(value).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
        expect(Date.parse(value as string)).toBe(minuteOf(epoch));
        compared += 1;
      }
    }
    // Seattle spring 72 + 3 sunrise; Sydney autumn 72 + 3 + 3; Sydney spring 72; Seattle fall 1 + 8 + 3 + 3.
    expect(compared).toBe(75 + 78 + 72 + 15);
  });

  it('renders the spring-forward night with no 02:00 row, west of UTC', () => {
    const { data } = applyInstantOffsets(SEATTLE_SPRING);
    expect(hourlyOf(data).slice(24, 28)).toEqual([
      '2024-03-10T00:00-08:00',
      '2024-03-10T01:00-08:00',
      '2024-03-10T03:00-07:00',
      '2024-03-10T04:00-07:00',
    ]);
    expect(hourlyOf(data).some((time) => time.startsWith('2024-03-10T02:00'))).toBe(false);
    expect(data.daily?.sunrise).toEqual([
      '2024-03-09T06:32-08:00',
      '2024-03-10T07:30-07:00',
      '2024-03-11T07:28-07:00',
    ]);
  });

  it('renders the spring-forward night with no 02:00 row, east of UTC', () => {
    const { data } = applyInstantOffsets(SYDNEY_SPRING);
    // Upstream's 02:00 and 03:00 at +11 are 01:00 AEST and 03:00 AEDT.
    expect(hourlyOf(data).slice(24, 28)).toEqual([
      '2024-10-05T23:00+10:00',
      '2024-10-06T00:00+10:00',
      '2024-10-06T01:00+10:00',
      '2024-10-06T03:00+11:00',
    ]);
    expect(hourlyOf(data).some((time) => time.startsWith('2024-10-06T02:00'))).toBe(false);
  });

  it('renders the repeated fall-back hour as two distinct strings, west of UTC', () => {
    const { data } = applyInstantOffsets(SEATTLE_FALL);
    expect(hourlyOf(data)).toEqual([
      '2026-10-31T23:00-07:00',
      '2026-11-01T00:00-07:00',
      '2026-11-01T01:00-07:00',
      '2026-11-01T01:00-08:00',
      '2026-11-01T02:00-08:00',
      '2026-11-01T03:00-08:00',
      '2026-11-01T04:00-08:00',
      '2026-11-01T05:00-08:00',
    ]);
    expect(data.daily?.sunrise).toEqual([
      '2026-10-29T07:49-07:00',
      '2026-11-01T06:53-08:00',
      '2026-11-02T06:55-08:00',
    ]);
    expect(data.current).toEqual({
      time: '2026-11-29T21:00-08:00',
      interval: 900,
      temperature_2m: 7.8,
    });
  });

  it('renders the repeated fall-back hour as two distinct strings, east of UTC', () => {
    const { data } = applyInstantOffsets(SYDNEY_AUTUMN);
    expect(hourlyOf(data).slice(25, 29)).toEqual([
      '2024-04-07T01:00+11:00',
      '2024-04-07T02:00+11:00',
      '2024-04-07T02:00+10:00',
      '2024-04-07T03:00+10:00',
    ]);
    expect(data.daily?.sunrise).toEqual([
      '2024-04-06T07:11+11:00',
      '2024-04-07T06:11+10:00',
      '2024-04-08T06:12+10:00',
    ]);
    expect(data.daily?.sunset).toEqual([
      '2024-04-06T18:43+11:00',
      '2024-04-07T17:42+10:00',
      '2024-04-08T17:41+10:00',
    ]);
  });

  it('keeps daily time, aggregate columns, and the units map exactly as sent', () => {
    const { data } = applyInstantOffsets(SYDNEY_AUTUMN);
    expect(data.daily?.time).toEqual(['2024-04-06', '2024-04-07', '2024-04-08']);
    expect(data.daily?.temperature_2m_max).toBe(SYDNEY_AUTUMN.daily.temperature_2m_max);
    expect(data.daily_units).toBe(SYDNEY_AUTUMN.daily_units);
  });
});

// --- the value table -------------------------------------------------------------

describe('applyInstantOffsets value table (#109)', () => {
  /** One upstream wall clock answered at `fixed` in `timezone`, as the hourly `time` it is. */
  const render = (timezone: string, fixed: number, wallClock: string) =>
    hourlyOf(
      applyInstantOffsets({ timezone, utc_offset_seconds: fixed, hourly: { time: [wallClock] } })
        .data,
    )[0];

  it.each([
    // An instant at the request-time offset keeps upstream's wall clock and gains the suffix.
    [
      'Seattle, a PST date answered in PST',
      'America/Los_Angeles',
      -28800,
      '2024-01-15T12:00',
      '2024-01-15T12:00-08:00',
    ],
    [
      'Seattle, a PDT date answered in PDT',
      'America/Los_Angeles',
      -25200,
      '2025-07-04T05:17',
      '2025-07-04T05:17-07:00',
    ],
    [
      'Sydney, an AEDT date answered in AEDT',
      'Australia/Sydney',
      39600,
      '2025-01-15T12:00',
      '2025-01-15T12:00+11:00',
    ],
    // An instant in the other season moves to its own offset.
    [
      'Seattle, a PDT date answered in PST (step 1)',
      'America/Los_Angeles',
      -28800,
      '2025-07-04T04:17',
      '2025-07-04T05:17-07:00',
    ],
    [
      'Seattle, a PST date answered in PDT',
      'America/Los_Angeles',
      -25200,
      '2026-11-18T00:00',
      '2026-11-17T23:00-08:00',
    ],
    [
      'Sydney, an AEST date answered in AEDT',
      'Australia/Sydney',
      39600,
      '2025-06-21T13:00',
      '2025-06-21T12:00+10:00',
    ],
    [
      'Sydney, an AEDT date answered in AEST',
      'Australia/Sydney',
      36000,
      '2025-01-15T12:00',
      '2025-01-15T13:00+11:00',
    ],
    [
      'Lord Howe, a +10:30 date answered at +11',
      'Australia/Lord_Howe',
      39600,
      '2025-06-21T12:00',
      '2025-06-21T11:30+10:30',
    ],
    // No daylight saving: every date at one offset, suffix only.
    ['GMT', 'GMT', 0, '2025-07-04T12:17', '2025-07-04T12:17+00:00'],
    ['UTC', 'UTC', 0, '2025-01-04T12:17', '2025-01-04T12:17+00:00'],
    ['Etc/GMT+9 (auto at sea)', 'Etc/GMT+9', -32400, '2026-11-29T00:00', '2026-11-29T00:00-09:00'],
    ['Kolkata in July', 'Asia/Kolkata', 19800, '2025-07-04T00:00', '2025-07-04T00:00+05:30'],
    ['Kolkata in January', 'Asia/Kolkata', 19800, '2025-01-04T00:00', '2025-01-04T00:00+05:30'],
    // A historical offset with seconds: whole minutes toward zero, the wall clock at that offset.
    [
      'Monrovia at −00:44:30 (1960)',
      'Africa/Monrovia',
      0,
      '1960-07-01T12:00',
      '1960-07-01T11:16-00:44',
    ],
    [
      'Monrovia the hour before its 1972 switch',
      'Africa/Monrovia',
      0,
      '1972-01-07T00:00',
      '1972-01-06T23:16-00:44',
    ],
    [
      'Monrovia the hour after its 1972 switch',
      'Africa/Monrovia',
      0,
      '1972-01-07T01:00',
      '1972-01-07T01:00+00:00',
    ],
    [
      'Riyadh at +03:06:52 (1940)',
      'Asia/Riyadh',
      10800,
      '1940-01-01T12:00',
      '1940-01-01T12:06+03:06',
    ],
  ])('%s', (_label, timezone, fixed, wallClock, expected) => {
    const rendered = render(timezone, fixed, wallClock);
    expect(rendered).toBe(expected);
    // Every string names the instant upstream's wall clock − utc_offset_seconds names.
    expect(Date.parse(rendered as string)).toBe(Date.parse(`${wallClock}:00Z`) - fixed * 1000);
  });

  it('renders a model-suffixed sunrise column and leaves its aggregate twin alone', () => {
    // Live multi-model forecast shape: every daily column suffixed, detected by unit.
    const { data } = applyInstantOffsets({
      timezone: 'America/Los_Angeles',
      utc_offset_seconds: -28800,
      daily_units: {
        time: 'iso8601',
        sunrise_ecmwf_ifs025: 'iso8601',
        temperature_2m_max_ecmwf_ifs025: '°C',
      },
      daily: {
        time: ['2026-10-29'],
        sunrise_ecmwf_ifs025: ['2026-10-29T06:48'],
        temperature_2m_max_ecmwf_ifs025: [12.6],
      },
    });
    expect(data.daily).toEqual({
      time: ['2026-10-29'],
      sunrise_ecmwf_ifs025: ['2026-10-29T07:48-07:00'],
      temperature_2m_max_ecmwf_ifs025: [12.6],
    });
  });

  it('keeps a null sunrise null', () => {
    const { data } = applyInstantOffsets({
      timezone: 'GMT',
      utc_offset_seconds: 0,
      daily_units: { time: 'iso8601', sunrise: 'iso8601' },
      daily: { time: ['2025-07-04', '2025-07-05'], sunrise: [null, '2025-07-05T12:18'] },
    });
    expect(data.daily?.sunrise).toEqual([null, '2025-07-05T12:18+00:00']);
  });
});

// --- zones the runtime cannot resolve ----------------------------------------------

describe('applyInstantOffsets for a zone the runtime’s Intl rejects (#109)', () => {
  /** True when this runtime's Intl resolves `timezone` — the fact each case branches on. */
  const resolves = (timezone: string): boolean => {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: timezone });
      return true;
    } catch {
      return false;
    }
  };

  /*
   * Open-Meteo accepts these POSIX-style names and echoes them; Bun 1.4.5's Intl rejects all
   * four, Node 26's resolves them. Each case holds on either runtime: per-instant offsets
   * where the name resolves, the request-time offset and the `fixed` kind where it does not.
   */
  it.each([
    ['EST5EDT', -18000, '2025-07-04T04:30', '2025-07-04T05:30-04:00', '2025-07-04T04:30-05:00'],
    ['CST6CDT', -21600, '2025-07-04T05:00', '2025-07-04T06:00-05:00', '2025-07-04T05:00-06:00'],
    ['MST7MDT', -25200, '2025-07-04T05:00', '2025-07-04T06:00-06:00', '2025-07-04T05:00-07:00'],
    ['PST8PDT', -28800, '2025-07-04T04:17', '2025-07-04T05:17-07:00', '2025-07-04T04:17-08:00'],
  ])('%s never fails the call', (timezone, fixed, wallClock, perInstant, atFixed) => {
    const { data, offsets } = applyInstantOffsets({
      timezone,
      utc_offset_seconds: fixed,
      daily_units: { time: 'iso8601', sunrise: 'iso8601' },
      daily: { time: [wallClock.slice(0, 10)], sunrise: [wallClock] },
    });
    if (resolves(timezone)) {
      expect(offsets.kind).toBe('per-instant');
      expect(data.daily?.sunrise).toEqual([perInstant]);
    } else {
      expect(offsets).toEqual({
        kind: 'fixed',
        cause: 'unresolved-zone',
        timezone,
        utcOffsetSeconds: fixed,
      });
      expect(data.daily?.sunrise).toEqual([atFixed]);
    }
  });

  it('renders every instant at utc_offset_seconds, on any runtime, for a name no Intl knows', () => {
    // A name both runtimes reject stands in for any echo the runtime cannot resolve.
    const { data, offsets } = applyInstantOffsets({
      timezone: 'Mars/Olympus',
      utc_offset_seconds: -18000,
      current: { time: '2025-07-04T12:15', interval: 900, temperature_2m: 25 },
      hourly: { time: ['2025-07-04T00:00', '2025-07-04T01:00'] },
      daily_units: { time: 'iso8601', precipitation_sum: 'mm', sunrise: 'iso8601' },
      daily: { time: ['2025-07-04'], precipitation_sum: [1.2], sunrise: ['2025-07-04T04:30'] },
    });
    expect(offsets).toEqual({
      kind: 'fixed',
      cause: 'unresolved-zone',
      timezone: 'Mars/Olympus',
      utcOffsetSeconds: -18000,
    });
    expect(hourlyOf(data)).toEqual(['2025-07-04T00:00-05:00', '2025-07-04T01:00-05:00']);
    expect(data.current?.time).toBe('2025-07-04T12:15-05:00');
    expect(data.daily?.sunrise).toEqual(['2025-07-04T04:30-05:00']);
  });
});

// --- the runtime's zone data against Open-Meteo's, at the answering instant ---------

describe('applyInstantOffsets at the instant Open-Meteo answered (F-1)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /*
   * Open-Meteo's utc_offset_seconds is the zone's offset when it answered, so the runtime's
   * offset at that instant must equal it. Every runtime puts Seattle at UTC-07:00 in July:
   * an answer stamped then but carrying utc_offset_seconds -28800 is a disagreement this
   * test controls, independent of the runtime's tz data — the shape America/Havana takes
   * under Node 26.13.1 (tz 2026e: UTC-05:00) against Open-Meteo (UTC-04:00) in November 2026.
   */
  const JULY_ANSWER = new Date('2025-07-04T19:00:00Z');
  const SUMMER_AT_PST = {
    timezone: 'America/Los_Angeles',
    utc_offset_seconds: -28800,
    current: { time: '2025-07-04T11:00', interval: 900, temperature_2m: 21 },
    hourly: { time: ['2025-07-04T00:00', '2025-07-04T01:00'] },
    daily_units: { time: 'iso8601', sunrise: 'iso8601', temperature_2m_max: '°C' },
    daily: { time: ['2025-07-04'], sunrise: ['2025-07-04T04:17'], temperature_2m_max: [24] },
  } satisfies TimedEnvelope;

  it('renders every instant at utc_offset_seconds when the runtime disagrees then', () => {
    const { data, offsets } = applyInstantOffsets({ ...SUMMER_AT_PST, answeredAt: JULY_ANSWER });

    expect(offsets).toEqual({
      kind: 'fixed',
      cause: 'zone-data-disagrees',
      runtimeOffsetSeconds: -25200,
      timezone: 'America/Los_Angeles',
      utcOffsetSeconds: -28800,
    });
    // Upstream's own wall clock, suffixed: the instants are unchanged, the clock is upstream's.
    expect(hourlyOf(data)).toEqual(['2025-07-04T00:00-08:00', '2025-07-04T01:00-08:00']);
    expect(data.current?.time).toBe('2025-07-04T11:00-08:00');
    expect(data.daily?.sunrise).toEqual(['2025-07-04T04:17-08:00']);
    expect(data.daily?.time).toEqual(['2025-07-04']);
  });

  it('converts per instant, as with no answering instant, when the runtime agrees then', () => {
    const answeredAt = new Date('2025-01-15T19:00:00Z');
    const answered = applyInstantOffsets({ ...SUMMER_AT_PST, answeredAt });
    const unstamped = applyInstantOffsets(SUMMER_AT_PST);

    // The answering instant rides through untouched; everything else is the unstamped result.
    expect(answered).toEqual({ ...unstamped, data: { ...unstamped.data, answeredAt } });
    expect(answered.offsets).toEqual({
      kind: 'per-instant',
      timezone: 'America/Los_Angeles',
      unalignedDailyDates: ['2025-07-04'],
      utcOffsetSeconds: -28800,
    });
    expect(hourlyOf(answered.data)).toEqual(['2025-07-04T01:00-07:00', '2025-07-04T02:00-07:00']);
  });

  it('skips the check when no answering instant is given', () => {
    const { offsets } = applyInstantOffsets({ ...SUMMER_AT_PST, answeredAt: undefined });
    expect(offsets.kind).toBe('per-instant');
  });

  it('keeps a zone the runtime cannot resolve as that cause, answering instant or not', () => {
    const { offsets } = applyInstantOffsets({
      ...SUMMER_AT_PST,
      timezone: 'Mars/Olympus',
      answeredAt: JULY_ANSWER,
    });
    expect(offsets).toEqual({
      kind: 'fixed',
      cause: 'unresolved-zone',
      timezone: 'Mars/Olympus',
      utcOffsetSeconds: -28800,
    });
  });

  it('keeps Havana at Open-Meteo’s UTC-04:00 on any runtime (live capture, 2026-11-30)', () => {
    // Forecast, timezone America/Havana, answered with `Date: Mon, 30 Nov 2026 06:49:43 GMT`.
    const havana = {
      answeredAt: new Date('Mon, 30 Nov 2026 06:49:43 GMT'),
      timezone: 'America/Havana',
      utc_offset_seconds: -14400,
      current: { time: '2026-11-30T02:45', interval: 900, temperature_2m: 23.1 },
      hourly: { time: fixedOffsetHours(24, '2026-11-30T00:00') },
      daily_units: { time: 'iso8601', sunrise: 'iso8601', temperature_2m_max: '°C' },
      daily: { time: ['2026-11-30'], sunrise: ['2026-11-30T07:53'], temperature_2m_max: [29.5] },
    } satisfies TimedEnvelope;

    const { data, offsets } = applyInstantOffsets(havana);

    /*
     * A runtime whose tz data agrees renders each instant at its own offset, UTC-04:00 all
     * day; one that puts Havana at UTC-05:00 then falls back to upstream's offset. Either
     * way the clock is Open-Meteo's.
     */
    expect(data.current?.time).toBe('2026-11-30T02:45-04:00');
    expect(hourlyOf(data)[0]).toBe('2026-11-30T00:00-04:00');
    expect(data.daily?.sunrise).toEqual(['2026-11-30T07:53-04:00']);
    if (offsets.kind === 'fixed') {
      expect(offsets).toMatchObject({ cause: 'zone-data-disagrees', runtimeOffsetSeconds: -18000 });
    } else {
      expect(offsets).toMatchObject({ kind: 'per-instant', unalignedDailyDates: [] });
    }
  });

  it('reads one offset for the check, not one per row', () => {
    const spy = vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts');
    const envelope = {
      ...SUMMER_AT_PST,
      hourly: { time: fixedOffsetHours(24, '2025-07-04T00:00') },
    } satisfies TimedEnvelope;

    applyInstantOffsets(envelope);
    const unstamped = spy.mock.calls.length;
    spy.mockClear();
    applyInstantOffsets({ ...envelope, answeredAt: new Date('2025-01-15T19:00:00Z') });
    const agreeing = spy.mock.calls.length;
    spy.mockClear();
    applyInstantOffsets({ ...envelope, answeredAt: JULY_ANSWER });
    const disagreeing = spy.mock.calls.length;

    expect(agreeing).toBe(unstamped + 1);
    // A disagreement renders at the fixed offset, so the check is the only lookup.
    expect(disagreeing).toBe(1);
  });
});

// --- daily dates whose aggregates miss local midnight ------------------------------

describe('applyInstantOffsets unalignedDailyDates (#109)', () => {
  const dailyOf = (dates: string[], extra: Record<string, (number | string | null)[]>) => ({
    time: dates,
    ...extra,
  });
  const october = Array.from({ length: 31 }, (_, i) => `2025-10-${String(i + 1).padStart(2, '0')}`);
  const unaligned = (envelope: TimedEnvelope) => {
    const { offsets } = applyInstantOffsets(envelope);
    if (offsets.kind !== 'per-instant')
      throw new Error(`expected per-instant, got ${offsets.kind}`);
    return offsets.unalignedDailyDates;
  };

  it('names every PDT date of an aggregate answered in PST', () => {
    expect(
      unaligned({
        timezone: 'America/Los_Angeles',
        utc_offset_seconds: -28800,
        daily_units: { time: 'iso8601', precipitation_sum: 'mm' },
        daily: dailyOf(october, { precipitation_sum: october.map(() => 1) }),
      }),
    ).toEqual(october);
  });

  it('names none when every date observes the offset upstream answered at', () => {
    expect(
      unaligned({
        timezone: 'America/Los_Angeles',
        utc_offset_seconds: -25200,
        daily_units: { time: 'iso8601', precipitation_sum: 'mm' },
        daily: dailyOf(october, { precipitation_sum: october.map(() => 1) }),
      }),
    ).toEqual([]);
  });

  it.each([
    // The transition day is named from either side: its span starts or ends at the other offset.
    ['spring-forward, answered in PST', -28800, ['2024-03-10', '2024-03-11']],
    ['spring-forward, answered in PDT', -25200, ['2024-03-09', '2024-03-10']],
  ])('names the transition day and the dates past it — %s', (_label, fixed, expected) => {
    expect(
      unaligned({
        timezone: 'America/Los_Angeles',
        utc_offset_seconds: fixed,
        daily_units: { time: 'iso8601', temperature_2m_max: '°C' },
        daily: dailyOf(['2024-03-09', '2024-03-10', '2024-03-11'], {
          temperature_2m_max: [9, 10, 11],
        }),
      }),
    ).toEqual(expected);
  });

  it('names the AEST dates of a Sydney aggregate answered in AEDT', () => {
    expect(unaligned(SYDNEY_AUTUMN)).toEqual(['2024-04-07', '2024-04-08']);
  });

  it('names the PDT dates and the fall-back day of a Seattle forecast answered in PST', () => {
    expect(unaligned(SEATTLE_FALL)).toEqual(['2026-10-29', '2026-11-01']);
  });

  it.each([
    ['sunrise and sunset only', SEATTLE_SPRING],
    [
      'hourly only',
      {
        timezone: 'America/Los_Angeles',
        utc_offset_seconds: -28800,
        hourly: SEATTLE_SPRING.hourly,
      },
    ],
    [
      'an unserved name beside sunrise',
      {
        timezone: 'America/Los_Angeles',
        utc_offset_seconds: -28800,
        daily_units: { time: 'iso8601', sunrise: 'iso8601', uv_index_max: 'undefined' },
        daily: { ...SEATTLE_SPRING.daily, uv_index_max: [null, null, null] },
      },
    ],
    [
      'GMT',
      {
        timezone: 'GMT',
        utc_offset_seconds: 0,
        daily_units: { time: 'iso8601', precipitation_sum: 'mm' },
        daily: dailyOf(october, { precipitation_sum: october.map(() => 1) }),
      },
    ],
    [
      'a zone without daylight saving',
      {
        timezone: 'Asia/Kolkata',
        utc_offset_seconds: 19800,
        daily_units: { time: 'iso8601', precipitation_sum: 'mm' },
        daily: dailyOf(october, { precipitation_sum: october.map(() => 1) }),
      },
    ],
  ])('names none for %s', (_label, envelope) => {
    expect(unaligned(envelope as TimedEnvelope)).toEqual([]);
  });
});

// --- rows that are the model's fixed days (flood and climate) ------------------------

describe('applyInstantOffsets on model-day rows', () => {
  /** Live capture, climate and flood at 47.6, -122.3, answered in PST on 2026-12-23. */
  const JULY = {
    timezone: 'America/Los_Angeles',
    utc_offset_seconds: -28800,
    daily_units: {
      time: 'iso8601',
      sunrise: 'iso8601',
      moonrise: 'iso8601',
      temperature_2m_max: '°C',
    },
    daily: {
      time: ['2026-07-08', '2026-07-09'],
      sunrise: ['2026-07-08T04:20', '2026-07-09T04:21'],
      moonrise: ['2026-07-08T23:47', null],
      temperature_2m_max: [26.9, 26.1],
    },
  } satisfies TimedEnvelope;

  it('renders the instants and names no unaligned date, where local-day rows name both', () => {
    const { data, offsets } = applyInstantOffsets(JULY, 'model-day');

    expect(data.daily).toEqual({
      time: ['2026-07-08', '2026-07-09'],
      sunrise: ['2026-07-08T05:20-07:00', '2026-07-09T05:21-07:00'],
      moonrise: ['2026-07-09T00:47-07:00', null],
      temperature_2m_max: [26.9, 26.1],
    });
    expect(offsets).toEqual({
      kind: 'per-instant',
      timezone: 'America/Los_Angeles',
      unalignedDailyDates: [],
      utcOffsetSeconds: -28800,
    });
    expect(applyInstantOffsets(JULY).offsets).toMatchObject({
      unalignedDailyDates: ['2026-07-08', '2026-07-09'],
    });
  });

  it('keeps both request-time causes when an instant is present', () => {
    expect(
      applyInstantOffsets({ ...JULY, timezone: 'Mars/Olympus' }, 'model-day').offsets,
    ).toMatchObject({ kind: 'fixed', cause: 'unresolved-zone' });
    expect(
      applyInstantOffsets({ ...JULY, answeredAt: new Date('2026-07-08T19:00:00Z') }, 'model-day')
        .offsets,
    ).toMatchObject({ kind: 'fixed', cause: 'zone-data-disagrees', runtimeOffsetSeconds: -25200 });
  });

  it.each([
    ['a model column alone', { river_discharge: 'm³/s' }, { river_discharge: [14.1, 13.29] }],
    ['an unserved name alone', { uv_index_max: 'undefined' }, { uv_index_max: [null, null] }],
    ['dates alone', {}, {}],
  ])('returns %s as given, with nothing to report whatever the zone', (_label, units, columns) => {
    const envelope: TimedEnvelope = {
      timezone: 'Mars/Olympus',
      utc_offset_seconds: 3600,
      answeredAt: new Date('2026-07-08T19:00:00Z'),
      daily_units: { time: 'iso8601', ...units },
      daily: { time: JULY.daily.time, ...columns },
    };
    const { data, offsets } = applyInstantOffsets(envelope, 'model-day');
    expect(data).toBe(envelope);
    expect(offsets).toEqual({ kind: 'none' });
  });

  it('returns an envelope with no daily block as given', () => {
    const envelope: TimedEnvelope = { timezone: 'GMT', utc_offset_seconds: 0 };
    expect(applyInstantOffsets(envelope, 'model-day')).toEqual({
      data: envelope,
      offsets: { kind: 'none' },
    });
  });
});

// --- lookups scale with days, not rows ----------------------------------------------

describe('applyInstantOffsets lookup bound (#109)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Intl lookups one conversion makes, counted at the one call that reads an offset. */
  const lookupsFor = (envelope: TimedEnvelope) => {
    const spy = vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts');
    const result = applyInstantOffsets(envelope);
    const calls = spy.mock.calls.length;
    spy.mockRestore();
    return { calls, result };
  };

  /** The same rendering, one fresh Intl lookup per instant — the oracle the bound is held against. */
  const perRow = (timezone: string, fixed: number): ((wallClock: string) => string) => {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      timeZoneName: 'longOffset',
    });
    return (wallClock: string): string => {
      const instant = Date.parse(`${wallClock}:00Z`) - fixed * 1000;
      const name = formatter.formatToParts(instant).find((p) => p.type === 'timeZoneName')!.value;
      const match = /^GMT(?:([+-])(\d\d):(\d\d))?/.exec(name)!;
      const [, sign, hh = '00', mm = '00'] = match;
      const minutes = (sign === '-' ? -1 : 1) * (Number(hh) * 60 + Number(mm));
      const local = new Date(instant + minutes * 60_000).toISOString().slice(0, 16);
      return `${local}${minutes < 0 ? '-' : '+'}${hh}:${mm}`;
    };
  };

  /** A leap year of hourly rows and a daily aggregate, as upstream answers it at `fixed`. */
  const year = (timezone: string, fixed: number, from: string): TimedEnvelope => {
    const time = fixedOffsetHours(8784, from);
    const dates = [...new Set(time.map((t) => t.slice(0, 10)))];
    return {
      timezone,
      utc_offset_seconds: fixed,
      hourly: { time, temperature_2m: time.map((_, i) => i % 30) },
      daily_units: { time: 'iso8601', temperature_2m_max: '°C' },
      daily: { time: dates, temperature_2m_max: dates.map(() => 20) },
    };
  };

  it('looks up once per UTC midnight, plus once per instant on the two transition days', () => {
    const envelope = year('America/Los_Angeles', -28800, '2024-01-01T00:00');
    const { calls, result } = lookupsFor(envelope);

    /*
     * The instants run from 2024-01-01T08:00Z to 2025-01-01T08:00Z: 367 UTC days, whose
     * midnights and the one after the last are 368 lookups. 2024-03-10 and 2024-11-03 (UTC)
     * change offset, so their 24 hourly rows each and the two daily-boundary reads at
     * 08:00Z on each are looked up one by one: 48 + 4.
     */
    expect(calls).toBeLessThanOrEqual(368 + 48 + 4);
    // Per-row lookups would be 8,784 hourly rows plus two boundary reads per daily row.
    expect(calls * 20).toBeLessThan(8784 + 2 * 366);

    const oracle = (envelope.hourly?.time ?? []).map(perRow('America/Los_Angeles', -28800));
    expect(hourlyOf(result.data)).toEqual(oracle);
  });

  it.each([
    ['Australia/Sydney', 39600, '2024-01-01T00:00'],
    ['Australia/Lord_Howe', 39600, '2024-01-01T00:00'],
    ['Africa/Monrovia', 0, '1971-07-01T00:00'],
    ['America/Los_Angeles', -25200, '1943-01-01T00:00'],
  ])('matches a per-instant lookup on every row of a year in %s', (timezone, fixed, from) => {
    const envelope = year(timezone, fixed, from);
    const { result } = lookupsFor(envelope);
    const oracle = (envelope.hourly?.time ?? []).map(perRow(timezone, fixed));
    expect(hourlyOf(result.data)).toEqual(oracle);
  });

  it('looks up as often for 51 member columns as for one: they share the block’s time', () => {
    const time = fixedOffsetHours(48, '2026-11-01T00:00');
    const members = Object.fromEntries(
      Array.from({ length: 51 }, (_, m) => [`temperature_2m_member${m}`, time.map(() => m)]),
    );
    const one = lookupsFor({
      timezone: 'America/Los_Angeles',
      utc_offset_seconds: -28800,
      hourly: { time, temperature_2m: time.map(() => 1) },
    });
    const many = lookupsFor({
      timezone: 'America/Los_Angeles',
      utc_offset_seconds: -28800,
      hourly: { time, ...members },
    });
    expect(many.calls).toBe(one.calls);
    expect(many.result.data.hourly?.temperature_2m_member7).toBe(members.temperature_2m_member7);
  });
});

// --- input handling -----------------------------------------------------------------

describe('applyInstantOffsets input handling (#109)', () => {
  /** Freeze `value` and everything under it, so any write into the input throws. */
  const deepFreeze = <T>(value: T): T => {
    if (value && typeof value === 'object') {
      for (const child of Object.values(value)) deepFreeze(child);
      Object.freeze(value);
    }
    return value;
  };

  it('returns a new envelope and never writes into the one it was given', () => {
    const envelope = deepFreeze(structuredClone(SEATTLE_FALL));
    const before = structuredClone(envelope);

    const { data } = applyInstantOffsets(envelope);

    expect(envelope).toEqual(before);
    expect(data).not.toBe(envelope);
    expect(data.hourly?.time).not.toBe(envelope.hourly.time);
  });

  it('adds no block the envelope did not carry', () => {
    const { data } = applyInstantOffsets({
      timezone: 'GMT',
      utc_offset_seconds: 0,
      hourly: { time: ['2025-07-04T00:00'] },
    });
    expect(Object.keys(data)).toEqual(['timezone', 'utc_offset_seconds', 'hourly']);
  });

  /** The message for an instant outside upstream's shape, in the column it was read from. */
  const instantShape = (column: string) =>
    `Open-Meteo returned a value in ${column} outside the YYYY-MM-DDTHH:MM shape its UTC offset is read from.`;

  it.each([
    [
      'a timestamp with seconds',
      { hourly: { time: ['2024-03-10T02:00:00'] } },
      instantShape('hourly.time'),
    ],
    [
      'a unixtime sunrise',
      {
        daily_units: { time: 'iso8601', sunrise: 'iso8601' },
        daily: { time: ['2025-07-04'], sunrise: [1751631471] },
      },
      instantShape('daily.sunrise'),
    ],
    [
      'an empty current time',
      { current: { time: '', interval: 900 } },
      instantShape('current.time'),
    ],
    [
      'a daily date out of shape beside an aggregate',
      {
        daily_units: { time: 'iso8601', precipitation_sum: 'mm' },
        daily: { time: ['2024-3-10'], precipitation_sum: [1] },
      },
      'Open-Meteo returned a value in daily.time outside the YYYY-MM-DD shape its day boundary is read from.',
    ],
  ])('throws on %s rather than guessing its offset', (_label, blocks, message) => {
    expect(() =>
      applyInstantOffsets({ timezone: 'GMT', utc_offset_seconds: 0, ...blocks } as TimedEnvelope),
    ).toThrow(new Error(message));
  });

  it('renders minutely_15 timestamps at per-instant offsets, preserving repeated DST fall-back quarter-hours (#155)', () => {
    // Live capture slice: issue-155/captures/m10-seattle-dst-fallback-m15.json (2026-11-01 PST/PDT)
    const envelope: TimedEnvelope = {
      timezone: 'America/Los_Angeles',
      utc_offset_seconds: -28800,
      minutely_15: {
        time: [
          '2026-11-01T00:00',
          '2026-11-01T00:15',
          '2026-11-01T00:30',
          '2026-11-01T00:45',
          '2026-11-01T01:00',
          '2026-11-01T01:15',
          '2026-11-01T01:30',
          '2026-11-01T01:45',
        ],
        temperature_2m: [4.7, 5.1, 5.3, 5.3, 5.7, 6.0, 6.1, 6.0],
      },
    };
    const before = structuredClone(envelope);

    const { data, offsets } = applyInstantOffsets(envelope);

    expect(envelope).toEqual(before);
    expect(offsets).toEqual({
      kind: 'per-instant',
      timezone: 'America/Los_Angeles',
      unalignedDailyDates: [],
      utcOffsetSeconds: -28800,
    });
    expect(data.minutely_15?.time).toEqual([
      '2026-11-01T01:00-07:00',
      '2026-11-01T01:15-07:00',
      '2026-11-01T01:30-07:00',
      '2026-11-01T01:45-07:00',
      '2026-11-01T01:00-08:00',
      '2026-11-01T01:15-08:00',
      '2026-11-01T01:30-08:00',
      '2026-11-01T01:45-08:00',
    ]);
    expect(new Set(data.minutely_15?.time).size).toBe(8);
  });

  it('throws naming minutely_15.time when a 15-minute timestamp is outside YYYY-MM-DDTHH:MM (#155)', () => {
    expect(() =>
      applyInstantOffsets({
        timezone: 'GMT',
        utc_offset_seconds: 0,
        minutely_15: { time: ['2026-11-01T00:15:00'] },
      } as TimedEnvelope),
    ).toThrow(
      new Error(
        'Open-Meteo returned a value in minutely_15.time outside the YYYY-MM-DDTHH:MM shape its UTC offset is read from.',
      ),
    );
  });

  it.each([
    ['timezone', { utc_offset_seconds: 0 }],
    ['utc_offset_seconds', { timezone: 'America/Los_Angeles' }],
  ])('throws on an envelope with no %s instead of reading the host zone', (_field, fields) => {
    expect(() =>
      applyInstantOffsets({
        ...fields,
        hourly: { time: ['2025-07-04T00:00'] },
      } as unknown as TimedEnvelope),
    ).toThrow(/no timezone or utc_offset_seconds/);
  });
});

describe('formatUtcOffset (#109)', () => {
  it.each([
    [0, '+00:00'],
    [-28800, '-08:00'],
    [39600, '+11:00'],
    [19800, '+05:30'],
    [34200, '+09:30'],
    [45900, '+12:45'],
    [-2670, '-00:44'],
    [11212, '+03:06'],
    [-40780, '-11:19'],
    [-30, '+00:00'],
  ])('%i s → %s', (seconds, expected) => {
    expect(formatUtcOffset(seconds)).toBe(expected);
  });
});

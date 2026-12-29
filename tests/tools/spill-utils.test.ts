/**
 * @fileoverview Tests for the shared DataCanvas spill helpers.
 * Fixtures mirror real Open-Meteo response shapes: ensemble past_days responses
 * opening with all-null placeholder rows, concatenated hourly + daily records,
 * string-valued daily variables (sunrise/sunset), and per-member column fan-out.
 * @module tests/tools/spill-utils.test
 */

import type { CanvasInstance } from '@cyanheads/mcp-ts-core/canvas';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment } from '@cyanheads/mcp-ts-core/testing';
import { describe, expect, it, vi } from 'vitest';
import { composeNotice } from '@/mcp-server/tools/response-notice.js';
import {
  boundedPreview,
  boundedPreviewByCadence,
  CANVAS_PREVIEW_CHARS,
  canvasPointerLine,
  canvasPointerNotice,
  deriveSpillSchema,
  exceedsInlineBudget,
  INLINE_CHARS,
  inlineBudget,
  noCanvasLine,
  noCanvasNotice,
  stagedPreviewSkipNotice,
  stageInlineIfRequested,
  stageSpill,
} from '@/mcp-server/tools/spill-utils.js';
import type { TimeRecord, UnitsMap } from '@/services/open-meteo/types.js';

/** Column type by name, for order-independent assertions. */
const typeOf = (schema: ReturnType<typeof deriveSpillSchema>, name: string) =>
  schema.find((c) => c.name === name)?.type;

const names = (schema: ReturnType<typeof deriveSpillSchema>) => schema.map((c) => c.name);

/** The row budget a response with no unit maps gets — the plain scaffold deduction. */
const BARE_BUDGET = inlineBudget({}).rowBudget;

describe('deriveSpillSchema', () => {
  it('types a column from its real values when a long all-null run leads the set', () => {
    // #21: an ensemble past_days response opens with placeholder rows the models
    // don't hindcast. Typing from a leading window sees only nulls and falls back
    // to VARCHAR, which then coerces every real number through String().
    const records: TimeRecord[] = [
      ...Array.from({ length: 240 }, (_, i) => ({
        time: `2026-06-${String((i % 28) + 1).padStart(2, '0')}T00:00`,
        temperature_2m_member01: null,
        temperature_2m_member02: null,
      })),
      { time: '2026-07-09T17:00', temperature_2m_member01: 25.9, temperature_2m_member02: 24.1 },
      { time: '2026-07-09T18:00', temperature_2m_member01: 26.3, temperature_2m_member02: 25.0 },
    ];

    const schema = deriveSpillSchema(records);

    expect(typeOf(schema, 'temperature_2m_member01')).toBe('DOUBLE');
    expect(typeOf(schema, 'temperature_2m_member02')).toBe('DOUBLE');
    expect(typeOf(schema, 'time')).toBe('VARCHAR');
  });

  it('unions hourly and daily columns when both cadences are concatenated', () => {
    // #22: hourly records precede daily ones. A leading-window sniff never reaches
    // a daily row, so daily-only columns are never created on the table.
    const hourly: TimeRecord[] = Array.from({ length: 2160 }, (_, i) => ({
      time: `2023-01-01T${String(i % 24).padStart(2, '0')}:00`,
      temperature_2m: 3.5 + (i % 10),
    }));
    const daily: TimeRecord[] = Array.from({ length: 90 }, (_, i) => ({
      time: `2023-01-${String((i % 28) + 1).padStart(2, '0')}`,
      precipitation_sum: i % 2 === 0 ? 0.6 : 0,
    }));

    const schema = deriveSpillSchema([...hourly, ...daily]);

    expect(names(schema)).toEqual(['time', 'temperature_2m', 'precipitation_sum']);
    expect(typeOf(schema, 'temperature_2m')).toBe('DOUBLE');
    expect(typeOf(schema, 'precipitation_sum')).toBe('DOUBLE');
  });

  it('keeps string-valued daily variables VARCHAR', () => {
    // sunrise/sunset are ISO 8601 strings from the live API, not numbers — a
    // blanket "weather columns are numeric" rule would corrupt them.
    const records: TimeRecord[] = [
      {
        time: '2023-01-01',
        sunrise: '2023-01-01T08:57',
        sunset: '2023-01-01T17:28',
        temperature_2m_max: 7.7,
      },
      {
        time: '2023-01-02',
        sunrise: '2023-01-02T08:57',
        sunset: '2023-01-02T17:29',
        temperature_2m_max: 7.1,
      },
    ];

    const schema = deriveSpillSchema(records);

    expect(typeOf(schema, 'sunrise')).toBe('VARCHAR');
    expect(typeOf(schema, 'sunset')).toBe('VARCHAR');
    expect(typeOf(schema, 'temperature_2m_max')).toBe('DOUBLE');
  });

  it('widens a column whose leading value is whole but later values are fractional', () => {
    // Live precipitation arrives as [0, 0.5, 0, …]. Typing from the first non-null
    // value alone would call this column integer; the appender coerces to BIGINT
    // through Math.trunc, so 0.5mm of rain would silently become 0.
    const records: TimeRecord[] = [
      { time: '2023-01-01T00:00', precipitation: 0 },
      { time: '2023-01-01T01:00', precipitation: 0 },
      { time: '2023-01-01T02:00', precipitation: 0.5 },
      { time: '2023-01-01T03:00', precipitation: 0 },
    ];

    expect(typeOf(deriveSpillSchema(records), 'precipitation')).toBe('DOUBLE');
  });

  it('covers every member column across an ensemble fan-out', () => {
    const memberCount = 31;
    const records: TimeRecord[] = Array.from({ length: 3 }, (_, row) => {
      const record: TimeRecord = { time: `2026-07-09T${String(row).padStart(2, '0')}:00` };
      for (let m = 1; m <= memberCount; m++) {
        record[`temperature_2m_member${String(m).padStart(2, '0')}`] = 20 + m / 10;
      }
      return record;
    });

    const schema = deriveSpillSchema(records);

    expect(schema).toHaveLength(memberCount + 1); // + time
    expect(typeOf(schema, 'temperature_2m_member01')).toBe('DOUBLE');
    expect(typeOf(schema, 'temperature_2m_member31')).toBe('DOUBLE');
  });
});

describe('inlineBudget', () => {
  /** A units map with `entries` columns, each roughly 30 serialized characters. */
  const unitsWith = (entries: number, prefix = 'temperature_2m_member'): UnitsMap => {
    const units: UnitsMap = { time: 'iso8601' };
    for (let i = 0; i < entries; i++) units[`${prefix}${String(i).padStart(3, '0')}`] = '°C';
    return units;
  };

  it('charges the unit maps against the ceiling so rows only get what is left', () => {
    const hourly = unitsWith(200);
    const { rowBudget, units } = inlineBudget({}, hourly);

    expect(units[0]).toBe(hourly); // untouched, same object
    expect(rowBudget).toBeLessThan(BARE_BUDGET);
    expect(rowBudget + JSON.stringify(hourly).length).toBe(BARE_BUDGET);
  });

  it('leaves the whole ceiling to rows when there are no unit maps', () => {
    expect(inlineBudget({}, undefined, undefined).rowBudget).toBe(BARE_BUDGET);
  });

  it('splits one budget across both cadences rather than giving each its own', () => {
    const hourly = unitsWith(120);
    const daily = unitsWith(80, 'temperature_2m_max_member');

    const pair = inlineBudget({}, hourly, daily).rowBudget;

    expect(pair).toBeLessThan(inlineBudget({}, hourly).rowBudget);
    expect(pair).toBeLessThan(inlineBudget({}, daily).rowBudget);
  });

  it('keeps the maps whole and the whole response inside the ceiling', () => {
    // The realistic case: even a wide fan-out fits, so nothing is dropped and the
    // rows plus the maps plus the reserved scaffold land under the ceiling.
    const hourly = unitsWith(400);
    const { rowBudget, units } = inlineBudget({}, hourly);

    expect(Object.keys(units[0] ?? {})).toHaveLength(401);
    expect(rowBudget + JSON.stringify(units[0]).length).toBeLessThanOrEqual(INLINE_CHARS);
  });

  it('keeps extreme unit maps whole and floors rowBudget at CANVAS_PREVIEW_CHARS (#121)', () => {
    // 40 variables against a 51-member model publishes a unit entry per member per
    // variable — the maps alone outweigh the whole ceiling, but physical units are never
    // written to DuckDB so every entry must survive.
    const hourly = unitsWith(2500);
    const { rowBudget, units } = inlineBudget({}, hourly);

    expect(units[0]).toBe(hourly);
    expect(Object.keys(units[0] ?? {})).toHaveLength(2501);
    expect(rowBudget).toBe(CANVAS_PREVIEW_CHARS);
  });

  it('charges a fixed payload in full before anything else is divided (#42)', () => {
    // The `current` block has no preview to bound and no canvas to spill to, so its
    // whole serialized size comes off the ceiling before rows are measured.
    const current = { time: '2026-05-30T14:15', interval: 900, temperature_2m: 16.3 };
    const { rowBudget } = inlineBudget({ current });

    expect(rowBudget).toBe(BARE_BUDGET - JSON.stringify(current).length);
    expect(inlineBudget({}).rowBudget).toBe(BARE_BUDGET);
  });

  it('charges the fixed payload alongside the unit maps', () => {
    const hourly = unitsWith(200);
    const current = { time: '2026-05-30T14:15', interval: 900, temperature_2m: 16.3 };

    expect(inlineBudget({ current }, hourly).rowBudget).toBe(
      BARE_BUDGET - JSON.stringify(hourly).length - JSON.stringify(current).length,
    );
  });

  it.each([
    { noticeChars: 0, rowBudget: 76_500 },
    { noticeChars: 1_000, rowBudget: 76_500 },
    { noticeChars: 1_001, rowBudget: 76_499 },
    { noticeChars: 6_500, rowBudget: 71_000 },
    { noticeChars: 90_000, rowBudget: 8_000 },
  ])('leaves rows $rowBudget characters beside a notice of $noticeChars', (row) => {
    expect(inlineBudget({ noticeChars: row.noticeChars }).rowBudget).toBe(row.rowBudget);
  });

  it('charges a long notice alongside the current block and the unit maps', () => {
    const hourly = { time: 'iso8601', temperature_2m: '°C' }; // 40 characters as JSON
    const current = { time: '2026-05-30T14:15', temperature_2m: 16.3 }; // 49

    expect(inlineBudget({ current, noticeChars: 6_500 }, hourly).rowBudget).toBe(70_911);
  });

  it('keeps the unit maps whole and rowBudget floored when a fixed payload pushes past the ceiling (#121)', () => {
    const hourly = unitsWith(2500);
    const wideCurrent: Record<string, number | string> = {
      time: '2026-05-30T14:15',
      interval: 900,
    };
    for (let i = 0; i < 50; i++) wideCurrent[`current_variable_number_${i}`] = 100.5 + i;

    const bare = inlineBudget({}, hourly);
    const withFixed = inlineBudget({ current: wideCurrent }, hourly);

    expect(withFixed.units[0]).toBe(hourly);
    expect(Object.keys(withFixed.units[0] ?? {})).toHaveLength(2501);
    expect(withFixed.rowBudget).toBe(CANVAS_PREVIEW_CHARS);
    expect(withFixed.rowBudget).toBe(bare.rowBudget);
  });

  it('charges an extra whole payload (e.g. nearby_cells) against the ceiling (#154)', () => {
    const nearbyCells = Array.from({ length: 9 }, (_, i) => ({
      latitude: 38.575 + i * 0.05,
      longitude: -90.22499,
      river_discharge_mean: 14419.34 - i,
      river_discharge_max: 15558.65 - i,
      max_date: '2024-05-12',
    }));
    const daily = { time: 'iso8601', river_discharge: 'm³/s' };

    const withoutExtra = inlineBudget({}, daily);
    const withExtra = inlineBudget({ extra: nearbyCells }, daily);

    expect(withExtra.rowBudget).toBe(withoutExtra.rowBudget - JSON.stringify(nearbyCells).length);
    expect(inlineBudget({ extra: undefined }, daily).rowBudget).toBe(withoutExtra.rowBudget);
  });

  it('charges extra alongside current, noticeChars, and unit maps, and floors at CANVAS_PREVIEW_CHARS (#154)', () => {
    const hourly = { time: 'iso8601', temperature_2m: '°C' }; // 40 chars
    const current = { time: '2026-05-30T14:15', temperature_2m: 16.3 }; // 49 chars
    const extra = [{ latitude: 38.625, longitude: -90.22499, river_discharge_mean: 14419.34 }];
    const extraChars = JSON.stringify(extra).length;

    expect(inlineBudget({ current, extra, noticeChars: 6_500 }, hourly).rowBudget).toBe(
      70_911 - extraChars,
    );

    const hugeExtra = Array.from({ length: 1_000 }, (_, i) => ({
      latitude: 38.625,
      longitude: -90.22499,
      river_discharge_mean: i,
      river_discharge_max: i + 1,
      max_date: '2024-05-12',
    }));
    expect(inlineBudget({ extra: hugeExtra }, hourly).rowBudget).toBe(CANVAS_PREVIEW_CHARS);
  });
});

describe('exceedsInlineBudget', () => {
  /** Narrow daily row — roughly 50 chars serialized. */
  const narrowRow = (i: number): TimeRecord => ({
    time: `2023-01-${String((i % 28) + 1).padStart(2, '0')}`,
    temperature_2m_max: 10 + (i % 20),
  });

  /** Wide hourly row — 18 variables, the shape a multi-variable pull returns. */
  const wideRow = (i: number): TimeRecord => {
    const record: TimeRecord = { time: `2023-01-01T${String(i % 24).padStart(2, '0')}:00` };
    for (let v = 0; v < 18; v++) record[`weather_variable_number_${v}`] = 100.5 + v;
    return record;
  };

  it('keeps many narrow rows inline', () => {
    expect(
      exceedsInlineBudget(
        Array.from({ length: 500 }, (_, i) => narrowRow(i)),
        BARE_BUDGET,
      ),
    ).toBe(false);
  });

  it('spills a wide payload well under any row count', () => {
    // #23: 480 rows — below the old 500-row gate — but hundreds of KB inline.
    expect(
      exceedsInlineBudget(
        Array.from({ length: 480 }, (_, i) => wideRow(i)),
        BARE_BUDGET,
      ),
    ).toBe(true);
  });

  it('spills once narrow rows accumulate past the budget', () => {
    expect(
      exceedsInlineBudget(
        Array.from({ length: 5000 }, (_, i) => narrowRow(i)),
        BARE_BUDGET,
      ),
    ).toBe(true);
  });

  it('treats an empty set as inline', () => {
    expect(exceedsInlineBudget([], BARE_BUDGET)).toBe(false);
  });

  it('charges the row separator, which a per-row sum alone never counted (#41)', () => {
    // The overshoot on a several-hundred-row preview: each row costs its own
    // serialization plus the comma joining it to the next, so a set whose rows sum to
    // exactly the budget is over it.
    const rows = Array.from({ length: 600 }, (_, i) => narrowRow(i));
    const jsonOnly = rows.reduce((chars, row) => chars + JSON.stringify(row).length, 0);

    expect(exceedsInlineBudget(rows, jsonOnly)).toBe(true);
  });

  it('spills whatever a caller-supplied narrower budget cannot hold', () => {
    const rows = Array.from({ length: 500 }, (_, i) => narrowRow(i));
    expect(exceedsInlineBudget(rows, BARE_BUDGET)).toBe(false);
    expect(exceedsInlineBudget(rows, 1_000)).toBe(true);
  });
});

describe('stageSpill', () => {
  const narrowRow = (i: number): TimeRecord => ({
    time: `2023-01-${String((i % 28) + 1).padStart(2, '0')}`,
    temperature_2m_max: 10 + (i % 20),
  });

  const fakeCanvas = () => {
    const registerTable = vi.fn().mockResolvedValue({
      tableName: 'spilled_test',
      rowCount: 4,
      columns: [],
    });
    return {
      registerTable,
      canvas: { registerTable, drop: vi.fn() } as unknown as CanvasInstance,
    };
  };

  it('stages the table whenever the caller ruled the records oversized', async () => {
    // The caller owns the decision — spillover() measures rows in JSON alone, so a set
    // this server's ceiling rejects can still fit spillover's own reckoning. Handing it
    // the same budget would let it decline and return everything inline under
    // truncated: false, which is exactly the overshoot the ceiling exists to prevent.
    const { registerTable, canvas } = fakeCanvas();
    const rows = Array.from({ length: 4 }, (_, i) => narrowRow(i));

    const handle = await stageSpill(canvas, rows);

    expect(registerTable).toHaveBeenCalledTimes(1);
    expect(handle.tableName).toBe('spilled_test');
  });

  it('stages a set whose JSON length alone would have fit the budget', async () => {
    // The band where the two measures disagree: rows that serialize under the budget
    // but cost more than it once separators and the markdown surcharge are charged.
    const { registerTable, canvas } = fakeCanvas();
    const rows = Array.from({ length: 4 }, (_, i) => narrowRow(i));
    const jsonOnly = rows.reduce((chars, row) => chars + JSON.stringify(row).length, 0);

    expect(exceedsInlineBudget(rows, jsonOnly)).toBe(true);
    await stageSpill(canvas, rows);

    expect(registerTable).toHaveBeenCalledTimes(1);
  });

  it('hands the derived schema through rather than letting the helper sniff one', async () => {
    const { registerTable, canvas } = fakeCanvas();
    const rows: TimeRecord[] = [
      { time: '2023-01-01T00:00', precipitation: 0 },
      { time: '2023-01-01T01:00', precipitation: 0.5 },
    ];

    await stageSpill(canvas, rows);

    const [, , options] = registerTable.mock.calls[0] as [
      string,
      unknown,
      { schema?: { name: string; type: string }[] },
    ];
    expect(options.schema?.find((c) => c.name === 'precipitation')?.type).toBe('DOUBLE');
  });

  it('forwards the abort signal to the helper', async () => {
    const { registerTable, canvas } = fakeCanvas();
    const controller = new AbortController();

    await stageSpill(canvas, [narrowRow(0)], controller.signal);

    const [, , options] = registerTable.mock.calls[0] as [string, unknown, { signal?: unknown }];
    expect(options.signal).toBe(controller.signal);
  });
});

describe('boundedPreview', () => {
  /** Narrow daily row — roughly 50 chars serialized. */
  const narrowRow = (i: number): TimeRecord => ({
    time: `2023-01-${String((i % 28) + 1).padStart(2, '0')}`,
    temperature_2m_max: 10 + (i % 20),
  });

  it('returns the whole set when it fits the budget', () => {
    const records = Array.from({ length: 500 }, (_, i) => narrowRow(i));
    expect(boundedPreview(records, BARE_BUDGET)).toEqual(records);
  });

  it('stops at the budget for an oversized set', () => {
    const records = Array.from({ length: 50_000 }, (_, i) => narrowRow(i));
    const preview = boundedPreview(records, BARE_BUDGET);

    expect(preview.length).toBeLessThan(records.length);
    expect(JSON.stringify(preview).length).toBeLessThanOrEqual(BARE_BUDGET);
    // Chronological head, not a sample.
    expect(preview[0]).toEqual(records[0]);
  });

  it('agrees with exceedsInlineBudget on whether anything was dropped', () => {
    // The two measure the same rows against the same number, so a set that does not
    // exceed the budget must come back whole and one that does must come back short.
    for (const count of [1, 500, 1500, 5000]) {
      const records = Array.from({ length: count }, (_, i) => narrowRow(i));
      const preview = boundedPreview(records, BARE_BUDGET);
      expect(preview.length < records.length).toBe(exceedsInlineBudget(records, BARE_BUDGET));
    }
  });

  it('keeps one row even when that row alone blows the budget', () => {
    // A response with a single enormous row must still carry data, not an empty array.
    const fat: TimeRecord = { time: '2023-01-01', blob: 'x'.repeat(INLINE_CHARS * 2) };
    expect(boundedPreview([fat, narrowRow(0)], BARE_BUDGET)).toEqual([fat]);
  });

  it('returns an empty array for an empty set', () => {
    expect(boundedPreview([], BARE_BUDGET)).toEqual([]);
  });

  it('starts at the first row carrying data, skipping the leading all-null run', () => {
    // Upstream leads with nulls in three shapes — ensemble past_days placeholders, a
    // forecast past_days window longer than the API serves, and a GloFAS range that
    // starts before GloFAS discharge begins. A chronological head would spend the
    // whole budget inside that run and carry no data at all.
    const nullRow = (i: number): TimeRecord => ({
      time: `2023-01-${String((i % 28) + 1).padStart(2, '0')}`,
      temperature_2m_max: null,
    });
    const records = [
      ...Array.from({ length: 3000 }, (_, i) => nullRow(i)),
      ...Array.from({ length: 3000 }, (_, i) => narrowRow(i)),
    ];
    const preview = boundedPreview(records, BARE_BUDGET);

    expect(preview[0]).toEqual(records[3000]);
    expect(preview.every((r) => r.temperature_2m_max !== null)).toBe(true);
  });

  it('skips leading rows that hold only astronomical values, plain or model-suffixed', () => {
    // sunrise is computed from the date and the coordinate, so it is filled on every row a
    // record does not reach: `era5_land` before 1950 answers it beside a null temperature.
    for (const [astronomical, model] of [
      ['sunrise', 'temperature_2m_max'],
      ['sunrise_era5_land', 'temperature_2m_max_era5_land'],
      ['is_day', 'temperature_2m'],
    ] as const) {
      const row = (i: number, value: number | null): TimeRecord => ({
        time: `row-${i}`,
        [astronomical]: 1,
        [model]: value,
      });
      const records = [
        ...Array.from({ length: 3000 }, (_, i) => row(i, null)),
        ...Array.from({ length: 3000 }, (_, i) => row(3000 + i, 4.5)),
      ];

      expect(boundedPreview(records, BARE_BUDGET)[0]).toEqual(records[3000]);
    }
  });

  it('returns the head when every requested column is astronomical', () => {
    const records = Array.from({ length: 5000 }, (_, i) => ({
      time: `row-${i}`,
      sunrise: '1947-01-01T07:55+00:00',
      daylight_duration: 30_000,
    })) satisfies TimeRecord[];

    expect(boundedPreview(records, BARE_BUDGET)[0]).toEqual(records[0]);
  });

  it('returns the head when every row is all-null', () => {
    // No row carries data, so there is nothing better to show — an empty array would
    // just hide the shape of what came back.
    const records = Array.from({ length: 5000 }, (_, i) => ({
      time: `2023-01-${String((i % 28) + 1).padStart(2, '0')}`,
      temperature_2m_max: null,
    })) satisfies TimeRecord[];
    const preview = boundedPreview(records, BARE_BUDGET);

    expect(preview[0]).toEqual(records[0]);
    expect(preview.length).toBeGreaterThan(0);
    expect(preview.length).toBeLessThan(records.length);
  });

  it('leaves room for the markdown rendering of the same rows (#41)', () => {
    // content[0].text spends `k: v` and ` | ` where JSON spends `"k":v` and `,`, so a
    // preview bounded by JSON length alone overshoots on the surface a Desktop-class
    // client actually reads. Charging a character per field covers the difference.
    const wide = (i: number): TimeRecord => {
      const record: TimeRecord = { time: `2023-01-01T${String(i % 24).padStart(2, '0')}:00` };
      for (let v = 0; v < 40; v++) record[`v${v}`] = 1.5;
      return record;
    };
    const preview = boundedPreview(
      Array.from({ length: 5000 }, (_, i) => wide(i)),
      BARE_BUDGET,
    );

    const markdown = preview
      .map((row) => {
        const { time, ...vars } = row;
        return `**${time}** — ${Object.entries(vars)
          .map(([k, v]) => `${k}: ${v}`)
          .join(' | ')}`;
      })
      .join('\n');
    expect(markdown.length).toBeLessThanOrEqual(BARE_BUDGET);
  });
});

describe('boundedPreviewByCadence', () => {
  /** Wide hourly row — 9 marine variables, the shape the #32 repro requests. */
  const hourlyRow = (i: number): TimeRecord => {
    const record: TimeRecord = { time: `2026-04-30T${String(i % 24).padStart(2, '0')}:00` };
    for (const name of [
      'wave_height',
      'wave_direction',
      'wave_period',
      'wind_wave_height',
      'wind_wave_direction',
      'wind_wave_period',
      'swell_wave_height',
      'swell_wave_direction',
      'swell_wave_period',
    ]) {
      record[name] = 1 + (i % 30) / 10;
    }
    return record;
  };

  /** Narrow daily row — the cheap cadence. */
  const dailyRow = (i: number): TimeRecord => ({
    time: `2026-04-${String((i % 28) + 1).padStart(2, '0')}`,
    wave_height_max: 2 + (i % 15) / 10,
    wave_direction_dominant: 90 + (i % 40),
    wave_period_max: 9 + (i % 6),
  });

  const size = (rows: readonly TimeRecord[]) =>
    rows.reduce((chars, row) => chars + JSON.stringify(row).length, 0);

  /**
   * What the rows cost against the budget — their serialization plus the separator and
   * the per-field markdown surcharge the ceiling charges. Budget-relative assertions
   * use this rather than `size`, which measures only one of the two surfaces.
   */
  const cost = (rows: readonly TimeRecord[]) =>
    rows.reduce(
      (chars, row) => chars + JSON.stringify(row).length + Object.keys(row).length + 1,
      0,
    );

  it('carries daily rows when a wide hourly window would have taken the whole budget (#32)', () => {
    // The live repro: 2,400 hourly rows against 100 daily. One preview over the
    // concatenated array spends the budget before the first daily row.
    const hourly = Array.from({ length: 2400 }, (_, i) => hourlyRow(i));
    const daily = Array.from({ length: 100 }, (_, i) => dailyRow(i));

    const preview = boundedPreviewByCadence(hourly, daily, BARE_BUDGET);

    expect(preview.daily).toHaveLength(100);
    expect(preview.hourly!.length).toBeGreaterThan(0);
    expect(preview.hourly!.length).toBeLessThan(hourly.length);
    // The concatenated approach this replaces, for contrast: rows, all of them hourly.
    const concatenated = boundedPreview([...hourly, ...daily], BARE_BUDGET);
    expect(concatenated.length).toBeGreaterThan(0);
    expect(concatenated.some((r) => !String(r.time).includes('T'))).toBe(false);
  });

  it('keeps the two previews inside one budget', () => {
    const hourly = Array.from({ length: 5000 }, (_, i) => hourlyRow(i));
    const daily = Array.from({ length: 4000 }, (_, i) => dailyRow(i));

    const preview = boundedPreviewByCadence(hourly, daily, BARE_BUDGET);

    expect(cost(preview.hourly!) + cost(preview.daily!)).toBeLessThanOrEqual(BARE_BUDGET);
    // Neither cadence is starved: each clears its guaranteed half.
    expect(cost(preview.hourly!)).toBeGreaterThan(BARE_BUDGET / 2 - 1000);
    expect(cost(preview.daily!)).toBeGreaterThan(BARE_BUDGET / 2 - 1000);
  });

  it('gives a single-cadence response the whole budget, not half of it', () => {
    // A daily-only or hourly-only request must not lose rows to a reservation the
    // other cadence never claims.
    const daily = Array.from({ length: 4000 }, (_, i) => dailyRow(i));
    const hourly = Array.from({ length: 4000 }, (_, i) => hourlyRow(i));

    // Both sides truncate, so the equality is against a real row set rather than two
    // empty arrays, and each side clears the half a fixed reservation would have left.
    const dailyOnly = boundedPreviewByCadence([], daily, BARE_BUDGET).daily;
    const hourlyOnly = boundedPreviewByCadence(hourly, [], BARE_BUDGET).hourly;

    expect(dailyOnly).toEqual(boundedPreview(daily, BARE_BUDGET));
    expect(hourlyOnly).toEqual(boundedPreview(hourly, BARE_BUDGET));
    expect(dailyOnly!.length).toBeGreaterThan(0);
    expect(hourlyOnly!.length).toBeGreaterThan(0);
    expect(size(dailyOnly!)).toBeGreaterThan(BARE_BUDGET / 2);
    expect(size(hourlyOnly!)).toBeGreaterThan(BARE_BUDGET / 2);
  });

  it('skips a leading all-null run in each cadence independently', () => {
    const nullHourly = (i: number): TimeRecord => ({
      time: `2026-04-30T${String(i % 24).padStart(2, '0')}:00`,
      wave_height: null,
    });
    const nullDaily = (i: number): TimeRecord => ({
      time: `2026-04-${String((i % 28) + 1).padStart(2, '0')}`,
      wave_height_max: null,
    });
    const hourly = [
      ...Array.from({ length: 500 }, (_, i) => nullHourly(i)),
      ...Array.from({ length: 500 }, (_, i) => hourlyRow(i)),
    ];
    const daily = [
      ...Array.from({ length: 40 }, (_, i) => nullDaily(i)),
      ...Array.from({ length: 40 }, (_, i) => dailyRow(i)),
    ];

    const preview = boundedPreviewByCadence(hourly, daily, BARE_BUDGET);

    expect(preview.hourly![0]).toEqual(hourly[500]);
    expect(preview.daily![0]).toEqual(daily[40]);
  });

  it('keeps daily whole when one hourly row alone blows the whole budget', () => {
    // Hourly overshoots past the budget on its single row, so the complement is
    // negative — daily falls back to the half it claimed on the first pass rather than
    // to the one row an unfloored budget would leave.
    const fat: TimeRecord = { time: '2026-04-30T00:00', blob: 'x'.repeat(INLINE_CHARS * 2) };
    const daily = Array.from({ length: 10 }, (_, i) => dailyRow(i));

    const preview = boundedPreviewByCadence([fat], daily, BARE_BUDGET);

    expect(preview.hourly).toEqual([fat]);
    expect(preview.daily).toEqual(daily);
  });

  it('returns two empty arrays when neither cadence has records', () => {
    expect(boundedPreviewByCadence([], [], BARE_BUDGET)).toEqual({ hourly: [], daily: [] });
  });

  it('shrinks with the budget a wide unit map leaves behind', () => {
    const hourly = Array.from({ length: 5000 }, (_, i) => hourlyRow(i));
    const daily = Array.from({ length: 4000 }, (_, i) => dailyRow(i));

    const roomy = boundedPreviewByCadence(hourly, daily, BARE_BUDGET);
    const cramped = boundedPreviewByCadence(hourly, daily, BARE_BUDGET / 4);

    expect(cramped.hourly!.length).toBeLessThan(roomy.hourly!.length);
    expect(size(cramped.hourly!) + size(cramped.daily!)).toBeLessThanOrEqual(BARE_BUDGET / 4);
  });

  // --- cadence that was never requested (#53) --------------------------------

  it('returns undefined for a cadence that was never requested (#53)', () => {
    // `undefined` going in means the caller asked for one cadence only. Converting it
    // to [] before the bound erases that, and the tools then publish `daily: []` where
    // their schema promises the key is absent.
    const hourly = Array.from({ length: 2400 }, (_, i) => hourlyRow(i));
    const daily = Array.from({ length: 100 }, (_, i) => dailyRow(i));

    const hourlyOnly = boundedPreviewByCadence(hourly, undefined, BARE_BUDGET);
    expect(hourlyOnly.daily).toBeUndefined();
    expect(hourlyOnly.hourly!.length).toBeGreaterThan(0);

    const dailyOnly = boundedPreviewByCadence(undefined, daily, BARE_BUDGET);
    expect(dailyOnly.hourly).toBeUndefined();
    expect(dailyOnly.daily).toHaveLength(100);

    expect(boundedPreviewByCadence(undefined, undefined, BARE_BUDGET)).toEqual({
      hourly: undefined,
      daily: undefined,
    });
  });

  it('keeps an empty array distinct from an unrequested cadence (#53)', () => {
    // A requested cadence upstream served no rows for is still requested: it stays an
    // empty array, which is a different statement from the key being absent.
    const daily = Array.from({ length: 100 }, (_, i) => dailyRow(i));

    const preview = boundedPreviewByCadence([], daily, BARE_BUDGET);

    expect(preview.hourly).toEqual([]);
    expect(preview.daily).toHaveLength(100);
  });

  it('gives an unrequested cadence no share of the budget (#53)', () => {
    // The rows a one-cadence response carries must not change with how the absent
    // cadence is spelled.
    const hourly = Array.from({ length: 5000 }, (_, i) => hourlyRow(i));

    expect(boundedPreviewByCadence(hourly, undefined, BARE_BUDGET).hourly).toEqual(
      boundedPreviewByCadence(hourly, [], BARE_BUDGET).hourly,
    );
  });
});

describe('CANVAS_PREVIEW_CHARS (#95)', () => {
  /** A daily row costing 33: 30 characters of JSON, a character per field, and the separator. */
  const daily33: TimeRecord = { time: '2026-04-30', d: 12.5 };
  /** An hourly row costing 39 in the same measure. */
  const hourly39: TimeRecord = { time: '2026-04-30T00:00', h: 12.5 };
  const repeat = (row: TimeRecord, count: number): TimeRecord[] =>
    Array.from({ length: count }, () => ({ ...row }));

  /** A units map of `entries` member columns. */
  const memberUnits = (entries: number): UnitsMap => {
    const units: UnitsMap = { time: 'iso8601' };
    for (let i = 0; i < entries; i++)
      units[`temperature_2m_member${String(i).padStart(3, '0')}`] = '°C';
    return units;
  };

  it('is 8,000 characters, a tenth of the 80,000-character spill ceiling', () => {
    expect(CANVAS_PREVIEW_CHARS).toBe(8_000);
    expect(INLINE_CHARS).toBe(80_000);
  });

  it('never exceeds the row budget that ruled a result oversized', () => {
    // The floor inlineBudget guarantees: extreme unit maps floor rows at 8,000,
    // and every other shape leaves them more.
    const current: TimeRecord = { time: '2026-05-30T14:15', interval: 900 };
    for (let i = 0; i < 50; i++) current[`current_variable_number_${i}`] = 100.5 + i;
    const budgets = [
      inlineBudget({}).rowBudget,
      inlineBudget({}, memberUnits(400)).rowBudget,
      inlineBudget({ current }, memberUnits(400)).rowBudget,
      inlineBudget({}, memberUnits(2500)).rowBudget,
      inlineBudget({ current }, memberUnits(2500)).rowBudget,
    ];

    for (const budget of budgets) expect(budget).toBeGreaterThanOrEqual(CANVAS_PREVIEW_CHARS);
    expect(budgets.slice(3)).toEqual([8_000, 8_000]);
  });

  it('leaves the spill decision on the row budget, not on the preview size', () => {
    // 600 rows at 33 cost 19,800: four times the canvas preview, a quarter of the row
    // budget. They still return whole.
    expect(exceedsInlineBudget(repeat(daily33, 600), BARE_BUDGET)).toBe(false);
    expect(
      exceedsInlineBudget(repeat(daily33, Math.floor(BARE_BUDGET / 33) + 1), BARE_BUDGET),
    ).toBe(true);
  });

  it('holds 242 rows costing 33 each (7,986 of 8,000) in a single-cadence preview', () => {
    expect(boundedPreview(repeat(daily33, 5000), CANVAS_PREVIEW_CHARS)).toHaveLength(242);
  });

  it('returns one whole row when the first row alone is wider than the budget', () => {
    const wide: TimeRecord = { time: '2026-04-30', blob: 'x'.repeat(9_000) };
    expect(boundedPreview([wide, wide, { ...daily33 }], CANVAS_PREVIEW_CHARS)).toEqual([wide]);
  });

  it('still starts at the first row carrying data', () => {
    const nullRow: TimeRecord = { time: '2026-04-29', d: null };
    const records = [
      ...repeat(nullRow, 500),
      { time: '2026-04-30', d: 1.5 },
      ...repeat(daily33, 500),
    ];

    const preview = boundedPreview(records, CANVAS_PREVIEW_CHARS);

    expect(preview[0]).toEqual({ time: '2026-04-30', d: 1.5 });
    expect(preview.every((row) => row.d !== null)).toBe(true);
  });

  it('splits 102 hourly and 121 daily rows across two cadences (7,971 of 8,000)', () => {
    /*
     * Daily first claims its half: 121 rows at 33 = 3,993 of 4,000. Hourly takes what
     * that leaves: 102 rows at 39 = 3,978 of 4,007. Daily is re-taken against the 4,022
     * hourly left, which still holds 121.
     */
    const preview = boundedPreviewByCadence(
      repeat(hourly39, 1000),
      repeat(daily33, 1000),
      CANVAS_PREVIEW_CHARS,
    );

    expect(preview.hourly).toHaveLength(102);
    expect(preview.daily).toHaveLength(121);
  });

  it('returns one row per cadence when each row is wider than its share', () => {
    // The widest staged ensemble shape: about 7.5k per hourly row, 4.5k per daily row.
    const hourly: TimeRecord = { time: '2026-04-30T00:00', blob: 'x'.repeat(7_400) };
    const daily: TimeRecord = { time: '2026-04-30', blob: 'x'.repeat(4_400) };

    const preview = boundedPreviewByCadence(
      repeat(hourly, 300),
      repeat(daily, 15),
      CANVAS_PREVIEW_CHARS,
    );

    expect(preview.hourly).toHaveLength(1);
    expect(preview.daily).toHaveLength(1);
  });

  it('leaves an unrequested cadence undefined', () => {
    const preview = boundedPreviewByCadence(
      repeat(hourly39, 1000),
      undefined,
      CANVAS_PREVIEW_CHARS,
    );

    expect(preview.daily).toBeUndefined();
    // With no daily share to reserve, hourly takes the whole budget: 205 rows at 39 = 7,995.
    expect(preview.hourly).toHaveLength(205);
  });
});

describe('canvas pointers', () => {
  it('names openmeteo_dataframe_describe before openmeteo_dataframe_query in the notice', () => {
    // #44: describe leads because the staged table name is generated and its columns
    // vary per request, so there is no valid SQL to write until the schema is read.
    const text = canvasPointerNotice(2592, 'spilled_abc123', 'VST_9urb2C');

    expect(text).toContain('2592 rows');
    expect(text).toContain('spilled_abc123');
    expect(text).toContain('VST_9urb2C');
    expect(text.indexOf('openmeteo_dataframe_describe')).toBeLessThan(
      text.indexOf('openmeteo_dataframe_query'),
    );
  });

  it('names both tools in the same order in the format() line', () => {
    const text = canvasPointerLine('VST_9urb2C', 'spilled_abc123');

    expect(text).toContain('⚠️ Large result —');
    expect(text).toContain('`VST_9urb2C`');
    expect(text).toContain('`spilled_abc123`');
    expect(text.indexOf('openmeteo_dataframe_describe')).toBeLessThan(
      text.indexOf('openmeteo_dataframe_query'),
    );
  });

  it('omits the Large result prefix when truncated is false (#114)', () => {
    const text = canvasPointerLine('VST_9urb2C', 'spilled_abc123', false);

    expect(text).not.toContain('⚠️ Large result');
    expect(text).toContain('Full data staged on canvas `VST_9urb2C`, table `spilled_abc123`.');
    expect(text.indexOf('openmeteo_dataframe_describe')).toBeLessThan(
      text.indexOf('openmeteo_dataframe_query'),
    );
  });
});

describe('stagedPreviewSkipNotice (#132)', () => {
  it('uses singular grammar when 1 leading all-null row is skipped', () => {
    const daily: TimeRecord[] = [
      { time: '1940-01-01', precipitation_sum: null },
      { time: '1940-01-02', precipitation_sum: 1.1 },
    ];
    expect(stagedPreviewSkipNotice({ daily })).toBe(
      'The daily preview starts at 1940-01-02, the first row with model data; the 1 row before it has none and is on the canvas.',
    );
  });

  it('uses plural grammar when multiple leading all-null rows are skipped', () => {
    const hourly: TimeRecord[] = [
      { time: '2026-07-01T00:00+00:00', temperature_2m: null },
      { time: '2026-07-01T01:00+00:00', temperature_2m: null },
      { time: '2026-07-01T02:00+00:00', temperature_2m: 15.2 },
    ];
    expect(stagedPreviewSkipNotice({ hourly })).toBe(
      'The hourly preview starts at 2026-07-01T02:00+00:00, the first row with model data; the 2 rows before it have none and are on the canvas.',
    );
  });

  it('emits a sentence for each cadence when both hourly and daily skip leading all-null rows', () => {
    const hourly: TimeRecord[] = [
      { time: '2026-07-01T00:00+00:00', temperature_2m: null },
      { time: '2026-07-01T01:00+00:00', temperature_2m: 15.2 },
    ];
    const daily: TimeRecord[] = [
      { time: '2026-07-01', temperature_2m_max: null },
      { time: '2026-07-02', temperature_2m_max: null },
      { time: '2026-07-03', temperature_2m_max: 22.0 },
    ];
    expect(stagedPreviewSkipNotice({ hourly, daily })).toBe(
      'The hourly preview starts at 2026-07-01T01:00+00:00, the first row with model data; the 1 row before it has none and is on the canvas. ' +
        'The daily preview starts at 2026-07-03, the first row with model data; the 2 rows before it have none and are on the canvas.',
    );
  });

  it('counts leading rows that hold only astronomical values as skipped', () => {
    const daily: TimeRecord[] = [
      { time: '1949-12-31', sunrise: '1949-12-31T07:57+00:00', temperature_2m_max: null },
      { time: '1950-01-01', sunrise: '1950-01-01T07:57+00:00', temperature_2m_max: 4.1 },
    ];
    expect(stagedPreviewSkipNotice({ daily })).toBe(
      'The daily preview starts at 1950-01-01, the first row with model data; the 1 row before it has none and is on the canvas.',
    );
  });

  it('says nothing when every requested column is astronomical', () => {
    expect(
      stagedPreviewSkipNotice({
        daily: [
          { time: '1949-12-31', sunrise: null },
          { time: '1950-01-01', sunrise: '1950-01-01T07:57+00:00' },
        ],
      }),
    ).toBeUndefined();
  });

  it('charges minutely_15_units in inlineBudget and bounds minutely_15 + daily previews (#155)', () => {
    const m15Units: UnitsMap = {
      time: 'iso8601',
      precipitation: 'mm',
      shortwave_radiation: 'W/m²',
    };
    const dailyUnits: UnitsMap = { time: 'iso8601', precipitation_sum: 'mm' };
    const withoutM15 = inlineBudget({}, dailyUnits).rowBudget;
    const withM15 = inlineBudget({}, m15Units, dailyUnits).rowBudget;
    expect(withoutM15 - withM15).toBe(JSON.stringify(m15Units).length);

    const m15Rows: TimeRecord[] = Array.from({ length: 2000 }, (_, i) => ({
      time: `2026-12-27T${String(Math.floor(i / 4) % 24).padStart(2, '0')}:${String((i % 4) * 15).padStart(2, '0')}+00:00`,
      precipitation: i < 2 ? null : 0.1,
    }));
    const dailyRows: TimeRecord[] = [
      { time: '2026-12-27', precipitation_sum: 0.4 },
      { time: '2026-12-28', precipitation_sum: 1.2 },
    ];
    const preview = boundedPreviewByCadence(m15Rows, dailyRows, CANVAS_PREVIEW_CHARS);
    expect(preview.daily).toEqual(dailyRows);
    expect(preview.hourly?.[0]?.time).toBe('2026-12-27T00:30+00:00');
    expect((preview.hourly ?? []).length).toBeGreaterThan(0);
    expect((preview.hourly ?? []).length).toBeLessThan(m15Rows.length);
  });

  it('emits 15-minute singular and plural skip sentences, including beside daily (#155)', () => {
    const oneSkipped: TimeRecord[] = [
      { time: '2026-12-29T00:00+00:00', precipitation: null },
      { time: '2026-12-29T00:15+00:00', precipitation: 0.2 },
    ];
    expect(stagedPreviewSkipNotice({ minutely_15: oneSkipped })).toBe(
      'The 15-minute preview starts at 2026-12-29T00:15+00:00, the first row with model data; the 1 row before it has none and is on the canvas.',
    );

    const manySkipped: TimeRecord[] = [
      { time: '2026-12-29T00:00+00:00', precipitation: null },
      { time: '2026-12-29T00:15+00:00', precipitation: null },
      { time: '2026-12-29T00:30+00:00', precipitation: 0.5 },
    ];
    const daily: TimeRecord[] = [
      { time: '2026-12-28', precipitation_sum: null },
      { time: '2026-12-29', precipitation_sum: 1.4 },
    ];
    expect(stagedPreviewSkipNotice({ minutely_15: manySkipped, daily })).toBe(
      'The 15-minute preview starts at 2026-12-29T00:30+00:00, the first row with model data; the 2 rows before it have none and are on the canvas. ' +
        'The daily preview starts at 2026-12-29, the first row with model data; the 1 row before it has none and is on the canvas.',
    );
  });

  it('returns undefined when row 0 has data, when all rows are null, or when empty', () => {
    expect(
      stagedPreviewSkipNotice({
        daily: [{ time: '2026-07-01', precipitation_sum: 0 }],
      }),
    ).toBeUndefined();
    expect(
      stagedPreviewSkipNotice({
        daily: [
          { time: '2026-07-01', precipitation_sum: null },
          { time: '2026-07-02', precipitation_sum: null },
        ],
      }),
    ).toBeUndefined();
    expect(stagedPreviewSkipNotice({ daily: [], hourly: undefined })).toBeUndefined();
  });
});

describe('stageInlineIfRequested (#114)', () => {
  const sampleRows: TimeRecord[] = [
    { time: '2026-07-01', temperature_2m_max: 21.5 },
    { time: '2026-07-02', temperature_2m_max: 22.0 },
  ];

  it('returns undefined without calling canvas.acquire when neither stage nor canvasId is set', async () => {
    const ctx = createMockContext();
    const notice = composeNotice(ctx);
    const acquire = vi.fn();

    const handle = await stageInlineIfRequested({
      canvas: { acquire } as never,
      canvasId: undefined,
      ctx,
      notice,
      records: sampleRows,
      stage: false,
    });

    expect(handle).toBeUndefined();
    expect(acquire).not.toHaveBeenCalled();
    expect(getEnrichment(ctx).notice).toBeUndefined();
  });

  it('adds a no-rows notice without acquiring canvas when records is empty', async () => {
    const ctx = createMockContext();
    const notice = composeNotice(ctx);
    const acquire = vi.fn();

    const handle = await stageInlineIfRequested({
      canvas: { acquire } as never,
      canvasId: undefined,
      ctx,
      notice,
      records: [],
      stage: true,
    });

    expect(handle).toBeUndefined();
    expect(acquire).not.toHaveBeenCalled();
    expect(getEnrichment(ctx).notice).toContain('no hourly or daily rows');
  });

  it('adds a custom cadenceLabel no-rows notice for forecast (hourly, 15-minute, or daily) (#155)', async () => {
    const ctx = createMockContext();
    const notice = composeNotice(ctx);
    const acquire = vi.fn();

    const handle = await stageInlineIfRequested({
      cadenceLabel: 'hourly, 15-minute, or daily',
      canvas: { acquire } as never,
      canvasId: undefined,
      ctx,
      notice,
      records: [],
      stage: true,
    });

    expect(handle).toBeUndefined();
    expect(acquire).not.toHaveBeenCalled();
    expect(getEnrichment(ctx).notice).toBe(
      'Nothing was staged on the canvas because this response has no hourly, 15-minute, or daily rows.',
    );
  });

  it('adds a disabled-canvas notice when canvas is undefined', async () => {
    const ctx = createMockContext();
    const notice = composeNotice(ctx);

    const handle = await stageInlineIfRequested({
      canvas: undefined,
      canvasId: undefined,
      ctx,
      notice,
      records: sampleRows,
      stage: true,
    });

    expect(handle).toBeUndefined();
    expect(getEnrichment(ctx).notice).toContain('CANVAS_PROVIDER_TYPE=none');
  });

  it('rethrows non-NotFound errors from canvas.acquire', async () => {
    const ctx = createMockContext();
    const notice = composeNotice(ctx);
    const err = new McpError(JsonRpcErrorCode.InternalError, 'DB failure');
    const acquire = vi.fn().mockRejectedValue(err);

    await expect(
      stageInlineIfRequested({
        canvas: { acquire } as never,
        canvasId: 'existCv001',
        ctx,
        notice,
        records: sampleRows,
        stage: false,
      }),
    ).rejects.toBe(err);
  });
});

describe('noCanvasNotice', () => {
  it('names the disabled setting, the enabling setting, and the tool-specific levers', () => {
    const text = noCanvasNotice('a shorter start_date–end_date range, or fewer daily_variables');

    // Why there is no canvas_id …
    expect(text).toContain('CANVAS_PROVIDER_TYPE=none');
    // … and both ways to reach the omitted rows.
    expect(text).toContain('CANVAS_PROVIDER_TYPE=duckdb');
    expect(text).toContain('a shorter start_date–end_date range, or fewer daily_variables');
    // … and how the preview was picked, since it is not the chronological head.
    expect(text).toContain('Any rows before the first one with model data are omitted.');
  });
});

describe('noCanvasLine (#55)', () => {
  const levers =
    'fewer past_days / forecast_days, or fewer current_variables / hourly_variables / daily_variables';

  it('names the bounded preview, the missing canvas_id, and the tool-specific levers', () => {
    const text = noCanvasLine(levers);

    expect(text).toContain('bounded preview only');
    expect(text).toContain('no canvas_id (DataCanvas disabled)');
    expect(text).toContain(levers);
  });

  it('is a short pointer, not a second copy of the full disclosure', () => {
    // format() carries this line; the notice trailer carries noCanvasNotice() once.
    const line = noCanvasLine(levers);
    const full = noCanvasNotice(levers);

    expect(line.length).toBeLessThan(full.length / 2);
    expect(line).not.toContain('CANVAS_PROVIDER_TYPE');
    expect(full).not.toContain(line);
  });
});

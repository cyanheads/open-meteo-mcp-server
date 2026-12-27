/**
 * @fileoverview Per-tool wiring for the inline preview of the seven spill-capable tools:
 * which row budget each branch hands the preview selector. Once the full result is staged
 * on a canvas, the preview is a small sample beside the canvas pointer; with no canvas the
 * preview is all the caller gets, so it keeps the whole row budget; and a result that fits
 * returns whole. The budget itself is tabled in tests/tools/spill-utils.test.ts.
 *
 * Fixture rows are constant-width — every timestamp and value the same length — so each
 * row costs the same and the expected row count is plain arithmetic over that cost.
 * @module tests/tools/canvas-preview.test
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as definitions from '@/mcp-server/tools/definitions/index.js';
import { CANVAS_PREVIEW_CHARS, INLINE_CHARS } from '@/mcp-server/tools/spill-utils.js';
import type { UnitsMap } from '@/services/open-meteo/types.js';
import { firstText } from '../helpers/content.js';
import { rowBudgetFor } from '../helpers/inline-surface.js';

const service = {
  getForecast: vi.fn(),
  getHistorical: vi.fn(),
  getMarine: vi.fn(),
  getAirQuality: vi.fn(),
  getEnsemble: vi.fn(),
  getFlood: vi.fn(),
  getClimate: vi.fn(),
};
const mockSpillover = vi.fn();
let canvas: { acquire: ReturnType<typeof vi.fn> } | undefined;

vi.mock('@/services/open-meteo/open-meteo-service.js', () => ({
  getOpenMeteoService: () => service,
}));

vi.mock('@cyanheads/mcp-ts-core/canvas', async (importActual) => ({
  ...(await importActual<typeof import('@cyanheads/mcp-ts-core/canvas')>()),
  spillover: (...args: unknown[]) => mockSpillover(...args),
}));

vi.mock('@/services/canvas-accessor.js', () => ({ getCanvas: () => canvas }));

type Row = Record<string, unknown>;

/** What one row costs against the inline budget: its JSON, plus a character per field and the separator. */
const rowCost = (row: Row): number => JSON.stringify(row).length + Object.keys(row).length + 1;

const cost = (rows: readonly Row[] | undefined): number =>
  (rows ?? []).reduce((chars, row) => chars + rowCost(row), 0);

/** `count` hourly timestamps, every one 16 characters wide. */
const hourlyTimes = (count: number): string[] =>
  Array.from({ length: count }, (_, i) =>
    new Date(Date.UTC(2026, 0, 1) + i * 3_600_000).toISOString().slice(0, 16),
  );

/** `count` daily dates, every one 10 characters wide. */
const dailyDates = (count: number): string[] =>
  Array.from({ length: count }, (_, i) =>
    new Date(Date.UTC(2026, 0, 1) + i * 86_400_000).toISOString().slice(0, 10),
  );

/** A columnar block whose every value is the same four-character number. */
const block = (time: string[], variables: readonly string[]) => ({
  time,
  ...Object.fromEntries(variables.map((name) => [name, time.map(() => 12.5)])),
});

const units = (variables: readonly string[]): UnitsMap => ({
  time: 'iso8601',
  ...Object.fromEntries(variables.map((name) => [name, 'u'])),
});

/**
 * Rows per cadence for a result well over the inline ceiling, for one well under it, and
 * for one that fits the row budget while holding several canvas preview budgets of rows.
 */
const OVER = { hourly: 3000, daily: 2000 } as const;
const UNDER = { hourly: 24, daily: 2 } as const;
const MID = { hourly: 400, daily: 400 } as const;

type ServiceMethod = keyof typeof service;
type AnyDefinition = Parameters<typeof runToolContract>[0];

interface ToolCase {
  /** Daily variables the call requests, or undefined for an hourly-only tool. */
  daily?: readonly string[] | undefined;
  /** Hourly variables the call requests, or undefined for a daily-only tool. */
  hourly?: readonly string[] | undefined;
  input: Record<string, unknown>;
  method: ServiceMethod;
  tool: AnyDefinition;
}

const point = { latitude: 47.6, longitude: -122.3 };

const TOOLS: readonly ToolCase[] = [
  {
    tool: definitions.openmeteoGetForecastTool,
    method: 'getForecast',
    input: { ...point, past_days: 92 },
    hourly: ['temperature_2m'],
    daily: ['temperature_2m_max'],
  },
  {
    tool: definitions.openmeteoGetHistoricalTool,
    method: 'getHistorical',
    input: { ...point, start_date: '2020-01-01', end_date: '2025-06-23' },
    hourly: ['temperature_2m'],
    daily: ['temperature_2m_max'],
  },
  {
    tool: definitions.openmeteoGetMarineTool,
    method: 'getMarine',
    input: { latitude: 47.8, longitude: -122.5, past_days: 92 },
    hourly: ['wave_height'],
    daily: ['wave_height_max'],
  },
  {
    tool: definitions.openmeteoGetEnsembleTool,
    method: 'getEnsemble',
    input: { ...point, forecast_days: 35, past_days: 92 },
    hourly: ['temperature_2m'],
    daily: ['temperature_2m_max'],
  },
  {
    tool: definitions.openmeteoGetAirQualityTool,
    method: 'getAirQuality',
    input: { ...point, past_days: 92 },
    hourly: ['pm2_5'],
  },
  {
    tool: definitions.openmeteoGetFloodTool,
    method: 'getFlood',
    input: { ...point, start_date: '2020-01-01', end_date: '2025-06-23' },
    daily: ['river_discharge'],
  },
  {
    tool: definitions.openmeteoGetClimateTool,
    method: 'getClimate',
    input: { ...point, start_date: '2020-01-01', end_date: '2025-06-23' },
    daily: ['temperature_2m_max'],
  },
];

const TWO_CADENCE = TOOLS.filter((c) => c.hourly && c.daily);
const ONE_CADENCE = TOOLS.filter((c) => !(c.hourly && c.daily));

/** The upstream envelope for `toolCase` carrying `rows` per requested cadence. */
function envelope(toolCase: ToolCase, rows: { daily: number; hourly: number }) {
  return {
    latitude: 47.6,
    longitude: -122.3,
    elevation: 59,
    utc_offset_seconds: 0,
    timezone: 'GMT',
    ...(toolCase.hourly && {
      hourly_units: units(toolCase.hourly),
      hourly: block(hourlyTimes(rows.hourly), toolCase.hourly),
    }),
    ...(toolCase.daily && {
      daily_units: units(toolCase.daily),
      daily: block(dailyDates(rows.daily), toolCase.daily),
    }),
  };
}

interface Payload {
  canvas_id?: string;
  daily?: Row[];
  daily_units?: UnitsMap;
  hourly?: Row[];
  hourly_units?: UnitsMap;
  notice?: string;
  record_count: number;
  table_name?: string;
  truncated: boolean;
}

/** Calls the tool for `toolCase` and returns both surfaces. */
async function run(
  toolCase: ToolCase,
  rows: { daily: number; hourly: number },
  requested: { daily: boolean; hourly: boolean } = { hourly: true, daily: true },
) {
  service[toolCase.method].mockResolvedValue(envelope(toolCase, rows));
  const input = {
    ...toolCase.input,
    ...(requested.hourly && toolCase.hourly && { hourly_variables: [...toolCase.hourly] }),
    ...(requested.daily && toolCase.daily && { daily_variables: [...toolCase.daily] }),
  };
  const result = await runToolContract(toolCase.tool, input as never);
  expect(result.isError).toBeFalsy();
  return {
    payload: result.structuredContent as unknown as Payload,
    text: firstText(result.content),
  };
}

/**
 * `response` with 300 more names under the unit `"undefined"`, each of which the notice
 * lists: about 10,000 characters of notice from a source every tool has. Narrow rows are
 * charged a few thousand characters more than they take, so a shorter one would fit anyway.
 */
function withLongNotice(response: ReturnType<typeof envelope>) {
  const unserved = Object.fromEntries(
    Array.from({ length: 300 }, (_, i) => [
      `unserved_variable_number_${String(i).padStart(4, '0')}`,
      'undefined',
    ]),
  );
  const block = response.hourly_units ? 'hourly_units' : 'daily_units';
  return { ...response, [block]: { ...response[block], ...unserved } };
}

/** Calls the tool on the response already stubbed and measures both whole surfaces. */
async function measure(toolCase: ToolCase) {
  const result = await runToolContract(toolCase.tool, {
    ...toolCase.input,
    ...(toolCase.hourly && { hourly_variables: [...toolCase.hourly] }),
    ...(toolCase.daily && { daily_variables: [...toolCase.daily] }),
  } as never);
  expect(result.isError).toBeFalsy();
  return {
    contentChars: result.content.reduce(
      (chars, part) => chars + (part.type === 'text' ? part.text.length : 0),
      0,
    ),
    payload: result.structuredContent as unknown as Payload,
    structuredChars: JSON.stringify(result.structuredContent).length,
  };
}

/** Records the call staged: every row of every requested cadence. */
const stagedTotal = (toolCase: ToolCase, rows: { daily: number; hourly: number }) =>
  (toolCase.hourly ? rows.hourly : 0) + (toolCase.daily ? rows.daily : 0);

/** Lines `format()` rendered as records — each opens with its bold timestamp. */
const renderedRecords = (text: string): number =>
  text.split('\n').filter((line) => /^\*\*\d{4}-\d{2}-\d{2}/.test(line)).length;

describe('inline preview budget per branch (#95)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    canvas = undefined;
    mockSpillover.mockImplementation(({ source }: { source: readonly Row[] }) =>
      Promise.resolve({
        spilled: true,
        handle: { rowCount: source.length, tableName: 'spilled_preview' },
        previewRows: [],
        truncated: false,
      }),
    );
  });

  const enableCanvas = () => {
    canvas = { acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-preview' }) };
  };

  describe('staged on a canvas', () => {
    it.each(TWO_CADENCE)(
      '$tool.name previews both cadences inside the canvas preview budget',
      async (toolCase) => {
        enableCanvas();
        const { payload, text } = await run(toolCase, OVER);

        expect(payload.truncated).toBe(true);
        expect(payload.canvas_id).toBe('canvas-preview');
        expect(payload.table_name).toBe('spilled_preview');
        expect(payload.record_count).toBe(stagedTotal(toolCase, OVER));
        expect(payload.hourly_units).toEqual(units(toolCase.hourly ?? []));
        expect(payload.daily_units).toEqual(units(toolCase.daily ?? []));
        expect(payload.notice).toContain('canvas canvas-preview');

        expect(payload.hourly!.length).toBeGreaterThan(0);
        expect(payload.daily!.length).toBeGreaterThan(0);
        expect(cost(payload.hourly) + cost(payload.daily)).toBeLessThanOrEqual(
          CANVAS_PREVIEW_CHARS,
        );
        // A GMT envelope: every instant carries +00:00 (#109).
        expect(payload.hourly![0]).toMatchObject({ time: '2026-01-01T00:00+00:00' });
        expect(payload.daily![0]).toMatchObject({ time: '2026-01-01' });

        // content[] renders exactly the rows structuredContent carries, under the staged total.
        expect(renderedRecords(text)).toBe(payload.hourly!.length + payload.daily!.length);
        expect(text).toContain(`of ${stagedTotal(toolCase, OVER)} total rows on canvas`);
      },
    );

    it.each(ONE_CADENCE)(
      '$tool.name previews as many rows as the canvas preview budget holds',
      async (toolCase) => {
        enableCanvas();
        const { payload, text } = await run(toolCase, OVER);
        const rows = (toolCase.hourly ? payload.hourly : payload.daily) ?? [];
        const sample = rows[0]!;

        expect(payload.truncated).toBe(true);
        expect(payload.canvas_id).toBe('canvas-preview');
        expect(payload.record_count).toBe(stagedTotal(toolCase, OVER));
        expect(rows).toHaveLength(Math.floor(CANVAS_PREVIEW_CHARS / rowCost(sample)));
        expect(renderedRecords(text)).toBe(rows.length);
      },
    );

    it('leaves an unrequested cadence absent when a two-cadence tool spills one', async () => {
      enableCanvas();
      const historical = TWO_CADENCE.find((c) => c.method === 'getHistorical')!;
      service.getHistorical.mockResolvedValue({
        ...envelope(historical, OVER),
        hourly_units: undefined,
        hourly: undefined,
      });
      const result = await runToolContract(historical.tool, {
        ...historical.input,
        daily_variables: [...(historical.daily ?? [])],
      } as never);
      const payload = result.structuredContent as unknown as Payload;

      expect(payload.truncated).toBe(true);
      expect(payload.hourly).toBeUndefined();
      expect(payload.daily).toHaveLength(
        Math.floor(CANVAS_PREVIEW_CHARS / rowCost(payload.daily![0]!)),
      );
    });

    it.each(TOOLS)("$tool.name stages under the caller's cancellation", async (toolCase) => {
      enableCanvas();
      service[toolCase.method].mockResolvedValue(envelope(toolCase, OVER));
      const controller = new AbortController();
      const result = await runToolContract(
        toolCase.tool,
        {
          ...toolCase.input,
          ...(toolCase.hourly && { hourly_variables: [...toolCase.hourly] }),
          ...(toolCase.daily && { daily_variables: [...toolCase.daily] }),
        } as never,
        { context: { signal: controller.signal } },
      );
      expect(result.isError).toBeFalsy();
      const staged = mockSpillover.mock.calls[0]?.[0] as { signal?: AbortSignal } | undefined;

      expect(staged?.signal?.aborted).toBe(false);
      controller.abort();
      expect(staged?.signal?.aborted).toBe(true);
    });
  });

  describe('with no canvas (CANVAS_PROVIDER_TYPE=none)', () => {
    it.each(TWO_CADENCE)(
      '$tool.name previews both cadences across the whole row budget',
      async (toolCase) => {
        const { payload } = await run(toolCase, OVER);
        const budget = rowBudgetFor(payload);

        expect(payload.truncated).toBe(true);
        expect(payload.canvas_id).toBeUndefined();
        expect(payload.record_count).toBe(stagedTotal(toolCase, OVER));
        expect(payload.hourly!.length).toBeGreaterThan(0);
        expect(payload.daily!.length).toBeGreaterThan(0);
        // Within one hourly row of the whole budget — the preview is all this caller gets.
        const spent = cost(payload.hourly) + cost(payload.daily);
        expect(spent).toBeLessThanOrEqual(budget);
        expect(spent).toBeGreaterThan(budget - rowCost(payload.hourly![0]!));
      },
    );

    it.each(ONE_CADENCE)(
      '$tool.name previews as many rows as the whole row budget holds',
      async (toolCase) => {
        const { payload } = await run(toolCase, OVER);
        const rows = (toolCase.hourly ? payload.hourly : payload.daily) ?? [];

        expect(payload.truncated).toBe(true);
        expect(payload.canvas_id).toBeUndefined();
        expect(rows).toHaveLength(Math.floor(rowBudgetFor(payload) / rowCost(rows[0]!)));
      },
    );

    it.each(TOOLS)(
      '$tool.name keeps the whole response inside the ceiling under a long notice',
      async (toolCase) => {
        service[toolCase.method].mockResolvedValue(withLongNotice(envelope(toolCase, OVER)));
        const { payload, structuredChars, contentChars } = await measure(toolCase);

        expect(payload.notice!.length).toBeGreaterThan(9_000);
        expect(payload.truncated).toBe(true);
        expect(structuredChars).toBeLessThanOrEqual(INLINE_CHARS);
        expect(contentChars).toBeLessThanOrEqual(INLINE_CHARS);
      },
    );

    it('still returns a 10-day 51-member hourly ensemble as a full-budget preview', async () => {
      /*
       * The regression the canvas-only change must not reach: one variable across a
       * 51-member model (the control column plus 50 member columns), 240 hourly rows.
       * Each row is about 1.5k characters, so the full budget holds dozens of rows and
       * the canvas preview budget only a handful.
       */
      const variables = [
        'precipitation',
        ...Array.from(
          { length: 50 },
          (_, i) => `precipitation_member${String(i + 1).padStart(2, '0')}`,
        ),
      ];
      const ensemble: ToolCase = {
        ...TWO_CADENCE.find((c) => c.method === 'getEnsemble')!,
        input: { ...point, forecast_days: 10 },
        hourly: variables,
        daily: undefined,
      };
      service.getEnsemble.mockResolvedValue(envelope(ensemble, { hourly: 240, daily: 0 }));
      const result = await runToolContract(ensemble.tool, {
        ...ensemble.input,
        hourly_variables: ['precipitation'],
      } as never);
      const payload = result.structuredContent as unknown as Payload;
      const perRow = rowCost(payload.hourly![0]!);

      expect(payload.truncated).toBe(true);
      expect(payload.hourly).toHaveLength(Math.floor(rowBudgetFor(payload) / perRow));
      expect(payload.record_count).toBe(240);
    });
  });

  describe('a result that fits', () => {
    it.each(
      TOOLS.flatMap((toolCase) => [
        { ...toolCase, label: 'a canvas configured', withCanvas: true },
        { ...toolCase, label: 'no canvas', withCanvas: false },
      ]),
    )('$tool.name returns every row with $label', async ({ withCanvas, ...toolCase }) => {
      if (withCanvas) enableCanvas();
      const { payload } = await run(toolCase, UNDER);

      expect(payload.truncated).toBe(false);
      expect(payload.canvas_id).toBeUndefined();
      expect(payload.record_count).toBe(stagedTotal(toolCase, UNDER));
      if (toolCase.hourly) expect(payload.hourly).toHaveLength(UNDER.hourly);
      if (toolCase.daily) expect(payload.daily).toHaveLength(UNDER.daily);
      if (withCanvas) expect(canvas!.acquire).not.toHaveBeenCalled();
      expect(mockSpillover).not.toHaveBeenCalled();
      expect(JSON.stringify(payload).length).toBeLessThan(INLINE_CHARS);
    });

    it.each(TOOLS)(
      '$tool.name returns whole only what fits beside its notice',
      async (toolCase) => {
        enableCanvas();
        // Rows for the budget a short notice leaves, which the long one no longer does.
        service[toolCase.method].mockResolvedValue(
          withLongNotice(envelope(toolCase, { hourly: 1, daily: 1 })),
        );
        const sample = await measure(toolCase);
        const spare = rowBudgetFor(sample.payload) - 200;
        const wide = toolCase.hourly ? 'hourly' : 'daily';
        const perRow = rowCost(sample.payload[wide]![0]!);
        const rows = { hourly: 1, daily: 1, [wide]: Math.floor(spare / perRow) };
        service[toolCase.method].mockResolvedValue(withLongNotice(envelope(toolCase, rows)));
        const { payload, structuredChars, contentChars } = await measure(toolCase);

        expect(structuredChars).toBeLessThanOrEqual(INLINE_CHARS);
        expect(contentChars).toBeLessThanOrEqual(INLINE_CHARS);
        expect(payload.truncated).toBe(true);
        expect(payload.record_count).toBe(stagedTotal(toolCase, rows));
      },
    );

    it.each(
      TOOLS.flatMap((toolCase) => [
        { ...toolCase, label: 'a canvas configured', withCanvas: true },
        { ...toolCase, label: 'no canvas', withCanvas: false },
      ]),
    )(
      '$tool.name returns whole a result larger than the canvas preview budget with $label',
      async ({ withCanvas, ...toolCase }) => {
        if (withCanvas) enableCanvas();
        const { payload } = await run(toolCase, MID);

        expect(payload.truncated).toBe(false);
        expect(payload.canvas_id).toBeUndefined();
        expect(payload.record_count).toBe(stagedTotal(toolCase, MID));
        if (toolCase.hourly) expect(payload.hourly).toHaveLength(MID.hourly);
        if (toolCase.daily) expect(payload.daily).toHaveLength(MID.daily);
        if (withCanvas) expect(canvas!.acquire).not.toHaveBeenCalled();
        expect(mockSpillover).not.toHaveBeenCalled();
        // The rows outweigh the canvas preview budget, so this row tells the two budgets apart.
        expect(cost(payload.hourly) + cost(payload.daily)).toBeGreaterThan(
          2 * CANVAS_PREVIEW_CHARS,
        );
      },
    );
  });

  describe('explicit inline staging (#114)', () => {
    const CURRENT_TOOLS = TOOLS.filter(
      (c) => c.method === 'getForecast' || c.method === 'getMarine' || c.method === 'getAirQuality',
    );

    const runWithExtra = async (
      toolCase: ToolCase,
      rows: { daily: number; hourly: number },
      extraInput: Record<string, unknown>,
      upstreamOverride?: Record<string, unknown>,
    ) => {
      service[toolCase.method].mockResolvedValue(upstreamOverride ?? envelope(toolCase, rows));
      const input = {
        ...toolCase.input,
        ...(toolCase.hourly && { hourly_variables: [...toolCase.hourly] }),
        ...(toolCase.daily && { daily_variables: [...toolCase.daily] }),
        ...extraInput,
      };
      const result = await runToolContract(toolCase.tool, input as never);
      expect(result.isError).toBeFalsy();
      return {
        payload: result.structuredContent as unknown as Payload,
        text: firstText(result.content),
        allText: result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n'),
      };
    };

    it.each(TOOLS)(
      '$tool.name stages inline rows on a fresh canvas when stage: true',
      async (toolCase) => {
        enableCanvas();
        const { payload, text, allText } = await runWithExtra(toolCase, UNDER, { stage: true });

        expect(payload.truncated).toBe(false);
        expect(payload.canvas_id).toBe('canvas-preview');
        expect(payload.table_name).toBe('spilled_preview');
        expect(payload.record_count).toBe(stagedTotal(toolCase, UNDER));
        if (toolCase.hourly) expect(payload.hourly).toHaveLength(UNDER.hourly);
        if (toolCase.daily) expect(payload.daily).toHaveLength(UNDER.daily);
        expect(canvas!.acquire).toHaveBeenCalledWith(undefined, expect.anything(), {
          signal: expect.any(AbortSignal),
        });
        expect(mockSpillover).toHaveBeenCalledTimes(1);
        expect(payload.notice).toContain('Staged');
        expect(payload.notice).toContain('canvas canvas-preview');
        expect(payload.notice).toContain('spilled_preview');
        expect(text).toContain('`canvas-preview`');
        expect(text).toContain('`spilled_preview`');
        expect(text).not.toContain('⚠️ Large result');
        expect(allText).toContain('openmeteo_dataframe_describe');
        expect(allText).toContain('openmeteo_dataframe_query');
      },
    );

    it.each(TOOLS)(
      '$tool.name stages inline rows onto a supplied valid canvas_id even without stage: true',
      async (toolCase) => {
        const acquire = vi.fn().mockResolvedValue({ canvasId: 'existCv001' });
        canvas = { acquire };
        const { payload, text } = await runWithExtra(toolCase, UNDER, { canvas_id: 'existCv001' });

        expect(payload.truncated).toBe(false);
        expect(payload.canvas_id).toBe('existCv001');
        expect(payload.table_name).toBe('spilled_preview');
        expect(acquire).toHaveBeenCalledWith('existCv001', expect.anything(), {
          signal: expect.any(AbortSignal),
        });
        expect(mockSpillover).toHaveBeenCalledTimes(1);
        expect(payload.notice).toContain('canvas existCv001');
        expect(text).toContain('`existCv001`');
        expect(text).not.toContain('⚠️ Large result');
      },
    );

    /** A registry that knows no canvas id and mints `freshCanv1` for a call without one. */
    const forgetfulCanvas = () => ({
      acquire: vi.fn((id: string | undefined) =>
        id === undefined
          ? Promise.resolve({ canvasId: 'freshCanv1' })
          : Promise.reject(
              new McpError(JsonRpcErrorCode.NotFound, 'Canvas not found or expired.', {
                reason: 'canvas_not_found',
              }),
            ),
      ),
    });

    it.each(
      TOOLS.flatMap((toolCase) =>
        [
          { size: 'inline', rows: UNDER, extra: { canvas_id: 'fakeCanv01' } },
          { size: 'inline', rows: UNDER, extra: { canvas_id: 'fakeCanv01', stage: true } },
          { size: 'spilled', rows: OVER, extra: { canvas_id: 'fakeCanv01' } },
        ].map((variant) => ({
          ...toolCase,
          ...variant,
          label: `${variant.size} result, ${Object.keys(variant.extra).join(' + ')}`,
        })),
      ),
    )(
      '$tool.name stages on a fresh canvas when canvas_id is unknown ($label, #137)',
      async ({ extra, rows, size, ...toolCase }) => {
        const registry = forgetfulCanvas();
        canvas = registry;

        const { payload, text, allText } = await runWithExtra(toolCase, rows, extra);

        expect(payload.truncated).toBe(size === 'spilled');
        expect(payload.canvas_id).toBe('freshCanv1');
        expect(payload.table_name).toBe('spilled_preview');
        expect(payload.record_count).toBe(stagedTotal(toolCase, rows));
        if (size === 'inline') {
          if (toolCase.hourly) expect(payload.hourly).toHaveLength(rows.hourly);
          if (toolCase.daily) expect(payload.daily).toHaveLength(rows.daily);
        }
        expect(registry.acquire.mock.calls.map(([id]) => id)).toEqual(['fakeCanv01', undefined]);
        expect(mockSpillover).toHaveBeenCalledTimes(1);
        expect(service[toolCase.method]).toHaveBeenCalledTimes(1);

        const lost = 'Canvas "fakeCanv01" was not found or has expired';
        expect(payload.notice).toContain(lost);
        expect(payload.notice).toContain('Tables staged on fakeCanv01 are not on it');
        expect(payload.notice).toContain('to table "spilled_preview" on canvas freshCanv1');
        expect(text).toContain('`freshCanv1`');
        expect(allText).toContain('fakeCanv01');
      },
    );

    it('says nothing about a lost canvas when the supplied one is live or none was supplied', async () => {
      enableCanvas();
      const historical = TOOLS.find((c) => c.method === 'getHistorical')!;
      for (const extra of [{ stage: true }, { canvas_id: 'existCv001' }]) {
        const { payload } = await runWithExtra(historical, UNDER, extra);
        expect(payload.notice).not.toContain('was not found or has expired');
      }
    });

    describe('an unknown canvas_id at the canvas cap (#137)', () => {
      const historical = TOOLS.find((c) => c.method === 'getHistorical')!;
      const capped = () => ({
        acquire: vi.fn((id: string | undefined) =>
          Promise.reject(
            id === undefined
              ? new McpError(JsonRpcErrorCode.RateLimited, 'Tenant has reached the canvas cap.', {
                  reason: 'canvas_capacity_exhausted',
                  retryable: true,
                  recovery: { hint: 'Pass a canvas_id you already hold instead of omitting it.' },
                })
              : new McpError(JsonRpcErrorCode.NotFound, 'Canvas not found or expired.', {
                  reason: 'canvas_not_found',
                }),
          ),
        ),
      });
      const call = async (rows: typeof UNDER | typeof OVER, extra: Record<string, unknown>) => {
        canvas = capped();
        service.getHistorical.mockResolvedValue(envelope(historical, rows));
        return await runToolContract(historical.tool, {
          ...historical.input,
          hourly_variables: ['temperature_2m'],
          daily_variables: ['temperature_2m_max'],
          ...extra,
        } as never);
      };

      it('still returns every row of an inline result, unstaged', async () => {
        const result = await call(UNDER, { canvas_id: 'fakeCanv01' });
        expect(result.isError).toBeFalsy();
        const payload = result.structuredContent as unknown as Payload;
        expect(payload.hourly).toHaveLength(UNDER.hourly);
        expect(payload.daily).toHaveLength(UNDER.daily);
        expect(payload.canvas_id).toBeUndefined();
        expect(payload.notice).toContain('fakeCanv01');
        expect(payload.notice).toContain('canvas limit');
        expect(payload.notice).not.toContain('staged on a new canvas');
      });

      it.each([
        { label: 'a spilled result', rows: OVER, extra: { canvas_id: 'fakeCanv01' } },
        { label: 'an inline result with no canvas_id', rows: UNDER, extra: { stage: true } },
      ])('fails $label with the capacity error', async ({ rows, extra }) => {
        const result = await call(rows, extra);
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: { data: { reason: 'canvas_capacity_exhausted' } },
        });
      });

      it('says the supplied canvas is gone when a spilled result fails on the cap', async () => {
        const result = await call(OVER, { canvas_id: 'fakeCanv01' });
        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.RateLimited,
            message: expect.stringContaining('Canvas "fakeCanv01" was not found or has expired'),
            data: { retryable: true, recovery: { hint: expect.stringContaining('still live') } },
          },
        });
        const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
        expect(text).toContain('Canvas "fakeCanv01" was not found or has expired');
        expect(text).toContain('narrow the request');
        // stdio has no authentication either, and never reclaims.
        expect(text).toContain('an HTTP server without authentication reclaims a canvas');

        const unnamed = await call(UNDER, { stage: true });
        expect(JSON.stringify(unnamed)).not.toContain('was not found or has expired');
      });
    });

    it('rethrows non-NotFound acquire errors on explicit inline staging', async () => {
      const acquire = vi
        .fn()
        .mockRejectedValue(
          new McpError(JsonRpcErrorCode.InternalError, 'DuckDB capacity reached.'),
        );
      canvas = { acquire };
      const historical = TOOLS.find((c) => c.method === 'getHistorical')!;
      service.getHistorical.mockResolvedValue(envelope(historical, UNDER));

      const result = await runToolContract(historical.tool, {
        ...historical.input,
        daily_variables: ['temperature_2m_max'],
        canvas_id: 'existCv001',
      } as never);

      expect(result.isError).toBe(true);
      expect(mockSpillover).not.toHaveBeenCalled();
    });

    it.each(TOOLS)(
      '$tool.name returns inline rows with a disabled-canvas notice when stage: true and CANVAS_PROVIDER_TYPE=none',
      async (toolCase) => {
        canvas = undefined;
        const { payload, allText } = await runWithExtra(toolCase, UNDER, { stage: true });

        expect(payload.truncated).toBe(false);
        expect(payload.canvas_id).toBeUndefined();
        expect(payload.table_name).toBeUndefined();
        if (toolCase.hourly) expect(payload.hourly).toHaveLength(UNDER.hourly);
        if (toolCase.daily) expect(payload.daily).toHaveLength(UNDER.daily);
        expect(payload.notice).toContain('CANVAS_PROVIDER_TYPE=none');
        expect(allText).toContain('CANVAS_PROVIDER_TYPE=none');
      },
    );

    it.each(CURRENT_TOOLS)(
      '$tool.name returns inline with a no-rows notice without acquiring canvas for current_variables-only + stage: true',
      async (toolCase) => {
        enableCanvas();
        const currentVar = toolCase.hourly![0]!;
        service[toolCase.method].mockResolvedValue({
          latitude: 47.6,
          longitude: -122.3,
          elevation: 59,
          utc_offset_seconds: 0,
          timezone: 'GMT',
          current_units: { time: 'iso8601', interval: 'seconds', [currentVar]: 'u' },
          current: { time: '2026-01-01T00:00', interval: 900, [currentVar]: 12.5 },
        });
        const result = await runToolContract(toolCase.tool, {
          ...toolCase.input,
          current_variables: [currentVar],
          stage: true,
        } as never);
        expect(result.isError).toBeFalsy();
        const payload = result.structuredContent as unknown as Payload;
        const allText = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');

        expect(payload.truncated).toBe(false);
        expect(payload.canvas_id).toBeUndefined();
        expect(payload.table_name).toBeUndefined();
        expect(canvas!.acquire).not.toHaveBeenCalled();
        expect(mockSpillover).not.toHaveBeenCalled();
        expect(payload.notice).toContain('Nothing was staged');
        expect(allText).toContain('Nothing was staged');
      },
    );
  });

  describe('full unit maps on extreme fan-outs (#121)', () => {
    it.each([
      ['DataCanvas enabled', true],
      ['CANVAS_PROVIDER_TYPE=none', false],
    ])(
      'openmeteo_get_ensemble preserves all 1,371 hourly_units with no omitted-units notice (%s)',
      async (_label, canvasEnabled) => {
        if (canvasEnabled) enableCanvas();
        const vars = [
          'temperature_2m',
          'precipitation',
          'wind_speed_10m',
          'wind_direction_10m',
          'relative_humidity_2m',
          'pressure_msl',
          'dew_point_2m',
          'cloud_cover',
          'weather_code',
          'surface_pressure',
          'apparent_temperature',
          'shortwave_radiation',
          'rain',
          'snowfall',
          'is_day',
          'wind_gusts_10m',
          'cloud_cover_low',
          'cloud_cover_mid',
          'cloud_cover_high',
          'direct_radiation',
        ];
        const columns: string[] = [];
        for (const v of vars) {
          columns.push(`${v}_ecmwf_ifs025_ensemble`);
          for (let m = 1; m <= 50; m++) {
            columns.push(`${v}_member${String(m).padStart(2, '0')}_ecmwf_ifs025_ensemble`);
          }
          columns.push(`${v}_gem_global_ensemble`);
          for (let m = 1; m <= 20; m++) {
            columns.push(`${v}_member${String(m).padStart(2, '0')}_gem_global_ensemble`);
          }
        }
        // 20 * (51 + 21) = 1,440 columns — trim to exact 1,370 variable cols + time = 1,371 like #121
        const exactCols = columns.slice(0, 1370);
        // Ensure direct_radiation_gem_global_ensemble sits at the tail so trimming would have dropped it
        const target = 'direct_radiation_gem_global_ensemble';
        if (!exactCols.includes(target)) exactCols[exactCols.length - 1] = target;
        const times = hourlyTimes(24);
        const hourlyUnits: UnitsMap = {
          time: 'iso8601',
          ...Object.fromEntries(exactCols.map((c) => [c, c === target ? 'W/m²' : '°C'])),
        };
        const hourlyBlock = {
          time: times,
          ...Object.fromEntries(exactCols.map((c) => [c, times.map(() => 0)])),
        };
        service.getEnsemble.mockResolvedValue({
          latitude: 47.61,
          longitude: -122.33,
          elevation: 59,
          utc_offset_seconds: 0,
          timezone: 'GMT',
          hourly_units: hourlyUnits,
          hourly: hourlyBlock,
        });

        const result = await runToolContract(definitions.openmeteoGetEnsembleTool, {
          latitude: 47.61,
          longitude: -122.33,
          forecast_days: 1,
          hourly_variables: vars,
          models: ['ecmwf_ifs025_ensemble', 'gem_global_ensemble'],
        } as never);
        expect(result.isError).toBeFalsy();
        const payload = result.structuredContent as unknown as Payload;
        const allText = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');

        expect(Object.keys(payload.hourly_units ?? {})).toHaveLength(1371);
        expect(payload.hourly_units?.[target]).toBe('W/m²');
        expect(allText).toContain(`${target}: W/m²`);
        expect(payload.notice ?? '').not.toContain('unit entries were omitted');
        expect(allText).not.toContain('unit entries were omitted');
        expect(payload.truncated).toBe(true);
      },
    );
  });

  describe('leading-null preview-skip disclosure on truncated staged previews (#132)', () => {
    const blockWithLeadingNulls = (
      time: string[],
      variables: readonly string[],
      leadingNulls: number,
    ) => ({
      time,
      ...Object.fromEntries(
        variables.map((name) => [name, time.map((_, i) => (i < leadingNulls ? null : 12.5))]),
      ),
    });

    it.each(TOOLS)(
      '$tool.name discloses a single skipped leading all-null row on both surfaces',
      async (toolCase) => {
        enableCanvas();
        const isHourlyOnly = Boolean(toolCase.hourly && !toolCase.daily);
        const env = {
          latitude: 47.6,
          longitude: -122.3,
          elevation: 59,
          utc_offset_seconds: 0,
          timezone: 'GMT',
          ...(toolCase.hourly && {
            hourly_units: units(toolCase.hourly),
            hourly: blockWithLeadingNulls(
              hourlyTimes(OVER.hourly),
              toolCase.hourly,
              isHourlyOnly ? 1 : 0,
            ),
          }),
          ...(toolCase.daily && {
            daily_units: units(toolCase.daily),
            daily: blockWithLeadingNulls(dailyDates(OVER.daily), toolCase.daily, 1),
          }),
        };
        service[toolCase.method].mockResolvedValue(env);

        const result = await runToolContract(toolCase.tool, {
          ...toolCase.input,
          ...(toolCase.hourly && { hourly_variables: [...toolCase.hourly] }),
          ...(toolCase.daily && { daily_variables: [...toolCase.daily] }),
        } as never);
        expect(result.isError).toBeFalsy();
        const payload = result.structuredContent as unknown as Payload;
        const allText = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');

        const expected = isHourlyOnly
          ? 'The hourly preview starts at 2026-01-01T01:00+00:00, the first row with model data; the 1 row before it has none and is on the canvas.'
          : 'The daily preview starts at 2026-01-02, the first row with model data; the 1 row before it has none and is on the canvas.';
        expect(payload.truncated).toBe(true);
        expect(payload.notice).toContain(expected);
        expect(allText).toContain(expected);
      },
    );

    it('discloses both cadences with plural grammar when hourly and daily each skip multiple leading all-null rows', async () => {
      enableCanvas();
      const forecast = TWO_CADENCE.find((c) => c.method === 'getForecast')!;
      service.getForecast.mockResolvedValue({
        latitude: 47.6,
        longitude: -122.3,
        elevation: 59,
        utc_offset_seconds: 0,
        timezone: 'GMT',
        hourly_units: units(forecast.hourly!),
        hourly: blockWithLeadingNulls(hourlyTimes(OVER.hourly), forecast.hourly!, 3),
        daily_units: units(forecast.daily!),
        daily: blockWithLeadingNulls(dailyDates(OVER.daily), forecast.daily!, 2),
      });

      const result = await runToolContract(forecast.tool, {
        ...forecast.input,
        hourly_variables: [...forecast.hourly!],
        daily_variables: [...forecast.daily!],
      } as never);
      expect(result.isError).toBeFalsy();
      const payload = result.structuredContent as unknown as Payload;
      const allText = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');

      const hourlySentence =
        'The hourly preview starts at 2026-01-01T03:00+00:00, the first row with model data; the 3 rows before it have none and are on the canvas.';
      const dailySentence =
        'The daily preview starts at 2026-01-03, the first row with model data; the 2 rows before it have none and are on the canvas.';
      expect(payload.notice).toContain(hourlySentence);
      expect(payload.notice).toContain(dailySentence);
      expect(allText).toContain(hourlySentence);
      expect(allText).toContain(dailySentence);
    });

    it('stays silent when row 0 has data, when all rows are null, or when staged inline (truncated: false)', async () => {
      enableCanvas();
      const historical = TWO_CADENCE.find((c) => c.method === 'getHistorical')!;

      // Case 1: row 0 has data (spilled)
      const normal = await run(historical, OVER);
      expect(normal.payload.notice ?? '').not.toContain('preview starts at');

      // Case 2: all rows null (spilled)
      service.getHistorical.mockResolvedValue({
        latitude: 47.6,
        longitude: -122.3,
        elevation: 59,
        utc_offset_seconds: 0,
        timezone: 'GMT',
        daily_units: units(historical.daily!),
        daily: blockWithLeadingNulls(dailyDates(OVER.daily), historical.daily!, OVER.daily),
      });
      const allNullRes = await runToolContract(historical.tool, {
        ...historical.input,
        daily_variables: [...historical.daily!],
      } as never);
      const allNullPayload = allNullRes.structuredContent as unknown as Payload;
      expect(allNullPayload.truncated).toBe(true);
      expect(allNullPayload.notice ?? '').not.toContain('preview starts at');

      // Case 3: inline-staged (#114, truncated: false) with leading null row — nothing skipped
      service.getHistorical.mockResolvedValue({
        latitude: 47.6,
        longitude: -122.3,
        elevation: 59,
        utc_offset_seconds: 0,
        timezone: 'GMT',
        daily_units: units(historical.daily!),
        daily: blockWithLeadingNulls(dailyDates(5), historical.daily!, 1),
      });
      const inlineStagedRes = await runToolContract(historical.tool, {
        ...historical.input,
        daily_variables: [...historical.daily!],
        stage: true,
      } as never);
      const inlineStagedPayload = inlineStagedRes.structuredContent as unknown as Payload;
      expect(inlineStagedPayload.truncated).toBe(false);
      expect(inlineStagedPayload.canvas_id).toBe('canvas-preview');
      expect(inlineStagedPayload.notice ?? '').not.toContain('preview starts at');
    });
  });
});

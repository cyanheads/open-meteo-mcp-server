/**
 * @fileoverview Shared DataCanvas spill helpers for the spill-capable weather tools
 * (openmeteo_get_forecast, openmeteo_get_historical, openmeteo_get_marine,
 * openmeteo_get_air_quality, openmeteo_get_ensemble, openmeteo_get_flood,
 * openmeteo_get_climate). Owns the one inline ceiling every spill decision is measured
 * against, the accounting that keeps a whole response inside it, the column schema
 * handed to `spillover()`, and the canvas-less fallback those tools take when
 * DataCanvas is disabled.
 * @module mcp-server/tools/spill-utils
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import {
  type CanvasInstance,
  type ColumnSchema,
  type DataCanvas,
  inferSchemaFromRows,
  type RegisterTableResult,
  spillover,
} from '@cyanheads/mcp-ts-core/canvas';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import type { TimeRecord, UnitsMap } from '@/services/open-meteo/types.js';
import type { NoticeComposer } from './response-notice.js';

/**
 * Ceiling for one complete inline surface, in characters.
 *
 * It bounds the whole response, not its rows: the serialized `structuredContent` and
 * the rendered `content[0].text` are each held to this number, unit maps, scalar
 * metadata, and `format()`'s own header and notice text included. Rows get whatever
 * is left after the rest is accounted for — see {@link inlineBudget}.
 *
 * The two surfaces carry the same data in different currencies, so a row is charged
 * the larger of its two costs (see {@link recordCost}) rather than its JSON length
 * alone. That is what keeps a response honest on `content[]` clients as well as
 * `structuredContent` ones.
 *
 * Two documented exceptions: a single record wider than the whole budget is still
 * returned, because a response carrying no data at all is worse than one that overshoots
 * (see {@link boundedPreview}); and unit maps are always returned whole, because DuckDB
 * staged schemas carry SQL types only and never physical units — an extreme ensemble
 * fan-out whose unit maps alone crowd the ceiling still spills and keeps every unit.
 */
export const INLINE_CHARS = 80_000;

/**
 * Characters reserved for everything in a response that is neither a preview row, a unit
 * map, nor a caller-sized fixed payload: the scalar fields (coordinates, elevation,
 * timezone, `record_count`, `model`/`models`, `member_count`, `date_range`, `canvas_id`,
 * `table_name`, `truncated`), the composed `notice`, and `format()`'s own header lines,
 * spill pointer or no-canvas line, section headings, and attribution footer.
 *
 * Sized against the widest of those: a climate response echoing seven model names,
 * plus a notice carrying a coverage gap, preview-skip disclosure, and the canvas pointer
 * together, plus the longest of the two spill notices ({@link noCanvasNotice}).
 *
 * It covers only what the caller cannot make bigger. A `current` block scales with
 * `current_variables` — 65 of them measured 3,927 characters, more than this whole
 * reserve — so it is charged separately, as {@link inlineBudget}'s `fixed` argument.
 */
const RESPONSE_SCAFFOLD_CHARS = 3_500;

/**
 * Minimum row budget a response receives regardless of how wide its unit maps are.
 *
 * Only extreme fan-out shapes hit this floor — an ensemble request pairing dozens of
 * variables with multi-model 51-member fan-outs publishes a unit entry per member per
 * variable, so the maps alone can exceed the remaining ceiling. Flooring `rowBudget`
 * here keeps {@link CANVAS_PREVIEW_CHARS} bounded at or below every response's
 * `rowBudget` while leaving unit maps whole and unrecoverable physical units intact.
 */
const MIN_ROW_CHARS = 8_000;

/**
 * Row budget for the preview a spilled response carries beside its canvas pointer, in the
 * currency {@link INLINE_CHARS} is expressed in.
 *
 * With every row staged on the canvas, the preview's job is to show the column set and the
 * leading rows; the rest is read with SQL, so the caller should not spend the whole row
 * budget on rows it will query anyway. It is the {@link MIN_ROW_CHARS} floor every response
 * is already guaranteed, so it never exceeds the `rowBudget` that ruled the result oversized
 * — and that `rowBudget` alone still decides fit versus spill. The canvas-less branch keeps
 * the whole `rowBudget`, because there the preview is everything the caller receives. A row
 * wider than its share still comes back whole, one per cadence (see {@link boundedPreview}).
 */
export const CANVAS_PREVIEW_CHARS = MIN_ROW_CHARS;

/**
 * What one record costs against {@link INLINE_CHARS}, on whichever surface renders it
 * larger.
 *
 * `structuredContent` carries the record as JSON inside an array, so it costs
 * `JSON.stringify(record).length` plus the one comma joining it to its neighbour —
 * the row-boundary byte a rows-only budget never counted, and the whole of the
 * overshoot on a several-hundred-row preview.
 *
 * `content[0].text` carries the same record through `formatRecord`, which spends
 * `k: v` and ` | ` per field where JSON spends `"k":v` and `,` — one character more
 * per field, against seven fewer for the timestamp it promotes to a leading label.
 * Charging a full character per field (`time` included) covers that difference for
 * any record and keeps the accounting to two cheap reads.
 */
function recordCost(record: Record<string, unknown>): number {
  return JSON.stringify(record).length + Object.keys(record).length + 1;
}

/** Combined cost of `records`, in the same measure {@link INLINE_CHARS} is expressed in. */
function totalCost(records: readonly Record<string, unknown>[]): number {
  let chars = 0;
  for (const record of records) chars += recordCost(record);
  return chars;
}

/**
 * The unit maps a response carries inline and the characters its preview rows have left.
 *
 * @typeParam T - The unit-map tuple handed in, preserved position for position.
 */
export interface InlineBudget<T> {
  /** Characters left for preview rows once the maps and the scaffold are accounted for. */
  readonly rowBudget: number;
  /** The maps passed in, always returned whole and untouched, in the order passed. */
  readonly units: T;
}

/** Serialized cost of a unit map, or 0 when absent. */
const unitsCost = (units: UnitsMap | undefined): number =>
  units ? JSON.stringify(units).length : 0;

/**
 * Divide {@link INLINE_CHARS} between a response's fixed payload, its unit maps, and its
 * preview rows.
 *
 * Unit maps are always returned whole: they come from the upstream envelope and are
 * never written into the DuckDB canvas schema, so `openmeteo_dataframe_describe` reports
 * a column's SQL type and not its physical unit. Dropping unit entries would lose
 * unrecoverable metadata even when the full dataset is staged, while any fan-out wide
 * enough to crowd the ceiling already spills on row 0 anyway. `rowBudget` floors at
 * {@link MIN_ROW_CHARS} so normal shapes keep the exact remaining ceiling and extreme
 * fan-outs still spill reliably.
 *
 * @param fixed - A payload the response carries whole, charged in full before anything
 * is divided: the `current` block on the forecast, marine, and air-quality tools, which is one
 * record wide enough to matter and has neither a preview to bound nor a canvas to spill
 * to. `undefined` on a response that carries none.
 */
export function inlineBudget<T extends readonly (UnitsMap | undefined)[]>(
  fixed: Record<string, unknown> | undefined,
  ...unitMaps: T
): InlineBudget<{ [K in keyof T]: UnitsMap | undefined }> {
  const fixedCost = fixed ? JSON.stringify(fixed).length : 0;
  const total = unitMaps.reduce<number>((chars, units) => chars + unitsCost(units), 0);
  return {
    units: unitMaps as unknown as { [K in keyof T]: UnitsMap | undefined },
    rowBudget: Math.max(MIN_ROW_CHARS, INLINE_CHARS - RESPONSE_SCAFFOLD_CHARS - fixedCost - total),
  };
}

/**
 * True when `records` cost more than `budget` — the one call that decides a spill.
 *
 * Spill eligibility is payload size, never row count: a wide result overflows at any
 * count (returning hundreds of KB inline with no retrieval path), while a narrow
 * result over a count gate would burn a per-tenant canvas slot on a response that fits.
 *
 * It is also the sole decision-maker: {@link stageSpill} tells `spillover()` to stage
 * rather than asking it, for the reason recorded there.
 *
 * Short-circuits once the budget is passed, so measuring a huge result costs no more
 * than measuring a borderline one.
 *
 * @param budget - The `rowBudget` from {@link inlineBudget} for this response.
 */
export function exceedsInlineBudget(records: readonly TimeRecord[], budget: number): boolean {
  let chars = 0;
  for (const record of records) {
    chars += recordCost(record);
    if (chars > budget) return true;
  }
  return false;
}

/**
 * Derive the canvas column schema for a spill from the complete staged record set.
 *
 * Handed to `spillover()` so it never falls back to inferring from its own preview
 * buffer, which samples only `previewChars` worth of leading rows. That window is the
 * root of two defects: a long leading run of all-null rows (the placeholder rows an
 * ensemble `past_days` response opens with, which the models don't hindcast) leaves
 * every column with no non-null evidence and types them all VARCHAR; and because
 * hourly records are concatenated ahead of daily ones, a large hourly pull exhausts
 * the window before a daily row is ever sampled, so daily-only columns never enter
 * the schema — and a column absent from the schema is never created on the table.
 *
 * Typing from every observed value — rather than the first non-null one, or an
 * assumption that weather columns are numeric — is what keeps this correct.
 * `precipitation` arrives as `[0, 0.5, 0]`: its leading `0` alone would type the
 * column integer, and the appender coerces to BIGINT through `Math.trunc`, silently
 * flattening every fractional reading to zero. `sunrise`/`sunset` are ISO 8601
 * strings, not numbers. Unioning the observed types per column widens mixed
 * integer/double to DOUBLE and leaves genuine strings VARCHAR.
 *
 * Rows may be ragged: the appender walks the schema's columns and treats a key
 * missing from a row exactly like an explicit null, so one union schema covers
 * concatenated hourly + daily records in a single table. Callers separate the two
 * cadences by timestamp shape — hourly is `YYYY-MM-DDTHH:MM±HH:MM`, daily is `YYYY-MM-DD`.
 *
 * @throws {McpError} ValidationError when `records` is empty — callers only reach a
 * spill once the budget above is exceeded, which implies at least one record.
 */
export function deriveSpillSchema(records: readonly TimeRecord[]): ColumnSchema[] {
  return inferSchemaFromRows(records);
}

/**
 * The `previewChars` handed to `spillover()`: the minimum the helper accepts, which
 * makes it stage a table for any non-empty source.
 *
 * The decision was already made by {@link exceedsInlineBudget}, in a currency that
 * covers both inline surfaces; `spillover()` only knows JSON length, so re-asking it
 * reopens the gap between the two. The preview it buffers under this value is empty
 * and unused — every tool selects its own through {@link boundedPreview} or
 * {@link boundedPreviewByCadence}, which is also what keeps both cadences in the
 * preview, against {@link CANVAS_PREVIEW_CHARS} here and the whole row budget on the
 * canvas-less path.
 */
const SPILL_ALWAYS = 1;

/**
 * Register the complete record set on `canvas` and return the table handle.
 *
 * The one call shape all seven tools make. Callers reach it only after
 * {@link exceedsInlineBudget} ruled the records oversized, so the table is always
 * registered — the inline preview is selected separately and the staged table holds
 * every row, in chronological source order.
 */
export async function stageSpill(
  canvas: CanvasInstance,
  records: readonly TimeRecord[],
  signal?: AbortSignal,
): Promise<RegisterTableResult> {
  const result = await spillover({
    canvas,
    source: records,
    schema: deriveSpillSchema(records),
    previewChars: SPILL_ALWAYS,
    ...(signal !== undefined && { signal }),
  });
  if (!result.spilled) {
    throw new Error(
      'spillover() declined to stage a record set already ruled oversized — previewChars is 1, so this is unreachable for a non-empty source.',
    );
  }
  return result.handle;
}

/** True when a record carries a non-null value in any column other than `time`. */
function hasNonNullValue(record: Record<string, unknown>): boolean {
  for (const [key, value] of Object.entries(record)) {
    if (key !== 'time' && value != null) return true;
  }
  return false;
}

/**
 * Rows that fit `budget`, starting at the first record carrying data.
 * Always at least one row when `records` is non-empty.
 *
 * The canvas-less half of the spill decision, and the canvas half too: both paths take
 * their preview from here, under different budgets. With `CANVAS_PROVIDER_TYPE=none`,
 * `getCanvas()` returns undefined and the tools would otherwise fall through
 * an exceeded budget to an unbounded inline return carrying `truncated: false` — the
 * field a client reads to decide whether anything is missing. That path passes the whole
 * `rowBudget`, since its preview is all the caller receives. The canvas path passes
 * {@link CANVAS_PREVIEW_CHARS}, since the canvas holds the remainder, which
 * {@link canvasPointerNotice} names and {@link noCanvasNotice} explains the absence of.
 *
 * The leading all-null run is skipped because the preview is all the caller sees of
 * the rows themselves. Three real response shapes open with one: an ensemble
 * `past_days` response leads with placeholder rows the models don't hindcast; the
 * forecast API serves fewer past days than `past_days: 92` allows, so the unserved
 * head comes back null; and a GloFAS reanalysis range that starts before GloFAS
 * discharge begins (1997-01-01) is null until it does. A chronological head would spend
 * the whole budget inside that run and return a response with no data at all. When
 * every row is null the head is returned as-is — that is the honest answer, not an
 * empty array.
 *
 * Charges {@link recordCost} per row and stops on the row that would cross the budget,
 * so the rows fit both inline surfaces rather than only the JSON one.
 *
 * @param budget - Character ceiling for the returned rows: the `rowBudget` from
 * {@link inlineBudget} with no canvas, {@link CANVAS_PREVIEW_CHARS} with one, or the
 * share of either {@link boundedPreviewByCadence} passes when the response carries both
 * cadences.
 */
export function boundedPreview<T extends Record<string, unknown>>(
  records: readonly T[],
  budget: number,
): T[] {
  const firstUseful = records.findIndex(hasNonNullValue);
  const rows: T[] = [];
  let chars = 0;
  for (const row of records.slice(Math.max(firstUseful, 0))) {
    chars += recordCost(row);
    if (chars > budget && rows.length > 0) break;
    rows.push(row);
  }
  return rows;
}

/**
 * A preview per cadence, the two together fitting `budget`.
 *
 * Every two-cadence tool takes its preview from here, on the canvas branch and the
 * canvas-less one alike. Two shapes it replaces, both of which leave `daily` empty on a
 * wide hourly window: one preview over the concatenated `[...hourly, ...daily]` array —
 * hourly records lead, so the budget is spent before the first daily row — and
 * splitting `spillover()`'s `previewRows` back apart afterwards, which is that same
 * concatenated head one step later. Bounding each cadence separately is what keeps both
 * surfaces populated — and it gives each its own leading-all-null skip (see
 * {@link boundedPreview}) rather than only the hourly head's.
 *
 * It is also the one place the combined row ceiling is set. Calling
 * {@link boundedPreview} once per cadence instead measures each against the whole
 * budget, so a two-cadence response carries roughly twice what a single-cadence one
 * does: the widest ensemble shape — a 64-member model suffixing every variable per
 * member, 193 columns — measured 157,527 characters that way against 78,999 here, and
 * the halved budget still leaves 7 hourly and 6 daily rows rather than starving either.
 *
 * How the budget divides: each cadence is guaranteed half, and a cadence that needs
 * less releases the rest to the other. Daily takes its half first, hourly then takes
 * everything daily left, and daily is re-taken against whatever hourly left in turn —
 * floored at its first pass, which is what holds the guarantee when hourly overshoots
 * on a single oversized row. A fixed half each would cut a single-cadence response to
 * half the rows it returns today; a first-come split would starve whichever cadence
 * came second. Daily leads because it is the cheap one — a 92-day marine window serves
 * 2,400 hourly rows against 100 daily, so daily takes about an eighth of the budget and
 * never reaches its half: measured against that response, hourly goes from 343 rows to
 * 301 and daily from 0 to all 100.
 *
 * The pair overshoots by at most one row per cadence, exactly as a single
 * {@link boundedPreview} does: each cadence keeps its first row even when that row alone
 * crosses the budget, so `daily` is non-empty whenever daily records exist.
 *
 * A cadence passed as `undefined` was never requested, and comes back `undefined` rather
 * than as an empty array: the two say different things, and the tools' output schemas
 * promise the key is absent when its `_variables` field was not supplied. An empty array
 * still means requested-but-served-nothing, and is preserved as one.
 */
export function boundedPreviewByCadence<T extends Record<string, unknown>>(
  hourly: readonly T[] | undefined,
  daily: readonly T[] | undefined,
  budget: number,
): { daily: T[] | undefined; hourly: T[] | undefined } {
  const dailyFloor = totalCost(boundedPreview(daily ?? [], budget / 2));
  const hourlyRows = boundedPreview(hourly ?? [], budget - dailyFloor);
  const dailyBudget = Math.max(dailyFloor, budget - totalCost(hourlyRows));
  return {
    hourly: hourly === undefined ? undefined : hourlyRows,
    daily: daily === undefined ? undefined : boundedPreview(daily, dailyBudget),
  };
}

/**
 * The canvas pointer, for the response payload — names both tools an agent needs to
 * reach the staged rows, `describe` first.
 *
 * `describe` leads because the staged table name is generated (`spilled_<hex>`) and its
 * columns vary per request — per-member `_memberNN` suffixes, per-model suffixes, a
 * union of the hourly and daily column sets — so there is no valid SQL to write until
 * the schema has been read.
 */
export function canvasPointerNotice(rowCount: number, tableName: string, canvasId: string): string {
  return (
    `Staged ${rowCount} rows to table "${tableName}" on canvas ${canvasId} — use ` +
    'openmeteo_dataframe_describe to inspect columns, then openmeteo_dataframe_query to ' +
    'analyze the full set with SQL.'
  );
}

/**
 * The same pointer for `format()`, so `content[]` names both tools too.
 *
 * Omits the `⚠️ Large result —` prefix when `truncated` is `false` (an inline-sized
 * result staged explicitly via `stage: true` or `canvas_id`).
 */
export function canvasPointerLine(canvasId: string, tableName: string, truncated = true): string {
  const lead = truncated
    ? `⚠️ Large result — full data staged on canvas \`${canvasId}\`, table \`${tableName}\`.`
    : `Full data staged on canvas \`${canvasId}\`, table \`${tableName}\`.`;
  return (
    `${lead} Inspect columns with openmeteo_dataframe_describe, then query with SQL via ` +
    'openmeteo_dataframe_query.'
  );
}

/**
 * Per-cadence sentence for a truncated staged preview that skipped one or more leading
 * all-null rows, or `undefined` when the first row carries data or all rows are null.
 */
function cadencePreviewSkipSentence(
  cadence: 'hourly' | 'daily',
  records: readonly TimeRecord[] | undefined,
): string | undefined {
  if (!records || records.length === 0) return undefined;
  const skipped = records.findIndex(hasNonNullValue);
  if (skipped <= 0) return undefined;
  const firstTime = String(records[skipped]?.time ?? '');
  const skippedText =
    skipped === 1 ? '1 row before it is null and is' : `${skipped} rows before it are null and are`;
  return `The ${cadence} preview starts at ${firstTime}, the first row with data; the ${skippedText} on the canvas.`;
}

/**
 * Disclosure for a **truncated** staged preview (`truncated: true`) when
 * {@link boundedPreview} / {@link boundedPreviewByCadence} skipped one or more leading
 * all-null rows. Emits one sentence per affected cadence (hourly then daily), or
 * `undefined` when every requested cadence either opens with data or is all-null.
 *
 * Call ONLY on the truncated canvas-staged branch — never on an inline-staged response
 * (`truncated: false`, where all rows are returned whole) and never on the canvas-less
 * branch (where {@link noCanvasNotice} already covers preview selection and there is no
 * canvas).
 */
export function stagedPreviewSkipNotice(cadences: {
  readonly daily?: readonly TimeRecord[] | undefined;
  readonly hourly?: readonly TimeRecord[] | undefined;
}): string | undefined {
  const parts = [
    cadencePreviewSkipSentence('hourly', cadences.hourly),
    cadencePreviewSkipSentence('daily', cadences.daily),
  ].filter((part) => part !== undefined);
  return parts.length > 0 ? parts.join(' ') : undefined;
}

/** Handle returned when an inline-sized response is explicitly staged on a DataCanvas. */
export interface InlineStagedHandle {
  readonly canvasId: string;
  readonly rowCount: number;
  readonly tableName: string;
}

/**
 * Stage an inline-sized record set on a DataCanvas when the caller explicitly requested
 * it (`stage: true` or a supplied `canvas_id`), returning the staged handle and adding
 * the appropriate notice. Returns `undefined` without touching the canvas when neither
 * `stage` nor `canvasId` was requested.
 *
 * On inline explicit staging, three non-fatal conditions return `undefined` with a
 * notice so the caller still receives all inline rows (`truncated: false`):
 *   - `records` is empty (e.g. a `current_variables`-only call — never calls `acquire`
 *     or `stageSpill`, which would throw on an empty schema);
 *   - DataCanvas is disabled (`CANVAS_PROVIDER_TYPE=none`, `canvas === undefined`);
 *   - An explicit `canvasId` is unknown or expired (`McpError` with
 *     `JsonRpcErrorCode.NotFound`), even when `stage: true` was also set — non-NotFound
 *     errors (cancellation, capacity, DB failures) propagate untouched.
 */
export async function stageInlineIfRequested(options: {
  readonly cadenceLabel?: string;
  readonly canvas: DataCanvas | undefined;
  readonly canvasId: string | undefined;
  readonly ctx: Context;
  readonly notice: NoticeComposer;
  readonly records: readonly TimeRecord[];
  readonly stage: boolean;
}): Promise<InlineStagedHandle | undefined> {
  if (!options.stage && options.canvasId === undefined) return undefined;

  if (options.records.length === 0) {
    const label = options.cadenceLabel ?? 'hourly or daily';
    options.notice.add(
      `Nothing was staged on the canvas because this response has no ${label} rows.`,
    );
    return undefined;
  }

  if (!options.canvas) {
    options.notice.add(
      'Nothing was staged because DataCanvas is disabled on this server (CANVAS_PROVIDER_TYPE=none). All rows are returned inline; set CANVAS_PROVIDER_TYPE=duckdb and restart to enable DataCanvas.',
    );
    return undefined;
  }

  let instance: CanvasInstance;
  try {
    instance = await options.canvas.acquire(options.canvasId, options.ctx);
  } catch (err) {
    if (
      options.canvasId !== undefined &&
      err instanceof McpError &&
      err.code === JsonRpcErrorCode.NotFound
    ) {
      options.notice.add(
        `Canvas "${options.canvasId}" was not found or has expired (24 h sliding TTL), so nothing was staged; all rows are returned inline. Re-run with stage: true and without canvas_id to stage on a fresh canvas.`,
      );
      return undefined;
    }
    throw err;
  }

  const handle = await stageSpill(instance, options.records, options.ctx.signal);
  options.notice.add(canvasPointerNotice(handle.rowCount, handle.tableName, instance.canvasId));
  return {
    canvasId: instance.canvasId,
    tableName: handle.tableName,
    rowCount: handle.rowCount,
  };
}

/**
 * `notice` disclosure for a preview bounded by {@link boundedPreview} with no canvas
 * behind it — states why the response carries no `canvas_id`, how the preview was
 * selected, and both ways to reach the rows it omits. The framework renders `notice` as
 * a `content[]` trailer too, so `format()` carries {@link noCanvasLine} instead of a
 * second copy.
 *
 * @param narrowing - The tool's own inputs that shrink the payload, e.g.
 * `'a shorter start_date–end_date range, or fewer daily_variables'`. Named per tool
 * because the levers differ: only some take `models`, and only some take a date range.
 */
export function noCanvasNotice(narrowing: string): string {
  return (
    '⚠️ Large result — this is a bounded preview, and the remaining rows are not in this response. ' +
    'There is no canvas_id because DataCanvas is disabled on this server (CANVAS_PROVIDER_TYPE=none). ' +
    'The preview starts at the first row carrying data, so any leading all-null rows are omitted. ' +
    `To reach the full dataset, set CANVAS_PROVIDER_TYPE=duckdb and re-run, or narrow the request: ${narrowing}.`
  );
}

/**
 * The short `format()` pointer for the same canvas-less preview, the counterpart to
 * {@link canvasPointerLine}: the full {@link noCanvasNotice} already reaches `content[]`
 * once, through the notice trailer.
 */
export function noCanvasLine(narrowing: string): string {
  return (
    '⚠️ Large result — bounded preview only; no canvas_id (DataCanvas disabled). ' +
    `Narrow the request to see the rest: ${narrowing}.`
  );
}

/**
 * `narrowing` with "fewer models" appended when the call compared several. Fewer models
 * is a lever only then — each one adds a full set of suffixed columns — so a call that
 * sent none or one is never told to drop one.
 */
export function narrowingWithModels(
  narrowing: string,
  models: readonly string[] | undefined,
): string {
  return models && models.length > 1 ? `${narrowing}, or fewer models` : narrowing;
}

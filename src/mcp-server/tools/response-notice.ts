/**
 * @fileoverview One `notice` per response, and the coverage analysis that feeds it.
 *
 * `ctx.enrich.notice()` writes a single `notice` key and is last-write-wins, so the
 * things a weather response can need to say — a requested variable came back with the
 * unit `"undefined"`, a recognized variable has no data at this location or in this
 * window, and the full row set was staged on a canvas — cannot each call it.
 * {@link composeNotice} collects the parts and writes the whole string every time one
 * arrives, so no source silently drops another and no handler has to remember an emit
 * step before each of its return paths.
 *
 * The coverage analysis here — over a series ({@link findCoverageGaps}) or a single
 * `current` instant ({@link findCurrentGaps}) — is the counterpart to two neighbours it
 * is deliberately not:
 *   - `undefinedUnitColumns` in `variable-cadence.ts` catches a name the endpoint
 *     parsed but does not serve, which it reports by setting the unit to the literal
 *     string `"undefined"`. Coverage gaps carry real units (`μg/m³`, `°C`) and only
 *     the values are null, so that check never fires on them — and the columns it
 *     does catch are excluded here rather than reported twice.
 *   - `coverageGapError` in `open-meteo-service.ts` rejects an out-of-domain
 *     *coordinate* for a regional model before a response exists. This runs on a
 *     successful HTTP 200 whose values are null anyway: a requested *time window* that
 *     predates a dataset's archive or exceeds a model's forecast horizon, or a
 *     *location* the dataset carries nothing for — pollen outside Europe, waves at a
 *     land point.
 *
 * It also attributes the columns of a multi-model forecast, archive, climate, or marine response
 * — and of an ensemble one, whose member columns {@link byEnsembleVariable} groups under their model —
 * to the models that produced them (`model-columns.ts`), which is how a model upstream
 * silently dropped ({@link describeDroppedModels}), a model that does not serve a
 * variable ({@link describeModelUnserved}), and a model that returned nothing for a
 * variable another selected model served ({@link findCoverageGaps}) get named.
 *
 * {@link describeNullValues} runs the whole analysis for a tool that takes `models`, and
 * puts the nulls of a model Open-Meteo has discontinued on that (`discontinued-models.ts`).
 * A null `moonrise` or `moonset` is no gap at all and never enters it: `moon-events.ts` says
 * what those mean. Nor does an `evapotranspiration` value withheld for its sign, which
 * `evapotranspiration.ts` counts and explains.
 *
 * {@link describeInstantOffsets} says what offset-suffixed timestamps cannot: which daily
 * aggregates upstream bounded at the request-time offset rather than local midnight, or
 * that every time is at that offset because this server cannot resolve the zone or its
 * zone data disagrees with Open-Meteo's. {@link describePolarDays} says which dates' sunrise
 * and sunset are day boundaries Open-Meteo filled in rather than events.
 *
 * {@link renderNotice} is how the composed notice reaches `content[]`: every weather tool
 * and `openmeteo_search_locations` set it as their `enrichmentTrailer.notice.render`.
 *
 * @module mcp-server/tools/response-notice
 */

import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { hasPreviousDaySuffix } from '@/services/open-meteo/previous-runs.js';
import type { ColumnarBlock, UnitsMap } from '@/services/open-meteo/types.js';
import { isAstronomicalColumn } from './astronomical-columns.js';
import { describeDatesByModel } from './date-runs.js';
import {
  type DatedBlocks,
  type DiscontinuedInRequest,
  type DiscontinuedNulls,
  discontinuedNulls,
  discontinuedSentence,
  findDiscontinued,
} from './discontinued-models.js';
import { formatUtcOffset, type InstantOffsets } from './instant-offsets.js';
import { columnModel, columnSource, type RequestedColumns, suffixModel } from './model-columns.js';
import { isMoonEventColumn } from './moon-events.js';
import type { PolarDays } from './polar-days.js';

/** The slice of the handler `Context` {@link composeNotice} writes through. */
interface NoticeSink {
  readonly enrich: { notice(text: string): void };
}

/** Collects the parts of a response's single `notice` and keeps it written. */
export interface NoticeComposer {
  /**
   * Append a part and rewrite the whole notice. Ignores `undefined` and blank
   * strings, so a source that has nothing to say can call this unconditionally.
   */
  add(part: string | undefined): void;
  /** Characters the notice takes so far, on whichever surface spends more on it. */
  readonly chars: number;
}

/**
 * A composer bound to `ctx`. Each {@link NoticeComposer.add} rewrites the full
 * composed string, which is what makes the underlying last-write-wins behaviour
 * correct rather than lossy — the final write always carries every part.
 *
 * Parts are joined with a space into one line, so the notice reads as one paragraph on
 * both surfaces.
 */
export function composeNotice(ctx: NoticeSink): NoticeComposer {
  const parts: string[] = [];
  return {
    add(part) {
      if (!part) return;
      parts.push(part);
      ctx.enrich.notice(parts.join(' '));
    },
    get chars() {
      const text = parts.join(' ');
      return Math.max(renderNotice(text).length, JSON.stringify(text).length);
    },
  };
}

/**
 * The `content[]` trailer line for a notice: a block quote, every line of it quoted,
 * whose text a CommonMark parse reads back as exactly `notice`.
 *
 * The framework's default notice line quotes the text as live Markdown, so a generated
 * canvas ID such as `_a4RmGLw5_` or a caller-typed name such as `*x*` would read as
 * emphasis. The escaping happens here, on the rendered line only: `structuredContent`
 * keeps the notice exactly as {@link composeNotice} wrote it.
 */
export function renderNotice(notice: string): string {
  return escapeMarkdownInline(notice)
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
}

/** Which side of a response a gap was found on. */
export type CoverageCadence = 'daily' | 'hourly' | 'minutely_15';

/** Human-readable cadence word for notice prose. */
const cadencePhrase = (cadence: CoverageCadence): string =>
  cadence === 'minutely_15' ? '15-minute' : cadence;

/**
 * Whose an `all-null` gap is, on a request that selected `models`.
 *   - `model`: another requested model returned values for the same variables in this
 *     cadence, so the variables are servable at this point and in this window and the
 *     gap is `model`'s — whether it lacks them or its record does not reach the window,
 *     the remedy is the same: read them from `servedBy`.
 *   - `undetermined`: no requested model returned them. Nothing in the response
 *     separates a model that does not carry them from a location or window outside the
 *     data's coverage, so `models` are named beside the location and the window.
 *     `defaultRequested` is set when the tool's default model was among the requested
 *     ones: it returned no values for them either, so omitting `models` cannot help.
 *     `everyModelRequested` is set when the request named every model of a tool whose
 *     model set is closed, so there is no other model to try either.
 */
export type GapAttribution =
  | {
      readonly kind: 'model';
      readonly model: string;
      readonly servedBy: readonly string[];
      /**
       * Set where the response withholds the values of some of `servedBy` as wrong: the rest,
       * which are the only ones to read the variable from.
       */
      readonly readFrom?: readonly string[];
    }
  | {
      readonly kind: 'undetermined';
      readonly models: readonly string[];
      readonly defaultRequested?: true;
      readonly everyModelRequested?: true;
    };

/**
 * A tool's own wording for an `all-null` gap, where the shared sentences would claim more
 * than its data supports. Marine gives it: its default blend has gaps a single wave model
 * fills, and no wave model has data on land or under sea ice.
 */
export interface AllNullWording {
  /** Said last about a gap no requested model served: where the tool's data does not exist under any model. */
  readonly noSource: string;
  /**
   * Completes "…even though the units are real, so " when no models were selected, in
   * place of the location-or-window cause: the cause and every remedy, in the order a
   * caller should try them.
   */
  readonly unselected: string;
}

/**
 * Ensemble mean models that Open-Meteo's `/v1/forecast` endpoint serves live data for,
 * so an all-null forecast response for them must never be redirected to
 * `openmeteo_get_ensemble`. Verified live on 2026-12-29 (`FORECAST_MODELS` advertises
 * both `ncep_aigefs025_ensemble_mean` and `ncep_hgefs025_ensemble_mean`).
 */
const FORECAST_SERVED_ENSEMBLE_MEANS: ReadonlySet<string> = new Set([
  'ncep_hgefs025_ensemble_mean',
  'ncep_aigefs025_ensemble_mean',
]);

const ENSEMBLE_MEAN_SUFFIXES = ['_ensemble_mean', '_ensemble_mean_seamless'] as const;

/**
 * True when `model` carries an Open-Meteo ensemble mean model suffix (`_ensemble_mean` or
 * `_ensemble_mean_seamless`).
 */
export function isEnsembleMeanModel(model: string): boolean {
  return ENSEMBLE_MEAN_SUFFIXES.some(
    (suffix) => model.length > suffix.length && model.endsWith(suffix),
  );
}

/**
 * True when `model` names an ensemble mean model that `/v1/forecast` parses (returning
 * all-null values under real units) but serves only on `/v1/ensemble`. Excludes the NCEP
 * mean models that `/v1/forecast` serves live data for.
 */
export function isEnsembleOnlyMeanModel(model: string): boolean {
  return !FORECAST_SERVED_ENSEMBLE_MEANS.has(model) && isEnsembleMeanModel(model);
}

/** A set of variables sharing one temporal coverage gap in one cadence. */
export interface CoverageGap {
  /** Whose an `all-null` gap is, when the caller selected `models`. Absent otherwise. */
  readonly attribution?: GapAttribution;
  readonly cadence: CoverageCadence;
  /** What the gap owes to models Open-Meteo has discontinued. Absent when nothing. */
  readonly discontinued?: DiscontinuedNulls;
  /** True when `selection.ensembleMeanRedirect` marked an `all-null` gap as an ensemble-only mean model. */
  readonly ensembleMeanOnly?: true;
  /** First timestamp carrying data. Absent when the whole window is null. */
  readonly first?: string;
  readonly kind: 'all-null' | 'partial';
  /** Last timestamp carrying data. Absent when the whole window is null. */
  readonly last?: string;
  /** Null rows before `first`. Absent when the whole window is null. */
  readonly leadingNullRows?: number;
  readonly nullRows: number;
  /** True for an `all-null` Previous Runs lead-suffixed column (`_previous_dayN`) that no model served. */
  readonly previousRunLead?: true;
  readonly totalRows: number;
  /** Null rows after `last`. Absent when the whole window is null. */
  readonly trailingNullRows?: number;
  /** The requested variables affected, in the order upstream listed their columns. */
  readonly variables: readonly string[];
  /** The selection's {@link AllNullWording}, on an `all-null` gap. Absent when it gave none. */
  readonly wording?: AllNullWording;
}

/** Names listed per gap before the rest are counted — enough to act on, short enough to read. */
const MAX_NAMED = 4;

/**
 * Collapse the per-member and per-model column fan-outs back to the variable a caller
 * asked for. Without it a 51-member ensemble reports one gap per member per variable.
 */
export type ColumnGrouping = (column: string) => string;

/**
 * Strips the ensemble endpoint's `_memberNN` token, wherever upstream puts it: last on a
 * single model's columns (`temperature_2m_member01` → `temperature_2m`), and before the
 * model name when several models answered (`temperature_2m_member01_ncep_gefs025` →
 * `temperature_2m_ncep_gefs025`, that model's control-run column). Each model's members
 * therefore group under their own model, never as a variable of their own.
 */
export const byEnsembleVariable: ColumnGrouping = (column) =>
  column.replace(/_member\d+(?=_|$)/, '');

/**
 * Coverage gaps among the recognized variables of one columnar block.
 *
 * A gap is a variable whose values are null where the response has rows, with a real
 * unit — the shape Open-Meteo returns for a window or location outside a dataset's
 * coverage: an archive range before the product's first data, a forecast horizon past
 * what the selected model runs, or a point the dataset carries nothing for (pollen
 * outside Europe, waves at a land point). Columns upstream marked with the unit
 * `"undefined"` are skipped; those are unserved names, already named by their own notice.
 * So are `moonrise` and `moonset`, whose nulls are rows without the event.
 *
 * Columns are grouped by `grouping` and a group is judged on its combined values, so a
 * variable is reported once however many members or models carry it, and is reported
 * only when no member carries data for that row.
 *
 * Groups sharing an identical gap are merged into one entry, which is what keeps the
 * message short: the common case is every requested variable running out at the same
 * timestamp because the model's horizon, not the variable, is what ended.
 *
 * Given the caller's model `selection`, an `all-null` group also carries its
 * {@link GapAttribution}, and the merge keeps apart what the attribution tells apart:
 * one entry per empty model and set of models that served the same variables, and one
 * for every column no selected model served. Without a selection, or with no models in
 * it, nothing is attributed. That last entry is flagged `defaultRequested` when the
 * selection's `defaultModel` is among the requested models, and `everyModelRequested`
 * when every one of its `acceptedModels` is. Every `all-null` entry carries the
 * selection's `allNullWording` when it gives one, models selected or not.
 *
 * Given the request's `discontinued` models, a gap that owes anything to one carries its
 * {@link DiscontinuedNulls}, and an `all-null` one is never merged with a live model's.
 */
export function findCoverageGaps(
  cadence: CoverageCadence,
  block: ColumnarBlock | undefined,
  units: UnitsMap | undefined,
  grouping: ColumnGrouping = (column) => column,
  selection?: ModelSelection,
  discontinued?: DiscontinuedInRequest,
): CoverageGap[] {
  const times = block?.time;
  if (!block || !times || times.length === 0) return [];

  const groups = new Map<string, (number | string | null)[][]>();
  for (const [column, values] of Object.entries(block)) {
    if (column === 'time' || units?.[column] === 'undefined' || isMoonEventColumn(column)) continue;
    const name = grouping(column);
    const existing = groups.get(name);
    if (existing) existing.push(values);
    else groups.set(name, [values]);
  }

  const spans = [...groups].map(([name, columns]) => coverageSpan(name, columns, times));
  const attribute =
    selection?.models?.length && !selection.unattributed
      ? attributor(spans, selection, discontinued)
      : undefined;

  /** Gaps keyed by shape, so variables that ran out together are named together. */
  const merged = new Map<string, MergedGap>();
  for (const { carried, name, nullRows } of spans) {
    if (nullRows === 0) continue;
    const owner = carried ? undefined : attribute?.(name);
    const source = selection ? columnSource(name, selection) : undefined;
    const ensembleMeanOnly =
      !carried &&
      selection?.ensembleMeanRedirect === true &&
      owner !== undefined &&
      (owner.kind === 'model'
        ? isEnsembleOnlyMeanModel(owner.model)
        : owner.models.length > 0 && owner.models.every(isEnsembleOnlyMeanModel));
    const previousRunLead =
      !carried &&
      !ensembleMeanOnly &&
      owner?.kind !== 'model' &&
      hasPreviousDaySuffix(source ? source.variable : name);
    const ended =
      discontinued &&
      discontinuedNulls(
        {
          model: source?.model,
          servedByAnother: owner?.kind === 'model',
          trailingNullRows: carried?.trailingNullRows,
        },
        times,
        discontinued,
      );
    const shape = `${carried?.first ?? ''}|${carried?.last ?? ''}|${nullRows}`;
    // Partial gaps name no cause, so a discontinued model's can share a sentence with a live one's.
    const endedPart = !ended || carried ? '' : ended.onlyCause ? 'only cause' : 'beside a cause';
    const key =
      owner?.kind === 'model'
        ? `${shape}|${owner.model}|${owner.servedBy.join(',')}|${owner.readFrom ? `read ${owner.readFrom.join(',')}` : ''}`
        : `${shape}|${ensembleMeanOnly ? 'ensemble-mean' : previousRunLead ? 'lead' : ''}|${endedPart}`;

    const wording = carried ? undefined : selection?.allNullWording;
    const entry: MergedGap = merged.get(key) ?? {
      gap: {
        cadence,
        kind: carried ? 'partial' : 'all-null',
        ...carried,
        nullRows,
        totalRows: times.length,
        ...(ensembleMeanOnly && { ensembleMeanOnly: true as const }),
        ...(previousRunLead && { previousRunLead: true as const }),
        ...(wording && { wording }),
      },
      ended: new Set(),
      models: new Set(),
      ...(ended?.onlyCause && { onlyCause: ended.onlyCause }),
      ...(owner && { owner }),
      variables: [],
    };
    entry.variables.push(name);
    for (const model of ended?.models ?? []) entry.ended.add(model);
    if (owner?.kind === 'undetermined') for (const model of owner.models) entry.models.add(model);
    merged.set(key, entry);
  }

  const requested = [...new Set(selection?.models)];
  const defaultRequested =
    selection?.defaultModel !== undefined && requested.includes(selection.defaultModel);
  const everyModelRequested =
    selection?.acceptedModels?.every((model) => requested.includes(model)) === true;
  return [...merged.values()].map(({ ended, gap, models, onlyCause, owner, variables }) => ({
    ...gap,
    variables,
    ...(ended.size > 0 && {
      discontinued: { models: [...ended], ...(onlyCause && { onlyCause }) },
    }),
    ...(owner && {
      attribution:
        owner.kind === 'model'
          ? owner
          : {
              kind: owner.kind,
              models: requested.filter((model) => models.has(model)),
              ...(defaultRequested && { defaultRequested: true as const }),
              ...(everyModelRequested && { everyModelRequested: true as const }),
            },
    }),
  }));
}

/** One coverage group's rows: where its data starts and stops, and how many rows carry none. */
interface CoverageSpan {
  /** The first and last timestamp carrying data and the null rows outside them; absent when none does. */
  readonly carried?: Pick<CoverageGap, 'first' | 'last' | 'leadingNullRows' | 'trailingNullRows'>;
  readonly name: string;
  readonly nullRows: number;
}

/** A {@link findCoverageGaps} entry while groups are merged into it. */
interface MergedGap {
  /** The discontinued models the groups merged into it owe their nulls to. */
  readonly ended: Set<string>;
  readonly gap: Omit<CoverageGap, 'attribution' | 'discontinued' | 'variables'>;
  /** The models an `undetermined` entry names, gathered across the groups merged into it. */
  readonly models: Set<string>;
  readonly onlyCause?: true;
  readonly owner?: GapAttribution;
  readonly variables: string[];
}

/** The {@link CoverageSpan} of one group, read row by row over its combined columns. */
function coverageSpan(
  name: string,
  columns: readonly (readonly (number | string | null)[])[],
  times: readonly string[],
): CoverageSpan {
  let first: string | undefined;
  let last: string | undefined;
  let firstRow = 0;
  let lastRow = 0;
  let nullRows = 0;
  for (const [row, time] of times.entries()) {
    if (columns.some((values) => values[row] != null)) {
      if (first === undefined) {
        first = time;
        firstRow = row;
      }
      last = time;
      lastRow = row;
    } else {
      nullRows += 1;
    }
  }
  if (first === undefined || last === undefined) return { name, nullRows };
  return {
    carried: {
      first,
      last,
      leadingNullRows: firstRow,
      trailingNullRows: times.length - 1 - lastRow,
    },
    name,
    nullRows,
  };
}

/**
 * The {@link GapAttribution} of each empty group under `selection`, which must hold at
 * least one model. A model counts as serving a variable only through its own column for
 * it with a value in this cadence: a sibling variable with values from the same model
 * says nothing about this one — `daylight_duration` is astronomical and present for
 * every window (and `sunrise`/`sunset` carry instants for every date) — and a column
 * under the unit `"undefined"` never reached the groups.
 * A column that cannot be put on one requested model — a single model's plain names, or
 * the plain names the one survivor of a multi-model request keeps — names every
 * requested model.
 *
 * `servedBy` is where the caller is told to read the variable, so a discontinued model whose
 * values stop inside the window is left out of it while any other model has some. `readFrom`
 * narrows it further where the response withholds a serving model's values as wrong.
 */
function attributor(
  spans: readonly CoverageSpan[],
  selection: ModelSelection,
  discontinued: DiscontinuedInRequest | undefined,
): (name: string) => GapAttribution {
  const requested = [...new Set(selection.models)];
  /** Variable → the requested models whose column for it carries a value. */
  const served = new Map<string, Set<string>>();
  /** The same for the discontinued models whose values stop inside the window. */
  const stopped = new Map<string, Set<string>>();
  for (const { carried, name } of spans) {
    const source = carried && columnSource(name, selection);
    if (!source) continue;
    const into =
      discontinued?.ended.has(source.model) && carried.trailingNullRows ? stopped : served;
    into.set(source.variable, (into.get(source.variable) ?? new Set()).add(source.model));
  }
  return (name) => {
    const source = columnSource(name, selection);
    if (!source) return { kind: 'undetermined', models: requested };
    const servers = served.get(source.variable) ?? stopped.get(source.variable);
    const servedBy = requested.filter((model) => servers?.has(model));
    const withheld = selection.withheld?.get(source.variable);
    return servedBy.length > 0
      ? {
          kind: 'model',
          model: source.model,
          servedBy,
          ...(servedBy.some((model) => withheld?.has(model)) && {
            readFrom: servedBy.filter((model) => !withheld?.has(model)),
          }),
        }
      : { kind: 'undetermined', models: [source.model] };
  };
}

/**
 * Null rows that earn a `partial` gap its sentence wherever they sit.
 *
 * Every sentence in the composed notice reads with the same weight, so a single stray
 * null — a climate pull whose final projected day is empty, 1 row of 36,890 — arrived
 * looking exactly as consequential as a model running out of forecast horizon. Six is
 * the smallest interior run worth naming: `ncep_gefs025` over a sixteen-day window
 * serves ten days and returns six null daily rows, and narrowing `forecast_days` or
 * switching models is a real response to that. A shorter run in the interior is noise
 * in the data, not a coverage boundary; a shorter run at the window's edges can still be
 * one — see {@link MIN_EDGE_PERCENT}.
 */
const MIN_REPORTED_NULL_ROWS = 6;

/**
 * The share of the window, in percent, that a `partial` gap's null rows before its first
 * and after its last timestamp carrying data earn it a sentence at, under
 * {@link MIN_REPORTED_NULL_ROWS}.
 *
 * Nulls at an edge are where a dataset starts or stops — a model's horizon, an archive's
 * first day, the ERA5 lag — and on a short window that is a handful of rows: the last 1
 * of 35 daily rows of `ncep_gefs05`, the last 5 of 100 days of `era5`, the first 4 of 10
 * days of `era5_land` around its 1950 start. One percent sits between the largest edge
 * share that is noise (one trailing null of 36,890) and the smallest measured one a
 * caller acts on (one of 35). Interior nulls are not an edge and keep the six-row floor.
 */
const MIN_EDGE_PERCENT = 1;

/**
 * True when a partial gap sits below the full-sentence floor: it gets an entry in the
 * compact `Isolated nulls:` sentence rather than a full `Partial … coverage` sentence.
 * `all-null` never qualifies, whatever its row count: absent data is the answer to the
 * request, not a gap in it.
 *
 * Applied to message prominence only — {@link findCoverageGaps} still detects, merges, and
 * returns the gap, so the analysis stays complete for any other reader.
 */
function isNegligible(gap: CoverageGap): boolean {
  if (gap.kind === 'all-null' || gap.nullRows >= MIN_REPORTED_NULL_ROWS) return false;
  const edgeRows = (gap.leadingNullRows ?? 0) + (gap.trailingNullRows ?? 0);
  return edgeRows * 100 < gap.totalRows * MIN_EDGE_PERCENT;
}

/** `a, b, c, and 5 more`, capped at {@link MAX_NAMED} names. */
function nameList(variables: readonly string[]): string {
  if (variables.length <= MAX_NAMED) return variables.join(', ');
  return `${variables.slice(0, MAX_NAMED).join(', ')}, and ${variables.length - MAX_NAMED} more`;
}

/**
 * One entry in the compact `Isolated nulls:` sentence: variable name(s), null count, and
 * the first/last non-null timestamp only where the corresponding window edge is null.
 * An interior-only null gives only the count and no date.
 */
function isolatedEntry(gap: CoverageGap): string {
  const hasLeading = (gap.leadingNullRows ?? 0) > 0;
  const hasTrailing = (gap.trailingNullRows ?? 0) > 0;
  const edge =
    hasLeading && hasTrailing
      ? ` (data ${gap.first} to ${gap.last})`
      : hasLeading
        ? ` (data starts ${gap.first})`
        : hasTrailing
          ? ` (data ends ${gap.last})`
          : '';
  return `${nameList(gap.variables)} ${gap.nullRows} of ${gap.totalRows} rows${edge}`;
}

/** One compact sentence covering every under-floor partial gap across the response. */
function isolatedSentence(gaps: readonly CoverageGap[]): string {
  const shown = gaps.slice(0, MAX_NAMED).map(isolatedEntry);
  const rest = gaps.length - MAX_NAMED;
  const body = rest > 0 ? `${shown.join('; ')}; and ${rest} more` : shown.join('; ');
  return `Isolated nulls: ${body}.`;
}

/**
 * The surfaced message: one full sentence per all-null gap or partial gap meeting the
 * floor ({@link MIN_REPORTED_NULL_ROWS} rows, or edge rows reaching {@link MIN_EDGE_PERCENT}
 * of the window), followed by one compact `Isolated nulls:` sentence covering any partial
 * gaps below the floor so missing dates stay visible without reading like a coverage
 * boundary.
 *
 * An all-null gap's cause follows its {@link GapAttribution}: the model it belongs to
 * when another selected model served the same variables, the location, the window, or
 * the selected models when none did, and — with no models selected — the location or
 * the window. A gap whose only cause is a model's discontinuation gets no sentence here:
 * {@link describeNullValues} names its columns beside the date.
 *
 * `record_count` is deliberately untouched by any of this — it reports rows, and the
 * rows are real. What the caller cannot see without this sentence is that the values
 * in them are not.
 *
 * Returns `undefined` when there is nothing to report, so it composes straight into
 * {@link NoticeComposer.add}.
 */
export function describeCoverageGaps(...gaps: readonly CoverageGap[][]): string | undefined {
  const major: CoverageGap[] = [];
  const isolated: CoverageGap[] = [];
  for (const gap of gaps.flat()) {
    if (gap.discontinued?.onlyCause) continue;
    if (isNegligible(gap)) isolated.push(gap);
    else major.push(gap);
  }
  const sentences = major.map((gap) =>
    gap.kind === 'all-null'
      ? allNullSentence(gap)
      : `Partial ${cadencePhrase(gap.cadence)} coverage for ${nameList(gap.variables)}: data runs ${gap.first} to ${gap.last}, and ${gap.nullRows} of ${gap.totalRows} rows ${gap.nullRows === 1 ? 'is' : 'are'} null.`,
  );
  if (isolated.length > 0) sentences.push(isolatedSentence(isolated));
  return sentences.length > 0 ? sentences.join(' ') : undefined;
}

/** The sentence for an `all-null` gap, its cause chosen by {@link CoverageGap.attribution}. */
function allNullSentence(gap: CoverageGap): string {
  const columns = nameList(gap.variables);
  const { attribution, cadence, ensembleMeanOnly, previousRunLead, totalRows, wording } = gap;
  const label = cadencePhrase(cadence);
  if (!attribution) {
    if (previousRunLead) {
      return `No ${label} data for ${columns} anywhere in the requested window — all ${totalRows} values are null even though the units are real, so this lead time falls outside the model’s forecast horizon, predates the Previous Runs archive (most models begin January 2024), or sits outside the supported 0–7 day lead range (_previous_day0 through _previous_day7) rather than the names being unserved.`;
    }
    return wording
      ? `No ${label} data for ${columns} anywhere in the requested window — all ${totalRows} values are null even though the units are real, so ${wording.unselected}`
      : `No ${label} data for ${columns} anywhere in the requested window — all ${totalRows} values are null even though the units are real, so this location or the requested window falls outside this dataset’s coverage rather than the names being unserved.`;
  }
  const [them, variables] = gap.variables.length === 1 ? ['it', 'variable'] : ['them', 'variables'];
  switch (attribution.kind) {
    case 'model': {
      const { model, servedBy, readFrom = servedBy } = attribution;
      const from = readFrom.length === 1 ? readFrom[0] : `one of ${nameList(readFrom)}`;
      if (ensembleMeanOnly) {
        const fallback = readFrom.length > 0 ? ` or read ${them} from ${from}` : '';
        return `${model} returned no ${label} data for ${columns} — all ${totalRows} values are null, while ${nameList(servedBy)} returned values for the same ${variables}. ${model} is an ensemble mean model served by Open-Meteo’s Ensemble API rather than the Forecast API: request it from openmeteo_get_ensemble${fallback}.`;
      }
      const remedy = readFrom.length > 0 ? ` Read ${them} from ${from}.` : '';
      return `${model} returned no ${label} data for ${columns} — all ${totalRows} values are null, while ${nameList(servedBy)} returned values for the same ${variables}.${remedy}`;
    }
    case 'undetermined': {
      const { defaultRequested, everyModelRequested, models } = attribution;
      if (ensembleMeanOnly) {
        const [modelBe, modelPronoun] =
          models.length === 1
            ? ['is an ensemble mean model', 'it']
            : ['are ensemble mean models', 'them'];
        return `No ${label} data for ${columns} anywhere in the requested window — all ${totalRows} values are null even though the units are real, because ${nameList(models)} ${modelBe} served by Open-Meteo’s Ensemble API rather than the Forecast API. Request ${modelPronoun} from openmeteo_get_ensemble instead, or try a deterministic forecast model.`;
      }
      const cause = previousRunLead
        ? `No ${label} data for ${columns} anywhere in the requested window — all ${totalRows} values are null even though the units are real, so this lead time falls outside the forecast horizon of ${nameList(models)}, predates the Previous Runs archive (most models begin January 2024), or sits outside the supported 0–7 day lead range (_previous_day0 through _previous_day7), or ${nameList(models)} ${models.length === 1 ? 'does' : 'do'} not carry ${them}.`
        : `No ${label} data for ${columns} anywhere in the requested window — all ${totalRows} values are null even though the units are real, so this location or the requested window falls outside this dataset’s coverage, or ${nameList(models)} ${models.length === 1 ? 'does' : 'do'} not carry ${them}.`;
      const noSource = wording ? ` ${wording.noSource}` : '';
      return `${cause}${otherModelRemedy({ defaultRequested, everyModelRequested })}${noSource}`;
    }
    default: {
      const unreachable: never = attribution;
      return unreachable;
    }
  }
}

/**
 * The models left to try after an all-null gap, led by a space: none when the request named
 * every model there is, and no offer to omit `models` when the default was among them.
 */
function otherModelRemedy(asked: {
  readonly defaultRequested?: boolean | undefined;
  readonly everyModelRequested?: boolean | undefined;
}): string {
  if (asked.everyModelRequested) return '';
  return asked.defaultRequested
    ? ' Try another model.'
    : ' Try another model, or omit models to use the default.';
}

/** The blocks {@link describeNullValues} reads, each beside its unit map. */
export interface NullValueBlocks extends DatedBlocks {
  readonly currentUnits?: UnitsMap | undefined;
  readonly dailyUnits?: UnitsMap | undefined;
  readonly hourlyUnits?: UnitsMap | undefined;
  readonly minutely15Units?: UnitsMap | undefined;
}

/**
 * Every sentence about values that are null under a real unit, for a tool that takes
 * `models`: the null `current` values, the coverage gaps of each requested cadence, and
 * last the models Open-Meteo has discontinued, or `undefined` when there is nothing to say.
 *
 * A discontinued model is named once however many blocks and columns it left empty. Where it
 * is the only cause, its sentence opens with those columns and offers another model, and no
 * other sentence blames the location, the window, or the lead time for them. That covers
 * every null `current` value, since `current` is answered by one model and is always later
 * than the last data. Everywhere else the model is a fact beside the gap's own sentence.
 *
 * Every null in `blocks` is read as missing data, so pass them before a value is withheld for
 * any other reason (`maskEvapotranspiration`'s `covered`).
 */
export function describeNullValues(
  blocks: NullValueBlocks,
  selection: ModelSelection,
  grouping: ColumnGrouping = (column) => column,
): string | undefined {
  const discontinued = findDiscontinued(selection, blocks, grouping);
  const current = findCurrentGaps(blocks.current, blocks.currentUnits);
  const gaps = [
    ...findCoverageGaps(
      'hourly',
      blocks.hourly,
      blocks.hourlyUnits,
      grouping,
      selection,
      discontinued,
    ),
    ...findCoverageGaps(
      'minutely_15',
      blocks.minutely_15,
      blocks.minutely15Units,
      grouping,
      selection,
      discontinued,
    ),
    ...findCoverageGaps(
      'daily',
      blocks.daily,
      blocks.dailyUnits,
      grouping,
      selection,
      discontinued,
    ),
  ];
  const currentEnded =
    discontinued !== undefined && discontinued.ended.size === discontinued.requested.length;
  const sentences = [
    currentEnded ? undefined : describeCurrentGaps(current, selection),
    describeCoverageGaps(gaps),
    discontinued &&
      describeDiscontinued(discontinued, currentEnded ? current : [], gaps, selection),
  ].filter((sentence) => sentence !== undefined);
  return sentences.length > 0 ? sentences.join(' ') : undefined;
}

/**
 * The discontinued models behind `current` and `gaps`: first those that are the only cause
 * of a null, with the columns they emptied and the remedy, then the rest as a fact.
 */
function describeDiscontinued(
  discontinued: DiscontinuedInRequest,
  current: readonly string[],
  gaps: readonly CoverageGap[],
  { acceptedModels, defaultModel }: ModelSelection,
): string | undefined {
  const { requested } = discontinued;
  const emptied = gaps.filter((gap) => gap.discontinued?.onlyCause);
  const causes = new Set([
    ...(current.length > 0 ? requested : []),
    ...emptied.flatMap((gap) => gap.discontinued?.models ?? []),
  ]);
  const facts = new Set(gaps.flatMap((gap) => gap.discontinued?.models ?? [])).difference(causes);

  const sentences: string[] = [];
  if (causes.size > 0) {
    const columns = [
      ...(current.length > 0 ? [`current value for ${nameList(current)}`] : []),
      ...(['hourly', 'minutely_15', 'daily'] as const).flatMap((cadence) => {
        const names = emptied
          .filter((gap) => gap.cadence === cadence)
          .flatMap((gap) => gap.variables);
        return names.length > 0 ? [`${cadencePhrase(cadence)} data for ${nameList(names)}`] : [];
      }),
    ];
    const remedy = otherModelRemedy({
      defaultRequested: defaultModel !== undefined && requested.includes(defaultModel),
      everyModelRequested: acceptedModels?.every((model) => requested.includes(model)),
    });
    sentences.push(
      `No ${columns.join(' and no ')}: ${discontinuedSentence(causes, discontinued)}${remedy}`,
    );
  }
  if (facts.size > 0) sentences.push(discontinuedSentence(facts, discontinued));
  return sentences.length > 0 ? sentences.join(' ') : undefined;
}

/**
 * The requested `current` variables that came back `null` under a real unit — the
 * single-instant counterpart to {@link findCoverageGaps}. `time` and `interval` are
 * metadata rather than requested variables, and a key whose unit is `"undefined"` is an
 * unserved name already reported by its own notice, so all three are skipped.
 */
export function findCurrentGaps(
  current: Record<string, unknown> | undefined,
  units: UnitsMap | undefined,
): string[] {
  if (!current) return [];
  return Object.entries(current)
    .filter(
      ([key, value]) =>
        key !== 'time' && key !== 'interval' && units?.[key] !== 'undefined' && value === null,
    )
    .map(([key]) => key);
}

/**
 * One sentence naming the {@link findCurrentGaps} variables, or `undefined` when there
 * are none, so it composes straight into {@link NoticeComposer.add}. The unit is real,
 * so the name is served — what is missing is coverage at this location and time (pollen
 * outside Europe, say), and the null is the answer rather than a zero. When `selection`
 * opts into `ensembleMeanRedirect` and names ensemble-only mean model(s), points at
 * `openmeteo_get_ensemble` via `hourly_variables` or `daily_variables` instead of blaming
 * the location.
 */
export function describeCurrentGaps(
  variables: readonly string[],
  selection?: ModelSelection,
): string | undefined {
  if (variables.length === 0) return;
  const requested = selection?.ensembleMeanRedirect ? [...new Set(selection.models)] : [];
  if (requested.length > 0 && requested.every(isEnsembleOnlyMeanModel)) {
    const [value, unit] =
      variables.length === 1 ? ['value is', 'unit is'] : ['values are', 'units are'];
    const [modelBe, modelPronoun] =
      requested.length === 1
        ? ['is an ensemble mean model', 'it']
        : ['are ensemble mean models', 'them'];
    return `No current value for ${nameList(variables)} — the ${value} null even though the ${unit} real, because ${nameList(requested)} ${modelBe} served by Open-Meteo’s Ensemble API rather than the Forecast API. Request ${modelPronoun} from openmeteo_get_ensemble using hourly_variables or daily_variables instead (openmeteo_get_ensemble has no current_variables), or try a deterministic forecast model.`;
  }
  const regular = variables.filter((name) => !hasPreviousDaySuffix(name));
  const lead = variables.filter((name) => hasPreviousDaySuffix(name));
  const sentences: string[] = [];

  if (regular.length > 0) {
    const [value, unit, it, name] =
      regular.length === 1
        ? ['value is', 'unit is', 'it has', 'name']
        : ['values are', 'units are', 'they have', 'names'];
    sentences.push(
      `No current value for ${nameList(regular)} — the ${value} null even though the ${unit} real, so ${it} no coverage at this location and time rather than the ${name} being unserved.`,
    );
  }
  if (lead.length > 0) {
    const [value, unit, name] =
      lead.length === 1 ? ['value is', 'unit is', 'name'] : ['values are', 'units are', 'names'];
    sentences.push(
      `No current value for ${nameList(lead)} — the ${value} null even though the ${unit} real, so this lead time falls outside the model’s forecast horizon, predates the Previous Runs archive (most models begin January 2024), or sits outside the supported 0–7 day lead range (_previous_day0 through _previous_day7) rather than the ${name} being unserved.`,
    );
  }
  return sentences.join(' ');
}

/**
 * The sentence an {@link InstantOffsets} result calls for, or `undefined` when it calls for
 * none, so it composes straight into {@link NoticeComposer.add}.
 *
 * Upstream bounds every daily row at `utc_offset_seconds`, the zone's offset when it
 * answered, so on a date observing another offset a daily aggregate covers 01:00 to 01:00
 * local time (23:00 to 23:00 east of UTC, and an off-midnight start or end on a transition
 * day) while every timestamp beside it now carries its own instant's offset. That is said
 * once per response, naming how many dates it touches and the first and last; a response
 * whose daily block holds no aggregate — sun and moon events are instants — says nothing.
 *
 * A response rendered at the request-time offset throughout gets the other sentence, by
 * cause: a zone the runtime cannot resolve, where a region-based name is the remedy, or
 * time-zone data that disagrees with Open-Meteo's when it answered, where no name the
 * caller can send helps, so that sentence names both offsets and offers none. Either way
 * every time is the exact instant but not the local clock on dates in the other season.
 * A response with no instant and no local-day row (`none`) calls for nothing.
 */
export function describeInstantOffsets(offsets: InstantOffsets): string | undefined {
  if (offsets.kind === 'none') return;
  const atFixed = `UTC${formatUtcOffset(offsets.utcOffsetSeconds)}`;
  const applied = `${atFixed}, the offset Open-Meteo applied when it answered (utc_offset_seconds ${offsets.utcOffsetSeconds})`;
  const clock =
    'each timestamp still names the right instant, but on a date that observes another offset its clock time is not local time.';
  switch (offsets.kind) {
    case 'fixed':
      switch (offsets.cause) {
        case 'unresolved-zone':
          return `This server cannot resolve the time zone ${offsets.timezone}, so per-instant offsets are unavailable and every time in this response is given at ${applied}: ${clock} A region-based IANA name for the same zone (Continent/City) gets each instant its own offset.`;
        case 'zone-data-disagrees':
          return `This server's time-zone data gives ${offsets.timezone} UTC${formatUtcOffset(offsets.runtimeOffsetSeconds)} at the moment Open-Meteo answered, where Open-Meteo applied ${atFixed} (utc_offset_seconds ${offsets.utcOffsetSeconds}), so per-instant offsets are not applied and every time in this response is given at ${atFixed}: ${clock}`;
        default: {
          const unreachable: never = offsets;
          return unreachable;
        }
      }
    case 'per-instant': {
      const dates = offsets.unalignedDailyDates;
      const [first] = dates;
      if (first === undefined) return;
      const [which, observe, their] =
        dates.length === 1
          ? [first, 'that date observes', 'its']
          : [`${dates.length} dates (${first} to ${dates.at(-1)})`, 'those dates observe', 'their'];
      return `Daily values for ${which} are bounded at ${applied}, not at the offset ${observe}, so ${their} aggregates do not run midnight to midnight local time. Each timestamp carries the offset of its own instant.`;
    }
    default: {
      const unreachable: never = offsets;
      return unreachable;
    }
  }
}

/**
 * The sentence naming the dates the sun stays up and the dates it stays down, on which
 * `sunrise` and `sunset` hold 00:00 at the response's offset instead of an event, or
 * `undefined` when no row is one. Only the events the caller asked for are named.
 *
 * With several models each has its own grid cell, so at the edge of a season one can be in
 * polar night while another still sees a sunrise. The dates are given once, with no model
 * name, when every model's agree; otherwise each set of dates is followed by the models that
 * share it, and a model with none is left out.
 *
 * It claims nothing about a row's own 24 hours: a polar-day row at a season's edge can hold
 * the next row's real sunrise (see `polar-days.ts`).
 */
export function describePolarDays(
  { columns, events, utcOffsetSeconds }: PolarDays,
  models: readonly string[] | undefined,
): string | undefined {
  const agreed = new Set(columns.map(({ down, up }) => `${up.join()}|${down.join()}`)).size === 1;
  const sentences = (['up', 'down'] as const).flatMap((kind) => {
    const parts = describeDatesByModel(
      columns.map(({ suffix, [kind]: dates }) => ({ dates, model: suffixModel(suffix, models) })),
      !agreed,
    ).map((part) => `on ${part}`);
    return parts.length > 0 ? [`The sun stays ${kind} ${parts.join('; ')}.`] : [];
  });
  if (sentences.length === 0) return;

  const oneDate = agreed && columns.some(({ down, up }) => up.length + down.length === 1);
  const where = agreed
    ? `${oneDate ? 'On that date' : 'On those dates'} `
    : 'On the dates given for each model its ';
  const [values, are] =
    events.length > 1
      ? [`${events.join(' and ')} are both`, 'placeholders, not events']
      : [`${events.join()} is`, 'a placeholder, not an event'];
  return `${sentences.join(' ')} ${where}${values} 00:00 at UTC${formatUtcOffset(utcOffsetSeconds)}: ${are}.`;
}

/** What a request that takes `models` asked for, and how its tool words an all-null gap. */
export interface ModelSelection extends RequestedColumns {
  /**
   * The tool's whole model set, given only where that set is closed: no model outside it
   * serves the tool's data. Given, an all-null gap no requested model served offers no
   * other model once every one of these was requested.
   */
  readonly acceptedModels?: readonly string[];
  /** The tool's own {@link AllNullWording}, where the shared all-null sentences overclaim. */
  readonly allNullWording?: AllNullWording;
  /**
   * The model the tool reads when `models` is omitted. Given, an all-null gap no requested
   * model served offers omitting `models` only when this model was not among them.
   */
  readonly defaultModel?: string;
  /**
   * Set only by `openmeteo_get_forecast`: an all-null gap on an ensemble-only mean model
   * ({@link isEnsembleOnlyMeanModel}) redirects the caller to `openmeteo_get_ensemble`
   * instead of blaming the location or window. Never set by `openmeteo_get_ensemble` or
   * other tools.
   */
  readonly ensembleMeanRedirect?: true;
  /**
   * Set where an all-null gap is worded without naming a model as its cause: flood, whose
   * columns already carry the name, and ensemble on a call for one model.
   */
  readonly unattributed?: true;
  /**
   * By variable, the requested models whose values for it the response withholds as wrong
   * (`withheldSources` in `evapotranspiration.ts`): none is offered as the place to read it.
   */
  readonly withheld?: ReadonlyMap<string, ReadonlySet<string>>;
}

/**
 * A notice for the models a 2+-model response silently left out, or `undefined` when
 * every requested model is accounted for.
 *
 * Open-Meteo answers a multi-model request in which some models have no data at the
 * coordinate (a regional model outside its domain) with HTTP 200 and those models
 * dropped — no error, no field naming them. Only when every model misses does it reject
 * the request, which the service raises as a coverage gap. Two shapes follow:
 *   - Suffixed columns remain for the models that served the point: name each requested
 *     model with no `<variable>_<model>` column, and the ones the response does compare.
 *   - One model remains, and its columns come back with plain names: which model that is
 *     cannot be read off the response (the snapped grid coordinates are the only hint,
 *     and too fragile to attribute by), so say the values are unattributable and name
 *     the candidates rather than guess.
 *
 * Reads the column names of the hourly and daily `blocks`; `current` is a single
 * unsuffixed block by design and is not passed.
 */
export function describeDroppedModels(
  selection: ModelSelection,
  ...blocks: (ColumnarBlock | undefined)[]
): string | undefined {
  const models = [...new Set(selection.models)];
  if (models.length < 2) return;

  const columns = blocks.flatMap((block) => Object.keys(block ?? {}));
  const served = new Set(columns.map((column) => columnModel(column, selection)));
  const present = models.filter((model) => served.has(model));
  const missing = models.filter((model) => !served.has(model));
  const bare = columns.filter((column) => selection.variables.includes(column));

  if (bare.length > 0) {
    return `${nameList(bare)} came back without a model suffix although ${models.length} models were requested (${models.join(', ')}) — Open-Meteo leaves out a requested model that has no data at this coordinate (typically a regional model outside its domain), and the columns of the one left carry plain names, so these values are unattributable: they come from one of ${missing.join(', ')}, and the response does not say which. Request one model at a time to attribute them.`;
  }
  if (missing.length === 0 || present.length === 0) return;
  return `Open-Meteo returned no columns for ${missing.join(', ')} — it leaves a requested model out of the response when it has no data at this coordinate (typically a regional model outside its domain), so this response compares only ${present.join(', ')}.`;
}

/**
 * A notice for the model-suffixed columns among `columns` (those upstream reported with
 * the unit `"undefined"`), or `undefined` when none is attributable to a model.
 *
 * On a plain column that unit means the endpoint parsed the name but serves no data for
 * it; on a `<variable>_<model>` column it means that model does not serve the variable —
 * `lightning_potential_gfs_hrrr` beside a real-unit `lightning_potential_icon_seamless` —
 * so the remedy is another model rather than another tool. The caller keeps reporting the
 * unattributed columns its own way.
 */
export function describeModelUnserved(
  columns: readonly string[],
  selection: ModelSelection,
): string | undefined {
  const byModel = new Map<string, string[]>();
  const attributed: string[] = [];
  for (const column of columns) {
    const source = columnSource(column, selection);
    if (source === undefined) continue;
    attributed.push(column);
    byModel.set(source.model, [...(byModel.get(source.model) ?? []), source.variable]);
  }
  if (attributed.length === 0) return;
  const pairs = [...byModel].map(
    ([model, variables]) => `${model} does not serve ${nameList(variables)}`,
  );
  const remedy =
    new Set([...byModel.values()].flat()).size === 1
      ? 'Read it from a model that serves it.'
      : 'Read those variables from a model that serves them.';
  return `${nameList(attributed)} returned no data — Open-Meteo reported the unit as "undefined", which on a model-suffixed column means that model does not serve the variable: ${pairs.join('; ')}. ${remedy}`;
}

/**
 * The model a plain column came from once `models` was sent: the selected one, or on a
 * 2+-model call the one upstream kept, which the response does not name. `requested` is
 * the distinct requested models, never empty.
 */
export function describeAnsweringModel(requested: readonly string[]): string {
  return requested.length === 1
    ? `the selected model (${requested[0]})`
    : `the one model left in the response (one of ${requested.join(', ')})`;
}

/**
 * The notice for every column upstream reported with the unit `"undefined"` on a tool
 * that takes `models`: the model-suffixed ones through {@link describeModelUnserved}, the
 * rest as a name the endpoint parsed but serves no data for — typically a variable another
 * endpoint carries, such as `pm2_5` or `wave_height` on the forecast endpoint. A name sent
 * under the wrong cadence is not this case: upstream rejects it with HTTP 400. Once
 * `models` was sent, the model that answered is the other thing that can leave a plain
 * column empty: the selected one, or on a 2+-model call the one upstream kept. `undefined`
 * when `columns` is empty.
 *
 * @param wording.server - What serves the data, in the sentence: `the endpoint`, `the archive`.
 * @param wording.servedBy - Where the kinds of variable this endpoint parses but does not
 * serve are read, e.g. `air-quality variables (pm2_5, …) from openmeteo_get_air_quality`.
 */
export function describeUnservedColumns(
  columns: readonly string[],
  selection: ModelSelection,
  wording: { readonly server: string; readonly servedBy: string },
): string | undefined {
  const unattributed = columns.filter((column) => !columnModel(column, selection));
  const [names, it] = unattributed.length === 1 ? ['that name', 'it'] : ['those names', 'them'];
  const requested = [...new Set(selection.models)];
  const answered = requested.length === 0 ? undefined : describeAnsweringModel(requested);
  const unservedSentence =
    unattributed.length > 0
      ? `${unattributed.join(', ')} returned no data — Open-Meteo reported the unit as "undefined", which means ${wording.server} parsed ${names} but serves no data for ${it}${answered ? `, or ${answered} does not serve ${it}` : ''}. Drop ${it}${answered ? `, read ${it} from another model` : ''}, or request ${it} from the tool that serves that kind of variable: ${wording.servedBy}.`
      : undefined;
  return (
    [describeModelUnserved(columns, selection), unservedSentence].filter(Boolean).join(' ') ||
    undefined
  );
}

/** Non-astronomical columns with real units whose non-null values represent weather data. */
function weatherColumns(
  block: ColumnarBlock | undefined,
  units: UnitsMap | undefined,
): readonly (readonly (number | string | null)[])[] {
  if (!block) return [];
  const columns: (number | string | null)[][] = [];
  for (const [column, values] of Object.entries(block)) {
    if (column === 'time' || units?.[column] === 'undefined' || isAstronomicalColumn(column)) {
      continue;
    }
    columns.push(values);
  }
  return columns;
}

/** Inputs for {@link describeHistoricalForecastRows}. */
export interface HistoricalForecastInput {
  /** HTTP `Date` header instant attached by `OpenMeteoService.getHistorical()`. */
  readonly answeredAt?: Date | undefined;
  readonly daily?: ColumnarBlock | undefined;
  readonly dailyUnits?: UnitsMap | undefined;
  /** Hourly block with offset-suffixed timestamps produced by `applyInstantOffsets`. */
  readonly hourly?: ColumnarBlock | undefined;
  readonly hourlyUnits?: UnitsMap | undefined;
  readonly utcOffsetSeconds: number;
}

/**
 * Notice when an `openmeteo_get_historical` response includes non-null weather values from
 * forecast runs rather than historical observations (Best Match and `ecmwf_ifs` answer
 * through the end of the current UTC day from the latest IFS forecast run).
 *
 * Uses `answeredAt` from Open-Meteo's HTTP `Date` header — never local wall-clock time;
 * returns `undefined` when `answeredAt` is absent. Ignores astronomical columns
 * ({@link isAstronomicalColumn}) and `"undefined"`-unit columns so lagging models stay
 * quiet on their trailing null days. Must run after `applyInstantOffsets` (for offset-suffixed hourly instants)
 * and after `maskPrecipitationHours` (so zero-filled `precipitation_hours` on lag days
 * are already null).
 */
export function describeHistoricalForecastRows(input: HistoricalForecastInput): string | undefined {
  const { answeredAt, daily, dailyUnits, hourly, hourlyUnits, utcOffsetSeconds } = input;
  if (!answeredAt || Number.isNaN(answeredAt.getTime()) || !Number.isFinite(utcOffsetSeconds)) {
    return;
  }

  const answeredMs = answeredAt.getTime();
  const answeredIso = answeredAt.toISOString().replace(/\.\d{3}Z$/, 'Z');
  const clauses: string[] = [];

  const hourlyCols = weatherColumns(hourly, hourlyUnits);
  if (hourly && hourlyCols.length > 0) {
    let count = 0;
    let first: string | undefined;
    let last: string | undefined;
    for (const [row, time] of hourly.time.entries()) {
      const instantMs = Date.parse(time);
      if (Number.isNaN(instantMs) || instantMs <= answeredMs) continue;
      if (hourlyCols.some((values) => values[row] != null)) {
        count += 1;
        first ??= time;
        last = time;
      }
    }
    if (count > 0 && first !== undefined && last !== undefined) {
      clauses.push(
        count === 1
          ? `hourly row ${first} (after response time)`
          : `${count} hourly rows (${first} to ${last}, after response time)`,
      );
    }
  }

  const dailyCols = weatherColumns(daily, dailyUnits);
  if (daily && dailyCols.length > 0) {
    // Open-Meteo bounds daily rows at utc_offset_seconds (the zone's offset at answeredAt).
    const localToday = new Date(answeredMs + utcOffsetSeconds * 1000).toISOString().slice(0, 10);
    let inProgressDate: string | undefined;
    const futureDates: string[] = [];
    for (const [row, date] of daily.time.entries()) {
      if (date < localToday) continue;
      if (!dailyCols.some((values) => values[row] != null)) continue;
      if (date === localToday) inProgressDate = date;
      else futureDates.push(date);
    }
    if (inProgressDate !== undefined) {
      clauses.push(
        `daily row ${inProgressDate} (local day still in progress — incomplete, mixes forecast hours)`,
      );
    }
    if (futureDates.length > 0) {
      clauses.push(
        futureDates.length === 1
          ? `daily row ${futureDates[0]} (local day not yet started — entirely forecast)`
          : `daily rows ${futureDates[0]} to ${futureDates.at(-1)} (local days not yet started — entirely forecast)`,
      );
    }
  }

  if (clauses.length === 0) return;
  return `This archive response includes forecast data (Open-Meteo answered at ${answeredIso}): ${clauses.join('; ')}.`;
}

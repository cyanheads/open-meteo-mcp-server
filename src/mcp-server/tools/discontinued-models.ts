/**
 * @fileoverview The nulls a model leaves because Open-Meteo stopped updating it.
 *
 * A model in {@link DISCONTINUED_MODELS} still resolves, and every endpoint that takes
 * `models` answers it with HTTP 200: values up to its last data, then nulls under a real
 * unit, with nothing in the response to say why. The coverage analysis would put them on
 * the location, the window, or the lead time and send the caller looking for another
 * coordinate. This module decides which of them the discontinuation explains and words the
 * sentence that says so.
 *
 * Two dates decide, and one is shown. The documented `endedOn` is the date a caller can
 * check. The measured `lastDataOn` is up to 12 days later, since the last runs forecast past
 * the end, so a column that is null throughout a window reaching back to it has some other
 * cause too: a variable or lead time the model never had.
 *
 * The catalog can be out of date in one direction: a model can start running again. A value
 * dated past its last data says so, and {@link findDiscontinued} then leaves it out.
 *
 * @module mcp-server/tools/discontinued-models
 */

import type { ColumnarBlock } from '@/services/open-meteo/types.js';
import { isAstronomicalColumn } from './astronomical-columns.js';
import { DAY_MS, nextDate, utcDate } from './date-runs.js';
import { DISCONTINUED_MODELS, type DiscontinuedModel } from './model-catalog.js';
import { columnModel, isVariableColumn, type RequestedColumns } from './model-columns.js';

/** The requested models Open-Meteo has discontinued, and what their nulls are read against. */
export interface DiscontinuedInRequest {
  /** By name, in the order requested; a model this response shows running is not here. */
  readonly ended: ReadonlyMap<string, DiscontinuedModel>;
  /** Every distinct requested model: the ones a plain column can have come from. */
  readonly requested: readonly string[];
  /** The offset daily rows start at 00:00 of. */
  readonly utcOffsetSeconds: number;
}

/** The blocks of a response, sub-daily times already offset-suffixed by `applyInstantOffsets`. */
export interface DatedBlocks {
  readonly current?: Record<string, unknown> | undefined;
  readonly daily?: ColumnarBlock | undefined;
  readonly hourly?: ColumnarBlock | undefined;
  readonly minutely_15?: ColumnarBlock | undefined;
  readonly utcOffsetSeconds: number;
}

/** What a column with null rows owes to discontinued models. */
export interface DiscontinuedNulls {
  /** The discontinued models the column came from, or on a plain column can have come from. */
  readonly models: readonly string[];
  /** Set when the discontinuation accounts for every null, so no other cause is worth naming. */
  readonly onlyCause?: true;
}

/** A column with null rows, as the coverage analysis read it. */
export interface NullColumn {
  /** The model it spells; absent on a plain column. */
  readonly model: string | undefined;
  /** Another requested model returned values for the same variable. */
  readonly servedByAnother: boolean;
  /** Null rows after the last value; absent when no row has one. */
  readonly trailingNullRows: number | undefined;
}

/**
 * Weather variables Open-Meteo answers with `0` where the model holds nothing. Probed on
 * 2026-12-22 over every catalog name of the forecast and ensemble endpoints on the seven
 * discontinued models: beside the astronomical ones, these alone came back filled.
 */
const FALSE_ZERO_VARIABLES = ['evapotranspiration', 'precipitation_hours'] as const;

/** True for a column whose values say nothing about whether its model still runs. */
function isFilledRegardless(column: string): boolean {
  return (
    isAstronomicalColumn(column) ||
    FALSE_ZERO_VARIABLES.some((name) => isVariableColumn(column, name))
  );
}

/** The last GMT day a model is known to have held data on. */
const lastDay = ({ endedOn, lastDataOn }: DiscontinuedModel): string => lastDataOn ?? endedOn;

/**
 * The discontinued models among `requested`, or `undefined` when there are none, so a call
 * that names only live models is analysed as if this module did not exist.
 *
 * A model with a value dated more than a day after its last known data is running again and
 * is left out for the whole response. The day of slack covers zones ahead of GMT, whose
 * dates run ahead of the catalog's. A value in a plain column counts for every requested
 * model, since any of them can have produced it.
 *
 * @param grouping - Reduces a member column to its model's own (`byEnsembleVariable`).
 */
export function findDiscontinued(
  requested: RequestedColumns,
  { current, daily, hourly, minutely_15: minutely15, utcOffsetSeconds }: DatedBlocks,
  grouping: (column: string) => string,
): DiscontinuedInRequest | undefined {
  const models = [...new Set(requested.models)];
  const ended = new Map(
    models.flatMap((model) => {
      const entry = DISCONTINUED_MODELS.get(model);
      return entry ? [[model, entry] as const] : [];
    }),
  );
  if (ended.size === 0) return;

  const dated: [column: string, date: string][] = [];
  for (const [column, value] of Object.entries(current ?? {})) {
    if (column === 'time' || column === 'interval' || value === null) continue;
    dated.push([column, String(current?.time)]);
  }
  for (const block of [hourly, minutely15, daily]) {
    if (!block) continue;
    for (const [column, values] of Object.entries(block)) {
      const last = values.findLastIndex((value) => value !== null);
      const time = block.time[last];
      if (column !== 'time' && time !== undefined) dated.push([column, time]);
    }
  }
  for (const [column, time] of dated) {
    if (isFilledRegardless(column)) continue;
    const owner = columnModel(grouping(column), requested);
    for (const model of owner === undefined ? models : [owner]) {
      const entry = ended.get(model);
      if (entry && time.slice(0, 10) > nextDate(lastDay(entry))) ended.delete(model);
    }
  }
  return ended.size > 0 ? { ended, requested: models, utcOffsetSeconds } : undefined;
}

/**
 * What the nulls of `column` owe to a discontinued model, or `undefined` when nothing:
 *   - Null in every row of a window that starts after the last data of every model it can
 *     have come from: the discontinuation is the only cause, unless another requested model
 *     has the variable, which is the better remedy.
 *   - Null in every row of a window that starts earlier and ends after it: the model had
 *     data and none for this variable, so the discontinuation is a fact beside that cause.
 *   - Values and then nulls, in a window whose last date is after the documented one: a
 *     fact beside the end the data itself shows.
 *
 * Nulls before or between values, and a window that ends by the last data, have another
 * cause and get none of this.
 */
export function discontinuedNulls(
  { model, servedByAnother, trailingNullRows }: NullColumn,
  times: readonly string[],
  { ended, requested, utcOffsetSeconds }: DiscontinuedInRequest,
): DiscontinuedNulls | undefined {
  const first = times[0];
  const last = times.at(-1);
  if (first === undefined || last === undefined) return;
  const candidates = model === undefined ? requested : [model];
  const endedWhere = (holds: (entry: DiscontinuedModel) => boolean): string[] =>
    candidates.filter((name) => {
      const entry = ended.get(name);
      return entry !== undefined && holds(entry);
    });

  if (trailingNullRows !== undefined) {
    if (trailingNullRows === 0) return;
    const models = endedWhere(({ endedOn }) => last.slice(0, 10) > endedOn);
    return models.length > 0 ? { models } : undefined;
  }
  const startsOn = gmtDates(first, utcOffsetSeconds).start;
  const endsOn = gmtDates(last, utcOffsetSeconds).end;
  const models = endedWhere((entry) => endsOn > lastDay(entry));
  if (models.length === 0) return;
  const pastAll = endedWhere((entry) => startsOn > lastDay(entry)).length === candidates.length;
  return pastAll && !servedByAnother ? { models, onlyCause: true } : { models };
}

/**
 * The GMT dates a row starts and ends on: one instant for an hourly row, and for a daily one
 * the 24 hours from 00:00 at `utcOffsetSeconds`, which straddle two GMT dates in every zone
 * but GMT's.
 */
function gmtDates(time: string, utcOffsetSeconds: number): { end: string; start: string } {
  if (time.length > 10) {
    const date = utcDate(Date.parse(time));
    return { end: date, start: date };
  }
  const start = Date.parse(time) - utcOffsetSeconds * 1000;
  return { end: utcDate(start + DAY_MS - 1), start: utcDate(start) };
}

/**
 * The sentence naming each of `models`, at least one, with the date Open-Meteo gives for it:
 * `Open-Meteo lists kma_gdps as discontinued on 2026-03-31, so it has no current or forecast
 * data.` It claims nothing about the days after that date, since the last runs still hold
 * values on some of them.
 */
export function discontinuedSentence(
  models: ReadonlySet<string>,
  { ended }: DiscontinuedInRequest,
): string {
  const listed = [...ended]
    .filter(([model]) => models.has(model))
    .map(([model, { endedOn }], i) => `${model}${i === 0 ? ' as discontinued' : ''} on ${endedOn}`);
  const last = listed.pop();
  const names = listed.length > 0 ? `${listed.join(', ')} and ${last}` : last;
  return `Open-Meteo lists ${names}, so ${models.size === 1 ? 'it has' : 'they have'} no current or forecast data.`;
}

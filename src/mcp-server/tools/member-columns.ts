/**
 * @fileoverview Reading the per-member columns of an ensemble response. Neither the
 * Ensemble API nor the GloFAS Flood API (with `ensemble=true`) returns member metadata:
 * member identity lives only in the column names — `<variable>_memberNN` for one model,
 * `<variable>_memberNN_<model>` beside another — so {@link readColumn} parses a column,
 * {@link membersByModel} collects the members each model returned,
 * {@link countMembers} totals them, and {@link describeModelColumns} explains a
 * multi-model table's naming. Shared by
 * `openmeteo_get_ensemble` and `openmeteo_get_flood`, which report `member_count` the
 * same way.
 * @module mcp-server/tools/member-columns
 */

import type { ColumnarBlock } from '@/services/open-meteo/types.js';
import { modelSuffixes } from './model-columns.js';

/** What one column of an ensemble response spells. */
export interface EnsembleColumn {
  /** The perturbed member, e.g. `01`; absent on a control-run column. */
  readonly member?: string;
  /** The requested model the column ends in; absent on a plain column. */
  readonly model?: string;
  readonly variable: string;
}

/**
 * Reads `column` against the requested `models`. Beside another model upstream ends
 * every column in its model's name — `<variable>_<model>` for the control run and
 * `<variable>_memberNN_<model>` for member NN (with `_archive_best_match` and
 * `_marine_best_match` also mapping to `best_match`, matching `model-columns.ts`) — and
 * for one model it leaves the name off: `<variable>` and `<variable>_memberNN`. A
 * response to several models can still carry plain columns, when upstream dropped every
 * model but one. The longest matching suffix wins, so a requested `gefs025` never claims
 * an `ncep_gefs025` column and `_archive_best_match` beats `_best_match`.
 */
export function readColumn(column: string, models: readonly string[]): EnsembleColumn {
  let model: string | undefined;
  let suffixLength = 0;
  if (models.length > 1) {
    for (const name of models) {
      for (const suffix of modelSuffixes(name)) {
        if (column.endsWith(suffix) && suffix.length > suffixLength) {
          model = name;
          suffixLength = suffix.length;
        }
      }
    }
  }
  const rest = model === undefined ? column : column.slice(0, -suffixLength);
  const match = /_member(\d+)$/.exec(rest);
  return {
    variable: match ? rest.slice(0, match.index) : rest,
    ...(match?.[1] !== undefined && { member: match[1] }),
    ...(model !== undefined && { model }),
  };
}

/**
 * The perturbed members each model returned, read from the `_memberNN` in the column
 * names — the API envelope carries no member metadata. Keyed by the model a column ends
 * in, in the order the response lists them, or by `undefined` for plain member columns; a
 * model whose columns carry no member still gets an entry. A member counts once however
 * many variables and cadences carry it.
 */
export function membersByModel(
  models: readonly string[],
  ...blocks: (ColumnarBlock | undefined)[]
): Map<string | undefined, Set<string>> {
  const members = new Map<string | undefined, Set<string>>();
  for (const block of blocks) {
    for (const column of Object.keys(block ?? {})) {
      const { member, model } = readColumn(column, models);
      if (member === undefined && model === undefined) continue;
      const set = members.get(model) ?? new Set<string>();
      if (member !== undefined) set.add(member);
      members.set(model, set);
    }
  }
  return members;
}

/**
 * The members across every model in `members`, which is `member_count`, or `undefined`
 * when no column carried one.
 */
export function countMembers(
  members: ReadonlyMap<string | undefined, ReadonlySet<string>>,
): number | undefined {
  const total = [...members.values()].reduce((sum, set) => sum + set.size, 0);
  return total > 0 ? total : undefined;
}

/**
 * The sentence that makes a multi-model table readable: how upstream named its columns,
 * and how many members each model returned. `members` is {@link membersByModel} over the
 * same `models` and `blocks`. The example is the first member column the response holds,
 * never one built from a requested name: `sunrise`, other astronomical variables, and
 * ensemble mean models come back once per model, with no member columns to point to.
 * `undefined` when no column ends in a model's name — one model, or the one upstream left
 * after dropping the rest, which `describeDroppedModels` reports instead.
 */
export function describeModelColumns(
  members: ReadonlyMap<string | undefined, ReadonlySet<string>>,
  models: readonly string[],
  ...blocks: (ColumnarBlock | undefined)[]
): string | undefined {
  const perModel = [...members].flatMap(([model, set]) =>
    model === undefined ? [] : [`${model} ${set.size}`],
  );
  if (perModel.length === 0) return;
  const lead = `This response carries ${perModel.length} ensemble models, so every column ends in the name of its model`;
  for (const column of blocks.flatMap((block) => Object.keys(block ?? {}))) {
    const { member, model, variable } = readColumn(column, models);
    if (member === undefined || model === undefined) continue;
    return `${lead}: ${variable}_${model} is the control run of ${model} and ${column} its member ${member}. Members per model, control runs not counted: ${perModel.join(', ')}; member_count is their sum.`;
  }
  return `${lead}. No column in this response carries individual members, so there is no member_count.`;
}

/**
 * @fileoverview Which requested model a response column belongs to. With one model every
 * endpoint keeps plain variable names; beside another it ends each hourly and daily column
 * in the model's name, spelled as it was sent, and nothing else in the response says which
 * model answered. The notices that name a model read it here.
 * @module mcp-server/tools/model-columns
 */

/** What a request's columns are read against: the models, and the variables they fan out over. */
export interface RequestedColumns {
  /** The requested models, as sent; `undefined` when the caller selected none. */
  readonly models: readonly string[] | undefined;
  /** Every requested hourly and daily variable, under the name its column comes back with. */
  readonly variables: readonly string[];
}

/** The requested model and variable a model-suffixed column spells. */
export interface ColumnSource {
  readonly model: string;
  readonly variable: string;
}

/**
 * The suffixes a requested model's columns carry. Beside another model the archive
 * names Best Match's columns `<variable>_archive_best_match` and the marine endpoint
 * `<variable>_marine_best_match`, where the forecast endpoint names them
 * `<variable>_best_match`.
 */
export function modelSuffixes(model: string): readonly string[] {
  return model === 'best_match'
    ? ['_best_match', '_archive_best_match', '_marine_best_match']
    : [`_${model}`];
}

/**
 * True when `column` is `variable`'s own or one suffixed for it (`sunrise_era5`,
 * `is_day_previous_day1`). A variable whose name extends `variable` with `_` matches too,
 * so ask only about one no other published name starts with.
 */
export function isVariableColumn(column: string, variable: string): boolean {
  return column === variable || column.startsWith(`${variable}_`);
}

/** The requested model a column suffix spells, or the suffix's own text when none matches. */
export function suffixModel(suffix: string, models: readonly string[] | undefined): string {
  return models?.find((model) => modelSuffixes(model).includes(suffix)) ?? suffix.slice(1);
}

/**
 * The requested model and variable `column` belongs to. With 2+ models the forecast,
 * archive, climate, and marine endpoints name every hourly and daily column
 * `<variable><suffix>` (see {@link modelSuffixes}), so a column is attributed only when
 * it spells exactly one requested variable–model pair — a bare suffix match would give
 * `temperature_2m_gfs_seamless` to a requested `seamless` too. `undefined` for a bare
 * column, an unrecognized one, or a selection of fewer than two models (whose columns
 * carry plain names).
 */
export function columnSource(
  column: string,
  { models, variables }: RequestedColumns,
): ColumnSource | undefined {
  if (!models || models.length < 2) return;
  for (const model of models) {
    for (const suffix of modelSuffixes(model)) {
      const variable = column.slice(0, -suffix.length);
      if (column.endsWith(suffix) && variables.includes(variable)) return { model, variable };
    }
  }
  return;
}

/** The requested model a column belongs to — {@link columnSource}'s model. */
export function columnModel(column: string, requested: RequestedColumns): string | undefined {
  return columnSource(column, requested)?.model;
}

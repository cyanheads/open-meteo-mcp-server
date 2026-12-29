/**
 * @fileoverview Null-masking for the hourly and current `evapotranspiration` values
 * Open-Meteo derives with the wrong sign, or from no data at all.
 *
 * Open-Meteo stores no evapotranspiration. It computes
 * `max(latent_heat_flux × −3600 / 2.5e6, 0)`, which takes a negative flux as evaporation.
 * ICON reports it that way; the NCEP models report the opposite, so their evaporation comes
 * back as `0` and their condensation as a small positive value. `best_match` is NCEP data
 * throughout the continental US and past ICON's horizon elsewhere, and the response does not
 * say where. The ensemble endpoint also answers `0` where the flux is null.
 *
 * The flux tells the false values apart, so {@link withFluxForEvapotranspiration} adds it to a
 * list that names `evapotranspiration` without it, and {@link maskEvapotranspiration} reads
 * each column against its own flux and drops an added one. A value becomes null where:
 *   1. it is 0 and the flux is null, on any model: nothing was computed;
 *   2. it is 0 and the flux is positive, on `best_match` and NCEP models. Under ICON that is
 *      dew and the 0 is right, but on `best_match` nothing separates the two;
 *   3. it is above 0 and the flux negative, on a named NCEP model whose hourly flux column
 *      sums above 0 (applying to `current` as well when the same response carries that hourly
 *      flux column). A column of net condensation or a standalone `current` instant proves
 *      nothing about the sign and is left in place, carrying a condensation notice on named
 *      NCEP models.
 *
 * Null, never the value recomputed: on `best_match` the source of a row is unknown, and no
 * rule nulls NCEP's evaporation once Open-Meteo returns it correctly, where a flipped sign
 * would start corrupting it.
 *
 * Rule 1 is missing data and rules 2 and 3 are not, so the mask returns the envelope at both
 * points: the coverage notices read `covered`, everything else reads `data`.
 *
 * @module mcp-server/tools/evapotranspiration
 */

import type {
  ColumnarBlock,
  CurrentBlock,
  TimeRecord,
  UnitsMap,
} from '@/services/open-meteo/types.js';
import { readColumn } from './member-columns.js';

const EVAPOTRANSPIRATION = 'evapotranspiration';
const FLUX = 'latent_heat_flux';
const BEST_MATCH = 'best_match';

/** An outgoing variable list, and whether `latent_heat_flux` was added to it. */
export interface VariablesWithFlux {
  readonly addedFlux: boolean;
  readonly variables: string[] | undefined;
}

/** True when `variables` asks for `name`, which `_previous_day0` comes back under as well. */
const asksFor = (variables: readonly string[], name: string): boolean =>
  variables.includes(name) || variables.includes(`${name}_previous_day0`);

/**
 * Append `latent_heat_flux` to an outgoing `hourly` or `current` list that asks for
 * `evapotranspiration` without it, keeping upstream traffic at one request per tool call.
 * Longer leads need none: `_previous_day1` through `_previous_day7` are null on every model.
 */
export function withFluxForEvapotranspiration(variables: string[] | undefined): VariablesWithFlux {
  if (!variables || !asksFor(variables, EVAPOTRANSPIRATION) || asksFor(variables, FLUX)) {
    return { addedFlux: false, variables };
  }
  return { addedFlux: true, variables: [...variables, FLUX] };
}

/** The envelope slice {@link maskEvapotranspiration} reads and returns updated copies of. */
export interface EvapotranspirationEnvelope {
  current?: CurrentBlock;
  current_units?: UnitsMap;
  hourly?: ColumnarBlock;
  hourly_units?: UnitsMap;
  minutely_15?: ColumnarBlock;
  minutely_15_units?: UnitsMap;
}

/** The values rules 2 and 3 nulled in one block, or unwithheld NCEP condensation left in it. */
export interface WithheldValues {
  readonly cadence: 'current' | 'hourly' | 'minutely_15';
  /** Set when a value above 0 that can be NCEP condensation is still in a column counted here. */
  readonly condensationLeft?: true;
  /**
   * Other named NCEP models in this block with no withheld values of their own whose values
   * above 0 can still be condensation (present only alongside `count > 0` from other models).
   */
  readonly condensationModels?: readonly string[];
  readonly count: number;
  /** The first row holding a withheld value; absent when `count` is 0. */
  readonly firstRow?: number;
  /** The models they came from, or with `unattributed` every model they can have come from. */
  readonly models: readonly string[];
  /** The values Open-Meteo returned for `models`, withheld ones included. */
  readonly total: number;
  /** Set when several models were requested and the one that answered is not named. */
  readonly unattributed?: true;
}

/** What {@link maskEvapotranspiration} makes of an envelope. */
export interface MaskedEvapotranspiration<E> {
  /** After rule 1 alone, for the coverage notices: every null in it is missing data. */
  readonly covered: E;
  /** After every rule: what the caller gets. */
  readonly data: E;
  /** One entry per block with a withheld value. */
  readonly withheld: readonly WithheldValues[];
}

/**
 * Null the false `evapotranspiration` values of `envelope`'s hourly, 15-minute, and current
 * blocks, by the rules above, and drop the `latent_heat_flux` columns and units of each block
 * `addedFlux` is set for. `models` is the list as sent, repeats included, since a repeated
 * name makes upstream suffix its columns; `undefined` reads as `best_match`. The input
 * envelope is left untouched.
 */
export function maskEvapotranspiration<E extends EvapotranspirationEnvelope>(
  envelope: E,
  models: readonly string[] | undefined,
  addedFlux: {
    readonly current?: boolean;
    readonly hourly: boolean;
    readonly minutely_15?: boolean;
  },
): MaskedEvapotranspiration<E> {
  const {
    current,
    current_units: currentUnits,
    hourly,
    hourly_units: hourlyUnits,
    minutely_15: minutely15,
    minutely_15_units: minutely15Units,
  } = envelope;
  const sent = models ?? [];
  const maskedHourly = hourly && maskColumns('hourly', hourly, sent, addedFlux.hourly);
  const maskedMinutely15 =
    minutely15 && maskColumns('minutely_15', minutely15, sent, addedFlux.minutely_15 ?? false);
  const currentReversed =
    current !== undefined &&
    (seriesProvesCurrentReversed(hourly, sent) || seriesProvesCurrentReversed(minutely15, sent));
  const maskedCurrent =
    current &&
    maskColumns(
      'current',
      Object.fromEntries(Object.entries(current).map(([key, value]) => [key, [value]])),
      sent,
      addedFlux.current ?? false,
      currentReversed,
    );
  if (!maskedHourly && !maskedMinutely15 && !maskedCurrent) {
    return { covered: envelope, data: envelope, withheld: [] };
  }

  const keptUnits = (units: UnitsMap): UnitsMap =>
    Object.fromEntries(Object.entries(units).filter(([column]) => !isFluxColumn(column, sent)));
  const rebuilt = (step: 'covered' | 'data'): E => ({
    ...envelope,
    ...(maskedHourly && { hourly: { ...maskedHourly[step], time: hourly.time } }),
    ...(addedFlux.hourly && hourlyUnits && { hourly_units: keptUnits(hourlyUnits) }),
    ...(maskedMinutely15 && {
      minutely_15: { ...maskedMinutely15[step], time: minutely15.time },
    }),
    ...(addedFlux.minutely_15 &&
      minutely15Units && { minutely_15_units: keptUnits(minutely15Units) }),
    ...(maskedCurrent && {
      current: {
        ...Object.fromEntries(
          Object.entries(maskedCurrent[step]).map(([key, values]) => [key, values[0] ?? null]),
        ),
        interval: current.interval,
        time: current.time,
      },
    }),
    ...(addedFlux.current && currentUnits && { current_units: keptUnits(currentUnits) }),
  });
  return {
    covered: rebuilt('covered'),
    data: rebuilt('data'),
    withheld: [maskedHourly?.withheld, maskedMinutely15?.withheld, maskedCurrent?.withheld].filter(
      (block) => block !== undefined,
    ),
  };
}

type Columns = Record<string, (number | string | null)[]>;

/** One block's columns at both points, and what rules 2 and 3 nulled. */
interface MaskedColumns {
  readonly covered: Columns;
  readonly data: Columns;
  readonly withheld: WithheldValues | undefined;
}

/** True for `latent_heat_flux`, plain or member- and model-suffixed, and for no lead-day column. */
const isFluxColumn = (column: string, models: readonly string[]): boolean =>
  readColumn(column, models).variable === FLUX;

/** True for an NCEP model (`ncep_*` or legacy `gfs*` alias), which reports evaporation as a positive flux. */
export const isNcepModel = (model: string): boolean =>
  model.startsWith('ncep_') || model.startsWith('gfs');

/** True when `models` names at least one NCEP model. */
export const hasNcepModel = (models: readonly string[] | undefined): boolean =>
  models?.some(isNcepModel) ?? false;

/** True where a column from one of `candidates` can carry NCEP data. */
const canBeNcep = (candidates: readonly string[]): boolean =>
  candidates.some((model) => model === BEST_MATCH || isNcepModel(model));

/** Sum of numeric entries in a flux column. */
const sumFlux = (flux: readonly (number | string | null)[]): number =>
  flux.reduce<number>((sum, w) => sum + (typeof w === 'number' ? w : 0), 0);

/**
 * True when a series block (`hourly` or `minutely_15`) carries a `latent_heat_flux` column
 * for the single named NCEP model behind `current` whose values sum above 0, proving reversed
 * sign for `current` too. Handles single-model plain `latent_heat_flux` and repeated-model
 * suffixed `latent_heat_flux_<model>`, including calls that asked for series `latent_heat_flux`
 * without series `evapotranspiration`.
 */
function seriesProvesCurrentReversed(
  series: ColumnarBlock | undefined,
  models: readonly string[],
): boolean {
  if (!series || models.length === 0) return false;
  const requested = [...new Set(models)];
  const [target] = requested;
  if (requested.length !== 1 || target === undefined || !isNcepModel(target)) return false;
  for (const [column, values] of Object.entries(series)) {
    const { member, model, variable } = readColumn(column, models);
    if (variable !== FLUX || member !== undefined) continue;
    if (model !== undefined && model !== target) continue;
    if (sumFlux(values) > 0) return true;
  }
  return false;
}

/** {@link maskEvapotranspiration} over one block; `undefined` when it changes nothing there. */
function maskColumns(
  cadence: WithheldValues['cadence'],
  columns: Columns,
  models: readonly string[],
  dropFlux: boolean,
  reversedFromSeries = false,
): MaskedColumns | undefined {
  /** The models a plain column can have come from. */
  const requested = models.length > 0 ? [...new Set(models)] : [BEST_MATCH];
  const covered: Columns = {};
  const data: Columns = {};
  /** By the model a column ends in, `undefined` for plain ones. */
  const tallies = new Map<
    string | undefined,
    {
      condensationLeft: boolean;
      count: number;
      firstRow: number;
      ncepCondensation: boolean;
      total: number;
    }
  >();

  for (const [column, values] of Object.entries(columns)) {
    if (dropFlux && isFluxColumn(column, models)) continue;
    const { model, variable } = readColumn(column, models);
    const flux =
      variable === EVAPOTRANSPIRATION
        ? columns[`${FLUX}${column.slice(EVAPOTRANSPIRATION.length)}`]
        : undefined;
    if (!flux) {
      covered[column] = values;
      data[column] = values;
      continue;
    }

    const present = values.map((value, row) => (value === 0 && flux[row] == null ? null : value));
    const candidates = model === undefined ? requested : [model];
    const isNcepPossible = canBeNcep(candidates);
    const isNamedNcep = candidates.every(isNcepModel);
    const isFalse = falseValueTest(candidates, flux, cadence, reversedFromSeries);
    const tally = tallies.get(model) ?? {
      condensationLeft: false,
      count: 0,
      firstRow: Number.POSITIVE_INFINITY,
      ncepCondensation: false,
      total: 0,
    };
    tallies.set(model, tally);
    covered[column] = present;
    data[column] = present.map((value, row) => {
      if (value === null) return null;
      tally.total += 1;
      if (!isFalse(value, row)) {
        const w = flux[row];
        if (typeof value === 'number' && typeof w === 'number' && value > 0 && w < 0) {
          if (isNcepPossible) tally.condensationLeft = true;
          if (isNamedNcep) tally.ncepCondensation = true;
        }
        return value;
      }
      tally.count += 1;
      tally.firstRow = Math.min(tally.firstRow, row);
      return null;
    });
  }
  if (tallies.size === 0 && !dropFlux) return;

  const hit = [...tallies].filter(([, { count }]) => count > 0);
  const condensationOnly = [...tallies].filter(
    ([, { count, ncepCondensation }]) => count === 0 && ncepCondensation,
  );
  if (hit.length === 0 && condensationOnly.length === 0) {
    return { covered, data, withheld: undefined };
  }
  if (hit.length === 0) {
    const named = condensationOnly.map(([model]) => model).filter((model) => model !== undefined);
    return {
      covered,
      data,
      withheld: {
        cadence,
        condensationLeft: true,
        count: 0,
        models: named.length > 0 ? named : requested,
        total: condensationOnly.reduce((sum, [, { total }]) => sum + total, 0),
        ...(named.length === 0 && requested.length > 1 && { unattributed: true }),
      },
    };
  }
  const named = hit.map(([model]) => model).filter((model) => model !== undefined);
  const condensationModels = condensationOnly
    .map(([model]) => model)
    .filter((model) => model !== undefined);
  return {
    covered,
    data,
    withheld: {
      cadence,
      ...(hit.some(([, { condensationLeft }]) => condensationLeft) && { condensationLeft: true }),
      ...(condensationModels.length > 0 && { condensationModels }),
      count: hit.reduce((sum, [, { count }]) => sum + count, 0),
      firstRow: Math.min(...hit.map(([, { firstRow }]) => firstRow)),
      models: named.length > 0 ? named : requested,
      total: hit.reduce((sum, [, { total }]) => sum + total, 0),
      ...(named.length === 0 && requested.length > 1 && { unattributed: true }),
    },
  };
}

/**
 * Rules 2 and 3 for one column, whose values came from one of `candidates`: rule 2 where any
 * of them can carry NCEP data, rule 3 only where all of them do.
 */
function falseValueTest(
  candidates: readonly string[],
  flux: readonly (number | string | null)[],
  cadence: WithheldValues['cadence'],
  reversedFromSeries: boolean,
): (value: number | string, row: number) => boolean {
  const zeroCanBeEvaporation = canBeNcep(candidates);
  const isReversed =
    candidates.every(isNcepModel) &&
    (cadence === 'current' ? reversedFromSeries : sumFlux(flux) > 0);
  return (value, row) => {
    const w = flux[row];
    if (typeof value !== 'number' || typeof w !== 'number') return false;
    return (zeroCanBeEvaporation && value === 0 && w > 0) || (isReversed && value > 0 && w < 0);
  };
}

/**
 * The models whose series (`hourly` or `minutely_15`) `evapotranspiration` was withheld or
 * holds unverified NCEP condensation, under that variable, for the notices that say which
 * model to read a missing variable from.
 */
export function withheldSources(
  withheld: readonly WithheldValues[],
): ReadonlyMap<string, ReadonlySet<string>> {
  const models = withheld.flatMap((block) =>
    block.cadence === 'hourly' || block.cadence === 'minutely_15'
      ? [...block.models, ...(block.condensationModels ?? [])]
      : [],
  );
  return new Map([[EVAPOTRANSPIRATION, new Set(models)]]);
}

/** Human-readable cadence adjective for a series block. */
const seriesCadenceLabel = (cadence: WithheldValues['cadence']): string =>
  cadence === 'minutely_15' ? '15-minute' : 'hourly';

const capitalize = (text: string): string => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;

/**
 * Trailing sentence when a response with withheld values also leaves positive values that
 * can be NCEP condensation — in the same withheld columns, in another NCEP model's
 * condensation-only series columns, or in an unwithheld cadence.
 */
function describeExtraCondensation(
  nulledSeries: WithheldValues | undefined,
  condensationSeries: WithheldValues | undefined,
  condensationCurrent: boolean,
  multiModel: boolean,
): string {
  const parts: string[] = [];
  if (nulledSeries?.condensationLeft) parts.push('Values above 0 left in the same columns');
  if (nulledSeries?.condensationModels?.length) {
    parts.push(
      `values above 0 in ${seriesCadenceLabel(nulledSeries.cadence)} evapotranspiration from ${nulledSeries.condensationModels.join(', ')}`,
    );
  }
  if (condensationSeries) {
    const from = multiModel
      ? ` from ${condensationSeries.unattributed ? 'one of ' : ''}${condensationSeries.models.join(', ')}`
      : '';
    parts.push(
      `${seriesCadenceLabel(condensationSeries.cadence)} evapotranspiration values above 0${from}`,
    );
  }
  if (condensationCurrent) parts.push('the current evapotranspiration value');
  const [first, ...rest] = parts;
  if (first === undefined) return '';
  const joined =
    rest.length === 0 ? first : `${[first, ...rest.slice(0, -1)].join(', ')} and ${rest.at(-1)}`;
  return ` ${capitalize(joined)} can be that condensation.`;
}

/**
 * The notice for the values {@link maskEvapotranspiration} withheld or left in place with a
 * condensation caveat: how many, from which models when several were requested, why, and what
 * to read instead. `undefined` when there is nothing to report.
 *
 * @param requested - The caller's `models`; `undefined` when omitted.
 * @param correctModel - A model of the calling tool that serves `evapotranspiration` with the
 * right sign, with any horizon or archive qualifier (e.g.
 * `'dwd_icon_seamless (about 7 days ahead)'` or `'dwd_icon_seamless (from November 2022 on)'`).
 * The ensemble endpoint has none, so its tool omits it.
 */
export function describeWithheldEvapotranspiration(
  withheld: readonly WithheldValues[],
  requested: readonly string[] | undefined,
  correctModel?: string,
): string | undefined {
  if (withheld.length === 0) return;
  const multiModel = new Set(requested).size > 1;
  const nulledSeries = withheld.find(({ cadence, count }) => cadence !== 'current' && count > 0);
  const nulledCurrent = withheld.some(({ cadence, count }) => cadence === 'current' && count > 0);
  const condensationSeries = withheld.find(
    ({ cadence, condensationLeft, count }) =>
      cadence !== 'current' && count === 0 && condensationLeft,
  );
  const condensationCurrent = withheld.some(
    ({ cadence, condensationLeft, count }) =>
      cadence === 'current' && count === 0 && condensationLeft,
  );
  const hasNulled = nulledSeries !== undefined || nulledCurrent;

  const modelQualifier = (block: Pick<WithheldValues, 'models' | 'unattributed'>): string =>
    multiModel ? ` from ${block.unattributed ? 'one of ' : ''}${block.models.join(', ')}` : '';

  /** Its own flux changes sign with the model behind a row, so one NCEP model is named to read it from. */
  const isBlend = withheld.some(({ count, models }) => count > 0 && models.includes(BEST_MATCH));
  const blend = isBlend ? ', which best_match mixes in without saying where,' : '';
  const flux = isBlend
    ? 'latent_heat_flux from ncep_gfs_seamless instead (the raw flux, where positive is evaporation and 1 W/m² is 0.00144 mm an hour)'
    : 'latent_heat_flux instead (the raw flux: on NCEP models positive is evaporation, and 1 W/m² is 0.00144 mm an hour)';
  const reference = 'et0_fao_evapotranspiration (for a reference grass surface)';
  const alternatives = correctModel
    ? `${flux}, evapotranspiration from ${correctModel}, or ${reference}`
    : `${flux} or ${reference}`;

  if (!hasNulled) {
    if (!condensationSeries && !condensationCurrent) return;
    const [what, are, them] = condensationSeries
      ? [
          `${capitalize(seriesCadenceLabel(condensationSeries.cadence))} evapotranspiration values above 0${modelQualifier(condensationSeries)}${condensationCurrent ? ' and the current one' : ''}`,
          'are',
          'them',
        ]
      : ['The current evapotranspiration value', 'is', 'it'];
    return `${what} ${are} left in place but can be condensation rather than evaporation: Open-Meteo computes ${them} from latent_heat_flux as if negative meant evaporation, and NCEP models send the opposite sign, so their evaporation comes back as 0 and their condensation as evaporation. Read ${alternatives}.`;
  }

  const from = nulledSeries ? modelQualifier(nulledSeries) : '';
  const what = nulledSeries
    ? `${nulledSeries.count} of ${nulledSeries.total} ${seriesCadenceLabel(nulledSeries.cadence)} evapotranspiration values${from}${nulledCurrent ? ' and the current one' : ''}`
    : 'The current evapotranspiration value';
  const [are, them] =
    withheld.reduce((sum, { count }) => sum + count, 0) > 1 ? ['are', 'them'] : ['is', 'it'];
  const left = describeExtraCondensation(
    nulledSeries,
    condensationSeries,
    condensationCurrent,
    multiModel,
  );
  return `${what} ${are} withheld as null: Open-Meteo computes ${them} from latent_heat_flux as if negative meant evaporation, and NCEP models${blend} send the opposite sign, so their evaporation comes back as 0 and their condensation as evaporation.${left} Read ${alternatives}.`;
}

/**
 * Why a truncated preview starts past the first series row when withheld values are among the
 * rows it skipped, or `undefined` when none is. It takes the place of the hourly or 15-minute
 * half of `stagedPreviewSkipNotice`, which says those rows have no model data.
 *
 * @param rows - The full series records (hourly or 15-minute).
 * @param preview - The rows the preview holds, a slice of `rows`.
 * @param cadence - Which series cadence is being previewed; defaults to `'hourly'`.
 */
export function describeWithheldPreviewStart(
  withheld: readonly WithheldValues[],
  rows: readonly TimeRecord[] | undefined,
  preview: readonly TimeRecord[] | undefined,
  cadence: 'hourly' | 'minutely_15' = 'hourly',
): string | undefined {
  const block = withheld.find((entry) => entry.cadence === cadence && entry.count > 0);
  const first = preview?.[0];
  if (!block || block.firstRow === undefined || !rows || !first) return;
  const skipped = rows.indexOf(first);
  if (block.firstRow >= skipped) return;
  const label = seriesCadenceLabel(cadence);
  return `The ${label} preview starts at ${first.time}: the ${skipped === 1 ? '1 row before it holds' : `${skipped} rows before it hold`} no model value once evapotranspiration is withheld.`;
}

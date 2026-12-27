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
 *   3. it is above 0 and the flux negative, on an NCEP model whose flux over the column sums
 *      above 0. A column of net condensation proves nothing about the sign and is left alone,
 *      and so is a `current` value, which has no column to sum.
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
}

/** The values rules 2 and 3 nulled in one block. */
export interface WithheldValues {
  readonly cadence: 'current' | 'hourly';
  /** Set when a value above 0 that can be NCEP condensation is still in a column counted here. */
  readonly condensationLeft?: true;
  readonly count: number;
  /** The first row holding one. */
  readonly firstRow: number;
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
 * Null the false `evapotranspiration` values of `envelope`'s hourly and current blocks, by the
 * rules above, and drop the `latent_heat_flux` columns and units of each block `addedFlux` is
 * set for. `models` is the list as sent, repeats included, since a repeated name makes upstream
 * suffix its columns; `undefined` reads as `best_match`. The input envelope is left untouched.
 */
export function maskEvapotranspiration<E extends EvapotranspirationEnvelope>(
  envelope: E,
  models: readonly string[] | undefined,
  addedFlux: { readonly current?: boolean; readonly hourly: boolean },
): MaskedEvapotranspiration<E> {
  const { current, current_units: currentUnits, hourly, hourly_units: hourlyUnits } = envelope;
  const sent = models ?? [];
  const maskedHourly = hourly && maskColumns('hourly', hourly, sent, addedFlux.hourly);
  const maskedCurrent =
    current &&
    maskColumns(
      'current',
      Object.fromEntries(Object.entries(current).map(([key, value]) => [key, [value]])),
      sent,
      addedFlux.current ?? false,
    );
  if (!maskedHourly && !maskedCurrent) return { covered: envelope, data: envelope, withheld: [] };

  const keptUnits = (units: UnitsMap): UnitsMap =>
    Object.fromEntries(Object.entries(units).filter(([column]) => !isFluxColumn(column, sent)));
  const rebuilt = (step: 'covered' | 'data'): E => ({
    ...envelope,
    ...(maskedHourly && { hourly: { ...maskedHourly[step], time: hourly.time } }),
    ...(addedFlux.hourly && hourlyUnits && { hourly_units: keptUnits(hourlyUnits) }),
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
    withheld: [maskedHourly?.withheld, maskedCurrent?.withheld].filter(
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

/** True for a model that reports evaporation as a positive flux. */
const isNcep = (model: string): boolean => model.startsWith('ncep_') || model.startsWith('gfs');

/** True where a column from one of `candidates` can carry NCEP data. */
const canBeNcep = (candidates: readonly string[]): boolean =>
  candidates.some((model) => model === BEST_MATCH || isNcep(model));

/** {@link maskEvapotranspiration} over one block; `undefined` when it changes nothing there. */
function maskColumns(
  cadence: WithheldValues['cadence'],
  columns: Columns,
  models: readonly string[],
  dropFlux: boolean,
): MaskedColumns | undefined {
  /** The models a plain column can have come from. */
  const requested = models.length > 0 ? [...new Set(models)] : [BEST_MATCH];
  const covered: Columns = {};
  const data: Columns = {};
  /** By the model a column ends in, `undefined` for plain ones. */
  const tallies = new Map<
    string | undefined,
    { condensationLeft: boolean; count: number; firstRow: number; total: number }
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
    const isFalse = falseValueTest(candidates, flux, cadence);
    const tally = tallies.get(model) ?? {
      condensationLeft: false,
      count: 0,
      firstRow: Number.POSITIVE_INFINITY,
      total: 0,
    };
    tallies.set(model, tally);
    covered[column] = present;
    data[column] = present.map((value, row) => {
      if (value === null) return null;
      tally.total += 1;
      if (!isFalse(value, row)) {
        tally.condensationLeft ||= isNcepPossible && Number(value) > 0 && Number(flux[row]) < 0;
        return value;
      }
      tally.count += 1;
      tally.firstRow = Math.min(tally.firstRow, row);
      return null;
    });
  }
  if (tallies.size === 0 && !dropFlux) return;

  const hit = [...tallies].filter(([, { count }]) => count > 0);
  if (hit.length === 0) return { covered, data, withheld: undefined };
  const named = hit.map(([model]) => model).filter((model) => model !== undefined);
  return {
    covered,
    data,
    withheld: {
      cadence,
      ...(hit.some(([, { condensationLeft }]) => condensationLeft) && { condensationLeft: true }),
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
): (value: number | string, row: number) => boolean {
  const zeroCanBeEvaporation = canBeNcep(candidates);
  const netFlux = flux.reduce<number>((sum, w) => sum + (typeof w === 'number' ? w : 0), 0);
  const isReversed = cadence === 'hourly' && candidates.every(isNcep) && netFlux > 0;
  return (value, row) => {
    const w = flux[row];
    if (typeof value !== 'number' || typeof w !== 'number') return false;
    return (zeroCanBeEvaporation && value === 0 && w > 0) || (isReversed && value > 0 && w < 0);
  };
}

/**
 * The models whose hourly `evapotranspiration` was withheld, under that variable, for the
 * notices that say which model to read a missing variable from.
 */
export function withheldSources(
  withheld: readonly WithheldValues[],
): ReadonlyMap<string, ReadonlySet<string>> {
  const models = withheld.flatMap((block) => (block.cadence === 'hourly' ? block.models : []));
  return new Map([[EVAPOTRANSPIRATION, new Set(models)]]);
}

/**
 * The notice for the values {@link maskEvapotranspiration} withheld: how many, from which
 * models when several were requested, why, and what to read instead. `undefined` when none was.
 *
 * @param requested - The caller's `models`; `undefined` when omitted.
 * @param correctModel - A model of the calling tool that serves `evapotranspiration` with the
 * right sign. The ensemble endpoint has none, so its tool gives none.
 */
export function describeWithheldEvapotranspiration(
  withheld: readonly WithheldValues[],
  requested: readonly string[] | undefined,
  correctModel?: string,
): string | undefined {
  if (withheld.length === 0) return;
  const hourly = withheld.find(({ cadence }) => cadence === 'hourly');
  const current = withheld.some(({ cadence }) => cadence === 'current');
  const from =
    hourly && new Set(requested).size > 1
      ? ` from ${hourly.unattributed ? 'one of ' : ''}${hourly.models.join(', ')}`
      : '';
  const what = hourly
    ? `${hourly.count} of ${hourly.total} hourly evapotranspiration values${from}${current ? ' and the current one' : ''}`
    : 'The current evapotranspiration value';
  const [are, them] =
    withheld.reduce((sum, { count }) => sum + count, 0) > 1 ? ['are', 'them'] : ['is', 'it'];
  /** Its own flux changes sign with the model behind a row, so one NCEP model is named to read it from. */
  const isBlend = withheld.some(({ models }) => models.includes(BEST_MATCH));
  const blend = isBlend ? ', which best_match mixes in without saying where,' : '';
  const left = withheld.some(({ condensationLeft }) => condensationLeft)
    ? ' Values above 0 left in the same columns can be that condensation.'
    : '';
  const flux = isBlend
    ? 'latent_heat_flux from ncep_gfs_seamless instead (the raw flux, where positive is evaporation and 1 W/m² is 0.00144 mm an hour)'
    : 'latent_heat_flux instead (the raw flux: on NCEP models positive is evaporation, and 1 W/m² is 0.00144 mm an hour)';
  const reference = 'et0_fao_evapotranspiration (for a reference grass surface)';
  const alternatives = correctModel
    ? `${flux}, evapotranspiration from ${correctModel} (about 7 days ahead), or ${reference}`
    : `${flux} or ${reference}`;
  return `${what} ${are} withheld as null: Open-Meteo computes ${them} from latent_heat_flux as if negative meant evaporation, and NCEP models${blend} send the opposite sign, so their evaporation comes back as 0 and their condensation as evaporation.${left} Read ${alternatives}.`;
}

/**
 * Why a truncated preview starts past the first hourly row when withheld values are among the
 * rows it skipped, or `undefined` when none is. It takes the place of the hourly half of
 * `stagedPreviewSkipNotice`, which says those rows have no model data.
 *
 * @param hourly - The full hourly records.
 * @param preview - The hourly rows the preview holds, a slice of `hourly`.
 */
export function describeWithheldPreviewStart(
  withheld: readonly WithheldValues[],
  hourly: readonly TimeRecord[] | undefined,
  preview: readonly TimeRecord[] | undefined,
): string | undefined {
  const block = withheld.find(({ cadence }) => cadence === 'hourly');
  const first = preview?.[0];
  if (!block || !hourly || !first) return;
  const skipped = hourly.indexOf(first);
  if (block.firstRow >= skipped) return;
  return `The hourly preview starts at ${first.time}: the ${skipped === 1 ? '1 row before it holds' : `${skipped} rows before it hold`} no model value once evapotranspiration is withheld.`;
}

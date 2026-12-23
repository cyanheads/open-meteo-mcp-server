/**
 * @fileoverview The rules `openmeteo_get_seasonal` applies on either side of its one
 * upstream call: the variables it refuses because their values contradict their names, the
 * check that keeps weekly sea surface filler on land from reading as data, the rows it
 * keeps, and the sentences its notice says about values that did not come back.
 *
 * Open-Meteo writes numbers into the weekly `sea_surface_temperature_anomaly` on land
 * (0.2 K every week in Denver) but returns the monthly one null there, so the monthly
 * column decides both:
 *   1. {@link monthlyRequest} adds that monthly column when either list names the variable,
 *      and one with values everywhere, so a null one can be told from a missing forecast.
 *   2. {@link readOutlook} blanks the weekly column when the monthly one has no values, and
 *      drops the columns the caller did not ask for, with their units, from the output.
 *
 * @module mcp-server/tools/seasonal-outlook
 */

import type {
  ColumnarBlock,
  SeasonalEnvelope,
  TimeRecord,
  UnitsMap,
} from '@/services/open-meteo/types.js';
import { reshapeColumnar } from './reshape-utils.js';
import { SEASONAL_CADENCE } from './variable-cadence.js';

/** The caller's two variable lists, `undefined` for one that was not requested. */
export interface SeasonalLists {
  readonly monthly: string[] | undefined;
  readonly weekly: string[] | undefined;
}

type SeasonalCadence = keyof SeasonalLists;

const SEA_SURFACE = 'sea_surface_temperature_anomaly';

/**
 * The monthly columns that decide whether a point is land: the sea surface one, null there,
 * and one that has values wherever the monthly forecast does. Weekly values cannot stand in
 * for the second, because they come from another ECMWF system (EC46, not SEAS5).
 */
const LAND_CHECK = [SEA_SURFACE, 'temperature_2m_anomaly'] as const;

/** Why a variable is refused, and the variables that hold what its name promises. */
interface Mislabeled {
  readonly defect: string;
  readonly instead: readonly string[];
  /** Set when only the weekly form is wrong and the monthly one is served as named. */
  readonly weeklyOnly?: true;
}

const VECTOR_LENGTH =
  'Open-Meteo returns the length of the anomaly vector, which is never negative, so a calmer week reads as windier';
const VECTOR_DIRECTION =
  'Open-Meteo returns the direction of the anomaly vector, not a change in wind direction';

/**
 * Variables whose values contradict their names. They are refused rather than corrected:
 * a conversion here would corrupt the values the day Open-Meteo fixes them.
 */
const MISLABELED: ReadonlyMap<string, Mislabeled> = new Map<string, Mislabeled>([
  [
    'sea_surface_temperature_mean',
    {
      defect: 'Open-Meteo returns kelvin labeled as °C, so 31 °C water reads as 304 °C',
      instead: [SEA_SURFACE],
    },
  ],
  [
    'wind_speed_10m_anomaly',
    {
      defect: VECTOR_LENGTH,
      instead: ['wind_u_component_10m_anomaly', 'wind_v_component_10m_anomaly'],
      weeklyOnly: true,
    },
  ],
  [
    'wind_speed_100m_anomaly',
    {
      defect: VECTOR_LENGTH,
      instead: ['wind_u_component_100m_anomaly', 'wind_v_component_100m_anomaly'],
    },
  ],
  [
    'wind_direction_10m_anomaly',
    {
      defect: VECTOR_DIRECTION,
      instead: ['wind_u_component_10m_anomaly', 'wind_v_component_10m_anomaly'],
    },
  ],
  [
    'wind_direction_100m_anomaly',
    {
      defect: VECTOR_DIRECTION,
      instead: ['wind_u_component_100m_anomaly', 'wind_v_component_100m_anomaly'],
    },
  ],
]);

/**
 * One entry per refused variable, monthly_variables first: what is wrong with it, then the
 * variables to request and the list that serves them, which for the 100 m wind is
 * weekly_variables whichever list the name arrived in. `undefined` when none is refused.
 */
export function describeMislabeled(lists: SeasonalLists): string | undefined {
  const refused = (['monthly', 'weekly'] as const).flatMap((cadence) =>
    [...new Set(lists[cadence])].flatMap((variable) => {
      const entry = MISLABELED.get(variable);
      if (!entry || (entry.weeklyOnly && cadence === 'monthly')) return [];
      const servedHere = entry.instead.every((name) => SEASONAL_CADENCE[cadence].has(name));
      const refusal = `${variable} is not accepted in ${cadence}_variables: ${entry.defect}. Use ${entry.instead.join(' and ')} in ${servedHere ? cadence : 'weekly'}_variables instead.`;
      return entry.weeklyOnly
        ? `${refusal} In monthly_variables, ${variable} is a real change in speed.`
        : refusal;
    }),
  );
  return refused.length > 0 ? refused.join(' ') : undefined;
}

/** True when either list names the sea surface variable. */
const wantsSeaSurface = ({ monthly, weekly }: SeasonalLists): boolean =>
  [monthly, weekly].some((names) => names?.includes(SEA_SURFACE));

/** The {@link LAND_CHECK} columns to request beside the caller's own, and to drop again. */
const addedColumns = (lists: SeasonalLists): string[] =>
  wantsSeaSurface(lists) ? LAND_CHECK.filter((name) => !lists.monthly?.includes(name)) : [];

/** The monthly list to send: the caller's, plus {@link addedColumns}. */
export function monthlyRequest(lists: SeasonalLists): string[] | undefined {
  const added = addedColumns(lists);
  return added.length > 0 ? [...(lists.monthly ?? []), ...added] : lists.monthly;
}

/** The output blocks, each present only when its list was requested, and the notice's sentences. */
export interface SeasonalOutlook {
  readonly monthly: TimeRecord[] | undefined;
  readonly monthly_units: UnitsMap | undefined;
  readonly notices: readonly string[];
  readonly weekly: TimeRecord[] | undefined;
  readonly weekly_units: UnitsMap | undefined;
}

/** True when `column` of `block` holds at least one value. */
function hasValues(block: ColumnarBlock | undefined, column: string): boolean {
  return block?.[column]?.some((value) => value !== null) ?? false;
}

/** `source` without `keys`; a copy, so the response body stays as it arrived. */
function without<T extends object>(source: T, keys: readonly string[]): T {
  return Object.fromEntries(Object.entries(source).filter(([name]) => !keys.includes(name))) as T;
}

/** The rows of `block` holding a value in any column. Upstream pads both lists with null rows. */
function rowsWithValues(block: ColumnarBlock | undefined): TimeRecord[] {
  if (!block) return [];
  return reshapeColumnar(block).filter((record) =>
    Object.entries(record).some(([column, value]) => column !== 'time' && value !== null),
  );
}

/**
 * Turns a response into the tool's output for the lists the caller requested.
 *
 * With no monthly sea surface value the point reads as land only when another monthly
 * variable has values, which shows the monthly forecast is there. Otherwise the notice
 * states the null values and what would follow if the point is on land, without saying that
 * it is.
 */
export function readOutlook(data: SeasonalEnvelope, lists: SeasonalLists): SeasonalOutlook {
  const added = addedColumns(lists);
  const monthlyBlock = data.monthly && without(data.monthly, added);
  const monthlyUnits = data.monthly_units && without(data.monthly_units, added);

  const noSeaSurface = wantsSeaSurface(lists) && !hasValues(data.monthly, SEA_SURFACE);
  const blanked = noSeaSurface && hasValues(data.weekly, SEA_SURFACE);
  const weeklyBlock =
    data.weekly && blanked
      ? { ...data.weekly, [SEA_SURFACE]: data.weekly.time.map(() => null) }
      : data.weekly;

  const readsAsLand =
    noSeaSurface &&
    Object.keys(data.monthly ?? {}).some(
      (column) => column !== 'time' && hasValues(data.monthly, column),
    );

  /** The requested names of one list that came back all null and no other sentence explains. */
  const nullSentence = (cadence: SeasonalCadence): string[] => {
    const names = [...new Set(lists[cadence])].filter((name) => {
      if (name === SEA_SURFACE && (readsAsLand || (cadence === 'weekly' && blanked))) return false;
      return !hasValues(data[cadence], name);
    });
    return names.length > 0
      ? [`${names.join(', ')} returned no data: every ${cadence} value is null.`]
      : [];
  };

  const notices = [...nullSentence('monthly'), ...nullSentence('weekly')];
  if (readsAsLand) {
    notices.push(
      `${SEA_SURFACE} has no values at this point: the monthly ones are null, which is how Open-Meteo marks a land cell. Move the point onto open water, clear of the coast by about one 36 km grid cell.`,
    );
    if (blanked) {
      notices.push(
        'The weekly numbers Open-Meteo sends for it on land are filler, so they are returned as null.',
      );
    }
  } else if (noSeaSurface) {
    if (blanked) {
      notices.push(
        `The weekly ${SEA_SURFACE} values are returned as null because they could not be checked: on land they are filler, and the monthly values that tell land from water are all null, as is the rest of the monthly data.`,
      );
    }
    notices.push(
      'Open-Meteo has no sea surface temperature on land: if this point is on land or at the coast, move it onto open water.',
    );
  }

  return {
    monthly: lists.monthly && rowsWithValues(monthlyBlock),
    monthly_units: lists.monthly && monthlyUnits,
    weekly: lists.weekly && rowsWithValues(weeklyBlock),
    weekly_units: lists.weekly && data.weekly_units,
    notices,
  };
}

/**
 * @fileoverview Null-masking for Open-Meteo daily `precipitation_hours` columns.
 *
 * Open-Meteo answers daily `precipitation_hours` with `0` (or a partial-day count at a
 * model's horizon cutoff) on days where the model carries no precipitation data — e.g.
 * `era5_land`, `cerra`, `ecmwf_ifs_analysis_long_window`, ERA5 publication-lag days, and
 * days past a forecast or ensemble model's horizon. Every other daily precipitation
 * variable (`precipitation_sum`) comes back `null` on those same days.
 *
 * To avoid misleading callers with fake dry days without adding a second upstream request:
 *   1. {@link withPrecipitationSumForHours} appends `precipitation_sum` to the outgoing
 *      `daily` list when the caller asked for `precipitation_hours` without it.
 *   2. {@link maskPrecipitationHours} runs after `applyInstantOffsets` and before
 *      `inlineBudget`, `membersByModel`, notices, reshaping, and staging: it pairs every
 *      `precipitation_hours*` column (plain, `_<model>`, `_memberNN`, or
 *      `_memberNN_<model>`) with its `precipitation_sum*` twin, sets cells to `null`
 *      wherever the twin is null, and strips internally added `precipitation_sum*`
 *      columns and units so they never leak into output, units, or staged tables.
 *
 * @module mcp-server/tools/precip-hours
 */

import type { ColumnarBlock, UnitsMap } from '@/services/open-meteo/types.js';

const PRECIP_HOURS = 'precipitation_hours';
const PRECIP_HOURS_PREFIX = `${PRECIP_HOURS}_`;
const PRECIP_SUM = 'precipitation_sum';
const PRECIP_SUM_PREFIX = `${PRECIP_SUM}_`;

/** True for `precipitation_hours` and its model/member-suffixed columns. */
function isPrecipHoursColumn(column: string): boolean {
  return column === PRECIP_HOURS || column.startsWith(PRECIP_HOURS_PREFIX);
}

/** True for `precipitation_sum` and its model/member-suffixed columns. */
function isPrecipSumColumn(column: string): boolean {
  return column === PRECIP_SUM || column.startsWith(PRECIP_SUM_PREFIX);
}

/** Outgoing daily variable list plus whether `precipitation_sum` was added internally. */
export interface DailyVariablesWithSum {
  readonly addedSum: boolean;
  readonly daily: string[] | undefined;
}

/**
 * Append `precipitation_sum` to the outgoing daily list when `precipitation_hours` was
 * requested without it, keeping upstream traffic at one request per tool call.
 */
export function withPrecipitationSumForHours(daily: string[] | undefined): DailyVariablesWithSum {
  if (!daily?.includes(PRECIP_HOURS) || daily.includes(PRECIP_SUM)) {
    return { daily, addedSum: false };
  }
  return { daily: [...daily, PRECIP_SUM], addedSum: true };
}

/** Envelope slice that {@link maskPrecipitationHours} reads and returns updated copies of. */
export interface DailyMaskEnvelope {
  daily?: ColumnarBlock;
  daily_units?: UnitsMap;
}

/**
 * Mask every `precipitation_hours*` column in `envelope.daily` wherever its paired
 * `precipitation_sum*` column is null, and drop internally added `precipitation_sum*`
 * columns and unit entries when `addedSum` is true.
 *
 * Leaves the input envelope and its arrays untouched (returns shallow copies when changes
 * occur). Skips masking a column safely when its unit (or its paired sum's unit) is
 * `"undefined"`, or when no paired `precipitation_sum*` column exists in `daily`.
 */
export function maskPrecipitationHours<E extends DailyMaskEnvelope>(
  envelope: E,
  addedSum: boolean,
): E {
  const { daily, daily_units: dailyUnits } = envelope;
  const hasHoursColumn = daily !== undefined && Object.keys(daily).some(isPrecipHoursColumn);
  if (!hasHoursColumn && !addedSum) return envelope;

  let nextDaily: ColumnarBlock | undefined = daily;
  if (daily) {
    const masked: ColumnarBlock = { time: daily.time };
    for (const [column, values] of Object.entries(daily)) {
      if (column === 'time') continue;
      if (addedSum && isPrecipSumColumn(column)) continue;
      if (isPrecipHoursColumn(column) && dailyUnits?.[column] !== 'undefined') {
        const sumColumn = `${PRECIP_SUM}${column.slice(PRECIP_HOURS.length)}`;
        const sumValues =
          dailyUnits?.[sumColumn] !== 'undefined' && Object.hasOwn(daily, sumColumn)
            ? daily[sumColumn]
            : undefined;
        masked[column] = sumValues
          ? values.map((value, index) => (sumValues[index] == null ? null : value))
          : values;
      } else {
        masked[column] = values;
      }
    }
    nextDaily = masked;
  }

  let nextDailyUnits: UnitsMap | undefined = dailyUnits;
  if (addedSum && dailyUnits) {
    const stripped: UnitsMap = {};
    for (const [column, unit] of Object.entries(dailyUnits)) {
      if (isPrecipSumColumn(column)) continue;
      stripped[column] = unit;
    }
    nextDailyUnits = stripped;
  }

  return {
    ...envelope,
    ...(nextDaily !== undefined && { daily: nextDaily }),
    ...(nextDailyUnits !== undefined && { daily_units: nextDailyUnits }),
  };
}

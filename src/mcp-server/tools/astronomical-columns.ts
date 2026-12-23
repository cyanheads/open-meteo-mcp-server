/**
 * @fileoverview The variables Open-Meteo computes from the date and the coordinate alone.
 * They carry a value on every row, whatever the model holds, so a filled one says nothing
 * about weather data: it is no sign that a lagging model answered, that a row holds a
 * forecast, or that a preview has reached a record's first real value.
 *
 * Probed on 2026-12-22 against the archive's `era5` past its publication lag, over every
 * hourly name the server's catalogs hold and every daily name upstream publishes: these
 * nine came back filled where every model variable was null. `precipitation_hours` did
 * too, as a false zero that `maskPrecipitationHours()` removes. `sunshine_duration`,
 * `shortwave_radiation`, and the clear-sky variables read as astronomical and are not.
 * @module mcp-server/tools/astronomical-columns
 */

import { isVariableColumn } from './model-columns.js';

const ASTRONOMICAL_VARIABLES = [
  'daylight_duration',
  'is_day',
  'moon_phase',
  'moonrise',
  'moonset',
  'sunrise',
  'sunset',
  'terrestrial_radiation',
  'terrestrial_radiation_instant',
] as const;

/**
 * True for a response column holding an astronomical variable, plain or suffixed with a
 * model or a lead day (`sunrise_era5`, `is_day_previous_day1`). No other published
 * variable name starts with one of these followed by `_`.
 */
export function isAstronomicalColumn(column: string): boolean {
  return ASTRONOMICAL_VARIABLES.some((name) => isVariableColumn(column, name));
}

/**
 * @fileoverview Shared `elevation` input and output schemas for the four atmospheric
 * weather tools whose endpoints accept a site elevation override: forecast, historical,
 * ensemble, and climate. Bounds and descriptions live here so all four tools stay aligned.
 * @module mcp-server/tools/elevation-input
 */

import { z } from '@cyanheads/mcp-ts-core';

/**
 * Site elevation override in meters above sea level (−500 to 9000, decimals allowed).
 * Bounded here rather than upstream: an out-of-range value arrives in Open-Meteo's
 * unknown-variable envelope and would otherwise be framed as a bad variable name.
 */
export const elevationInput = z
  .number()
  .min(-500)
  .max(9000)
  .optional()
  .describe(
    'Site elevation in meters above sea level (-500 to 9000, decimals allowed). Omitted, Open-Meteo uses the terrain DEM elevation at the coordinate; set 0 explicitly for sea level. Temperature follows the height (about 0.65 °C per 100 m), and dew point and surface pressure move with it. On most forecast, historical, and ensemble models, rain and snowfall are split again at the adjusted temperature, so a higher site can turn rain into snow while total precipitation stays the same. A fine-grid model can also answer from a neighboring cell whose height fits better, which can change any variable, wind and total precipitation included; cell_selection "nearest" keeps the cell fixed.',
  );

/** Echoed downscaling elevation returned by the four atmospheric weather tools. */
export const elevationOutput = z
  .number()
  .describe(
    'Elevation used for downscaling (meters) — the requested elevation when provided, or the terrain elevation of the requested coordinate when omitted.',
  );

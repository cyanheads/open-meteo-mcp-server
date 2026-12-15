/**
 * @fileoverview Shared `elevation` input and output schemas for the four atmospheric
 * weather tools whose endpoints accept a site elevation override for statistical
 * temperature downscaling: forecast, historical, ensemble, and climate. Bounds and
 * descriptions live here so all four tools stay aligned.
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
    'Site elevation in meters above sea level (-500 to 9000, decimals allowed), used for statistical temperature downscaling (lapse-rate adjustment). Omitted, Open-Meteo uses the terrain DEM elevation at the coordinate. Changes temperature variables with height; precipitation, snowfall, and wind speed are unaffected. Set 0 explicitly for sea level.',
  );

/** Echoed downscaling elevation returned by the four atmospheric weather tools. */
export const elevationOutput = z
  .number()
  .describe(
    'Elevation used for downscaling (meters) — the requested elevation when provided, or the terrain elevation of the requested coordinate when omitted.',
  );

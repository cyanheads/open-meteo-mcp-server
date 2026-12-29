/**
 * @fileoverview Model checks for Open-Meteo's Satellite Radiation API.
 * Shared by `open-meteo-service.ts` (host selection) and `get-historical.tool.ts`
 * (mixed-model routing notice and radiation-only `"undefined"`-unit partitioning) so the
 * service never imports from `mcp-server/tools/`.
 *
 * Includes the three advertised models (`eumetsat_sarah3`, `eumetsat_lsa_saf_msg`,
 * `noaa_goes19`) plus the three unlisted models (`jma_jaxa_himawari`, `jma_jaxa_mtg_fci`,
 * `satellite_radiation_seamless`) that still resolve on `satellite-api.open-meteo.com`.
 * @module services/open-meteo/satellite-radiation
 */

const SATELLITE_RADIATION_ROUTED_MODELS: ReadonlySet<string> = new Set([
  'eumetsat_sarah3',
  'eumetsat_lsa_saf_msg',
  'noaa_goes19',
  'jma_jaxa_himawari',
  'jma_jaxa_mtg_fci',
  'satellite_radiation_seamless',
]);

/**
 * True when `model` is one of the six Open-Meteo satellite radiation models
 * (3 advertised + 3 unlisted). Runs in O(1) time.
 */
export function isSatelliteRadiationModel(model: string): boolean {
  return SATELLITE_RADIATION_ROUTED_MODELS.has(model);
}

/**
 * True when `models` names at least one satellite radiation model.
 */
export function hasSatelliteRadiationModel(models: readonly string[] | undefined): boolean {
  return models?.some(isSatelliteRadiationModel) ?? false;
}

/**
 * True when `getHistorical()` should route to `satelliteBaseUrl`: `models` names at least
 * one satellite radiation model and every entry is either a satellite radiation model or
 * `'era5'`. `satellite-api` serves `era5` identically to `archive-api`, enabling one-call
 * comparisons, whereas mixing any other model (`ecmwf_ifs`, `era5_land`, `best_match`,
 * `ncep_gfs_seamless`, …) stays on `archive-api` because `satellite-api` nulls or diverges
 * on them.
 */
export function usesSatelliteRadiationHost(models: readonly string[] | undefined): boolean {
  if (!models || models.length === 0) return false;
  let hasSatellite = false;
  for (const model of models) {
    if (isSatelliteRadiationModel(model)) {
      hasSatellite = true;
    } else if (model !== 'era5') {
      return false;
    }
  }
  return hasSatellite;
}

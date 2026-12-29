/**
 * @fileoverview Documented model sets for the tools that take a `models` input
 * (openmeteo_get_forecast, openmeteo_get_ensemble, openmeteo_get_climate,
 * openmeteo_get_historical, openmeteo_get_flood, openmeteo_get_marine).
 *
 * These are NOT allowlists. No request is validated against them, before it is sent or
 * after: a model name the catalog does not carry goes upstream untouched, so a model
 * Open-Meteo adds after this file was written keeps working, and a rejection is reported
 * in the terms upstream used. Open-Meteo stays the authority on which models exist. The catalog's main
 * job is keeping the advertised lists honest — the tool description, the `models` field
 * description, and the `invalid_variable` recovery hint all render from here, so they
 * cannot drift apart. {@link DISCONTINUED_MODELS} holds the documented models those lists
 * leave out because Open-Meteo stopped updating them, for the notices that explain their
 * nulls. The ensemble member counts also rank the lighter models the ensemble tool's
 * narrowing hint offers, `DEFAULT_ENSEMBLE_MODEL` and
 * `DEFAULT_CLIMATE_MODEL` are the models an omitted ensemble or climate `models` sends,
 * and the climate set, the one closed catalog, tells the coverage analysis when a call
 * has named every model there is.
 *
 * The climate tool also used to reconstruct the offending model locally, because a
 * percent-encoded comma made upstream echo the whole requested list. The service now
 * sends list parameters with a literal comma and upstream isolates the offender itself,
 * which is the authority this catalog was standing in for.
 *
 * Provenance: each set is the model list published on the matching Open-Meteo
 * documentation page:
 *   forecast — https://open-meteo.com/en/docs (read 2026-12-22)
 *   ensemble — https://open-meteo.com/en/docs/ensemble-api (read 2026-12-22; mean models
 *              https://open-meteo.com/en/docs/ensemble-mean-api &
 *              https://open-meteo.com/en/docs/google-weathernext3-api probed 2026-12-29)
 *   climate  — https://open-meteo.com/en/docs/climate-api (read 2026-07-30)
 *   archive  — https://open-meteo.com/en/docs/historical-weather-api (read 2026-09-09;
 *              archived forecast models https://open-meteo.com/en/docs/historical-forecast-api
 *              and satellite radiation https://open-meteo.com/en/docs/satellite-radiation-api
 *              probed 2026-12-29)
 *   flood    — https://open-meteo.com/en/docs/flood-api (read 2026-10-24; spans measured live)
 *   marine   — https://open-meteo.com/en/docs/marine-weather-api (read 2026-11-18; horizons
 *              measured live)
 * The ensemble names are the values that page emits in its own `models=` URL. Older
 * spellings (`ecmwf_ifs025`, `gfs025`, `icon_seamless`, `icon_seamless_eps`, `gem_global`)
 * still resolve upstream, so a caller carrying one is not broken by advertising the
 * published names. Member counts include the control run, matching the documentation table; the
 * `member_count` a response reports is one lower, since it counts only the perturbed
 * `_memberNN` columns.
 *
 * @module mcp-server/tools/model-catalog
 */

/** One model as its documentation page publishes it. */
export interface CatalogModel {
  /** Exact `models` API value. */
  readonly name: string;
  /** Coverage, resolution, or member count — the parenthetical in the advertised list. */
  readonly note: string;
}

/** One ensemble model, with the member count and coverage the narrowing hint ranks by. */
export interface EnsembleModel extends CatalogModel {
  /** Members including the control run, as the note states it. */
  readonly members: number;
  /** Covers a region only, so it is never offered as a lighter alternative. */
  readonly regional?: true;
}

/** When Open-Meteo stopped updating a model, both dates as `YYYY-MM-DD`. */
export interface DiscontinuedModel {
  /** The date Open-Meteo's documentation gives. The only one a caller is shown. */
  readonly endedOn: string;
  /**
   * The last day in GMT that held a value, up to 12 days past `endedOn` because the last
   * runs forecast beyond it. Absent when no day was found to hold one.
   */
  readonly lastDataOn?: string;
}

/**
 * Models Open-Meteo has discontinued. Their names still resolve and are sent as asked: the
 * six forecast ones answer dates up to `lastDataOn`, and every later one is null, with
 * nothing in the response to say why. Documented dates read from the forecast and ensemble
 * pages, last data measured live, both 2026-12-22. The KMA page says its updates are
 * suspended until a move to a new source, so those names can come back.
 */
export const DISCONTINUED_MODELS: ReadonlyMap<string, DiscontinuedModel> = new Map([
  ['bom_access_global', { endedOn: '2025-06-26', lastDataOn: '2025-07-06' }],
  ['bom_access_global_ensemble', { endedOn: '2025-06-26' }],
  ['geosphere_arome_austria', { endedOn: '2026-11-04', lastDataOn: '2026-11-06' }],
  ['kma_gdps', { endedOn: '2026-03-31', lastDataOn: '2026-04-12' }],
  ['kma_ldps', { endedOn: '2026-03-31', lastDataOn: '2026-04-02' }],
  ['kma_seamless', { endedOn: '2026-03-31', lastDataOn: '2026-04-12' }],
  ['ncep_nam_conus', { endedOn: '2026-11-01', lastDataOn: '2026-11-05' }],
]);

/**
 * Documented ensemble models (18). A regional model queried outside its domain never
 * fails as a name error, and upstream does not report it uniformly either: the
 * `meteoswiss_*` pair returns `No data is available for this location`, while the rest
 * answer HTTP 200 with a body carrying `nan` coordinates and no data blocks. The service
 * matches both shapes and throws the same non-retryable coverage-gap rejection for each —
 * see its `NO_DATA_REASON` and `NAN_COORDINATE_BODY`.
 *
 * Four published names are left out on purpose. `dwd_icon_global_eps_native`,
 * `dwd_icon_eu_eps_native`, and `dwd_icon_d2_eps_native` return the same members as the
 * names without `_native`, value for value over 500 columns compared on 2026-12-22, so a
 * caller naming both would count every member twice. `ncep_rrfs_conus_ensemble` was null
 * throughout on the same day.
 */
export const ENSEMBLE_MODELS: readonly EnsembleModel[] = [
  { name: 'ecmwf_ifs025_ensemble', members: 51, note: '51 members, global 0.25°' },
  { name: 'ecmwf_aifs025_ensemble', members: 51, note: '51, global 0.25°' },
  { name: 'ecmwf_ifs_europe_ensemble', members: 51, regional: true, note: '51, Europe 9 km' },
  { name: 'ecmwf_aifs_europe_ensemble', members: 51, regional: true, note: '51, Europe 31 km' },
  { name: 'google_weathernext2_ensemble', members: 64, note: '64, global 0.25°' },
  { name: 'ncep_gefs_seamless', members: 31, note: '31, global blend' },
  { name: 'ncep_gefs025', members: 31, note: '31, global 0.25°' },
  { name: 'ncep_gefs05', members: 31, note: '31, global 50 km, 35 days' },
  { name: 'ncep_aigefs025', members: 31, note: '31, global 0.25°' },
  { name: 'dwd_icon_seamless_eps', members: 40, note: '40, global/Europe blend' },
  { name: 'dwd_icon_global_eps', members: 40, note: '40, global 13 km' },
  { name: 'dwd_icon_eu_eps', members: 40, regional: true, note: '40, Europe 6.5 km' },
  { name: 'dwd_icon_d2_eps', members: 20, regional: true, note: '20, Central Europe 2 km' },
  { name: 'gem_global_ensemble', members: 21, note: '21, global 0.25°' },
  { name: 'ukmo_global_ensemble_20km', members: 18, note: '18, global 20 km' },
  { name: 'ukmo_uk_ensemble_2km', members: 3, regional: true, note: '3, UK 2 km' },
  {
    name: 'meteoswiss_icon_ch1_ensemble',
    members: 11,
    regional: true,
    note: '11, Central Europe 1 km',
  },
  {
    name: 'meteoswiss_icon_ch2_ensemble',
    members: 21,
    regional: true,
    note: '21, Central Europe 2 km',
  },
];

/** Members, control run included, of names that resolve upstream and are not advertised. */
const UNADVERTISED_MEMBERS: ReadonlyMap<string, number> = new Map([
  ['bom_access_global_ensemble', 18],
  ['dwd_icon_d2_eps_native', 20],
  ['dwd_icon_eu_eps_native', 40],
  ['dwd_icon_global_eps_native', 40],
  ['icon_d2_eps', 20],
  ['icon_eu_eps', 40],
  ['icon_global_eps', 40],
  ['icon_seamless_eps', 40],
]);

/** Members `name` runs, control run included, or `undefined` for a name the catalog lacks. */
export function ensembleMembers(name: string): number | undefined {
  return ENSEMBLE_MODELS.find((m) => m.name === name)?.members ?? UNADVERTISED_MEMBERS.get(name);
}

/**
 * Documented historical-archive models (8), each with the coverage and update cadence its
 * documentation table publishes.
 *
 * `best_match` is the value an omitted `models` selects: a blend of IFS HRES, ERA5, and
 * ERA5-Land, whose components update on different schedules — which is why no single lag
 * figure describes the default response. `cerra` is the one regional entry; requested
 * outside Europe it reaches the same coverage-gap rejection a regional ensemble model does.
 */
export const ARCHIVE_MODELS: readonly CatalogModel[] = [
  { name: 'best_match', note: 'default, blends IFS HRES + ERA5 + ERA5-Land' },
  { name: 'ecmwf_ifs', note: 'global 9 km, updated every 6 hours, no delay' },
  { name: 'ecmwf_ifs_analysis_long_window', note: 'global 9 km, daily, 2 days delay' },
  { name: 'era5_seamless', note: 'ERA5 and ERA5-Land combined' },
  { name: 'era5', note: 'global 0.25° (~25 km), daily, about a week delay' },
  { name: 'era5_land', note: 'global 0.1° (~11 km), daily, about a week delay' },
  { name: 'era5_ensemble', note: 'global 0.5° (~55 km), daily, about a week delay' },
  { name: 'cerra', note: 'Europe only, 5 km, no real-time updates' },
];

/** The advertised archive list — `name (coverage, cadence)`, comma-joined. */
export const ARCHIVE_MODEL_LIST = ARCHIVE_MODELS.map((m) => `${m.name} (${m.note})`).join(', ');

/**
 * Archived deterministic forecast models served by Open-Meteo's archive endpoint (8),
 * listed apart from {@link ARCHIVE_MODELS} because reanalysis (`best_match`, ERA5, IFS)
 * lacks forecast-only variables such as `cape`, `visibility`, and `uv_index`. Start months
 * and regional availability were verified live on 2026-12-29 via single-day probes.
 */
export const ARCHIVED_FORECAST_MODELS: readonly CatalogModel[] = [
  {
    name: 'ncep_gfs_seamless',
    note: 'global from Mar 2021, US from Jan 2018; cape, visibility, uv_index from Mar 2021',
  },
  { name: 'ncep_hrrr_conus', note: 'US only from Jan 2018; cape, visibility' },
  {
    name: 'ukmo_seamless',
    note: 'global from Mar 2022; cape, visibility; uv_index UK/Europe only',
  },
  {
    name: 'dwd_icon_seamless',
    note: 'global from Nov 2022; cape; visibility Central Europe only from Jul 2024',
  },
  {
    name: 'dwd_icon_d2',
    note: 'Central Europe only from Nov 2022; cape; visibility from Jul 2024',
  },
  { name: 'meteofrance_seamless', note: 'global from Nov 2022; cape' },
  { name: 'cmc_gem_seamless', note: 'global from Nov 2022; cape' },
  { name: 'ecmwf_ifs025', note: 'global from Feb 2024; cape from Mar 2024' },
];

/** The advertised archived-forecast list — `name (scope, start, variables)`, comma-joined. */
export const ARCHIVED_FORECAST_MODEL_LIST = ARCHIVED_FORECAST_MODELS.map(
  (m) => `${m.name} (${m.note})`,
).join(', ');

/** The advertised archived-forecast names alone. */
export const ARCHIVED_FORECAST_MODEL_NAMES = ARCHIVED_FORECAST_MODELS.map((m) => m.name).join(', ');

/**
 * Satellite-measured solar radiation models routed through Open-Meteo's Satellite
 * Radiation API (3 advertised), listed apart from {@link ARCHIVE_MODELS} because they
 * serve radiation variables only (non-radiation variables return unit `"undefined"`).
 * Three additional models (`jma_jaxa_himawari`, `jma_jaxa_mtg_fci`,
 * `satellite_radiation_seamless`) route the same way but stay unlisted because their
 * series ended or carry long gaps. Coverage verified live on 2026-12-29.
 */
export const SATELLITE_RADIATION_MODELS: readonly CatalogModel[] = [
  {
    name: 'eumetsat_sarah3',
    note: 'Europe, Africa, South America, 1983 to about 2 days ago, radiation only',
  },
  {
    name: 'eumetsat_lsa_saf_msg',
    note: 'Europe, Africa, South America land only, 2025 to today, radiation only',
  },
  {
    name: 'noaa_goes19',
    note: 'North and South America, from 2025-04-08 to today, radiation only',
  },
];

/** The advertised satellite-radiation list — `name (region, span)`, comma-joined. */
export const SATELLITE_RADIATION_MODEL_LIST = SATELLITE_RADIATION_MODELS.map(
  (m) => `${m.name} (${m.note})`,
).join(', ');

/** The advertised satellite-radiation names alone. */
export const SATELLITE_RADIATION_MODEL_NAMES = SATELLITE_RADIATION_MODELS.map((m) => m.name).join(
  ', ',
);

/** Every advertised historical model name (reanalysis, archived forecast, and satellite). */
export const HISTORICAL_MODEL_NAMES = [
  ...ARCHIVE_MODELS,
  ...ARCHIVED_FORECAST_MODELS,
  ...SATELLITE_RADIATION_MODELS,
]
  .map((m) => m.name)
  .join(', ');

/**
 * Ensemble mean models served by Open-Meteo's Ensemble API (5), returning one column per
 * variable with no individual member columns. Kept out of {@link ENSEMBLE_MODELS} so the
 * lighter-member narrowing hint never ranks memberless models. Horizons and suffixes
 * verified live on 2026-12-29.
 */
export const ENSEMBLE_MEAN_MODELS: readonly CatalogModel[] = [
  {
    name: 'google_weathernext3_ensemble_mean',
    note: 'global, mean + _spread (no precipitation_spread) + _p10/_p25/_p50/_p75/_p90, about 15 days',
  },
  { name: 'ecmwf_ifs025_ensemble_mean', note: 'global 0.25°, mean + _spread, about 15 days' },
  { name: 'ecmwf_aifs025_ensemble_mean', note: 'global 0.25°, mean + _spread, about 15 days' },
  { name: 'ncep_gefs025_ensemble_mean', note: 'global 0.25°, mean + _spread, about 10 days' },
  {
    name: 'dwd_icon_eps_ensemble_mean_seamless',
    note: 'global/Europe blend, mean + _spread, about 7.5 days',
  },
];

/** The advertised ensemble-mean list — `name (coverage, suffixes, horizon)`, comma-joined. */
export const ENSEMBLE_MEAN_MODEL_LIST = ENSEMBLE_MEAN_MODELS.map(
  (m) => `${m.name} (${m.note})`,
).join(', ');

/** The advertised ensemble-mean names alone, for recovery hints. */
export const ENSEMBLE_MEAN_MODEL_NAMES = ENSEMBLE_MEAN_MODELS.map((m) => m.name).join(', ');

/**
 * Documented deterministic forecast models that are still updated (55), in the order the
 * forecast documentation page groups them by provider. `best_match` is the value an omitted
 * `models` selects.
 *
 * These are the provider-prefixed spellings the page now publishes (`ncep_gfs_seamless`,
 * `dwd_icon_seamless`, `cmc_gem_seamless`). The older short spellings (`gfs_seamless`,
 * `icon_seamless`, `icon_d2`, `gfs_hrrr`) still resolve upstream and suffix columns with
 * the name as sent, so a caller carrying one is not broken by advertising these.
 *
 * Global and regional models share one list: a regional model outside its domain is
 * either dropped from a multi-model response or, when every requested model misses the
 * coordinate, rejected as a coverage gap — upstream decides, not this list.
 */
export const FORECAST_MODELS: readonly string[] = [
  'best_match',
  'ecmwf_ifs',
  'ecmwf_ifs025',
  'ecmwf_aifs025_single',
  'cma_grapes_global',
  'ncep_gfs_seamless',
  'ncep_gfs_global',
  'ncep_hrrr_conus',
  'ncep_nbm_conus',
  'ncep_rrfs_conus',
  'ncep_rrfs_north_america',
  'ncep_aigfs025',
  'ncep_aigefs025_ensemble_mean',
  'ncep_hgefs025_ensemble_mean',
  'jma_seamless',
  'jma_msm',
  'jma_gsm',
  'dwd_icon_seamless',
  'dwd_icon_global',
  'dwd_icon_global_native',
  'dwd_aicon_global_native',
  'dwd_icon_eu',
  'dwd_icon_eu_native',
  'dwd_icon_d2',
  'dwd_icon_d2_native',
  'dwd_icon_d2_ruc_native',
  'cmc_gem_seamless',
  'cmc_gem_gdps',
  'cmc_gem_rdps',
  'cmc_gem_hrdps',
  'cmc_gem_hrdps_west',
  'meteofrance_seamless',
  'meteofrance_arpege_world',
  'meteofrance_arpege_europe',
  'meteofrance_arome_france',
  'meteofrance_arome_france_hd',
  'italia_meteo_arpae_icon_2i',
  'metno_seamless',
  'metno_nordic',
  'knmi_seamless',
  'knmi_harmonie_arome_europe',
  'knmi_harmonie_arome_netherlands',
  'dmi_seamless',
  'dmi_harmonie_arome_europe',
  'ukmo_seamless',
  'ukmo_global_deterministic_10km',
  'ukmo_uk_deterministic_2km',
  'meteoswiss_icon_seamless',
  'meteoswiss_icon_ch1',
  'meteoswiss_icon_ch2',
  'geosphere_seamless',
  'geosphere_claef_austria',
  'chmi_aladin_seamless',
  'chmi_aladin_central_europe_2km',
  'chmi_aladin_cz_1km',
];

/** The advertised forecast names, comma-joined — the input description and recovery hint. */
export const FORECAST_MODEL_NAMES = FORECAST_MODELS.join(', ');

/**
 * Documented marine models (10), each with the coverage its documentation table publishes
 * and how far its data runs, as measured live on 2026-11-18 over a 16-day window at two
 * open-ocean points: the default blend stops after about 9 days, which is why reaching a
 * 16-day horizon takes a model that runs longer. `best_match` is the value an omitted
 * `models` selects.
 *
 * `ewam` and `ncep_gfswave016` are regional: a point outside their domain is dropped from a
 * multi-model response, or rejected as a coverage gap when every requested model misses it.
 * `meteofrance_currents` serves currents and sea-surface temperature but no wave variable
 * (`wave_height` comes back with the unit `"undefined"`), and `era5_ocean` is a reanalysis
 * whose forecast days are null. `dwd_ewam` also resolves upstream as an older spelling.
 */
export const MARINE_MODELS: readonly CatalogModel[] = [
  { name: 'best_match', note: 'default, about 9 days' },
  { name: 'meteofrance_wave', note: 'global 0.08°, about 9 days' },
  {
    name: 'meteofrance_currents',
    note: 'global 0.08°, ocean currents and sea-surface temperature, no wave variables',
  },
  { name: 'ecmwf_wam', note: 'global 9 km, about 15 days' },
  { name: 'ecmwf_wam025', note: 'global 0.25°, about 15 days' },
  { name: 'ncep_gfswave025', note: 'global 0.25°, 16 days' },
  { name: 'ncep_gfswave016', note: '52.5°N to 15°S, 0.16°, 16 days' },
  { name: 'ewam', note: 'Europe only, 0.05°, about 3 days' },
  { name: 'gwam', note: 'global 0.25°, about 7 days' },
  {
    name: 'era5_ocean',
    note: 'global 0.5° reanalysis, about 5 days behind, so forecast days are null',
  },
];

/** The advertised marine list — `name (coverage, horizon)`, comma-joined. */
export const MARINE_MODEL_LIST = MARINE_MODELS.map((m) => `${m.name} (${m.note})`).join(', ');

/** The advertised marine names alone, for a recovery hint with no room for notes. */
export const MARINE_MODEL_NAMES = MARINE_MODELS.map((m) => m.name).join(', ');

/**
 * First day GloFAS carries discharge, as a GMT model date (a timezone east of GMT labels
 * it a day later). Upstream accepts a range from 1984-01-01, the floor the flood tool
 * keeps, but `seamless_v4`, `consolidated_v4`, and both v3 reanalysis models answer
 * 1984-01-01 through 1996-12-31 with null. Measured live 2026-11-09 at six cells on five
 * continents; the docs page's "Data are available from 1984-01-01" does not hold.
 */
export const FLOOD_DISCHARGE_START_DATE = '1997-01-01';

/**
 * First day the default `seamless_v4` serves `forecast_v4` run data instead of
 * `consolidated_v4` reanalysis, as a GMT model date (a timezone east of GMT labels it a
 * day later). Measured live 2026-10-24 at two points: identical to `consolidated_v4`
 * through 2023-08-04, identical to `forecast_v4` from here on.
 */
export const FLOOD_SEAMLESS_SWITCH_DATE = '2023-08-05';

/**
 * Last day `consolidated_v4` carries reanalysis; it answers later dates with HTTP 200 and
 * null rows. Measured live 2026-10-24 — the docs page's source table still says "1984 –
 * July 2022", which is stale at both ends (see {@link FLOOD_DISCHARGE_START_DATE}).
 */
export const FLOOD_CONSOLIDATED_END_DATE = '2025-05-31';

/**
 * The GloFAS model an omitted `models` selects — upstream's own default, so the tool sends
 * nothing and names this model and its two spans when the caller sent none.
 */
export const DEFAULT_FLOOD_MODEL: CatalogModel = {
  name: 'seamless_v4',
  note: `default — consolidated_v4 reanalysis before ${FLOOD_SEAMLESS_SWITCH_DATE}, forecast_v4 runs from ${FLOOD_SEAMLESS_SWITCH_DATE} into the live forecast`,
};

/**
 * Documented GloFAS version 4 models (3): {@link DEFAULT_FLOOD_MODEL} first, then the two
 * sources it stitches together, each with the span it serves.
 *
 * The page also lists the `_v3` trio. It is left out on purpose: a frozen 0.1° dataset
 * that resolves a coordinate to a different river reach than v4 and serves no recent or
 * forecast days, so advertising it invites a silent wrong-reach comparison. The names
 * still pass through upstream for a caller who asks for them.
 */
export const FLOOD_MODELS: readonly CatalogModel[] = [
  DEFAULT_FLOOD_MODEL,
  {
    name: 'consolidated_v4',
    note: `reanalysis from ${FLOOD_DISCHARGE_START_DATE} through ${FLOOD_CONSOLIDATED_END_DATE}; null outside that span and on every forecast_days call`,
  },
  {
    name: 'forecast_v4',
    note: 'forecast runs from 2023-06-01 into the live forecast; null before',
  },
];

/** The advertised flood list — `name (span)`, comma-joined. */
export const FLOOD_MODEL_LIST = FLOOD_MODELS.map((m) => `${m.name} (${m.note})`).join(', ');

/** The advertised flood names alone, for a recovery hint with no room for notes. */
export const FLOOD_MODEL_NAMES = FLOOD_MODELS.map((m) => m.name).join(', ');

/**
 * Documented CMIP6 climate models (7) — the one closed catalog here, so the climate tool
 * hands it to the coverage analysis as its whole model set. Measured live 2026-11-17, the
 * Climate API rejects every other CMIP6 spelling tried (`FGOALS_f3_H_highresSST`,
 * `HiRAM_SIT_LR`, lowercase `mri_agcm3_2_s`) with HTTP 400. The other names it parses are
 * forecast and archive domains, not projections: `best_match` answers with
 * `MRI_AGCM3_2_S`'s values and `era5` with reanalysis for past dates only.
 */
export const CLIMATE_MODELS: readonly string[] = [
  'CMCC_CM2_VHR4',
  'FGOALS_f3_H',
  'HiRAM_SIT_HR',
  'MRI_AGCM3_2_S',
  'EC_Earth3P_HR',
  'MPI_ESM1_2_XR',
  'NICAM16_8S',
];

/**
 * The model an omitted or blank `models` selects on openmeteo_get_ensemble. The Ensemble
 * API has no default of its own: a request without `models` is rejected with HTTP 400
 * ("Model 'best_match' is not supported by the Ensemble API"), so the tool always sends one.
 */
export const DEFAULT_ENSEMBLE_MODEL = 'ecmwf_ifs025_ensemble';

/**
 * The model an omitted or blank `models` sends on openmeteo_get_climate. The Climate API
 * documents `models` as required with no default, yet answers a request without it from
 * this model: measured live 2026-11-17, the omitted response matched `MRI_AGCM3_2_S` value
 * for value, and no other model, at three locations, two years, and two variables. Sending
 * it keeps the tool off that undocumented behavior and lets the response name its source.
 */
export const DEFAULT_CLIMATE_MODEL = 'MRI_AGCM3_2_S';

/** The advertised ensemble list — `name (members, coverage)`, comma-joined. */
export const ENSEMBLE_MODEL_LIST = ENSEMBLE_MODELS.map((m) => `${m.name} (${m.note})`).join(', ');

/** The advertised ensemble names alone, for a recovery hint with no room for notes. */
export const ENSEMBLE_MODEL_NAMES = ENSEMBLE_MODELS.map((m) => m.name).join(', ');

/** The advertised climate list, comma-joined. */
export const CLIMATE_MODEL_LIST = CLIMATE_MODELS.join(', ');

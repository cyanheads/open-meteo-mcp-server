/**
 * @fileoverview Tests for the documented model catalogs.
 * @module tests/tools/model-catalog.test
 */

import { describe, expect, it } from 'vitest';
import {
  ARCHIVE_MODELS,
  ARCHIVED_FORECAST_MODEL_LIST,
  ARCHIVED_FORECAST_MODEL_NAMES,
  ARCHIVED_FORECAST_MODELS,
  CLIMATE_MODEL_LIST,
  CLIMATE_MODELS,
  DEFAULT_CLIMATE_MODEL,
  DEFAULT_ENSEMBLE_MODEL,
  DISCONTINUED_MODELS,
  ENSEMBLE_MEAN_MODEL_LIST,
  ENSEMBLE_MEAN_MODEL_NAMES,
  ENSEMBLE_MEAN_MODELS,
  ENSEMBLE_MODEL_LIST,
  ENSEMBLE_MODEL_NAMES,
  ENSEMBLE_MODELS,
  ensembleMembers,
  FLOOD_DISCHARGE_START_DATE,
  FLOOD_MODEL_LIST,
  FLOOD_MODEL_NAMES,
  FLOOD_MODELS,
  FORECAST_MODEL_NAMES,
  FORECAST_MODELS,
  HISTORICAL_MODEL_NAMES,
  MARINE_MODEL_LIST,
  MARINE_MODEL_NAMES,
  MARINE_MODELS,
  SATELLITE_RADIATION_MODEL_LIST,
  SATELLITE_RADIATION_MODEL_NAMES,
  SATELLITE_RADIATION_MODELS,
} from '@/mcp-server/tools/model-catalog.js';

describe('catalog contents', () => {
  it('publishes the seven documented CMIP6 models', () => {
    expect(CLIMATE_MODELS).toHaveLength(7);
    expect(CLIMATE_MODELS).toContain('MRI_AGCM3_2_S');
    expect(CLIMATE_MODELS).toContain('NICAM16_8S');
  });

  it('defaults the climate tool to the documented model the endpoint answers an omitted models with', () => {
    expect(DEFAULT_CLIMATE_MODEL).toBe('MRI_AGCM3_2_S');
    expect(CLIMATE_MODELS).toContain(DEFAULT_CLIMATE_MODEL);
  });

  it('publishes the ensemble models the docs page emits, not the retired short names', () => {
    const names = ENSEMBLE_MODELS.map((m) => m.name);
    expect(names).toContain('ecmwf_ifs025_ensemble');
    expect(names).toContain('ecmwf_aifs025_ensemble');
    expect(names).toContain('ukmo_global_ensemble_20km');
    expect(names).toContain('google_weathernext2_ensemble');
    expect(new Set(names).size).toBe(names.length);
  });

  it('keeps each ensemble member count and coverage flag in step with its advertised note (#74)', () => {
    for (const model of ENSEMBLE_MODELS) {
      expect(Number(/^\d+/.exec(model.note)?.[0]), model.name).toBe(model.members);
      expect(model.regional === true, model.name).toBe(!model.note.includes('global'));
    }
  });

  it('defaults the ensemble tool to a documented global model (#73)', () => {
    const model = ENSEMBLE_MODELS.find((m) => m.name === DEFAULT_ENSEMBLE_MODEL);
    expect(model).toMatchObject({ name: 'ecmwf_ifs025_ensemble', members: 51 });
    expect(model?.regional).toBeUndefined();
  });

  it('renders the advertised lists the tool descriptions splice in', () => {
    expect(ENSEMBLE_MODEL_LIST).toContain('ecmwf_ifs025_ensemble (51 members, global 0.25°)');
    expect(ENSEMBLE_MODEL_NAMES).toContain('gem_global_ensemble');
    expect(ENSEMBLE_MODEL_NAMES).not.toContain('(');
    expect(CLIMATE_MODEL_LIST.split(', ')).toEqual([...CLIMATE_MODELS]);
    expect(FORECAST_MODEL_NAMES.split(', ')).toEqual([...FORECAST_MODELS]);
  });

  it('publishes the 55 running deterministic models of the forecast docs page (#80, #135, #141, #156)', () => {
    expect(FORECAST_MODELS).toHaveLength(55);
    expect(new Set(FORECAST_MODELS).size).toBe(FORECAST_MODELS.length);
    expect(FORECAST_MODELS[0]).toBe('best_match');
    // The published, provider-prefixed spellings — the older short ones still resolve upstream.
    for (const name of [
      'ncep_gfs_seamless',
      'dwd_icon_seamless',
      'cmc_gem_seamless',
      'ecmwf_ifs025',
      'ncep_hgefs025_ensemble_mean',
      'ncep_aigefs025_ensemble_mean',
    ]) {
      expect(FORECAST_MODELS).toContain(name);
    }
    expect(FORECAST_MODELS).not.toContain('gfs_seamless');
    for (const name of ['ncep_rrfs_conus', 'ncep_rrfs_north_america', 'geosphere_claef_austria']) {
      expect(FORECAST_MODELS).toContain(name);
    }
  });

  it('keeps the seven discontinued models out of every advertised list, dated in one lookup (#135)', () => {
    // Documented end, then the last day any timestamp held a value, measured live 2026-12-22.
    expect([...DISCONTINUED_MODELS]).toEqual([
      ['bom_access_global', { endedOn: '2025-06-26', lastDataOn: '2025-07-06' }],
      ['bom_access_global_ensemble', { endedOn: '2025-06-26' }],
      ['geosphere_arome_austria', { endedOn: '2026-11-04', lastDataOn: '2026-11-06' }],
      ['kma_gdps', { endedOn: '2026-03-31', lastDataOn: '2026-04-12' }],
      ['kma_ldps', { endedOn: '2026-03-31', lastDataOn: '2026-04-02' }],
      ['kma_seamless', { endedOn: '2026-03-31', lastDataOn: '2026-04-12' }],
      ['ncep_nam_conus', { endedOn: '2026-11-01', lastDataOn: '2026-11-05' }],
    ]);
    const advertised = [
      ...FORECAST_MODELS,
      ...[
        ...ENSEMBLE_MODELS,
        ...ENSEMBLE_MEAN_MODELS,
        ...ARCHIVE_MODELS,
        ...ARCHIVED_FORECAST_MODELS,
        ...SATELLITE_RADIATION_MODELS,
        ...MARINE_MODELS,
        ...FLOOD_MODELS,
      ].map((m) => m.name),
      ...CLIMATE_MODELS,
    ];
    expect(advertised.filter((name) => DISCONTINUED_MODELS.has(name))).toEqual([]);
  });

  it('advertises the ICON ensembles under their published names and leaves the duplicates out (#141)', () => {
    expect(ENSEMBLE_MODELS).toHaveLength(18);
    expect(
      ENSEMBLE_MODELS.filter((m) => m.name.includes('icon') && m.name.endsWith('_eps')),
    ).toEqual([
      { name: 'dwd_icon_seamless_eps', members: 40, note: '40, global/Europe blend' },
      { name: 'dwd_icon_global_eps', members: 40, note: '40, global 13 km' },
      { name: 'dwd_icon_eu_eps', members: 40, regional: true, note: '40, Europe 6.5 km' },
      { name: 'dwd_icon_d2_eps', members: 20, regional: true, note: '20, Central Europe 2 km' },
    ]);
    expect(ENSEMBLE_MODEL_LIST).not.toContain('_native');
    expect(ENSEMBLE_MODEL_LIST).not.toContain('ncep_rrfs_conus_ensemble');
  });

  it('knows the member count of a name upstream still resolves but no list advertises', () => {
    expect(
      Object.fromEntries(
        [
          'dwd_icon_eu_eps',
          'icon_seamless_eps',
          'icon_global_eps',
          'icon_eu_eps',
          'icon_d2_eps',
          'dwd_icon_global_eps_native',
          'dwd_icon_eu_eps_native',
          'dwd_icon_d2_eps_native',
          'bom_access_global_ensemble',
          'a_model_open_meteo_added_later',
        ].map((name) => [name, ensembleMembers(name)]),
      ),
    ).toEqual({
      dwd_icon_eu_eps: 40,
      icon_seamless_eps: 40,
      icon_global_eps: 40,
      icon_eu_eps: 40,
      icon_d2_eps: 20,
      dwd_icon_global_eps_native: 40,
      dwd_icon_eu_eps_native: 40,
      dwd_icon_d2_eps_native: 20,
      bom_access_global_ensemble: 18,
      a_model_open_meteo_added_later: undefined,
    });
  });

  it('publishes the three GloFAS v4 models with their spans, seamless_v4 first as the default (#79)', () => {
    expect(FLOOD_MODELS.map((m) => m.name)).toEqual([
      'seamless_v4',
      'consolidated_v4',
      'forecast_v4',
    ]);
    // The frozen v3 dataset passes through upstream but is not advertised.
    expect(FLOOD_MODEL_NAMES).toBe('seamless_v4, consolidated_v4, forecast_v4');
    expect(FLOOD_MODEL_LIST).toContain(
      'seamless_v4 (default — consolidated_v4 reanalysis before 2023-08-05, forecast_v4 runs from 2023-08-05 into the live forecast)',
    );
    expect(FLOOD_MODEL_LIST).toContain(
      'consolidated_v4 (reanalysis from 1997-01-01 through 2025-05-31',
    );
    expect(FLOOD_MODEL_LIST).toContain('forecast_v4 (forecast runs from 2023-06-01');
  });

  it('publishes the ten marine models the docs page offers, best_match first as the default (#104)', () => {
    expect(MARINE_MODELS.map((m) => m.name)).toEqual([
      'best_match',
      'meteofrance_wave',
      'meteofrance_currents',
      'ecmwf_wam',
      'ecmwf_wam025',
      'ncep_gfswave025',
      'ncep_gfswave016',
      'ewam',
      'gwam',
      'era5_ocean',
    ]);
    expect(MARINE_MODEL_NAMES.split(', ')).toEqual(MARINE_MODELS.map((m) => m.name));
    // The two regional models carry their domain in the advertised list.
    expect(MARINE_MODEL_LIST).toContain('ewam (Europe only');
    expect(MARINE_MODEL_LIST).toContain('ncep_gfswave016 (52.5°N to 15°S');
    expect(MARINE_MODEL_LIST).toContain('ncep_gfswave025 (global 0.25°, 16 days)');
  });

  it('dates GloFAS discharge from 1997-01-01, not the 1984 request floor (#92)', () => {
    // Every reanalysis model answers 1984-01-01 through 1996-12-31 with null.
    expect(FLOOD_DISCHARGE_START_DATE).toBe('1997-01-01');
    expect(FLOOD_MODEL_LIST).not.toContain('1984');
  });

  it('publishes the five ensemble mean models separately from ENSEMBLE_MODELS (#156)', () => {
    expect(ENSEMBLE_MEAN_MODELS.map((m) => m.name)).toEqual([
      'google_weathernext3_ensemble_mean',
      'ecmwf_ifs025_ensemble_mean',
      'ecmwf_aifs025_ensemble_mean',
      'ncep_gefs025_ensemble_mean',
      'dwd_icon_eps_ensemble_mean_seamless',
    ]);
    expect(ENSEMBLE_MEAN_MODEL_NAMES.split(', ')).toEqual(ENSEMBLE_MEAN_MODELS.map((m) => m.name));
    expect(ENSEMBLE_MEAN_MODEL_LIST).toContain('no precipitation_spread');
    expect(ENSEMBLE_MEAN_MODEL_LIST).toContain('_p10/_p25/_p50/_p75/_p90');
    const memberNames = new Set(ENSEMBLE_MODELS.map((m) => m.name));
    for (const model of ENSEMBLE_MEAN_MODELS) {
      expect(memberNames.has(model.name)).toBe(false);
    }
  });

  it('publishes archived forecast and satellite radiation models apart from ARCHIVE_MODELS (#153, #157)', () => {
    expect(ARCHIVE_MODELS).toHaveLength(8);
    expect(ARCHIVED_FORECAST_MODELS.map((m) => m.name)).toEqual([
      'ncep_gfs_seamless',
      'ncep_hrrr_conus',
      'ukmo_seamless',
      'dwd_icon_seamless',
      'dwd_icon_d2',
      'meteofrance_seamless',
      'cmc_gem_seamless',
      'ecmwf_ifs025',
    ]);
    expect(ARCHIVED_FORECAST_MODEL_NAMES.split(', ')).toEqual(
      ARCHIVED_FORECAST_MODELS.map((m) => m.name),
    );
    expect(ARCHIVED_FORECAST_MODEL_LIST).toContain('uv_index UK/Europe only');
    expect(ARCHIVED_FORECAST_MODEL_LIST).toContain('visibility Central Europe only from Jul 2024');
    expect(ARCHIVED_FORECAST_MODEL_LIST).toContain('cape from Mar 2024');

    expect(SATELLITE_RADIATION_MODELS.map((m) => m.name)).toEqual([
      'eumetsat_sarah3',
      'eumetsat_lsa_saf_msg',
      'noaa_goes19',
    ]);
    expect(SATELLITE_RADIATION_MODEL_NAMES.split(', ')).toEqual(
      SATELLITE_RADIATION_MODELS.map((m) => m.name),
    );
    expect(SATELLITE_RADIATION_MODEL_LIST).toContain('land only');
    expect(SATELLITE_RADIATION_MODEL_LIST).not.toContain('jma_jaxa_himawari');
    expect(SATELLITE_RADIATION_MODEL_LIST).not.toContain('jma_jaxa_mtg_fci');
    expect(SATELLITE_RADIATION_MODEL_LIST).not.toContain('satellite_radiation_seamless');

    expect(HISTORICAL_MODEL_NAMES.split(', ')).toEqual(
      [...ARCHIVE_MODELS, ...ARCHIVED_FORECAST_MODELS, ...SATELLITE_RADIATION_MODELS].map(
        (m) => m.name,
      ),
    );
  });
});

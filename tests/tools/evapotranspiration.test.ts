/**
 * @fileoverview Unit tests for the `evapotranspiration` null-masking (#143): which lists get
 * `latent_heat_flux` added, which values each rule nulls and leaves, that an added flux is
 * dropped and a requested one kept, and the notice sentences. Fixtures are live Open-Meteo
 * captures of 2026-12-27 unless a comment says otherwise.
 * @module tests/tools/evapotranspiration.test
 */

import { describe, expect, it } from 'vitest';
import {
  describeWithheldEvapotranspiration,
  describeWithheldPreviewStart,
  type EvapotranspirationEnvelope,
  hasNcepModel,
  isNcepModel,
  maskEvapotranspiration,
  type WithheldValues,
  withFluxForEvapotranspiration,
  withheldSources,
} from '@/mcp-server/tools/evapotranspiration.js';

/** `count` consecutive hourly ISO timestamps from `from`. */
const hours = (count: number, from: string): string[] => {
  const start = Date.parse(`${from}:00Z`);
  return Array.from({ length: count }, (_, i) =>
    new Date(start + i * 3_600_000).toISOString().slice(0, 16),
  );
};

/** An envelope of one hourly block, each column under its variable's own unit. */
const hourlyEnvelope = (
  time: string[],
  columns: Record<string, (number | null)[]>,
): Required<Pick<EvapotranspirationEnvelope, 'hourly' | 'hourly_units'>> => ({
  hourly: { time, ...columns },
  hourly_units: {
    time: 'iso8601',
    ...Object.fromEntries(
      Object.keys(columns).map((name) => [
        name,
        name.startsWith('evapotranspiration') ? 'mm' : 'W/m²',
      ]),
    ),
  },
});

const currentEnvelope = (evapotranspiration: number | null, flux: number | null) => ({
  current: {
    time: '2026-12-27T17:15',
    interval: 900,
    evapotranspiration,
    latent_heat_flux: flux,
  },
  current_units: {
    time: 'iso8601',
    interval: 'seconds',
    evapotranspiration: 'mm',
    latent_heat_flux: 'W/m²',
  },
});

/** Kansas, `ncep_gfs_seamless`, hours 0–23 of 2026-12-28: condensation at 1 and 2, then evaporation. */
const GFS = {
  time: hours(24, '2026-12-28T00:00'),
  evapotranspiration: [
    0, 0.01, 0.01, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  ],
  flux: [
    0, -6.9, -6.9, 0, 0, 0, 6.9, 0, 0, 0, 0, 0, 0, 0, 0, 20.8, 48.6, 83.3, 97.2, 97.2, 83.3, 69.4,
    41.7, 6.9,
  ],
};
/** GFS's flux with a night of heavy dew, so the column sums below 0. */
const NET_DEW_FLUX = GFS.flux.map((w) => (w < 0 ? -600 : w));
/** GFS after rule 2 alone: every 0 beside a positive flux is null, the two 0.01s stay. */
const GFS_SIGN_ONLY = [
  0,
  0.01,
  0.01,
  0,
  0,
  0,
  null,
  0,
  0,
  0,
  0,
  0,
  0,
  0,
  0,
  ...Array<null>(9).fill(null),
];
/** GFS after rules 2 and 3. */
const GFS_BOTH = [
  0,
  null,
  null,
  0,
  0,
  0,
  null,
  0,
  0,
  0,
  0,
  0,
  0,
  0,
  0,
  ...Array<null>(9).fill(null),
];

describe('isNcepModel / hasNcepModel (#150)', () => {
  it.each([
    ['ncep_gfs_seamless', true],
    ['ncep_hrrr_conus', true],
    ['ncep_gefs025', true],
    ['gfs_seamless', true],
    ['gfs013', true],
    ['best_match', false],
    ['era5', false],
    ['ecmwf_ifs', false],
    ['dwd_icon_seamless', false],
    ['cerra', false],
  ])('classifies %s as %s', (model, expected) => {
    expect(isNcepModel(model)).toBe(expected);
  });

  it('checks whether a model selection names any NCEP model', () => {
    expect(hasNcepModel(undefined)).toBe(false);
    expect(hasNcepModel([])).toBe(false);
    expect(hasNcepModel(['best_match', 'era5', 'dwd_icon_seamless'])).toBe(false);
    expect(hasNcepModel(['best_match', 'ncep_gfs_seamless'])).toBe(true);
    expect(hasNcepModel(['dwd_icon_seamless', 'gfs_seamless'])).toBe(true);
  });
});

describe('withFluxForEvapotranspiration (#143)', () => {
  it.each(['evapotranspiration', 'evapotranspiration_previous_day0'])(
    'adds latent_heat_flux beside %s',
    (name) => {
      const variables = ['temperature_2m', name];
      expect(withFluxForEvapotranspiration(variables)).toEqual({
        addedFlux: true,
        variables: ['temperature_2m', name, 'latent_heat_flux'],
      });
      expect(variables).toEqual(['temperature_2m', name]);
    },
  );

  it.each(['latent_heat_flux', 'latent_heat_flux_previous_day0'])(
    'adds nothing where the list already names %s',
    (flux) => {
      const variables = ['evapotranspiration', flux];
      expect(withFluxForEvapotranspiration(variables)).toEqual({ addedFlux: false, variables });
    },
  );

  it('adds it beside latent_heat_flux_previous_day1, which comes back as another column', () => {
    expect(
      withFluxForEvapotranspiration(['evapotranspiration', 'latent_heat_flux_previous_day1']),
    ).toEqual({
      addedFlux: true,
      variables: ['evapotranspiration', 'latent_heat_flux_previous_day1', 'latent_heat_flux'],
    });
  });

  it.each([
    [undefined],
    [[]],
    [['latent_heat_flux']],
    [['et0_fao_evapotranspiration']],
    [['evapotranspiration_previous_day1']],
  ])('leaves %j as it is', (variables) => {
    expect(withFluxForEvapotranspiration(variables)).toEqual({ addedFlux: false, variables });
  });
});

describe('maskEvapotranspiration: hourly columns (#143)', () => {
  it('nulls a 0 beside a positive flux on best_match and keeps every non-zero value and every true 0', () => {
    // 48.1, 11.6 on 2027-01-03: ICON to 09:00, three blended hours, then GFS.
    const { data, withheld } = maskEvapotranspiration(
      hourlyEnvelope(hours(18, '2027-01-03T00:00'), {
        evapotranspiration: [
          0.01, 0.01, 0.01, 0.01, 0.01, 0, 0, 0, 0, 0.01, 0.02, 0.02, 0.01, 0, 0, 0, 0, 0,
        ],
        latent_heat_flux: [
          -6.9, -6.9, -6.9, -6.9, -6.9, 0, 0, 0, 0, -6.9, 1.7, 27.8, 60.8, 90.3, 76.4, 69.4, 62.5,
          48.6,
        ],
      }),
      undefined,
      { hourly: false },
    );
    expect(data.hourly?.evapotranspiration).toEqual([
      0.01,
      0.01,
      0.01,
      0.01,
      0.01,
      0,
      0,
      0,
      0,
      0.01,
      0.02,
      0.02,
      0.01,
      null,
      null,
      null,
      null,
      null,
    ]);
    expect(withheld).toEqual([
      {
        cadence: 'hourly',
        condensationLeft: true,
        count: 5,
        firstRow: 13,
        models: ['best_match'],
        total: 18,
      },
    ]);
  });

  it.each([
    ['best_match, where nothing above 0 is nulled', undefined, GFS.flux, true],
    ['an NCEP column that nets to condensation', ['ncep_gfs_seamless'], NET_DEW_FLUX, true],
    ['an NCEP column rule 3 cleared', ['ncep_gfs_seamless'], GFS.flux, undefined],
  ])('says whether condensation can be among what is left on %s', (_label, models, flux, left) => {
    const { withheld } = maskEvapotranspiration(
      hourlyEnvelope(GFS.time, {
        evapotranspiration: GFS.evapotranspiration,
        latent_heat_flux: flux,
      }),
      models,
      { hourly: false },
    );
    expect(withheld.map(({ condensationLeft }) => condensationLeft)).toEqual([left]);
  });

  it.each([
    ['ncep_gfs_seamless', GFS_BOTH],
    ['gfs_seamless', GFS_BOTH],
    ['gfs013', GFS_BOTH],
    ['best_match', GFS_SIGN_ONLY],
    ['dwd_icon_seamless', GFS.evapotranspiration],
    ['icon_seamless', GFS.evapotranspiration],
    ['ecmwf_ifs025', GFS.evapotranspiration],
  ])('reads one series by its model: %s', (model, expected) => {
    const { data } = maskEvapotranspiration(
      hourlyEnvelope(GFS.time, {
        evapotranspiration: GFS.evapotranspiration,
        latent_heat_flux: GFS.flux,
      }),
      [model],
      { hourly: false },
    );
    expect(data.hourly?.evapotranspiration).toEqual(expected);
    expect(data.hourly?.latent_heat_flux).toEqual(GFS.flux);
  });

  it('reads model-suffixed columns each by its own model', () => {
    const icon = [0.01, 0, 0.02, 0, 0, 0];
    const iconFlux = [-6.9, 0, -13.9, 6.9, 6.9, 6.9];
    const { data, withheld } = maskEvapotranspiration(
      hourlyEnvelope(hours(6, '2026-12-28T00:00'), {
        evapotranspiration_best_match: [0.01, 0, 0, 0.01, 0, 0],
        latent_heat_flux_best_match: [-6.9, 0, 97.2, -6.9, 83.3, 69.4],
        evapotranspiration_ncep_gfs_seamless: [0.01, 0, 0, 0.01, 0, 0],
        latent_heat_flux_ncep_gfs_seamless: [-6.9, 0, 97.2, -6.9, 83.3, 69.4],
        evapotranspiration_dwd_icon_seamless: icon,
        latent_heat_flux_dwd_icon_seamless: iconFlux,
      }),
      ['best_match', 'ncep_gfs_seamless', 'dwd_icon_seamless'],
      { hourly: true },
    );
    expect(data.hourly).toEqual({
      time: hours(6, '2026-12-28T00:00'),
      evapotranspiration_best_match: [0.01, 0, null, 0.01, null, null],
      evapotranspiration_ncep_gfs_seamless: [null, 0, null, null, null, null],
      evapotranspiration_dwd_icon_seamless: icon,
    });
    expect(data.hourly_units).toEqual({
      time: 'iso8601',
      evapotranspiration_best_match: 'mm',
      evapotranspiration_ncep_gfs_seamless: 'mm',
      evapotranspiration_dwd_icon_seamless: 'mm',
    });
    expect(withheld).toEqual([
      {
        cadence: 'hourly',
        condensationLeft: true,
        count: 8,
        firstRow: 0,
        models: ['best_match', 'ncep_gfs_seamless'],
        total: 12,
      },
    ]);
  });

  it('reads the suffixed columns a repeated model name comes back with', () => {
    // models=best_match,best_match answers evapotranspiration_best_match, once.
    const { data, withheld } = maskEvapotranspiration(
      hourlyEnvelope(hours(3, '2026-12-28T00:00'), {
        evapotranspiration_best_match: [0, 0.01, 0],
        latent_heat_flux_best_match: [48.6, -6.9, 0],
      }),
      ['best_match', 'best_match'],
      { hourly: true },
    );
    expect(data.hourly).toEqual({
      time: hours(3, '2026-12-28T00:00'),
      evapotranspiration_best_match: [null, 0.01, 0],
    });
    expect(withheld).toMatchObject([{ count: 1, models: ['best_match'], total: 3 }]);
  });

  /** One of several requested models answered, and its columns carry plain names. */
  it.each([
    [['dwd_icon_d2', 'best_match'], [null, 0.01, 0], true],
    [['ncep_hrrr_conus', 'dwd_icon_d2'], [null, 0.01, 0], true],
    [['ncep_hrrr_conus', 'gfs_seamless'], [null, null, 0], true],
    [['dwd_icon_d2', 'dwd_icon_eu'], [0, 0.01, 0], false],
  ])('reads a plain column under %j', (models, expected, withholds) => {
    const { data, withheld } = maskEvapotranspiration(
      hourlyEnvelope(hours(3, '2026-12-28T00:00'), {
        evapotranspiration: [0, 0.01, 0],
        latent_heat_flux: [48.6, -6.9, 0],
      }),
      models,
      { hourly: true },
    );
    expect(data.hourly?.evapotranspiration).toEqual(expected);
    expect(withheld.map(({ models: named, unattributed }) => ({ named, unattributed }))).toEqual(
      withholds ? [{ named: models, unattributed: true }] : [],
    );
  });

  it('nulls member columns by their own flux: past the horizon as missing, before it as withheld', () => {
    // ncep_gefs025 at 39, -95 across its horizon, 2027-01-06T06:00.
    const zeros = [0, 0, 0, 0];
    const envelope = hourlyEnvelope(hours(4, '2027-01-06T04:00'), {
      evapotranspiration: zeros,
      evapotranspiration_member01: zeros,
      latent_heat_flux: [6.9, 6.9, 6.9, null],
      latent_heat_flux_member01: [6.9, 0, 0, null],
    });
    const { covered, data, withheld } = maskEvapotranspiration(envelope, ['ncep_gefs025'], {
      hourly: true,
    });
    expect(covered.hourly).toEqual({
      time: envelope.hourly.time,
      evapotranspiration: [0, 0, 0, null],
      evapotranspiration_member01: [0, 0, 0, null],
    });
    expect(data.hourly).toEqual({
      time: envelope.hourly.time,
      evapotranspiration: [null, null, null, null],
      evapotranspiration_member01: [null, 0, 0, null],
    });
    expect(withheld).toEqual([
      { cadence: 'hourly', count: 4, firstRow: 0, models: ['ncep_gefs025'], total: 6 },
    ]);
    // The caller's envelope is untouched.
    expect(envelope.hourly.evapotranspiration).toEqual([0, 0, 0, 0]);
    expect(envelope.hourly_units).toHaveProperty('latent_heat_flux_member01');
  });

  it('reads _memberNN_<model> columns by the model they end in', () => {
    const { data, withheld } = maskEvapotranspiration(
      hourlyEnvelope(hours(3, '2026-12-28T00:00'), {
        evapotranspiration_ncep_gefs025: [0, 0.01, 0],
        evapotranspiration_member01_ncep_gefs025: [0.01, 0.01, 0],
        latent_heat_flux_ncep_gefs025: [48.6, -6.9, 0],
        // A member whose net flux is condensation: nothing says its sign is NCEP's.
        latent_heat_flux_member01_ncep_gefs025: [-6.9, -6.9, 6.9],
      }),
      ['ncep_gefs025', 'ecmwf_ifs025_ensemble'],
      { hourly: true },
    );
    expect(data.hourly).toEqual({
      time: hours(3, '2026-12-28T00:00'),
      evapotranspiration_ncep_gefs025: [null, null, 0],
      evapotranspiration_member01_ncep_gefs025: [0.01, 0.01, null],
    });
    expect(withheld).toMatchObject([{ count: 3, models: ['ncep_gefs025'], total: 6 }]);
  });

  it.each([['dwd_icon_seamless'], ['best_match'], ['some_future_model']])(
    'nulls a 0 beside a null flux as missing on %s, never as withheld',
    (model) => {
      const { covered, data, withheld } = maskEvapotranspiration(
        hourlyEnvelope(hours(3, '2026-12-28T00:00'), {
          evapotranspiration: [0.02, 0, 0],
          latent_heat_flux: [-13.9, 0, null],
        }),
        [model],
        { hourly: false },
      );
      expect(covered.hourly?.evapotranspiration).toEqual([0.02, 0, null]);
      expect(data.hourly?.evapotranspiration).toEqual([0.02, 0, null]);
      expect(withheld).toEqual([]);
    },
  );

  it('keeps ICON dew, a correct 0 beside a flux up to 138.9 W/m²', () => {
    // 45, -50 (fog on the Grand Banks), 2026-06-25T04:00 on.
    const { data, withheld } = maskEvapotranspiration(
      hourlyEnvelope(hours(6, '2026-06-25T04:00'), {
        evapotranspiration: [0, 0, 0, 0, 0, 0],
        latent_heat_flux: [104.2, 111.1, 118.1, 138.9, 138.9, 111.1],
      }),
      ['dwd_icon_seamless'],
      { hourly: true },
    );
    expect(data.hourly?.evapotranspiration).toEqual([0, 0, 0, 0, 0, 0]);
    expect(withheld).toEqual([]);
  });

  it('nulls nothing on an NCEP model once upstream returns its evaporation with ICON’s sign, but still flags unverified condensation (#151)', () => {
    // Constructed: values above 0 beside negative flux on a named NCEP model with no positive flux
    // are left intact (never corrupting fixed upstream data), while carrying the condensation caveat.
    const evapotranspiration = [0, 0.03, 0.07, 0];
    const { data, withheld } = maskEvapotranspiration(
      hourlyEnvelope(hours(4, '2026-12-28T15:00'), {
        evapotranspiration,
        latent_heat_flux: [0, -20.8, -48.6, 0],
      }),
      ['ncep_gfs_seamless'],
      { hourly: true },
    );
    expect(data.hourly?.evapotranspiration).toEqual(evapotranspiration);
    expect(withheld).toEqual([
      {
        cadence: 'hourly',
        condensationLeft: true,
        count: 0,
        models: ['ncep_gfs_seamless'],
        total: 4,
      },
    ]);
  });

  it('drops _archive_best_match flux beside an NCEP model without leaking (#150)', () => {
    // Live capture shape: p2-archive-core-models + p3a-archive-ncep-gfs-repro on /v1/archive.
    const envelope = {
      hourly: {
        time: hours(4, '2026-12-19T06:00'),
        evapotranspiration_archive_best_match: [null, null, null, null],
        latent_heat_flux_archive_best_match: [null, null, null, null],
        evapotranspiration_ncep_gfs_seamless: [0, 0.01, 0, 0],
        latent_heat_flux_ncep_gfs_seamless: [0, -6.9, 20.8, 55.6],
      },
      hourly_units: {
        time: 'iso8601',
        evapotranspiration_archive_best_match: 'undefined',
        latent_heat_flux_archive_best_match: 'undefined',
        evapotranspiration_ncep_gfs_seamless: 'mm',
        latent_heat_flux_ncep_gfs_seamless: 'W/m²',
      },
    };
    const { covered, data, withheld } = maskEvapotranspiration(
      envelope,
      ['best_match', 'ncep_gfs_seamless'],
      { hourly: true },
    );
    for (const step of [covered, data]) {
      expect(Object.keys(step.hourly ?? {})).toEqual([
        'time',
        'evapotranspiration_archive_best_match',
        'evapotranspiration_ncep_gfs_seamless',
      ]);
      expect(Object.keys(step.hourly_units ?? {})).toEqual([
        'time',
        'evapotranspiration_archive_best_match',
        'evapotranspiration_ncep_gfs_seamless',
      ]);
    }
    expect(data.hourly?.evapotranspiration_ncep_gfs_seamless).toEqual([0, null, null, null]);
    expect(withheld).toEqual([
      {
        cadence: 'hourly',
        count: 3,
        firstRow: 1,
        models: ['ncep_gfs_seamless'],
        total: 4,
      },
    ]);
  });

  it('emits no notice on best_match with count === 0 even when values above 0 sit beside negative flux (European ICON rows)', () => {
    // Characterization: European best_match is pure ICON for ~7.5 days (count === 0).
    const { data, withheld } = maskEvapotranspiration(
      hourlyEnvelope(hours(4, '2026-12-29T17:00'), {
        evapotranspiration: [0.01, 0.03, 0.08, 0.05],
        latent_heat_flux: [-6.9, -20.8, -55.6, -34.7],
      }),
      undefined,
      { hourly: true },
    );
    expect(data.hourly?.evapotranspiration).toEqual([0.01, 0.03, 0.08, 0.05]);
    expect(withheld).toEqual([]);
  });

  it('keeps condensation-only hourly columns on named NCEP models when count === 0 (#151)', () => {
    // Live capture slice: issue-151/captures/p5-fairbanks-gefs-ensemble.json (64.84, -147.72).
    const { data, withheld } = maskEvapotranspiration(
      hourlyEnvelope(hours(4, '2026-12-29T10:00'), {
        evapotranspiration: [0, 0, 0, 0],
        evapotranspiration_member01: [0, 0.01, 0.01, 0.01],
        latent_heat_flux: [0, 0, 0, 0],
        latent_heat_flux_member01: [0, -6.9, -6.9, -6.9],
      }),
      ['ncep_gefs025'],
      { hourly: true },
    );
    expect(data.hourly?.evapotranspiration_member01).toEqual([0, 0.01, 0.01, 0.01]);
    expect(withheld).toEqual([
      {
        cadence: 'hourly',
        condensationLeft: true,
        count: 0,
        models: ['ncep_gefs025'],
        total: 8,
      },
    ]);
    expect(withheldSources(withheld).get('evapotranspiration')).toEqual(new Set(['ncep_gefs025']));
  });

  it('preserves condensation-only NCEP model B beside withheld NCEP model A in multi-model responses (#151)', () => {
    const { data, withheld } = maskEvapotranspiration(
      hourlyEnvelope(hours(3, '2026-12-29T10:00'), {
        evapotranspiration_ncep_gfs_global: [0, 0.01, 0],
        latent_heat_flux_ncep_gfs_global: [48.6, -6.9, 0],
        evapotranspiration_ncep_hrrr_conus: [0, 0.01, 0],
        latent_heat_flux_ncep_hrrr_conus: [0, -6.9, 0],
      }),
      ['ncep_gfs_global', 'ncep_hrrr_conus'],
      { hourly: true },
    );
    expect(data.hourly?.evapotranspiration_ncep_gfs_global).toEqual([null, null, 0]);
    expect(data.hourly?.evapotranspiration_ncep_hrrr_conus).toEqual([0, 0.01, 0]);
    expect(withheld).toEqual([
      {
        cadence: 'hourly',
        condensationModels: ['ncep_hrrr_conus'],
        count: 2,
        firstRow: 0,
        models: ['ncep_gfs_global'],
        total: 3,
      },
    ]);
    expect(withheldSources(withheld).get('evapotranspiration')).toEqual(
      new Set(['ncep_gfs_global', 'ncep_hrrr_conus']),
    );
  });

  it('keeps unattributed plain condensation-only columns only when every candidate model is NCEP (#151)', () => {
    const envelope = hourlyEnvelope(hours(3, '2026-12-29T10:00'), {
      evapotranspiration: [0, 0.01, 0],
      latent_heat_flux: [0, -6.9, 0],
    });
    const bothNcep = maskEvapotranspiration(envelope, ['ncep_hrrr_conus', 'gfs_seamless'], {
      hourly: true,
    });
    expect(bothNcep.withheld).toEqual([
      {
        cadence: 'hourly',
        condensationLeft: true,
        count: 0,
        models: ['ncep_hrrr_conus', 'gfs_seamless'],
        total: 3,
        unattributed: true,
      },
    ]);
    const mixed = maskEvapotranspiration(envelope, ['ncep_hrrr_conus', 'dwd_icon_d2'], {
      hourly: true,
    });
    expect(mixed.withheld).toEqual([]);
  });

  it('reads an inch column by the same signs', () => {
    const { data } = maskEvapotranspiration(
      hourlyEnvelope(hours(4, '2026-12-27T00:00'), {
        evapotranspiration: [0.001, 0, 0, 0],
        latent_heat_flux: [-20.8, -6.9, 0, 48.6],
      }),
      undefined,
      { hourly: true },
    );
    expect(data.hourly?.evapotranspiration).toEqual([0.001, 0, 0, null]);
  });

  it('drops an added flux only, never a caller’s latent_heat_flux_previous_day1', () => {
    const lead = [null, null];
    const { covered, data } = maskEvapotranspiration(
      hourlyEnvelope(hours(2, '2026-12-28T00:00'), {
        evapotranspiration_best_match: [0, 0],
        latent_heat_flux_previous_day1_best_match: lead,
        latent_heat_flux_best_match: [48.6, 0],
        evapotranspiration_dwd_icon_seamless: [0.02, 0],
        latent_heat_flux_previous_day1_dwd_icon_seamless: lead,
        latent_heat_flux_dwd_icon_seamless: [-13.9, 0],
      }),
      ['best_match', 'dwd_icon_seamless'],
      { hourly: true },
    );
    for (const envelope of [covered, data]) {
      expect(Object.keys(envelope.hourly ?? {})).toEqual([
        'time',
        'evapotranspiration_best_match',
        'latent_heat_flux_previous_day1_best_match',
        'evapotranspiration_dwd_icon_seamless',
        'latent_heat_flux_previous_day1_dwd_icon_seamless',
      ]);
      expect(Object.keys(envelope.hourly_units ?? {})).toEqual([
        'time',
        'evapotranspiration_best_match',
        'latent_heat_flux_previous_day1_best_match',
        'evapotranspiration_dwd_icon_seamless',
        'latent_heat_flux_previous_day1_dwd_icon_seamless',
      ]);
    }
  });

  it('drops an added flux a model does not serve, leaving the unserved evapotranspiration', () => {
    const envelope = {
      hourly: {
        time: hours(2, '2026-12-28T00:00'),
        evapotranspiration: [null, null],
        latent_heat_flux: [null, null],
      },
      hourly_units: {
        time: 'iso8601',
        evapotranspiration: 'undefined',
        latent_heat_flux: 'undefined',
      },
    };
    const { data, withheld } = maskEvapotranspiration(envelope, ['ecmwf_ifs025'], { hourly: true });
    expect(data).toEqual({
      hourly: { time: envelope.hourly.time, evapotranspiration: [null, null] },
      hourly_units: { time: 'iso8601', evapotranspiration: 'undefined' },
    });
    expect(withheld).toEqual([]);
  });

  it('returns the same envelope when there is nothing to read or drop', () => {
    const envelope = hourlyEnvelope(hours(1, '2026-12-28T00:00'), { temperature_2m: [3.1] });
    const { covered, data, withheld } = maskEvapotranspiration(envelope, undefined, {
      hourly: false,
    });
    expect(covered).toBe(envelope);
    expect(data).toBe(envelope);
    expect(withheld).toEqual([]);
  });
});

describe('maskEvapotranspiration: the current block (#143)', () => {
  const both = { current: true, hourly: false };

  it.each([
    ['a 0 beside a positive flux on best_match', 0, 83.3, undefined, null, 1, undefined],
    ['a 0 beside a positive flux on NCEP', 0, 83.3, ['ncep_gfs_seamless'], null, 1, undefined],
    ['a 0 beside a positive flux on ICON', 0, 83.3, ['dwd_icon_seamless'], 0, 0, undefined],
    ['evaporation from ICON through best_match', 0.03, -20.8, undefined, 0.03, 0, undefined],
    ['a value above 0 on NCEP, with no column to sum', 0.01, -6.9, ['gfs013'], 0.01, 0, true],
    ['a true 0', 0, 0, undefined, 0, 0, undefined],
    ['a 0 beside a null flux', 0, null, ['dwd_icon_seamless'], null, 0, undefined],
  ] as const)('%s', (_label, value, flux, models, expected, count, condensationLeft) => {
    const { data, withheld } = maskEvapotranspiration(currentEnvelope(value, flux), models, both);
    expect(data).toEqual({
      current: { time: '2026-12-27T17:15', interval: 900, evapotranspiration: expected },
      current_units: { time: 'iso8601', interval: 'seconds', evapotranspiration: 'mm' },
    });
    expect(withheld.map((block) => [block.cadence, block.count, block.condensationLeft])).toEqual(
      count === 0 && !condensationLeft ? [] : [['current', count, condensationLeft]],
    );
  });

  it('nulls current condensation on a named NCEP model when hourly flux sums above 0, keeping covered intact (#151)', () => {
    // Live capture: issue-151/captures/p1-yellowstone-gfs.json (44.5, -110.6, 2026-12-29T14:00Z).
    const { covered, data, withheld } = maskEvapotranspiration(
      {
        ...currentEnvelope(0.02, -13.9),
        ...hourlyEnvelope(hours(3, '2026-12-29T14:00'), {
          evapotranspiration: [0.02, 0, 0],
          latent_heat_flux: [-13.9, 0, 48.6],
        }),
      },
      ['ncep_gfs_seamless'],
      { current: true, hourly: true },
    );
    expect(data.current?.evapotranspiration).toBeNull();
    expect(covered.current?.evapotranspiration).toBe(0.02);
    expect(data.hourly?.evapotranspiration).toEqual([null, 0, null]);
    expect(withheld).toEqual([
      { cadence: 'hourly', count: 2, firstRow: 0, models: ['ncep_gfs_seamless'], total: 3 },
      { cadence: 'current', count: 1, firstRow: 0, models: ['ncep_gfs_seamless'], total: 1 },
    ]);
  });

  it('uses repeated-model suffixed hourly flux or flux-only hourly blocks to prove current sign (#151)', () => {
    // Repeated single model allowed by current_multi_model returns suffixed hourly columns beside plain current.
    const repeated = maskEvapotranspiration(
      {
        ...currentEnvelope(0.02, -13.9),
        ...hourlyEnvelope(hours(2, '2026-12-29T14:00'), {
          evapotranspiration_ncep_gfs_seamless: [0.02, 0],
          latent_heat_flux_ncep_gfs_seamless: [-13.9, 48.6],
        }),
      },
      ['ncep_gfs_seamless', 'ncep_gfs_seamless'],
      { current: true, hourly: true },
    );
    expect(repeated.data.current?.evapotranspiration).toBeNull();
    expect(repeated.covered.current?.evapotranspiration).toBe(0.02);
    expect(repeated.withheld.find((b) => b.cadence === 'current')).toEqual({
      cadence: 'current',
      count: 1,
      firstRow: 0,
      models: ['ncep_gfs_seamless'],
      total: 1,
    });

    // Hourly requested only latent_heat_flux (without hourly evapotranspiration).
    const fluxOnly = maskEvapotranspiration(
      {
        ...currentEnvelope(0.02, -13.9),
        ...hourlyEnvelope(hours(2, '2026-12-29T14:00'), {
          latent_heat_flux: [-13.9, 48.6],
        }),
      },
      ['ncep_gfs_seamless'],
      { current: true, hourly: false },
    );
    expect(fluxOnly.data.current?.evapotranspiration).toBeNull();
    expect(fluxOnly.covered.current?.evapotranspiration).toBe(0.02);
    expect(fluxOnly.withheld).toEqual([
      { cadence: 'current', count: 1, firstRow: 0, models: ['ncep_gfs_seamless'], total: 1 },
    ]);
  });

  it('never nulls current > 0 on best_match, ICON, or NCEP with hourly netFlux <= 0 (#151)', () => {
    const hourlyPositive = hourlyEnvelope(hours(2, '2026-12-29T14:00'), {
      evapotranspiration: [0.02, 0],
      latent_heat_flux: [-13.9, 48.6],
    });
    // best_match: European ICON current beside GFS hourly must NEVER null current.
    const blend = maskEvapotranspiration(
      { ...currentEnvelope(0.02, -13.9), ...hourlyPositive },
      undefined,
      { current: true, hourly: true },
    );
    expect(blend.data.current?.evapotranspiration).toBe(0.02);
    expect(blend.withheld.map(({ cadence }) => cadence)).toEqual(['hourly']);

    // ICON: right sign, never touched.
    const icon = maskEvapotranspiration(
      { ...currentEnvelope(0.02, -13.9), ...hourlyPositive },
      ['dwd_icon_seamless'],
      { current: true, hourly: true },
    );
    expect(icon.data.current?.evapotranspiration).toBe(0.02);
    expect(icon.withheld).toEqual([]);

    // NCEP when hourly netFlux <= 0: current stays non-null, with condensation caveat.
    const netNeg = maskEvapotranspiration(
      {
        ...currentEnvelope(0.02, -13.9),
        ...hourlyEnvelope(hours(2, '2026-12-29T14:00'), {
          evapotranspiration: [0.02, 0],
          latent_heat_flux: [-13.9, 0],
        }),
      },
      ['ncep_gfs_seamless'],
      { current: true, hourly: true },
    );
    expect(netNeg.data.current?.evapotranspiration).toBe(0.02);
    expect(netNeg.withheld).toEqual([
      {
        cadence: 'hourly',
        condensationLeft: true,
        count: 0,
        models: ['ncep_gfs_seamless'],
        total: 2,
      },
      {
        cadence: 'current',
        condensationLeft: true,
        count: 0,
        models: ['ncep_gfs_seamless'],
        total: 1,
      },
    ]);
  });

  it('keeps the withheld value in what the coverage notices read', () => {
    const { covered } = maskEvapotranspiration(currentEnvelope(0, 83.3), undefined, both);
    expect(covered.current?.evapotranspiration).toBe(0);
  });

  it('keeps or drops the flux of each block by that block’s own list', () => {
    const { data, withheld } = maskEvapotranspiration(
      {
        ...currentEnvelope(0, 83.3),
        ...hourlyEnvelope(hours(2, '2026-12-28T00:00'), {
          evapotranspiration: [0, 0],
          latent_heat_flux: [48.6, 0],
        }),
      },
      undefined,
      { current: false, hourly: true },
    );
    expect(data.current).toHaveProperty('latent_heat_flux', 83.3);
    expect(data.current_units).toHaveProperty('latent_heat_flux', 'W/m²');
    expect(data.hourly).not.toHaveProperty('latent_heat_flux');
    expect(withheld.map(({ cadence }) => cadence)).toEqual(['hourly', 'current']);
  });
});

const hourlyWithheld = (over: Partial<WithheldValues> = {}): WithheldValues => ({
  cadence: 'hourly',
  count: 291,
  firstRow: 6,
  models: ['best_match'],
  total: 384,
  ...over,
});
const CURRENT_WITHHELD: WithheldValues = {
  cadence: 'current',
  count: 1,
  firstRow: 0,
  models: ['best_match'],
  total: 1,
};

describe('describeWithheldEvapotranspiration (#143)', () => {
  it('says nothing when nothing was withheld', () => {
    expect(describeWithheldEvapotranspiration([], undefined)).toBeUndefined();
  });

  it('counts the hourly values, gives the reason, and names what to read on the forecast tool', () => {
    expect(
      describeWithheldEvapotranspiration(
        [hourlyWithheld()],
        undefined,
        'dwd_icon_seamless (about 7 days ahead)',
      ),
    ).toBe(
      '291 of 384 hourly evapotranspiration values are withheld as null: Open-Meteo computes them from latent_heat_flux as if negative meant evaporation, and NCEP models, which best_match mixes in without saying where, send the opposite sign, so their evaporation comes back as 0 and their condensation as evaporation. Read latent_heat_flux from ncep_gfs_seamless instead (the raw flux, where positive is evaporation and 1 W/m² is 0.00144 mm an hour), evapotranspiration from dwd_icon_seamless (about 7 days ahead), or et0_fao_evapotranspiration (for a reference grass surface).',
    );
  });

  it('uses the caller’s qualifier on correctModel without hardcoding a forecast horizon (#150)', () => {
    const sentence = describeWithheldEvapotranspiration(
      [hourlyWithheld({ count: 30, models: ['ncep_gfs_seamless'], total: 72 })],
      ['ncep_gfs_seamless'],
      'dwd_icon_seamless (from November 2022 on)',
    );
    expect(sentence).toContain('evapotranspiration from dwd_icon_seamless (from November 2022 on)');
    expect(sentence).not.toContain('about 7 days ahead');
  });

  it('says that condensation can be among the values above 0 it leaves', () => {
    const sentence = (block: Partial<WithheldValues>) =>
      describeWithheldEvapotranspiration(
        [hourlyWithheld(block)],
        undefined,
        'dwd_icon_seamless (about 7 days ahead)',
      );
    expect(sentence({ condensationLeft: true })).toContain(
      'and their condensation as evaporation. Values above 0 left in the same columns can be that condensation. Read latent_heat_flux',
    );
    expect(sentence({})).not.toContain('above 0 left');
  });

  it('leaves best_match and the forecast model out where neither applies', () => {
    expect(
      describeWithheldEvapotranspiration(
        [hourlyWithheld({ count: 6751, models: ['ncep_gefs025'], total: 7657 })],
        ['ncep_gefs025'],
      ),
    ).toBe(
      '6751 of 7657 hourly evapotranspiration values are withheld as null: Open-Meteo computes them from latent_heat_flux as if negative meant evaporation, and NCEP models send the opposite sign, so their evaporation comes back as 0 and their condensation as evaporation. Read latent_heat_flux instead (the raw flux: on NCEP models positive is evaporation, and 1 W/m² is 0.00144 mm an hour) or et0_fao_evapotranspiration (for a reference grass surface).',
    );
  });

  it('emits dedicated condensation-only notices and never "0 of N ... withheld" (#151)', () => {
    const currentOnly = describeWithheldEvapotranspiration(
      [
        {
          cadence: 'current',
          condensationLeft: true,
          count: 0,
          models: ['ncep_gfs_seamless'],
          total: 1,
        },
      ],
      ['ncep_gfs_seamless'],
      'dwd_icon_seamless (about 7 days ahead)',
    );
    expect(currentOnly).toBe(
      'The current evapotranspiration value is left in place but can be condensation rather than evaporation: Open-Meteo computes it from latent_heat_flux as if negative meant evaporation, and NCEP models send the opposite sign, so their evaporation comes back as 0 and their condensation as evaporation. Read latent_heat_flux instead (the raw flux: on NCEP models positive is evaporation, and 1 W/m² is 0.00144 mm an hour), evapotranspiration from dwd_icon_seamless (about 7 days ahead), or et0_fao_evapotranspiration (for a reference grass surface).',
    );
    expect(currentOnly).not.toMatch(/0 of \d+/);

    const hourlySingle = describeWithheldEvapotranspiration(
      [
        {
          cadence: 'hourly',
          condensationLeft: true,
          count: 0,
          models: ['ncep_gefs025'],
          total: 744,
        },
      ],
      ['ncep_gefs025'],
    );
    expect(hourlySingle).toBe(
      'Hourly evapotranspiration values above 0 are left in place but can be condensation rather than evaporation: Open-Meteo computes them from latent_heat_flux as if negative meant evaporation, and NCEP models send the opposite sign, so their evaporation comes back as 0 and their condensation as evaporation. Read latent_heat_flux instead (the raw flux: on NCEP models positive is evaporation, and 1 W/m² is 0.00144 mm an hour) or et0_fao_evapotranspiration (for a reference grass surface).',
    );

    const hourlyMulti = describeWithheldEvapotranspiration(
      [
        {
          cadence: 'hourly',
          condensationLeft: true,
          count: 0,
          models: ['ncep_hrrr_conus'],
          total: 24,
        },
      ],
      ['ncep_hrrr_conus', 'dwd_icon_seamless'],
      'dwd_icon_seamless (from November 2022 on)',
    );
    expect(hourlyMulti).toMatch(
      /^Hourly evapotranspiration values above 0 from ncep_hrrr_conus are left in place but can be condensation rather than evaporation: /,
    );
    expect(hourlyMulti).toContain('dwd_icon_seamless (from November 2022 on)');

    const bothCondensation = describeWithheldEvapotranspiration(
      [
        {
          cadence: 'hourly',
          condensationLeft: true,
          count: 0,
          models: ['ncep_gfs_seamless'],
          total: 24,
        },
        {
          cadence: 'current',
          condensationLeft: true,
          count: 0,
          models: ['ncep_gfs_seamless'],
          total: 1,
        },
      ],
      ['ncep_gfs_seamless'],
      'dwd_icon_seamless (about 7 days ahead)',
    );
    expect(bothCondensation).toMatch(
      /^Hourly evapotranspiration values above 0 and the current one are left in place but can be condensation rather than evaporation: /,
    );

    // Multi-model: one model withheld (count > 0), another condensation-only (condensationModels).
    const mixedModels = describeWithheldEvapotranspiration(
      [
        hourlyWithheld({
          condensationModels: ['ncep_hrrr_conus'],
          count: 10,
          models: ['ncep_gfs_global'],
          total: 24,
        }),
      ],
      ['ncep_gfs_global', 'ncep_hrrr_conus'],
      'dwd_icon_seamless (about 7 days ahead)',
    );
    expect(mixedModels).toContain(
      '10 of 24 hourly evapotranspiration values from ncep_gfs_global are withheld as null:',
    );
    expect(mixedModels).toContain(
      'Values above 0 in hourly evapotranspiration from ncep_hrrr_conus can be that condensation.',
    );

    // Mixed cadences: current withheld + hourly condensation-only (must never say "0 of 24 withheld").
    const currentWithheldHourlyCond = describeWithheldEvapotranspiration(
      [
        {
          cadence: 'hourly',
          condensationLeft: true,
          count: 0,
          models: ['ncep_gfs_seamless'],
          total: 24,
        },
        { ...CURRENT_WITHHELD, models: ['ncep_gfs_seamless'] },
      ],
      ['ncep_gfs_seamless'],
      'dwd_icon_seamless (about 7 days ahead)',
    );
    expect(currentWithheldHourlyCond).toMatch(
      /^The current evapotranspiration value is withheld as null: /,
    );
    expect(currentWithheldHourlyCond).toContain(
      'Hourly evapotranspiration values above 0 can be that condensation.',
    );
    expect(currentWithheldHourlyCond).not.toMatch(/0 of \d+/);

    // Mixed cadences: hourly withheld (netFlux <= 0) + current condensation-only (must never claim current is withheld).
    const hourlyWithheldCurrentCond = describeWithheldEvapotranspiration(
      [
        hourlyWithheld({
          condensationLeft: true,
          count: 10,
          models: ['ncep_gfs_seamless'],
          total: 24,
        }),
        {
          cadence: 'current',
          condensationLeft: true,
          count: 0,
          models: ['ncep_gfs_seamless'],
          total: 1,
        },
      ],
      ['ncep_gfs_seamless'],
      'dwd_icon_seamless (about 7 days ahead)',
    );
    expect(hourlyWithheldCurrentCond).toMatch(
      /^10 of 24 hourly evapotranspiration values are withheld as null: /,
    );
    expect(hourlyWithheldCurrentCond).not.toContain('and the current one are withheld');
    expect(hourlyWithheldCurrentCond).toContain(
      'Values above 0 left in the same columns and the current evapotranspiration value can be that condensation.',
    );
  });

  it.each([
    [[CURRENT_WITHHELD], undefined, 'The current evapotranspiration value is withheld as null: '],
    [
      [hourlyWithheld(), CURRENT_WITHHELD],
      undefined,
      '291 of 384 hourly evapotranspiration values and the current one are withheld as null: ',
    ],
    [
      [hourlyWithheld({ count: 1 })],
      ['best_match'],
      '1 of 384 hourly evapotranspiration values is withheld as null: ',
    ],
    [
      [hourlyWithheld({ count: 610, models: ['best_match', 'ncep_gfs_seamless'], total: 768 })],
      ['best_match', 'ncep_gfs_seamless', 'dwd_icon_seamless'],
      '610 of 768 hourly evapotranspiration values from best_match, ncep_gfs_seamless are withheld as null: ',
    ],
    [
      [hourlyWithheld({ models: ['dwd_icon_d2', 'best_match'], unattributed: true })],
      ['dwd_icon_d2', 'best_match'],
      '291 of 384 hourly evapotranspiration values from one of dwd_icon_d2, best_match are withheld as null: ',
    ],
    // A name sent twice is still one model, which needs no naming.
    [
      [hourlyWithheld()],
      ['best_match', 'best_match'],
      '291 of 384 hourly evapotranspiration values are withheld as null: ',
    ],
  ])('opens on what was withheld (%#)', (withheld, models, opening) => {
    const sentence = describeWithheldEvapotranspiration(
      withheld,
      models,
      'dwd_icon_seamless (about 7 days ahead)',
    );
    expect(sentence?.slice(0, opening.length)).toBe(opening);
  });
});

describe('describeWithheldPreviewStart (#143)', () => {
  const rows = hours(10, '2026-12-28T00:00').map((time) => ({ time }));

  it('says why the preview starts past rows that hold withheld values', () => {
    expect(
      describeWithheldPreviewStart([hourlyWithheld({ firstRow: 2 })], rows, rows.slice(4, 7)),
    ).toBe(
      'The hourly preview starts at 2026-12-28T04:00: the 4 rows before it hold no model value once evapotranspiration is withheld.',
    );
    expect(
      describeWithheldPreviewStart([hourlyWithheld({ firstRow: 0 })], rows, rows.slice(1, 7)),
    ).toBe(
      'The hourly preview starts at 2026-12-28T01:00: the 1 row before it holds no model value once evapotranspiration is withheld.',
    );
  });

  it.each([
    ['nothing was withheld', [], rows, rows.slice(4)],
    ['the preview starts on the first row', [hourlyWithheld({ firstRow: 0 })], rows, rows],
    ['the skipped rows hold none', [hourlyWithheld({ firstRow: 4 })], rows, rows.slice(4)],
    ['only the current value was withheld', [CURRENT_WITHHELD], rows, rows.slice(4)],
    [
      'only condensation-only hourly values exist (count === 0)',
      [
        {
          cadence: 'hourly' as const,
          condensationLeft: true as const,
          count: 0,
          models: ['ncep_gefs025'],
          total: 10,
        },
      ],
      rows,
      rows.slice(4),
    ],
    ['there are no hourly rows', [CURRENT_WITHHELD], undefined, undefined],
  ])('says nothing when %s', (_label, withheld, hourly, preview) => {
    expect(describeWithheldPreviewStart(withheld, hourly, preview)).toBeUndefined();
  });
});

describe('minutely_15 evapotranspiration masking (#155)', () => {
  const m15Times = (count: number, from = '2026-12-29T00:00'): string[] => {
    const start = Date.parse(`${from}:00Z`);
    return Array.from({ length: count }, (_, i) =>
      new Date(start + i * 900_000).toISOString().slice(0, 16),
    );
  };

  /** Live capture: issue-155/captures/m8a-yellowstone-m15-gfs-et.json (ncep_gfs_seamless, 96 rows). */
  const YELLOWSTONE_GFS_M15 = {
    time: m15Times(96, '2026-12-29T00:00'),
    evapotranspiration: [
      0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01,
      0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0, 0, 0, 0, 0, 0.01, 0.01, 0.01, 0.01, 0.01,
      0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0, 0, 0, 0, 0, 0.01, 0.01, 0.01, 0.02, 0.02, 0.02, 0.02,
      0.01, 0.01, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 0, 0, 0, 0, 0, 0, 0,
    ],
    latent_heat_flux: [
      0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, -6.9, -6.9, -6.9, -6.9, -6.9, -6.9, -6.9, -6.9,
      -6.9, -6.9, -6.9, -6.9, -6.9, -6.9, -6.9, -6.9, 0, 0, 0, 0, 0, -6.9, -6.9, -6.9, -6.9, -6.9,
      -6.9, -6.9, -6.9, -6.9, -6.9, -6.9, 0, 0, 0, 0, 0, -6.9, -6.9, -6.9, -13.9, -13.9, -13.9,
      -13.9, -6.9, -6.9, 0, 0, 6.9, 6.9, 6.9, 6.9, 13.9, 13.9, 20.8, 27.8, 34.7, 41.7, 48.6, 55.6,
      62.5, 69.4, 76.4, 83.3, 83.3, 83.3, 83.3, 83.3, 76.4, 76.4, 69.4, 62.5, 62.5, 55.6, 48.6,
      41.7, 34.7, 27.8, 20.8, 13.9, 13.9, 6.9,
    ],
  };

  /** Live capture slice: issue-155/captures/m8b-hamburg-m15-icon-et.json (dwd_icon_seamless). */
  const HAMBURG_ICON_M15 = {
    time: m15Times(8, '2026-12-29T00:00'),
    evapotranspiration: [0.02, 0.02, 0.02, 0.02, 0.02, 0.02, 0.02, 0.02],
    latent_heat_flux: [-13.9, -13.9, -13.9, -13.9, -13.9, -13.9, -13.9, -13.9],
  };

  it('nulls both reversed-sign evaporation (rule 2) and condensation (rule 3) on Yellowstone GFS minutely_15 and drops added flux', () => {
    const envelope: EvapotranspirationEnvelope = {
      minutely_15: YELLOWSTONE_GFS_M15,
      minutely_15_units: { time: 'iso8601', evapotranspiration: 'mm', latent_heat_flux: 'W/m²' },
    };

    const { covered, data, withheld } = maskEvapotranspiration(envelope, ['ncep_gfs_seamless'], {
      hourly: false,
      minutely_15: true,
    });

    // Rule 1 touches nothing because flux is non-null throughout; rules 2 (34) + 3 (36) null 70 of 96.
    expect(covered.minutely_15?.evapotranspiration).toEqual(YELLOWSTONE_GFS_M15.evapotranspiration);
    expect(data.minutely_15?.latent_heat_flux).toBeUndefined();
    expect(data.minutely_15_units?.latent_heat_flux).toBeUndefined();
    const nulled = (data.minutely_15?.evapotranspiration ?? []).filter((v) => v === null).length;
    expect(nulled).toBe(70);
    expect(withheld).toEqual([
      {
        cadence: 'minutely_15',
        count: 70,
        firstRow: 14,
        models: ['ncep_gfs_seamless'],
        total: 96,
      },
    ]);
    expect(withheldSources(withheld).get('evapotranspiration')).toEqual(
      new Set(['ncep_gfs_seamless']),
    );
    const notice = describeWithheldEvapotranspiration(
      withheld,
      ['ncep_gfs_seamless'],
      'dwd_icon_seamless (about 7 days ahead)',
    );
    expect(notice).toMatch(
      /^70 of 96 15-minute evapotranspiration values are withheld as null: Open-Meteo computes them/,
    );
  });

  it('leaves Hamburg ICON minutely_15 evapotranspiration untouched (right sign)', () => {
    const envelope: EvapotranspirationEnvelope = {
      minutely_15: HAMBURG_ICON_M15,
      minutely_15_units: { time: 'iso8601', evapotranspiration: 'mm', latent_heat_flux: 'W/m²' },
    };

    const { data, withheld } = maskEvapotranspiration(envelope, ['dwd_icon_seamless'], {
      hourly: false,
      minutely_15: false,
    });

    expect(withheld).toEqual([]);
    expect(data.minutely_15?.evapotranspiration).toEqual(HAMBURG_ICON_M15.evapotranspiration);
    expect(data.minutely_15?.latent_heat_flux).toEqual(HAMBURG_ICON_M15.latent_heat_flux);
  });

  it('applies rule 1 (0 with null flux) in both covered and data for minutely_15', () => {
    const envelope: EvapotranspirationEnvelope = {
      minutely_15: {
        time: m15Times(2),
        evapotranspiration: [0, 0.02],
        latent_heat_flux: [null, -13.9],
      },
      minutely_15_units: { time: 'iso8601', evapotranspiration: 'mm', latent_heat_flux: 'W/m²' },
    };

    const { covered, data, withheld } = maskEvapotranspiration(envelope, ['dwd_icon_seamless'], {
      hourly: false,
      minutely_15: true,
    });

    expect(covered.minutely_15?.evapotranspiration).toEqual([null, 0.02]);
    expect(data.minutely_15?.evapotranspiration).toEqual([null, 0.02]);
    expect(withheld).toEqual([]);
  });

  it('hands off reversed sign from minutely_15 to current on a named NCEP model (#151 + #155)', () => {
    const envelope: EvapotranspirationEnvelope = {
      minutely_15: YELLOWSTONE_GFS_M15,
      minutely_15_units: { time: 'iso8601', evapotranspiration: 'mm', latent_heat_flux: 'W/m²' },
      ...currentEnvelope(0.01, -6.9),
    };

    const { data, withheld } = maskEvapotranspiration(envelope, ['ncep_gfs_seamless'], {
      current: true,
      hourly: false,
      minutely_15: true,
    });

    expect(data.current?.evapotranspiration).toBeNull();
    expect(data.current?.latent_heat_flux).toBeUndefined();
    expect(withheld).toHaveLength(2);
    const notice = describeWithheldEvapotranspiration(
      withheld,
      ['ncep_gfs_seamless'],
      'dwd_icon_seamless (about 7 days ahead)',
    );
    expect(notice).toMatch(
      /^70 of 96 15-minute evapotranspiration values and the current one are withheld as null: /,
    );
  });

  it('keeps net-condensation NCEP minutely_15 + current values in place with a 15-minute condensation notice (#151 + #155)', () => {
    const envelope: EvapotranspirationEnvelope = {
      minutely_15: {
        time: m15Times(4),
        evapotranspiration: [0.01, 0.01, 0.01, 0.01],
        latent_heat_flux: [-6.9, -6.9, -6.9, -6.9],
      },
      minutely_15_units: { time: 'iso8601', evapotranspiration: 'mm', latent_heat_flux: 'W/m²' },
      ...currentEnvelope(0.01, -6.9),
    };

    const { data, withheld } = maskEvapotranspiration(envelope, ['ncep_gfs_seamless'], {
      current: true,
      hourly: false,
      minutely_15: true,
    });

    expect(data.minutely_15?.evapotranspiration).toEqual([0.01, 0.01, 0.01, 0.01]);
    expect(data.current?.evapotranspiration).toBe(0.01);
    expect(withheldSources(withheld).get('evapotranspiration')).toEqual(
      new Set(['ncep_gfs_seamless']),
    );
    const notice = describeWithheldEvapotranspiration(
      withheld,
      ['ncep_gfs_seamless'],
      'dwd_icon_seamless (about 7 days ahead)',
    );
    expect(notice).toMatch(
      /^15-minute evapotranspiration values above 0 and the current one are left in place but can be condensation rather than evaporation: /,
    );
  });

  it('words describeWithheldPreviewStart with 15-minute cadence when withheld rows are skipped', () => {
    const m15Rows = m15Times(10).map((time) => ({ time }));
    const block: WithheldValues = {
      cadence: 'minutely_15',
      count: 4,
      firstRow: 0,
      models: ['ncep_gfs_seamless'],
      total: 10,
    };

    expect(describeWithheldPreviewStart([block], m15Rows, m15Rows.slice(4, 7), 'minutely_15')).toBe(
      'The 15-minute preview starts at 2026-12-29T01:00: the 4 rows before it hold no model value once evapotranspiration is withheld.',
    );
    expect(describeWithheldPreviewStart([block], m15Rows, m15Rows.slice(1, 7), 'minutely_15')).toBe(
      'The 15-minute preview starts at 2026-12-29T00:15: the 1 row before it holds no model value once evapotranspiration is withheld.',
    );
    // Default cadence ('hourly') does not fire on a minutely_15 block.
    expect(describeWithheldPreviewStart([block], m15Rows, m15Rows.slice(4, 7))).toBeUndefined();
  });
});

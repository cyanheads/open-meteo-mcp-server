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
  maskEvapotranspiration,
  type WithheldValues,
  withFluxForEvapotranspiration,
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

  it('nulls nothing on an NCEP model once upstream returns its evaporation with ICON’s sign', () => {
    // Constructed: the series Open-Meteo would answer after normalizing the sign on ingest.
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
    expect(withheld).toEqual([]);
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
    ['a 0 beside a positive flux on best_match', 0, 83.3, undefined, null, 1],
    ['a 0 beside a positive flux on NCEP', 0, 83.3, ['ncep_gfs_seamless'], null, 1],
    ['a 0 beside a positive flux on ICON', 0, 83.3, ['dwd_icon_seamless'], 0, 0],
    ['evaporation from ICON through best_match', 0.03, -20.8, undefined, 0.03, 0],
    ['a value above 0 on NCEP, with no column to sum', 0.01, -6.9, ['gfs013'], 0.01, 0],
    ['a true 0', 0, 0, undefined, 0, 0],
    ['a 0 beside a null flux', 0, null, ['dwd_icon_seamless'], null, 0],
  ] as const)('%s', (_label, value, flux, models, expected, count) => {
    const { data, withheld } = maskEvapotranspiration(currentEnvelope(value, flux), models, both);
    expect(data).toEqual({
      current: { time: '2026-12-27T17:15', interval: 900, evapotranspiration: expected },
      current_units: { time: 'iso8601', interval: 'seconds', evapotranspiration: 'mm' },
    });
    expect(withheld.map((block) => [block.cadence, block.count])).toEqual(
      count === 0 ? [] : [['current', count]],
    );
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
      describeWithheldEvapotranspiration([hourlyWithheld()], undefined, 'dwd_icon_seamless'),
    ).toBe(
      '291 of 384 hourly evapotranspiration values are withheld as null: Open-Meteo computes them from latent_heat_flux as if negative meant evaporation, and NCEP models, which best_match mixes in without saying where, send the opposite sign, so their evaporation comes back as 0 and their condensation as evaporation. Read latent_heat_flux from ncep_gfs_seamless instead (the raw flux, where positive is evaporation and 1 W/m² is 0.00144 mm an hour), evapotranspiration from dwd_icon_seamless (about 7 days ahead), or et0_fao_evapotranspiration (for a reference grass surface).',
    );
  });

  it('says that condensation can be among the values above 0 it leaves', () => {
    const sentence = (block: Partial<WithheldValues>) =>
      describeWithheldEvapotranspiration([hourlyWithheld(block)], undefined, 'dwd_icon_seamless');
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
    const sentence = describeWithheldEvapotranspiration(withheld, models, 'dwd_icon_seamless');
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
    ['there are no hourly rows', [CURRENT_WITHHELD], undefined, undefined],
  ])('says nothing when %s', (_label, withheld, hourly, preview) => {
    expect(describeWithheldPreviewStart(withheld, hourly, preview)).toBeUndefined();
  });
});

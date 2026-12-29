/**
 * @fileoverview Tests for the composed response notice and the temporal
 * coverage-gap analysis behind it. Fixtures mirror shapes verified against the live
 * endpoints: a CAMS archive range that opens before the product begins, and an
 * ncep_gefs025 window that runs past the model's horizon. The model-attribution
 * fixtures mirror multi-model forecast and archive responses: per-model suffixed
 * columns, a model upstream dropped, and the plain names left when only one survives.
 * @module tests/tools/response-notice.test
 */

import { describe, expect, it, vi } from 'vitest';
import { columnModel } from '@/mcp-server/tools/model-columns.js';
import { describeMoonlessRows } from '@/mcp-server/tools/moon-events.js';
import {
  byEnsembleVariable,
  type CoverageGap,
  composeNotice,
  describeCoverageGaps,
  describeCurrentGaps,
  describeDroppedModels,
  describeHistoricalForecastRows,
  describeInstantOffsets,
  describeModelUnserved,
  describeNullValues,
  describePolarDays,
  describeUnservedColumns,
  findCoverageGaps,
  findCurrentGaps,
  isEnsembleOnlyMeanModel,
  type ModelSelection,
  type NullValueBlocks,
  renderNotice,
} from '@/mcp-server/tools/response-notice.js';
import type { ColumnarBlock } from '@/services/open-meteo/types.js';
import { renderedText } from '../helpers/commonmark.js';
import { cpuMicrosPerCall } from '../helpers/cpu-time.js';

/** `count` consecutive hourly ISO timestamps from `from`. */
const hourlyTimes = (count: number, from = '2022-08-01T00:00'): string[] => {
  const start = new Date(`${from}:00Z`).getTime();
  return Array.from({ length: count }, (_, i) =>
    new Date(start + i * 3_600_000).toISOString().slice(0, 16),
  );
};

/** A sink that records every write, so last-write-wins is observable. */
const recordingSink = () => {
  const writes: string[] = [];
  return { writes, ctx: { enrich: { notice: (text: string) => writes.push(text) } } };
};

describe('composeNotice', () => {
  it('writes the whole composed string on every part, so nothing is dropped', () => {
    // ctx.enrich.notice is last-write-wins on a single key. Rewriting the full string
    // each time is what makes the final write carry every source.
    const { writes, ctx } = recordingSink();
    const notice = composeNotice(ctx);

    notice.add('pm2_5 returned no data.');
    notice.add('Partial hourly coverage for us_aqi.');
    notice.add('Staged 2592 rows.');

    expect(writes).toHaveLength(3);
    expect(writes.at(-1)).toBe(
      'pm2_5 returned no data. Partial hourly coverage for us_aqi. Staged 2592 rows.',
    );
  });

  it('ignores absent and blank parts so a source can call it unconditionally', () => {
    const { writes, ctx } = recordingSink();
    const notice = composeNotice(ctx);

    notice.add(undefined);
    notice.add('');
    expect(writes).toHaveLength(0);

    notice.add('Only this.');
    expect(writes).toEqual(['Only this.']);
  });

  it('never writes when no source has anything to say', () => {
    const notice = vi.fn();
    composeNotice({ enrich: { notice } }).add(undefined);
    expect(notice).not.toHaveBeenCalled();
  });

  it('counts the characters of the surface that spends more on the notice', () => {
    const notice = composeNotice(recordingSink().ctx);
    expect(notice.chars).toBe(2); // An empty JSON string, or the "> " of an empty quote.

    notice.add(undefined);
    expect(notice.chars).toBe(2);
    // Plain text: 11 characters, and two more on either surface.
    notice.add('Twelve rows');
    expect(notice.chars).toBe(13);
    // Two escaped asterisks in content[] against none in JSON: 11 + 1 + 3 + 2 + 2.
    notice.add('*x*');
    expect(notice.chars).toBe(19);
    // Six escaped quotes in JSON against the two asterisks: 15 + 1 + 8 + 6 + 2.
    notice.add('"a""b""c"');
    expect(notice.chars).toBe(33);
  });

  it('composes to one line, so the notice reads as one paragraph', () => {
    const { writes, ctx } = recordingSink();
    const notice = composeNotice(ctx);
    notice.add('First.');
    notice.add('Second.');
    expect(writes.at(-1)).not.toContain('\n');
  });
});

describe('findCoverageGaps', () => {
  it('reports a variable with no values anywhere in the window', () => {
    // Live at 47.6062,-122.3321 for 2022-01-01…02: us_aqi reports the real unit USAQI
    // and 48 nulls, because the CAMS global archive does not start until August 2022.
    const time = hourlyTimes(48, '2022-01-01T00:00');
    const block: ColumnarBlock = { time, us_aqi: time.map(() => null) };

    const [gap] = findCoverageGaps('hourly', block, { time: 'iso8601', us_aqi: 'USAQI' });

    expect(gap).toMatchObject({
      cadence: 'hourly',
      kind: 'all-null',
      nullRows: 48,
      totalRows: 48,
      variables: ['us_aqi'],
    });
    expect(gap?.first).toBeUndefined();
    expect(gap?.last).toBeUndefined();
  });

  it('reports where a partially covered variable actually starts and stops', () => {
    // Live for 2022-08-01…03: pm2_5 is null until 2022-08-03T17:00 and carries values
    // from there to the end of the range.
    const time = hourlyTimes(72);
    const block: ColumnarBlock = {
      time,
      pm2_5: time.map((_, row) => (row < 65 ? null : 4.1)),
    };

    const [gap] = findCoverageGaps('hourly', block, { time: 'iso8601', pm2_5: 'μg/m³' });

    expect(gap).toMatchObject({
      kind: 'partial',
      first: time[65],
      last: time[71],
      nullRows: 65,
      totalRows: 72,
      variables: ['pm2_5'],
    });
  });

  it('reports a trailing run the same way as a leading one', () => {
    // ncep_gefs025 over 16 days: daily carries 16 rows and the last 6 are null.
    const time = Array.from({ length: 16 }, (_, i) => `2026-09-${String(9 + i).padStart(2, '0')}`);
    const block: ColumnarBlock = {
      time,
      temperature_2m_max: time.map((_, row) => (row < 10 ? 20.5 : null)),
    };

    const [gap] = findCoverageGaps('daily', block, { time: 'iso8601', temperature_2m_max: '°C' });

    expect(gap).toMatchObject({ kind: 'partial', first: time[0], last: time[9], nullRows: 6 });
  });

  it('names variables that ran out together in one gap', () => {
    const time = hourlyTimes(24);
    const block: ColumnarBlock = {
      time,
      pm2_5: time.map((_, row) => (row < 10 ? 4.1 : null)),
      pm10: time.map((_, row) => (row < 10 ? 8.2 : null)),
      ozone: time.map((_, row) => (row < 10 ? 60 : null)),
    };

    const gaps = findCoverageGaps('hourly', block, {
      pm2_5: 'μg/m³',
      pm10: 'μg/m³',
      ozone: 'μg/m³',
    });

    expect(gaps).toHaveLength(1);
    expect(gaps[0]?.variables).toEqual(['pm2_5', 'pm10', 'ozone']);
  });

  it('separates variables whose gaps differ', () => {
    const time = hourlyTimes(24);
    const block: ColumnarBlock = {
      time,
      pm2_5: time.map((_, row) => (row < 10 ? 4.1 : null)),
      us_aqi: time.map(() => null),
    };

    const gaps = findCoverageGaps('hourly', block, { pm2_5: 'μg/m³', us_aqi: 'USAQI' });

    expect(gaps.map((g) => g.kind)).toEqual(['partial', 'all-null']);
    expect(gaps.map((g) => g.variables)).toEqual([['pm2_5'], ['us_aqi']]);
  });

  it('collapses an ensemble member fan-out to the variable that was requested', () => {
    // A 31-member model would otherwise report the same gap 31 times.
    const time = Array.from({ length: 16 }, (_, i) => `2026-09-${String(9 + i).padStart(2, '0')}`);
    const block: ColumnarBlock = { time };
    const units: Record<string, string> = { time: 'iso8601' };
    for (let m = 1; m <= 31; m++) {
      const column = `temperature_2m_max_member${String(m).padStart(2, '0')}`;
      block[column] = time.map((_, row) => (row < 10 ? 20 + m / 10 : null));
      units[column] = '°C';
    }

    const gaps = findCoverageGaps('daily', block, units, byEnsembleVariable);

    expect(gaps).toHaveLength(1);
    expect(gaps[0]?.variables).toEqual(['temperature_2m_max']);
    expect(gaps[0]?.nullRows).toBe(6);
  });

  it('treats a member group as covered for any row one member carries', () => {
    const time = hourlyTimes(4);
    const block: ColumnarBlock = {
      time,
      temperature_2m_member01: [1, null, null, null],
      temperature_2m_member02: [null, 2, 3, null],
    };

    const [gap] = findCoverageGaps('hourly', block, undefined, byEnsembleVariable);

    expect(gap).toMatchObject({ kind: 'partial', first: time[0], last: time[2], nullRows: 1 });
  });

  it('groups each model’s members under that model when several models answered (#98)', () => {
    // Beside another model upstream puts the member token before the model name. Each
    // model's members join its control-run column; neither model's members are a variable.
    const time = hourlyTimes(4);
    const block: ColumnarBlock = {
      time,
      temperature_2m_ecmwf_ifs025_ensemble: [1, 2, 3, 4],
      temperature_2m_member01_ecmwf_ifs025_ensemble: [1, 2, 3, 4],
      temperature_2m_ncep_gefs025: [1, null, null, null],
      temperature_2m_member01_ncep_gefs025: [null, 2, null, null],
      temperature_2m_member02_ncep_gefs025: [1, null, null, null],
    };

    const gaps = findCoverageGaps('hourly', block, undefined, byEnsembleVariable);

    expect(gaps).toEqual([
      expect.objectContaining({
        variables: ['temperature_2m_ncep_gefs025'],
        first: time[0],
        last: time[1],
        nullRows: 2,
      }),
    ]);
  });

  it('skips a column upstream marked with the unit "undefined"', () => {
    // That is an unserved name, already named by its own notice — reporting it here
    // would say the same thing twice in different words.
    const time = hourlyTimes(4);
    const block: ColumnarBlock = {
      time,
      pm2_5: [4.1, 4.2, 4.3, 4.4],
      temperature_2m_max: [null, null, null, null],
    };

    const gaps = findCoverageGaps('hourly', block, {
      pm2_5: 'μg/m³',
      temperature_2m_max: 'undefined',
    });

    expect(gaps).toEqual([]);
  });

  it('reports nothing when every column carries data in every row', () => {
    const time = hourlyTimes(4);
    expect(findCoverageGaps('hourly', { time, pm2_5: [1, 2, 3, 4] }, { pm2_5: 'μg/m³' })).toEqual(
      [],
    );
  });

  it('treats zero and the empty string as data rather than a gap', () => {
    // A dry window is `precipitation: [0, 0, …]` and `is_day` is served as 0/1, not
    // nulls. Testing falsiness instead of nullness would report every rainless
    // forecast and every night hour as a coverage gap.
    const time = hourlyTimes(3);
    const block: ColumnarBlock = {
      time,
      precipitation: [0, 0, 0],
      is_day: [0, 0, 0],
      weather_text: ['', '', ''],
    };

    expect(findCoverageGaps('hourly', block, undefined)).toEqual([]);
  });

  it('reports nothing for an absent or empty block', () => {
    expect(findCoverageGaps('daily', undefined, undefined)).toEqual([]);
    expect(findCoverageGaps('daily', { time: [] }, undefined)).toEqual([]);
  });

  it('leaves moonrise and moonset out, plain and per model, and keeps moon_phase in (#141)', () => {
    const time = ['2026-12-01', '2026-12-02'];
    const none = [null, null];
    expect(
      findCoverageGaps(
        'daily',
        { time, moonrise: none, moonset_era5: none, moon_phase: none },
        { moonrise: 'iso8601', moonset_era5: 'iso8601', moon_phase: 'fraction' },
      ).map((gap) => gap.variables),
    ).toEqual([['moon_phase']]);
  });

  it('ignores the time column itself', () => {
    // `time` is never null and is not a requested variable — it must not become a gap.
    const time = hourlyTimes(4);
    const gaps = findCoverageGaps('hourly', { time, pm2_5: [null, 1, 2, 3] }, undefined);
    expect(gaps.flatMap((g) => g.variables)).toEqual(['pm2_5']);
  });

  it('records the null rows before the first and after the last row carrying data (#91)', () => {
    // Interior nulls between the two edges count toward nullRows only.
    const time = hourlyTimes(12);
    const block: ColumnarBlock = {
      time,
      pm2_5: [null, null, 1, 2, null, null, null, 3, 4, 5, null, null],
    };

    const [gap] = findCoverageGaps('hourly', block, { pm2_5: 'μg/m³' });

    expect(gap).toMatchObject({
      kind: 'partial',
      first: time[2],
      last: time[9],
      nullRows: 7,
      leadingNullRows: 2,
      trailingNullRows: 2,
    });
  });

  it('counts a member group’s edge rows on its combined values, not one member’s (#91)', () => {
    // member01 runs out after row 1 and member02 after row 2: the group carries data
    // through row 2, so only rows 3 and 4 are trailing nulls.
    const time = hourlyTimes(5);
    const block: ColumnarBlock = {
      time,
      temperature_2m_member01: [1, 2, null, null, null],
      temperature_2m_member02: [null, 3, 4, null, null],
    };

    const [gap] = findCoverageGaps('hourly', block, undefined, byEnsembleVariable);

    expect(gap).toMatchObject({
      kind: 'partial',
      first: time[0],
      last: time[2],
      nullRows: 2,
      leadingNullRows: 0,
      trailingNullRows: 2,
    });
  });

  it('records no edge counts on an all-null gap (#91)', () => {
    const time = hourlyTimes(3);
    const [gap] = findCoverageGaps('hourly', { time, us_aqi: [null, null, null] }, undefined);

    expect(gap?.kind).toBe('all-null');
    expect(gap).not.toHaveProperty('leadingNullRows');
    expect(gap).not.toHaveProperty('trailingNullRows');
  });
});

describe('findCoverageGaps under a model selection (#90)', () => {
  const week = Array.from({ length: 7 }, (_, i) => `2020-06-0${i + 1}`);
  const values = week.map((_, row) => row + 0.5);
  const empty = week.map(() => null);

  it('attributes an empty column to its model when another selected model served the variable', () => {
    // Live: era5_land carries no precipitation; era5 does, at the same point and window.
    const block: ColumnarBlock = {
      time: week,
      precipitation_sum_era5_land: empty,
      et0_fao_evapotranspiration_era5_land: empty,
      precipitation_sum_era5: values,
      et0_fao_evapotranspiration_era5: values,
    };
    const selection = {
      models: ['era5_land', 'era5'],
      variables: ['precipitation_sum', 'et0_fao_evapotranspiration'],
    };

    const gaps = findCoverageGaps('daily', block, undefined, undefined, selection);

    expect(gaps).toEqual([
      {
        cadence: 'daily',
        kind: 'all-null',
        nullRows: 7,
        totalRows: 7,
        variables: ['precipitation_sum_era5_land', 'et0_fao_evapotranspiration_era5_land'],
        attribution: { kind: 'model', model: 'era5_land', servedBy: ['era5'] },
      },
    ]);
  });

  it('names the one selected model as the only candidate, with nothing served beside it', () => {
    const block: ColumnarBlock = {
      time: week,
      temperature_2m_max: values,
      precipitation_sum: empty,
    };
    const selection = {
      models: ['era5_land'],
      variables: ['temperature_2m_max', 'precipitation_sum'],
    };

    const [gap] = findCoverageGaps('daily', block, undefined, undefined, selection);

    expect(gap).toMatchObject({
      kind: 'all-null',
      variables: ['precipitation_sum'],
      attribution: { kind: 'undetermined', models: ['era5_land'] },
    });
  });

  it('does not read a sibling variable with values from the same model as coverage', () => {
    // Live: era5_land before its record still returns daylight_duration (astronomical)
    // and precipitation_hours of 0, so neither proves the window is covered.
    const block: ColumnarBlock = {
      time: week,
      precipitation_sum_era5_land: empty,
      daylight_duration_era5_land: values,
      precipitation_sum_ecmwf_ifs: empty,
      daylight_duration_ecmwf_ifs: values,
    };
    const selection = {
      models: ['era5_land', 'ecmwf_ifs'],
      variables: ['precipitation_sum', 'daylight_duration'],
    };

    const gaps = findCoverageGaps('daily', block, undefined, undefined, selection);

    expect(gaps).toEqual([
      expect.objectContaining({
        variables: ['precipitation_sum_era5_land', 'precipitation_sum_ecmwf_ifs'],
        attribution: { kind: 'undetermined', models: ['era5_land', 'ecmwf_ifs'] },
      }),
    ]);
  });

  it('splits each model’s empty columns by which models served them, past two models', () => {
    // CMCC is empty for rain_sum (MRI and HiRAM serve it) and shortwave (only MRI does);
    // HiRAM is empty for shortwave (MRI serves it) and wind (CMCC and MRI do); every
    // model is empty for soil moisture, which therefore names all three.
    const block: ColumnarBlock = {
      time: week,
      rain_sum_CMCC_CM2_VHR4: empty,
      shortwave_radiation_sum_CMCC_CM2_VHR4: empty,
      wind_speed_10m_max_CMCC_CM2_VHR4: values,
      soil_moisture_0_to_10cm_mean_CMCC_CM2_VHR4: empty,
      rain_sum_MRI_AGCM3_2_S: values,
      shortwave_radiation_sum_MRI_AGCM3_2_S: values,
      wind_speed_10m_max_MRI_AGCM3_2_S: values,
      soil_moisture_0_to_10cm_mean_MRI_AGCM3_2_S: empty,
      rain_sum_HiRAM_SIT_HR: values,
      shortwave_radiation_sum_HiRAM_SIT_HR: empty,
      wind_speed_10m_max_HiRAM_SIT_HR: empty,
      soil_moisture_0_to_10cm_mean_HiRAM_SIT_HR: empty,
    };
    const selection = {
      models: ['CMCC_CM2_VHR4', 'MRI_AGCM3_2_S', 'HiRAM_SIT_HR'],
      variables: [
        'rain_sum',
        'shortwave_radiation_sum',
        'wind_speed_10m_max',
        'soil_moisture_0_to_10cm_mean',
      ],
    };

    const gaps = findCoverageGaps('daily', block, undefined, undefined, selection);

    expect(gaps.map((gap) => [gap.variables, gap.attribution])).toEqual([
      [
        ['rain_sum_CMCC_CM2_VHR4'],
        { kind: 'model', model: 'CMCC_CM2_VHR4', servedBy: ['MRI_AGCM3_2_S', 'HiRAM_SIT_HR'] },
      ],
      [
        ['shortwave_radiation_sum_CMCC_CM2_VHR4'],
        { kind: 'model', model: 'CMCC_CM2_VHR4', servedBy: ['MRI_AGCM3_2_S'] },
      ],
      [
        [
          'soil_moisture_0_to_10cm_mean_CMCC_CM2_VHR4',
          'soil_moisture_0_to_10cm_mean_MRI_AGCM3_2_S',
          'soil_moisture_0_to_10cm_mean_HiRAM_SIT_HR',
        ],
        { kind: 'undetermined', models: ['CMCC_CM2_VHR4', 'MRI_AGCM3_2_S', 'HiRAM_SIT_HR'] },
      ],
      [
        ['shortwave_radiation_sum_HiRAM_SIT_HR'],
        { kind: 'model', model: 'HiRAM_SIT_HR', servedBy: ['MRI_AGCM3_2_S'] },
      ],
      [
        ['wind_speed_10m_max_HiRAM_SIT_HR'],
        { kind: 'model', model: 'HiRAM_SIT_HR', servedBy: ['CMCC_CM2_VHR4', 'MRI_AGCM3_2_S'] },
      ],
    ]);
  });

  it('counts a column under the unit "undefined" as serving nothing', () => {
    // That column is an unserved name with its own sentence; it never proves the
    // variable is servable here.
    const block: ColumnarBlock = { time: week, snow_depth_era5: empty, snow_depth_cerra: empty };
    const selection = { models: ['era5', 'cerra'], variables: ['snow_depth'] };

    const gaps = findCoverageGaps(
      'daily',
      block,
      { snow_depth_era5: 'm', snow_depth_cerra: 'undefined' },
      undefined,
      selection,
    );

    expect(gaps).toEqual([
      expect.objectContaining({
        variables: ['snow_depth_era5'],
        attribution: { kind: 'undetermined', models: ['era5'] },
      }),
    ]);
  });

  it('reads the archive’s _archive_best_match columns as best_match serving the variable', () => {
    const block: ColumnarBlock = {
      time: week,
      precipitation_sum_archive_best_match: values,
      precipitation_sum_era5_land: empty,
    };
    const selection = { models: ['best_match', 'era5_land'], variables: ['precipitation_sum'] };

    const [gap] = findCoverageGaps('daily', block, undefined, undefined, selection);

    expect(gap?.attribution).toEqual({
      kind: 'model',
      model: 'era5_land',
      servedBy: ['best_match'],
    });
  });

  it('names every selected model for an all-null column it cannot attribute', () => {
    // A multi-model request that kept one model answers with plain names; which model
    // produced them is not in the response.
    const block: ColumnarBlock = { time: week, temperature_2m: values, precipitation: empty };
    const selection = { models: ['era5', 'cerra'], variables: ['temperature_2m', 'precipitation'] };

    const [gap] = findCoverageGaps('daily', block, undefined, undefined, selection);

    expect(gap?.attribution).toEqual({ kind: 'undetermined', models: ['era5', 'cerra'] });
  });

  it('leaves partial gaps unattributed, and every gap when no models were sent', () => {
    const block: ColumnarBlock = {
      time: week,
      precipitation_sum_era5_land: [1, 2, 3, null, null, null, null],
      precipitation_sum_era5: values,
    };
    const selection = { models: ['era5_land', 'era5'], variables: ['precipitation_sum'] };
    const [partialGap] = findCoverageGaps('daily', block, undefined, undefined, selection);
    expect(partialGap?.kind).toBe('partial');
    expect(partialGap).not.toHaveProperty('attribution');

    const bare: ColumnarBlock = { time: week, precipitation_sum: empty };
    for (const models of [undefined, []]) {
      const [gap] = findCoverageGaps('daily', bare, undefined, undefined, {
        models,
        variables: ['precipitation_sum'],
      });
      expect(gap?.kind).toBe('all-null');
      expect(gap).not.toHaveProperty('attribution');
    }
    expect(findCoverageGaps('daily', bare, undefined)[0]).not.toHaveProperty('attribution');
  });
});

describe('describeCoverageGaps under a model selection (#90)', () => {
  const allNull = (over: Partial<CoverageGap> = {}): CoverageGap => ({
    cadence: 'daily',
    kind: 'all-null',
    nullRows: 30,
    totalRows: 30,
    variables: ['precipitation_sum_era5_land', 'et0_fao_evapotranspiration_era5_land'],
    ...over,
  });

  it('blames the empty model and names the one that served the variables', () => {
    expect(
      describeCoverageGaps([
        allNull({ attribution: { kind: 'model', model: 'era5_land', servedBy: ['era5'] } }),
      ]),
    ).toBe(
      'era5_land returned no daily data for precipitation_sum_era5_land, ' +
        'et0_fao_evapotranspiration_era5_land — all 30 values are null, while era5 returned values ' +
        'for the same variables. Read them from era5.',
    );
  });

  it('agrees in number and offers each serving model when several served one variable', () => {
    expect(
      describeCoverageGaps([
        allNull({
          cadence: 'hourly',
          totalRows: 48,
          variables: ['visibility_dwd_icon_seamless'],
          attribution: {
            kind: 'model',
            model: 'dwd_icon_seamless',
            servedBy: ['ncep_hrrr_conus', 'gfs_seamless'],
          },
        }),
      ]),
    ).toBe(
      'dwd_icon_seamless returned no hourly data for visibility_dwd_icon_seamless — all 48 values ' +
        'are null, while ncep_hrrr_conus, gfs_seamless returned values for the same variable. ' +
        'Read it from one of ncep_hrrr_conus, gfs_seamless.',
    );
  });

  it('caps the serving models it lists and counts the rest', () => {
    const text = describeCoverageGaps([
      allNull({
        variables: ['rain_sum_CMCC_CM2_VHR4'],
        attribution: {
          kind: 'model',
          model: 'CMCC_CM2_VHR4',
          servedBy: ['a', 'b', 'c', 'd', 'e', 'f'],
        },
      }),
    ]);
    expect(text).toContain('while a, b, c, d, and 2 more returned values');
    expect(text).toContain('Read it from one of a, b, c, d, and 2 more.');
  });

  it('names the only selected model as a possible cause beside location and window', () => {
    // Live: era5_land, 2020-06 at 42.03,-93.62 — nothing in a one-model response
    // separates a model lacking the variable from a window or point outside its record.
    expect(
      describeCoverageGaps([
        allNull({
          variables: ['precipitation_sum', 'et0_fao_evapotranspiration'],
          attribution: { kind: 'undetermined', models: ['era5_land'] },
        }),
      ]),
    ).toBe(
      'No daily data for precipitation_sum, et0_fao_evapotranspiration anywhere in the requested ' +
        'window — all 30 values are null even though the units are real, so this location or the ' +
        'requested window falls outside this dataset’s coverage, or era5_land does not carry ' +
        'them. Try another model, or omit models to use the default.',
    );
  });

  it('names every empty model when no selected model served the variable', () => {
    expect(
      describeCoverageGaps([
        allNull({
          variables: ['snow_depth_ecmwf_ifs', 'snow_depth_era5'],
          attribution: { kind: 'undetermined', models: ['ecmwf_ifs', 'era5'] },
        }),
      ]),
    ).toContain('or ecmwf_ifs, era5 do not carry them. Try another model, or omit models');
    expect(
      describeCoverageGaps([
        allNull({
          variables: ['precipitation_sum'],
          attribution: { kind: 'undetermined', models: ['era5_land'] },
        }),
      ]),
    ).toContain('or era5_land does not carry it.');
  });

  it('still names the window for an archive range before the model’s record (#90)', () => {
    // Live: era5_land for 1945-07-01..07 — the window predates the dataset, yet
    // precipitation_hours (zero-filled) and daylight_duration (astronomical) carry values.
    const time = Array.from({ length: 7 }, (_, i) => `1945-07-0${i + 1}`);
    const block: ColumnarBlock = {
      time,
      temperature_2m_max: time.map(() => null),
      precipitation_sum: time.map(() => null),
      precipitation_hours: time.map(() => 0),
      daylight_duration: time.map(() => 54_641.78),
    };
    const selection = {
      models: ['era5_land'],
      variables: [
        'temperature_2m_max',
        'precipitation_sum',
        'precipitation_hours',
        'daylight_duration',
      ],
    };

    const text = describeCoverageGaps(
      findCoverageGaps('daily', block, undefined, undefined, selection),
    );

    expect(text).toContain('No daily data for temperature_2m_max, precipitation_sum anywhere');
    expect(text).toContain('this location or the requested window falls outside');
    expect(text).toContain('or era5_land does not carry them');
  });
});

describe('the omit-models remedy of an undetermined all-null gap', () => {
  const week = Array.from({ length: 7 }, (_, i) => `2020-06-0${i + 1}`);
  const values = week.map((_, row) => row + 0.5);
  const empty = week.map(() => null);
  const ANOTHER = 'Try another model.';
  const OR_OMIT = 'Try another model, or omit models to use the default.';
  const lead = (columns: string) =>
    `No daily data for ${columns} anywhere in the requested window — all 7 values are null even though the units are real, so this location or the requested window falls outside this dataset’s coverage, or `;

  it.each([
    {
      label: 'drops omitting models when the default was requested alone',
      selection: {
        models: ['MRI_AGCM3_2_S'],
        variables: ['rain_sum'],
        defaultModel: 'MRI_AGCM3_2_S',
      },
      block: { time: week, rain_sum: empty },
      units: undefined,
      attribution: { kind: 'undetermined', models: ['MRI_AGCM3_2_S'], defaultRequested: true },
      sentence: `${lead('rain_sum')}MRI_AGCM3_2_S does not carry it. ${ANOTHER}`,
    },
    {
      label: 'drops omitting models when the default was requested beside another empty model',
      selection: {
        models: ['best_match', 'era5_land'],
        variables: ['precipitation_sum'],
        defaultModel: 'best_match',
      },
      block: {
        time: week,
        precipitation_sum_archive_best_match: empty,
        precipitation_sum_era5_land: empty,
      },
      units: undefined,
      attribution: {
        kind: 'undetermined',
        models: ['best_match', 'era5_land'],
        defaultRequested: true,
      },
      sentence: `${lead('precipitation_sum_archive_best_match, precipitation_sum_era5_land')}best_match, era5_land do not carry them. ${ANOTHER}`,
    },
    {
      label:
        'drops omitting models when the default was requested and answered the name under the unit "undefined"',
      selection: {
        models: ['best_match', 'era5_land'],
        variables: ['snow_depth'],
        defaultModel: 'best_match',
      },
      block: { time: week, snow_depth_archive_best_match: empty, snow_depth_era5_land: empty },
      units: { snow_depth_archive_best_match: 'undefined', snow_depth_era5_land: 'm' },
      attribution: { kind: 'undetermined', models: ['era5_land'], defaultRequested: true },
      sentence: `${lead('snow_depth_era5_land')}era5_land does not carry it. ${ANOTHER}`,
    },
    {
      label: 'keeps omitting models when the default was not requested',
      selection: {
        models: ['era5_land'],
        variables: ['precipitation_sum'],
        defaultModel: 'best_match',
      },
      block: { time: week, precipitation_sum: empty },
      units: undefined,
      attribution: { kind: 'undetermined', models: ['era5_land'] },
      sentence: `${lead('precipitation_sum')}era5_land does not carry it. ${OR_OMIT}`,
    },
    {
      label: 'keeps omitting models when the selection names no default',
      selection: { models: ['best_match'], variables: ['precipitation_sum'] },
      block: { time: week, precipitation_sum: empty },
      units: undefined,
      attribution: { kind: 'undetermined', models: ['best_match'] },
      sentence: `${lead('precipitation_sum')}best_match does not carry it. ${OR_OMIT}`,
    },
  ])('$label', ({ selection, block, units, attribution, sentence }) => {
    const gaps = findCoverageGaps('daily', block, units, undefined, selection);

    expect(gaps.map((gap) => gap.attribution)).toEqual([attribution]);
    expect(describeCoverageGaps(gaps)).toBe(sentence);
  });

  it('flags no gap another requested model served, when the default was requested', () => {
    const gaps = findCoverageGaps(
      'daily',
      {
        time: week,
        precipitation_sum_era5_land: empty,
        precipitation_sum_archive_best_match: values,
      },
      undefined,
      undefined,
      {
        models: ['era5_land', 'best_match'],
        variables: ['precipitation_sum'],
        defaultModel: 'best_match',
      },
    );

    expect(gaps.map((gap) => gap.attribution)).toEqual([
      { kind: 'model', model: 'era5_land', servedBy: ['best_match'] },
    ]);
  });
});

describe('the another-model remedy of an undetermined all-null gap, against a closed model set', () => {
  const week = Array.from({ length: 7 }, (_, i) => `2020-06-0${i + 1}`);
  const values = week.map((_, row) => row + 0.5);
  const empty = week.map(() => null);
  const ANOTHER = 'Try another model.';
  const OR_OMIT = 'Try another model, or omit models to use the default.';
  const lead = (columns: string) =>
    `No daily data for ${columns} anywhere in the requested window — all 7 values are null even though the units are real, so this location or the requested window falls outside this dataset’s coverage, or `;
  /** A closed set of three, standing in for a tool's whole model list. */
  const ACCEPTED = ['CMCC_CM2_VHR4', 'MRI_AGCM3_2_S', 'NICAM16_8S'];
  /** `rain_sum` empty under a real unit in each model's suffixed column. */
  const emptyFrom = (...models: string[]): ColumnarBlock => ({
    time: week,
    ...Object.fromEntries(models.map((model) => [`rain_sum_${model}`, empty])),
  });

  it.each([
    {
      label: 'ends at the cause when every accepted model was requested',
      models: ACCEPTED,
      acceptedModels: ACCEPTED,
      block: emptyFrom(...ACCEPTED),
      attribution: {
        kind: 'undetermined',
        models: ACCEPTED,
        defaultRequested: true,
        everyModelRequested: true,
      },
      sentence: `${lead('rain_sum_CMCC_CM2_VHR4, rain_sum_MRI_AGCM3_2_S, rain_sum_NICAM16_8S')}CMCC_CM2_VHR4, MRI_AGCM3_2_S, NICAM16_8S do not carry them.`,
    },
    {
      label:
        'ends at the cause when every accepted model was requested out of order, beside a name outside the set',
      models: ['NICAM16_8S', 'unlisted_model', 'CMCC_CM2_VHR4', 'MRI_AGCM3_2_S'],
      acceptedModels: ACCEPTED,
      block: emptyFrom('NICAM16_8S', 'unlisted_model', 'CMCC_CM2_VHR4', 'MRI_AGCM3_2_S'),
      attribution: {
        kind: 'undetermined',
        models: ['NICAM16_8S', 'unlisted_model', 'CMCC_CM2_VHR4', 'MRI_AGCM3_2_S'],
        defaultRequested: true,
        everyModelRequested: true,
      },
      sentence: `${lead('rain_sum_NICAM16_8S, rain_sum_unlisted_model, rain_sum_CMCC_CM2_VHR4, rain_sum_MRI_AGCM3_2_S')}NICAM16_8S, unlisted_model, CMCC_CM2_VHR4, MRI_AGCM3_2_S do not carry them.`,
    },
    {
      label: 'ends at the cause on a one-model request when that model is the whole set',
      models: ['MRI_AGCM3_2_S'],
      acceptedModels: ['MRI_AGCM3_2_S'],
      block: { time: week, rain_sum: empty },
      attribution: {
        kind: 'undetermined',
        models: ['MRI_AGCM3_2_S'],
        defaultRequested: true,
        everyModelRequested: true,
      },
      sentence: `${lead('rain_sum')}MRI_AGCM3_2_S does not carry it.`,
    },
    {
      label: 'keeps another model when one accepted model was not requested',
      models: ['CMCC_CM2_VHR4', 'MRI_AGCM3_2_S'],
      acceptedModels: ACCEPTED,
      block: emptyFrom('CMCC_CM2_VHR4', 'MRI_AGCM3_2_S'),
      attribution: {
        kind: 'undetermined',
        models: ['CMCC_CM2_VHR4', 'MRI_AGCM3_2_S'],
        defaultRequested: true,
      },
      sentence: `${lead('rain_sum_CMCC_CM2_VHR4, rain_sum_MRI_AGCM3_2_S')}CMCC_CM2_VHR4, MRI_AGCM3_2_S do not carry them. ${ANOTHER}`,
    },
    {
      label: 'counts a repeated name once, so three names short of the set keep another model',
      models: ['CMCC_CM2_VHR4', 'CMCC_CM2_VHR4', 'MRI_AGCM3_2_S'],
      acceptedModels: ACCEPTED,
      block: emptyFrom('CMCC_CM2_VHR4', 'MRI_AGCM3_2_S'),
      attribution: {
        kind: 'undetermined',
        models: ['CMCC_CM2_VHR4', 'MRI_AGCM3_2_S'],
        defaultRequested: true,
      },
      sentence: `${lead('rain_sum_CMCC_CM2_VHR4, rain_sum_MRI_AGCM3_2_S')}CMCC_CM2_VHR4, MRI_AGCM3_2_S do not carry them. ${ANOTHER}`,
    },
    {
      label: 'keeps omitting models when the unrequested accepted model is the default',
      models: ['CMCC_CM2_VHR4', 'NICAM16_8S'],
      acceptedModels: ACCEPTED,
      block: emptyFrom('CMCC_CM2_VHR4', 'NICAM16_8S'),
      attribution: { kind: 'undetermined', models: ['CMCC_CM2_VHR4', 'NICAM16_8S'] },
      sentence: `${lead('rain_sum_CMCC_CM2_VHR4, rain_sum_NICAM16_8S')}CMCC_CM2_VHR4, NICAM16_8S do not carry them. ${OR_OMIT}`,
    },
    {
      label: 'keeps another model when the selection names no closed set, whatever it requested',
      models: ACCEPTED,
      acceptedModels: undefined,
      block: emptyFrom(...ACCEPTED),
      attribution: { kind: 'undetermined', models: ACCEPTED, defaultRequested: true },
      sentence: `${lead('rain_sum_CMCC_CM2_VHR4, rain_sum_MRI_AGCM3_2_S, rain_sum_NICAM16_8S')}CMCC_CM2_VHR4, MRI_AGCM3_2_S, NICAM16_8S do not carry them. ${ANOTHER}`,
    },
  ])('$label', ({ models, acceptedModels, block, attribution, sentence }) => {
    const gaps = findCoverageGaps('daily', block, undefined, undefined, {
      models,
      variables: ['rain_sum'],
      defaultModel: 'MRI_AGCM3_2_S',
      ...(acceptedModels && { acceptedModels }),
    });

    expect(gaps.map((gap) => gap.attribution)).toEqual([attribution]);
    expect(describeCoverageGaps(gaps)).toBe(sentence);
  });

  it('still names the model that served a variable, when every accepted model was requested', () => {
    const gaps = findCoverageGaps(
      'daily',
      {
        time: week,
        rain_sum_CMCC_CM2_VHR4: empty,
        rain_sum_MRI_AGCM3_2_S: values,
        rain_sum_NICAM16_8S: values,
      },
      undefined,
      undefined,
      {
        models: ACCEPTED,
        variables: ['rain_sum'],
        defaultModel: 'MRI_AGCM3_2_S',
        acceptedModels: ACCEPTED,
      },
    );

    expect(gaps.map((gap) => gap.attribution)).toEqual([
      { kind: 'model', model: 'CMCC_CM2_VHR4', servedBy: ['MRI_AGCM3_2_S', 'NICAM16_8S'] },
    ]);
    expect(describeCoverageGaps(gaps)).toBe(
      'CMCC_CM2_VHR4 returned no daily data for rain_sum_CMCC_CM2_VHR4 — all 7 values are null, while MRI_AGCM3_2_S, NICAM16_8S returned values for the same variable. Read it from one of MRI_AGCM3_2_S, NICAM16_8S.',
    );
  });
});

describe('an all-null gap under a tool’s own wording', () => {
  const week = Array.from({ length: 7 }, (_, i) => `2020-06-0${i + 1}`);
  const values = week.map((_, row) => row + 0.5);
  const empty = week.map(() => null);
  const wording = { unselected: 'UNSELECTED CAUSE.', noSource: 'NO SOURCE.' };
  const head = (columns: string) =>
    `No daily data for ${columns} anywhere in the requested window — all 7 values are null even though the units are real, so `;
  const undetermined = (columns: string, models: string) =>
    `${head(columns)}this location or the requested window falls outside this dataset’s coverage, or ${models} does not carry it.`;

  it.each([
    {
      label: 'replaces the cause and its remedy when no models were selected',
      models: undefined,
      block: { time: week, wave_height_max: empty },
      sentence: `${head('wave_height_max')}UNSELECTED CAUSE.`,
    },
    {
      label: 'follows the omit-models remedy of one empty model',
      models: ['ecmwf_wam'],
      block: { time: week, wave_height_max: empty },
      sentence: `${undetermined('wave_height_max', 'ecmwf_wam')} Try another model, or omit models to use the default. NO SOURCE.`,
    },
    {
      label: 'follows the another-model remedy when the default was requested',
      models: ['best_match'],
      block: { time: week, wave_height_max: empty },
      sentence: `${undetermined('wave_height_max', 'best_match')} Try another model. NO SOURCE.`,
    },
    {
      label: 'adds nothing where another requested model served the variable',
      models: ['ecmwf_wam', 'ncep_gfswave025'],
      block: {
        time: week,
        wave_height_max_ecmwf_wam: empty,
        wave_height_max_ncep_gfswave025: values,
      },
      sentence:
        'ecmwf_wam returned no daily data for wave_height_max_ecmwf_wam — all 7 values are null, while ncep_gfswave025 returned values for the same variable. Read it from ncep_gfswave025.',
    },
  ])('$label', ({ models, block, sentence }) => {
    const selection = {
      models,
      variables: ['wave_height_max'],
      defaultModel: 'best_match',
      allNullWording: wording,
    };
    expect(
      describeCoverageGaps(findCoverageGaps('daily', block, undefined, undefined, selection)),
    ).toBe(sentence);
  });

  it('leaves a partial gap’s sentence alone', () => {
    const block = { time: week, wave_height_max: [...values.slice(0, 3), null, null, null, null] };
    const gaps = findCoverageGaps('daily', block, undefined, undefined, {
      models: undefined,
      variables: ['wave_height_max'],
      allNullWording: wording,
    });
    expect(describeCoverageGaps(gaps)).toBe(
      'Partial daily coverage for wave_height_max: data runs 2020-06-01 to 2020-06-03, and 4 of 7 rows are null.',
    );
  });
});

describe('describeCoverageGaps', () => {
  const gap = (over: Partial<CoverageGap> = {}): CoverageGap => ({
    cadence: 'hourly',
    kind: 'all-null',
    nullRows: 48,
    totalRows: 48,
    variables: ['us_aqi'],
    ...over,
  });

  it('says the window is empty, and why that is not an unserved name', () => {
    const text = describeCoverageGaps([gap()]);

    expect(text).toContain('No hourly data for us_aqi');
    expect(text).toContain('all 48 values are null');
    expect(text).toContain('units are real');
  });

  it('names the location or the window as the cause of an all-null gap, not the window alone (#63)', () => {
    // Live: hourly grass_pollen at 46.6021,-120.5059 (pollen is modeled for Europe only)
    // and marine wave_height_max at that land point both come back all null under a
    // real unit — the window is fine; the location is what is outside coverage.
    const text = describeCoverageGaps([gap({ variables: ['grass_pollen'] })]);

    expect(text).toContain('this location or the requested window falls outside');
    expect(text).not.toContain('so the window falls outside');
  });

  it('gives the first and last timestamp with data for a partial run', () => {
    const text = describeCoverageGaps([
      gap({
        kind: 'partial',
        cadence: 'daily',
        variables: ['temperature_2m_max'],
        first: '2026-09-09',
        last: '2026-09-18',
        nullRows: 6,
        totalRows: 16,
      }),
    ]);

    expect(text).toContain('Partial daily coverage for temperature_2m_max');
    expect(text).toContain('data runs 2026-09-09 to 2026-09-18');
    expect(text).toContain('6 of 16 rows are null');
  });

  it('joins both cadences into one line', () => {
    const text = describeCoverageGaps(
      [gap({ cadence: 'hourly' })],
      [gap({ cadence: 'daily', variables: ['temperature_2m_max'] })],
    );

    expect(text).toContain('No hourly data for us_aqi');
    expect(text).toContain('No daily data for temperature_2m_max');
    expect(text).not.toContain('\n');
  });

  it('caps the names it lists and counts the rest', () => {
    const text = describeCoverageGaps([gap({ variables: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] })]);

    expect(text).toContain('a, b, c, d, and 3 more');
    expect(text).not.toContain(', e,');
  });

  it('returns undefined when there is nothing to report', () => {
    expect(describeCoverageGaps([])).toBeUndefined();
    expect(describeCoverageGaps([], [])).toBeUndefined();
  });

  it('words an all-null gap with no model selection exactly as before (#90)', () => {
    // Live: era5_land, 2020-06 at 42.03,-93.62 — the sentence a call without models gets.
    expect(
      describeCoverageGaps([
        gap({
          cadence: 'daily',
          nullRows: 30,
          totalRows: 30,
          variables: ['precipitation_sum', 'et0_fao_evapotranspiration'],
        }),
      ]),
    ).toBe(
      'No daily data for precipitation_sum, et0_fao_evapotranspiration anywhere in the requested ' +
        'window — all 30 values are null even though the units are real, so this location or the ' +
        'requested window falls outside this dataset’s coverage rather than the names being unserved.',
    );
  });

  it('words a partial gap exactly as before (#91)', () => {
    expect(
      describeCoverageGaps([
        gap({
          kind: 'partial',
          cadence: 'daily',
          variables: ['temperature_2m_max'],
          first: '2026-08-01',
          last: '2026-11-03',
          nullRows: 6,
          totalRows: 101,
        }),
      ]),
    ).toBe(
      'Partial daily coverage for temperature_2m_max: data runs 2026-08-01 to 2026-11-03, and 6 of ' +
        '101 rows are null.',
    );
  });

  // --- under-floor partial gaps (#52, #91, #118) ------------------------------

  const partial = (over: Partial<CoverageGap> = {}): CoverageGap => ({
    cadence: 'daily',
    kind: 'partial',
    first: '1950-01-01',
    last: '2050-12-30',
    nullRows: 1,
    totalRows: 36_890,
    variables: ['temperature_2m_max'],
    ...over,
  });

  it.each([
    [
      'leading',
      { first: '1950-01-02', last: '2050-12-31', leadingNullRows: 1, trailingNullRows: 0 },
      'Isolated nulls: temperature_2m_max 1 of 36890 rows (data starts 1950-01-02).',
    ],
    [
      'interior',
      { first: '1950-01-01', last: '2050-12-31', leadingNullRows: 0, trailingNullRows: 0 },
      'Isolated nulls: temperature_2m_max 1 of 36890 rows.',
    ],
    [
      'trailing',
      { first: '1950-01-01', last: '2050-12-30', leadingNullRows: 0, trailingNullRows: 1 },
      'Isolated nulls: temperature_2m_max 1 of 36890 rows (data ends 2050-12-30).',
    ],
    [
      'both edges',
      {
        first: '1950-01-02',
        last: '2050-12-30',
        leadingNullRows: 1,
        trailingNullRows: 1,
        nullRows: 2,
      },
      'Isolated nulls: temperature_2m_max 2 of 36890 rows (data 1950-01-02 to 2050-12-30).',
    ],
  ])(
    'reports a single %s under-floor null in one compact sentence (#52, #118)',
    (_where, edges, expected) => {
      // Live: a climate pull returns one null row of 36,890. It stays below the full-sentence
      // floor so it does not read like a model horizon, yet still surfaces the missing row.
      expect(describeCoverageGaps([partial(edges)])).toBe(expected);
    },
  );

  it('gives an interior run under the floor the compact sentence and a short edge run the full one (#52, #91, #118)', () => {
    // An interior run of 5 of 16 is under the floor (compact sentence); 6 meets it (full sentence).
    // A trailing run of 1 of 16 is a model's horizon on a short window (full sentence).
    expect(describeCoverageGaps([partial({ nullRows: 5, totalRows: 16 })])).toBe(
      'Isolated nulls: temperature_2m_max 5 of 16 rows.',
    );
    expect(describeCoverageGaps([partial({ nullRows: 6, totalRows: 16 })])).toContain(
      'Partial daily coverage for temperature_2m_max',
    );
    expect(
      describeCoverageGaps([partial({ nullRows: 1, totalRows: 16, trailingNullRows: 1 })]),
    ).toContain('Partial daily coverage for temperature_2m_max');
  });

  it.each([
    // [case, fullSentence, nullRows, leadingNullRows, trailingNullRows, totalRows]
    ['interior 5 of 16', false, 5, 0, 0, 16],
    ['interior 6 of 16', true, 6, 0, 0, 16],
    ['trailing 1 of 16', true, 1, 0, 1, 16],
    ['ensemble ncep_gefs05: trailing 1 of 35', true, 1, 0, 1, 35],
    ['forecast ncep_hrrr_conus daily: trailing 1 of 3', true, 1, 0, 1, 3],
    ['archive ERA5 lag: trailing 5 of 100', true, 5, 0, 5, 100],
    ['era5_land before its record: leading 4 of 10', true, 4, 4, 0, 10],
    ['flood consolidated_v4 before its record: leading 3 of 5', true, 3, 3, 0, 5],
    ['1% is under one row: trailing 1 of 99', true, 1, 0, 1, 99],
    ['edge rows exactly 1%: trailing 2 of 200', true, 2, 0, 2, 200],
    ['edge rows one under 1%: trailing 1 of 200', false, 1, 0, 1, 200],
    ['exactly 1% of 500: 2 leading + 3 trailing', true, 5, 2, 3, 500],
    ['one under 1% of 500: 4 trailing', false, 4, 0, 4, 500],
    ['under both bounds: 1 leading + 4 interior of 300', false, 5, 1, 0, 300],
    ['a single trailing null of 36,890 (#52)', false, 1, 0, 1, 36_890],
  ] as const)(
    '%s → full sentence: %s (#91, #118)',
    (_case, fullSentence, nullRows, leadingNullRows, trailingNullRows, totalRows) => {
      const text = describeCoverageGaps([
        partial({ nullRows, totalRows, leadingNullRows, trailingNullRows }),
      ]);
      expect(text).toContain(`${nullRows} of ${totalRows} rows`);
      if (fullSentence) {
        expect(text).toContain('Partial daily coverage for');
        expect(text).not.toContain('Isolated nulls:');
      } else {
        expect(text).toMatch(/^Isolated nulls: /);
        expect(text).not.toContain('Partial daily coverage');
      }
    },
  );

  it.each([
    // Measured short-window shapes, run through findCoverageGaps so the edge counts it
    // records are the ones the floor reads.
    ['ensemble ncep_gefs05, 35 days', 35, (row: number) => row < 34, '1 of 35 rows is null'],
    ['archive era5 lag, 100 days', 100, (row: number) => row < 95, '5 of 100 rows are null'],
    ['era5_land 1949-12-27..1950-01-05', 10, (row: number) => row >= 4, '4 of 10 rows are null'],
    [
      'flood consolidated_v4 1996-12-29..1997-01-02',
      5,
      (row: number) => row >= 3,
      '3 of 5 rows are null',
    ],
  ])('reports %s end to end (#91)', (_case, rows, carries, expected) => {
    const time = Array.from({ length: rows }, (_, i) => `t${String(i).padStart(3, '0')}`);
    const block: ColumnarBlock = {
      time,
      temperature_2m_max: time.map((_, row) => (carries(row) ? 20 : null)),
    };

    const gaps = findCoverageGaps('daily', block, { temperature_2m_max: '°C' });

    expect(describeCoverageGaps(gaps)).toContain(expected);
  });

  it('keeps the full sentence for an over-floor gap and appends the compact one for an under-floor gap (#52, #118)', () => {
    const text = describeCoverageGaps([
      partial({
        variables: ['precipitation_sum'],
        nullRows: 1,
        totalRows: 121,
        first: '1940-01-02',
        last: '1940-04-30',
        leadingNullRows: 1,
        trailingNullRows: 0,
      }),
      partial({
        variables: ['temperature_2m_max'],
        first: '1940-01-01',
        last: '1940-02-25',
        nullRows: 65,
        totalRows: 121,
        leadingNullRows: 0,
        trailingNullRows: 65,
      }),
    ]);

    expect(text).toBe(
      'Partial daily coverage for temperature_2m_max: data runs 1940-01-01 to 1940-02-25, and 65 ' +
        'of 121 rows are null. Isolated nulls: precipitation_sum 1 of 121 rows (data starts 1940-01-02).',
    );
  });

  it('never suppresses an all-null gap, however few rows it has (#52)', () => {
    // Absent data is not a small gap: one null row out of one is the whole answer.
    const text = describeCoverageGaps([
      gap({ kind: 'all-null', nullRows: 1, totalRows: 1, variables: ['river_discharge'] }),
    ]);

    expect(text).toContain('No hourly data for river_discharge');
  });

  it('leaves the gap analysis intact and omits dates for an interior-only under-floor null (#52, #118)', () => {
    // The floor governs prominence in the message, not detection or grouping —
    // findCoverageGaps still merges and reports the gap it found, and interior-only nulls
    // carry only the count with no edge date.
    const time = hourlyTimes(48);
    const block: ColumnarBlock = {
      time,
      pm2_5: time.map((_, row) => (row === 20 ? null : 4.1)),
      pm10: time.map((_, row) => (row === 20 ? null : 8.2)),
    };

    const gaps = findCoverageGaps('hourly', block, { pm2_5: 'μg/m³', pm10: 'μg/m³' });

    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toMatchObject({ kind: 'partial', nullRows: 1, variables: ['pm2_5', 'pm10'] });
    expect(describeCoverageGaps(gaps)).toBe('Isolated nulls: pm2_5, pm10 1 of 48 rows.');
  });

  it('matches the 1940-01-01 ERA5 121-day and 31,047-day leading-null shapes (#118)', () => {
    // Live captures: 1940-01-01..1940-04-30 (121 rows) and 1940-01-01..2024-12-31 (31,047 rows)
    // both have precipitation_sum null on 1940-01-01 only.
    expect(
      describeCoverageGaps([
        partial({
          variables: ['precipitation_sum'],
          first: '1940-01-02',
          last: '1940-04-30',
          leadingNullRows: 1,
          trailingNullRows: 0,
          nullRows: 1,
          totalRows: 121,
        }),
      ]),
    ).toBe('Isolated nulls: precipitation_sum 1 of 121 rows (data starts 1940-01-02).');

    expect(
      describeCoverageGaps([
        partial({
          variables: ['precipitation_sum'],
          first: '1940-01-02',
          last: '2024-12-31',
          leadingNullRows: 1,
          trailingNullRows: 0,
          nullRows: 1,
          totalRows: 31_047,
        }),
      ]),
    ).toBe('Isolated nulls: precipitation_sum 1 of 31047 rows (data starts 1940-01-02).');
  });

  it('combines multi-cadence under-floor gaps into one Isolated nulls sentence and caps names and entries at MAX_NAMED (#118)', () => {
    // Six variables sharing one gap + five distinct under-floor entries across cadences.
    const hourlyGaps: CoverageGap[] = [
      partial({
        cadence: 'hourly',
        variables: ['v1', 'v2', 'v3', 'v4', 'v5', 'v6'],
        first: '2024-01-01T00:00+00:00',
        last: '2024-01-02T23:00+00:00',
        leadingNullRows: 0,
        trailingNullRows: 0,
        nullRows: 1,
        totalRows: 48,
      }),
      partial({
        cadence: 'hourly',
        variables: ['h2'],
        first: '2024-01-01T01:00+00:00',
        last: '2024-01-02T23:00+00:00',
        leadingNullRows: 1,
        trailingNullRows: 0,
        nullRows: 1,
        totalRows: 200,
      }),
    ];
    const dailyGaps: CoverageGap[] = [
      partial({
        variables: ['d1'],
        first: '1940-01-02',
        last: '1940-04-30',
        leadingNullRows: 1,
        trailingNullRows: 0,
        nullRows: 1,
        totalRows: 121,
      }),
      partial({
        variables: ['d2'],
        first: '1940-01-01',
        last: '1940-04-29',
        leadingNullRows: 0,
        trailingNullRows: 1,
        nullRows: 1,
        totalRows: 121,
      }),
      partial({
        variables: ['d3'],
        first: '1940-01-02',
        last: '1940-04-29',
        leadingNullRows: 1,
        trailingNullRows: 1,
        nullRows: 2,
        totalRows: 300,
      }),
      partial({
        variables: ['d4'],
        first: '1940-01-01',
        last: '1940-04-30',
        leadingNullRows: 0,
        trailingNullRows: 0,
        nullRows: 2,
        totalRows: 121,
      }),
    ];

    const text = describeCoverageGaps(hourlyGaps, dailyGaps);
    expect(text).toBe(
      'Isolated nulls: v1, v2, v3, v4, and 2 more 1 of 48 rows; ' +
        'h2 1 of 200 rows (data starts 2024-01-01T01:00+00:00); ' +
        'd1 1 of 121 rows (data starts 1940-01-02); ' +
        'd2 1 of 121 rows (data ends 1940-04-29); and 2 more.',
    );
  });
});

describe('findCurrentGaps (#63)', () => {
  const units = {
    time: 'iso8601',
    interval: 'seconds',
    grass_pollen: 'grains/m³',
    pm2_5: 'μg/m³',
  };

  it('returns each requested variable that is null under a real unit', () => {
    // Live at 46.6021,-120.5059: grass_pollen null (grains/m³) beside a real pm2_5.
    const current = { time: '2026-10-12T10:00', interval: 3600, grass_pollen: null, pm2_5: 3.9 };
    expect(findCurrentGaps(current, units)).toEqual(['grass_pollen']);
  });

  it('never names time or interval, even when null', () => {
    const current = { time: null, interval: null, pm2_5: 3.9 };
    expect(findCurrentGaps(current, units)).toEqual([]);
  });

  it('skips a key whose unit is "undefined" — its own notice already names it', () => {
    const current = { time: 't', interval: 900, temperature_2m: 8.6, temperature_2m_max: null };
    expect(
      findCurrentGaps(current, {
        time: 'iso8601',
        interval: 'seconds',
        temperature_2m: '°C',
        temperature_2m_max: 'undefined',
      }),
    ).toEqual([]);
  });

  it('treats zero as data and reports nothing for a fully populated block', () => {
    const current = { time: 't', interval: 3600, grass_pollen: 0, pm2_5: 3.9 };
    expect(findCurrentGaps(current, units)).toEqual([]);
  });

  it('reports nothing when no current block was returned', () => {
    expect(findCurrentGaps(undefined, undefined)).toEqual([]);
  });

  it('keeps upstream key order across several null variables', () => {
    const current = {
      time: 't',
      interval: 900,
      lightning_potential: null,
      cape: 1,
      freezing_level_height: null,
    };
    expect(findCurrentGaps(current, undefined)).toEqual([
      'lightning_potential',
      'freezing_level_height',
    ]);
  });
});

describe('describeCurrentGaps (#63)', () => {
  it('names a single variable and says the null is a coverage gap, not an unserved name', () => {
    const text = describeCurrentGaps(['lightning_potential']);
    expect(text).toBe(
      'No current value for lightning_potential — the value is null even though the unit is ' +
        'real, so it has no coverage at this location and time rather than the name being unserved.',
    );
  });

  it('agrees in number when several variables are null', () => {
    const text = describeCurrentGaps(['grass_pollen', 'birch_pollen']);
    expect(text).toContain('No current value for grass_pollen, birch_pollen');
    expect(text).toContain('the values are null even though the units are real');
    expect(text).toContain('they have no coverage');
    expect(text).toContain('rather than the names being unserved');
  });

  it('caps the names it lists and counts the rest', () => {
    const text = describeCurrentGaps(['a', 'b', 'c', 'd', 'e', 'f']);
    expect(text).toContain('a, b, c, d, and 2 more');
    expect(text).not.toContain(', e');
  });

  it('returns undefined when there is nothing to report', () => {
    expect(describeCurrentGaps([])).toBeUndefined();
  });
});

/*
 * The nulls of a model Open-Meteo has discontinued, one case per side of each branch. The
 * models: kma_gdps, documented end 2026-03-31, last value 2026-04-12 GMT; ncep_nam_conus,
 * 2026-11-01 and 2026-11-05. Shapes are live captures of 2026-12-22.
 */
describe('describeNullValues with a discontinued model (#135)', () => {
  const KMA =
    'Open-Meteo lists kma_gdps as discontinued on 2026-03-31, so it has no current or forecast data.';
  const NAM =
    'Open-Meteo lists ncep_nam_conus as discontinued on 2026-11-01, so it has no current or forecast data.';
  const REMEDY = 'Try another model, or omit models to use the default.';

  /** `count` consecutive dates from `from`. */
  const days = (count: number, from: string) =>
    hourlyTimes(count * 24, `${from}T00:00`).flatMap((t, i) => (i % 24 ? [] : [t.slice(0, 10)]));
  /** `filled` values, then nulls to the end of `time`. */
  const filled = (time: string[], count: number) => time.map((_, i) => (i < count ? 10 : null));
  /** A daily block with no unit map, which reads as real units throughout. */
  const daily = (
    time: string[],
    columns: ColumnarBlock | Record<string, (number | string | null)[]>,
  ) => ({ daily: { time, ...columns }, utcOffsetSeconds: 0 }) satisfies NullValueBlocks;

  const forecast = (models: string[], variables = ['temperature_2m_max']): ModelSelection => ({
    defaultModel: 'best_match',
    models,
    variables,
  });

  const allNull = (columns: string, rows: number, models: string) =>
    `No daily data for ${columns} anywhere in the requested window — all ${rows} values are null even though the units are real, so this location or the requested window falls outside this dataset’s coverage, or ${models} not carry ${columns.includes(',') ? 'them' : 'it'}.`;

  it('is the only cause of a column null throughout a window after the last data', () => {
    const time = days(2, '2026-12-23');
    expect(
      describeNullValues(
        daily(time, { temperature_2m_max: filled(time, 0) }),
        forecast(['kma_gdps']),
      ),
    ).toBe(`No daily data for temperature_2m_max: ${KMA} ${REMEDY}`);
  });

  it('stands beside the other causes when the window reaches back to the last data', () => {
    const time = days(8, '2026-04-10');
    expect(
      describeNullValues(
        daily(time, { temperature_2m_max: filled(time, 0) }),
        forecast(['kma_gdps']),
      ),
    ).toBe(`${allNull('temperature_2m_max', 8, 'kma_gdps does')} ${REMEDY} ${KMA}`);
  });

  it('is left out when the window ends by the last data', () => {
    const time = days(6, '2026-04-05');
    expect(
      describeNullValues(
        daily(time, { temperature_2m_max: filled(time, 0) }),
        forecast(['kma_gdps']),
      ),
    ).toBe(`${allNull('temperature_2m_max', 6, 'kma_gdps does')} ${REMEDY}`);
  });

  it('follows the end the data shows, once for several columns', () => {
    const time = days(16, '2026-10-28');
    expect(
      describeNullValues(
        daily(time, {
          temperature_2m_max: filled(time, 8),
          temperature_2m_min: filled(time, 8),
          uv_index_max: filled(time, 0),
        }),
        forecast(['ncep_nam_conus'], ['temperature_2m_max', 'temperature_2m_min', 'uv_index_max']),
      ),
    ).toBe(
      `Partial daily coverage for temperature_2m_max, temperature_2m_min: data runs 2026-10-28 to 2026-11-04, and 8 of 16 rows are null. ${allNull('uv_index_max', 16, 'ncep_nam_conus does')} ${REMEDY} ${NAM}`,
    );
  });

  it('follows an isolated run of trailing nulls', () => {
    // 5 of 1008 hours: under the floor of a full sentence.
    const time = hourlyTimes(1008, '2026-09-25T00:00').map((t) => `${t}+00:00`);
    expect(
      describeNullValues(
        { hourly: { time, temperature_2m: filled(time, 1003) }, utcOffsetSeconds: 0 },
        forecast(['ncep_nam_conus'], ['temperature_2m']),
      ),
    ).toBe(
      `Isolated nulls: temperature_2m 5 of 1008 rows (data ends 2026-11-05T18:00+00:00). ${NAM}`,
    );
  });

  it.each([
    ['a window that ends on the documented date', days(12, '2026-10-21'), 11],
    ['a window the model covered to its end', days(12, '2026-10-20'), 12],
  ])('says nothing of it for %s', (_window, time, count) => {
    expect(
      describeNullValues(
        daily(time, { temperature_2m_max: filled(time, count) }),
        forecast(['ncep_nam_conus']),
      ) ?? '',
    ).not.toContain('discontinued');
  });

  it('says nothing of it for nulls before the first value', () => {
    const time = days(12, '2026-10-24');
    expect(
      describeNullValues(
        daily(time, { temperature_2m_max: time.map((_, i) => (i < 6 ? null : 10)) }),
        forecast(['ncep_nam_conus']),
      ),
    ).toBe(
      'Partial daily coverage for temperature_2m_max: data runs 2026-10-30 to 2026-11-04, and 6 of 12 rows are null.',
    );
  });

  it('puts null current values on it alone, lead-suffixed or not', () => {
    expect(
      describeNullValues(
        {
          current: {
            time: '2026-12-23T14:00+09:00',
            interval: 900,
            temperature_2m: null,
            temperature_2m_previous_day1: null,
            pm2_5: null,
          },
          currentUnits: {
            temperature_2m: '°C',
            temperature_2m_previous_day1: '°C',
            pm2_5: 'undefined',
          },
          utcOffsetSeconds: 32400,
        },
        forecast(['kma_gdps'], []),
      ),
    ).toBe(`No current value for temperature_2m, temperature_2m_previous_day1: ${KMA} ${REMEDY}`);
  });

  it('keeps the current sentences for a live model', () => {
    expect(
      describeNullValues(
        {
          current: { time: '2026-12-23T14:00+09:00', interval: 900, lightning_potential: null },
          currentUnits: { lightning_potential: 'J/kg' },
          utcOffsetSeconds: 32400,
        },
        forecast(['ecmwf_ifs025'], []),
      ),
    ).toBe(
      'No current value for lightning_potential — the value is null even though the unit is real, so it has no coverage at this location and time rather than the name being unserved.',
    );
  });

  it('names current, hourly, and daily columns in one sentence', () => {
    const date = days(1, '2026-12-23');
    const time = hourlyTimes(24, '2026-12-23T00:00').map((t) => `${t}+00:00`);
    expect(
      describeNullValues(
        {
          current: { time: '2026-12-23T05:00+00:00', interval: 900, temperature_2m: null },
          daily: { time: date, temperature_2m_max: [null] },
          hourly: {
            time,
            temperature_2m: filled(time, 0),
            temperature_2m_previous_day3: filled(time, 0),
          },
          utcOffsetSeconds: 0,
        },
        forecast(
          ['kma_gdps'],
          ['temperature_2m', 'temperature_2m_previous_day3', 'temperature_2m_max'],
        ),
      ),
    ).toBe(
      `No current value for temperature_2m and no hourly data for temperature_2m, temperature_2m_previous_day3 and no daily data for temperature_2m_max: ${KMA} ${REMEDY}`,
    );
  });

  describe('beside another model', () => {
    const time = days(2, '2026-12-23');

    it('keeps “Read it from” and adds the fact', () => {
      expect(
        describeNullValues(
          daily(time, {
            temperature_2m_max_kma_gdps: filled(time, 0),
            temperature_2m_max_ecmwf_ifs025: filled(time, 2),
          }),
          forecast(['kma_gdps', 'ecmwf_ifs025']),
        ),
      ).toBe(
        `kma_gdps returned no daily data for temperature_2m_max_kma_gdps — all 2 values are null, while ecmwf_ifs025 returned values for the same variable. Read it from ecmwf_ifs025. ${KMA}`,
      );
    });

    it('is not offered as the source of another model’s variable when its own data stops in the window', () => {
      const window = days(16, '2026-10-28');
      const text = describeNullValues(
        daily(window, {
          temperature_2m_max_kma_gdps: filled(window, 0),
          temperature_2m_max_ncep_nam_conus: filled(window, 8),
          temperature_2m_max_ecmwf_ifs025: filled(window, 16),
        }),
        forecast(['kma_gdps', 'ncep_nam_conus', 'ecmwf_ifs025']),
      );
      expect(text).toContain(
        'kma_gdps returned no daily data for temperature_2m_max_kma_gdps — all 16 values are null, while ecmwf_ifs025 returned values for the same variable. Read it from ecmwf_ifs025.',
      );
    });

    it('is still offered as the source for a window its data covers', () => {
      const window = days(3, '2026-01-10');
      expect(
        describeNullValues(
          daily(window, {
            temperature_2m_max_cerra: filled(window, 0),
            temperature_2m_max_kma_gdps: filled(window, 3),
            temperature_2m_max_era5: filled(window, 3),
          }),
          forecast(['cerra', 'kma_gdps', 'era5']),
        ),
      ).toBe(
        'cerra returned no daily data for temperature_2m_max_cerra — all 3 values are null, while kma_gdps, era5 returned values for the same variable. Read it from one of kma_gdps, era5.',
      );
    });

    it('is not merged into the live model’s sentence for a variable neither has', () => {
      expect(
        describeNullValues(
          daily(time, {
            rain_sum_kma_gdps: filled(time, 0),
            rain_sum_ecmwf_ifs025: filled(time, 0),
          }),
          forecast(['kma_gdps', 'ecmwf_ifs025'], ['rain_sum']),
        ),
      ).toBe(
        `${allNull('rain_sum_ecmwf_ifs025', 2, 'ecmwf_ifs025 does')} ${REMEDY} No daily data for rain_sum_kma_gdps: ${KMA} ${REMEDY}`,
      );
    });

    it('is not merged into it in a window that reaches back to the last data either', () => {
      const april = days(8, '2026-04-10');
      const text = describeNullValues(
        daily(april, {
          rain_sum_kma_gdps: filled(april, 0),
          rain_sum_ecmwf_ifs025: filled(april, 0),
        }),
        forecast(['kma_gdps', 'ecmwf_ifs025'], ['rain_sum']),
      );
      expect(text).toBe(
        `${allNull('rain_sum_kma_gdps', 8, 'kma_gdps does')} ${REMEDY} ${allNull('rain_sum_ecmwf_ifs025', 8, 'ecmwf_ifs025 does')} ${REMEDY} ${KMA}`,
      );
    });

    it('offers no omitted models when the default was asked for too', () => {
      expect(
        describeNullValues(
          daily(time, {
            rain_sum_kma_gdps: filled(time, 0),
            rain_sum_best_match: filled(time, 0),
          }),
          forecast(['kma_gdps', 'best_match'], ['rain_sum']),
        ),
      ).toContain(`No daily data for rain_sum_kma_gdps: ${KMA} Try another model.`);
    });

    it('offers no other model when the request named every one a closed set has', () => {
      const text = describeNullValues(
        daily(time, { rain_sum_kma_gdps: filled(time, 0), rain_sum_A: filled(time, 0) }),
        {
          acceptedModels: ['A'],
          defaultModel: 'A',
          models: ['A', 'kma_gdps'],
          variables: ['rain_sum'],
        },
      );
      expect(text?.endsWith(`No daily data for rain_sum_kma_gdps: ${KMA}`)).toBe(true);
    });

    it('names two discontinued ones together, each with its date', () => {
      expect(
        describeNullValues(
          daily(time, {
            temperature_2m_max_kma_gdps: filled(time, 0),
            temperature_2m_max_ncep_nam_conus: filled(time, 0),
          }),
          forecast(['kma_gdps', 'ncep_nam_conus']),
        ),
      ).toBe(
        `No daily data for temperature_2m_max_kma_gdps, temperature_2m_max_ncep_nam_conus: Open-Meteo lists kma_gdps as discontinued on 2026-03-31 and ncep_nam_conus on 2026-11-01, so they have no current or forecast data. ${REMEDY}`,
      );
    });

    it('takes two through different cases of one window', () => {
      // One ended long before the window, the other inside it.
      const autumn = days(16, '2026-10-28');
      expect(
        describeNullValues(
          daily(autumn, {
            temperature_2m_max_kma_gdps: filled(autumn, 0),
            temperature_2m_max_ncep_nam_conus: filled(autumn, 8),
            uv_index_max_kma_gdps: filled(autumn, 0),
            uv_index_max_ncep_nam_conus: filled(autumn, 0),
          }),
          forecast(['kma_gdps', 'ncep_nam_conus'], ['temperature_2m_max', 'uv_index_max']),
        ),
      ).toBe(
        `kma_gdps returned no daily data for temperature_2m_max_kma_gdps — all 16 values are null, while ncep_nam_conus returned values for the same variable. Read it from ncep_nam_conus. Partial daily coverage for temperature_2m_max_ncep_nam_conus: data runs 2026-10-28 to 2026-11-04, and 8 of 16 rows are null. ${allNull('uv_index_max_ncep_nam_conus', 16, 'ncep_nam_conus does')} ${REMEDY} No daily data for uv_index_max_kma_gdps: ${KMA} ${REMEDY} ${NAM}`,
      );
    });

    it('is a fact, not the cause, of plain columns one survivor of several models left', () => {
      expect(
        describeNullValues(
          daily(time, { temperature_2m_max: filled(time, 0) }),
          forecast(['ncep_nam_conus', 'dwd_icon_d2']),
        ),
      ).toBe(
        `${allNull('temperature_2m_max', 2, 'ncep_nam_conus, dwd_icon_d2 do')} ${REMEDY} ${NAM}`,
      );
    });

    it('is their only cause when every requested model has ended', () => {
      expect(
        describeNullValues(
          daily(time, { temperature_2m_max: filled(time, 0) }),
          forecast(['ncep_nam_conus', 'geosphere_arome_austria']),
        ),
      ).toBe(
        `No daily data for temperature_2m_max: Open-Meteo lists ncep_nam_conus as discontinued on 2026-11-01 and geosphere_arome_austria on 2026-11-04, so they have no current or forecast data. ${REMEDY}`,
      );
    });

    it('says nothing of one Open-Meteo dropped for the coordinate', () => {
      expect(
        describeNullValues(
          daily(time, {
            rain_sum_ecmwf_ifs025: filled(time, 1),
            rain_sum_ncep_gfs_seamless: filled(time, 2),
          }),
          forecast(['ncep_nam_conus', 'ecmwf_ifs025', 'ncep_gfs_seamless'], ['rain_sum']),
        ),
      ).toBe(
        'Partial daily coverage for rain_sum_ecmwf_ifs025: data runs 2026-12-23 to 2026-12-23, and 1 of 2 rows is null.',
      );
    });
  });

  it('says nothing of a model whose values run past its stored last data', () => {
    const time = days(3, '2026-12-23');
    expect(
      describeNullValues(
        daily(time, { temperature_2m_max: filled(time, 2), rain_sum: filled(time, 0) }),
        forecast(['kma_gdps'], ['temperature_2m_max', 'rain_sum']),
      ),
    ).toBe(
      `Partial daily coverage for temperature_2m_max: data runs 2026-12-23 to 2026-12-24, and 1 of 3 rows is null. ${allNull('rain_sum', 3, 'kma_gdps does')} ${REMEDY}`,
    );
  });

  it('never puts a row without a moonrise on it (#141)', () => {
    const time = days(2, '2026-12-23');
    expect(
      describeNullValues(
        daily(time, { moonrise: [null, '2026-12-24T17:19+09:00'], moon_phase: [0.46, 0.5] }),
        forecast(['kma_gdps'], ['moonrise', 'moon_phase']),
      ),
    ).toBeUndefined();
  });

  it('leaves a column under the unit "undefined" to its own notice', () => {
    const time = days(2, '2026-12-23');
    expect(
      describeNullValues(
        {
          ...daily(time, { pm2_5_max: filled(time, 0) }),
          dailyUnits: { time: 'iso8601', pm2_5_max: 'undefined' },
        },
        forecast(['kma_gdps'], ['pm2_5_max']),
      ),
    ).toBeUndefined();
  });

  describe('where the tool names no model as a cause', () => {
    const time = days(4, '2026-12-23');
    const ensemble = (...models: string[]): ModelSelection => ({
      defaultModel: 'ecmwf_ifs025_ensemble',
      models,
      unattributed: true,
      variables: ['temperature_2m_max'],
    });

    it('still names the discontinued one, once for all its members', () => {
      expect(
        describeNullValues(
          daily(time, {
            temperature_2m_max: filled(time, 0),
            temperature_2m_max_member01: filled(time, 0),
            temperature_2m_max_member02: filled(time, 0),
          }),
          ensemble('bom_access_global_ensemble'),
          byEnsembleVariable,
        ),
      ).toBe(
        `No daily data for temperature_2m_max: Open-Meteo lists bom_access_global_ensemble as discontinued on 2025-06-26, so it has no current or forecast data. ${REMEDY}`,
      );
    });

    it('reads a suffixed column as its own model’s beside a live one', () => {
      // Live, flood given a forecast model: river_discharge is "undefined" there, °C is real.
      expect(
        describeNullValues(
          {
            ...daily(time, {
              river_discharge_kma_gdps: filled(time, 0),
              temperature_2m_max_kma_gdps: filled(time, 0),
              river_discharge_seamless_v4: filled(time, 4),
              temperature_2m_max_seamless_v4: filled(time, 0),
            }),
            dailyUnits: {
              river_discharge_kma_gdps: 'undefined',
              temperature_2m_max_kma_gdps: '°C',
              river_discharge_seamless_v4: 'm³/s',
              temperature_2m_max_seamless_v4: 'undefined',
            },
          },
          {
            defaultModel: 'seamless_v4',
            models: ['kma_gdps', 'seamless_v4'],
            unattributed: true,
            variables: ['river_discharge', 'temperature_2m_max'],
          },
          byEnsembleVariable,
        ),
      ).toBe(`No daily data for temperature_2m_max_kma_gdps: ${KMA} Try another model.`);
    });

    it('keeps a live model’s sentence as it was', () => {
      expect(
        describeNullValues(
          daily(time, { temperature_2m_max: filled(time, 0) }),
          ensemble('ncep_gefs025'),
          byEnsembleVariable,
        ),
      ).toBe(
        'No daily data for temperature_2m_max anywhere in the requested window — all 4 values are null even though the units are real, so this location or the requested window falls outside this dataset’s coverage rather than the names being unserved.',
      );
    });
  });
});

describe('describeInstantOffsets (#109)', () => {
  it('names the dates a request-time boundary misplaces: count, first, last, and the offset', () => {
    const october = Array.from(
      { length: 31 },
      (_, i) => `2025-10-${String(i + 1).padStart(2, '0')}`,
    );
    expect(
      describeInstantOffsets({
        kind: 'per-instant',
        timezone: 'America/Los_Angeles',
        unalignedDailyDates: october,
        utcOffsetSeconds: -28800,
      }),
    ).toBe(
      'Daily values for 31 dates (2025-10-01 to 2025-10-31) are bounded at UTC-08:00, the offset Open-Meteo applied when it answered (utc_offset_seconds -28800), not at the offset those dates observe, so their aggregates do not run midnight to midnight local time. Each timestamp carries the offset of its own instant.',
    );
  });

  it('agrees in number for one date', () => {
    expect(
      describeInstantOffsets({
        kind: 'per-instant',
        timezone: 'America/Los_Angeles',
        unalignedDailyDates: ['2024-03-10'],
        utcOffsetSeconds: -28800,
      }),
    ).toBe(
      'Daily values for 2024-03-10 are bounded at UTC-08:00, the offset Open-Meteo applied when it answered (utc_offset_seconds -28800), not at the offset that date observes, so its aggregates do not run midnight to midnight local time. Each timestamp carries the offset of its own instant.',
    );
  });

  it.each([
    ['east of UTC', 'Australia/Sydney', 39600, 'UTC+11:00', 'utc_offset_seconds 39600'],
    ['a half-hour offset', 'Australia/Adelaide', 37800, 'UTC+10:30', 'utc_offset_seconds 37800'],
  ])('names the request-time offset %s', (_label, timezone, seconds, offset, field) => {
    const text = describeInstantOffsets({
      kind: 'per-instant',
      timezone,
      unalignedDailyDates: ['2024-06-01', '2024-06-02'],
      utcOffsetSeconds: seconds,
    });
    expect(text).toContain(
      `Daily values for 2 dates (2024-06-01 to 2024-06-02) are bounded at ${offset}`,
    );
    expect(text).toContain(`(${field})`);
  });

  it('is silent when no daily date is misplaced', () => {
    expect(
      describeInstantOffsets({
        kind: 'per-instant',
        timezone: 'America/Los_Angeles',
        unalignedDailyDates: [],
        utcOffsetSeconds: -28800,
      }),
    ).toBeUndefined();
  });

  it('says per-instant offsets were unavailable for a zone the runtime cannot resolve', () => {
    expect(
      describeInstantOffsets({
        kind: 'fixed',
        cause: 'unresolved-zone',
        timezone: 'EST5EDT',
        utcOffsetSeconds: -18000,
      }),
    ).toBe(
      'This server cannot resolve the time zone EST5EDT, so per-instant offsets are unavailable and every time in this response is given at UTC-05:00, the offset Open-Meteo applied when it answered (utc_offset_seconds -18000): each timestamp still names the right instant, but on a date that observes another offset its clock time is not local time. A region-based IANA name for the same zone (Continent/City) gets each instant its own offset.',
    );
  });

  it('names both offsets when this server’s zone data disagrees with Open-Meteo’s, with no zone-name advice', () => {
    const notice = describeInstantOffsets({
      kind: 'fixed',
      cause: 'zone-data-disagrees',
      runtimeOffsetSeconds: -18000,
      timezone: 'America/Havana',
      utcOffsetSeconds: -14400,
    });
    expect(notice).toBe(
      "This server's time-zone data gives America/Havana UTC-05:00 at the moment Open-Meteo answered, where Open-Meteo applied UTC-04:00 (utc_offset_seconds -14400), so per-instant offsets are not applied and every time in this response is given at UTC-04:00: each timestamp still names the right instant, but on a date that observes another offset its clock time is not local time.",
    );
    expect(notice).not.toContain('Continent/City');
  });

  it.each([
    ['an unresolved zone', { cause: 'unresolved-zone', timezone: 'PST8PDT' }],
    [
      'zone data that disagrees',
      { cause: 'zone-data-disagrees', runtimeOffsetSeconds: -25200, timezone: 'America/Havana' },
    ],
  ] as const)('reads back exactly through renderNotice for %s', (_label, fields) => {
    const notice = describeInstantOffsets({ kind: 'fixed', utcOffsetSeconds: -28800, ...fields });
    expect(notice).toBeDefined();
    expect(renderedText(renderNotice(notice ?? ''))).toBe(notice);
  });

  it('is silent for model-day rows holding no instant', () => {
    expect(describeInstantOffsets({ kind: 'none' })).toBeUndefined();
  });
});

describe('describePolarDays (#136)', () => {
  /** Every date from `from` through `to`. */
  const span = (from: string, to: string): string[] => {
    const start = Date.parse(from);
    return Array.from({ length: (Date.parse(to) - start) / 86_400_000 + 1 }, (_, i) =>
      new Date(start + i * 86_400_000).toISOString().slice(0, 10),
    );
  };
  const BOTH = ['sunrise', 'sunset'] as const;
  const plain = (dates: { down?: string[]; up?: string[] }) => [
    { suffix: '', down: dates.down ?? [], up: dates.up ?? [] },
  ];

  it('names a lone date and the offset its boundaries are at', () => {
    // Tromsø asked in winter: the values read 01:00+02:00, which is 00:00 at UTC+01:00.
    expect(
      describePolarDays(
        { columns: plain({ up: ['2026-06-21'] }), events: BOTH, utcOffsetSeconds: 3600 },
        undefined,
      ),
    ).toBe(
      'The sun stays up on 2026-06-21. On that date sunrise and sunset are both 00:00 at UTC+01:00: placeholders, not events.',
    );
  });

  it('gives a year its polar day and both halves of its polar night', () => {
    // era5 at 78.22, 15.65 for 2025, as captured.
    expect(
      describePolarDays(
        {
          columns: plain({
            up: span('2025-04-18', '2025-08-24'),
            down: [...span('2025-01-01', '2025-02-14'), ...span('2025-10-26', '2025-12-31')],
          }),
          events: BOTH,
          utcOffsetSeconds: 3600,
        },
        undefined,
      ),
    ).toBe(
      'The sun stays up on 129 dates (2025-04-18 to 2025-08-24). The sun stays down on 112 dates (2025-01-01 to 2025-02-14, 2025-10-26 to 2025-12-31). On those dates sunrise and sunset are both 00:00 at UTC+01:00: placeholders, not events.',
    );
  });

  it('writes out four periods per kind and counts the rest', () => {
    const years = [2015, 2016, 2017, 2018, 2019, 2020];
    expect(
      describePolarDays(
        {
          columns: plain({
            up: years.flatMap((year) => span(`${year}-06-01`, `${year}-06-10`)),
            down: years.flatMap((year) => [`${year}-12-21`]),
          }),
          events: BOTH,
          utcOffsetSeconds: 0,
        },
        undefined,
      ),
    ).toBe(
      'The sun stays up on 60 dates (2015-06-01 to 2015-06-10, 2016-06-01 to 2016-06-10, 2017-06-01 to 2017-06-10, 2018-06-01 to 2018-06-10, and 2 more periods). The sun stays down on 6 dates (2015-12-21, 2016-12-21, 2017-12-21, 2018-12-21, and 2 more periods). On those dates sunrise and sunset are both 00:00 at UTC+00:00: placeholders, not events.',
    );
  });

  it('counts one date of each kind as two', () => {
    expect(
      describePolarDays(
        {
          columns: plain({ up: ['2025-09-21'], down: ['2025-09-20'] }),
          events: BOTH,
          utcOffsetSeconds: 0,
        },
        undefined,
      ),
    ).toBe(
      'The sun stays up on 2025-09-21. The sun stays down on 2025-09-20. On those dates sunrise and sunset are both 00:00 at UTC+00:00: placeholders, not events.',
    );
  });

  it.each([
    ['sunrise', -10800, 'UTC-03:00'],
    ['sunset', 20700, 'UTC+05:45'],
  ] as const)('names %s alone when it is all the caller asked for', (event, offset, at) => {
    const notice = describePolarDays(
      { columns: plain({ down: ['2026-06-21'] }), events: [event], utcOffsetSeconds: offset },
      undefined,
    );
    expect(notice).toBe(
      `The sun stays down on 2026-06-21. On that date ${event} is 00:00 at ${at}: a placeholder, not an event.`,
    );
  });

  describe('with several models', () => {
    const model = (suffix: string, dates: { down?: string[]; up?: string[] }) => ({
      suffix,
      down: dates.down ?? [],
      up: dates.up ?? [],
    });
    const describeModels = (
      columns: ReturnType<typeof model>[],
      models: readonly string[],
    ): string | undefined =>
      describePolarDays({ columns, events: BOTH, utcOffsetSeconds: 3600 }, models);

    it('gives the dates once, with no model name, when every model agrees', () => {
      const dates = { up: ['2040-06-20'], down: ['2040-12-20', '2040-12-21'] };
      expect(
        describeModels(
          [model('_MRI_AGCM3_2_S', dates), model('_EC_Earth3P_HR', dates)],
          ['MRI_AGCM3_2_S', 'EC_Earth3P_HR'],
        ),
      ).toBe(
        'The sun stays up on 2040-06-20. The sun stays down on 2 dates (2040-12-20 to 2040-12-21). On those dates sunrise and sunset are both 00:00 at UTC+01:00: placeholders, not events.',
      );
    });

    it('names the models that share dates together, for each kind apart', () => {
      const notice = describeModels(
        [
          model('_era5', { up: ['2026-05-18'], down: ['2026-11-27', '2026-11-28'] }),
          model('_ecmwf_ifs', { up: ['2026-05-18'], down: ['2026-11-28'] }),
          model('_era5_land', { up: ['2026-05-18'], down: ['2026-11-28'] }),
        ],
        ['era5', 'ecmwf_ifs', 'era5_land'],
      );
      expect(notice).toBe(
        'The sun stays up on 2026-05-18 in era5, ecmwf_ifs, era5_land. The sun stays down on 2 dates (2026-11-27 to 2026-11-28) in era5; on 2026-11-28 in ecmwf_ifs, era5_land. On the dates given for each model its sunrise and sunset are both 00:00 at UTC+01:00: placeholders, not events.',
      );
      expect(renderedText(renderNotice(notice ?? ''))).toBe(notice);
    });

    it('leaves out a model with no polar date', () => {
      expect(
        describeModels(
          [model('_era5', { down: ['2026-11-27'] }), model('_ecmwf_ifs', {})],
          ['era5', 'ecmwf_ifs'],
        ),
      ).toBe(
        'The sun stays down on 2026-11-27 in era5. On the dates given for each model its sunrise and sunset are both 00:00 at UTC+01:00: placeholders, not events.',
      );
    });

    it.each([
      ['the forecast endpoint', '_best_match'],
      ['the archive', '_archive_best_match'],
      ['the marine endpoint', '_marine_best_match'],
    ])('calls best_match by its requested name under the suffix of %s', (_where, suffix) => {
      expect(
        describeModels(
          [model(suffix, { down: ['2026-11-27'] }), model('_era5', {})],
          ['best_match', 'era5'],
        ),
      ).toContain('The sun stays down on 2026-11-27 in best_match.');
    });

    it('needs no model name when upstream kept one model’s plain columns', () => {
      expect(
        describeModels([model('', { down: ['2026-12-23'] })], ['ecmwf_ifs025', 'ncep_hrrr_conus']),
      ).toBe(
        'The sun stays down on 2026-12-23. On that date sunrise and sunset are both 00:00 at UTC+01:00: placeholders, not events.',
      );
    });
  });

  it.each([
    ['no row is polar', plain({})],
    ['the response has no sun columns', []],
    [
      'no model has a polar row',
      [
        { suffix: '_era5', down: [], up: [] },
        { suffix: '_ecmwf_ifs', down: [], up: [] },
      ],
    ],
  ])('is silent when %s', (_label, columns) => {
    expect(
      describePolarDays({ columns, events: BOTH, utcOffsetSeconds: 0 }, ['era5', 'ecmwf_ifs']),
    ).toBeUndefined();
  });
});

describe('describeDroppedModels (#80, #83)', () => {
  const variables = ['temperature_2m'];
  const block = (...columns: string[]): ColumnarBlock => ({
    time: ['2026-10-24T00:00'],
    ...Object.fromEntries(columns.map((c) => [c, [1]])),
  });

  it('says nothing when every requested model has a column', () => {
    const selection = { models: ['gfs_seamless', 'ecmwf_ifs025'], variables };
    expect(
      describeDroppedModels(
        selection,
        block('temperature_2m_gfs_seamless', 'temperature_2m_ecmwf_ifs025'),
      ),
    ).toBeUndefined();
  });

  it('names each model with no suffixed column and the models the response does compare', () => {
    const selection = { models: ['gfs_seamless', 'icon_d2', 'ecmwf_ifs025', 'arome'], variables };
    expect(
      describeDroppedModels(
        selection,
        block('temperature_2m_gfs_seamless', 'temperature_2m_ecmwf_ifs025'),
      ),
    ).toBe(
      'Open-Meteo returned no columns for icon_d2, arome — it leaves a requested model out of the ' +
        'response when it has no data at this coordinate (typically a regional model outside its ' +
        'domain), so this response compares only gfs_seamless, ecmwf_ifs025.',
    );
  });

  it('finds a model across both cadences, so a column in either block counts', () => {
    const selection = { models: ['a', 'b'], variables: ['temperature_2m', 'precipitation_sum'] };
    expect(
      describeDroppedModels(selection, block('temperature_2m_a'), block('precipitation_sum_b')),
    ).toBeUndefined();
  });

  it('calls unsuffixed columns from a multi-model request unattributable, naming every candidate', () => {
    const selection = { models: ['era5', 'cerra'], variables: ['temperature_2m', 'precipitation'] };
    expect(describeDroppedModels(selection, block('temperature_2m', 'precipitation'))).toBe(
      'temperature_2m, precipitation came back without a model suffix although 2 models were ' +
        'requested (era5, cerra) — Open-Meteo leaves out a requested model that has no data at this ' +
        'coordinate (typically a regional model outside its domain), and the columns of the one left ' +
        'carry plain names, so these values are unattributable: they come from one of era5, cerra, ' +
        'and the response does not say which. Request one model at a time to attribute them.',
    );
  });

  it('counts the archive’s _archive_best_match columns as best_match being present (#90)', () => {
    const selection = { models: ['best_match', 'era5'], variables };
    expect(
      describeDroppedModels(
        selection,
        block('temperature_2m_archive_best_match', 'temperature_2m_era5'),
      ),
    ).toBeUndefined();
  });

  it('counts the marine endpoint’s _marine_best_match columns as best_match being present (#104)', () => {
    const selection = { models: ['best_match', 'ecmwf_wam'], variables: ['wave_height'] };
    expect(
      describeDroppedModels(
        selection,
        block('wave_height_marine_best_match', 'wave_height_ecmwf_wam'),
      ),
    ).toBeUndefined();
  });

  it('counts a model requested twice once', () => {
    const selection = { models: ['era5', 'era5', 'cerra'], variables };
    expect(describeDroppedModels(selection, block('temperature_2m'))).toContain(
      'although 2 models were requested (era5, cerra)',
    );
  });

  it('says nothing for fewer than two models, or when no requested column came back', () => {
    expect(
      describeDroppedModels({ models: ['era5'], variables }, block('temperature_2m')),
    ).toBeUndefined();
    expect(
      describeDroppedModels({ models: undefined, variables }, block('temperature_2m')),
    ).toBeUndefined();
    expect(
      describeDroppedModels({ models: ['a', 'b'], variables }, undefined, block()),
    ).toBeUndefined();
  });
});

describe('describeModelUnserved (#80)', () => {
  const selection = {
    models: ['gfs_hrrr', 'icon_seamless', 'gem_seamless'],
    variables: ['lightning_potential', 'cape'],
  };

  it('names the model that does not serve each "undefined"-unit suffixed column', () => {
    expect(
      describeModelUnserved(
        ['lightning_potential_gfs_hrrr', 'lightning_potential_gem_seamless', 'cape_gfs_hrrr'],
        selection,
      ),
    ).toBe(
      'lightning_potential_gfs_hrrr, lightning_potential_gem_seamless, cape_gfs_hrrr returned no ' +
        'data — Open-Meteo reported the unit as "undefined", which on a model-suffixed column means ' +
        'that model does not serve the variable: gfs_hrrr does not serve lightning_potential, cape; ' +
        'gem_seamless does not serve lightning_potential. Read those variables from a model that serves them.',
    );
  });

  it('leaves bare columns to the caller and says nothing without an attributable column', () => {
    expect(describeModelUnserved(['lightning_potential'], selection)).toBeUndefined();
    expect(describeModelUnserved([], selection)).toBeUndefined();
  });

  it('names the variable behind an _archive_best_match column (#90)', () => {
    expect(
      describeModelUnserved(['uv_index_archive_best_match'], {
        models: ['best_match', 'era5'],
        variables: ['uv_index'],
      }),
    ).toContain('best_match does not serve uv_index.');
  });
});

describe('describeUnservedColumns', () => {
  /*
   * Live: /v1/forecast answers hourly=pm2_5 and hourly=wave_height with HTTP 200, an
   * all-null column, and the unit "undefined"; a name filed under the other cadence draws
   * HTTP 400 instead, so the unit says nothing about cadence.
   */
  const wording = {
    server: 'the endpoint',
    servedBy: 'air-quality variables (pm2_5, …) from openmeteo_get_air_quality',
  };
  const UNSERVED =
    'returned no data — Open-Meteo reported the unit as "undefined", which means the endpoint parsed that name but serves no data for it';
  const ELSEWHERE =
    'request it from the tool that serves that kind of variable: air-quality variables (pm2_5, …) from openmeteo_get_air_quality.';
  const SERVED_BY = 'air-quality variables (pm2_5, …) from openmeteo_get_air_quality.';

  it.each([
    {
      sent: 'no models',
      columns: ['pm2_5'],
      models: undefined,
      notice: `pm2_5 ${UNSERVED}. Drop it, or ${ELSEWHERE}`,
    },
    {
      sent: 'one model',
      columns: ['pm2_5', 'wave_height'],
      models: ['gfs_hrrr'],
      notice: `pm2_5, wave_height returned no data — Open-Meteo reported the unit as "undefined", which means the endpoint parsed those names but serves no data for them, or the selected model (gfs_hrrr) does not serve them. Drop them, read them from another model, or request them from the tool that serves that kind of variable: ${SERVED_BY}`,
    },
    {
      sent: 'one model named twice, whose current column is plain',
      columns: ['wave_height'],
      models: ['gfs_seamless', 'gfs_seamless'],
      notice: `wave_height ${UNSERVED}, or the selected model (gfs_seamless) does not serve it. Drop it, read it from another model, or ${ELSEWHERE}`,
    },
    {
      sent: 'two models, one left in the response',
      columns: ['pm2_5'],
      models: ['icon_d2', 'gfs_seamless'],
      notice: `pm2_5 ${UNSERVED}, or the one model left in the response (one of icon_d2, gfs_seamless) does not serve it. Drop it, read it from another model, or ${ELSEWHERE}`,
    },
    {
      sent: 'two models, a suffixed column beside a plain one',
      columns: ['lightning_potential_gfs_hrrr', 'pm2_5'],
      models: ['gfs_hrrr', 'icon_seamless'],
      notice: `lightning_potential_gfs_hrrr returned no data — Open-Meteo reported the unit as "undefined", which on a model-suffixed column means that model does not serve the variable: gfs_hrrr does not serve lightning_potential. Read it from a model that serves it. pm2_5 ${UNSERVED}, or the one model left in the response (one of gfs_hrrr, icon_seamless) does not serve it. Drop it, read it from another model, or ${ELSEWHERE}`,
    },
    {
      sent: 'two models, only suffixed columns',
      columns: ['lightning_potential_gfs_hrrr'],
      models: ['gfs_hrrr', 'icon_seamless'],
      notice:
        'lightning_potential_gfs_hrrr returned no data — Open-Meteo reported the unit as "undefined", which on a model-suffixed column means that model does not serve the variable: gfs_hrrr does not serve lightning_potential. Read it from a model that serves it.',
    },
  ])(
    'names what the unit means and where to read the name, with $sent',
    ({ columns, models, notice }) => {
      const variables = ['lightning_potential', 'pm2_5', 'wave_height'];
      expect(describeUnservedColumns(columns, { models, variables }, wording)).toBe(notice);
    },
  );

  it('says nothing when no column came back with the unit "undefined"', () => {
    expect(
      describeUnservedColumns([], { models: undefined, variables: [] }, wording),
    ).toBeUndefined();
  });
});

describe('model attribution running time (#104)', () => {
  /** Generous CPU ceiling per character of model and variable names, held at every size. */
  const CPU_MICROS_PER_CHAR = 1;
  const BASE = 5_000;
  const LARGEST = 320_000;

  interface Attribution {
    readonly block: ColumnarBlock;
    readonly columns: readonly string[];
    readonly selection: { models: string[]; variables: string[] };
  }

  /** Caller-typed models and variables, and the suffixed columns a response would carry for them. */
  const attribution = (models: string[], variables: string[]): Attribution => {
    const columns = models.flatMap((model) => variables.map((v) => `${v}_${model}`));
    const block: ColumnarBlock = {
      time: ['2026-11-18T00:00', '2026-11-18T01:00'],
      // The first column carries values and the rest none, so an all-null gap is attributed.
      ...Object.fromEntries(columns.map((c, i) => [c, i === 0 ? [1, 2] : [null, null]])),
    };
    return { block, columns, selection: { models, variables } };
  };

  /** Shapes grown by doubling from 5k characters to 320k, the full 64× span. */
  const SHAPES: [string, (size: number) => Attribution][] = [
    [
      'one long model name',
      (size) => attribution(['x'.repeat(size), 'ecmwf_wam'], ['wave_height']),
    ],
    ['one long variable name', (size) => attribution(['ecmwf_wam', 'gwam'], ['v'.repeat(size)])],
    [
      'ten models sharing a long tail',
      (size) =>
        attribution(
          Array.from({ length: 10 }, (_, i) => `${i}${'_'.repeat(size / 10)}`),
          ['wave_height'],
        ),
    ],
    [
      'one long line ending in a break',
      (size) => attribution([`${'§1 x'.repeat(size / 4)}\ny`, 'best_match'], ['wave_height']),
    ],
    [
      'breaks throughout',
      (size) => attribution(['  \r\n'.repeat(size / 4), 'best_match'], ['wave_height']),
    ],
  ];

  /** Every reader of the selection a marine or forecast handler calls. */
  const attribute = ({ block, columns, selection }: Attribution) => {
    for (const column of columns) columnModel(column, selection);
    describeDroppedModels(selection, block);
    describeModelUnserved(columns, selection);
    findCoverageGaps('hourly', block, undefined, undefined, selection);
    // Beside a discontinued model every column is read twice more: for values, then for its nulls.
    const beside = { ...selection, models: [...selection.models, 'kma_gdps'] };
    describeNullValues({ hourly: block, utcOffsetSeconds: 0 }, beside);
    describeMoonlessRows({ daily: block, utc_offset_seconds: 0 }, selection.models);
  };

  it.each(SHAPES)(
    'stays linear on %s',
    (_shape, build) => {
      const timeAt = (size: number) => {
        const input = build(size);
        return cpuMicrosPerCall(() => attribute(input), Math.max(4, Math.ceil(400_000 / size)));
      };

      expect(timeAt(BASE)).toBeLessThan(BASE * CPU_MICROS_PER_CHAR);
      let ratio = 1;
      for (let size = BASE * 2; size <= LARGEST; size *= 2) {
        const base = timeAt(BASE);
        const atSize = timeAt(size);
        expect(atSize, `${size} characters`).toBeLessThan(size * CPU_MICROS_PER_CHAR);
        ratio = atSize / base;
      }

      // Linear growth over the 64× span is its own size; quadratic would be its square.
      expect(ratio).toBeLessThan(256);
    },
    0,
  );
});

describe('renderNotice', () => {
  /**
   * Notice text whose Markdown-active characters a bare `> ${notice}` would render as
   * syntax. Canvas IDs are 10 characters of [A-Za-z0-9_-]; variable and model names
   * are caller-typed and echoed back.
   */
  it.each([
    [
      'a canvas ID with edge underscores',
      'Staged 9 rows to table "spilled_ab" on canvas _a4RmGLw5_ — use it.',
    ],
    ['emphasis', 'x returned no data: *x* and _y_ and __z__.'],
    ['code and strikethrough', 'a `b` c ~~d~~ e'],
    ['a link and an image', 'see [a](https://x.io) and ![b](c)'],
    ['raw HTML and an autolink', 'x <b>bold</b> <https://x.io> <a@b.io>'],
    ['an entity and a numeric reference', 'AT&amp;T &copy; &#123;'],
    ['a table pipe', 'a | b | c'],
    ['backslashes', 'C:\\Users\\x\\ and a\\*b'],
    ['a heading marker', '# not a heading'],
    ['a list marker', '- not a list'],
    ['an ordered list marker', '1. not a list'],
    ['a nested quote marker', '> not a quote'],
    ['a trailing hash run', 'ends with #'],
    ['edge whitespace', '  padded  '],
    ['a line break', 'first line\nsecond line'],
    ['a blank line between paragraphs', 'first\n\n_second_'],
  ])('reads back exactly through a CommonMark parse: %s', (_case, notice) => {
    const rendered = renderNotice(notice);

    expect(renderedText(rendered)).toBe(notice);
    // A block quote, every line of it, so no part of the notice escapes the quote.
    for (const line of rendered.split('\n')) expect(line.startsWith('> ')).toBe(true);
  });

  it('leaves a notice with nothing Markdown-active as a plain quote', () => {
    const notice =
      'Partial daily coverage for temperature_2m_max: data runs 2026-08-01 to 2026-11-03, and 5 of 100 rows are null. ' +
      'Staged 9125 rows to table "spilled_hi44" on canvas cnv-a4RmGLw5 — use openmeteo_dataframe_describe.';
    expect(renderNotice(notice)).toBe(`> ${notice}`);
  });

  /** Thread CPU time per render of `text`, so the bound reads the escaper's own work. */
  const renderMicros = (text: string, calls: number): number =>
    cpuMicrosPerCall(() => renderNotice(text), calls);

  /** `unit` repeated to at least `chars` characters. */
  const repeatTo = (unit: string, chars: number) => unit.repeat(Math.ceil(chars / unit.length));

  /**
   * Grows each shape by doubling from 5k and checks the bound at every size before the
   * next, so a super-linear regression fails at the size where it appears.
   */
  it.each([
    // The digit run grows to 320k, the full 64× span; every other shape grows to 80k.
    ['a long digit run', (n: number) => `${'1'.repeat(n)}.`, 320_000],
    ['repeated openers with no closer', (n: number) => repeatTo('<a[*_`', n), 80_000],
    ['overlapping entity prefixes', (n: number) => repeatTo('&amp', n), 80_000],
    ['a whitespace run inside one line', (n: number) => `a${' '.repeat(n)}b`, 80_000],
    ['one long line ending in a break', (n: number) => `${repeatTo('§1 x', n)}\ny`, 80_000],
    ['breaks throughout', (n: number) => repeatTo('  \r\n', n), 80_000],
  ])('renders %s in time linear in its length', (_shape, make, largest) => {
    const base = 5_000;
    const baseMicros = renderMicros(make(base), 20);
    for (let size = base * 2; size <= largest; size *= 2) {
      const micros = renderMicros(make(size), size >= 80_000 ? 2 : 5);
      // Linear growth doubles per step; quadratic quadruples. 256 over the whole span
      // sits between 64× (linear) and 4096× (quadratic).
      expect(micros / baseMicros).toBeLessThan(256 * (size / (base * 64)));
      // An absolute ceiling, in thread CPU time: 200 ms for 320k characters.
      expect(micros).toBeLessThan(200_000 * (size / 320_000) + 20_000);
    }
  });
});

describe('byEnsembleVariable (#98)', () => {
  it.each([
    ['temperature_2m_member01', 'temperature_2m'],
    ['temperature_2m', 'temperature_2m'],
    ['temperature_2m_member01_ncep_gefs025', 'temperature_2m_ncep_gefs025'],
    ['temperature_2m_ncep_gefs025', 'temperature_2m_ncep_gefs025'],
    [
      'soil_moisture_0_to_1cm_member30_ecmwf_ifs025_ensemble',
      'soil_moisture_0_to_1cm_ecmwf_ifs025_ensemble',
    ],
  ])('groups %s under %s', (column, group) => {
    expect(byEnsembleVariable(column)).toBe(group);
  });

  /** Thread CPU microseconds per grouping of `column`, so the bound reads the regex's own work. */
  const groupMicros = (column: string, calls: number): number =>
    cpuMicrosPerCall(() => byEnsembleVariable(column), calls);

  /** `unit` repeated to at least `chars` characters. */
  const repeatTo = (unit: string, chars: number) => unit.repeat(Math.ceil(chars / unit.length));

  /**
   * Grows each shape by doubling from 5k to 320k, the full 64× span, re-timing the 5k
   * baseline beside every size so a slow stretch of the run cannot pass for growth.
   */
  it.each([
    ['member tokens with no boundary after them', (n: number) => repeatTo('_member1x', n)],
    ['a long digit run after one member token', (n: number) => `_member${'1'.repeat(n)}x`],
    ['one long line ending in a break', (n: number) => `${repeatTo('_member1x', n)}\n`],
    ['breaks throughout', (n: number) => repeatTo('_member1\n', n)],
  ])(
    'stays linear on %s',
    (_shape, make) => {
      const base = 5_000;
      for (let size = base * 2; size <= base * 64; size *= 2) {
        const baseMicros = groupMicros(make(base), 20);
        const micros = groupMicros(make(size), size >= 80_000 ? 2 : 5);
        // Linear growth doubles per step; quadratic quadruples. 256 over the whole span
        // sits between 64× (linear) and 4096× (quadratic).
        expect(micros / baseMicros, `${size} characters`).toBeLessThan(256 * (size / (base * 64)));
      }
    },
    0,
  );
});

describe('describeHistoricalForecastRows (#113)', () => {
  const ANSWERED_AT = new Date('2026-12-15T05:41:00Z');

  it('returns undefined when answeredAt is absent or invalid (no Date.now fallback)', () => {
    const daily: ColumnarBlock = {
      time: ['2099-01-01'],
      temperature_2m_max: [15],
    };
    expect(
      describeHistoricalForecastRows({
        answeredAt: undefined,
        utcOffsetSeconds: 0,
        daily,
        dailyUnits: { time: 'iso8601', temperature_2m_max: '°C' },
      }),
    ).toBeUndefined();
    expect(
      describeHistoricalForecastRows({
        answeredAt: new Date('invalid'),
        utcOffsetSeconds: 0,
        daily,
        dailyUnits: { time: 'iso8601', temperature_2m_max: '°C' },
      }),
    ).toBeUndefined();
  });

  it('handles negative offset (Seattle UTC-8): distinguishes in-progress local today vs not-yet-started tomorrow and hourly rows after answeredAt', () => {
    // At 2026-12-15T05:41Z, Seattle (-08:00) is 2026-12-14 21:41 PST.
    const notice = describeHistoricalForecastRows({
      answeredAt: ANSWERED_AT,
      utcOffsetSeconds: -28800,
      hourly: {
        time: [
          '2026-12-14T21:00-08:00', // 05:00Z — past
          '2026-12-14T22:00-08:00', // 06:00Z — forecast
          '2026-12-15T23:00-08:00', // next day 07:00Z — forecast
        ],
        temperature_2m: [10.9, 10.3, 6.0],
      },
      hourlyUnits: { time: 'iso8601', temperature_2m: '°C' },
      daily: {
        time: ['2026-12-13', '2026-12-14', '2026-12-15'],
        temperature_2m_max: [9.1, 12.0, 9.4],
      },
      dailyUnits: { time: 'iso8601', temperature_2m_max: '°C' },
    });

    expect(notice).toBe(
      'This archive response includes forecast data (Open-Meteo answered at 2026-12-15T05:41:00Z): ' +
        '2 hourly rows (2026-12-14T22:00-08:00 to 2026-12-15T23:00-08:00, after response time); ' +
        'daily row 2026-12-14 (local day still in progress — incomplete, mixes forecast hours); ' +
        'daily row 2026-12-15 (local day not yet started — entirely forecast).',
    );
  });

  it('handles zero offset (GMT): treats exact answeredAt hourly row as past and strictly later rows as forecast', () => {
    const exact = new Date('2026-12-15T06:00:00Z');
    const pastOnly = describeHistoricalForecastRows({
      answeredAt: exact,
      utcOffsetSeconds: 0,
      hourly: {
        time: ['2026-12-15T05:00+00:00', '2026-12-15T06:00+00:00'],
        temperature_2m: [8.1, 8.2],
      },
      hourlyUnits: { time: 'iso8601', temperature_2m: '°C' },
    });
    expect(pastOnly).toBeUndefined();

    const oneAfter = describeHistoricalForecastRows({
      answeredAt: exact,
      utcOffsetSeconds: 0,
      hourly: {
        time: ['2026-12-15T06:00+00:00', '2026-12-15T07:00+00:00'],
        temperature_2m: [8.2, 8.5],
      },
      hourlyUnits: { time: 'iso8601', temperature_2m: '°C' },
      daily: { time: ['2026-12-14', '2026-12-15'], temperature_2m_max: [10.0, 11.2] },
      dailyUnits: { time: 'iso8601', temperature_2m_max: '°C' },
    });
    expect(oneAfter).toBe(
      'This archive response includes forecast data (Open-Meteo answered at 2026-12-15T06:00:00Z): ' +
        'hourly row 2026-12-15T07:00+00:00 (after response time); ' +
        'daily row 2026-12-15 (local day still in progress — incomplete, mixes forecast hours).',
    );
  });

  it('handles positive offset (Tokyo UTC+9): flags in-progress daytime and stays quiet once Tokyo passes local midnight', () => {
    // At 2026-12-15T05:41Z, Tokyo (+09:00) is 2026-12-15 14:41 JST (local today is 2026-12-15).
    const daytime = describeHistoricalForecastRows({
      answeredAt: ANSWERED_AT,
      utcOffsetSeconds: 32400,
      hourly: {
        time: ['2026-12-15T14:00+09:00', '2026-12-15T15:00+09:00', '2026-12-15T23:00+09:00'],
        temperature_2m: [8.4, 8.1, 6.0],
      },
      hourlyUnits: { time: 'iso8601', temperature_2m: '°C' },
      daily: { time: ['2026-12-14', '2026-12-15'], temperature_2m_max: [9.9, 8.4] },
      dailyUnits: { time: 'iso8601', temperature_2m_max: '°C' },
    });
    expect(daytime).toContain('2 hourly rows (2026-12-15T15:00+09:00 to 2026-12-15T23:00+09:00');
    expect(daytime).toContain('daily row 2026-12-15 (local day still in progress');
    expect(daytime).not.toContain('not yet started');

    // At 2026-12-15T18:00Z, Tokyo (+09:00) is 2026-12-16 03:00 JST, so 2026-12-15 is wholly past!
    const pastMidnight = describeHistoricalForecastRows({
      answeredAt: new Date('2026-12-15T18:00:00Z'),
      utcOffsetSeconds: 32400,
      hourly: {
        time: ['2026-12-15T22:00+09:00', '2026-12-15T23:00+09:00'],
        temperature_2m: [6.4, 6.0],
      },
      hourlyUnits: { time: 'iso8601', temperature_2m: '°C' },
      daily: { time: ['2026-12-14', '2026-12-15'], temperature_2m_max: [9.9, 8.4] },
      dailyUnits: { time: 'iso8601', temperature_2m_max: '°C' },
    });
    expect(pastMidnight).toBeUndefined();
  });

  it('ignores astronomical columns (plain and model-suffixed) and "undefined"-unit columns on lagging models', () => {
    const notice = describeHistoricalForecastRows({
      answeredAt: ANSWERED_AT,
      utcOffsetSeconds: -28800,
      hourly: {
        time: ['2026-12-15T12:00-08:00'],
        temperature_2m_era5: [null],
        is_day: [1],
        is_day_era5: [1],
        uv_index: [null],
      },
      hourlyUnits: {
        time: 'iso8601',
        temperature_2m_era5: '°C',
        is_day: '',
        is_day_era5: '',
        uv_index: 'undefined',
      },
      daily: {
        time: ['2026-12-13', '2026-12-14', '2026-12-15'],
        temperature_2m_max_era5: [null, null, null],
        sunrise_era5: [
          '2026-12-13T07:48-08:00',
          '2026-12-14T07:49-08:00',
          '2026-12-15T07:50-08:00',
        ],
        sunset_era5: ['2026-12-13T16:17-08:00', '2026-12-14T16:18-08:00', '2026-12-15T16:18-08:00'],
        daylight_duration_era5: [30557, 30517, 30482],
      },
      dailyUnits: {
        time: 'iso8601',
        temperature_2m_max_era5: '°C',
        sunrise_era5: 'iso8601',
        sunset_era5: 'iso8601',
        daylight_duration_era5: 's',
      },
    });
    expect(notice).toBeUndefined();
  });

  it.each([
    ['is_day', 'hourly', 1],
    ['terrestrial_radiation', 'hourly', 395.2],
    ['terrestrial_radiation_instant', 'hourly', 412.6],
    ['sunrise', 'daily', '2026-12-15T07:50-08:00'],
    ['sunset', 'daily', '2026-12-15T16:18-08:00'],
    ['daylight_duration', 'daily', 30482],
    ['moonrise', 'daily', '2026-12-15T11:30-08:00'],
    ['moonset', 'daily', '2026-12-15T22:41-08:00'],
    ['moon_phase', 'daily', 0.21],
  ] as const)(
    'reads %s as computed, not forecast, alone and model-suffixed (#138)',
    (name, cadence, value) => {
      for (const column of [name, `${name}_era5`]) {
        const time = [cadence === 'hourly' ? '2026-12-15T12:00-08:00' : '2026-12-15'];
        const units = { time: 'iso8601', [column]: '', temperature_2m_era5: '°C' };
        const lagging = { time, [column]: [value], temperature_2m_era5: [null] };
        const answered = { time, [column]: [value], temperature_2m_era5: [7.4] };
        const describeRows = (block: ColumnarBlock) =>
          describeHistoricalForecastRows({
            answeredAt: ANSWERED_AT,
            utcOffsetSeconds: -28800,
            ...(cadence === 'hourly'
              ? { hourly: block, hourlyUnits: units }
              : { daily: block, dailyUnits: units }),
          });

        expect(describeRows(lagging)).toBeUndefined();
        expect(describeRows(answered)).toContain('This archive response includes forecast data');
      }
    },
  );

  it.each(['shortwave_radiation', 'shortwave_radiation_clear_sky'])(
    'still counts %s as weather data (#138)',
    (column) => {
      expect(
        describeHistoricalForecastRows({
          answeredAt: ANSWERED_AT,
          utcOffsetSeconds: -28800,
          hourly: { time: ['2026-12-15T12:00-08:00'], [column]: [181] },
          hourlyUnits: { time: 'iso8601', [column]: 'W/m²' },
        }),
      ).toContain('hourly row 2026-12-15T12:00-08:00 (after response time)');
    },
  );

  it('does not ignore cloud-dependent sunshine_duration and reports multi-day future ranges cleanly', () => {
    const notice = describeHistoricalForecastRows({
      answeredAt: ANSWERED_AT,
      utcOffsetSeconds: -28800,
      daily: {
        time: ['2026-12-15', '2026-12-16'],
        sunshine_duration: [12000, 14000],
      },
      dailyUnits: { time: 'iso8601', sunshine_duration: 's' },
    });
    expect(notice).toBe(
      'This archive response includes forecast data (Open-Meteo answered at 2026-12-15T05:41:00Z): ' +
        'daily rows 2026-12-15 to 2026-12-16 (local days not yet started — entirely forecast).',
    );
  });

  it('stays quiet for strictly historical ranges', () => {
    const notice = describeHistoricalForecastRows({
      answeredAt: ANSWERED_AT,
      utcOffsetSeconds: -28800,
      hourly: {
        time: ['2024-07-01T12:00-07:00', '2024-07-01T13:00-07:00'],
        temperature_2m: [22.1, 23.4],
      },
      hourlyUnits: { time: 'iso8601', temperature_2m: '°C' },
      daily: { time: ['2024-07-01'], temperature_2m_max: [25.0] },
      dailyUnits: { time: 'iso8601', temperature_2m_max: '°C' },
    });
    expect(notice).toBeUndefined();
  });
});

describe('Previous Runs lead-column all-null notices (#130)', () => {
  const day = hourlyTimes(24, '2023-12-01T00:00');
  const allNull = day.map(() => null);
  const values = day.map((_, i) => 10 + i * 0.1);

  it('attributes an all-null lead column without models to horizon, archive start (Jan 2024), or 0–7 lead range — not location', () => {
    const gaps = findCoverageGaps(
      'hourly',
      { time: day, temperature_2m_previous_day7: allNull },
      { time: 'iso8601', temperature_2m_previous_day7: '°C' },
    );
    const notice = describeCoverageGaps(gaps);

    expect(notice).toContain('No hourly data for temperature_2m_previous_day7');
    expect(notice).toContain('forecast horizon');
    expect(notice).toContain('January 2024');
    expect(notice).toContain('0–7');
    expect(notice).not.toContain('this location');
  });

  it('attributes an all-null out-of-range lead (_previous_day8) under a real unit to lead limits rather than location', () => {
    // Live capture: issue-130/captures/03-previous-day8.txt
    const gaps = findCoverageGaps(
      'hourly',
      { time: day, temperature_2m_previous_day8: allNull },
      { time: 'iso8601', temperature_2m_previous_day8: '°C' },
      undefined,
      {
        defaultModel: 'best_match',
        models: ['ecmwf_ifs025'],
        variables: ['temperature_2m_previous_day8'],
      },
    );
    const notice = describeCoverageGaps(gaps);

    expect(notice).toContain('temperature_2m_previous_day8');
    expect(notice).toContain('0–7');
    expect(notice).toContain('January 2024');
    expect(notice).not.toContain('this location');
    expect(notice).toContain('Try another model, or omit models to use the default.');
  });

  it('attributes multi-model <var>_previous_dayN_<model> columns cleanly and points to a serving model when one answered', () => {
    const selection = {
      defaultModel: 'best_match',
      models: ['ecmwf_ifs025', 'ncep_gfs_seamless'],
      variables: ['temperature_2m', 'temperature_2m_previous_day7'],
    };
    expect(columnModel('temperature_2m_previous_day7_ecmwf_ifs025', selection)).toBe(
      'ecmwf_ifs025',
    );
    expect(columnModel('temperature_2m_previous_day7_ncep_gfs_seamless', selection)).toBe(
      'ncep_gfs_seamless',
    );

    const gaps = findCoverageGaps(
      'hourly',
      {
        time: day,
        temperature_2m_ecmwf_ifs025: values,
        temperature_2m_ncep_gfs_seamless: values,
        temperature_2m_previous_day7_ecmwf_ifs025: allNull,
        temperature_2m_previous_day7_ncep_gfs_seamless: values,
      },
      {
        time: 'iso8601',
        temperature_2m_ecmwf_ifs025: '°C',
        temperature_2m_ncep_gfs_seamless: '°C',
        temperature_2m_previous_day7_ecmwf_ifs025: '°C',
        temperature_2m_previous_day7_ncep_gfs_seamless: '°C',
      },
      undefined,
      selection,
    );
    expect(describeCoverageGaps(gaps)).toBe(
      'ecmwf_ifs025 returned no hourly data for temperature_2m_previous_day7_ecmwf_ifs025 — all 24 values are null, while ncep_gfs_seamless returned values for the same variable. Read it from ncep_gfs_seamless.',
    );
  });

  it('uses lead-specific wording when no selected model served a multi-model lead column', () => {
    const selection = {
      defaultModel: 'best_match',
      models: ['ecmwf_ifs025', 'ncep_gfs_seamless'],
      variables: ['temperature_2m_previous_day7'],
    };
    const gaps = findCoverageGaps(
      'hourly',
      {
        time: day,
        temperature_2m_previous_day7_ecmwf_ifs025: allNull,
        temperature_2m_previous_day7_ncep_gfs_seamless: allNull,
      },
      {
        time: 'iso8601',
        temperature_2m_previous_day7_ecmwf_ifs025: '°C',
        temperature_2m_previous_day7_ncep_gfs_seamless: '°C',
      },
      undefined,
      selection,
    );
    const notice = describeCoverageGaps(gaps);

    expect(notice).toContain('temperature_2m_previous_day7_ecmwf_ifs025');
    expect(notice).toContain('temperature_2m_previous_day7_ncep_gfs_seamless');
    expect(notice).toContain('forecast horizon');
    expect(notice).toContain('January 2024');
    expect(notice).toContain('0–7');
    expect(notice).not.toContain('this location');
  });

  it('keeps lead and non-lead all-null columns in separate sentences with their respective wording', () => {
    const gaps = findCoverageGaps(
      'hourly',
      {
        time: day,
        lightning_potential: allNull,
        temperature_2m_previous_day7: allNull,
      },
      {
        time: 'iso8601',
        lightning_potential: 'J/kg',
        temperature_2m_previous_day7: '°C',
      },
    );
    expect(gaps).toHaveLength(2);
    const notice = describeCoverageGaps(gaps) ?? '';

    const sentences = notice.split(/(?<=\.) /);
    expect(sentences).toHaveLength(2);
    const nonLead = sentences.find((s) => s.includes('lightning_potential')) ?? '';
    const lead = sentences.find((s) => s.includes('temperature_2m_previous_day7')) ?? '';
    expect(nonLead).toContain('this location or the requested window');
    expect(nonLead).not.toContain('temperature_2m_previous_day7');
    expect(lead).toContain('forecast horizon');
    expect(lead).toContain('January 2024');
    expect(lead).not.toContain('this location');
    expect(lead).not.toContain('lightning_potential');
  });

  it('gives lead-suffixed current gaps lead wording without blaming location, while keeping non-lead current gaps unchanged', () => {
    const leadOnly = describeCurrentGaps(['temperature_2m_previous_day7']);
    expect(leadOnly).toContain('temperature_2m_previous_day7');
    expect(leadOnly).toContain('forecast horizon');
    expect(leadOnly).toContain('0–7');
    expect(leadOnly).not.toContain('this location');

    const mixed = describeCurrentGaps(['alder_pollen', 'temperature_2m_previous_day7']) ?? '';
    expect(mixed).toContain('alder_pollen');
    expect(mixed).toContain('no coverage at this location and time');
    expect(mixed).toContain('temperature_2m_previous_day7');
    expect(mixed).toContain('forecast horizon');
  });

  it.each<[string, (size: number) => string]>([
    ['single-line with trailing newline', (size) => `${'x_previous_day'.repeat(size / 14)}\n`],
    ['repeated newlines', (size) => '_previous_day\n'.repeat(size / 14)],
    ['long trailing digits', (size) => `temp_previous_day${'9'.repeat(size)}`],
  ])(
    'keeps lead-suffix gap scanning linear on %s (5k → 320k)',
    (_label, makeName) => {
      const CPU_MICROS_PER_CHAR = 1;
      const BASE = 5_000;
      const LARGEST = 320_000;
      const timeAt = (size: number) => {
        const col = makeName(size);
        const block: ColumnarBlock = { time: ['2024-03-10T00:00'], [col]: [null] };
        const units = { time: 'iso8601', [col]: '°C' };
        return cpuMicrosPerCall(
          () => findCoverageGaps('hourly', block, units),
          Math.max(4, Math.ceil(400_000 / size)),
        );
      };

      expect(timeAt(BASE)).toBeLessThan(BASE * CPU_MICROS_PER_CHAR);
      let ratio = 1;
      for (let size = BASE * 2; size <= LARGEST; size *= 2) {
        const base = timeAt(BASE);
        const atSize = timeAt(size);
        expect(atSize, `${size} characters`).toBeLessThan(size * CPU_MICROS_PER_CHAR);
        ratio = atSize / base;
      }
      expect(ratio).toBeLessThan(256);
    },
    0,
  );
});

describe('forecast ensemble-mean redirect (#156)', () => {
  const day = hourlyTimes(24, '2026-12-29T00:00');
  const allNull = day.map(() => null);
  const values = day.map((_, i) => 9.6 - i * 0.1);

  const forecastSelection = (models: string[], variables = ['temperature_2m']): ModelSelection => ({
    defaultModel: 'best_match',
    ensembleMeanRedirect: true,
    models,
    variables,
  });

  it.each([
    ['google_weathernext3_ensemble_mean', true],
    ['ecmwf_ifs025_ensemble_mean', true],
    ['ecmwf_aifs025_ensemble_mean', true],
    ['ncep_gefs025_ensemble_mean', true],
    ['dwd_icon_eps_ensemble_mean_seamless', true],
    ['ncep_gefs05_ensemble_mean', true],
    ['dwd_icon_eu_eps_ensemble_mean', true],
    ['dwd_icon_d2_eps_ensemble_mean', true],
    ['google_weathernext2_ensemble_mean', true],
    ['ncep_hgefs025_ensemble_mean', false],
    ['ncep_aigefs025_ensemble_mean', false],
    ['ecmwf_ifs025', false],
    ['ecmwf_ifs025_ensemble', false],
    ['best_match', false],
    ['_ensemble_mean', false],
    ['_ensemble_mean_seamless', false],
  ])('classifies %s as ensemble-only mean = %s', (model, expected) => {
    expect(isEnsembleOnlyMeanModel(model)).toBe(expected);
  });

  it.each([
    'google_weathernext3_ensemble_mean',
    'ecmwf_ifs025_ensemble_mean',
    'ecmwf_aifs025_ensemble_mean',
    'ncep_gefs025_ensemble_mean',
    'dwd_icon_eps_ensemble_mean_seamless',
    'ncep_gefs05_ensemble_mean',
    'dwd_icon_eu_eps_ensemble_mean',
    'dwd_icon_d2_eps_ensemble_mean',
    'google_weathernext2_ensemble_mean',
  ])('redirects single-model all-null %s on forecast to openmeteo_get_ensemble', (model) => {
    const notice = describeNullValues(
      {
        hourly: { time: day, temperature_2m: allNull },
        hourlyUnits: { time: 'iso8601', temperature_2m: '°C' },
        utcOffsetSeconds: 0,
      },
      forecastSelection([model]),
    );

    expect(notice).toBe(
      `No hourly data for temperature_2m anywhere in the requested window — all 24 values are null even though the units are real, because ${model} is an ensemble mean model served by Open-Meteo’s Ensemble API rather than the Forecast API. Request it from openmeteo_get_ensemble instead, or try a deterministic forecast model.`,
    );
  });

  it('merges multiple ensemble-only mean models into one redirect sentence (forecast-5-mean-models.json)', () => {
    const models = [
      'google_weathernext3_ensemble_mean',
      'ecmwf_ifs025_ensemble_mean',
      'ecmwf_aifs025_ensemble_mean',
      'ncep_gefs025_ensemble_mean',
      'dwd_icon_eps_ensemble_mean_seamless',
    ];
    const hourly: ColumnarBlock = {
      time: day,
      ...Object.fromEntries(models.map((m) => [`temperature_2m_${m}`, allNull])),
    };
    const hourlyUnits = {
      time: 'iso8601',
      ...Object.fromEntries(models.map((m) => [`temperature_2m_${m}`, '°C'])),
    };

    const notice = describeNullValues(
      { hourly, hourlyUnits, utcOffsetSeconds: 0 },
      forecastSelection(models),
    );

    expect(notice).toContain('are ensemble mean models served by Open-Meteo’s Ensemble API');
    expect(notice).toContain('Request them from openmeteo_get_ensemble instead');
    expect(notice).not.toContain('this location');
  });

  it('keeps ensemble-only mean redirect separate from a non-mean all-null model in the same request', () => {
    const models = ['ecmwf_ifs025', 'google_weathernext3_ensemble_mean'];
    const notice = describeNullValues(
      {
        hourly: {
          time: day,
          grass_pollen_ecmwf_ifs025: allNull,
          grass_pollen_google_weathernext3_ensemble_mean: allNull,
        },
        hourlyUnits: {
          time: 'iso8601',
          grass_pollen_ecmwf_ifs025: 'grains/m³',
          grass_pollen_google_weathernext3_ensemble_mean: 'grains/m³',
        },
        utcOffsetSeconds: 0,
      },
      forecastSelection(models, ['grass_pollen']),
    );

    expect(notice).toContain(
      'No hourly data for grass_pollen_ecmwf_ifs025 anywhere in the requested window — all 24 values are null even though the units are real, so this location or the requested window falls outside this dataset’s coverage, or ecmwf_ifs025 does not carry it. Try another model, or omit models to use the default.',
    );
    expect(notice).toContain(
      'No hourly data for grass_pollen_google_weathernext3_ensemble_mean anywhere in the requested window — all 24 values are null even though the units are real, because google_weathernext3_ensemble_mean is an ensemble mean model served by Open-Meteo’s Ensemble API rather than the Forecast API. Request it from openmeteo_get_ensemble instead, or try a deterministic forecast model.',
    );
  });

  it('redirects all-null mean models beside a serving deterministic model while keeping standard wording for non-mean models', () => {
    // Live shape: issue-156/captures/forecast-mixed-det-mean.json + non-mean empty sibling
    const models = ['ecmwf_ifs025', 'google_weathernext3_ensemble_mean', 'dwd_icon_seamless'];
    const notice = describeNullValues(
      {
        hourly: {
          time: day,
          temperature_2m_ecmwf_ifs025: values,
          temperature_2m_google_weathernext3_ensemble_mean: allNull,
          temperature_2m_dwd_icon_seamless: allNull,
        },
        hourlyUnits: {
          time: 'iso8601',
          temperature_2m_ecmwf_ifs025: '°C',
          temperature_2m_google_weathernext3_ensemble_mean: '°C',
          temperature_2m_dwd_icon_seamless: '°C',
        },
        utcOffsetSeconds: 0,
      },
      forecastSelection(models),
    );

    expect(notice).toContain(
      'google_weathernext3_ensemble_mean returned no hourly data for temperature_2m_google_weathernext3_ensemble_mean — all 24 values are null, while ecmwf_ifs025 returned values for the same variable. google_weathernext3_ensemble_mean is an ensemble mean model served by Open-Meteo’s Ensemble API rather than the Forecast API: request it from openmeteo_get_ensemble or read it from ecmwf_ifs025.',
    );
    expect(notice).toContain(
      'dwd_icon_seamless returned no hourly data for temperature_2m_dwd_icon_seamless — all 24 values are null, while ecmwf_ifs025 returned values for the same variable. Read it from ecmwf_ifs025.',
    );
  });

  it('redirects current_variables-only nulls on an ensemble-only mean model to openmeteo_get_ensemble', () => {
    // Live shape: issue-156/captures/forecast-weathernext3-single.json (current block)
    const notice = describeNullValues(
      {
        current: { time: '2026-12-29T14:00', interval: 900, temperature_2m: null },
        currentUnits: { time: 'iso8601', interval: 'seconds', temperature_2m: '°C' },
        utcOffsetSeconds: 0,
      },
      forecastSelection(['google_weathernext3_ensemble_mean'], []),
    );

    expect(notice).toBe(
      'No current value for temperature_2m — the value is null even though the unit is real, because google_weathernext3_ensemble_mean is an ensemble mean model served by Open-Meteo’s Ensemble API rather than the Forecast API. Request it from openmeteo_get_ensemble using hourly_variables or daily_variables instead (openmeteo_get_ensemble has no current_variables), or try a deterministic forecast model.',
    );
    expect(notice).not.toContain('no coverage at this location');
  });

  it('agrees in number for multiple null current variables on an ensemble-only mean model', () => {
    const text = describeCurrentGaps(
      ['temperature_2m', 'wind_speed_10m'],
      forecastSelection(['dwd_icon_eps_ensemble_mean_seamless'], []),
    );

    expect(text).toContain('No current value for temperature_2m, wind_speed_10m');
    expect(text).toContain('the values are null even though the units are real');
    expect(text).toContain('openmeteo_get_ensemble using hourly_variables or daily_variables');
  });

  it.each(['ncep_hgefs025_ensemble_mean', 'ncep_aigefs025_ensemble_mean'])(
    'never redirects forecast-served %s even when mocked all-null across single, mixed, and current paths',
    (model) => {
      const single = describeNullValues(
        {
          hourly: { time: day, temperature_2m: allNull },
          hourlyUnits: { time: 'iso8601', temperature_2m: '°C' },
          utcOffsetSeconds: 0,
        },
        forecastSelection([model]),
      );
      expect(single).not.toContain('openmeteo_get_ensemble');
      expect(single).toContain('Try another model, or omit models to use the default.');

      const mixed = describeNullValues(
        {
          hourly: {
            time: day,
            temperature_2m_ecmwf_ifs025: values,
            [`temperature_2m_${model}`]: allNull,
          },
          hourlyUnits: {
            time: 'iso8601',
            temperature_2m_ecmwf_ifs025: '°C',
            [`temperature_2m_${model}`]: '°C',
          },
          utcOffsetSeconds: 0,
        },
        forecastSelection(['ecmwf_ifs025', model]),
      );
      expect(mixed).toBe(
        `${model} returned no hourly data for temperature_2m_${model} — all 24 values are null, while ecmwf_ifs025 returned values for the same variable. Read it from ecmwf_ifs025.`,
      );

      const currentOnly = describeNullValues(
        {
          current: { time: '2026-12-29T14:00', interval: 900, temperature_2m: null },
          currentUnits: { time: 'iso8601', interval: 'seconds', temperature_2m: '°C' },
          utcOffsetSeconds: 0,
        },
        forecastSelection([model], []),
      );
      expect(currentOnly).not.toContain('openmeteo_get_ensemble');
      expect(currentOnly).toContain('no coverage at this location and time');
    },
  );

  it('never emits the redirect when ensembleMeanRedirect is not set (e.g. openmeteo_get_ensemble)', () => {
    const selection: ModelSelection = {
      defaultModel: 'ecmwf_ifs025_ensemble',
      models: ['google_weathernext3_ensemble_mean'],
      variables: ['temperature_2m'],
    };
    const hourlyNotice = describeNullValues(
      {
        hourly: { time: day, temperature_2m: allNull },
        hourlyUnits: { time: 'iso8601', temperature_2m: '°C' },
        utcOffsetSeconds: 0,
      },
      selection,
    );
    expect(hourlyNotice).not.toContain('openmeteo_get_ensemble');

    const currentNotice = describeNullValues(
      {
        current: { time: '2026-12-29T14:00', interval: 900, temperature_2m: null },
        currentUnits: { time: 'iso8601', interval: 'seconds', temperature_2m: '°C' },
        utcOffsetSeconds: 0,
      },
      selection,
    );
    expect(currentNotice).not.toContain('openmeteo_get_ensemble');
  });

  it('keeps standard partial-coverage wording if an ensemble-only mean model has partial nulls', () => {
    const partial = day.map((_, i) => (i < 12 ? 9.5 : null));
    const notice = describeNullValues(
      {
        hourly: { time: day, temperature_2m: partial },
        hourlyUnits: { time: 'iso8601', temperature_2m: '°C' },
        utcOffsetSeconds: 0,
      },
      forecastSelection(['google_weathernext3_ensemble_mean']),
    );

    expect(notice).toContain('Partial hourly coverage for temperature_2m');
    expect(notice).not.toContain('openmeteo_get_ensemble');
  });

  it('uses 15-minute prose across coverage gaps, discontinued models, and ensemble-mean redirects (#155 + #156)', () => {
    const m15 = Array.from({ length: 16 }, (_, i) => {
      const h = String(Math.floor(i / 4)).padStart(2, '0');
      const m = String((i % 4) * 15).padStart(2, '0');
      return `2026-12-29T${h}:${m}+00:00`;
    });

    // Partial 15-minute coverage
    const partial = describeNullValues(
      {
        minutely_15: {
          time: m15,
          precipitation: m15.map((_, i) => (i < 8 ? 0.1 : null)),
        },
        minutely15Units: { time: 'iso8601', precipitation: 'mm' },
        utcOffsetSeconds: 0,
      },
      {
        defaultModel: 'best_match',
        ensembleMeanRedirect: true,
        models: undefined,
        variables: ['precipitation'],
      },
    );
    expect(partial).toBe(
      `Partial 15-minute coverage for precipitation: data runs ${m15[0]} to ${m15[7]}, and 8 of 16 rows are null.`,
    );

    // All-null 15-minute on an ensemble-only mean model redirects to openmeteo_get_ensemble
    const ensembleRedirect = describeNullValues(
      {
        minutely_15: { time: m15, precipitation: m15.map(() => null) },
        minutely15Units: { time: 'iso8601', precipitation: 'mm' },
        utcOffsetSeconds: 0,
      },
      forecastSelection(['google_weathernext3_ensemble_mean'], ['precipitation']),
    );
    expect(ensembleRedirect).toBe(
      'No 15-minute data for precipitation anywhere in the requested window — all 16 values are null even though the units are real, because google_weathernext3_ensemble_mean is an ensemble mean model served by Open-Meteo’s Ensemble API rather than the Forecast API. Request it from openmeteo_get_ensemble instead, or try a deterministic forecast model.',
    );

    // Discontinued model on 15-minute
    const discontinued = describeNullValues(
      {
        minutely_15: { time: m15, precipitation: m15.map(() => null) },
        minutely15Units: { time: 'iso8601', precipitation: 'mm' },
        utcOffsetSeconds: 0,
      },
      forecastSelection(['kma_gdps'], ['precipitation']),
    );
    expect(discontinued).toBe(
      'No 15-minute data for precipitation: Open-Meteo lists kma_gdps as discontinued on 2026-03-31, so it has no current or forecast data. Try another model, or omit models to use the default.',
    );
  });
});

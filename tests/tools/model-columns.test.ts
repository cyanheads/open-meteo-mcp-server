/**
 * @fileoverview Tests for reading the requested model off a response column's name.
 * Fixtures mirror multi-model forecast, archive, and marine responses, whose Best Match
 * columns are each spelled differently.
 * @module tests/tools/model-columns.test
 */

import { describe, expect, it } from 'vitest';
import { columnModel, columnSource, suffixModel } from '@/mcp-server/tools/model-columns.js';

describe('columnModel (#80, #83)', () => {
  // `seamless` leads, so a bare suffix match would claim the `gfs_seamless` columns for it.
  const selection = {
    models: ['seamless', 'era5', 'era5_land', 'gfs_seamless'],
    variables: ['temperature_2m', 'temperature_2m_max'],
  };

  it('attributes a `<variable>_<model>` column to its requested model', () => {
    expect(columnModel('temperature_2m_era5', selection)).toBe('era5');
    expect(columnModel('temperature_2m_max_era5_land', selection)).toBe('era5_land');
  });

  it('keys on the exact variable–model pair, not a bare name suffix', () => {
    // `seamless` is a suffix of `gfs_seamless`, but `temperature_2m_gfs` is no requested variable.
    expect(columnModel('temperature_2m_gfs_seamless', selection)).toBe('gfs_seamless');
    expect(columnModel('temperature_2m_max_gfs_seamless', selection)).toBe('gfs_seamless');
    expect(columnModel('temperature_2m_seamless', selection)).toBe('seamless');
  });

  it('attributes nothing to a bare column, an unknown pair, or a single-model selection', () => {
    expect(columnModel('temperature_2m', selection)).toBeUndefined();
    expect(columnModel('wind_speed_10m_era5', selection)).toBeUndefined();
    expect(columnModel('temperature_2m_era5', { ...selection, models: ['era5'] })).toBeUndefined();
    expect(columnModel('temperature_2m_era5', { ...selection, models: undefined })).toBeUndefined();
  });

  it('attributes the archive’s _archive_best_match suffix to best_match (#90)', () => {
    // Live: beside another model the archive names Best Match's columns
    // `<variable>_archive_best_match`; the forecast endpoint uses `<variable>_best_match`.
    const archive = { models: ['best_match', 'era5'], variables: ['temperature_2m_max'] };
    expect(columnModel('temperature_2m_max_archive_best_match', archive)).toBe('best_match');
    expect(columnModel('temperature_2m_max_best_match', archive)).toBe('best_match');
    expect(columnModel('temperature_2m_max_era5', archive)).toBe('era5');
    expect(
      columnModel('temperature_2m_max_archive_best_match', {
        ...archive,
        models: ['era5', 'cerra'],
      }),
    ).toBeUndefined();
  });

  it('attributes the marine endpoint’s _marine_best_match suffix to best_match (#104)', () => {
    // Live: models=best_match,ecmwf_wam at 45, −30 names Best Match's columns
    // `wave_height_marine_best_match` and `wave_height_max_marine_best_match`.
    const marine = {
      models: ['best_match', 'ecmwf_wam'],
      variables: ['wave_height', 'wave_height_max'],
    };
    expect(columnModel('wave_height_marine_best_match', marine)).toBe('best_match');
    expect(columnModel('wave_height_max_marine_best_match', marine)).toBe('best_match');
    expect(columnModel('wave_height_ecmwf_wam', marine)).toBe('ecmwf_wam');
    expect(
      columnModel('wave_height_marine_best_match', { ...marine, models: ['ecmwf_wam', 'gwam'] }),
    ).toBeUndefined();
  });
});

describe('columnSource', () => {
  it('gives the variable beside the model', () => {
    const requested = {
      models: ['kma_gdps', 'ecmwf_ifs025'],
      variables: ['temperature_2m', 'temperature_2m_previous_day1'],
    };
    expect(columnSource('temperature_2m_previous_day1_kma_gdps', requested)).toEqual({
      model: 'kma_gdps',
      variable: 'temperature_2m_previous_day1',
    });
  });
});

describe('suffixModel', () => {
  it.each([
    ['_era5', ['era5', 'best_match'], 'era5'],
    ['_archive_best_match', ['era5', 'best_match'], 'best_match'],
    ['_unasked', ['era5'], 'unasked'],
    ['', ['era5'], ''],
    ['_era5', undefined, 'era5'],
  ])('reads %j against %j', (suffix, models, expected) => {
    expect(suffixModel(suffix, models)).toBe(expected);
  });
});

/**
 * @fileoverview Unit tests for daily `precipitation_hours` null-masking (#117).
 * Fixtures mirror live Open-Meteo captures across archive (`era5_land`, `era5`),
 * forecast (`ncep_hrrr_conus`), ensemble (`ncep_gefs025`, `ecmwf_ifs025_ensemble`),
 * and climate (`MRI_AGCM3_2_S`).
 * @module tests/tools/precip-hours.test
 */

import { describe, expect, it } from 'vitest';
import {
  maskPrecipitationHours,
  withPrecipitationSumForHours,
} from '@/mcp-server/tools/precip-hours.js';
import type { ColumnarBlock, UnitsMap } from '@/services/open-meteo/types.js';

describe('withPrecipitationSumForHours (#117)', () => {
  it('appends precipitation_sum when precipitation_hours is requested without it', () => {
    const input = ['temperature_2m_max', 'precipitation_hours'];
    const result = withPrecipitationSumForHours(input);

    expect(result).toEqual({
      daily: ['temperature_2m_max', 'precipitation_hours', 'precipitation_sum'],
      addedSum: true,
    });
    // Leaves caller array untouched.
    expect(input).toEqual(['temperature_2m_max', 'precipitation_hours']);
  });

  it('leaves the list untouched when precipitation_sum is already requested', () => {
    const input = ['precipitation_hours', 'precipitation_sum'];
    const result = withPrecipitationSumForHours(input);

    expect(result).toEqual({ daily: input, addedSum: false });
    expect(result.daily).toBe(input);
  });

  it('leaves the list untouched when precipitation_hours is absent or daily is undefined', () => {
    const daily = ['temperature_2m_max', 'precipitation_sum'];
    expect(withPrecipitationSumForHours(daily)).toEqual({ daily, addedSum: false });
    expect(withPrecipitationSumForHours(undefined)).toEqual({ daily: undefined, addedSum: false });
  });
});

describe('maskPrecipitationHours (#117)', () => {
  it('nulls era5_land zero-filled precipitation_hours and strips added precipitation_sum + unit', () => {
    const envelope: { daily: ColumnarBlock; daily_units: UnitsMap } = {
      daily_units: { time: 'iso8601', precipitation_hours: 'h', precipitation_sum: 'mm' },
      daily: {
        time: ['2024-10-06', '2024-10-07'],
        precipitation_hours: [0, 0],
        precipitation_sum: [null, null],
      },
    };

    const masked = maskPrecipitationHours(envelope, true);

    expect(masked.daily).toEqual({
      time: ['2024-10-06', '2024-10-07'],
      precipitation_hours: [null, null],
    });
    expect(masked.daily_units).toEqual({ time: 'iso8601', precipitation_hours: 'h' });
    // Input envelope and arrays stay untouched.
    expect(envelope.daily.precipitation_hours).toEqual([0, 0]);
    expect(envelope.daily_units).toHaveProperty('precipitation_sum');
  });

  it('masks multi-model archive columns independently (era5_land vs era5 capture)', () => {
    // Live capture: req13-archive-era5land-era5.json (Paris, 2024-10-06..07).
    const envelope: { daily: ColumnarBlock; daily_units: UnitsMap } = {
      daily_units: {
        time: 'iso8601',
        precipitation_hours_era5_land: 'h',
        precipitation_sum_era5_land: 'mm',
        precipitation_hours_era5: 'h',
        precipitation_sum_era5: 'mm',
      },
      daily: {
        time: ['2024-10-06', '2024-10-07'],
        precipitation_hours_era5_land: [0, 0],
        precipitation_sum_era5_land: [null, null],
        precipitation_hours_era5: [9, 10],
        precipitation_sum_era5: [5.1, 9.2],
      },
    };

    const masked = maskPrecipitationHours(envelope, true);

    expect(masked.daily).toEqual({
      time: ['2024-10-06', '2024-10-07'],
      precipitation_hours_era5_land: [null, null],
      precipitation_hours_era5: [9, 10],
    });
    expect(masked.daily_units).toEqual({
      time: 'iso8601',
      precipitation_hours_era5_land: 'h',
      precipitation_hours_era5: 'h',
    });
  });

  it('nulls non-zero partial horizon-cutoff counts while keeping dry days (sum = 0, hours = 0) intact (HRRR capture)', () => {
    // Live capture: req14-forecast-hrrr.json (Seattle, ncep_hrrr_conus, 5 days).
    // Day 2 is genuinely dry (sum 0, hours 0); day 3 is a partial cutoff (sum null, hours 1);
    // days 4-5 are past horizon (sum null, hours 0).
    const envelope: { daily: ColumnarBlock; daily_units: UnitsMap } = {
      daily_units: { time: 'iso8601', precipitation_hours: 'h', precipitation_sum: 'mm' },
      daily: {
        time: ['2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19'],
        precipitation_hours: [3, 0, 1, 0, 0],
        precipitation_sum: [4.4, 0, null, null, null],
      },
    };

    const masked = maskPrecipitationHours(envelope, false);

    expect(masked.daily.precipitation_hours).toEqual([3, 0, null, null, null]);
    // Caller-requested precipitation_sum stays in daily and daily_units.
    expect(masked.daily.precipitation_sum).toEqual([4.4, 0, null, null, null]);
    expect(masked.daily_units).toEqual({
      time: 'iso8601',
      precipitation_hours: 'h',
      precipitation_sum: 'mm',
    });
  });

  it('pairs single-model ensemble control and member columns with their own sums', () => {
    const envelope: { daily: ColumnarBlock; daily_units: UnitsMap } = {
      daily_units: {
        time: 'iso8601',
        precipitation_hours: 'h',
        precipitation_hours_member01: 'h',
        precipitation_sum: 'mm',
        precipitation_sum_member01: 'mm',
      },
      daily: {
        time: ['2026-12-23', '2026-12-25', '2026-12-26'],
        precipitation_hours: [0, 3, 0],
        precipitation_hours_member01: [24, 3, 0],
        precipitation_sum: [0, null, null],
        precipitation_sum_member01: [5.0, null, null],
      },
    };

    const masked = maskPrecipitationHours(envelope, true);

    expect(masked.daily).toEqual({
      time: ['2026-12-23', '2026-12-25', '2026-12-26'],
      precipitation_hours: [0, null, null],
      precipitation_hours_member01: [24, null, null],
    });
    expect(masked.daily_units).toEqual({
      time: 'iso8601',
      precipitation_hours: 'h',
      precipitation_hours_member01: 'h',
    });
  });

  it('pairs multi-model ensemble control and member columns across models (GEFS + ECMWF capture)', () => {
    // Live capture: req15-ensemble-multi-model.json (ncep_gefs025 + ecmwf_ifs025_ensemble).
    const envelope: { daily: ColumnarBlock; daily_units: UnitsMap } = {
      daily_units: {
        time: 'iso8601',
        precipitation_hours_ncep_gefs025: 'h',
        precipitation_hours_member01_ncep_gefs025: 'h',
        precipitation_sum_ncep_gefs025: 'mm',
        precipitation_sum_member01_ncep_gefs025: 'mm',
        precipitation_hours_ecmwf_ifs025_ensemble: 'h',
        precipitation_hours_member01_ecmwf_ifs025_ensemble: 'h',
        precipitation_sum_ecmwf_ifs025_ensemble: 'mm',
        precipitation_sum_member01_ecmwf_ifs025_ensemble: 'mm',
      },
      daily: {
        time: ['2026-12-23', '2026-12-25', '2026-12-29'],
        precipitation_hours_ncep_gefs025: [0, 3, 0],
        precipitation_hours_member01_ncep_gefs025: [24, 3, 0],
        precipitation_sum_ncep_gefs025: [0, null, null],
        precipitation_sum_member01_ncep_gefs025: [5.0, null, null],
        precipitation_hours_ecmwf_ifs025_ensemble: [0, 24, 0],
        precipitation_hours_member01_ecmwf_ifs025_ensemble: [0, 0, 0],
        precipitation_sum_ecmwf_ifs025_ensemble: [0, 17.4, null],
        precipitation_sum_member01_ecmwf_ifs025_ensemble: [0, 0, null],
      },
    };

    const masked = maskPrecipitationHours(envelope, true);

    expect(masked.daily).toEqual({
      time: ['2026-12-23', '2026-12-25', '2026-12-29'],
      precipitation_hours_ncep_gefs025: [0, null, null],
      precipitation_hours_member01_ncep_gefs025: [24, null, null],
      precipitation_hours_ecmwf_ifs025_ensemble: [0, 24, null],
      precipitation_hours_member01_ecmwf_ifs025_ensemble: [0, 0, null],
    });
    expect(masked.daily_units).toEqual({
      time: 'iso8601',
      precipitation_hours_ncep_gefs025: 'h',
      precipitation_hours_member01_ncep_gefs025: 'h',
      precipitation_hours_ecmwf_ifs025_ensemble: 'h',
      precipitation_hours_member01_ecmwf_ifs025_ensemble: 'h',
    });
  });

  it('skips safely when no paired precipitation_sum column exists or unit is "undefined"', () => {
    const missingSum: { daily: ColumnarBlock; daily_units: UnitsMap } = {
      daily_units: { time: 'iso8601', precipitation_hours: 'h' },
      daily: { time: ['2024-10-06'], precipitation_hours: [0] },
    };
    expect(maskPrecipitationHours(missingSum, false).daily.precipitation_hours).toEqual([0]);

    // Live climate shape: unit is "undefined".
    const undefinedUnit: { daily: ColumnarBlock; daily_units: UnitsMap } = {
      daily_units: {
        time: 'iso8601',
        precipitation_hours: 'undefined',
        precipitation_sum: 'undefined',
      },
      daily: {
        time: ['2040-07-01'],
        precipitation_hours: [null],
        precipitation_sum: [null],
      },
    };
    const res = maskPrecipitationHours(undefinedUnit, true);
    expect(res.daily).toEqual({ time: ['2040-07-01'], precipitation_hours: [null] });
    expect(res.daily_units).toEqual({ time: 'iso8601', precipitation_hours: 'undefined' });

    // Unserved precipitation_sum beside real precipitation_hours must not wipe hours.
    const unservedSum: { daily: ColumnarBlock; daily_units: UnitsMap } = {
      daily_units: { time: 'iso8601', precipitation_hours: 'h', precipitation_sum: 'undefined' },
      daily: { time: ['2024-10-06'], precipitation_hours: [4], precipitation_sum: [null] },
    };
    expect(maskPrecipitationHours(unservedSum, false).daily.precipitation_hours).toEqual([4]);
  });

  it('returns the envelope unchanged when precipitation_hours is absent and addedSum is false', () => {
    const envelope: { daily: ColumnarBlock; daily_units: UnitsMap } = {
      daily_units: { time: 'iso8601', temperature_2m_max: '°C' },
      daily: { time: ['2024-10-06'], temperature_2m_max: [18.5] },
    };
    expect(maskPrecipitationHours(envelope, false)).toBe(envelope);
  });
});

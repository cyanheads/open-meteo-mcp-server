/**
 * @fileoverview Type definitions for Open-Meteo API responses.
 * @module services/open-meteo/types
 */

/** Columnar weather data block — parallel arrays indexed by position. */
export interface ColumnarBlock {
  time: string[];
  [variable: string]: (number | null | string)[];
}

/** Units map for a columnar block (variable name → unit string). */
export type UnitsMap = Record<string, string>;

/**
 * The `current` block the forecast, marine, and air-quality endpoints return: one value
 * per requested variable at a single instant, alongside the timestamp and `interval` —
 * the aggregation interval in seconds (900 on forecast and marine, 3600 on air quality)
 * that summed or averaged values cover, ending at `time`. It is metadata rather than a requested
 * variable and is rendered as such.
 */
export interface CurrentBlock {
  interval: number;
  time: string;
  [variable: string]: number | string | null;
}

/** Cast a potentially unknown-typed record from API response to a UnitsMap. */
export function toUnitsMap(u: Record<string, unknown> | undefined): UnitsMap | undefined {
  if (!u) return;
  // Values from the API are always strings; cast is safe.
  return u as UnitsMap;
}

/**
 * A time-series endpoint's response as the service returns it: upstream's body, plus when
 * Open-Meteo produced it. Not an upstream field — the service reads `answeredAt` from the
 * response's `Date` header, and leaves it off when the header is missing or unparseable.
 */
export type Answered<E> = E & {
  /** When Open-Meteo answered: the instant its `utc_offset_seconds` is the zone's offset at. */
  readonly answeredAt?: Date;
};

/** Shared envelope for forecast, historical, marine, and air-quality responses. */
export interface WeatherEnvelope {
  /** Present only when the request asked for `current` variables. */
  current?: CurrentBlock;
  current_units?: UnitsMap;
  daily?: ColumnarBlock;
  daily_units?: UnitsMap;
  elevation: number;
  /** Present when the API returned an error. */
  error?: boolean;
  generationtime_ms: number;
  hourly?: ColumnarBlock;
  hourly_units?: UnitsMap;
  latitude: number;
  longitude: number;
  /** Present only when the request asked for `minutely_15` variables. */
  minutely_15?: ColumnarBlock;
  minutely_15_units?: UnitsMap;
  reason?: string;
  timezone: string;
  timezone_abbreviation: string;
  utc_offset_seconds: number;
}

/**
 * Geocoding result item from Open-Meteo Geocoding API.
 * The API omits `country`/`country_code` for non-country features (continents,
 * oceans — e.g. feature_code "CONT") and can omit `timezone` on some feature types.
 */
export interface GeocodingResult {
  admin1?: string | null;
  admin2?: string | null;
  country?: string | null;
  country_code?: string | null;
  elevation: number | null;
  feature_code: string;
  id: number;
  latitude: number;
  longitude: number;
  name: string;
  population?: number | null;
  /**
   * The place's postal codes as GeoNames writes them (`02108`, `682 01`, `4730-010`,
   * `02108 CEDEX`), up to 145 seen on one place. Absent when GeoNames lists none.
   */
  postcodes?: string[] | null;
  timezone?: string | null;
}

/**
 * Top-level geocoding response — results key is ABSENT on no-match. Success only: the
 * service throws this endpoint's enveloped 400 as `input_rejected`.
 */
export interface GeocodingResponse {
  generationtime_ms: number;
  results?: GeocodingResult[];
}

/** Elevation API response. Success only, as {@link GeocodingResponse} is. */
export interface ElevationResponse {
  /** Meters, in input order; `null` where the DEM has no value for the point (upstream `nan`). */
  elevation: (number | null)[];
}

/** Per-timestamp record — one entry per time step in the reshaped output. */
export type TimeRecord = Record<string, number | string | null>;

/**
 * Ensemble API response envelope — extends WeatherEnvelope. The live API does NOT
 * return top-level `models`/`members` fields; member identity lives only in the
 * per-member column names of the hourly/daily blocks (e.g. temperature_2m_member01,
 * temperature_2m_member02, …). The optional fields below are kept for forward-compat
 * only — handlers must not depend on them being present.
 */
export interface EnsembleEnvelope extends WeatherEnvelope {
  /** Number of ensemble members — not returned by the live API. */
  members?: number;
  /** Ensemble model identifier — not returned by the live API. */
  models?: string;
}

/**
 * Seasonal Forecast API response envelope. `monthly` rows are dated by the first day of the
 * month and `weekly` rows by their Monday, in GMT when the request names no `timezone`.
 * A block is present only when its list was requested, and holds a row for every period in
 * the requested window, null past the model's reach.
 */
export interface SeasonalEnvelope {
  /** Terrain elevation of the requested point, not of the grid cell. */
  elevation: number;
  /** Present when the API returned an error. */
  error?: boolean;
  generationtime_ms: number;
  latitude: number;
  longitude: number;
  monthly?: ColumnarBlock;
  monthly_units?: UnitsMap;
  reason?: string;
  timezone: string;
  timezone_abbreviation: string;
  utc_offset_seconds: number;
  weekly?: ColumnarBlock;
  weekly_units?: UnitsMap;
}

/** GloFAS Flood API response envelope. Daily-only; live responses also include `elevation`. */
export interface FloodEnvelope {
  daily?: ColumnarBlock;
  daily_units?: UnitsMap;
  elevation?: number;
  /** Present when the API returned an error. */
  error?: boolean;
  generationtime_ms: number;
  latitude: number;
  longitude: number;
  reason?: string;
  timezone: string;
  timezone_abbreviation: string;
  utc_offset_seconds: number;
}

/**
 * One element of a multi-coordinate GloFAS Flood API response array. Cells outside the
 * GloFAS grid (south of -60° or at 90°) arrive with `latitude: null`, `longitude: null`,
 * and no `daily` block.
 */
export interface FloodCellEnvelope {
  daily?: ColumnarBlock;
  daily_units?: UnitsMap;
  elevation?: number;
  generationtime_ms: number;
  latitude: number | null;
  location_id?: number;
  longitude: number | null;
  timezone: string;
  timezone_abbreviation: string;
  utc_offset_seconds: number;
}

/** Enveloped HTTP 400 error body returned by Open-Meteo's flood endpoint. */
export interface FloodErrorEnvelope {
  error: true;
  reason?: string;
}

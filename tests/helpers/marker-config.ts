/**
 * @fileoverview Stand-in for the server-config module with every Open-Meteo endpoint set to
 * a marker URL and marker credentials, so a request URL or header leaking into an error, a
 * log record, or a tool response shows up as a marker substring. Install it with
 * `vi.mock('@/config/server-config.js', () => import('../helpers/marker-config.js'))`.
 * @module tests/helpers/marker-config
 */

/** A base URL carrying a path token. */
export const MARKER_BASE = 'http://127.0.0.1:9/tok-MARKER';

/** What every request to {@link MARKER_BASE} is sent with. */
export const MARKER_INIT = {
  headers: { authorization: 'Basic auth-MARKER', 'x-api-key': 'key-MARKER' },
  redirect: 'manual',
} as const;

/** Substrings only a leaked {@link MARKER_BASE} or {@link MARKER_INIT} would carry. */
export const URL_MARKERS = ['auth-MARKER', 'key-MARKER', 'tok-MARKER', '127.0.0.1'] as const;

const endpoint = { baseUrl: MARKER_BASE, init: MARKER_INIT };

export const getServerConfig = () => ({
  apiBaseUrl: endpoint,
  archiveBaseUrl: endpoint,
  marineBaseUrl: endpoint,
  airQualityBaseUrl: endpoint,
  geocodingBaseUrl: endpoint,
  ensembleBaseUrl: endpoint,
  floodBaseUrl: endpoint,
  climateBaseUrl: endpoint,
  previousRunsBaseUrl: endpoint,
  seasonalBaseUrl: endpoint,
  satelliteBaseUrl: endpoint,
  dataframeDropEnabled: false,
});

export const isDataframeDropEnabled = () => false;

export const isOpenMeteoKeyConfigured = () => false;

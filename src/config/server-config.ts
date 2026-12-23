/**
 * @fileoverview Server-specific environment variable configuration for open-meteo-mcp-server.
 * All fields are optional — the server works zero-config for non-commercial use.
 * OPENMETEO_DATAFRAME_DROP_ENABLED opts in to openmeteo_dataframe_drop; OPENMETEO_CLAMP_LIMITS
 * (on by default) lowers an over-cap count input to its cap and leaves weather variable/model
 * lists uncapped instead of rejecting them.
 * @module config/server-config
 */

import { z } from '@cyanheads/mcp-ts-core';
import { parseEnvConfig } from '@cyanheads/mcp-ts-core/config';

/**
 * An upstream base URL. Requests are built by appending a path to it, so a value that is
 * not an http(s) URL could never serve one: it fails the parse, naming its variable.
 */
const baseUrl = (defaultUrl: string, description: string) =>
  z
    .url({ protocol: /^https?$/, error: 'Expected an http:// or https:// URL' })
    .default(defaultUrl)
    .describe(description);

const ServerConfigSchema = z.object({
  apiBaseUrl: baseUrl(
    'https://api.open-meteo.com',
    'Base URL for the main Open-Meteo API (forecast + elevation)',
  ),
  archiveBaseUrl: baseUrl(
    'https://archive-api.open-meteo.com',
    'Base URL for the Open-Meteo historical archive API',
  ),
  marineBaseUrl: baseUrl(
    'https://marine-api.open-meteo.com',
    'Base URL for the Marine forecast API',
  ),
  airQualityBaseUrl: baseUrl(
    'https://air-quality-api.open-meteo.com',
    'Base URL for the CAMS Air Quality forecast API',
  ),
  geocodingBaseUrl: baseUrl(
    'https://geocoding-api.open-meteo.com',
    'Base URL for the Open-Meteo Geocoding API',
  ),
  ensembleBaseUrl: baseUrl(
    'https://ensemble-api.open-meteo.com',
    'Base URL for the Open-Meteo Ensemble forecast API',
  ),
  floodBaseUrl: baseUrl(
    'https://flood-api.open-meteo.com',
    'Base URL for the Open-Meteo GloFAS Flood API',
  ),
  climateBaseUrl: baseUrl(
    'https://climate-api.open-meteo.com',
    'Base URL for the Open-Meteo Climate (CMIP6 projections) API',
  ),
  previousRunsBaseUrl: baseUrl(
    'https://previous-runs-api.open-meteo.com',
    'Base URL for the Open-Meteo Previous Runs API (archived forecast runs by lead day)',
  ),
  seasonalBaseUrl: baseUrl(
    'https://seasonal-api.open-meteo.com',
    'Base URL for the Open-Meteo Seasonal Forecast API (ECMWF SEAS5 monthly and EC46 weekly outlooks)',
  ),
  dataframeDropEnabled: z
    .stringbool()
    .default(false)
    .describe('Register openmeteo_dataframe_drop as callable; off leaves it listed as disabled'),
  clampLimits: z
    .stringbool()
    .default(true)
    .describe(
      'Lower an over-cap count input to its cap with a notice and leave weather variable and model lists uncapped; off advertises those caps as maximums and rejects larger values',
    ),
});

type ServerConfig = z.infer<typeof ServerConfigSchema>;

/** The variable each field is read from, which a failure names. */
const ENV_VARS = {
  apiBaseUrl: 'OPEN_METEO_API_BASE_URL',
  archiveBaseUrl: 'OPEN_METEO_ARCHIVE_BASE_URL',
  marineBaseUrl: 'OPEN_METEO_MARINE_BASE_URL',
  airQualityBaseUrl: 'OPEN_METEO_AIR_QUALITY_BASE_URL',
  geocodingBaseUrl: 'OPEN_METEO_GEOCODING_BASE_URL',
  ensembleBaseUrl: 'OPEN_METEO_ENSEMBLE_BASE_URL',
  floodBaseUrl: 'OPEN_METEO_FLOOD_BASE_URL',
  climateBaseUrl: 'OPEN_METEO_CLIMATE_BASE_URL',
  previousRunsBaseUrl: 'OPEN_METEO_PREVIOUS_RUNS_BASE_URL',
  seasonalBaseUrl: 'OPEN_METEO_SEASONAL_BASE_URL',
  dataframeDropEnabled: 'OPENMETEO_DATAFRAME_DROP_ENABLED',
  clampLimits: 'OPENMETEO_CLAMP_LIMITS',
} as const satisfies Record<keyof ServerConfig, string>;

let _config: ServerConfig | undefined;

/**
 * Parses every server env var once; later calls return the cached parse. `setup()` in
 * `src/index.ts` makes the first call, inside `createApp()`'s startup boundary, so an
 * invalid value stops startup through the configuration banner, naming its variable.
 * Code that runs at import, before that boundary, reads its one field with
 * {@link isDataframeDropEnabled} instead. `parseEnvConfig` loads `./.env` on the first
 * read of the process environment under Node as under Bun — the once-per-process load
 * framework config uses, never overriding a variable already set. A `.env` that exists
 * but cannot be loaded is not this parse's error: the environment is parsed as it stands,
 * and the framework reports the file at startup.
 *
 * @throws {McpError} `ConfigurationError` naming each invalid variable.
 */
export function getServerConfig(): ServerConfig {
  _config ??= parseEnvConfig(ServerConfigSchema, ENV_VARS);
  return _config;
}

/**
 * OPENMETEO_DATAFRAME_DROP_ENABLED for the openmeteo_dataframe_drop gate, which runs at
 * import, before `createApp()` can report a failure through its startup banner. Only this
 * variable is parsed, and a value the flag rejects reads as its default rather than
 * throwing, so the import completes and {@link getServerConfig} in `setup()` stops startup
 * naming the variable. The read goes through `parseEnvConfig`, so `./.env` is loaded first
 * and an empty value or an unsubstituted placeholder reads as unset, as in the full parse.
 */
export function isDataframeDropEnabled(): boolean {
  const flag = ServerConfigSchema.shape.dataframeDropEnabled;
  return parseEnvConfig(z.object({ enabled: flag.catch(() => flag.parse(undefined)) }), {
    enabled: ENV_VARS.dataframeDropEnabled,
  }).enabled;
}

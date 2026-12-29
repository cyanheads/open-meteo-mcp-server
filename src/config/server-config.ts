/**
 * @fileoverview Server-specific environment variable configuration for open-meteo-mcp-server.
 * All fields are optional — the server works zero-config for non-commercial use.
 * OPEN_METEO_API_KEY sends requests through a paid Open-Meteo plan;
 * OPENMETEO_DATAFRAME_DROP_ENABLED opts in to openmeteo_dataframe_drop; OPENMETEO_CLAMP_LIMITS
 * (on by default) lowers an over-cap count input to its cap and leaves weather variable/model
 * lists uncapped instead of rejecting them.
 *
 * This module owns every upstream credential: the API key, and a user name and password in a
 * base URL. Each leaves here only as a request header on the endpoint it belongs to
 * ({@link OpenMeteoEndpoint}), so no URL holds one and no other module handles one by name.
 * @module config/server-config
 */

import { z } from '@cyanheads/mcp-ts-core';
import { parseEnvConfig } from '@cyanheads/mcp-ts-core/config';

/** Where one Open-Meteo API is reached, and what every request to it is sent with. */
export interface OpenMeteoEndpoint {
  /** The URL each request path is appended to. It holds no credential. */
  readonly baseUrl: string;
  /**
   * The `fetch` options of every request to `baseUrl`: the headers that carry its
   * credentials, and `redirect: 'manual'` when one of them is the API key.
   */
  readonly init: {
    readonly headers?: Readonly<Record<string, string>>;
    readonly redirect?: 'manual';
  };
}

/** `url` as text a request path is appended to, without the `/` that serializing it can add. */
const joinable = (url: URL): string => url.href.replace(/\/$/, '');

/**
 * Splits a base URL into the address and the credentials it holds, which go out as Basic
 * auth: Node's `fetch` refuses a URL holding them, with an error that quotes it. A base URL
 * without credentials keeps its exact text, a query string included, since a prefix proxy
 * (`https://proxy.example.com/?https://api.open-meteo.com`) takes the path appended there.
 *
 * Each refusal has fixed text, because the value can hold a password. `#` is looked for in
 * the text as given: a path appended behind one is never sent, and parsing drops a bare one.
 */
function toEndpoint(value: string, ctx: z.RefinementCtx): OpenMeteoEndpoint {
  const refuse = (message: string) => {
    ctx.addIssue({ code: 'custom', message });
    return z.NEVER;
  };
  if (value.includes('#')) {
    return refuse('Expected a URL without a # (write one in a user name or password as %23)');
  }
  const url = new URL(value);
  if (url.username === '' && url.password === '') return { baseUrl: value, init: {} };

  let credentials: string;
  try {
    credentials = `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`;
  } catch {
    return refuse('Expected a percent-encoded user name and password (write a literal % as %25)');
  }
  url.username = '';
  url.password = '';
  return {
    baseUrl: joinable(url),
    init: { headers: { authorization: `Basic ${Buffer.from(credentials).toString('base64')}` } },
  };
}

/**
 * An upstream base URL. Requests are built by appending a path to it, so a value that is
 * not an http(s) URL could never serve one: it fails the parse, naming its variable.
 */
const baseUrl = (defaultUrl: string, description: string) =>
  z
    .url({ protocol: /^https?$/, error: 'Expected an http:// or https:// URL' })
    .default(defaultUrl)
    .transform(toEndpoint)
    .describe(description);

const EndpointsSchema = z.object({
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
  satelliteBaseUrl: baseUrl(
    'https://satellite-api.open-meteo.com',
    'Base URL for the Open-Meteo Satellite Radiation API',
  ),
});

const ServerConfigSchema = EndpointsSchema.extend({
  apiKey: z
    .string()
    .trim()
    // A header value: anything else fails inside fetch, whose error can quote the key.
    .regex(/^[\x21-\x7e]+$/, 'Expected printable ASCII characters with no spaces')
    .optional()
    .describe('API key of a paid Open-Meteo plan; unset uses the free, keyless API'),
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

type ParsedConfig = z.infer<typeof ServerConfigSchema>;

/** What the server reads. The API key is not a field: it is a header on the endpoints that take it. */
type ServerConfig = Omit<ParsedConfig, 'apiKey'>;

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
  satelliteBaseUrl: 'OPEN_METEO_SATELLITE_BASE_URL',
  apiKey: 'OPEN_METEO_API_KEY',
  dataframeDropEnabled: 'OPENMETEO_DATAFRAME_DROP_ENABLED',
  clampLimits: 'OPENMETEO_CLAMP_LIMITS',
} as const satisfies Record<keyof ParsedConfig, string>;

/**
 * `endpoint` as a paid plan reaches it: Open-Meteo serves one from a `customer-` twin of each
 * public host, which reads the key from this header. Matched on the parsed host name, so a
 * proxy, a self-hosted server, or a look-alike domain keeps its URL and never gets the key.
 * `https` is forced because Open-Meteo answers plain `http` without redirecting to it.
 */
function withApiKey(endpoint: OpenMeteoEndpoint, apiKey: string): OpenMeteoEndpoint {
  const url = new URL(endpoint.baseUrl);
  const host = url.hostname.replace(/\.$/, '');
  if (!host.endsWith('.open-meteo.com')) return endpoint;
  url.protocol = 'https:';
  url.hostname = host.startsWith('customer-') ? host : `customer-${host}`;
  return {
    baseUrl: joinable(url),
    init: {
      headers: { ...endpoint.init.headers, 'x-api-key': apiKey },
      // On a redirect to another origin, fetch drops `authorization` but keeps this header.
      redirect: 'manual',
    },
  };
}

/** Moves a configured API key onto every endpoint that takes it, and drops the field. */
function applyApiKey({ apiKey, ...config }: ParsedConfig): ServerConfig {
  if (apiKey !== undefined) {
    for (const field of EndpointsSchema.keyof().options) {
      config[field] = withApiKey(config[field], apiKey);
    }
  }
  return config;
}

let _config: ServerConfig | undefined;

/**
 * Parses every server env var once; later calls return the cached parse. `setup()` in
 * `src/index.ts` makes the first call, inside `createApp()`'s startup boundary, so an
 * invalid value stops startup through the configuration banner, naming its variable.
 * Code that runs at import, before that boundary, reads its one field with
 * {@link isDataframeDropEnabled} or {@link isOpenMeteoKeyConfigured} instead.
 * `parseEnvConfig` loads `./.env` on the first read of the process environment under Node
 * as under Bun — the once-per-process load framework config uses, never overriding a
 * variable already set. A `.env` that exists but cannot be loaded is not this parse's
 * error: the environment is parsed as it stands, and the framework reports the file at
 * startup.
 *
 * @throws {McpError} `ConfigurationError` naming each invalid variable.
 */
export function getServerConfig(): ServerConfig {
  _config ??= applyApiKey(parseEnvConfig(ServerConfigSchema, ENV_VARS));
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

/**
 * Whether OPEN_METEO_API_KEY holds a key, for the text built at import that depends on it:
 * the server instructions and the elevation tool's description. Read the way
 * {@link isDataframeDropEnabled} reads its flag, so a key the full parse refuses counts as
 * unset here. Returns whether there is one, never the key.
 */
export function isOpenMeteoKeyConfigured(): boolean {
  const { key } = parseEnvConfig(
    z.object({ key: ServerConfigSchema.shape.apiKey.catch(undefined) }),
    { key: ENV_VARS.apiKey },
  );
  return key !== undefined;
}

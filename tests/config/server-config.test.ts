/**
 * @fileoverview Tests for the server-specific env config: base-URL defaults, overrides,
 * and validation, the opt-in flag for openmeteo_dataframe_drop, the OPENMETEO_CLAMP_LIMITS
 * switch, and the one-flag read the drop tool's import-time gate makes. Reading `./.env`
 * is the framework's once-per-process load, and the startup banner is `createApp()`'s, so
 * those cases boot a fresh process each, in `tests/integration/index-env-file.int.test.ts`.
 * @module tests/config/server-config.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Every env var the config reads, cleared before each test so the host env can't leak in. */
const ENV_VARS = [
  'OPEN_METEO_API_BASE_URL',
  'OPEN_METEO_ARCHIVE_BASE_URL',
  'OPEN_METEO_MARINE_BASE_URL',
  'OPEN_METEO_AIR_QUALITY_BASE_URL',
  'OPEN_METEO_GEOCODING_BASE_URL',
  'OPEN_METEO_ENSEMBLE_BASE_URL',
  'OPEN_METEO_FLOOD_BASE_URL',
  'OPEN_METEO_CLIMATE_BASE_URL',
  'OPEN_METEO_PREVIOUS_RUNS_BASE_URL',
  'OPEN_METEO_SEASONAL_BASE_URL',
  'OPENMETEO_DATAFRAME_DROP_ENABLED',
  'OPENMETEO_CLAMP_LIMITS',
] as const;

/** The config caches its first parse, so each read goes through a fresh module instance. */
async function loadConfig() {
  vi.resetModules();
  const { getServerConfig } = await import('@/config/server-config.js');
  return getServerConfig();
}

describe('getServerConfig', () => {
  beforeEach(() => {
    for (const name of ENV_VARS) vi.stubEnv(name, undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('defaults every base URL to the public Open-Meteo hosts', async () => {
    await expect(loadConfig()).resolves.toMatchObject({
      apiBaseUrl: 'https://api.open-meteo.com',
      archiveBaseUrl: 'https://archive-api.open-meteo.com',
      marineBaseUrl: 'https://marine-api.open-meteo.com',
      airQualityBaseUrl: 'https://air-quality-api.open-meteo.com',
      geocodingBaseUrl: 'https://geocoding-api.open-meteo.com',
      ensembleBaseUrl: 'https://ensemble-api.open-meteo.com',
      floodBaseUrl: 'https://flood-api.open-meteo.com',
      climateBaseUrl: 'https://climate-api.open-meteo.com',
      previousRunsBaseUrl: 'https://previous-runs-api.open-meteo.com',
      seasonalBaseUrl: 'https://seasonal-api.open-meteo.com',
    });
    // The first test pays the cold framework import after vi.resetModules().
  }, 20_000);

  it('reads a base URL override from its env var', async () => {
    vi.stubEnv('OPEN_METEO_ARCHIVE_BASE_URL', 'http://127.0.0.1:9999');
    const config = await loadConfig();
    expect(config.archiveBaseUrl).toBe('http://127.0.0.1:9999');
    expect(config.apiBaseUrl).toBe('https://api.open-meteo.com');
  });

  it('treats a blank base URL as unset', async () => {
    vi.stubEnv('OPEN_METEO_FLOOD_BASE_URL', '');
    await expect(loadConfig()).resolves.toMatchObject({
      floodBaseUrl: 'https://flood-api.open-meteo.com',
    });
  });

  // Requests append a path to the base URL, so an accepted value must come back unchanged.
  it.each([
    'http://127.0.0.1:9999',
    'http://localhost:8080/',
    'https://proxy.example.com/open-meteo',
  ])('keeps the http(s) base URL %s exactly as given', async (value) => {
    vi.stubEnv('OPEN_METEO_MARINE_BASE_URL', value);
    expect((await loadConfig()).marineBaseUrl).toBe(value);
  });

  it.each([
    'not-a-url',
    'api.open-meteo.com',
    'ftp://api.open-meteo.com',
    'file:///tmp/open-meteo',
  ])('rejects the base URL %s, naming the env var', async (value) => {
    vi.stubEnv('OPEN_METEO_API_BASE_URL', value);
    await expect(loadConfig()).rejects.toMatchObject({
      code: JsonRpcErrorCode.ConfigurationError,
      message: expect.stringContaining(
        'OPEN_METEO_API_BASE_URL (apiBaseUrl): Expected an http:// or https:// URL',
      ),
    });
  });

  it('reads OPEN_METEO_PREVIOUS_RUNS_BASE_URL override, treats blank as unset, and rejects non-http(s) URLs naming the var', async () => {
    vi.stubEnv('OPEN_METEO_PREVIOUS_RUNS_BASE_URL', 'http://127.0.0.1:9998');
    expect((await loadConfig()).previousRunsBaseUrl).toBe('http://127.0.0.1:9998');

    vi.stubEnv('OPEN_METEO_PREVIOUS_RUNS_BASE_URL', '');
    expect((await loadConfig()).previousRunsBaseUrl).toBe(
      'https://previous-runs-api.open-meteo.com',
    );

    vi.stubEnv('OPEN_METEO_PREVIOUS_RUNS_BASE_URL', 'ftp://previous-runs-api.open-meteo.com');
    await expect(loadConfig()).rejects.toMatchObject({
      code: JsonRpcErrorCode.ConfigurationError,
      message: expect.stringContaining(
        'OPEN_METEO_PREVIOUS_RUNS_BASE_URL (previousRunsBaseUrl): Expected an http:// or https:// URL',
      ),
    });
  });

  it('reads the OPEN_METEO_SEASONAL_BASE_URL override and rejects a value that is no URL, naming the var', async () => {
    vi.stubEnv('OPEN_METEO_SEASONAL_BASE_URL', 'http://127.0.0.1:9997');
    expect((await loadConfig()).seasonalBaseUrl).toBe('http://127.0.0.1:9997');

    vi.stubEnv('OPEN_METEO_SEASONAL_BASE_URL', 'seasonal-api.open-meteo.com');
    await expect(loadConfig()).rejects.toMatchObject({
      code: JsonRpcErrorCode.ConfigurationError,
      message: expect.stringContaining('OPEN_METEO_SEASONAL_BASE_URL (seasonalBaseUrl)'),
    });
  });

  describe('OPENMETEO_DATAFRAME_DROP_ENABLED', () => {
    it('defaults to off when unset', async () => {
      await expect(loadConfig()).resolves.toMatchObject({ dataframeDropEnabled: false });
    });

    it('treats a blank value as unset', async () => {
      vi.stubEnv('OPENMETEO_DATAFRAME_DROP_ENABLED', '');
      await expect(loadConfig()).resolves.toMatchObject({ dataframeDropEnabled: false });
    });

    it('turns on for "true"', async () => {
      vi.stubEnv('OPENMETEO_DATAFRAME_DROP_ENABLED', 'true');
      await expect(loadConfig()).resolves.toMatchObject({ dataframeDropEnabled: true });
    });

    it('stays off for "false" — a string flag, not a truthy coercion', async () => {
      vi.stubEnv('OPENMETEO_DATAFRAME_DROP_ENABLED', 'false');
      await expect(loadConfig()).resolves.toMatchObject({ dataframeDropEnabled: false });
    });

    it('rejects a value that is not a boolean word, naming the env var', async () => {
      vi.stubEnv('OPENMETEO_DATAFRAME_DROP_ENABLED', 'maybe');
      await expect(loadConfig()).rejects.toMatchObject({
        code: JsonRpcErrorCode.ConfigurationError,
        message: expect.stringContaining('OPENMETEO_DATAFRAME_DROP_ENABLED'),
      });
    });
  });

  describe('OPENMETEO_CLAMP_LIMITS', () => {
    it('defaults to on when unset', async () => {
      await expect(loadConfig()).resolves.toMatchObject({ clampLimits: true });
    });

    it('treats a blank value as unset', async () => {
      vi.stubEnv('OPENMETEO_CLAMP_LIMITS', '');
      await expect(loadConfig()).resolves.toMatchObject({ clampLimits: true });
    });

    it('turns off for "false" — a string flag, not a truthy coercion', async () => {
      vi.stubEnv('OPENMETEO_CLAMP_LIMITS', 'false');
      await expect(loadConfig()).resolves.toMatchObject({ clampLimits: false });
    });

    it('rejects a value that is not a boolean word, naming the env var', async () => {
      vi.stubEnv('OPENMETEO_CLAMP_LIMITS', 'sometimes');
      await expect(loadConfig()).rejects.toMatchObject({
        code: JsonRpcErrorCode.ConfigurationError,
        message: expect.stringContaining('OPENMETEO_CLAMP_LIMITS'),
      });
    });
  });

  it('caches the first parse for the life of the module', async () => {
    vi.resetModules();
    const { getServerConfig } = await import('@/config/server-config.js');
    const first = getServerConfig();
    vi.stubEnv('OPEN_METEO_API_BASE_URL', 'http://127.0.0.1:1');
    expect(getServerConfig()).toBe(first);
    expect(getServerConfig().apiBaseUrl).toBe('https://api.open-meteo.com');
  });
});

/**
 * The drop tool's gate reads this at import, before `createApp()` can report a failure,
 * so it parses one variable and never throws: what it falls back on, the full parse in
 * `setup()` rejects at startup. It keeps no cache, so each case reads the stubbed
 * environment as it stands.
 */
describe('isDataframeDropEnabled', () => {
  beforeEach(() => {
    for (const name of ENV_VARS) vi.stubEnv(name, undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  async function readFlag(value: string | undefined) {
    vi.stubEnv('OPENMETEO_DATAFRAME_DROP_ENABLED', value);
    const { isDataframeDropEnabled } = await import('@/config/server-config.js');
    return isDataframeDropEnabled();
  }

  it.each([
    ['unset', undefined, false],
    ['blank', '', false],
    ['an unsubstituted placeholder', `\${user_config.OPENMETEO_DATAFRAME_DROP_ENABLED}`, false],
    ['"false"', 'false', false],
    ['"true"', 'true', true],
    ['"yes"', 'yes', true],
  ])('reads the flag when it is %s', async (_label, value, expected) => {
    expect(await readFlag(value)).toBe(expected);
  });

  it('reads an invalid value as off without throwing, while the full parse rejects it', async () => {
    expect(await readFlag('maybe')).toBe(false);
    await expect(loadConfig()).rejects.toMatchObject({
      code: JsonRpcErrorCode.ConfigurationError,
      message: expect.stringContaining('OPENMETEO_DATAFRAME_DROP_ENABLED'),
    });
  });

  it('reads only its own variable, so an invalid value in another one does not throw', async () => {
    vi.stubEnv('OPENMETEO_CLAMP_LIMITS', 'maybe');
    vi.stubEnv('OPEN_METEO_API_BASE_URL', 'not-a-url');
    expect(await readFlag('true')).toBe(true);
  });
});

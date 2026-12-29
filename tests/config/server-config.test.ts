/**
 * @fileoverview Tests for the server-specific env config: base-URL defaults, overrides,
 * validation, and embedded credentials, the API key of a paid plan and the hosts it is sent
 * to, the opt-in flag for openmeteo_dataframe_drop, the OPENMETEO_CLAMP_LIMITS switch, and
 * the one-variable reads made at import. Reading `./.env`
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
  'OPEN_METEO_SATELLITE_BASE_URL',
  'OPEN_METEO_API_KEY',
  'OPENMETEO_DATAFRAME_DROP_ENABLED',
  'OPENMETEO_CLAMP_LIMITS',
] as const;

/** An endpoint sent nothing beyond the request itself. */
const plain = (baseUrl: string) => ({ baseUrl, init: {} });

/** What an `Authorization: Basic` header carries, as UTF-8 text. */
const basicPair = (header: string | undefined) => {
  const [scheme, value = ''] = (header ?? '').split(' ');
  expect(scheme).toBe('Basic');
  return Buffer.from(value, 'base64').toString('utf8');
};

/** The error a refused config throws; fails the test when the config parses. */
const refusal = async () => {
  const config = await loadConfig().catch((error: unknown) => error);
  if (!(config instanceof Error)) throw new Error('Expected the config to be refused');
  return config as Error & { code?: number; data?: unknown };
};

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
    await expect(loadConfig()).resolves.toEqual({
      apiBaseUrl: plain('https://api.open-meteo.com'),
      archiveBaseUrl: plain('https://archive-api.open-meteo.com'),
      marineBaseUrl: plain('https://marine-api.open-meteo.com'),
      airQualityBaseUrl: plain('https://air-quality-api.open-meteo.com'),
      geocodingBaseUrl: plain('https://geocoding-api.open-meteo.com'),
      ensembleBaseUrl: plain('https://ensemble-api.open-meteo.com'),
      floodBaseUrl: plain('https://flood-api.open-meteo.com'),
      climateBaseUrl: plain('https://climate-api.open-meteo.com'),
      previousRunsBaseUrl: plain('https://previous-runs-api.open-meteo.com'),
      seasonalBaseUrl: plain('https://seasonal-api.open-meteo.com'),
      satelliteBaseUrl: plain('https://satellite-api.open-meteo.com'),
      dataframeDropEnabled: false,
      clampLimits: true,
    });
    // The first test pays the cold framework import after vi.resetModules().
  }, 20_000);

  it('reads a base URL override from its env var', async () => {
    vi.stubEnv('OPEN_METEO_ARCHIVE_BASE_URL', 'http://127.0.0.1:9999');
    const config = await loadConfig();
    expect(config.archiveBaseUrl).toEqual(plain('http://127.0.0.1:9999'));
    expect(config.apiBaseUrl).toEqual(plain('https://api.open-meteo.com'));
  });

  it('treats a blank base URL as unset', async () => {
    vi.stubEnv('OPEN_METEO_FLOOD_BASE_URL', '');
    expect((await loadConfig()).floodBaseUrl).toEqual(plain('https://flood-api.open-meteo.com'));
  });

  // Requests append a path to the base URL, so an accepted value must come back unchanged.
  it.each([
    'http://127.0.0.1:9999',
    'http://localhost:8080/',
    'https://proxy.example.com/open-meteo',
    // A prefix proxy: the path appended behind the `?` is part of the address it fetches.
    'https://proxy.example.com/?https://api.open-meteo.com',
    'https://proxy.example.com/fetch?url=https://api.open-meteo.com',
  ])('keeps the http(s) base URL %s exactly as given, and adds nothing to it', async (value) => {
    vi.stubEnv('OPEN_METEO_MARINE_BASE_URL', value);
    expect((await loadConfig()).marineBaseUrl).toEqual(plain(value));
  });

  describe('credentials in a base URL', () => {
    it.each([
      ['a user name and password', 'http://user:p%40ss@127.0.0.1:9999/base', 'user:p@ss'],
      ['reserved characters', 'http://us%40er:p%40ss%3Aw%2F@127.0.0.1:9999/base', 'us@er:p@ss:w/'],
      ['a user name alone', 'http://user@127.0.0.1:9999/base', 'user:'],
      ['a password alone', 'http://:password@127.0.0.1:9999/base', ':password'],
      ['a password holding colons', 'http://user:a:b:c@127.0.0.1:9999/base', 'user:a:b:c'],
      ['non-ASCII text', 'http://üser:pä€@127.0.0.1:9999/base', 'üser:pä€'],
      ['percent-encoded UTF-8', 'http://%C3%BCser:p%E2%82%AC@127.0.0.1:9999/base', 'üser:p€'],
      ['a hash written as %23', 'http://user:p%23w@127.0.0.1:9999/base', 'user:p#w'],
    ])('moves %s into a Basic header', async (_label, value, pair) => {
      vi.stubEnv('OPEN_METEO_API_BASE_URL', value);
      const { apiBaseUrl } = await loadConfig();

      expect(apiBaseUrl.baseUrl).toBe('http://127.0.0.1:9999/base');
      expect(Object.keys(apiBaseUrl.init)).toEqual(['headers']);
      expect(Object.keys(apiBaseUrl.init.headers ?? {})).toEqual(['authorization']);
      expect(basicPair(apiBaseUrl.init.headers?.authorization)).toBe(pair);
    });

    it.each([
      ['http://user:pw@127.0.0.1:9999', 'http://127.0.0.1:9999'],
      ['http://user:pw@127.0.0.1:9999/', 'http://127.0.0.1:9999'],
      ['http://user:pw@127.0.0.1:9999/base/', 'http://127.0.0.1:9999/base'],
      ['http://user:pw@[::1]:9999/base', 'http://[::1]:9999/base'],
      [
        'https://user:pw@proxy.example.com/?https://api.open-meteo.com',
        'https://proxy.example.com/?https://api.open-meteo.com',
      ],
    ])('leaves %s as %s, which joins a path with one slash', async (value, address) => {
      vi.stubEnv('OPEN_METEO_API_BASE_URL', value);
      const { apiBaseUrl } = await loadConfig();

      expect(apiBaseUrl.baseUrl).toBe(address);
      expect(basicPair(apiBaseUrl.init.headers?.authorization)).toBe('user:pw');
    });

    it('sends them to their own base URL only', async () => {
      vi.stubEnv('OPEN_METEO_API_BASE_URL', 'http://user:pw@127.0.0.1:9999');
      const { apiBaseUrl: _api, ...others } = await loadConfig();
      expect(JSON.stringify(others)).not.toContain('authorization');
    });

    it.each([
      ['a fragment', 'https://user:hunter2@host.example/#f', 'without a #'],
      ['a bare #', 'https://user:hunter2@host.example/#', 'without a #'],
      ['a # in the password', 'https://user:1#hunter2@host.example', 'without a #'],
      ['a % that encodes nothing', 'https://user:hunter2%zz@host.example', 'percent-encoded'],
      ['a truncated escape', 'https://user:hunter2%2@host.example', 'percent-encoded'],
      ['bytes that are not UTF-8', 'https://user:hunter2%ff@host.example', 'percent-encoded'],
    ])('refuses %s, naming the variable and not the value', async (_label, value, says) => {
      vi.stubEnv('OPEN_METEO_FLOOD_BASE_URL', value);
      const error = await refusal();

      expect(error.code).toBe(JsonRpcErrorCode.ConfigurationError);
      expect(error.message).toContain('OPEN_METEO_FLOOD_BASE_URL (floodBaseUrl): Expected');
      expect(error.message).toContain(says);
      for (const secret of ['hunter2', 'host.example']) {
        expect(`${error.message} ${JSON.stringify(error.data)}`).not.toContain(secret);
      }
    });

    it.each(['https://host.example/#f', 'https://host.example/#'])(
      'refuses %s, which holds a fragment and no credentials',
      async (value) => {
        vi.stubEnv('OPEN_METEO_API_BASE_URL', value);
        expect((await refusal()).message).toContain('OPEN_METEO_API_BASE_URL (apiBaseUrl)');
      },
    );
  });

  describe('OPEN_METEO_API_KEY', () => {
    const KEY = 'fake-key-MARKER';
    const keyed = (baseUrl: string) => ({
      baseUrl,
      init: { headers: { 'x-api-key': KEY }, redirect: 'manual' },
    });

    it('maps every default to its customer host, with the key in a header and no redirect followed', async () => {
      vi.stubEnv('OPEN_METEO_API_KEY', KEY);
      const config = await loadConfig();

      expect(config).toEqual({
        apiBaseUrl: keyed('https://customer-api.open-meteo.com'),
        archiveBaseUrl: keyed('https://customer-archive-api.open-meteo.com'),
        marineBaseUrl: keyed('https://customer-marine-api.open-meteo.com'),
        airQualityBaseUrl: keyed('https://customer-air-quality-api.open-meteo.com'),
        geocodingBaseUrl: keyed('https://customer-geocoding-api.open-meteo.com'),
        ensembleBaseUrl: keyed('https://customer-ensemble-api.open-meteo.com'),
        floodBaseUrl: keyed('https://customer-flood-api.open-meteo.com'),
        climateBaseUrl: keyed('https://customer-climate-api.open-meteo.com'),
        previousRunsBaseUrl: keyed('https://customer-previous-runs-api.open-meteo.com'),
        seasonalBaseUrl: keyed('https://customer-seasonal-api.open-meteo.com'),
        satelliteBaseUrl: keyed('https://customer-satellite-api.open-meteo.com'),
        dataframeDropEnabled: false,
        clampLimits: true,
      });
    });

    it.each([
      ['https://api.open-meteo.com/', 'https://customer-api.open-meteo.com'],
      ['https://API.Open-Meteo.com', 'https://customer-api.open-meteo.com'],
      ['https://api.open-meteo.com.', 'https://customer-api.open-meteo.com'],
      ['https://api.open-meteo.com:443', 'https://customer-api.open-meteo.com'],
      ['http://api.open-meteo.com', 'https://customer-api.open-meteo.com'],
      ['http://api.open-meteo.com:80', 'https://customer-api.open-meteo.com'],
      ['http://api.open-meteo.com:443', 'https://customer-api.open-meteo.com'],
      ['HTTP://API.OPEN-METEO.COM.:443/', 'https://customer-api.open-meteo.com'],
      [
        'https://historical-forecast-api.open-meteo.com',
        'https://customer-historical-forecast-api.open-meteo.com',
      ],
      ['https://customer-api.open-meteo.com', 'https://customer-api.open-meteo.com'],
      ['http://Customer-API.open-meteo.com./', 'https://customer-api.open-meteo.com'],
      ['https://api.open-meteo.com:8443', 'https://customer-api.open-meteo.com:8443'],
    ])('sends %s to %s with the key', async (value, address) => {
      vi.stubEnv('OPEN_METEO_API_KEY', KEY);
      vi.stubEnv('OPEN_METEO_API_BASE_URL', value);
      expect((await loadConfig()).apiBaseUrl).toEqual(keyed(address));
    });

    it.each([
      'https://open-meteo.com',
      'https://evil-open-meteo.com',
      'https://customer-open-meteo.com',
      'https://open-meteo.com.evil.example',
      'https://api.open-meteo.com.evil.example',
      'https://evil.example/api.open-meteo.com',
      'https://evil.example?api.open-meteo.com',
      'https://evil.example\\.open-meteo.com',
      'https://api.open-meteo.com..',
      'http://127.0.0.1:9999',
      'http://localhost:8080/',
      'https://proxy.example.com/open-meteo',
      'https://proxy.example.com/?https://api.open-meteo.com',
    ])('keeps %s as written and never sends it the key', async (value) => {
      vi.stubEnv('OPEN_METEO_API_KEY', KEY);
      vi.stubEnv('OPEN_METEO_API_BASE_URL', value);
      const config = await loadConfig();

      expect(config.apiBaseUrl).toEqual(plain(value));
      // The other ten still take it.
      expect(config.archiveBaseUrl).toEqual(keyed('https://customer-archive-api.open-meteo.com'));
    });

    it('sends a credentialed proxy its own credentials and not the key', async () => {
      vi.stubEnv('OPEN_METEO_API_KEY', KEY);
      vi.stubEnv('OPEN_METEO_API_BASE_URL', 'https://api.open-meteo.com:pw@proxy.example.com/om');
      const { apiBaseUrl } = await loadConfig();

      expect(apiBaseUrl.baseUrl).toBe('https://proxy.example.com/om');
      expect(Object.keys(apiBaseUrl.init.headers ?? {})).toEqual(['authorization']);
      expect(apiBaseUrl.init).not.toHaveProperty('redirect');
      expect(JSON.stringify(apiBaseUrl)).not.toContain(KEY);
    });

    it('keeps the credentials of an Open-Meteo base URL beside the key', async () => {
      vi.stubEnv('OPEN_METEO_API_KEY', KEY);
      vi.stubEnv('OPEN_METEO_API_BASE_URL', 'https://user:pw@api.open-meteo.com/');
      const { apiBaseUrl } = await loadConfig();

      expect(apiBaseUrl.baseUrl).toBe('https://customer-api.open-meteo.com');
      expect(apiBaseUrl.init.redirect).toBe('manual');
      expect(apiBaseUrl.init.headers?.['x-api-key']).toBe(KEY);
      expect(basicPair(apiBaseUrl.init.headers?.authorization)).toBe('user:pw');
    });

    it.each([
      ['spaces', `  ${KEY}  `],
      ['a trailing newline', `${KEY}\n`],
      ['tabs and a no-break space', `\t${KEY}\u00a0`],
    ])('trims %s around the key', async (_label, value) => {
      vi.stubEnv('OPEN_METEO_API_KEY', value);
      expect((await loadConfig()).apiBaseUrl).toEqual(keyed('https://customer-api.open-meteo.com'));
    });

    it.each([
      ['blank', ''],
      ['whitespace', ' \n'],
      ['an unsubstituted placeholder', `\${user_config.OPEN_METEO_API_KEY}`],
    ])('counts %s as unset', async (_label, value) => {
      vi.stubEnv('OPEN_METEO_API_KEY', value);
      expect((await loadConfig()).apiBaseUrl).toEqual(plain('https://api.open-meteo.com'));
    });

    it('sends punctuation in a key as it is', async () => {
      vi.stubEnv('OPEN_METEO_API_KEY', 'a&b=c%d#e');
      expect((await loadConfig()).apiBaseUrl.init.headers).toEqual({ 'x-api-key': 'a&b=c%d#e' });
    });

    it.each([
      ['an inner space', 'hunter2 part'],
      ['an inner newline', 'hunter2\npart'],
      ['an inner tab', 'hunter2\tpart'],
      ['a control character', 'hunter2\u0007part'],
      ['a DEL', 'hunter2\u007f'],
      ['an accented letter', 'hunter2é'],
      ['a zero-width space', 'hunter2\u200bpart'],
    ])('refuses %s, naming the variable and not the value', async (_label, value) => {
      vi.stubEnv('OPEN_METEO_API_KEY', value);
      const error = await refusal();

      expect(error.code).toBe(JsonRpcErrorCode.ConfigurationError);
      expect(error.message).toContain('OPEN_METEO_API_KEY (apiKey): Expected');
      expect(`${error.message} ${JSON.stringify(error.data)}`).not.toMatch(/hunter2|part/);
    });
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
    expect((await loadConfig()).previousRunsBaseUrl).toEqual(plain('http://127.0.0.1:9998'));

    vi.stubEnv('OPEN_METEO_PREVIOUS_RUNS_BASE_URL', '');
    expect((await loadConfig()).previousRunsBaseUrl).toEqual(
      plain('https://previous-runs-api.open-meteo.com'),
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
    expect((await loadConfig()).seasonalBaseUrl).toEqual(plain('http://127.0.0.1:9997'));

    vi.stubEnv('OPEN_METEO_SEASONAL_BASE_URL', 'seasonal-api.open-meteo.com');
    await expect(loadConfig()).rejects.toMatchObject({
      code: JsonRpcErrorCode.ConfigurationError,
      message: expect.stringContaining('OPEN_METEO_SEASONAL_BASE_URL (seasonalBaseUrl)'),
    });
  });

  it('reads OPEN_METEO_SATELLITE_BASE_URL override, treats blank as unset, and rejects non-http(s) URLs naming the var (#157)', async () => {
    vi.stubEnv('OPEN_METEO_SATELLITE_BASE_URL', 'http://127.0.0.1:9996');
    expect((await loadConfig()).satelliteBaseUrl).toEqual(plain('http://127.0.0.1:9996'));

    vi.stubEnv('OPEN_METEO_SATELLITE_BASE_URL', '');
    expect((await loadConfig()).satelliteBaseUrl).toEqual(
      plain('https://satellite-api.open-meteo.com'),
    );

    vi.stubEnv('OPEN_METEO_SATELLITE_BASE_URL', 'ftp://satellite-api.open-meteo.com');
    await expect(loadConfig()).rejects.toMatchObject({
      code: JsonRpcErrorCode.ConfigurationError,
      message: expect.stringContaining(
        'OPEN_METEO_SATELLITE_BASE_URL (satelliteBaseUrl): Expected an http:// or https:// URL',
      ),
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
    expect(getServerConfig().apiBaseUrl).toEqual(plain('https://api.open-meteo.com'));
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

/** The text built at import asks only whether there is a key, and must never throw or see it. */
describe('isOpenMeteoKeyConfigured', () => {
  beforeEach(() => {
    for (const name of ENV_VARS) vi.stubEnv(name, undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  async function readKey(value: string | undefined) {
    vi.stubEnv('OPEN_METEO_API_KEY', value);
    const { isOpenMeteoKeyConfigured } = await import('@/config/server-config.js');
    return isOpenMeteoKeyConfigured();
  }

  it.each([
    ['unset', undefined, false],
    ['blank', ' ', false],
    ['an unsubstituted placeholder', `\${user_config.OPEN_METEO_API_KEY}`, false],
    ['a key', 'fake-key', true],
    ['a key with whitespace around it', ' fake-key\n', true],
  ])('reads the variable when it is %s', async (_label, value, expected) => {
    expect(await readKey(value)).toBe(expected);
  });

  it('reads an invalid key as none without throwing, while the full parse rejects it', async () => {
    expect(await readKey('two words')).toBe(false);
    expect((await refusal()).message).toContain('OPEN_METEO_API_KEY (apiKey)');
  });

  it('reads only its own variable, so an invalid value in another one does not throw', async () => {
    vi.stubEnv('OPENMETEO_DATAFRAME_DROP_ENABLED', 'maybe');
    vi.stubEnv('OPEN_METEO_API_BASE_URL', 'not-a-url');
    expect(await readKey('fake-key')).toBe(true);
  });
});

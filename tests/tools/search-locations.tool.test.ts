/**
 * @fileoverview Tests for openmeteo_search_locations tool.
 * @module tests/tools/search-locations.tool.test
 */

import { JsonRpcErrorCode, rateLimited } from '@cyanheads/mcp-ts-core/errors';
import {
  createMockContext,
  getEnrichment,
  type MockContextLogger,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openmeteoSearchLocationsTool } from '@/mcp-server/tools/definitions/search-locations.tool.js';
import { renderedText } from '../helpers/commonmark.js';
import { firstText } from '../helpers/content.js';
import { wireError } from '../helpers/wire-error.js';

const mockGetGeocode = vi.fn();

vi.mock('@/services/open-meteo/open-meteo-service.js', () => ({
  getOpenMeteoService: () => ({ getGeocode: mockGetGeocode }),
}));

/** Stands in for every counter the tool creates, so a test can count its increments. */
const clampCounter = vi.hoisted(() => ({ add: vi.fn() }));

/** Hands out {@link clampCounter}, recording the metric name each counter is created under. */
const createCounter = vi.hoisted(() => vi.fn((_name: string) => clampCounter));

vi.mock('@cyanheads/mcp-ts-core/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cyanheads/mcp-ts-core/utils')>()),
  createCounter,
}));

const SEATTLE_RESULT = {
  id: 5809844,
  name: 'Seattle',
  latitude: 47.60621,
  longitude: -122.33207,
  elevation: 56.0,
  feature_code: 'PPLA2',
  country_code: 'US',
  country: 'United States',
  admin1: 'Washington',
  admin2: 'King',
  timezone: 'America/Los_Angeles',
  population: 780995,
};

/**
 * Real upstream shape for a continent feature (search "Antarctica"): the API
 * omits country, country_code, admin1, and admin2 entirely for feature_code CONT.
 */
const ANTARCTICA_CONT_RESULT = {
  id: 6255152,
  name: 'Antarctica',
  latitude: -78.15856,
  longitude: 16.40626,
  elevation: 3199.0,
  feature_code: 'CONT',
  timezone: 'Antarctica/Syowa',
  population: 1100,
};

/** Real upstream result for name="上海" under language="zh". */
const SHANGHAI_ZH_RESULT = {
  id: 1796236,
  name: '上海',
  latitude: 31.22222,
  longitude: 121.45806,
  elevation: 12.0,
  feature_code: 'PPLA',
  country_code: 'CN',
  timezone: 'Asia/Shanghai',
  population: 24874500,
  country: '中国',
  admin1: '上海市',
  admin2: '上海市',
};

/** Ambiguous name spanning countries — "Paris" resolves to France and the US. */
const PARIS_FR = {
  id: 2988507,
  name: 'Paris',
  latitude: 48.85341,
  longitude: 2.3488,
  elevation: 42.0,
  feature_code: 'PPLC',
  country_code: 'FR',
  country: 'France',
  admin1: 'Île-de-France',
  admin2: 'Paris',
  timezone: 'Europe/Paris',
  population: 2138551,
};

const PARIS_US = {
  id: 4717560,
  name: 'Paris',
  latitude: 33.66094,
  longitude: -95.55551,
  elevation: 183.0,
  feature_code: 'PPLA2',
  country_code: 'US',
  country: 'United States',
  admin1: 'Texas',
  admin2: 'Lamar',
  timezone: 'America/Chicago',
  population: 25171,
};

describe('openmeteoSearchLocationsTool', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns ranked geocoding results', async () => {
    mockGetGeocode.mockResolvedValue({ results: [SEATTLE_RESULT] });
    const ctx = createMockContext({ errors: openmeteoSearchLocationsTool.errors });
    const input = openmeteoSearchLocationsTool.input.parse({ name: 'Seattle' });
    const result = await openmeteoSearchLocationsTool.handler(input, ctx);

    expect(result.count).toBe(1);
    expect(result.results[0]?.name).toBe('Seattle');
    expect(result.results[0]?.latitude).toBe(47.60621);
    expect(result.results[0]?.timezone).toBe('America/Los_Angeles');
  });

  it('throws no_results with correct code when results key is absent', async () => {
    // API returns {} without results key on no-match — guard: results ?? []
    mockGetGeocode.mockResolvedValue({ generationtime_ms: 0.085 });
    const input = openmeteoSearchLocationsTool.input.parse({ name: 'zzzznotaplace' });
    await expect(wireError(openmeteoSearchLocationsTool, input)).resolves.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: {
        reason: 'no_results',
        // Declared contract recovery flows to the wire (data.recovery.hint)
        recovery: { hint: expect.stringContaining('spelling') },
      },
    });
  });

  it('throws no_results when results array is empty', async () => {
    mockGetGeocode.mockResolvedValue({ results: [], generationtime_ms: 0.1 });
    const ctx = createMockContext({ errors: openmeteoSearchLocationsTool.errors });
    const input = openmeteoSearchLocationsTool.input.parse({ name: 'zzzznotaplace' });
    await expect(openmeteoSearchLocationsTool.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'no_results' },
    });
  });

  it('no_results recovery covers dropping a space-separated or partial qualifier and varying landmark coverage (#124)', async () => {
    mockGetGeocode.mockResolvedValue({ generationtime_ms: 0.1 });
    const input = openmeteoSearchLocationsTool.input.parse({ name: 'Baoding Hebei' });
    const hint = (await wireError(openmeteoSearchLocationsTool, input)).data?.recovery?.hint;
    // Administrative-qualifier strand: drop a space-separated/partial qualifier, or use one exact comma qualifier.
    expect(hint).toMatch(/Baoding/);
    expect(hint).toMatch(/Baoding Hebei/);
    expect(hint).toMatch(/drop|bare place name|qualifier/i);
    // Gazetteer-feature strand: landmark coverage varies (never claims populated places only), fall back to nearest town.
    expect(hint).not.toMatch(/populated places only/i);
    expect(hint).toMatch(/landmark/i);
    expect(hint).toMatch(/nearest town/i);
  });

  it('tool, name, and feature_code descriptions reflect comma qualifiers, IL precedence, landmark coverage, and PPLA vs PPLA2 (#124)', () => {
    const desc = openmeteoSearchLocationsTool.description;
    const nameDesc = openmeteoSearchLocationsTool.input.shape.name.description ?? '';
    const featureDesc =
      openmeteoSearchLocationsTool.output.shape.results.element.shape.feature_code.description ??
      '';

    for (const text of [desc, nameDesc]) {
      expect(text).not.toMatch(/not "Paris, France"/i);
      expect(text).not.toMatch(/populated places only/i);
      expect(text).toMatch(/Paris, France/);
      expect(text).toMatch(/Springfield, IL/);
      expect(text).toMatch(/Baoding Hebei/);
      expect(text).toMatch(/Illinois/);
      expect(text).toMatch(/Israel/);
      expect(text).toMatch(/landmark/i);
    }

    expect(featureDesc).toMatch(/"PPLA"\s*=\s*[^)]*state capital/i);
    expect(featureDesc).toMatch(/"PPLA2"\s*=\s*[^)]*second-level|county seat/i);
    expect(featureDesc).not.toMatch(/"PPLA2"\s*=\s*state capital/i);
  });

  it('no_results recovery names the full-administrative-name and romanized fallback for a short native-script query (#46)', async () => {
    /*
     * Upstream exact-matches a one- or two-character query and prefix-matches anything
     * longer, so "서울" misses even under language "ko" — the indexed name is
     * "서울특별시". The tool's script-inferred retry already covers 3+ character names;
     * the recovery has to name what a caller retries a short one with.
     */
    mockGetGeocode.mockResolvedValue({ generationtime_ms: 0.1 });
    const input = openmeteoSearchLocationsTool.input.parse({ name: '서울' });
    const hint = (await wireError(openmeteoSearchLocationsTool, input)).data?.recovery?.hint;

    expect(hint).toMatch(/one- or two-character|1-2 character/i);
    // Both working next steps: the full administrative name and the romanized name.
    expect(hint).toMatch(/서울특별시/);
    expect(hint).toMatch(/romani[sz]ed/i);
    // Han script is inferred as Chinese, so the Japanese-only name needs its language named.
    expect(hint).toContain('"東京都" with language "ja"');
    // And it must not send the caller back to a language override, which cannot help here.
    expect(hint).toMatch(/language alone/i);
  });

  it.each([
    ['name', () => openmeteoSearchLocationsTool.input.shape.name.description ?? ''],
    ['language', () => openmeteoSearchLocationsTool.input.shape.language.description ?? ''],
  ])('the %s field description carries the short-native-name fallback (#46)', (_field, read) => {
    const text = read();
    expect(text).toMatch(/서울특별시|大阪市/);
    expect(text).toMatch(/romani[sz]ed/i);
  });

  it('the language field description states the three-or-more-character threshold (#46)', () => {
    const text = openmeteoSearchLocationsTool.input.shape.language.description ?? '';
    expect(text).toMatch(/three or more characters/i);
    expect(text).toMatch(/language alone/i);
  });

  it('tolerates results missing country/country_code (continent features)', async () => {
    mockGetGeocode.mockResolvedValue({ results: [ANTARCTICA_CONT_RESULT] });
    const ctx = createMockContext({ errors: openmeteoSearchLocationsTool.errors });
    const input = openmeteoSearchLocationsTool.input.parse({ name: 'Antarctica' });
    const result = await openmeteoSearchLocationsTool.handler(input, ctx);

    expect(result.count).toBe(1);
    expect(result.results[0]?.country).toBeNull();
    expect(result.results[0]?.country_code).toBeNull();
    expect(result.results[0]?.admin1).toBeNull();
    expect(result.results[0]?.timezone).toBe('Antarctica/Syowa');
    // Output schema must accept the sparse shape
    expect(() => openmeteoSearchLocationsTool.output.parse(result)).not.toThrow();
  });

  it('retries once with a script-inferred language when a non-ASCII query misses under default "en"', async () => {
    mockGetGeocode
      .mockResolvedValueOnce({ generationtime_ms: 0.1 }) // en pass: no results key
      .mockResolvedValueOnce({ results: [SHANGHAI_ZH_RESULT] });
    const ctx = createMockContext({ errors: openmeteoSearchLocationsTool.errors });
    const input = openmeteoSearchLocationsTool.input.parse({ name: '上海' });
    const result = await openmeteoSearchLocationsTool.handler(input, ctx);

    expect(mockGetGeocode).toHaveBeenCalledTimes(2);
    expect(mockGetGeocode).toHaveBeenNthCalledWith(1, '上海', 5, 'en', undefined, ctx);
    expect(mockGetGeocode).toHaveBeenNthCalledWith(2, '上海', 5, 'zh', undefined, ctx);
    expect(result.results[0]?.name).toBe('上海');
    expect(result.results[0]?.country_code).toBe('CN');
    expect(result.results[0]?.latitude).toBe(31.22222);
  });

  it('retry path survives sparse results missing country', async () => {
    mockGetGeocode.mockResolvedValueOnce({ generationtime_ms: 0.1 }).mockResolvedValueOnce({
      results: [{ ...SHANGHAI_ZH_RESULT, country: undefined, country_code: undefined }],
    });
    const ctx = createMockContext({ errors: openmeteoSearchLocationsTool.errors });
    const input = openmeteoSearchLocationsTool.input.parse({ name: '上海' });
    const result = await openmeteoSearchLocationsTool.handler(input, ctx);

    expect(result.count).toBe(1);
    expect(result.results[0]?.country).toBeNull();
    expect(result.results[0]?.country_code).toBeNull();
  });

  it('does not retry an ASCII query — throws no_results after one pass', async () => {
    mockGetGeocode.mockResolvedValue({ generationtime_ms: 0.1 });
    const ctx = createMockContext({ errors: openmeteoSearchLocationsTool.errors });
    const input = openmeteoSearchLocationsTool.input.parse({ name: 'zzzznotaplace' });
    await expect(openmeteoSearchLocationsTool.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'no_results' },
    });
    expect(mockGetGeocode).toHaveBeenCalledTimes(1);
  });

  it('does not retry when the caller set a non-default language', async () => {
    mockGetGeocode.mockResolvedValue({ generationtime_ms: 0.1 });
    const ctx = createMockContext({ errors: openmeteoSearchLocationsTool.errors });
    const input = openmeteoSearchLocationsTool.input.parse({ name: '上海', language: 'de' });
    await expect(openmeteoSearchLocationsTool.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'no_results' },
    });
    expect(mockGetGeocode).toHaveBeenCalledTimes(1);
    expect(mockGetGeocode).toHaveBeenCalledWith('上海', 5, 'de', undefined, ctx);
  });

  it('narrows an ambiguous name to the requested country and changes the top match', async () => {
    // Upstream filters to countryCode when set; "Paris" spans FR + US unfiltered.
    mockGetGeocode.mockImplementation((...args: unknown[]) => {
      const country = args[3] as string | undefined;
      return Promise.resolve({ results: country === 'US' ? [PARIS_US] : [PARIS_FR, PARIS_US] });
    });
    const ctx = createMockContext({ errors: openmeteoSearchLocationsTool.errors });

    const unfiltered = await openmeteoSearchLocationsTool.handler(
      openmeteoSearchLocationsTool.input.parse({ name: 'Paris' }),
      ctx,
    );
    const filtered = await openmeteoSearchLocationsTool.handler(
      openmeteoSearchLocationsTool.input.parse({ name: 'Paris', country: 'US' }),
      ctx,
    );

    expect(unfiltered.results[0]?.country_code).toBe('FR');
    expect(filtered.results[0]?.country_code).toBe('US');
    // Identity change, not merely a narrower count.
    expect(filtered.results[0]?.country_code).not.toBe(unfiltered.results[0]?.country_code);
  });

  it('uppercases a lowercase country code before querying upstream', async () => {
    mockGetGeocode.mockResolvedValue({ results: [PARIS_US] });
    const ctx = createMockContext({ errors: openmeteoSearchLocationsTool.errors });
    const input = openmeteoSearchLocationsTool.input.parse({ name: 'Paris', country: 'us' });
    await openmeteoSearchLocationsTool.handler(input, ctx);
    // Lowercase accepted by the schema, normalized to uppercase for the upstream countryCode filter.
    expect(mockGetGeocode).toHaveBeenCalledWith('Paris', 5, 'en', 'US', ctx);
  });

  it('rejects a malformed country code at the schema boundary', () => {
    // Three- and one-letter codes fail validation instead of silently returning no_results.
    expect(() =>
      openmeteoSearchLocationsTool.input.parse({ name: 'Paris', country: 'USA' }),
    ).toThrow();
    expect(() =>
      openmeteoSearchLocationsTool.input.parse({ name: 'Paris', country: 'U' }),
    ).toThrow();
  });

  it.each(['USA', 'Netherlands', 'N'])(
    'rejects country %j with the alpha-2 rule on every surface (#97)',
    async (country) => {
      const rule =
        'country: Must be an ISO 3166-1 alpha-2 code: two letters such as "NL" or "US", not a country name or a three-letter code. Omit country to search globally.';

      const result = await runToolContract(openmeteoSearchLocationsTool, {
        name: 'Utrecht',
        country,
      });

      expect(result.isError).toBe(true);
      const { error } = result.structuredContent as {
        error: { code: number; message: string; data?: { recovery?: { hint: string } } };
      };
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.message).toBe(
        `Input validation error: Invalid arguments for tool openmeteo_search_locations: ${rule}`,
      );
      expect(error.data?.recovery?.hint).toBe(rule);
      expect(firstText(result.content)).toContain(`openmeteo_search_locations: ${rule}`);
      expect(mockGetGeocode).not.toHaveBeenCalled();
    },
  );

  it('validates NL, nl, and Nl alike and sends NL upstream', async () => {
    mockGetGeocode.mockResolvedValue({ results: [PARIS_FR] });

    const results = [];
    for (const country of ['NL', 'nl', 'Nl']) {
      results.push(
        await runToolContract(openmeteoSearchLocationsTool, { name: 'Utrecht', country }),
      );
    }

    expect(mockGetGeocode.mock.calls.map((call) => call.slice(0, 4))).toEqual([
      ['Utrecht', 5, 'en', 'NL'],
      ['Utrecht', 5, 'en', 'NL'],
      ['Utrecht', 5, 'en', 'NL'],
    ]);
    expect(results.map((result) => result.isError === true)).toEqual([false, false, false]);
    expect(results[1]?.structuredContent).toEqual(results[0]?.structuredContent);
    expect(results[2]?.structuredContent).toEqual(results[0]?.structuredContent);
  });

  it('advertises country with its two-letter pattern', () => {
    const advertised = openmeteoSearchLocationsTool.input['~standard'].jsonSchema.input({
      target: 'draft-2020-12',
    }) as { properties: Record<string, unknown> };

    expect(advertised.properties.country).toStrictEqual({
      description:
        'ISO 3166-1 alpha-2 country code (e.g. "US", "FR") to disambiguate places that share a name. Omit for a global search.',
      type: 'string',
      pattern: '^[A-Za-z]{2}$',
    });
  });

  it('normalises nullable fields', async () => {
    const partialResult = {
      ...SEATTLE_RESULT,
      elevation: null,
      population: null,
      admin1: null,
      admin2: null,
    };
    mockGetGeocode.mockResolvedValue({ results: [partialResult] });
    const ctx = createMockContext({ errors: openmeteoSearchLocationsTool.errors });
    const input = openmeteoSearchLocationsTool.input.parse({ name: 'SomePlace' });
    const result = await openmeteoSearchLocationsTool.handler(input, ctx);
    expect(result.results[0]?.elevation).toBeNull();
    expect(result.results[0]?.population).toBeNull();
    expect(result.results[0]?.admin1).toBeNull();
  });

  it('formats results as markdown', () => {
    const blocks = openmeteoSearchLocationsTool.format!({
      results: [
        {
          id: 1,
          name: 'Seattle',
          latitude: 47.6,
          longitude: -122.3,
          elevation: 56,
          timezone: 'America/Los_Angeles',
          country: 'United States',
          country_code: 'US',
          admin1: 'Washington',
          admin2: null,
          population: 780000,
          feature_code: 'PPLA2',
        },
      ],
      count: 1,
    });
    expect(blocks[0]?.type).toBe('text');
    expect(firstText(blocks)).toContain('Seattle');
    expect(firstText(blocks)).toContain('Open-Meteo.com');
  });

  it('format omits country markers instead of rendering null for sparse results', () => {
    const blocks = openmeteoSearchLocationsTool.format!({
      results: [
        {
          id: 6255152,
          name: 'Antarctica',
          latitude: -78.15856,
          longitude: 16.40626,
          elevation: 3199,
          timezone: null,
          country: null,
          country_code: null,
          admin1: null,
          admin2: null,
          population: 1100,
          feature_code: 'CONT',
        },
      ],
      count: 1,
    });
    const text = firstText(blocks) ?? '';
    expect(text).toContain('Antarctica');
    expect(text).not.toContain('null');
    expect(text).not.toContain('undefined');
    expect(text).not.toContain('()');
  });

  it('format renders upstream place text as written under a CommonMark parse', () => {
    const blocks = openmeteoSearchLocationsTool.format!({
      results: [
        {
          id: 1,
          name: '*Star* [Town](x)',
          latitude: 1,
          longitude: 2,
          elevation: null,
          timezone: 'America/Los_Angeles',
          country: 'Land_',
          country_code: 'LD',
          admin1: '`Upper`',
          admin2: null,
          population: null,
          feature_code: 'PPL',
        },
      ],
      count: 1,
    });
    const text = renderedText(firstText(blocks));
    expect(text).toContain('*Star* [Town](x) (LD) — Land_, `Upper` — 1, 2');
    expect(text).toContain('timezone: America/Los_Angeles');
  });
});

describe('openmeteoSearchLocationsTool low-confidence notice (#48)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  /** Live top result for name="Calcutta" — a South African village, not Kolkata. */
  const CALCUTTA_ZA = {
    id: 1004357,
    name: 'Calcutta',
    latitude: -24.7,
    longitude: 30.9,
    elevation: 800.0,
    feature_code: 'PPL',
    country_code: 'ZA',
    country: 'South Africa',
    admin1: 'Mpumalanga',
    admin2: null,
    timezone: 'Africa/Johannesburg',
    population: 35864,
  };

  /** Live top (and only) result for name="Bangalore" — a Karachi neighbourhood. */
  const BANGALORE_TOWN_PK = {
    id: 1184180,
    name: 'Bangalore Town',
    latitude: 24.8717,
    longitude: 67.0839,
    elevation: 12.0,
    feature_code: 'PPLX',
    country_code: 'PK',
    country: 'Pakistan',
    admin1: 'Sindh',
    admin2: null,
    timezone: 'Asia/Karachi',
    population: null,
  };

  const noticeFor = async (results: unknown[], name: string) => {
    mockGetGeocode.mockResolvedValue({ results });
    const ctx = createMockContext({ errors: openmeteoSearchLocationsTool.errors });
    const input = openmeteoSearchLocationsTool.input.parse({ name });
    const result = await openmeteoSearchLocationsTool.handler(input, ctx);
    return { notice: getEnrichment(ctx).notice as string | undefined, result };
  };

  it('declares an enrichment notice field, like the seven weather tools', () => {
    expect(openmeteoSearchLocationsTool.enrichment?.notice).toBeDefined();
    expect(openmeteoSearchLocationsTool.enrichment?.notice?.description ?? '').toMatch(
      /population/i,
    );
  });

  it('flags a null-population top result, naming place, country, and feature_code', async () => {
    const { notice } = await noticeFor([BANGALORE_TOWN_PK], 'Bangalore');
    expect(notice).toContain('Bangalore Town');
    expect(notice).toContain('Pakistan');
    expect(notice).toContain('PPLX');
    expect(notice).toMatch(/no recorded population/i);
    // The caller's own knowledge supplies the modern name — the server holds no table.
    expect(notice).toMatch(/official name/i);
    expect(notice).toMatch(/verify/i);
  });

  it('flags a small-population top result', async () => {
    const { notice } = await noticeFor([CALCUTTA_ZA], 'Calcutta');
    expect(notice).toContain('Calcutta');
    expect(notice).toContain('South Africa');
    expect(notice).toContain('PPL');
    expect(notice).toContain('35,864');
  });

  it('leaves a well-populated top result unflagged', async () => {
    const { notice } = await noticeFor([SEATTLE_RESULT], 'Seattle');
    expect(notice).toBeUndefined();
  });

  it('renders a Markdown-active place name literally in content[] and stores it raw', async () => {
    // `_Calcutta_` between quotes is emphasis to a CommonMark parse unless it is escaped.
    mockGetGeocode.mockResolvedValue({ results: [{ ...CALCUTTA_ZA, name: '_Calcutta_' }] });
    const result = await runToolContract(openmeteoSearchLocationsTool, { name: 'Calcutta' });
    expect(result.isError).toBeFalsy();
    const notice = (result.structuredContent as { notice?: string }).notice;
    expect(notice).toMatch(/^Low-confidence match: the top result "_Calcutta_" \(South Africa, /);
    const trailer = result.content.at(-1);
    expect(renderedText(trailer?.type === 'text' ? trailer.text : '')).toContain(notice);
  });

  it.each([
    ['Bengaluru', 8495492],
    ['Mumbai', 12691836],
    ['Chennai', 4681087],
    ['Kolkata', 4631392],
    ['Beijing', 18960744],
    ['Ho Chi Minh City', 14002598],
    ['Paris', 2138551],
    ['Baoding', 1132000],
    ['Springfield', 166810],
    ['Seattle', 780995],
  ])('%s resolves unflagged at population %d', async (name, population) => {
    const { notice } = await noticeFor([{ ...SEATTLE_RESULT, name, population }], name);
    expect(notice).toBeUndefined();
  });

  it('flags every reproduced exonym miss', async () => {
    for (const [name, population] of [
      ['Bangalore Town', null],
      ['Bombay', null],
      ['Madras', 6662],
      ['Calcutta', 35864],
      ['Peking', null],
      ['Saigon', null],
    ] as [string, number | null][]) {
      const { notice } = await noticeFor([{ ...CALCUTTA_ZA, name, population }], name);
      expect(notice, name).toBeDefined();
    }
  });

  it('does not flag at the threshold, and flags one below it', async () => {
    expect(
      (await noticeFor([{ ...SEATTLE_RESULT, population: 100_000 }], 'X')).notice,
    ).toBeUndefined();
    expect(
      (await noticeFor([{ ...SEATTLE_RESULT, population: 99_999 }], 'X')).notice,
    ).toBeDefined();
  });

  it('reads the top result only — a low-population lead flags despite a large runner-up', async () => {
    const { notice, result } = await noticeFor([CALCUTTA_ZA, SEATTLE_RESULT], 'Calcutta');
    expect(notice).toContain('Calcutta');
    expect(result.count).toBe(2);
  });

  it('is advisory — results and count are untouched, and no_results never fires', async () => {
    const { notice, result } = await noticeFor([BANGALORE_TOWN_PK], 'Bangalore');
    expect(notice).toBeDefined();
    expect(result.count).toBe(1);
    expect(result.results[0]?.name).toBe('Bangalore Town');
    expect(result.results[0]?.latitude).toBe(24.8717);
    expect(() => openmeteoSearchLocationsTool.output.parse(result)).not.toThrow();
  });

  it('names a countryless feature without rendering a null', async () => {
    const { notice } = await noticeFor([ANTARCTICA_CONT_RESULT], 'Antarctica');
    expect(notice).toContain('Antarctica');
    expect(notice).toContain('CONT');
    expect(notice).not.toContain('null');
    expect(notice).not.toContain('undefined');
  });

  it('still throws no_results when nothing matched at all', async () => {
    mockGetGeocode.mockResolvedValue({ generationtime_ms: 0.1 });
    const ctx = createMockContext({ errors: openmeteoSearchLocationsTool.errors });
    const input = openmeteoSearchLocationsTool.input.parse({ name: 'zzzznotaplace' });
    await expect(openmeteoSearchLocationsTool.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'no_results' },
    });
    expect(getEnrichment(ctx).notice).toBeUndefined();
  });

  it('flags a result reached through the script-inferred retry the same way', async () => {
    mockGetGeocode
      .mockResolvedValueOnce({ generationtime_ms: 0.1 })
      .mockResolvedValueOnce({ results: [{ ...SHANGHAI_ZH_RESULT, population: 900 }] });
    const ctx = createMockContext({ errors: openmeteoSearchLocationsTool.errors });
    const input = openmeteoSearchLocationsTool.input.parse({ name: '上海' });
    await openmeteoSearchLocationsTool.handler(input, ctx);
    expect(getEnrichment(ctx).notice).toContain('上海');
  });

  it('format() output is unchanged by the notice — it rides the enrichment trailer', async () => {
    const { result } = await noticeFor([BANGALORE_TOWN_PK], 'Bangalore');
    const text = firstText(openmeteoSearchLocationsTool.format!(result));
    expect(text).toContain('Bangalore Town');
    expect(text).not.toMatch(/official name/i);
  });
});

describe('openmeteoSearchLocationsTool effective_language (#69)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  type SearchResult = Awaited<ReturnType<typeof runToolContract>>;

  const structured = (result: SearchResult) =>
    result.structuredContent as { effective_language?: string; notice?: string; count?: number };

  // content[] read as a client renders it, so assertions survive framework escape and code-span changes.
  const allText = (result: SearchResult) =>
    renderedText(
      result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n'),
    );

  it('declares effective_language as an optional enrichment field', () => {
    const field = openmeteoSearchLocationsTool.enrichment?.effective_language;
    expect(field?.isOptional()).toBe(true);
    expect(field?.description ?? '').toMatch(/name, country, admin1, and admin2/);
  });

  it('reports the inferred language on both surfaces when the retry produced the results', async () => {
    mockGetGeocode
      .mockResolvedValueOnce({ generationtime_ms: 0.1 })
      .mockResolvedValueOnce({ results: [SHANGHAI_ZH_RESULT] });

    const result = await runToolContract(openmeteoSearchLocationsTool, { name: '上海' });

    expect(result.isError).toBeFalsy();
    expect(structured(result).effective_language).toBe('zh');
    expect(allText(result)).toContain('Effective language: zh');
    // results, count, and notice are unchanged by the new field.
    expect(structured(result).count).toBe(1);
    expect(structured(result).notice).toBeUndefined();
  });

  it.each([
    ['ja', 'さっぽろ', { ...SHANGHAI_ZH_RESULT, name: '札幌市' }],
    ['ko', '서울특별시', { ...SHANGHAI_ZH_RESULT, name: '서울특별시' }],
    ['ru', 'Москва', { ...SHANGHAI_ZH_RESULT, name: 'Москва' }],
  ])('reports %s for a %s retry hit', async (language, name, hit) => {
    mockGetGeocode
      .mockResolvedValueOnce({ generationtime_ms: 0.1 })
      .mockResolvedValueOnce({ results: [hit] });

    const result = await runToolContract(openmeteoSearchLocationsTool, { name });

    expect(mockGetGeocode).toHaveBeenNthCalledWith(
      2,
      name,
      5,
      language,
      undefined,
      expect.anything(),
    );
    expect(structured(result).effective_language).toBe(language);
    expect(allText(result)).toContain(`Effective language: ${language}`);
  });

  it('carries no effective_language on a first-pass hit', async () => {
    mockGetGeocode.mockResolvedValue({ results: [SEATTLE_RESULT] });

    const result = await runToolContract(openmeteoSearchLocationsTool, { name: 'Seattle' });

    expect(mockGetGeocode).toHaveBeenCalledTimes(1);
    expect(structured(result)).not.toHaveProperty('effective_language');
    expect(allText(result)).not.toContain('Effective language');
  });

  it('carries no effective_language on a native-script first-pass hit', async () => {
    mockGetGeocode.mockResolvedValue({ results: [SHANGHAI_ZH_RESULT] });

    const result = await runToolContract(openmeteoSearchLocationsTool, { name: '上海' });

    expect(mockGetGeocode).toHaveBeenCalledTimes(1);
    expect(structured(result)).not.toHaveProperty('effective_language');
    expect(allText(result)).not.toContain('Effective language');
  });

  it('carries no effective_language when the caller set the language — one call, no retry', async () => {
    mockGetGeocode.mockResolvedValue({ results: [{ ...SHANGHAI_ZH_RESULT, name: 'Shanghai' }] });

    const result = await runToolContract(openmeteoSearchLocationsTool, {
      name: '上海',
      language: 'de',
    });

    expect(mockGetGeocode).toHaveBeenCalledTimes(1);
    expect(mockGetGeocode).toHaveBeenCalledWith('上海', 5, 'de', undefined, expect.anything());
    expect(structured(result)).not.toHaveProperty('effective_language');
    expect(allText(result)).not.toContain('Effective language');
  });

  it('carries both the notice and effective_language on a low-population retry hit', async () => {
    mockGetGeocode
      .mockResolvedValueOnce({ generationtime_ms: 0.1 })
      .mockResolvedValueOnce({ results: [{ ...SHANGHAI_ZH_RESULT, population: 900 }] });

    const result = await runToolContract(openmeteoSearchLocationsTool, { name: '上海' });

    expect(structured(result).effective_language).toBe('zh');
    expect(structured(result).notice).toContain('Low-confidence match');
    expect(allText(result)).toContain('Effective language: zh');
    expect(allText(result)).toContain('Low-confidence match');
  });

  it('still throws no_results when the retry misses too, with no effective_language', async () => {
    mockGetGeocode.mockResolvedValue({ generationtime_ms: 0.1 });

    const result = await runToolContract(openmeteoSearchLocationsTool, { name: '上海' });

    expect(mockGetGeocode).toHaveBeenCalledTimes(2);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.NotFound, data: { reason: 'no_results' } },
    });
    expect(allText(result)).not.toContain('Effective language');
  });
});

describe('openmeteoSearchLocationsTool count (#102)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  /** A fresh tool module, so its server config parses the `OPENMETEO_CLAMP_LIMITS` stubbed here. */
  async function loadTool(clampLimits: string | undefined) {
    vi.resetModules();
    vi.stubEnv('OPENMETEO_CLAMP_LIMITS', clampLimits);
    return (await import('@/mcp-server/tools/definitions/search-locations.tool.js'))
      .openmeteoSearchLocationsTool;
  }

  /** The `count` property of the inputSchema tools/list advertises, as it crosses the wire. */
  function advertisedCount(tool: typeof openmeteoSearchLocationsTool): unknown {
    const schema = tool.input['~standard'].jsonSchema.input({ target: 'draft-2020-12' }) as {
      properties: Record<string, unknown>;
    };
    return JSON.parse(JSON.stringify(schema.properties.count));
  }

  type SearchResult = Awaited<ReturnType<typeof runToolContract>>;

  const noticeOf = (result: SearchResult) =>
    (result.structuredContent as { notice?: string }).notice;

  /** The notice trailer line in content[], as a CommonMark parse reads it. */
  const trailerOf = (result: SearchResult) => {
    const trailer = result.content.at(-1);
    return renderedText(trailer?.type === 'text' ? trailer.text : '');
  };

  /** The count each upstream call was sent, in call order. */
  const sentCounts = () => mockGetGeocode.mock.calls.map((call) => call[1]);

  /** `n` well-populated places sharing a name, ids 1…n in rank order. */
  const ranked = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      ...SEATTLE_RESULT,
      id: i + 1,
      name: 'Springfield',
      population: 900_000 - i,
    }));

  /** Live rank 11 for Springfield with country US — out of reach at count 10. */
  const SPRINGFIELD_PA = {
    id: 4561407,
    name: 'Springfield',
    latitude: 39.93067,
    longitude: -75.32019,
    elevation: 76.0,
    feature_code: 'PPL',
    country_code: 'US',
    country: 'United States',
    admin1: 'Pennsylvania',
    admin2: 'Delaware',
    timezone: 'America/New_York',
    population: 23363,
  };

  const CLAMPED_500 =
    'count 500 is above the geocoder’s maximum of 100 matches, so 100 was applied.';
  const COUNTRY_REMEDY =
    'The geocoder has no offset, so matches past the 100th are out of reach; set country to search one country’s matches alone.';
  const COUNT_TAIL =
    'Ask for more to reach smaller places that share a common name such as "Springfield" or "Portland": the geocoder has no offset, so a place ranked past count is reached only by a larger count or by setting country.';

  it.each([undefined, 1, 5, 10])(
    'sends count %s and returns the same output as before, with no notice',
    async (count) => {
      const tool = await loadTool(undefined);
      mockGetGeocode.mockResolvedValue({ results: [SEATTLE_RESULT] });

      const result = await runToolContract(tool, {
        name: 'Seattle',
        ...(count === undefined ? {} : { count }),
      });

      expect(mockGetGeocode.mock.calls.map((call) => call.slice(0, 4))).toEqual([
        ['Seattle', count ?? 5, 'en', undefined],
      ]);
      expect(result.structuredContent).toEqual({ results: [SEATTLE_RESULT], count: 1 });
      expect(clampCounter.add).not.toHaveBeenCalled();
    },
  );

  it('reads a count sent as the string "7" as the number 7', async () => {
    const tool = await loadTool(undefined);
    mockGetGeocode.mockResolvedValue({ results: [SEATTLE_RESULT] });

    const result = await runToolContract(tool, { name: 'Seattle', count: '7' as never });

    expect(result.isError).toBeFalsy();
    expect(sentCounts()).toEqual([7]);
  });

  it.each([11, 100])(
    'accepts count %i and returns every row the geocoder ranked',
    async (count) => {
      const tool = await loadTool(undefined);
      const rows = ranked(count);
      rows[10] = SPRINGFIELD_PA;
      mockGetGeocode.mockResolvedValue({ results: rows });

      const result = await runToolContract(tool, { name: 'Springfield', country: 'US', count });

      expect(result.isError).toBeFalsy();
      expect(sentCounts()).toEqual([count]);
      const structured = result.structuredContent as {
        count: number;
        results: { id: number; admin1: string | null }[];
      };
      expect(structured.count).toBe(count);
      expect(structured.results.map((r) => r.id)).toEqual(rows.map((r) => r.id));
      expect(structured.results[10]).toMatchObject({ id: 4561407, admin1: 'Pennsylvania' });
      expect(noticeOf(result)).toBeUndefined();
      expect(firstText(result.content)).toContain('United States, Pennsylvania, Delaware');
    },
  );

  it.each([
    [500, CLAMPED_500],
    [
      1e20,
      'count 100000000000000000000 is above the geocoder’s maximum of 100 matches, so 100 was applied.',
    ],
  ])('lowers count %d to 100 and says so on both surfaces', async (count, clamped) => {
    const tool = await loadTool(undefined);
    mockGetGeocode.mockResolvedValue({ results: ranked(100) });

    const result = await runToolContract(tool, { name: 'Springfield', country: 'US', count });

    expect(result.isError).toBeFalsy();
    expect(sentCounts()).toEqual([100]);
    expect(result.structuredContent).toMatchObject({ count: 100, notice: clamped });
    expect(trailerOf(result)).toBe(clamped);
  });

  it('names country as the way past the 100th match only when country was not set', async () => {
    const tool = await loadTool(undefined);
    mockGetGeocode.mockResolvedValue({ results: ranked(100) });

    const global = await runToolContract(tool, { name: 'Springfield', count: 500 });
    const inCountry = await runToolContract(tool, {
      name: 'Springfield',
      country: 'US',
      count: 500,
    });

    expect(noticeOf(global)).toBe(`${CLAMPED_500} ${COUNTRY_REMEDY}`);
    expect(trailerOf(global)).toBe(`${CLAMPED_500} ${COUNTRY_REMEDY}`);
    expect(noticeOf(inCountry)).toBe(CLAMPED_500);
  });

  it('logs one info line and adds one to the clamp counter per clamped call, and neither at 100', async () => {
    const tool = await loadTool(undefined);
    expect(createCounter.mock.calls.map(([name]) => name)).toEqual([
      'openmeteo.search_locations.count_clamped',
    ]);
    mockGetGeocode.mockResolvedValue({ results: ranked(100) });
    const call = async (count: number) => {
      const ctx = createMockContext({ errors: tool.errors });
      await tool.handler(tool.input.parse({ name: 'Springfield', count }), ctx);
      const lowered = (ctx.log as MockContextLogger).calls.filter(
        (c) => c.msg === 'Geocode count lowered to the geocoder maximum',
      );
      return { lowered, enrichment: getEnrichment(ctx) };
    };

    clampCounter.add.mockClear();
    const clamped = await call(500);
    expect(clamped.lowered).toEqual([
      {
        level: 'info',
        msg: 'Geocode count lowered to the geocoder maximum',
        data: expect.objectContaining({ requested: 500, applied: 100 }),
      },
    ]);
    expect(clampCounter.add).toHaveBeenCalledTimes(1);
    expect(clampCounter.add).toHaveBeenCalledWith(1);

    clampCounter.add.mockClear();
    const atCap = await call(100);
    expect(atCap.lowered).toEqual([]);
    expect(clampCounter.add).not.toHaveBeenCalled();
    expect(atCap.enrichment).toEqual({});
  });

  it('composes the clamp and the low-confidence advisory into one notice on both surfaces', async () => {
    const tool = await loadTool(undefined);
    mockGetGeocode.mockResolvedValue({ results: [SPRINGFIELD_PA, ...ranked(99)] });

    const result = await runToolContract(tool, {
      name: 'Springfield',
      country: 'US',
      count: 500,
    });

    const notice = noticeOf(result) ?? '';
    expect(notice.startsWith(`${CLAMPED_500} Low-confidence match: `)).toBe(true);
    expect(notice).toContain(
      'the top result "Springfield" (United States, feature_code PPL) has a population of 23,363',
    );
    expect(trailerOf(result)).toBe(notice);
  });

  it('sends the applied count on the script-inferred language retry', async () => {
    const tool = await loadTool(undefined);
    mockGetGeocode
      .mockResolvedValueOnce({ generationtime_ms: 0.1 })
      .mockResolvedValueOnce({ results: [SHANGHAI_ZH_RESULT] });

    const result = await runToolContract(tool, { name: '上海', count: 500 });

    expect(result.isError).toBeFalsy();
    expect(mockGetGeocode.mock.calls.map((call) => call.slice(1, 3))).toEqual([
      [100, 'en'],
      [100, 'zh'],
    ]);
  });

  it('advertises a default of 5 and no maximum while clamping is on', async () => {
    expect(advertisedCount(await loadTool(undefined))).toStrictEqual({
      default: 5,
      type: 'integer',
      minimum: 1,
      description: `Matches to return, most relevant first. Default 5; a larger value returns at most 100 and says so. ${COUNT_TAIL}`,
    });
  });

  it('advertises maximum 100 when OPENMETEO_CLAMP_LIMITS=false', async () => {
    expect(advertisedCount(await loadTool('false'))).toStrictEqual({
      default: 5,
      type: 'integer',
      minimum: 1,
      maximum: 100,
      description: `Matches to return, most relevant first. Default 5, at most 100. ${COUNT_TAIL}`,
    });
  });

  it('rejects a count above 100 when OPENMETEO_CLAMP_LIMITS=false, naming the maximum, before any request', async () => {
    const tool = await loadTool('false');
    for (const count of [101, 500, 1e20]) {
      const err = await wireError(tool, { name: 'Springfield', count });
      expect(err.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(err.message).toContain('count: Too big: expected number to be <=100');
    }
    expect(mockGetGeocode).not.toHaveBeenCalled();
  });

  it('accepts count 100 when OPENMETEO_CLAMP_LIMITS=false', async () => {
    const tool = await loadTool('false');
    mockGetGeocode.mockResolvedValue({ results: ranked(100) });

    const result = await runToolContract(tool, { name: 'Springfield', count: 100 });

    expect(result.isError).toBeFalsy();
    expect(sentCounts()).toEqual([100]);
    expect(noticeOf(result)).toBeUndefined();
  });

  it.each([
    ['on', undefined],
    ['off', 'false'],
  ])('rejects count 0 and 2.5 with clamping %s, before any request', async (_mode, clampLimits) => {
    const tool = await loadTool(clampLimits);
    for (const [count, problem] of [
      [0, 'count: Too small: expected number to be >=1'],
      [2.5, 'count: Invalid input: expected int, received number'],
    ] as const) {
      const err = await wireError(tool, { name: 'Springfield', count });
      expect(err.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(err.message).toContain(problem);
    }
    expect(mockGetGeocode).not.toHaveBeenCalled();
  });

  it.each([
    ['on', undefined],
    ['off', 'false'],
  ])(
    'rejects a fraction on the integer rule alone and a count below 1 on the floor alone, with clamping %s, before any request',
    async (_mode, clampLimits) => {
      const tool = await loadTool(clampLimits);
      const NOT_INT = 'Invalid input: expected int, received number';
      const BELOW_FLOOR = 'Too small: expected number to be >=1';
      for (const [count, issueCode, problem] of [
        [0.5, 'invalid_type', NOT_INT],
        [-0.5, 'invalid_type', NOT_INT],
        [-1.5, 'invalid_type', NOT_INT],
        [1e-7, 'invalid_type', NOT_INT],
        [2.5, 'invalid_type', NOT_INT],
        [101.5, 'invalid_type', NOT_INT],
        [0, 'too_small', BELOW_FLOOR],
        [-1, 'too_small', BELOW_FLOOR],
        [-1e20, 'too_small', BELOW_FLOOR],
      ] as const) {
        const parsed = tool.input.safeParse({ name: 'Springfield', count });
        expect(
          parsed.error?.issues.map(({ code, path, message }) => ({ code, path, message })),
        ).toEqual([{ code: issueCode, path: ['count'], message: problem }]);
        const err = await wireError(tool, { name: 'Springfield', count });
        expect(err.code).toBe(JsonRpcErrorCode.InvalidParams);
        expect(err.message).toBe(
          `Input validation error: Invalid arguments for tool openmeteo_search_locations: count: ${problem}`,
        );
      }
      expect(mockGetGeocode).not.toHaveBeenCalled();
    },
  );

  it('states the 100 cap, never the old 1–10 range, in the tool and notice descriptions', async () => {
    const tool = await loadTool(undefined);
    expect(tool.description).toContain('default 5, at most 100');
    expect(tool.description).not.toMatch(/up to 10 |1–10/);
    expect(tool.enrichment?.notice?.description ?? '').toContain(
      'when count was above the geocoder’s maximum of 100',
    );
  });
});

describe('openmeteoSearchLocationsTool language normalization and extra qualifiers (#125)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  /** Live upstream capture for Munich under language="de". */
  const MUNICH_DE = {
    id: 2867714,
    name: 'München',
    latitude: 48.13743,
    longitude: 11.57549,
    elevation: 524.0,
    feature_code: 'PPLA',
    country_code: 'DE',
    timezone: 'Europe/Berlin',
    population: 1505005,
    country: 'Deutschland',
    admin1: 'Bayern',
    admin2: 'Regierungsbezirk Oberbayern',
  };

  /** Live upstream capture for Munich under language="pt". */
  const MUNICH_PT = {
    id: 2867714,
    name: 'Munique',
    latitude: 48.13743,
    longitude: 11.57549,
    elevation: 524.0,
    feature_code: 'PPLA',
    country_code: 'DE',
    timezone: 'Europe/Berlin',
    population: 1505005,
    country: 'Alemanha',
    admin1: 'Baviera',
    admin2: 'Upper Bavaria',
  };

  /** Live upstream capture for Munich under English fallback. */
  const MUNICH_EN = {
    id: 2867714,
    name: 'Munich',
    latitude: 48.13743,
    longitude: 11.57549,
    elevation: 524.0,
    feature_code: 'PPLA',
    country_code: 'DE',
    timezone: 'Europe/Berlin',
    population: 1505005,
    country: 'Germany',
    admin1: 'Bavaria',
    admin2: 'Upper Bavaria',
  };

  /** Live upstream capture for "Berlin, Germany, France" (France dropped upstream). */
  const BERLIN_DE = {
    id: 2950159,
    name: 'Berlin',
    latitude: 52.52437,
    longitude: 13.41053,
    elevation: 74.0,
    feature_code: 'PPLC',
    country_code: 'DE',
    timezone: 'Europe/Berlin',
    population: 3426354,
    country: 'Germany',
    admin1: 'State of Berlin',
  };

  /** Live upstream capture for "Paris, Texas, United States" (United States dropped upstream). */
  const PARIS_TX = {
    id: 4717560,
    name: 'Paris',
    latitude: 33.66094,
    longitude: -95.55551,
    elevation: 183.0,
    feature_code: 'PPLA2',
    country_code: 'US',
    timezone: 'America/Chicago',
    population: 24782,
    country: 'United States',
    admin1: 'Texas',
    admin2: 'Lamar',
  };

  type SearchResult = Awaited<ReturnType<typeof runToolContract>>;

  const noticeOf = (result: SearchResult) =>
    (result.structuredContent as { notice?: string }).notice;

  const trailerOf = (result: SearchResult) => {
    const trailer = result.content.at(-1);
    return renderedText(trailer?.type === 'text' ? trailer.text : '');
  };

  it.each([
    ['DE', 'de', MUNICH_DE],
    ['de-DE', 'de', MUNICH_DE],
    ['  de-DE  ', 'de', MUNICH_DE],
    ['pt_BR', 'pt', MUNICH_PT],
    ['zh-Hans-CN', 'zh', SHANGHAI_ZH_RESULT],
    ['ast', 'ast', MUNICH_EN],
    ['YUE_HK', 'yue', SHANGHAI_ZH_RESULT],
    ['', 'en', MUNICH_EN],
    ['   ', 'en', MUNICH_EN],
    ['EN', 'en', MUNICH_EN],
    ['en-US', 'en', MUNICH_EN],
  ])('normalizes language %j to %j with no notice', async (rawLanguage, expectedSent, fixture) => {
    mockGetGeocode.mockResolvedValue({ results: [fixture] });

    const result = await runToolContract(openmeteoSearchLocationsTool, {
      name: 'Munich',
      language: rawLanguage,
      count: 1,
    });

    expect(result.isError).toBeFalsy();
    expect(mockGetGeocode).toHaveBeenCalledTimes(1);
    expect(mockGetGeocode.mock.calls[0]?.[2]).toBe(expectedSent);
    expect(noticeOf(result)).toBeUndefined();
  });

  it.each(['!!!', 'a', 'english', '12', '-de', '_en', 'dë'])(
    'falls back invalid language %j to "en" with a notice quoting it on both surfaces',
    async (badLanguage) => {
      mockGetGeocode.mockResolvedValue({ results: [MUNICH_EN] });

      const result = await runToolContract(openmeteoSearchLocationsTool, {
        name: 'Munich',
        language: badLanguage,
        count: 1,
      });

      expect(result.isError).toBeFalsy();
      expect(mockGetGeocode).toHaveBeenCalledTimes(1);
      expect(mockGetGeocode.mock.calls[0]?.[2]).toBe('en');
      const notice = noticeOf(result);
      expect(notice).toBeDefined();
      expect(notice).toContain(`"${badLanguage}"`);
      expect(notice).toMatch(/English/);
      expect(trailerOf(result)).toBe(notice);
    },
  );

  it.each(['EN', 'en-US', '', '   '])(
    'runs the script-inferred retry when language %j resolves cleanly to "en"',
    async (rawLanguage) => {
      mockGetGeocode
        .mockResolvedValueOnce({ generationtime_ms: 0.1 })
        .mockResolvedValueOnce({ results: [SHANGHAI_ZH_RESULT] });

      const result = await runToolContract(openmeteoSearchLocationsTool, {
        name: '上海',
        language: rawLanguage,
      });

      expect(result.isError).toBeFalsy();
      expect(mockGetGeocode).toHaveBeenCalledTimes(2);
      expect(mockGetGeocode.mock.calls.map((c) => c[2])).toEqual(['en', 'zh']);
      expect(result.structuredContent).toMatchObject({ effective_language: 'zh' });
      expect(noticeOf(result)).toBeUndefined();
    },
  );

  it('skips the script-inferred retry when language fell back to "en" from an invalid value', async () => {
    mockGetGeocode.mockResolvedValue({ generationtime_ms: 0.1 });

    const err = await wireError(openmeteoSearchLocationsTool, {
      name: '上海',
      language: '!!!',
    });

    expect(err.code).toBe(JsonRpcErrorCode.NotFound);
    expect(err.data?.reason).toBe('no_results');
    expect(mockGetGeocode).toHaveBeenCalledTimes(1);
    expect(mockGetGeocode.mock.calls[0]?.[2]).toBe('en');
  });

  it.each(['temperature_2m\ud800', 'en-\ud800', '\udc00'])(
    'rejects a lone UTF-16 surrogate in language %j before any request, naming language',
    async (badLanguage) => {
      const err = await wireError(openmeteoSearchLocationsTool, {
        name: 'Seattle',
        language: badLanguage,
      });

      expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(err.message).toBe(
        'language contains a lone UTF-16 surrogate (half of a surrogate pair), which cannot be sent in a request URL. Remove it, or send the whole character.',
      );
      expect(mockGetGeocode).not.toHaveBeenCalled();
    },
  );

  it('emits a notice quoting dropped text after a second comma in name', async () => {
    mockGetGeocode.mockResolvedValue({ results: [BERLIN_DE] });

    const result = await runToolContract(openmeteoSearchLocationsTool, {
      name: 'Berlin, Germany, France',
      count: 1,
    });

    expect(result.isError).toBeFalsy();
    expect(mockGetGeocode).toHaveBeenCalledTimes(1);
    expect(mockGetGeocode.mock.calls[0]?.[0]).toBe('Berlin, Germany, France');
    const notice = noticeOf(result);
    expect(notice).toBeDefined();
    expect(notice).toContain('"France"');
    expect(trailerOf(result)).toBe(notice);
  });

  it('composes the dropped-qualifier notice with the low-confidence advisory on "Paris, Texas, United States"', async () => {
    mockGetGeocode.mockResolvedValue({ results: [PARIS_TX] });

    const result = await runToolContract(openmeteoSearchLocationsTool, {
      name: 'Paris, Texas, United States',
      count: 1,
    });

    expect(result.isError).toBeFalsy();
    const notice = noticeOf(result) ?? '';
    expect(notice).toContain('"United States"');
    expect(notice).toContain('Low-confidence match:');
    expect(trailerOf(result)).toBe(notice);
  });

  it.each(['Paris, France', 'Berlin, Germany, ', 'Berlin, Germany,   '])(
    'adds no dropped-qualifier notice for %j',
    async (name) => {
      mockGetGeocode.mockResolvedValue({ results: [BERLIN_DE] });

      const result = await runToolContract(openmeteoSearchLocationsTool, {
        name,
        count: 1,
      });

      expect(result.isError).toBeFalsy();
      expect(noticeOf(result)).toBeUndefined();
    },
  );

  it('keeps Markdown-active text in language and dropped qualifier raw in structuredContent.notice and escaped in content[]', async () => {
    mockGetGeocode.mockResolvedValue({ results: [BERLIN_DE] });
    const badLang = '*not_a_lang* [click](https://example.com)';
    const dropped = '**France** _extra_ `code`';

    const result = await runToolContract(openmeteoSearchLocationsTool, {
      name: `Berlin, Germany, ${dropped}`,
      language: badLang,
      count: 1,
    });

    expect(result.isError).toBeFalsy();
    const notice = noticeOf(result);
    expect(notice).toBeDefined();
    expect(notice).toContain(`"${badLang}"`);
    expect(notice).toContain(`"${dropped}"`);

    const trailer = result.content.at(-1);
    const rawTrailer = trailer?.type === 'text' ? trailer.text : '';
    expect(rawTrailer).not.toContain(`"${badLang}"`);
    expect(rawTrailer).not.toContain(`"${dropped}"`);
    expect(renderedText(rawTrailer)).toBe(notice);
  });

  it('updates language and notice descriptions while keeping existing string schemas unchanged', () => {
    const langDesc = openmeteoSearchLocationsTool.input.shape.language.description ?? '';
    const noticeDesc = openmeteoSearchLocationsTool.enrichment?.notice?.description ?? '';
    expect(langDesc).toMatch(/falls back to English or the native name/i);
    expect(langDesc).toMatch(/primary subtag/i);
    expect(noticeDesc).toMatch(/language/i);
    expect(noticeDesc).toMatch(/second comma/i);

    const schema = openmeteoSearchLocationsTool.input['~standard'].jsonSchema.input({
      target: 'draft-2020-12',
    }) as { properties: Record<string, Record<string, unknown>> };
    expect(schema.properties.language).toMatchObject({ type: 'string', default: 'en' });
    expect(schema.properties.name).toMatchObject({ type: 'string', minLength: 1, maxLength: 100 });
  });

  describe('running time over caller-sized language values (#125)', () => {
    const BASE = 5_000;
    const LARGEST = 320_000;
    const CPU_MICROS_PER_CHAR = 4;

    async function asyncCpuMicrosPerCall(fn: () => Promise<void>, calls: number): Promise<number> {
      const measure = async (n: number) => {
        const before = process.threadCpuUsage();
        for (let i = 0; i < n; i++) await fn();
        const after = process.threadCpuUsage();
        return after.user - before.user + (after.system - before.system);
      };
      const estimate = Math.max(await measure(1), 1);
      const perBatch = Math.max(1, Math.min(calls, Math.floor(1_000_000 / (5 * estimate))));
      let least = Number.POSITIVE_INFINITY;
      for (let batch = 0; batch < 5; batch++) {
        least = Math.min(least, Math.max(await measure(perBatch), 1) / perBatch);
      }
      return least;
    }

    const SHAPES: [string, (size: number) => string][] = [
      [
        'a single long line ending in a break',
        (size) => `!${'§1*x'.repeat(Math.floor(size / 4))}\n!`,
      ],
      ['breaks throughout', (size) => `!${' *\r\n'.repeat(Math.floor(size / 4))}!`],
    ];

    it.each(SHAPES)(
      'stays linear across normalization and notice rendering on %s',
      async (_shape, build) => {
        mockGetGeocode.mockResolvedValue({ results: [MUNICH_EN] });
        const timeAt = (size: number) => {
          const language = build(size);
          return asyncCpuMicrosPerCall(
            async () => {
              await runToolContract(openmeteoSearchLocationsTool, {
                name: 'Munich',
                language,
                count: 1,
              });
            },
            Math.max(4, Math.ceil(200_000 / size)),
          );
        };

        const base = await timeAt(BASE);
        expect(base).toBeLessThan(BASE * CPU_MICROS_PER_CHAR);
        let atLargest = base;
        for (let size = BASE * 2; size <= LARGEST; size *= 2) {
          atLargest = await timeAt(size);
          expect(atLargest, `${size} characters`).toBeLessThan(size * CPU_MICROS_PER_CHAR);
        }

        const span = LARGEST / BASE;
        expect(atLargest / base).toBeLessThan(4 * span);
      },
      0,
    );
  });
});

describe('openmeteoSearchLocationsTool name cleaning (#139)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  /** Live match for "Rangli  Rangliot", which the index holds with two spaces. */
  const RANGLI_RANGLIOT = {
    id: 8740494,
    name: 'Rangli  Rangliot',
    latitude: 27.02948,
    longitude: 88.35692,
    elevation: 1386,
    feature_code: 'PPLL',
    country_code: 'IN',
    timezone: 'Asia/Kolkata',
    country: 'India',
    admin1: 'West Bengal',
    admin2: 'Darjeeling',
  };

  /** A geocoder that holds one entry, found only by its exact spelling and language. */
  const holdOnly = (spelling: string, place: unknown, language = 'en') =>
    mockGetGeocode.mockImplementation((name: string, _count: number, lang: string) =>
      Promise.resolve(name === spelling && lang === language ? { results: [place] } : {}),
    );

  /** Name and language of each request sent, in order. */
  const sent = () => mockGetGeocode.mock.calls.map((call) => [call[0], call[2]]);

  const noticeOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    (result.structuredContent as { notice?: string }).notice;

  it.each([
    ['two spaces', 'New  York', 'New York'],
    ['a tab', 'New\tYork', 'New York'],
    ['a newline', 'New\nYork', 'New York'],
    ['CRLF', 'New\r\nYork', 'New York'],
    ['two non-breaking spaces', 'New\u00a0\u00a0York', 'New York'],
    ['U+202F narrow non-breaking space', 'New\u202fYork', 'New York'],
    ['U+2028 line separator', 'New\u2028York', 'New York'],
    ['U+0085 next line', 'New\u0085York', 'New York'],
    ['U+200B zero-width space', 'New\u200bYork', 'New York'],
    ['U+2060 word joiner', 'New\u2060York', 'New York'],
    ['U+FEFF byte-order mark', 'New\ufeffYork', 'New York'],
    ['U+200E at both ends', '\u200eNew York\u200e', 'New York'],
    ['U+200F at both ends', '\u200fNew York\u200f', 'New York'],
    ['U+FEFF at both ends', '\ufeffNew York\ufeff', 'New York'],
    ['a bidirectional isolate', '\u2068New York\u2069', 'New York'],
    ['a bidirectional embedding', '\u202aNew York\u202c', 'New York'],
    ['U+061C Arabic letter mark', '\u061cNew York', 'New York'],
    ['several kinds at once', '\u2068 New \u00a0\t\u200b York\u2069 \n', 'New York'],
    ['a doubled space before a qualifier', 'San  Francisco, CA', 'San Francisco, CA'],
    ['a doubled space inside a qualifier', 'Concord, New  Hampshire', 'Concord, New Hampshire'],
  ])('sends one request with single spaces for %s', async (_case, typed, cleaned) => {
    holdOnly(cleaned, SEATTLE_RESULT);

    const result = await runToolContract(openmeteoSearchLocationsTool, { name: typed });

    expect(result.isError).toBeFalsy();
    expect(sent()).toEqual([[cleaned, 'en']]);
    expect(result.structuredContent).toEqual({ results: [SEATTLE_RESULT], count: 1 });
  });

  it.each([
    ['a zero-width non-joiner', '\u0633\u064a\u200c\u0633\u062e\u062a'],
    ['a zero-width joiner', '\u0d28\u0d4d\u200d\u0d31\u0d46'],
    ['a hyphen and an apostrophe', "Bishop's-Stortford"],
  ])('sends a name holding %s as typed', async (_case, name) => {
    holdOnly(name, SEATTLE_RESULT);
    await runToolContract(openmeteoSearchLocationsTool, { name });
    expect(sent()).toEqual([[name, 'en']]);
  });

  it('sends the name as typed once the cleaned one finds nothing, and advises on that result', async () => {
    holdOnly('Rangli  Rangliot', RANGLI_RANGLIOT);

    const result = await runToolContract(openmeteoSearchLocationsTool, {
      name: 'Rangli  Rangliot',
      country: 'in',
      count: 3,
    });

    expect(mockGetGeocode.mock.calls.map((call) => call.slice(0, 4))).toEqual([
      ['Rangli Rangliot', 3, 'en', 'IN'],
      ['Rangli  Rangliot', 3, 'en', 'IN'],
    ]);
    expect(result.structuredContent).toMatchObject({ count: 1, results: [{ id: 8740494 }] });
    expect(noticeOf(result)).toMatch(/^Low-confidence match: the top result "Rangli {2}Rangliot" /);
  });

  it('fails as no_results after both spellings miss, quoting the name as typed', async () => {
    mockGetGeocode.mockResolvedValue({ generationtime_ms: 0.1 });

    const err = await wireError(openmeteoSearchLocationsTool, { name: ' No  Such\u200bPlace ' });

    expect(err.data?.reason).toBe('no_results');
    expect(err.message).toBe('No places found matching " No  Such\u200bPlace ".');
    expect(sent()).toEqual([
      ['No Such Place', 'en'],
      [' No  Such\u200bPlace ', 'en'],
    ]);
  });

  it.each([
    ['unchanged', 'Rangli Rangliot'],
    ['changed at its ends', '\u200e  Rangli Rangliot \n'],
  ])('sends a name that misses once when cleaning left it %s', async (_case, name) => {
    mockGetGeocode.mockResolvedValue({ generationtime_ms: 0.1 });

    const err = await wireError(openmeteoSearchLocationsTool, { name });

    expect(err.data?.reason).toBe('no_results');
    expect(err.message).toBe(`No places found matching "${name}".`);
    expect(sent()).toEqual([['Rangli Rangliot', 'en']]);
  });

  it('fails with the as-typed request’s own error, not no_results', async () => {
    mockGetGeocode
      .mockResolvedValueOnce({ generationtime_ms: 0.1 })
      .mockRejectedValueOnce(
        rateLimited('Open-Meteo rate limit reached.', { reason: 'rate_limited' }),
      );

    const err = await wireError(openmeteoSearchLocationsTool, { name: 'Rangli  Rangliot' });

    expect(err.code).toBe(JsonRpcErrorCode.RateLimited);
    expect(err.data?.reason).toBe('rate_limited');
    expect(mockGetGeocode).toHaveBeenCalledTimes(2);
  });

  it('retries a native-script name in its own language with the cleaned name, after the as-typed one', async () => {
    holdOnly('上海 市', SHANGHAI_ZH_RESULT, 'zh');

    const result = await runToolContract(openmeteoSearchLocationsTool, { name: '上海 \u3000市' });

    expect(sent()).toEqual([
      ['上海 市', 'en'],
      ['上海 \u3000市', 'en'],
      ['上海 市', 'zh'],
    ]);
    expect(result.structuredContent).toMatchObject({ count: 1, effective_language: 'zh' });
  });

  it('sends a native-script name as typed in its own language too, once the cleaned one misses there', async () => {
    // Live match for "Пацова  Слобода", which the Russian index holds with two spaces.
    const PATSAVA_SLABADA = {
      id: 623749,
      name: 'Пацова  Слобода',
      latitude: 53.2927,
      longitude: 29.3953,
      elevation: 167,
      feature_code: 'PPL',
      country_code: 'BY',
      timezone: 'Europe/Minsk',
      country: 'Беларусь',
      admin1: 'Могилевская область',
    };
    holdOnly('Пацова  Слобода', PATSAVA_SLABADA, 'ru');

    const result = await runToolContract(openmeteoSearchLocationsTool, { name: 'Пацова  Слобода' });

    expect(sent()).toEqual([
      ['Пацова Слобода', 'en'],
      ['Пацова  Слобода', 'en'],
      ['Пацова Слобода', 'ru'],
      ['Пацова  Слобода', 'ru'],
    ]);
    expect(result.structuredContent).toMatchObject({ count: 1, effective_language: 'ru' });
  });

  it('skips the as-typed request for a native-script name cleaned only at its ends', async () => {
    holdOnly('上海', SHANGHAI_ZH_RESULT, 'zh');
    await runToolContract(openmeteoSearchLocationsTool, { name: '\u200f上海\u3000' });
    expect(sent()).toEqual([
      ['上海', 'en'],
      ['上海', 'zh'],
    ]);
  });

  it('skips the language retry when the as-typed name is found', async () => {
    holdOnly('上海  市', SHANGHAI_ZH_RESULT);
    const result = await runToolContract(openmeteoSearchLocationsTool, { name: '上海  市' });
    expect(sent()).toEqual([
      ['上海 市', 'en'],
      ['上海  市', 'en'],
    ]);
    expect(result.structuredContent).not.toHaveProperty('effective_language');
  });

  it('reads the ignored text after a second comma from the cleaned name', async () => {
    mockGetGeocode.mockResolvedValue({ results: [SEATTLE_RESULT] });
    const search = async (name: string) =>
      noticeOf(await runToolContract(openmeteoSearchLocationsTool, { name }));

    expect(await search('Seattle, WA, United  \u200bStates')).toContain(
      'so "United States" after the second comma was ignored',
    );
    expect(await search('Seattle, WA,\u200b\u2060')).toBeUndefined();
  });

  const BLANK_RECOVERY =
    'Start name with the place name or postal code, written with at least one letter or number ("Paris", "98101"), and put any qualifier after a comma ("Paris, France").';

  it.each([
    ['a space', ' '],
    ['a comma', ','],
    ['two commas', ',,'],
    ['a qualifier with no place', ', Paris'],
    ['a symbol before a qualifier', '\u2605, Paris'],
    ['punctuation', '???'],
    ['an emoji', '\u{1f5fd}'],
    ['invisible characters', '\u200b\u2060\u2068\u2069'],
  ])('fails %s as blank_name before any request', async (_case, name) => {
    clampCounter.add.mockClear();

    const err = await wireError(openmeteoSearchLocationsTool, { name, count: 500 });

    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data?.reason).toBe('blank_name');
    expect(err.data?.recovery?.hint).toBe(BLANK_RECOVERY);
    expect(err.message).toBe(
      `name "${name}" holds no place to search for: the text before any comma needs at least one letter or number.`,
    );
    expect(mockGetGeocode).not.toHaveBeenCalled();
    expect(clampCounter.add).not.toHaveBeenCalled();
  });

  it.each(['東京都', '98101', '१२३', '９８１０１', 'Å', '?a', '\u30121'])(
    'still sends %s',
    async (name) => {
      mockGetGeocode.mockResolvedValue({ results: [SEATTLE_RESULT] });
      const result = await runToolContract(openmeteoSearchLocationsTool, { name });
      expect(result.isError).toBeFalsy();
      expect(sent()).toEqual([[name, 'en']]);
    },
  );
});

describe('openmeteoSearchLocationsTool postal codes (#142)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  /** Live rank 1 for "9810": the geocoder matched the start of 98101. */
  const SEATTLE_POSTAL = { ...SEATTLE_RESULT, postcodes: ['98101', '98102', '98103'] };

  /** Live rank 2 for "9810". */
  const NAZARETH_BE = {
    id: 2790433,
    name: 'Nazareth',
    latitude: 50.95686,
    longitude: 3.59425,
    elevation: 12,
    feature_code: 'PPL',
    country_code: 'BE',
    timezone: 'Europe/Brussels',
    population: 10890,
    postcodes: ['9810'],
    country: 'Belgium',
    admin1: 'Flanders',
    admin2: 'East Flanders',
  };

  /** Live rank 1 for "100 Mile House": a name, on a place with no `postcodes`. */
  const HUNDRED_MILE_HOUSE = {
    id: 5881639,
    name: '100 Mile House',
    latitude: 51.64982,
    longitude: -121.28594,
    elevation: 928,
    feature_code: 'PPL',
    country_code: 'CA',
    timezone: 'America/Vancouver',
    population: 1980,
    country: 'Canada',
    admin1: 'British Columbia',
    admin2: 'Cariboo Regional District',
  };

  const LOW_CONFIDENCE_100_MILE =
    'Low-confidence match: the top result "100 Mile House" (Canada, feature_code PPL) has a population of 1,980, below the 100,000 this tool reads as a confident city match. Verify the coordinates before passing them to a weather tool. If the query was a historic or colonial exonym, the index may hold no entry for it at all and has returned an unrelated feature — retry with the place’s current official name.';

  type SearchArgs = Parameters<typeof runToolContract<typeof openmeteoSearchLocationsTool>>[1];

  /** Runs a search against `results` and returns its notice, checked to read the same on both surfaces. */
  const search = async (args: SearchArgs, results: unknown[]) => {
    mockGetGeocode.mockResolvedValue({ results });
    const result = await runToolContract(openmeteoSearchLocationsTool, args);
    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as {
      count: number;
      notice?: string;
      results: Record<string, unknown>[];
    };
    if (structured.notice !== undefined) {
      const trailer = result.content.at(-1);
      expect(renderedText(trailer?.type === 'text' ? trailer.text : '').split('\n')).toContain(
        structured.notice,
      );
    }
    return { ...structured, text: firstText(result.content) };
  };

  it('returns every row in upstream order without its postcodes', async () => {
    const { count, results, text } = await search({ name: '9810', country: 'BE' }, [
      SEATTLE_POSTAL,
      NAZARETH_BE,
    ]);
    const { postcodes: _postcodes, ...nazareth } = NAZARETH_BE;
    expect(count).toBe(2);
    expect(results).toEqual([SEATTLE_RESULT, nazareth]);
    expect(text).not.toContain('98102');
  });

  it.each([
    [
      'a city with postal codes',
      'Paris',
      { ...PARIS_FR, postcodes: ['75001', '75002'] },
      undefined,
    ],
    [
      'a name that starts with a number',
      '100 Mile House',
      HUNDRED_MILE_HOUSE,
      LOW_CONFIDENCE_100_MILE,
    ],
  ])('says nothing about postal codes on %s', async (_case, name, place, expected) => {
    expect((await search({ name }, [place])).notice).toBe(expected);
  });

  /** Every other notice a call can raise, for a `count` of 500, `language` "!!!", and "BC" after a second comma. */
  const OTHER_PARTS =
    'count 500 is above the geocoder’s maximum of 100 matches, so 100 was applied. Unrecognized language "!!!" — expected a two- or three-letter ISO 639 code (e.g. "en", "de", "zh"), so results are in English ("en"). The geocoder uses only one qualifier after a comma, so "BC" after the second comma was ignored; use the country input to filter by country alongside an administrative qualifier.';

  it('composes the clamp, language, second-comma, and low-confidence parts in that order', async () => {
    const { notice } = await search(
      { name: '100 Mile House, Canada, BC', count: 500, language: '!!!', country: 'CA' },
      [HUNDRED_MILE_HOUSE],
    );
    expect(notice).toBe(`${OTHER_PARTS} ${LOW_CONFIDENCE_100_MILE}`);
  });

  /** Live rank 1 for "SW1": a longer code, on a town too small to be a confident match. */
  const MORTLAKE = {
    ...NAZARETH_BE,
    id: 11551058,
    name: 'Mortlake',
    country_code: 'GB',
    country: 'United Kingdom',
    population: 10919,
    postcodes: ['SW14'],
  };

  /** Live only match for "SW1A". */
  const WESTMINSTER_ABBEY = {
    ...MORTLAKE,
    id: 11591738,
    name: 'Westminster Abbey',
    population: undefined,
    postcodes: ['SW1A'],
  };

  /** Live rank 1 for "4730 010", stored with a hyphen. */
  const POVOA_DURA = {
    ...NAZARETH_BE,
    id: 2735770,
    name: 'Póvoa Dura',
    country_code: 'PT',
    country: 'Portugal',
    population: undefined,
    postcodes: ['4730-010'],
  };

  const CHECK_COUNTRY =
    'One code can exist in several countries, so check the country of the result you use, or set the country input.';
  const SEATTLE_EXACT = 'matched postal code 98101 of the top result, "Seattle" (United States).';

  it.each([
    ['98101', SEATTLE_POSTAL, `"98101" ${SEATTLE_EXACT}`],
    ['98101, US', SEATTLE_POSTAL, `"98101" ${SEATTLE_EXACT}`],
    [' 98101\u200b , US', SEATTLE_POSTAL, `"98101" ${SEATTLE_EXACT}`],
    ['９８１０１', SEATTLE_POSTAL, `"９８１０１" ${SEATTLE_EXACT}`],
    [
      'SW1A',
      WESTMINSTER_ABBEY,
      '"SW1A" matched postal code SW1A of the top result, "Westminster Abbey" (United Kingdom).',
    ],
    [
      'sw1a',
      WESTMINSTER_ABBEY,
      '"sw1a" matched postal code SW1A of the top result, "Westminster Abbey" (United Kingdom).',
    ],
    [
      '4730 010',
      POVOA_DURA,
      '"4730 010" matched postal code 4730-010 of the top result, "Póvoa Dura" (Portugal).',
    ],
    [
      '4730\u2013010',
      POVOA_DURA,
      '"4730\u2013010" matched postal code 4730-010 of the top result, "Póvoa Dura" (Portugal).',
    ],
    [
      '9810',
      { ...NAZARETH_BE, country: undefined },
      '"9810" matched postal code 9810 of the top result, "Nazareth".',
    ],
  ])(
    'names the code the top result holds for %j, with no exonym advisory',
    async (name, place, said) => {
      expect((await search({ name }, [place])).notice).toBe(
        `Postal-code match: ${said} ${CHECK_COUNTRY}`,
      );
    },
  );

  it('names the longer code on top and the first later result holding the exact one', async () => {
    const eke = { ...NAZARETH_BE, id: 2798882, name: 'Eke' };
    const { notice } = await search({ name: '9810' }, [SEATTLE_POSTAL, MORTLAKE, NAZARETH_BE, eke]);
    expect(notice).toBe(
      `Postal-code match: "9810" matched the start of a longer postal code, 98101, of the top result, "Seattle" (United States). Result 3, "Nazareth" (Belgium), has postal code 9810 itself. ${CHECK_COUNTRY}`,
    );
  });

  it('prefers an exact code over a longer one listed before it on the same place', async () => {
    const both = { ...SEATTLE_POSTAL, postcodes: ['98101', '9810'] };
    expect((await search({ name: '9810', country: 'US' }, [both, NAZARETH_BE])).notice).toBe(
      'Postal-code match: "9810" matched postal code 9810 of the top result, "Seattle" (United States).',
    );
  });

  const SW1_ONLY_LONGER =
    'Postal-code match: "SW1" matched the start of a longer postal code, SW14, of the top result, "Mortlake" (United Kingdom). No returned result has postal code "SW1" itself, so if that is the full code, search the town name instead.';

  it('says no result holds the searched code when every match is a longer one', async () => {
    const { notice } = await search({ name: 'SW1' }, [MORTLAKE, { ...MORTLAKE, id: 2 }]);
    expect(notice).toBe(`${SW1_ONLY_LONGER} ${CHECK_COUNTRY}`);
  });

  it('leaves out the country request when country is set, whatever matched', async () => {
    const noticeIn = async (name: string, country: string, places: unknown[]) =>
      (await search({ name, country }, places)).notice;

    expect(await noticeIn('98101', 'us', [SEATTLE_POSTAL])).toBe(
      `Postal-code match: "98101" ${SEATTLE_EXACT}`,
    );
    expect(await noticeIn('SW1', 'GB', [MORTLAKE])).toBe(SW1_ONLY_LONGER);
    expect(await noticeIn('9810', 'BE', [{ ...SEATTLE_RESULT, name: '9810' }, NAZARETH_BE])).toBe(
      'The top result does not match "9810" by postal code, but 1 later result does. Result 2, "Nazareth" (Belgium), has postal code 9810.',
    );
  });

  it('counts later matches, names the exact one first, and keeps the top result’s own advisory', async () => {
    const { notice } = await search({ name: '9810' }, [
      HUNDRED_MILE_HOUSE,
      SEATTLE_POSTAL,
      NAZARETH_BE,
    ]);
    expect(notice).toBe(
      `The top result does not match "9810" by postal code, but 2 later results do. Result 3, "Nazareth" (Belgium), has postal code 9810. ${CHECK_COUNTRY} ${LOW_CONFIDENCE_100_MILE}`,
    );
  });

  it('names a longer later code when no later result holds the exact one', async () => {
    const { notice } = await search({ name: 'SW1' }, [SEATTLE_POSTAL, MORTLAKE]);
    expect(notice).toBe(
      `The top result does not match "SW1" by postal code, but 1 later result does. Result 2, "Mortlake" (United Kingdom), has postal code SW14. ${CHECK_COUNTRY}`,
    );
  });

  it.each([
    ['no postcodes key', {}],
    ['a null postcodes', { postcodes: null }],
    ['an empty postcodes', { postcodes: [] }],
    ['only codes the searched one is longer than', { postcodes: ['981', '9810'] }],
    ['the searched text inside a code, not at its start', { postcodes: ['A98101'] }],
  ])('does not match a result with %s', async (_case, extra) => {
    expect((await search({ name: '98101' }, [{ ...SEATTLE_RESULT, ...extra }])).notice).toBe(
      undefined,
    );
  });

  it('composes with the clamp, language, and second-comma parts', async () => {
    const { notice } = await search(
      { name: '4730 010, Braga, BC', count: 500, language: '!!!', country: 'PT' },
      [POVOA_DURA],
    );
    expect(notice).toBe(
      `${OTHER_PARTS} Postal-code match: "4730 010" matched postal code 4730-010 of the top result, "Póvoa Dura" (Portugal).`,
    );
  });

  it('reads postal codes on results the as-typed request found', async () => {
    const place = { ...NAZARETH_BE, postcodes: ['98  10'] };
    mockGetGeocode.mockResolvedValueOnce({ generationtime_ms: 0.1 });
    const { notice } = await search({ name: '98  10', country: 'BE' }, [place]);
    expect(mockGetGeocode).toHaveBeenCalledTimes(2);
    expect(notice).toBe(
      'Postal-code match: "98 10" matched postal code 98  10 of the top result, "Nazareth" (Belgium).',
    );
  });

  it('reads postal codes on results the native-script retry found', async () => {
    const place = { ...SHANGHAI_ZH_RESULT, population: 900, postcodes: ['京101000'] };
    mockGetGeocode.mockResolvedValueOnce({ generationtime_ms: 0.1 });
    const { notice } = await search({ name: '京101000' }, [place]);
    expect(mockGetGeocode.mock.calls.map((call) => call[2])).toEqual(['en', 'zh']);
    expect(notice).toBe(
      `Postal-code match: "京101000" matched postal code 京101000 of the top result, "上海" (中国). ${CHECK_COUNTRY}`,
    );
  });

  it('no_results suggests spelling out abbreviations and the town behind a postal code, and never names St', async () => {
    mockGetGeocode.mockResolvedValue({ generationtime_ms: 0.1 });
    const err = await wireError(openmeteoSearchLocationsTool, { name: '10115', country: 'DE' });
    const hint = err.data?.recovery?.hint ?? '';
    expect(err.data?.reason).toBe('no_results');
    expect(hint).toContain(
      'Spell out an abbreviation inside the place name ("Mount", not "Mt"; "Fort", not "Ft"). Postal-code coverage is partial, so if a postal code misses, search the town name instead.',
    );
    expect(hint).not.toMatch(/"St\.?"/);
  });

  it('the tool and name descriptions say postal codes are accepted, partial, and paired with country', () => {
    for (const text of [
      openmeteoSearchLocationsTool.description,
      openmeteoSearchLocationsTool.input.shape.name.description,
    ]) {
      expect(text).toMatch(/postal code/);
      expect(text).toContain(
        'Postal-code coverage is partial and varies by country, whatever the code’s format; set country with a postal code, because one code can exist in several countries.',
      );
    }
    expect(openmeteoSearchLocationsTool.enrichment?.notice?.description).toMatch(/postal code/);
  });
});

describe('openmeteoSearchLocationsTool argument aliases (#145)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetGeocode.mockResolvedValue({ results: [SEATTLE_RESULT] });
  });

  /** The name, count, language, and country each geocoder request was sent. */
  const requests = () => mockGetGeocode.mock.calls.map((call) => call.slice(0, 4));

  it.each([
    ['query', { query: 'Seattle' }, ['Seattle', 5, 'en', undefined]],
    ['countryCode', { name: 'Seattle', countryCode: 'us' }, ['Seattle', 5, 'en', 'US']],
    ['country_code', { name: 'Seattle', country_code: 'US' }, ['Seattle', 5, 'en', 'US']],
    ['limit', { name: 'Seattle', limit: 3 }, ['Seattle', 3, 'en', undefined]],
    [
      'query, countryCode, and limit together',
      { query: 'Seattle', countryCode: 'US', limit: '3' },
      ['Seattle', 3, 'en', 'US'],
    ],
    [
      'query, country_code, and limit together',
      { query: 'Seattle', country_code: 'US', limit: 3, language: 'de' },
      ['Seattle', 3, 'de', 'US'],
    ],
  ])('sends %s as the input it stands for', async (_label, args, request) => {
    const result = await runToolContract(openmeteoSearchLocationsTool, args as never);

    expect(result.isError).toBeFalsy();
    expect(requests()).toEqual([request]);
    expect(result.structuredContent).toMatchObject({ results: [{ id: 5809844 }], count: 1 });
    expect(firstText(result.content)).toContain('**Seattle** (US)');
  });

  it('lowers limit 150 to 100 with the notice count 150 gets', async () => {
    const viaAlias = await runToolContract(openmeteoSearchLocationsTool, {
      query: 'Seattle',
      limit: 150,
    } as never);
    const viaCount = await runToolContract(openmeteoSearchLocationsTool, {
      name: 'Seattle',
      count: 150,
    });

    expect(requests()).toEqual([
      ['Seattle', 100, 'en', undefined],
      ['Seattle', 100, 'en', undefined],
    ]);
    expect(viaAlias.structuredContent).toMatchObject({
      notice: expect.stringMatching(/^count 150 is above the geocoder’s maximum of 100 matches/),
    });
    expect(viaAlias.structuredContent).toEqual(viaCount.structuredContent);
    expect(viaAlias.content).toEqual(viaCount.content);
  });

  it.each([
    ['countryCode', { name: 'Utrecht', countryCode: 'USA' }, /country: Must be an ISO 3166-1/],
    ['limit', { name: 'Utrecht', limit: 0 }, /count: Too small: expected number to be >=1/],
    ['query', { query: '' }, /name: Too small/],
  ])('holds %s to the rule of its input', async (_alias, args, problem) => {
    const error = await wireError(openmeteoSearchLocationsTool, args as never);

    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.message).toMatch(problem);
    expect(mockGetGeocode).not.toHaveBeenCalled();
  });

  it.each([
    ['query', 'name', { name: 'Seattle', query: 'Tacoma' }],
    ['countryCode', 'country', { name: 'Seattle', country: 'US', countryCode: 'CA' }],
    ['country_code', 'country', { name: 'Seattle', country: 'US', country_code: 'CA' }],
    ['limit', 'count', { name: 'Seattle', count: 5, limit: 10 }],
  ])('rejects %s sent beside %s', async (alias, input, args) => {
    const error = await wireError(openmeteoSearchLocationsTool, args as never);

    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.data?.recovery?.hint).toBe(
      `${alias} is an alias of ${input}; send one of them, not both.`,
    );
    expect(mockGetGeocode).not.toHaveBeenCalled();
  });

  it('advertises only the declared inputs', () => {
    const schema = openmeteoSearchLocationsTool.input['~standard'].jsonSchema.input({
      target: 'draft-2020-12',
    }) as { properties: Record<string, unknown>; required?: string[] };

    expect(Object.keys(schema.properties)).toEqual(['name', 'country', 'count', 'language']);
    expect(schema.required).toEqual(['name']);
  });
});

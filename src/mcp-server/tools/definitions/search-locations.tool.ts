/**
 * @fileoverview Tool: openmeteo_search_locations — resolve a place name or postal code to ranked coordinate matches.
 * Required prerequisite for weather tools, which take coordinates not place names.
 * @module mcp-server/tools/definitions/search-locations
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, validationError } from '@cyanheads/mcp-ts-core/errors';
import { createCounter, escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import { getOpenMeteoService } from '@/services/open-meteo/open-meteo-service.js';
import type { GeocodingResult } from '@/services/open-meteo/types.js';
import { integerCheck } from '../integer-check.js';
import { composeNotice, renderNotice } from '../response-notice.js';
import {
  RATE_LIMITED_ERROR,
  REQUEST_TOO_LONG_ERROR,
  UPSTREAM_REJECTED_ERROR,
  UPSTREAM_TIMEOUT_ERROR,
  UPSTREAM_UNAVAILABLE_ERROR,
} from '../upstream-error.js';

/**
 * Infer a geocoding language from the dominant script of the query. The API
 * matches `name` against the localized name index for the requested language,
 * so a native-script query under language="en" finds nothing. Kana is checked
 * before Han — Japanese text mixes both, Chinese never contains Kana.
 */
const SCRIPT_LANGUAGES: [RegExp, string][] = [
  [/\p{Script=Hiragana}|\p{Script=Katakana}/u, 'ja'],
  [/\p{Script=Hangul}/u, 'ko'],
  [/\p{Script=Han}/u, 'zh'],
  [/\p{Script=Cyrillic}/u, 'ru'],
  [/\p{Script=Arabic}/u, 'ar'],
  [/\p{Script=Greek}/u, 'el'],
  [/\p{Script=Hebrew}/u, 'he'],
  [/\p{Script=Thai}/u, 'th'],
  [/\p{Script=Devanagari}/u, 'hi'],
];

function inferLanguageFromScript(name: string): string | undefined {
  return SCRIPT_LANGUAGES.find(([pattern]) => pattern.test(name))?.[1];
}

/** Primary language subtag accepted by Open-Meteo's geocoding index: 2 or 3 ASCII letters. */
const PRIMARY_LANGUAGE_SUBTAG = /^[a-z]{2,3}$/;

interface NormalizedLanguage {
  /** True when `raw` resolved cleanly to `"en"` (omitted, blank, `"EN"`, `"en-US"`), enabling script retry. */
  readonly allowScriptRetry: boolean;
  /** Normalized language code sent to Open-Meteo (`"en"` on fallback). */
  readonly language: string;
  /** Notice when `raw` could not be normalized to a 2–3 letter primary subtag. */
  readonly notice?: string;
}

/**
 * Normalize caller-supplied `language` to a lowercase two- or three-letter primary
 * subtag. Rejects lone UTF-16 surrogates before normalization so invalid surrogate
 * sequences still fail validation naming `language` before any upstream request.
 * Blank values resolve cleanly to `"en"` with no notice; any other value whose primary
 * subtag (before `-` or `_`) is not 2–3 ASCII letters falls back to `"en"` with a notice
 * quoting the raw value and disables the script-inferred retry.
 */
function normalizeLanguage(raw: string): NormalizedLanguage {
  if (!raw.isWellFormed()) {
    throw validationError(
      'language contains a lone UTF-16 surrogate (half of a surrogate pair), which cannot be sent in a request URL. Remove it, or send the whole character.',
    );
  }
  const trimmed = raw.trim();
  if (trimmed === '') return { language: 'en', allowScriptRetry: true };

  // Inspect only up to index 4: a primary subtag longer than 3 chars cannot match 2–3 letters.
  let sep = -1;
  const bound = Math.min(trimmed.length, 4);
  for (let i = 0; i < bound; i++) {
    const ch = trimmed.charCodeAt(i);
    if (ch === 45 /* - */ || ch === 95 /* _ */) {
      sep = i;
      break;
    }
  }
  const primary = (sep === -1 ? trimmed.slice(0, 4) : trimmed.slice(0, sep)).toLowerCase();
  if (PRIMARY_LANGUAGE_SUBTAG.test(primary)) {
    return { language: primary, allowScriptRetry: primary === 'en' };
  }
  return {
    language: 'en',
    allowScriptRetry: false,
    notice: `Unrecognized language "${raw}" — expected a two- or three-letter ISO 639 code (e.g. "en", "de", "zh"), so results are in English ("en").`,
  };
}

/**
 * A run of whitespace and of characters that render as nothing. `\s` covers the Unicode
 * spaces, line breaks, and U+FEFF; U+0085, the zero-width space, the word joiner, and the
 * bidirectional controls that surround text copied from a right-to-left page are outside
 * it. The zero-width joiner and non-joiner stay out: some scripts spell words with them.
 */
const SEPARATOR_RUN = /[\s\u0085\u200B\u2060\p{Bidi_Control}]+/gu;

/**
 * `text` with each {@link SEPARATOR_RUN} as one space, and trimmed. The geocoder compares
 * whitespace inside a name literally, so "New  York" finds nothing until it is cleaned.
 */
function collapseSeparators(text: string): string {
  return text.replace(SEPARATOR_RUN, ' ').trim();
}

/** The part of `name` the geocoder searches for: the text before the first comma, trimmed. */
function searchedText(name: string): string {
  const comma = name.indexOf(',');
  return (comma === -1 ? name : name.slice(0, comma)).trim();
}

/**
 * Non-blank text after a second comma in `name`, trimmed, or `undefined` when absent.
 *
 * Open-Meteo's geocoder reads only the place name before the first comma and one
 * qualifier between the first and second comma, discarding everything after the second.
 */
function extraQualifier(name: string): string | undefined {
  const first = name.indexOf(',');
  if (first === -1) return;
  const second = name.indexOf(',', first + 1);
  if (second === -1) return;
  const dropped = name.slice(second + 1).trim();
  return dropped === '' ? undefined : dropped;
}

/**
 * Population at or above which the top match is treated as a confident city hit.
 *
 * The upstream index owns matching, and it answers a historic or colonial exonym with a
 * non-empty result set that does not contain the modern city at all — "Bangalore" returns
 * a Karachi neighbourhood, "Calcutta" a South African village of 35,864, "Madras" a town
 * in Oregon. Nothing about those responses is an error, so `no_results` never fires and
 * re-ranking cannot help: the intended city is absent from the candidates, not outranked
 * within them. Population is the one signal that separates them — every reproduced miss
 * came back null or under 36,000, while every correctly-resolving query checked, down to
 * the smallest, came back at 780,995 or above.
 *
 * 100,000 sits with room on both sides of that gap — roughly three times the largest
 * observed miss and an eighth of the smallest observed correct match — and reads as a
 * plain rule rather than a number fitted to the sample. A genuine small-town query
 * (Leavenworth, Washington) trips it too; that costs the caller one advisory sentence and
 * nothing else, since the notice never alters `results` or `count`.
 */
const CONFIDENT_MATCH_POPULATION = 100_000;

/**
 * `text` in the form the geocoder indexes and searches postal codes in: lowercase, with
 * full-width characters as their ASCII ones and every dash as a space.
 */
function foldPostalCode(text: string): string {
  return collapseSeparators(text)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\p{Pd}/gu, ' ');
}

/** One of a place's own postal codes that the searched text matched. */
interface PostalCodeMatch {
  /** The code as GeoNames writes it. */
  readonly code: string;
  /** False when `code` only starts with the searched text. */
  readonly exact: boolean;
}

/** The code in `postcodes` that equals `folded`, else the first that starts with it. */
function matchPostalCode(
  postcodes: GeocodingResult['postcodes'],
  folded: string,
): PostalCodeMatch | undefined {
  let longer: string | undefined;
  for (const code of postcodes ?? []) {
    const own = foldPostalCode(code);
    if (own === folded) return { code, exact: true };
    if (own.startsWith(folded)) longer ??= code;
  }
  return longer === undefined ? undefined : { code: longer, exact: false };
}

/** What a response says about the results that `name` matched by postal code. */
interface PostalCodeAdvisory {
  readonly notice: string;
  /** True when the top result is one of them. */
  readonly onTop: boolean;
}

/**
 * Describe which results `searched` matched by postal code, or `undefined` when none did.
 *
 * The geocoder indexes a place's postal codes beside its names and matches both by prefix,
 * so a code can return a place whose own code is only longer: "9810" ranks Seattle (98101)
 * above Nazareth, Belgium (9810). The results' own codes are the only sign of it, since no
 * input format separates a code from a name such as "100 Mile House".
 */
function describePostalCodeMatches(
  results: readonly GeocodingResult[],
  searched: string,
  countrySet: boolean,
): PostalCodeAdvisory | undefined {
  const folded = foldPostalCode(searched);
  const matches = results.flatMap(({ name, country, postcodes }, index) => {
    const match = matchPostalCode(postcodes, folded);
    return match ? [{ ...match, index, place: `"${name}"${country ? ` (${country})` : ''}` }] : [];
  });
  const [first] = matches;
  if (!first) return;

  const exact = matches.find((match) => match.exact);
  const onTop = first.index === 0;
  let found: string;
  if (!onTop) {
    const { code, index, place } = exact ?? first;
    found = `The top result does not match "${searched}" by postal code, but ${matches.length} later ${matches.length === 1 ? 'result does' : 'results do'}. Result ${index + 1}, ${place}, has postal code ${code}.`;
  } else if (first.exact) {
    found = `Postal-code match: "${searched}" matched postal code ${first.code} of the top result, ${first.place}.`;
  } else {
    const holder = exact
      ? `Result ${exact.index + 1}, ${exact.place}, has postal code ${exact.code} itself.`
      : `No returned result has postal code "${searched}" itself, so if that is the full code, search the town name instead.`;
    found = `Postal-code match: "${searched}" matched the start of a longer postal code, ${first.code}, of the top result, ${first.place}. ${holder}`;
  }
  return {
    onTop,
    notice: countrySet
      ? found
      : `${found} One code can exist in several countries, so check the country of the result you use, or set the country input.`,
  };
}

/** Matches a call returns when it passes no `count`. */
const DEFAULT_COUNT = 5;

/**
 * Most matches one call returns: the geocoder's own page maximum. It answers `count=101`
 * with HTTP 400 "Parameter count must be between 1 and 100." and has no offset, so a
 * place it ranks past this is out of reach whatever the call asks for.
 */
const MAX_COUNT = 100;

function countDescription(): string {
  const bound = getServerConfig().clampLimits
    ? `Default ${DEFAULT_COUNT}; a larger value returns at most ${MAX_COUNT} and says so.`
    : `Default ${DEFAULT_COUNT}, at most ${MAX_COUNT}.`;
  return `Matches to return, most relevant first. ${bound} Ask for more to reach smaller places that share a common name such as "Springfield" or "Portland": the geocoder has no offset, so a place ranked past count is reached only by a larger count or by setting country.`;
}

/** Calls whose `count` was lowered to {@link MAX_COUNT}. */
const countClamped = createCounter(
  'openmeteo.search_locations.count_clamped',
  'openmeteo_search_locations calls whose count was lowered to the geocoder maximum',
  '{calls}',
);

/** Normalize raw API results — coalesce fields the API omits on sparse features. */
function normalizeResults(results: readonly GeocodingResult[]) {
  return results.map((r) => ({
    id: r.id,
    name: r.name,
    latitude: r.latitude,
    longitude: r.longitude,
    elevation: r.elevation ?? null,
    timezone: r.timezone ?? null,
    country: r.country ?? null,
    country_code: r.country_code ?? null,
    admin1: r.admin1 ?? null,
    admin2: r.admin2 ?? null,
    population: r.population ?? null,
    feature_code: r.feature_code,
  }));
}

export const openmeteoSearchLocationsTool = tool('openmeteo_search_locations', {
  description:
    'Resolve a place name or postal code to ranked coordinate matches with country, region, elevation, timezone, and population. Required prerequisite for name-based queries — all weather tools take latitude/longitude, not place names. Search by a bare place name ("Paris", "Mount Rainier") or with one exact qualifier after a comma: a country name, a two-letter country code, a first-level administrative area, or that area’s abbreviation ("Paris, France", "Springfield, IL"). Only the text between the first and second comma is used; a space-separated suffix ("Baoding Hebei") or partial qualifier ("Springfield, Illin") can miss. An abbreviation that is also a country code reads as the administrative area ("IL" is Illinois, not Israel), so use the country input (ISO 3166-1 alpha-2, e.g. "US", "IL") for unambiguous country filtering and read admin1 and country on each ranked result. Populated places, countries, and some landmarks are indexed, though landmark coverage varies. Postal-code coverage is partial and varies by country, whatever the code’s format; set country with a postal code, because one code can exist in several countries. Returns up to count matches (default 5, at most 100), ranked by population and relevance.',
  annotations: { readOnlyHint: true, idempotentHint: true },

  errors: [
    {
      reason: 'no_results',
      code: JsonRpcErrorCode.NotFound,
      when: 'The search returned no matching places.',
      recovery:
        'If a space-separated or partial qualifier was folded into name ("Baoding Hebei", "Springfield, Illin"), drop it to search the bare place name ("Baoding") or use one exact comma qualifier ("Springfield, IL", "Paris, France") — or use the country input and read admin1 on the results to disambiguate. A one- or two-character native-script name ("서울", "大阪", "東京") is matched only against an index entry of exactly that length, so retry with the full administrative name ("서울특별시", "大阪市", or "東京都" with language "ja") or the romanized name ("Seoul", "Osaka", "Tokyo") — setting language alone will not resolve it. Landmark and physical-feature coverage varies (e.g. "Mount Rainier" resolves, while "Sahara Desert" and "Banzai Pipeline" do not), so if a landmark misses, search the nearest town or city instead. Spell out an abbreviation inside the place name ("Mount", not "Mt"; "Fort", not "Ft"). Postal-code coverage is partial, so if a postal code misses, search the town name instead. Otherwise check the spelling.',
      retryable: false,
    },
    {
      reason: 'blank_name',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The text before the first comma in name has no letter or number: name is blank, starts with a comma, or holds only punctuation or symbols.',
      recovery:
        'Start name with the place name or postal code, written with at least one letter or number ("Paris", "98101"), and put any qualifier after a comma ("Paris, France").',
      retryable: false,
    },
    {
      reason: 'input_rejected',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Open-Meteo answered HTTP 400 with its error envelope, rejecting a value this call sent.',
      recovery:
        "The message quotes Open-Meteo's reason when it gave one. Correct the input it points to — name, count, country, or language — and call again; the same arguments are rejected the same way.",
      retryable: false,
      thrownBy: 'service',
    },
    RATE_LIMITED_ERROR,
    UPSTREAM_UNAVAILABLE_ERROR,
    UPSTREAM_TIMEOUT_ERROR,
    UPSTREAM_REJECTED_ERROR,
    {
      ...REQUEST_TOO_LONG_ERROR,
      // name and country are bounded, so language is the one input that can lengthen the URL.
      recovery:
        'The URL this call builds is longer than Open-Meteo accepts, and the same arguments are refused the same way. Set language to a short ISO 639-1 code such as "en" or "de", or omit it to use "en".',
    },
  ],

  // Names with one meaning here: the usual ones for search text and a result cap, and Open-Meteo's
  // own countryCode, which also covers the country_code this tool's results carry.
  inputAliases: { query: 'name', countryCode: 'country', limit: 'count' },

  input: z.object({
    name: z
      .string()
      .min(1)
      .max(100)
      .describe(
        'Place name or postal code to search — a bare city, region, or landmark ("Seattle", "Mount Rainier"), a postal code ("98101"), or a name followed by one exact comma qualifier: a country name, two-letter country code, first-level administrative area, or its abbreviation ("Paris, France", "Springfield, IL"). Only text between the first and second comma is used; text after a second comma is ignored and reported in notice. Avoid space-separated suffixes ("Baoding", not "Baoding Hebei") or partial qualifiers ("Springfield, Illin"). An abbreviation that is also a country code reads as the administrative area ("IL" is Illinois, not Israel); use the country input for unambiguous country filtering. Landmark coverage varies. Postal-code coverage is partial and varies by country, whatever the code’s format; set country with a postal code, because one code can exist in several countries. A one- or two-character native-script name ("서울", "大阪") needs the full administrative name ("서울특별시", "大阪市") or the romanized name ("Seoul", "Osaka") — see the language field. Weather tools require coordinates — use the lat/lon from this result.',
      ),
    country: z
      .string()
      .regex(/^[A-Za-z]{2}$/, {
        error:
          'Must be an ISO 3166-1 alpha-2 code: two letters such as "NL" or "US", not a country name or a three-letter code. Omit country to search globally.',
      })
      .optional()
      .describe(
        'ISO 3166-1 alpha-2 country code (e.g. "US", "FR") to disambiguate places that share a name. Omit for a global search.',
      ),
    /**
     * The shape of openmeteo_dataframe_query's `limit`: the advertised `maximum` and the
     * description are getters read each time the schema is emitted, and the strict-mode
     * bound is a `.check()` read at parse time, so all three follow OPENMETEO_CLAMP_LIMITS
     * rather than its state at import. The integer rule is {@link integerCheck}, and the
     * `type` meta keeps the advertised `integer` that `.int()` would give.
     */
    count: z
      .number()
      .check(integerCheck)
      .min(1)
      .check((ctx) => {
        if (!getServerConfig().clampLimits && ctx.value > MAX_COUNT) {
          ctx.issues.push({
            code: 'too_big',
            origin: 'number',
            maximum: MAX_COUNT,
            inclusive: true,
            input: ctx.value,
          });
        }
      })
      .meta({
        type: 'integer',
        get maximum() {
          return getServerConfig().clampLimits ? undefined : MAX_COUNT;
        },
        get description() {
          return countDescription();
        },
      })
      .default(DEFAULT_COUNT),
    language: z
      .string()
      .default('en')
      .describe(
        'Language for matching and returning place names (two- or three-letter ISO 639 code, e.g., "en", "de", "zh"; trimmed, lowercased, and cut on "-" or "_" to the primary subtag, so "DE", "de-DE", "pt_BR", and "zh-Hans-CN" resolve to "de", "pt", and "zh"). A code without translations falls back to English or the native name. Blank values use "en"; a value whose primary subtag is not two or three ASCII letters falls back to "en" and is reported in notice. The API matches name against the localized index for this language, so set it to match the script of name — e.g. language "zh" for "上海", "ru" for "Москва". This resolves a native-script name of three or more characters, which is matched by normalized prefix; a one- or two-character name must equal an index entry exactly, so setting language alone will not find "서울" or "大阪" — retry those with the full administrative name ("서울특별시", "大阪市") or the romanized name ("Seoul", "Osaka"). Default "en"; a query in a recognized non-Latin script (CJK, Hangul, Cyrillic, Arabic, Greek, Hebrew, Thai, Devanagari) that misses under a clean "en" selection (omitted, blank, "EN", "en-US") is retried once with the language inferred from its script, and effective_language on the response names that language when the retry supplied the results.',
      ),
  }),

  output: z.object({
    results: z
      .array(
        z
          .object({
            id: z.number().describe('Open-Meteo place ID — stable reference for this location'),
            name: z.string().describe('Place name'),
            latitude: z.number().describe('Latitude in decimal degrees'),
            longitude: z.number().describe('Longitude in decimal degrees'),
            elevation: z.number().nullable().describe('Elevation in meters above sea level'),
            timezone: z
              .string()
              .nullable()
              .describe(
                'IANA timezone (e.g., "America/Los_Angeles") — pass to weather tools as the timezone parameter. Null when the API omits it.',
              ),
            country: z
              .string()
              .nullable()
              .describe('Country name — null for non-country features like continents and oceans'),
            country_code: z
              .string()
              .nullable()
              .describe(
                'ISO 3166-1 alpha-2 country code — null for non-country features like continents and oceans',
              ),
            admin1: z.string().nullable().describe('State, province, or region'),
            admin2: z.string().nullable().describe('County or district'),
            population: z
              .number()
              .nullable()
              .describe(
                'Population (when available) — useful for disambiguating same-named cities',
              ),
            feature_code: z
              .string()
              .describe(
                'GeoNames feature code describing the place type (e.g., "PPLA" = first-order administrative seat / state capital, "PPLA2" = second-order administrative seat / county seat, "PPL" = populated place, "MT" = mountain)',
              ),
          })
          .describe('A single geocoding result with coordinates and administrative context'),
      )
      .describe(
        'Ranked matches (most relevant first). Never empty — when nothing matches, the tool fails with no_results instead of returning an empty array.',
      ),
    count: z.number().describe('Number of results returned'),
  }),

  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Everything this response needs to say beyond the data, composed into one advisory: when count was above the geocoder’s maximum of 100, the requested and the applied count; when language could not be normalized to a two- or three-letter primary subtag, the raw value and that results are in English; when non-blank text followed a second comma in name, the ignored text; when name matched a result by postal code, that code and place, whether the code is only longer than name, how many later results match when the top one does not, and, with country not set, a request to check the country; and when the top match was not found by postal code and its population is null or under 100,000 — the shape a historic or colonial exonym returns, where the upstream index answers with an unrelated small feature and never surfaces the modern city — the returned place, country, and feature_code, with a request to verify the coordinates or retry with the place’s current official name. Never changes results.',
      ),
    effective_language: z
      .string()
      .optional()
      .describe(
        'ISO 639-1 language the results were matched in, present only when the query missed under the default "en" and the retry with a language inferred from its script found them. The results’ name, country, admin1, and admin2 are localized in that language. Absent when the results were matched in the requested language.',
      ),
  },

  enrichmentTrailer: {
    // The notice quotes caller inputs and the upstream place name, so it is escaped on the rendered line only.
    notice: { render: renderNotice },
    effective_language: { label: 'Effective language' },
  },

  async handler(input, ctx) {
    const service = getOpenMeteoService();
    const country = input.country?.toUpperCase();
    const {
      language,
      allowScriptRetry,
      notice: languageNotice,
    } = normalizeLanguage(input.language);
    // Everything below reads the cleaned name; input.name is only quoted back, or sent as typed.
    const name = collapseSeparators(input.name);
    const searched = searchedText(name);
    if (!/[\p{L}\p{N}]/u.test(searched)) {
      throw ctx.fail(
        'blank_name',
        `name "${input.name}" holds no place to search for: the text before any comma needs at least one letter or number.`,
      );
    }
    const droppedQualifier = extraQualifier(name);
    // One notice, composed — ctx.enrich.notice is last-write-wins on a single key.
    const notice = composeNotice(ctx);

    /*
     * In strict mode the schema already rejected an over-cap count; while clamping, one is
     * lowered here, so the geocoder is never sent a count it answers with HTTP 400.
     */
    const count = Math.min(input.count, MAX_COUNT);
    if (count < input.count) {
      countClamped.add(1);
      ctx.log.info('Geocode count lowered to the geocoder maximum', {
        name: input.name,
        requested: input.count,
        applied: count,
      });
      notice.add(
        `count ${input.count} is above the geocoder’s maximum of ${MAX_COUNT} matches, so ${count} was applied.${country ? '' : ` The geocoder has no offset, so matches past the ${MAX_COUNT}th are out of reach; set country to search one country’s matches alone.`}`,
      );
    }

    const geocode = async (query: string, queryLanguage: string) =>
      (await service.getGeocode(query, count, queryLanguage, country, ctx)).results ?? [];

    /*
     * A few index entries hold a doubled space of their own ("Rangli  Rangliot"), so a
     * name that cleaning changed inside is tried once as typed. One changed only at its
     * ends still contains the cleaned name, and is not sent again. Names are indexed by
     * language, so this holds for each language searched ("Пацова  Слобода" is in "ru").
     */
    const search = async (queryLanguage: string) => {
      const found = await geocode(name, queryLanguage);
      if (found.length > 0 || input.name.includes(name)) return found;
      ctx.log.info('Retrying geocode with the name as typed', {
        name: input.name,
        language: queryLanguage,
      });
      return await geocode(input.name, queryLanguage);
    };
    let places = await search(language);

    // Native-script fallback: the "en" index has no entry for e.g. "上海", so an
    // empty first pass under a clean "en" selection retries once with a language
    // inferred from the query's script.
    if (places.length === 0 && allowScriptRetry) {
      const inferred = inferLanguageFromScript(name);
      if (inferred) {
        ctx.log.info('Retrying geocode with script-inferred language', {
          name: input.name,
          language: inferred,
        });
        places = await search(inferred);
        // Names in the results are now localized in `inferred`, not the requested "en".
        if (places.length > 0) ctx.enrich({ effective_language: inferred });
      }
    }

    if (places.length === 0) {
      throw ctx.fail('no_results', `No places found matching "${input.name}".`);
    }
    const results = normalizeResults(places);

    notice.add(languageNotice);
    if (droppedQualifier !== undefined) {
      notice.add(
        `The geocoder uses only one qualifier after a comma, so "${droppedQualifier}" after the second comma was ignored; use the country input to filter by country alongside an administrative qualifier.`,
      );
    }

    const postalCodes = describePostalCodeMatches(places, searched, country !== undefined);
    notice.add(postalCodes?.notice);

    /*
     * Confidence advisory on the top match — see CONFIDENT_MATCH_POPULATION. Raised
     * after the no_results throw so there is always a result to name; an empty set is
     * the error path's business, not this one's. A top match found by its postal code is
     * no exonym, however small the place. Advisory only: results and count are returned
     * exactly as upstream ranked them.
     */
    const top = results[0];
    if (top && !postalCodes?.onTop && (top.population ?? 0) < CONFIDENT_MATCH_POPULATION) {
      const where = top.country ? `${top.country}, ` : '';
      const size =
        top.population == null
          ? 'no recorded population'
          : `a population of ${top.population.toLocaleString('en-US')}`;
      notice.add(
        `Low-confidence match: the top result "${top.name}" (${where}feature_code ${top.feature_code}) has ${size}, below the ${CONFIDENT_MATCH_POPULATION.toLocaleString('en-US')} this tool reads as a confident city match. Verify the coordinates before passing them to a weather tool. If the query was a historic or colonial exonym, the index may hold no entry for it at all and has returned an unrelated feature — retry with the place’s current official name.`,
      );
    }

    ctx.log.info('Geocode results', { name: input.name, count: results.length });
    return { results, count: results.length };
  },

  format: (result) => {
    const lines = [`## Geocoding results for search`];
    for (const r of result.results) {
      // Place names are GeoNames community data: escaped so a `*` or `[` reads back as written.
      const cc = r.country_code ? ` (${escapeMarkdownInline(r.country_code)})` : '';
      const place = escapeMarkdownInline(
        [r.country, r.admin1, r.admin2].filter(Boolean).join(', '),
      );
      const pop = r.population != null ? ` | pop. ${r.population.toLocaleString()}` : '';
      const elev = r.elevation != null ? ` | ${r.elevation}m` : '';
      lines.push(
        `**${escapeMarkdownInline(r.name)}**${cc}${place ? ` — ${place}` : ''} — ` +
          `${r.latitude}, ${r.longitude}${elev}${pop}`,
        `  id: ${r.id} | timezone: ${r.timezone ? escapeMarkdownInline(r.timezone) : 'unknown'} | feature: ${escapeMarkdownInline(r.feature_code)}`,
      );
    }
    lines.push(
      `\n_${result.count} result${result.count === 1 ? '' : 's'} — Weather data by Open-Meteo.com_`,
    );
    return [{ type: 'text', text: lines.join('\n') }];
  },
});

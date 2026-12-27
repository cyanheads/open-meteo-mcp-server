/**
 * @fileoverview A form client can submit every field it displays, the empty ones as `""`.
 * On the read-only tools the framework reads that as unset for any optional field that
 * refuses it, so the call sends the request, and returns the result, of one without the
 * field. The fields come from the tool schemas, so a new optional field is covered here
 * without an edit. The repair sits above the schemas, so every call goes through
 * `runToolContract`, over the real service with only `fetch` and the canvas stubbed.
 * @module tests/tools/blank-optional-fields.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as definitions from '@/mcp-server/tools/definitions/index.js';
import { initOpenMeteoService } from '@/services/open-meteo/open-meteo-service.js';
import { UPSTREAM_CALLS } from '../helpers/upstream-calls.js';
import { wireError } from '../helpers/wire-error.js';

const CANVAS_ID = 'Az09-_Az09';

const acquire = vi.fn();
const query = vi.fn();
vi.mock('@/services/canvas-accessor.js', () => ({ getCanvas: () => ({ acquire }) }));

type AnyDefinition = Parameters<typeof runToolContract>[0];
type AnyInput = Parameters<typeof runToolContract>[1];

/** An advertised input property, as far as these tests read it. */
interface Advertised {
  enum?: string[];
  format?: string;
  type?: string;
}

interface Field {
  advertised: Advertised;
  field: string;
  input: Record<string, unknown>;
  name: string;
  optional: boolean;
  tool: AnyDefinition;
}

/** A valid call without any optional field, per read-only tool. */
const BASE_CALLS = new Map<string, Record<string, unknown>>([
  ...UPSTREAM_CALLS.map(({ tool, input }) => [tool.name, { ...input }] as const),
  [definitions.openmeteoDataframeDescribeTool.name, { canvas_id: CANVAS_ID }],
  [definitions.openmeteoDataframeQueryTool.name, { canvas_id: CANVAS_ID, sql: 'SELECT 1 AS n' }],
]);

/** Every input of every read-only tool whose own schema refuses `""`. */
const REFUSING_BLANK: Field[] = Object.values(definitions)
  .filter((tool) => tool.annotations?.readOnlyHint === true)
  .flatMap((tool) => {
    const input = BASE_CALLS.get(tool.name);
    if (!input) throw new Error(`Add a valid base call for ${tool.name}.`);
    const { properties } = z.toJSONSchema(tool.input, { io: 'input' }) as {
      properties: Record<string, Advertised>;
    };
    return Object.entries(tool.input.shape as Record<string, z.ZodType>)
      .filter(([, schema]) => !schema.safeParse('').success)
      .map(([field, schema]) => ({
        advertised: properties[field] ?? {},
        field,
        input,
        name: tool.name,
        optional: schema.safeParse(undefined).success,
        tool: tool as AnyDefinition,
      }));
  });

const OPTIONAL = REFUSING_BLANK.filter(({ optional }) => optional);
const OPTIONAL_STRINGS = OPTIONAL.filter(({ advertised }) => advertised.type === 'string');
const REQUIRED = REFUSING_BLANK.filter(({ optional }) => !optional);

/** The time column of each block a time-series response can carry. */
const TIMES = {
  hourly: ['2026-07-04T00:00', '2026-07-04T01:00'],
  daily: ['2026-07-04', '2026-07-05'],
  weekly: ['2026-06-29', '2026-07-06'],
  monthly: ['2026-07-01', '2026-08-01'],
};

/** A success body in the shape the requested endpoint answers with, a value in every cell. */
function answer(url: string): Response {
  const { pathname, searchParams } = new URL(url);
  const point = { latitude: 47.6, longitude: -122.3 };
  if (pathname === '/v1/search') {
    const seattle = {
      ...point,
      id: 5809844,
      name: 'Seattle',
      elevation: 56,
      feature_code: 'PPLA2',
      country_code: 'US',
      country: 'United States',
      admin1: 'Washington',
      timezone: 'America/Los_Angeles',
      population: 737015,
    };
    return Response.json({ results: [seattle] });
  }
  if (pathname === '/v1/elevation') return Response.json({ elevation: [56] });
  const blocks = Object.entries(TIMES).flatMap(([block, time]) => {
    const names = searchParams.get(block)?.split(',');
    if (!names) return [];
    return [
      [block, { time, ...Object.fromEntries(names.map((name) => [name, [1.5, 2.5]])) }],
      [
        `${block}_units`,
        { time: 'iso8601', ...Object.fromEntries(names.map((name) => [name, '°C'])) },
      ],
    ];
  });
  return Response.json({
    ...point,
    elevation: 56,
    timezone: 'GMT',
    utc_offset_seconds: 0,
    ...Object.fromEntries(blocks),
  });
}

const fetchMock = vi.fn();

/** What one call asked of Open-Meteo and the canvas, and what it returned. */
async function observe(tool: AnyDefinition, input: Record<string, unknown>) {
  fetchMock.mockClear();
  acquire.mockClear();
  query.mockClear();
  const result = await runToolContract(tool, input as AnyInput);
  return {
    urls: fetchMock.mock.calls.map(([url]) => String(url)),
    canvases: acquire.mock.calls.map(([canvasId]) => canvasId),
    queries: query.mock.calls.map(([sql, options]) => [sql, options.rowLimit]),
    result,
  };
}

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset().mockImplementation(async (url: string) => answer(url));
  query.mockReset().mockResolvedValue({ rows: [{ n: 1 }], rowCount: 1 });
  acquire.mockReset().mockResolvedValue({ canvasId: CANVAS_ID, query });
  initOpenMeteoService();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('a blank optional field on a read-only tool', () => {
  it('is looked for in every tool schema', () => {
    // Floors, so a derivation that stops finding fields fails instead of passing on none.
    expect(OPTIONAL_STRINGS.length).toBeGreaterThanOrEqual(39);
    expect(OPTIONAL.length).toBeGreaterThanOrEqual(68);
  });

  it.each(OPTIONAL)('$name reads $field "" as unset', async ({ tool, input, field }) => {
    const without = await observe(tool, input);
    expect(without.result.isError).toBeFalsy();
    expect(without.urls.length + without.queries.length).toBeGreaterThan(0);

    expect(await observe(tool, { ...input, [field]: '' })).toEqual(without);
  });

  it.each([...Map.groupBy(OPTIONAL, ({ name }) => name)])(
    '%s reads all of its optional fields blank together as unset',
    async (_name, fields) => {
      const [{ tool, input }] = fields as [Field, ...Field[]];
      const blanks = Object.fromEntries(fields.map(({ field }) => [field, '']));

      const allBlank = await observe(tool, { ...input, ...blanks });
      expect(allBlank.result.isError).toBeFalsy();
      expect(allBlank).toEqual(await observe(tool, input));
    },
  );

  it.each(OPTIONAL.filter(({ field }) => field === 'start_date' || field === 'end_date'))(
    '$name reports a blank $field beside a real date as an incomplete range',
    async (blank) => {
      const other = blank.field === 'start_date' ? 'end_date' : 'start_date';
      const error = await wireError(blank.tool, {
        ...blank.input,
        [blank.field]: '',
        [other]: '2026-07-04',
      } as AnyInput);

      expect(error.data?.reason).toBe('date_range_incomplete');
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it('is dropped beside an option in another case and a padded date, which are normalized', async () => {
    const tool = definitions.openmeteoGetHistoricalTool as AnyDefinition;
    const input = {
      latitude: 47.6,
      longitude: -122.3,
      daily_variables: ['temperature_2m_max'],
      start_date: '2024-07-01',
      end_date: '2024-07-02',
      temperature_unit: 'fahrenheit',
    };
    const clean = await observe(tool, input);
    expect(new URL(clean.urls[0] ?? '').searchParams.get('temperature_unit')).toBe('fahrenheit');

    const slipped = {
      ...input,
      start_date: ' 2024-07-01 ',
      temperature_unit: 'Fahrenheit',
      canvas_id: '',
    };
    expect(await observe(tool, slipped)).toEqual(clean);
  });
});

describe('what stays refused', () => {
  /** A phrase of the field's own rejection, by what the field advertises. */
  const ownMessage = ({ advertised, field }: Field): string[] => {
    if (advertised.enum) return advertised.enum.map((option) => `"${option}"`);
    if (advertised.format === 'date') return ['Must be a real calendar date in YYYY-MM-DD form'];
    if (field === 'canvas_id') return ['Expected a canvas ID exactly as an earlier response'];
    if (field === 'country') return ['Must be an ISO 3166-1 alpha-2 code'];
    throw new Error(`Say how ${field} refuses a malformed value.`);
  };

  /** Asserts `value` is refused at `field` before Open-Meteo or a canvas is reached. */
  const expectRefused = async ({ tool, input, field }: Field, value: string) => {
    const error = await wireError(tool, { ...input, [field]: value } as AnyInput);
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.data?.reason).toBe('invalid_arguments');
    expect(error.message).toContain(`${field}: `);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(acquire).not.toHaveBeenCalled();
    return error.message;
  };

  it('covers the required fields a form can leave blank', () => {
    expect(REQUIRED.map(({ name, field }) => `${name} ${field}`)).toEqual(
      expect.arrayContaining([
        'openmeteo_search_locations name',
        'openmeteo_get_historical start_date',
        'openmeteo_get_historical end_date',
        'openmeteo_get_climate start_date',
        'openmeteo_get_climate end_date',
        'openmeteo_dataframe_describe canvas_id',
        'openmeteo_dataframe_query canvas_id',
      ]),
    );
  });

  it.each(REQUIRED)('$name refuses a blank $field, which is required', async (field) => {
    await expectRefused(field, '');
  });

  it.each(OPTIONAL_STRINGS)('$name refuses a malformed $field in its own words', async (field) => {
    const message = await expectRefused(field, 'nope!');
    for (const phrase of ownMessage(field)) expect(message).toContain(phrase);
  });

  it.each(OPTIONAL_STRINGS)('$name refuses a $field of only whitespace', async (field) => {
    await expectRefused(field, ' ');
  });
});

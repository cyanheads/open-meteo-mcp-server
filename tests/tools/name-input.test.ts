/**
 * @fileoverview Blank and whitespace-padded variable names across the seven weather
 * tools, plus the `cleanNames` helper behind them. Every element is split
 * on commas, every name trimmed, and a blank one dropped before the cadence check, the
 * `no_variables_requested` guard, and the upstream request — so a field holding only
 * blanks counts as not provided and a padded name reaches Open-Meteo as the name. How
 * each tool sends and echoes a cleaned `models` value is pinned in that tool's own test
 * file; a comma inside an element is tabled across every field in
 * `name-list-input.test.ts`.
 * @module tests/tools/name-input.test
 */

import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  openmeteoGetAirQualityTool,
  openmeteoGetClimateTool,
  openmeteoGetEnsembleTool,
  openmeteoGetFloodTool,
  openmeteoGetForecastTool,
  openmeteoGetHistoricalTool,
  openmeteoGetMarineTool,
} from '@/mcp-server/tools/definitions/index.js';
import {
  cleanNames,
  delimiterOnlyError,
  findDelimiterOnlyError,
  nameList,
} from '@/mcp-server/tools/name-input.js';
import { firstText } from '../helpers/content.js';
import { cpuMicrosPerCall } from '../helpers/cpu-time.js';
import { upstream } from '../helpers/upstream-spy.js';
import { type WireError, wireError } from '../helpers/wire-error.js';

const overCapCounter = vi.hoisted(() => ({ add: vi.fn() }));
const createCounter = vi.hoisted(() => vi.fn((_name: string) => overCapCounter));

vi.mock('@cyanheads/mcp-ts-core/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cyanheads/mcp-ts-core/utils')>()),
  createCounter,
}));
vi.mock('@/services/canvas-accessor.js', () => ({ getCanvas: () => undefined }));
vi.mock('@/services/open-meteo/open-meteo-service.js', () => import('../helpers/upstream-spy.js'));

const SEATTLE = { latitude: 47.6, longitude: -122.3 };
const HISTORICAL = { ...SEATTLE, start_date: '2024-07-01', end_date: '2024-07-02' };
const CLIMATE = { ...SEATTLE, start_date: '2049-01-01', end_date: '2049-01-02' };

type AnyTool =
  | typeof openmeteoGetForecastTool
  | typeof openmeteoGetHistoricalTool
  | typeof openmeteoGetMarineTool
  | typeof openmeteoGetAirQualityTool
  | typeof openmeteoGetEnsembleTool
  | typeof openmeteoGetFloodTool
  | typeof openmeteoGetClimateTool;

/** The service parameter each variable field is sent as. */
const PARAM = {
  current_variables: 'current',
  hourly_variables: 'hourly',
  minutely_15_variables: 'minutely_15',
  daily_variables: 'daily',
} as const;

type VariableField = keyof typeof PARAM;

/**
 * The 15 variable fields: each tool, the rest of an otherwise valid call, and a name its
 * catalog files under that field's cadence (so a misplacement check cannot fire).
 */
const FIELDS: {
  tool: AnyTool;
  rest: Record<string, unknown>;
  field: VariableField;
  name: string;
}[] = [
  {
    tool: openmeteoGetForecastTool,
    rest: SEATTLE,
    field: 'current_variables',
    name: 'temperature_2m',
  },
  {
    tool: openmeteoGetForecastTool,
    rest: SEATTLE,
    field: 'hourly_variables',
    name: 'temperature_2m',
  },
  {
    tool: openmeteoGetForecastTool,
    rest: SEATTLE,
    field: 'minutely_15_variables',
    name: 'precipitation',
  },
  {
    tool: openmeteoGetForecastTool,
    rest: SEATTLE,
    field: 'daily_variables',
    name: 'temperature_2m_max',
  },
  {
    tool: openmeteoGetHistoricalTool,
    rest: HISTORICAL,
    field: 'hourly_variables',
    name: 'temperature_2m',
  },
  {
    tool: openmeteoGetHistoricalTool,
    rest: HISTORICAL,
    field: 'daily_variables',
    name: 'temperature_2m_max',
  },
  { tool: openmeteoGetMarineTool, rest: SEATTLE, field: 'current_variables', name: 'wave_height' },
  { tool: openmeteoGetMarineTool, rest: SEATTLE, field: 'hourly_variables', name: 'wave_height' },
  {
    tool: openmeteoGetMarineTool,
    rest: SEATTLE,
    field: 'daily_variables',
    name: 'wave_height_max',
  },
  { tool: openmeteoGetAirQualityTool, rest: SEATTLE, field: 'current_variables', name: 'pm2_5' },
  { tool: openmeteoGetAirQualityTool, rest: SEATTLE, field: 'hourly_variables', name: 'pm2_5' },
  {
    tool: openmeteoGetEnsembleTool,
    rest: SEATTLE,
    field: 'hourly_variables',
    name: 'temperature_2m',
  },
  {
    tool: openmeteoGetEnsembleTool,
    rest: SEATTLE,
    field: 'daily_variables',
    name: 'temperature_2m_max',
  },
  { tool: openmeteoGetFloodTool, rest: SEATTLE, field: 'daily_variables', name: 'river_discharge' },
  {
    tool: openmeteoGetClimateTool,
    rest: CLIMATE,
    field: 'daily_variables',
    name: 'temperature_2m_max',
  },
];

const BLANKS = [[''], [' '], ['', ' ']];

/** The params object the handler handed to the service on its one upstream call. */
const sentParams = (): Record<string, unknown> =>
  upstream.mock.calls[0]?.[2] as Record<string, unknown>;

/** Runs `tool` with the upstream spy rejecting, so the call stops once the request is built. */
async function callTool(tool: AnyTool, args: Record<string, unknown>) {
  upstream.mockRejectedValue(new Error('stop after the request is built'));
  return await runToolContract(tool, args as never);
}

beforeEach(() => {
  upstream.mockReset();
  overCapCounter.add.mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('cleanNames', () => {
  it('trims every name and keeps the order', () => {
    expect(cleanNames([' temperature_2m ', '\tprecipitation\n'])).toEqual([
      'temperature_2m',
      'precipitation',
    ]);
  });

  it('drops blank and whitespace-only entries, at any position', () => {
    expect(cleanNames(['', 'temperature_2m', ' ', 'precipitation', '\t'])).toEqual([
      'temperature_2m',
      'precipitation',
    ]);
  });

  it('returns undefined when no name survives, so the field reads as not provided', () => {
    expect(cleanNames([''])).toBeUndefined();
    expect(cleanNames([' ', '\n'])).toBeUndefined();
    expect(cleanNames([])).toBeUndefined();
    expect(cleanNames(undefined)).toBeUndefined();
  });

  it('splits an element on commas into the names it joins, in order', () => {
    expect(cleanNames(['temperature_2m,wind_speed_10m', 'precipitation'])).toEqual([
      'temperature_2m',
      'wind_speed_10m',
      'precipitation',
    ]);
  });

  it('trims every segment of a split element and drops the blank ones', () => {
    expect(cleanNames([' temperature_2m , wind_speed_10m'])).toEqual([
      'temperature_2m',
      'wind_speed_10m',
    ]);
    expect(cleanNames(['temperature_2m,', ',precipitation', 'rain,,\tsnowfall\n'])).toEqual([
      'temperature_2m',
      'precipitation',
      'rain',
      'snowfall',
    ]);
  });

  it('returns undefined when elements hold only commas and whitespace, and delimiterOnlyError flags them (#119)', () => {
    for (const raw of [[','], [',,,'], [' , ', ',,', ''], [' ', ',']]) {
      const cleaned = cleanNames(raw);
      expect(cleaned).toBeUndefined();
      expect(delimiterOnlyError('models', raw, cleaned)).toEqual({
        message: expect.stringContaining('omit models'),
        hint: expect.stringContaining('omit models'),
      });
      expect(delimiterOnlyError('hourly_variables', raw, cleaned)).toEqual({
        message: expect.stringContaining('omit hourly_variables'),
        hint: expect.stringContaining('omit hourly_variables'),
      });
    }
    for (const raw of [undefined, [], [''], [' '], ['', ' ']]) {
      expect(delimiterOnlyError('models', raw, cleanNames(raw))).toBeUndefined();
    }
    for (const raw of [
      ['era5', ','],
      [' , ', 'era5'],
    ]) {
      expect(delimiterOnlyError('models', raw, cleanNames(raw))).toBeUndefined();
    }
    expect(
      findDelimiterOnlyError([
        { field: 'hourly_variables', raw: ['temperature_2m'], cleaned: ['temperature_2m'] },
        { field: 'models', raw: [',,,'], cleaned: undefined },
      ]),
    ).toEqual({
      message: expect.stringContaining('models'),
      hint: expect.stringContaining('omit models'),
    });
  });

  it('words a comma-only list beside a named one as fixable or droppable, exactly', () => {
    expect(
      findDelimiterOnlyError([
        { field: 'hourly_variables', raw: [','], cleaned: undefined },
        { field: 'daily_variables', raw: ['temperature_2m_max'], cleaned: ['temperature_2m_max'] },
      ]),
    ).toEqual({
      message:
        'hourly_variables contained only commas and whitespace, with no variable names. Provide one or more variable names, or omit hourly_variables to drop that cadence.',
      hint: 'Provide one or more valid variable names in hourly_variables, or omit hourly_variables entirely to drop that cadence.',
    });
  });

  it('does not offer to omit a comma-only list when no other list names a variable', () => {
    expect(
      findDelimiterOnlyError([
        { field: 'monthly_variables', raw: [','], cleaned: undefined },
        { field: 'weekly_variables', raw: undefined, cleaned: undefined },
      ]),
    ).toEqual({
      message:
        'monthly_variables contained only commas and whitespace, with no variable names. Provide one or more variable names.',
      hint: 'Provide one or more valid variable names in monthly_variables.',
    });
  });

  it('keeps delimiter-only strings unsplit in nameList while splitting valid comma strings (#119)', () => {
    expect(nameList().parse(',,,')).toEqual([',,,']);
    expect(nameList().parse(' , ')).toEqual([' , ']);
    expect(nameList().parse(',')).toEqual([',']);
    expect(nameList().parse('')).toEqual(['']);
    expect(nameList().parse(' ')).toEqual([' ']);
    expect(nameList().parse('era5,')).toEqual(['era5', '']);
    expect(nameList().parse('a,,b')).toEqual(['a', '', 'b']);
  });
});

describe('cleanNames and splitJoinedNames running time', () => {
  /** Generous CPU ceiling per character, in microseconds, held at every size. */
  const CPU_MICROS_PER_CHAR = 1;
  const BASE = 5_000;
  const LARGEST = 320_000;

  /** Shapes grown by doubling from 5k characters to 320k, the full 64× span. */
  const SHAPES: [string, (size: number) => string[]][] = [
    ['commas throughout', (size) => [','.repeat(size)]],
    ['padded names between commas', (size) => [' a ,'.repeat(size / 4)]],
    ['a whitespace run inside one name', (size) => [`a${' '.repeat(size)}b`]],
    [
      'a whitespace run around one name',
      (size) => [`${' '.repeat(size / 2)}a${' '.repeat(size / 2)}`],
    ],
    ['one long line ending in a break', (size) => [`${'§1 x'.repeat(size / 4)}\ny`]],
    ['breaks throughout', (size) => ['  \r\n'.repeat(size / 4)]],
    ['fifty elements of commas', (size) => Array.from({ length: 50 }, () => ','.repeat(size / 50))],
  ];

  it.each(SHAPES)(
    'stays linear on %s',
    (_shape, build) => {
      const schema = nameList();
      const timeAt = (size: number) => {
        const names = build(size);
        const joined = names[0] ?? '';
        return cpuMicrosPerCall(
          () => {
            const parsed = schema.parse(joined);
            const cleaned = cleanNames(names);
            delimiterOnlyError('models', parsed, cleaned);
          },
          Math.max(4, Math.ceil(400_000 / size)),
        );
      };

      expect(timeAt(BASE)).toBeLessThan(BASE * CPU_MICROS_PER_CHAR);
      let ratio = 1;
      for (let size = BASE * 2; size <= LARGEST; size *= 2) {
        const base = timeAt(BASE);
        const atSize = timeAt(size);
        expect(atSize, `${size} characters`).toBeLessThan(size * CPU_MICROS_PER_CHAR);
        ratio = atSize / base;
      }

      // Linear growth over the 64× span is its own size; quadratic would be its square.
      expect(ratio).toBeLessThan(256);
    },
    0,
  );
});

describe('blank-only variable fields', () => {
  const matrix = FIELDS.flatMap(({ tool, rest, field }) =>
    BLANKS.map((blanks) => ({ name: tool.name, tool, rest, field, blanks })),
  );

  it.each(matrix)(
    '$name $field $blanks fails no_variables_requested before any upstream request',
    async ({ tool, rest, field, blanks }) => {
      const error = await wireError(tool, { ...rest, [field]: blanks } as never);

      expect(error.data?.reason).toBe('no_variables_requested');
      expect(error.message).toContain('blank or whitespace-only entries do not count');
      expect(upstream).not.toHaveBeenCalled();
    },
  );
});

describe('padded variable names', () => {
  it.each(FIELDS)(
    '$tool.name $field sends a padded name upstream trimmed',
    async ({ tool, rest, field, name }) => {
      await callTool(tool, { ...rest, [field]: [` ${name} `] });

      expect(upstream).toHaveBeenCalledTimes(1);
      expect(sentParams()[PARAM[field]]).toEqual([name]);
    },
  );

  it.each(FIELDS)(
    '$tool.name $field drops a blank entry beside a real name',
    async ({ tool, rest, field, name }) => {
      await callTool(tool, { ...rest, [field]: [name, ''] });

      expect(sentParams()[PARAM[field]]).toEqual([name]);
    },
  );

  it.each(['temperature_2m', ' temperature_2m '])(
    'repairs a lone string %j into a one-name list, trimmed',
    async (hourly_variables) => {
      await callTool(openmeteoGetForecastTool, { ...SEATTLE, hourly_variables });

      expect(sentParams().hourly).toEqual(['temperature_2m']);
    },
  );

  it('keeps an empty array as not provided (#17)', async () => {
    const error = await wireError(openmeteoGetForecastTool, {
      ...SEATTLE,
      hourly_variables: [],
    } as never);

    expect(error.data?.reason).toBe('no_variables_requested');
    expect(upstream).not.toHaveBeenCalled();
  });
});

describe('padded names and the cadence check', () => {
  it('still rejects a padded hourly name sent as a daily variable', async () => {
    const error = await wireError(openmeteoGetForecastTool, {
      ...SEATTLE,
      daily_variables: [' cloud_cover '],
    } as never);

    expect(error.data?.reason).toBe('variable_wrong_cadence');
    expect(error.message).toContain('cloud_cover');
    expect(error.message).not.toContain(' cloud_cover ');
    expect(upstream).not.toHaveBeenCalled();
  });

  it('names the trimmed value in the misplacement message on both surfaces', async () => {
    const result = await callTool(openmeteoGetHistoricalTool, {
      ...HISTORICAL,
      hourly_variables: ['  precipitation_sum'],
    });

    expect(result.isError).toBe(true);
    expect(firstText(result.content)).toContain('precipitation_sum');
    expect(firstText(result.content)).not.toContain('  precipitation_sum');
    const { error } = result.structuredContent as { error: WireError };
    expect(error.data?.reason).toBe('variable_wrong_cadence');
    expect(error.message).toContain('precipitation_sum');
    expect(error.message).not.toContain('  precipitation_sum');
  });
});

/** `count` distinct names, `name_0` … `name_{count-1}`. */
const names = (count: number): string[] => Array.from({ length: count }, (_, i) => `name_${i}`);

describe('list forms the framework already accepts', () => {
  it.each([
    ['a JSON-stringified array', '["temperature_2m","precipitation"]'],
    ['a JSON-stringified array after leading whitespace', ' ["temperature_2m","precipitation"]'],
  ])('reads %s as its two names', async (_label, hourly_variables) => {
    await callTool(openmeteoGetForecastTool, { ...SEATTLE, hourly_variables });

    expect(sentParams().hourly).toEqual(['temperature_2m', 'precipitation']);
  });

  it.each([
    ['an array', ['temperature_2m,precipitation', 'wind_speed_10m']],
    ['a JSON-stringified array', '["temperature_2m,precipitation","wind_speed_10m"]'],
  ])('splits an element of %s holding a comma into the names it joins', async (_label, list) => {
    await callTool(openmeteoGetForecastTool, { ...SEATTLE, hourly_variables: list });

    expect(sentParams().hourly).toEqual(['temperature_2m', 'precipitation', 'wind_speed_10m']);
  });

  it('reads null as not provided', async () => {
    await callTool(openmeteoGetForecastTool, {
      ...SEATTLE,
      hourly_variables: null,
      daily_variables: ['temperature_2m_max'],
    });

    expect(sentParams().hourly).toBeUndefined();
    expect(sentParams().daily).toEqual(['temperature_2m_max']);
  });

  it('accepts 50 and 51 names in an array by default and counts/logs only above the former cap (#127)', async () => {
    await callTool(openmeteoGetForecastTool, { ...SEATTLE, hourly_variables: names(50) });
    expect(sentParams().hourly).toEqual(names(50));
    expect(overCapCounter.add).not.toHaveBeenCalled();

    upstream.mockReset();
    const ctx = createMockContext({ errors: openmeteoGetForecastTool.errors });
    const infoSpy = vi.spyOn(ctx.log, 'info');
    upstream.mockRejectedValue(new Error('stop after the request is built'));
    const parsed = openmeteoGetForecastTool.input.parse({
      ...SEATTLE,
      hourly_variables: names(51),
    });
    await expect(openmeteoGetForecastTool.handler(parsed, ctx)).rejects.toThrow(
      'stop after the request is built',
    );
    expect(sentParams().hourly).toEqual(names(51));
    expect(overCapCounter.add).toHaveBeenCalledTimes(1);
    expect(overCapCounter.add).toHaveBeenCalledWith(1, {
      tool: 'openmeteo_get_forecast',
      field: 'hourly_variables',
    });
    expect(infoSpy).toHaveBeenCalledWith('Weather name list exceeded former cap', {
      tool: 'openmeteo_get_forecast',
      field: 'hourly_variables',
      count: 51,
      formerCap: 50,
    });
  });

  it('drops an underscore-prefixed spelling of the field, as for any undeclared _ key', async () => {
    await callTool(openmeteoGetForecastTool, {
      ...SEATTLE,
      _hourly_variables: ['temperature_2m'],
      daily_variables: ['temperature_2m_max'],
    });

    expect(sentParams().hourly).toBeUndefined();
    expect(sentParams().daily).toEqual(['temperature_2m_max']);
  });

  it('reaches the field from a case-folded spelling of its key', async () => {
    await callTool(openmeteoGetForecastTool, { ...SEATTLE, Hourly_Variables: ['temperature_2m'] });

    expect(sentParams().hourly).toEqual(['temperature_2m']);
  });

  it('advertises a name list as a plain optional string array with no maxItems by default (#127)', () => {
    const advertised = openmeteoGetAirQualityTool.input['~standard'].jsonSchema.input({
      target: 'draft-2020-12',
    }) as { properties: Record<string, unknown>; required?: string[] };

    expect(advertised.properties.hourly_variables).toStrictEqual({
      description:
        'Hourly air quality variables (e.g., ["pm2_5", "pm10", "ozone", "nitrogen_dioxide", "european_aqi", "us_aqi"]). At least one of current_variables or hourly_variables is required.',
      type: 'array',
      items: { type: 'string' },
    });
    expect(advertised.required).not.toContain('hourly_variables');
  });
});

describe('nameList cap modes and OPENMETEO_CLAMP_LIMITS (#110, #127)', () => {
  /** The JSON Schema a field built from `schema` advertises, without the document's `$schema`. */
  const advertise = (schema: ReturnType<typeof nameList>) => {
    const { $schema: _, ...field } = schema['~standard'].jsonSchema.input({
      target: 'draft-2020-12',
    });
    return field;
  };

  async function loadModule(clampLimits: string | undefined) {
    vi.resetModules();
    vi.stubEnv('OPENMETEO_CLAMP_LIMITS', clampLimits);
    const nameInput = await import('@/mcp-server/tools/name-input.js');
    const forecast = await import('@/mcp-server/tools/definitions/get-forecast.tool.js');
    const ensemble = await import('@/mcp-server/tools/definitions/get-ensemble.tool.js');
    return {
      ...nameInput,
      forecastTool: forecast.openmeteoGetForecastTool,
      ensembleTool: ensemble.openmeteoGetEnsembleTool,
    };
  }

  it('advertises no maxItems by default, and emits maxItems only on capped lists when OPENMETEO_CLAMP_LIMITS=false', async () => {
    const defaultMod = await loadModule(undefined);
    expect(advertise(defaultMod.nameList())).toStrictEqual({
      type: 'array',
      items: { type: 'string' },
    });
    expect(advertise(defaultMod.nameList(6))).toStrictEqual({
      type: 'array',
      items: { type: 'string' },
    });

    const strictMod = await loadModule('false');
    expect(advertise(strictMod.nameList())).toStrictEqual({
      type: 'array',
      items: { type: 'string' },
    });
    expect(advertise(strictMod.nameList(6))).toStrictEqual({
      maxItems: 6,
      type: 'array',
      items: { type: 'string' },
    });
  });

  it('creates the over-former-cap counter under openmeteo.weather.name_list_over_former_cap', async () => {
    createCounter.mockClear();
    await loadModule(undefined);
    expect(createCounter.mock.calls.map(([name]) => name)).toContain(
      'openmeteo.weather.name_list_over_former_cap',
    );
  });

  it('does not read getServerConfig() eagerly at module import time', async () => {
    vi.resetModules();
    vi.stubEnv('OPENMETEO_CLAMP_LIMITS', 'not-a-bool');
    await expect(import('@/mcp-server/tools/name-input.js')).resolves.toBeDefined();
    await expect(
      import('@/mcp-server/tools/definitions/get-forecast.tool.js'),
    ).resolves.toBeDefined();
  });

  it('under OPENMETEO_CLAMP_LIMITS=false rejects 51-element array and 51-part string as too_big while single joined element succeeds', async () => {
    const { forecastTool, ensembleTool } = await loadModule('false');

    await callTool(forecastTool, { ...SEATTLE, hourly_variables: names(50) });
    expect(sentParams().hourly).toEqual(names(50));

    upstream.mockReset();
    const arrayErr = await wireError(forecastTool, {
      ...SEATTLE,
      hourly_variables: names(51),
    } as never);
    expect(arrayErr.code).toBe(-32602);
    expect(arrayErr.message).toBe(
      'Input validation error: Invalid arguments for tool openmeteo_get_forecast: hourly_variables: Too big: expected array to have <=50 items',
    );
    expect(upstream).not.toHaveBeenCalled();

    const joinedErr = await wireError(forecastTool, {
      ...SEATTLE,
      hourly_variables: names(51).join(','),
    } as never);
    expect(joinedErr.code).toBe(-32602);
    expect(joinedErr.message).toBe(
      'Input validation error: Invalid arguments for tool openmeteo_get_forecast: hourly_variables: Too big: expected array to have <=50 items',
    );
    expect(upstream).not.toHaveBeenCalled();

    overCapCounter.add.mockClear();
    await callTool(forecastTool, { ...SEATTLE, hourly_variables: [names(51).join(',')] });
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(sentParams().hourly).toEqual(names(51));
    expect(overCapCounter.add).toHaveBeenCalledTimes(1);
    expect(overCapCounter.add).toHaveBeenCalledWith(1, {
      tool: 'openmeteo_get_forecast',
      field: 'hourly_variables',
    });

    // Ensemble models stays uncapped even when OPENMETEO_CLAMP_LIMITS=false (#110).
    upstream.mockReset();
    await callTool(ensembleTool, {
      ...SEATTLE,
      hourly_variables: ['temperature_2m'],
      models: names(60),
    });
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(sentParams().models).toEqual(names(60));
  });

  it.each([
    ['an array', names(1000)],
    ['a comma-joined string', names(1000).join(',')],
  ])('accepts 1,000 names as %s', (_label, value) => {
    expect(nameList().parse(value)).toEqual(names(1000));
  });

  it('still rejects a value that is neither a list nor a joined string', () => {
    const result = nameList().safeParse(2.5);
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toBe('Send an array of names, not a number.');
  });
});

describe('comma-joined name lists (#96, #127)', () => {
  it.each([
    ['a comma-joined pair', 'temperature_2m,precipitation'],
    ['padded names and a trailing comma', ' temperature_2m , precipitation ,'],
    ['an empty segment', 'temperature_2m,,precipitation'],
  ])('splits %s into the names it joins', async (_label, hourly_variables) => {
    await callTool(openmeteoGetForecastTool, { ...SEATTLE, hourly_variables });

    expect(upstream).toHaveBeenCalledTimes(1);
    expect(sentParams().hourly).toEqual(['temperature_2m', 'precipitation']);
  });

  it.each(['', ' , ,'])(
    'reads %j as not provided, so the call fails no_variables_requested',
    async (hourly_variables) => {
      const error = await wireError(openmeteoGetForecastTool, {
        ...SEATTLE,
        hourly_variables,
      } as never);

      expect(error.data?.reason).toBe('no_variables_requested');
      expect(upstream).not.toHaveBeenCalled();
    },
  );

  it('accepts 50 and 51 joined names by default and counts/logs 51 consistently with arrays (#127)', async () => {
    await callTool(openmeteoGetForecastTool, {
      ...SEATTLE,
      hourly_variables: names(50).join(','),
    });
    expect(sentParams().hourly).toEqual(names(50));
    expect(overCapCounter.add).not.toHaveBeenCalled();

    upstream.mockReset();
    await callTool(openmeteoGetForecastTool, {
      ...SEATTLE,
      hourly_variables: names(51).join(','),
    });
    expect(sentParams().hourly).toEqual(names(51));
    expect(overCapCounter.add).toHaveBeenCalledTimes(1);
    expect(overCapCounter.add).toHaveBeenCalledWith(1, {
      tool: 'openmeteo_get_forecast',
      field: 'hourly_variables',
    });
  });

  it.each([
    [true, 'hourly_variables: Send an array of names, not a boolean.'],
    [2.5, 'hourly_variables: Send an array of names, not a number.'],
    [{ name: 'temperature_2m' }, 'hourly_variables: Send an array of names, not an object.'],
    [
      '["temperature_2m",',
      'hourly_variables: Send an array of names; this string is not a well-formed JSON array.',
    ],
    [
      ' {"name":"temperature_2m"}',
      'hourly_variables: Send an array of names; this string is not a well-formed JSON array.',
    ],
  ])('rejects %j with the remedy on every surface', async (hourly_variables, line) => {
    const result = await callTool(openmeteoGetForecastTool, { ...SEATTLE, hourly_variables });

    expect(result.isError).toBe(true);
    const { error } = result.structuredContent as { error: WireError };
    expect(error.code).toBe(-32602);
    expect(error.message).toBe(
      `Input validation error: Invalid arguments for tool openmeteo_get_forecast: ${line}`,
    );
    expect(error.data?.recovery?.hint).toBe(line);
    expect(firstText(result.content)).toContain(`openmeteo_get_forecast: ${line}`);
    expect(upstream).not.toHaveBeenCalled();
  });
});

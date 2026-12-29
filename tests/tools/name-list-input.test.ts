/**
 * @fileoverview Per-tool wiring of the name-list inputs (#96): each weather tool's
 * Open-Meteo key aliases (`hourly`, `daily`, `current`) reach their canonical
 * `*_variables` field, the comma split reaches every list field it wraps, and the
 * fields it does not wrap keep their own behavior. The split's full value table lives in
 * `name-input.test.ts`; this file holds one case per side of each wiring branch, and the
 * one table of a comma inside an array element across every list field: the same
 * request, echo, notices, and guards as the names sent as separate elements.
 * @module tests/tools/name-list-input.test
 */

import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  openmeteoGetAirQualityTool,
  openmeteoGetClimateTool,
  openmeteoGetEnsembleTool,
  openmeteoGetFloodTool,
  openmeteoGetForecastTool,
  openmeteoGetHistoricalTool,
  openmeteoGetMarineTool,
  openmeteoGetSeasonalTool,
} from '@/mcp-server/tools/definitions/index.js';
import { firstText } from '../helpers/content.js';
import { upstream } from '../helpers/upstream-spy.js';
import { type WireError, wireError } from '../helpers/wire-error.js';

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
  | typeof openmeteoGetClimateTool
  | typeof openmeteoGetSeasonalTool;

type Alias = 'current' | 'hourly' | 'minutely_15' | 'daily' | 'monthly' | 'weekly';

/**
 * Every variable field: its tool, the rest of a valid call, and two names the tool's
 * catalog files under that field's cadence. The field's alias is its Open-Meteo
 * parameter name, which is also the key the service receives.
 */
const FIELDS: {
  tool: AnyTool;
  rest: Record<string, unknown>;
  alias: Alias;
  pair: [string, string];
}[] = [
  {
    tool: openmeteoGetForecastTool,
    rest: SEATTLE,
    alias: 'current',
    pair: ['temperature_2m', 'wind_speed_10m'],
  },
  {
    tool: openmeteoGetForecastTool,
    rest: SEATTLE,
    alias: 'hourly',
    pair: ['temperature_2m', 'precipitation'],
  },
  {
    tool: openmeteoGetForecastTool,
    rest: SEATTLE,
    alias: 'minutely_15',
    pair: ['precipitation', 'temperature_2m'],
  },
  {
    tool: openmeteoGetForecastTool,
    rest: SEATTLE,
    alias: 'daily',
    pair: ['temperature_2m_max', 'precipitation_sum'],
  },
  {
    tool: openmeteoGetHistoricalTool,
    rest: HISTORICAL,
    alias: 'hourly',
    pair: ['temperature_2m', 'precipitation'],
  },
  {
    tool: openmeteoGetHistoricalTool,
    rest: HISTORICAL,
    alias: 'daily',
    pair: ['temperature_2m_max', 'precipitation_sum'],
  },
  {
    tool: openmeteoGetMarineTool,
    rest: SEATTLE,
    alias: 'current',
    pair: ['wave_height', 'wave_period'],
  },
  {
    tool: openmeteoGetMarineTool,
    rest: SEATTLE,
    alias: 'hourly',
    pair: ['wave_height', 'wave_period'],
  },
  {
    tool: openmeteoGetMarineTool,
    rest: SEATTLE,
    alias: 'daily',
    pair: ['wave_height_max', 'wave_period_max'],
  },
  { tool: openmeteoGetAirQualityTool, rest: SEATTLE, alias: 'current', pair: ['pm2_5', 'pm10'] },
  { tool: openmeteoGetAirQualityTool, rest: SEATTLE, alias: 'hourly', pair: ['pm2_5', 'pm10'] },
  {
    tool: openmeteoGetEnsembleTool,
    rest: SEATTLE,
    alias: 'hourly',
    pair: ['temperature_2m', 'precipitation'],
  },
  {
    tool: openmeteoGetEnsembleTool,
    rest: SEATTLE,
    alias: 'daily',
    pair: ['temperature_2m_max', 'precipitation_sum'],
  },
  {
    tool: openmeteoGetFloodTool,
    rest: SEATTLE,
    alias: 'daily',
    pair: ['river_discharge', 'river_discharge_max'],
  },
  {
    tool: openmeteoGetClimateTool,
    rest: CLIMATE,
    alias: 'daily',
    pair: ['temperature_2m_max', 'precipitation_sum'],
  },
  {
    tool: openmeteoGetSeasonalTool,
    rest: SEATTLE,
    alias: 'monthly',
    pair: ['temperature_2m_anomaly', 'runoff_anomaly'],
  },
  {
    tool: openmeteoGetSeasonalTool,
    rest: SEATTLE,
    alias: 'weekly',
    pair: ['temperature_2m_anomaly', 'temperature_2m_efi'],
  },
];

/** The cadences a tool has no field for: each alias stays an unknown key there. */
const UNDECLARED: {
  tool: AnyTool;
  rest: Record<string, unknown>;
  alias: Alias;
  field: string;
  name: string;
}[] = [
  {
    tool: openmeteoGetHistoricalTool,
    rest: HISTORICAL,
    alias: 'current',
    field: 'daily_variables',
    name: 'temperature_2m_max',
  },
  {
    tool: openmeteoGetHistoricalTool,
    rest: HISTORICAL,
    alias: 'minutely_15',
    field: 'daily_variables',
    name: 'temperature_2m_max',
  },
  {
    tool: openmeteoGetAirQualityTool,
    rest: SEATTLE,
    alias: 'daily',
    field: 'hourly_variables',
    name: 'pm2_5',
  },
  {
    tool: openmeteoGetEnsembleTool,
    rest: SEATTLE,
    alias: 'current',
    field: 'daily_variables',
    name: 'temperature_2m_max',
  },
  {
    tool: openmeteoGetFloodTool,
    rest: SEATTLE,
    alias: 'hourly',
    field: 'daily_variables',
    name: 'river_discharge',
  },
  {
    tool: openmeteoGetFloodTool,
    rest: SEATTLE,
    alias: 'current',
    field: 'daily_variables',
    name: 'river_discharge',
  },
  {
    tool: openmeteoGetClimateTool,
    rest: CLIMATE,
    alias: 'hourly',
    field: 'daily_variables',
    name: 'temperature_2m_max',
  },
  {
    tool: openmeteoGetClimateTool,
    rest: CLIMATE,
    alias: 'current',
    field: 'daily_variables',
    name: 'temperature_2m_max',
  },
];

/** The array `models` fields: a valid call around them, and two names from the tool's catalog. */
const MODEL_FIELDS: {
  tool: AnyTool;
  rest: Record<string, unknown>;
  pair: [string, string];
  /** The models the tool sends when the caller's models is omitted or blank; absent when none. */
  omitted?: string[];
}[] = [
  {
    tool: openmeteoGetForecastTool,
    rest: { ...SEATTLE, hourly_variables: ['temperature_2m'] },
    pair: ['ecmwf_ifs025', 'ncep_gfs_seamless'],
  },
  {
    tool: openmeteoGetHistoricalTool,
    rest: { ...HISTORICAL, daily_variables: ['temperature_2m_max'] },
    pair: ['era5', 'era5_land'],
  },
  {
    tool: openmeteoGetMarineTool,
    rest: { ...SEATTLE, hourly_variables: ['wave_height'] },
    pair: ['ecmwf_wam', 'ncep_gfswave016'],
  },
  {
    tool: openmeteoGetEnsembleTool,
    rest: { ...SEATTLE, hourly_variables: ['temperature_2m'] },
    pair: ['ecmwf_ifs025_ensemble', 'ncep_gefs025'],
    omitted: ['ecmwf_ifs025_ensemble'],
  },
  {
    tool: openmeteoGetFloodTool,
    rest: { ...SEATTLE, daily_variables: ['river_discharge'] },
    pair: ['seamless_v4', 'consolidated_v4'],
  },
  {
    tool: openmeteoGetClimateTool,
    rest: { ...CLIMATE, daily_variables: ['temperature_2m_max'] },
    pair: ['MRI_AGCM3_2_S', 'EC_Earth3P_HR'],
    omitted: ['MRI_AGCM3_2_S'],
  },
];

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
});

describe('Open-Meteo key aliases', () => {
  it.each(FIELDS)(
    '$tool.name accepts $alias for its _variables field',
    async ({ tool, rest, alias, pair }) => {
      await callTool(tool, { ...rest, [alias]: pair });

      expect(upstream).toHaveBeenCalledTimes(1);
      expect(sentParams()[alias]).toEqual(pair);
    },
  );

  it.each(UNDECLARED)(
    '$tool.name keeps $alias an unknown key',
    async ({ tool, rest, alias, field, name }) => {
      const error = await wireError(tool, { ...rest, [field]: [name], [alias]: [name] } as never);

      expect(error.code).toBe(-32602);
      expect(error.message).toContain(`Unrecognized key: "${alias}"`);
      // Not the alias-of-a-field rejection, which carries the same code and message.
      expect(error.data?.recovery?.hint).toMatch(
        new RegExp(`^Unknown key ${alias}\\. This tool accepts: `),
      );
      expect(upstream).not.toHaveBeenCalled();
    },
  );

  it.each(FIELDS)(
    '$tool.name rejects $alias sent beside its _variables field as an alias of it',
    async ({ tool, rest, alias, pair }) => {
      const error = await wireError(tool, {
        ...rest,
        [alias]: [pair[0]],
        [`${alias}_variables`]: [pair[1]],
      } as never);

      expect(error.code).toBe(-32602);
      expect(error.data?.recovery?.hint).toBe(
        `${alias} is an alias of ${alias}_variables; send one of them, not both.`,
      );
      expect(upstream).not.toHaveBeenCalled();
    },
  );

  it('rejects current: true as a list of the wrong type, naming the field it validated', async () => {
    const error = await wireError(openmeteoGetForecastTool, { ...SEATTLE, current: true } as never);

    expect(error.code).toBe(-32602);
    expect(error.message).toBe(
      'Input validation error: Invalid arguments for tool openmeteo_get_forecast: current_variables: Send an array of names, not a boolean.',
    );
    expect(error.data?.recovery?.hint).toBe(
      'current_variables: Send an array of names, not a boolean. Validated current as current_variables.',
    );
    expect(upstream).not.toHaveBeenCalled();
  });

  it('sends a comma-joined alias exactly as the canonical array', async () => {
    await callTool(openmeteoGetForecastTool, {
      latitude: 47.61,
      longitude: -122.33,
      daily: 'temperature_2m_max,precipitation_sum',
    });
    const viaAlias = upstream.mock.calls[0];

    upstream.mockReset();
    await callTool(openmeteoGetForecastTool, {
      latitude: 47.61,
      longitude: -122.33,
      daily_variables: ['temperature_2m_max', 'precipitation_sum'],
    });

    expect(viaAlias?.slice(0, 3)).toEqual(upstream.mock.calls[0]?.slice(0, 3));
    expect(viaAlias?.[2]).toMatchObject({ daily: ['temperature_2m_max', 'precipitation_sum'] });
  });
});

describe('comma-joined lists on every wrapped field', () => {
  it.each(FIELDS)(
    '$tool.name splits the $alias _variables field',
    async ({ tool, rest, alias, pair }) => {
      await callTool(tool, { ...rest, [`${alias}_variables`]: `${pair[0]},${pair[1]}` });

      expect(sentParams()[alias]).toEqual(pair);
    },
  );

  it.each(MODEL_FIELDS)('$tool.name splits models', async ({ tool, rest, pair }) => {
    await callTool(tool, { ...rest, models: `${pair[0]},${pair[1]}` });

    expect(sentParams().models).toEqual(pair);
  });

  it('splits the ensemble models string into trimmed names (#98)', async () => {
    await callTool(openmeteoGetEnsembleTool, {
      ...SEATTLE,
      hourly_variables: ['temperature_2m'],
      models: ' ecmwf_ifs025_ensemble , ncep_gefs025, ',
    });

    expect(sentParams().models).toEqual(['ecmwf_ifs025_ensemble', 'ncep_gefs025']);
  });
});

describe('a comma inside a list element', () => {
  /**
   * A canned answer carrying `columns` in the `alias` block — the first column partly
   * null and the rest all null — so a call reaches its echo and its coverage notices.
   */
  function answer(alias: Alias, columns: readonly string[]): Record<string, unknown> {
    const envelope = {
      latitude: 47.6,
      longitude: -122.3,
      elevation: 50,
      generationtime_ms: 0.1,
      timezone: 'GMT',
      timezone_abbreviation: 'GMT',
      utc_offset_seconds: 0,
    };
    const units = Object.fromEntries(columns.map((column) => [column, 'm']));
    if (alias === 'current') {
      const values = columns.map((column, i) => [column, i === 0 ? 1.5 : null]);
      return {
        ...envelope,
        current_units: { time: 'iso8601', interval: 'seconds', ...units },
        current: { time: '2024-07-01T00:00', interval: 900, ...Object.fromEntries(values) },
      };
    }
    const time =
      alias === 'hourly'
        ? ['2024-07-01T00:00', '2024-07-01T01:00']
        : alias === 'minutely_15'
          ? ['2024-07-01T00:00', '2024-07-01T00:15']
          : ['2024-07-01', '2024-07-02'];
    const values = columns.map((column, i) => [column, i === 0 ? [1.5, null] : [null, null]]);
    return {
      ...envelope,
      [`${alias}_units`]: { time: 'iso8601', ...units },
      [alias]: { time, ...Object.fromEntries(values) },
    };
  }

  /** Calls `tool` against `response`: what the service received, and what the caller got. */
  async function answered(
    tool: AnyTool,
    args: Record<string, unknown>,
    response: Record<string, unknown>,
  ) {
    upstream.mockReset();
    upstream.mockResolvedValue(response);
    const result = await runToolContract(tool, args as never);
    return { sent: upstream.mock.calls.map((call) => call.slice(0, 3)), result };
  }

  /** The text of every content block, joined. */
  const contentText = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n');

  it.each(FIELDS)(
    '$tool.name sends and answers ["a,b"] in its $alias field exactly as ["a", "b"]',
    async ({ tool, rest, alias, pair }) => {
      const field = `${alias}_variables`;
      const response = answer(alias, pair);
      const joined = await answered(tool, { ...rest, [field]: [pair.join(',')] }, response);
      const separate = await answered(tool, { ...rest, [field]: pair }, response);

      expect(separate.result.isError).toBeFalsy();
      expect(separate.sent[0]?.[2]).toMatchObject({ [alias]: pair });
      expect(joined.sent).toEqual(separate.sent);
      expect(joined.result).toEqual(separate.result);
    },
  );

  it.each(MODEL_FIELDS)(
    '$tool.name sends and answers models ["a,b"] exactly as ["a", "b"]',
    async ({ tool, rest, pair }) => {
      const [field, names] = Object.entries(rest).find(([key]) => key.endsWith('_variables')) as [
        string,
        string[],
      ];
      const response = answer(field.replace('_variables', '') as Alias, names);
      const joined = await answered(tool, { ...rest, models: [pair.join(',')] }, response);
      const separate = await answered(tool, { ...rest, models: pair }, response);

      expect(separate.result.isError).toBeFalsy();
      expect(separate.sent[0]?.[2]).toMatchObject({ models: pair });
      expect(joined.sent).toEqual(separate.sent);
      expect(joined.result).toEqual(separate.result);
    },
  );

  it.each(FIELDS)(
    '$tool.name trims padded segments and drops blank ones in its $alias field',
    async ({ tool, rest, alias, pair }) => {
      await callTool(tool, {
        ...rest,
        [`${alias}_variables`]: [` ${pair[0]} , ,`, `,${pair[1]}\t`],
      });

      expect(sentParams()[alias]).toEqual(pair);
    },
  );

  it.each(FIELDS)(
    '$tool.name refuses [","] alone in its $alias field, before any request',
    async ({ tool, rest, alias }) => {
      const error = await wireError(tool, { ...rest, [`${alias}_variables`]: [','] } as never);

      // The seasonal tool checks for a comma-only list first; the others for no list at all.
      expect(error.data?.reason).toBe(
        tool === openmeteoGetSeasonalTool ? 'invalid_variable' : 'no_variables_requested',
      );
      expect(upstream).not.toHaveBeenCalled();
    },
  );

  const DELIMITER_ONLY_MODELS: unknown[] = [[',,,'], ',,,', [' , '], ' , ', [' ', ',']];

  it.each(
    MODEL_FIELDS.flatMap(({ tool, rest }) =>
      DELIMITER_ONLY_MODELS.map((models) => ({ name: tool.name, tool, rest, models })),
    ),
  )(
    '$name rejects delimiter-only models $models as invalid_variable before any request (#119)',
    async ({ tool, rest, models }) => {
      const result = await callTool(tool, { ...rest, models });

      expect(result.isError).toBe(true);
      const { error } = result.structuredContent as { error: WireError };
      expect(error.data?.reason).toBe('invalid_variable');
      expect(error.message).toContain('models');
      expect(error.message).toContain('omit models');
      expect(error.data?.recovery?.hint).toContain('models');
      expect(error.data?.recovery?.hint).toContain('omit models');
      expect(firstText(result.content)).toContain('models');
      expect(firstText(result.content)).toContain('omit models');
      expect(upstream).not.toHaveBeenCalled();
    },
  );

  it.each(
    MODEL_FIELDS.flatMap(({ tool, rest, omitted }) =>
      [[], '', [''], [' '], ' '].map((models) => ({
        name: tool.name,
        tool,
        rest,
        omitted,
        models,
      })),
    ),
  )(
    '$name still reads blank or empty models $models as omitted (#119)',
    async ({ tool, rest, omitted, models }) => {
      await callTool(tool, { ...rest, models });

      expect(upstream).toHaveBeenCalledTimes(1);
      expect(sentParams().models).toEqual(omitted);
    },
  );

  it.each([
    { label: 'array with trailing comma', models: ['era5', ','] },
    { label: 'string with trailing comma', models: 'era5,' },
    { label: 'array with leading comma entry', models: [' , ', 'era5'] },
  ])(
    'openmeteo_get_historical still accepts mixed real + comma models ($label) (#119)',
    async ({ models }) => {
      await callTool(openmeteoGetHistoricalTool, {
        ...HISTORICAL,
        daily_variables: ['temperature_2m_max'],
        models,
      });

      expect(upstream).toHaveBeenCalledTimes(1);
      expect(sentParams().models).toEqual(['era5']);
    },
  );

  const SECONDARY_DELIMITER_ONLY: {
    tool: AnyTool;
    rest: Record<string, unknown>;
    sentKey: string;
    canonical: string;
    value: unknown;
  }[] = [
    {
      tool: openmeteoGetForecastTool,
      rest: { ...SEATTLE, daily_variables: ['temperature_2m_max'] },
      sentKey: 'hourly_variables',
      canonical: 'hourly_variables',
      value: [','],
    },
    {
      tool: openmeteoGetForecastTool,
      rest: { ...SEATTLE, daily_variables: ['temperature_2m_max'] },
      sentKey: 'hourly',
      canonical: 'hourly_variables',
      value: ',',
    },
    {
      tool: openmeteoGetForecastTool,
      rest: { ...SEATTLE, hourly_variables: ['temperature_2m'] },
      sentKey: 'current_variables',
      canonical: 'current_variables',
      value: [','],
    },
    {
      tool: openmeteoGetForecastTool,
      rest: { ...SEATTLE, hourly_variables: ['temperature_2m'] },
      sentKey: 'daily_variables',
      canonical: 'daily_variables',
      value: ' , ',
    },
    {
      tool: openmeteoGetHistoricalTool,
      rest: { ...HISTORICAL, daily_variables: ['temperature_2m_max'] },
      sentKey: 'hourly_variables',
      canonical: 'hourly_variables',
      value: [','],
    },
    {
      tool: openmeteoGetHistoricalTool,
      rest: { ...HISTORICAL, hourly_variables: ['temperature_2m'] },
      sentKey: 'daily',
      canonical: 'daily_variables',
      value: ',,,',
    },
    {
      tool: openmeteoGetMarineTool,
      rest: { ...SEATTLE, daily_variables: ['wave_height_max'] },
      sentKey: 'hourly_variables',
      canonical: 'hourly_variables',
      value: [','],
    },
    {
      tool: openmeteoGetMarineTool,
      rest: { ...SEATTLE, hourly_variables: ['wave_height'] },
      sentKey: 'current_variables',
      canonical: 'current_variables',
      value: [','],
    },
    {
      tool: openmeteoGetAirQualityTool,
      rest: { ...SEATTLE, current_variables: ['pm2_5'] },
      sentKey: 'hourly_variables',
      canonical: 'hourly_variables',
      value: [','],
    },
    {
      tool: openmeteoGetAirQualityTool,
      rest: { ...SEATTLE, hourly_variables: ['pm2_5'] },
      sentKey: 'current',
      canonical: 'current_variables',
      value: ',',
    },
    {
      tool: openmeteoGetEnsembleTool,
      rest: { ...SEATTLE, daily_variables: ['temperature_2m_max'] },
      sentKey: 'hourly_variables',
      canonical: 'hourly_variables',
      value: [','],
    },
    {
      tool: openmeteoGetEnsembleTool,
      rest: { ...SEATTLE, hourly_variables: ['temperature_2m'] },
      sentKey: 'daily_variables',
      canonical: 'daily_variables',
      value: [' ', ','],
    },
  ];

  it.each(SECONDARY_DELIMITER_ONLY)(
    '$tool.name rejects delimiter-only $sentKey beside a valid cadence as invalid_variable naming $canonical (#119)',
    async ({ tool, rest, sentKey, canonical, value }) => {
      const result = await callTool(tool, { ...rest, [sentKey]: value });

      expect(result.isError).toBe(true);
      const { error } = result.structuredContent as { error: WireError };
      expect(error.data?.reason).toBe('invalid_variable');
      expect(error.message).toContain(canonical);
      expect(error.message).toContain(`omit ${canonical}`);
      expect(error.data?.recovery?.hint).toContain(canonical);
      expect(error.data?.recovery?.hint).toContain(`omit ${canonical}`);
      expect(firstText(result.content)).toContain(canonical);
      expect(upstream).not.toHaveBeenCalled();
    },
  );

  /** Each cadence-checked field, a name filed under its cadence, and one filed under the other. */
  const CADENCE_CHECKED: {
    tool: AnyTool;
    rest: Record<string, unknown>;
    field: string;
    valid: string;
    misplaced: string;
  }[] = [
    {
      tool: openmeteoGetForecastTool,
      rest: SEATTLE,
      field: 'hourly_variables',
      valid: 'temperature_2m',
      misplaced: 'precipitation_sum',
    },
    {
      tool: openmeteoGetForecastTool,
      rest: SEATTLE,
      field: 'daily_variables',
      valid: 'temperature_2m_max',
      misplaced: 'cloud_cover',
    },
    {
      tool: openmeteoGetHistoricalTool,
      rest: HISTORICAL,
      field: 'hourly_variables',
      valid: 'temperature_2m',
      misplaced: 'precipitation_sum',
    },
    {
      tool: openmeteoGetHistoricalTool,
      rest: HISTORICAL,
      field: 'daily_variables',
      valid: 'temperature_2m_max',
      misplaced: 'cloud_cover',
    },
    {
      tool: openmeteoGetMarineTool,
      rest: SEATTLE,
      field: 'current_variables',
      valid: 'wave_height',
      misplaced: 'wave_height_max',
    },
    {
      tool: openmeteoGetMarineTool,
      rest: SEATTLE,
      field: 'hourly_variables',
      valid: 'wave_height',
      misplaced: 'wave_height_max',
    },
    {
      tool: openmeteoGetMarineTool,
      rest: SEATTLE,
      field: 'daily_variables',
      valid: 'wave_height_max',
      misplaced: 'wave_height',
    },
    {
      tool: openmeteoGetEnsembleTool,
      rest: SEATTLE,
      field: 'hourly_variables',
      valid: 'temperature_2m',
      misplaced: 'precipitation_sum',
    },
    {
      tool: openmeteoGetEnsembleTool,
      rest: SEATTLE,
      field: 'daily_variables',
      valid: 'temperature_2m_max',
      misplaced: 'precipitation',
    },
  ];

  it.each(CADENCE_CHECKED)(
    '$tool.name names only the misplaced half of a $field element, before any request',
    async ({ tool, rest, field, valid, misplaced }) => {
      const error = await wireError(tool, { ...rest, [field]: [`${valid},${misplaced}`] } as never);

      expect(error.data?.reason).toBe('variable_wrong_cadence');
      expect(error.message).toContain(`${misplaced} is not valid in ${field}`);
      expect(error.message).not.toContain(`${valid} is not valid`);
      expect(upstream).not.toHaveBeenCalled();
    },
  );

  it.each([
    { tool: openmeteoGetForecastTool, rest: SEATTLE },
    { tool: openmeteoGetHistoricalTool, rest: HISTORICAL },
  ])(
    '$tool.name answers hourly ["temperature_2m,temperature_2m_max"] with both columns',
    async ({ tool, rest }) => {
      const pair = ['temperature_2m', 'temperature_2m_max'];
      const { sent, result } = await answered(
        tool,
        { ...rest, hourly_variables: [pair.join(',')] },
        answer('hourly', pair),
      );

      expect(result.isError).toBeFalsy();
      expect(sent[0]?.[2]).toMatchObject({ hourly: pair });
      const { hourly } = result.structuredContent as { hourly: Record<string, unknown>[] };
      // A GMT envelope: every instant carries +00:00 (#109).
      expect(hourly[0]).toEqual({
        time: '2024-07-01T00:00+00:00',
        temperature_2m: 1.5,
        temperature_2m_max: null,
      });
    },
  );

  it('rejects forecast current_variables beside a comma-joined pair of models, before any request', async () => {
    const error = await wireError(openmeteoGetForecastTool, {
      ...SEATTLE,
      current_variables: ['temperature_2m'],
      models: ['ecmwf_ifs025,ncep_gfs_seamless'],
    } as never);

    expect(error.data?.reason).toBe('current_multi_model');
    expect(error.message).toContain('2 models (ecmwf_ifs025, ncep_gfs_seamless)');
    expect(upstream).not.toHaveBeenCalled();
  });

  it.each([
    {
      tool: openmeteoGetForecastTool,
      rest: { ...SEATTLE, hourly_variables: ['temperature_2m'] },
      at: 'icon_d2,ecmwf_ifs025',
    },
    {
      tool: openmeteoGetHistoricalTool,
      rest: { ...HISTORICAL, hourly_variables: ['temperature_2m'] },
      at: 'cerra,era5',
    },
  ])(
    '$tool.name calls plain columns unattributable when models ["$at"] answers with one model',
    async ({ tool, rest, at }) => {
      const { result } = await answered(
        tool,
        { ...rest, models: [at] },
        answer('hourly', ['temperature_2m']),
      );

      const { notice } = result.structuredContent as { notice?: string };
      expect(notice).toContain(`2 models were requested (${at.split(',').join(', ')})`);
      expect(notice).toContain('unattributable');
      expect(contentText(result)).toContain('unattributable');
    },
  );

  /** `count` distinct names, `name_0` … `name_{count-1}`. */
  const names = (count: number): string[] => Array.from({ length: count }, (_, i) => `name_${i}`);

  it('returns the same 24 rows for 51 hourly variables as an array, comma string, and single joined element (#127)', async () => {
    const vars = names(51);
    const time = Array.from(
      { length: 24 },
      (_, h) => `2026-12-14T${String(h).padStart(2, '0')}:00`,
    );
    const response = {
      latitude: 47.621212,
      longitude: -122.33495,
      elevation: 72,
      generationtime_ms: 2.6,
      timezone: 'America/Los_Angeles',
      timezone_abbreviation: 'GMT-8',
      utc_offset_seconds: -28800,
      hourly_units: { time: 'iso8601', ...Object.fromEntries(vars.map((v) => [v, '°C'])) },
      hourly: {
        time,
        ...Object.fromEntries(vars.map((v, idx) => [v, time.map((_, h) => idx + h)])),
      },
    };

    const viaArray = await answered(
      openmeteoGetForecastTool,
      { ...SEATTLE, forecast_days: 1, hourly_variables: vars },
      response,
    );
    const viaString = await answered(
      openmeteoGetForecastTool,
      { ...SEATTLE, forecast_days: 1, hourly_variables: vars.join(',') },
      response,
    );
    const viaSingleElement = await answered(
      openmeteoGetForecastTool,
      { ...SEATTLE, forecast_days: 1, hourly_variables: [vars.join(',')] },
      response,
    );

    expect(viaArray.result.isError).toBeFalsy();
    expect(viaArray.sent[0]?.[2]).toMatchObject({ hourly: vars });
    expect((viaArray.result.structuredContent as { record_count: number }).record_count).toBe(24);
    expect(viaString.sent).toEqual(viaArray.sent);
    expect(viaString.result).toEqual(viaArray.result);
    expect(viaSingleElement.sent).toEqual(viaArray.sent);
    expect(viaSingleElement.result).toEqual(viaArray.result);
  });

  it.each([
    {
      tool: openmeteoGetForecastTool,
      args: SEATTLE,
      field: 'hourly_variables',
      key: 'hourly',
      count: 51,
    },
    {
      tool: openmeteoGetFloodTool,
      args: { ...SEATTLE, daily_variables: ['river_discharge'] },
      field: 'models',
      key: 'models',
      count: 7,
    },
  ])(
    '$tool.name sends all $count names as an array, comma string, and single joined element by default (#127)',
    async ({ tool, args, field, key, count }) => {
      for (const value of [names(count), names(count).join(','), [names(count).join(',')]]) {
        upstream.mockReset();
        await callTool(tool, { ...args, [field]: value });

        expect(upstream).toHaveBeenCalledTimes(1);
        expect(sentParams()[key]).toEqual(names(count));
      }
    },
  );
});

describe('advertised input schemas (#127)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  /**
   * Every wrapped list field and its legacy item cap (enforced/advertised only when
   * OPENMETEO_CLAMP_LIMITS=false); no cap on ensemble models in either mode (#110).
   */
  const WRAPPED: {
    toolExport:
      | 'openmeteoGetForecastTool'
      | 'openmeteoGetHistoricalTool'
      | 'openmeteoGetMarineTool'
      | 'openmeteoGetAirQualityTool'
      | 'openmeteoGetEnsembleTool'
      | 'openmeteoGetFloodTool'
      | 'openmeteoGetClimateTool'
      | 'openmeteoGetSeasonalTool';
    field: string;
    legacyMaxItems?: number;
  }[] = [
    { toolExport: 'openmeteoGetForecastTool', field: 'current_variables', legacyMaxItems: 50 },
    { toolExport: 'openmeteoGetForecastTool', field: 'hourly_variables', legacyMaxItems: 50 },
    { toolExport: 'openmeteoGetForecastTool', field: 'minutely_15_variables', legacyMaxItems: 50 },
    { toolExport: 'openmeteoGetForecastTool', field: 'daily_variables', legacyMaxItems: 50 },
    { toolExport: 'openmeteoGetForecastTool', field: 'models', legacyMaxItems: 57 },
    { toolExport: 'openmeteoGetHistoricalTool', field: 'hourly_variables', legacyMaxItems: 50 },
    { toolExport: 'openmeteoGetHistoricalTool', field: 'daily_variables', legacyMaxItems: 50 },
    { toolExport: 'openmeteoGetHistoricalTool', field: 'models', legacyMaxItems: 8 },
    { toolExport: 'openmeteoGetMarineTool', field: 'current_variables', legacyMaxItems: 50 },
    { toolExport: 'openmeteoGetMarineTool', field: 'hourly_variables', legacyMaxItems: 50 },
    { toolExport: 'openmeteoGetMarineTool', field: 'daily_variables', legacyMaxItems: 50 },
    { toolExport: 'openmeteoGetMarineTool', field: 'models', legacyMaxItems: 10 },
    { toolExport: 'openmeteoGetAirQualityTool', field: 'current_variables', legacyMaxItems: 50 },
    { toolExport: 'openmeteoGetAirQualityTool', field: 'hourly_variables', legacyMaxItems: 50 },
    { toolExport: 'openmeteoGetEnsembleTool', field: 'hourly_variables', legacyMaxItems: 50 },
    { toolExport: 'openmeteoGetEnsembleTool', field: 'daily_variables', legacyMaxItems: 50 },
    { toolExport: 'openmeteoGetEnsembleTool', field: 'models' },
    { toolExport: 'openmeteoGetFloodTool', field: 'daily_variables', legacyMaxItems: 20 },
    { toolExport: 'openmeteoGetFloodTool', field: 'models', legacyMaxItems: 6 },
    { toolExport: 'openmeteoGetClimateTool', field: 'daily_variables', legacyMaxItems: 50 },
    { toolExport: 'openmeteoGetClimateTool', field: 'models', legacyMaxItems: 7 },
    { toolExport: 'openmeteoGetSeasonalTool', field: 'monthly_variables' },
    { toolExport: 'openmeteoGetSeasonalTool', field: 'weekly_variables' },
  ];

  async function loadTools(clampLimits: string | undefined) {
    vi.resetModules();
    vi.stubEnv('OPENMETEO_CLAMP_LIMITS', clampLimits);
    return await import('@/mcp-server/tools/definitions/index.js');
  }

  it('omits maxItems on all 23 wrapped list fields by default', async () => {
    const tools = await loadTools(undefined);
    for (const { toolExport, field } of WRAPPED) {
      const tool = tools[toolExport];
      const advertised = tool.input['~standard'].jsonSchema.input({
        target: 'draft-2020-12',
      }) as { properties: Record<string, unknown>; required?: string[] };

      expect(advertised.properties[field], `${tool.name}.${field}`).toStrictEqual({
        description: expect.any(String),
        type: 'array',
        items: { type: 'string' },
      });
      expect(advertised.required ?? []).not.toContain(field);
    }
  });

  it('emits legacy maxItems on the 20 capped fields (ensemble models and the seasonal lists never had one) when OPENMETEO_CLAMP_LIMITS=false', async () => {
    const tools = await loadTools('false');
    for (const { toolExport, field, legacyMaxItems } of WRAPPED) {
      const tool = tools[toolExport];
      const advertised = tool.input['~standard'].jsonSchema.input({
        target: 'draft-2020-12',
      }) as { properties: Record<string, unknown>; required?: string[] };

      expect(advertised.properties[field], `${tool.name}.${field}`).toStrictEqual({
        description: expect.any(String),
        ...(legacyMaxItems !== undefined && { maxItems: legacyMaxItems }),
        type: 'array',
        items: { type: 'string' },
      });
      expect(advertised.required ?? []).not.toContain(field);
    }
  });
});

/**
 * @fileoverview Tests for openmeteo_get_seasonal over the real service with only `fetch`
 * stubbed, so the request it builds and the output it returns are tested together. The
 * values are Open-Meteo's own, captured on 2026-12-22 at Seattle, Denver, and 0, -140.
 * @module tests/tools/get-seasonal.tool.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openmeteoGetSeasonalTool } from '@/mcp-server/tools/definitions/get-seasonal.tool.js';
import { INLINE_CHARS } from '@/mcp-server/tools/spill-utils.js';
import { initOpenMeteoService } from '@/services/open-meteo/open-meteo-service.js';
import { firstText } from '../helpers/content.js';
import { BOTH_LISTS, MONTHLY_ONLY, WEEKLY_ONLY } from '../helpers/seasonal-names.js';
import { wireError } from '../helpers/wire-error.js';

const fetchMock = vi.fn();

type Column = { unit: string; values: (number | null)[] };
type Columns = Record<string, Column>;
type Args = Parameters<typeof runToolContract<typeof openmeteoGetSeasonalTool>>[1];

const MONTHS = ['12', '01', '02', '03', '04', '05', '06'].map(
  (month) => `${month === '12' ? 2026 : 2027}-${month}-01`,
);
/** The 32 Mondays a 217-day window covers; EC46 fills the first six. */
const WEEKS = Array.from({ length: 32 }, (_, i) =>
  new Date(Date.UTC(2026, 11, 21 + i * 7)).toISOString().slice(0, 10),
);

const SEA_SURFACE = 'sea_surface_temperature_anomaly';
const NONE: number[] = [];

const LAND = {
  monthly: {
    temperature_2m_anomaly: { unit: 'K', values: [1.6, 1.6, 1.3, 1.6, 1.3, 0.7, 0.7] },
    precipitation_anomaly: { unit: 'mm', values: [-4.3, 10.4, 9.3, 2.9, 2.1, 6.1, 9.9] },
    [SEA_SURFACE]: { unit: 'K', values: NONE },
  } as Columns,
  weekly: {
    temperature_2m_anomaly: { unit: 'K', values: [-0.6, 1, 1.7, 1.2, 1, 1.2] },
    temperature_2m_anomaly_gt0: { unit: '%', values: [17, 84, 84, 75, 74, 75] },
    temperature_2m_efi: { unit: '', values: [-0.2, 0.15, 0.25, 0.15, 0.15, 0.15] },
    [SEA_SURFACE]: { unit: 'K', values: [0.2, 0.2, 0.2, 0.2, 0.2, 0.2] },
  } as Columns,
};

const WATER = {
  monthly: {
    ...LAND.monthly,
    [SEA_SURFACE]: { unit: 'K', values: [5.6, 5.6, 5.3, 4.5, 4.6, 4.3] },
    wind_speed_10m_anomaly: { unit: 'km/h', values: [-14.4, -9.4, -4.7, -1.4, -3.2, -6.1] },
  } as Columns,
  weekly: {
    ...LAND.weekly,
    [SEA_SURFACE]: { unit: 'K', values: [5.4, 5.4, 5.4, 5.5, 5.4, 5.3] },
  } as Columns,
};

/** Answers like the seasonal endpoint: the requested columns, padded with null rows. */
function answerWith(point: { monthly: Columns; weekly: Columns }): void {
  fetchMock.mockImplementation((input: string) => {
    const url = new URL(input);
    if (url.hostname !== 'seasonal-api.open-meteo.com') {
      return Promise.reject(new Error(`unexpected host ${url.hostname}`));
    }
    const body: Record<string, unknown> = {
      latitude: 47.63466,
      longitude: -122.51613,
      elevation: 72,
      generationtime_ms: 1.25,
      utc_offset_seconds: 0,
      timezone: 'GMT',
      timezone_abbreviation: 'GMT',
    };
    for (const [list, time] of [
      ['monthly', MONTHS],
      ['weekly', WEEKS],
    ] as const) {
      const names = url.searchParams.get(list)?.split(',');
      if (!names) continue;
      const column = (name: string) => point[list][name] ?? { unit: 'K', values: NONE };
      body[`${list}_units`] = {
        time: 'iso8601',
        ...Object.fromEntries(names.map((name) => [name, column(name).unit])),
      };
      body[list] = {
        time,
        ...Object.fromEntries(
          names.map((name) => [name, time.map((_, i) => column(name).values[i] ?? null)]),
        ),
      };
    }
    return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
  });
}

const sent = () => new URL(String(fetchMock.mock.calls[0]?.[0])).searchParams;

interface Structured {
  elevation: number;
  latitude: number;
  monthly?: Record<string, unknown>[];
  monthly_units?: Record<string, string>;
  notice?: string;
  weekly?: Record<string, unknown>[];
  weekly_units?: Record<string, string>;
}

const POINT = { latitude: 47.61, longitude: -122.33 };

/** Runs a call that must succeed: its output as serialized to the client, and content[0]. */
async function run(args: Omit<Args, 'latitude' | 'longitude'>) {
  const result = await runToolContract(openmeteoGetSeasonalTool, { ...POINT, ...args } as Args);
  expect(result.isError).toBeFalsy();
  const out = JSON.parse(JSON.stringify(result.structuredContent)) as Structured;
  const all = result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n');
  return { all, out, text: firstText(result.content) };
}

const fail = (args: object) => wireError(openmeteoGetSeasonalTool, { ...POINT, ...args } as Args);

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('fetch', fetchMock);
  initOpenMeteoService();
  answerWith(LAND);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('openmeteo_get_seasonal request and rows', () => {
  it('serves both lists from one 217-day request without a timezone, on both surfaces', async () => {
    const { out, text } = await run({
      monthly_variables: ['temperature_2m_anomaly'],
      weekly_variables: 'temperature_2m_anomaly, temperature_2m_anomaly_gt0,temperature_2m_efi',
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      'https://seasonal-api.open-meteo.com/v1/seasonal?latitude=47.61&longitude=-122.33&monthly=temperature_2m_anomaly&weekly=temperature_2m_anomaly,temperature_2m_anomaly_gt0,temperature_2m_efi&forecast_days=217&temperature_unit=celsius&wind_speed_unit=kmh&precipitation_unit=mm',
    );
    expect(out).toMatchObject({ latitude: 47.63466, elevation: 72 });
    expect(out.monthly).toHaveLength(7);
    expect(out.monthly?.at(-1)).toEqual({ time: '2027-06-01', temperature_2m_anomaly: 0.7 });
    // The last week with data; the 26 null weeks after it are gone.
    expect(out.weekly).toHaveLength(6);
    expect(out.weekly?.at(-1)).toEqual({
      time: '2027-01-25',
      temperature_2m_anomaly: 1.2,
      temperature_2m_anomaly_gt0: 75,
      temperature_2m_efi: 0.15,
    });
    expect(out.weekly_units).toEqual({
      time: 'iso8601',
      temperature_2m_anomaly: 'K',
      temperature_2m_anomaly_gt0: '%',
      temperature_2m_efi: '',
    });
    expect(out.notice).toBeUndefined();
    expect(text).toContain('### Monthly forecast (7 records');
    expect(text).toContain('**2027-06-01** — temperature_2m_anomaly: 0.7');
    expect(text).toContain(
      '**2027-01-25** — temperature_2m_anomaly: 1.2 | temperature_2m_anomaly_gt0: 75 | temperature_2m_efi: 0.15',
    );
    expect(text).not.toContain('2027-02-01** — temperature_2m_anomaly: null');
  });

  it('leaves out the block of a list that was not requested', async () => {
    const { out, text } = await run({ weekly: ['temperature_2m_efi'] } as never);

    expect(sent().has('monthly')).toBe(false);
    expect(out).not.toHaveProperty('monthly');
    expect(out).not.toHaveProperty('monthly_units');
    expect(text).not.toContain('Monthly forecast');
  });

  it('sends the unit choices and relays the units Open-Meteo answers with', async () => {
    answerWith({
      monthly: {
        temperature_2m_mean: { unit: '°F', values: [83, 83, 83, 82.9, 82.9, 82.6] },
        temperature_2m_anomaly: { unit: 'K', values: [3.5, 3.7, 3.8, 3.4, 3.3, 3.1] },
        precipitation_mean: { unit: 'inch', values: [11.921, 17.319, 14.043, 9.264, 10.15, 8.406] },
      },
      weekly: {},
    });
    const { out } = await run({
      monthly_variables: ['temperature_2m_mean', 'temperature_2m_anomaly', 'precipitation_mean'],
      temperature_unit: 'fahrenheit',
      precipitation_unit: 'inch',
      wind_speed_unit: 'mph',
    });

    expect(sent().get('temperature_unit')).toBe('fahrenheit');
    expect(sent().get('precipitation_unit')).toBe('inch');
    expect(sent().get('wind_speed_unit')).toBe('mph');
    expect(out.monthly_units).toMatchObject({
      temperature_2m_mean: '°F',
      temperature_2m_anomaly: 'K',
      precipitation_mean: 'inch',
    });
    expect(out.monthly?.[0]).toMatchObject({
      temperature_2m_mean: 83,
      temperature_2m_anomaly: 3.5,
    });
  });

  it('returns the widest call whole on both surfaces, under the inline ceiling', async () => {
    const monthly = [...BOTH_LISTS, ...MONTHLY_ONLY].filter(
      (name) => name !== 'sea_surface_temperature_mean',
    );
    const refused = /^(sea_surface_temperature_mean|wind_(speed|direction)_100?m_anomaly)$/;
    const weekly = [...BOTH_LISTS, ...WEEKLY_ONLY].filter((name) => !refused.test(name));
    const wide = (names: string[], rows: number): Columns =>
      Object.fromEntries(
        names.map((n) => [n, { unit: 'MJ/m²', values: Array(rows).fill(-1234.56) }]),
      );
    answerWith({ monthly: wide(monthly, 7), weekly: wide(weekly, 7) });

    const { all, out } = await run({ monthly_variables: monthly, weekly_variables: weekly });

    expect([monthly.length, weekly.length]).toEqual([72, 59]);
    expect([out.monthly?.length, out.weekly?.length]).toEqual([7, 7]);
    expect(JSON.stringify(out).length).toBeLessThan(INLINE_CHARS);
    expect(all.length).toBeLessThan(INLINE_CHARS);
    expect(all.match(/^\*\*20\d\d-\d\d-\d\d\*\* — /gm)).toHaveLength(14);
  });
});

describe('openmeteo_get_seasonal values that did not come back', () => {
  it('names a variable null in every kept row, and empties a list with none left', async () => {
    const { all, out } = await run({
      monthly_variables: ['temperature_2m_anomaly', 'runoff_anomaly'],
      weekly_variables: ['showers_mean', 'snowfall_mean'],
    });

    expect(out.monthly).toHaveLength(7);
    expect(out.monthly?.[0]).toMatchObject({ runoff_anomaly: null });
    expect(out.weekly).toEqual([]);
    expect(out.notice).toBe(
      'runoff_anomaly returned no data: every monthly value is null. showers_mean, snowfall_mean returned no data: every weekly value is null.',
    );
    expect(all).toContain('### Weekly forecast (0 records');
    expect(all).toContain('showers_mean, snowfall_mean returned no data');
  });

  it('blanks weekly sea surface filler on land without showing the monthly column it added', async () => {
    const { all, out } = await run({
      monthly_variables: ['temperature_2m_anomaly'],
      weekly_variables: ['temperature_2m_anomaly', SEA_SURFACE],
    });

    expect(sent().get('monthly')).toBe(`temperature_2m_anomaly,${SEA_SURFACE}`);
    expect(out.weekly).toHaveLength(6);
    for (const row of out.weekly ?? []) expect(row[SEA_SURFACE]).toBeNull();
    expect(out.monthly?.[0]).toEqual({ time: '2026-12-01', temperature_2m_anomaly: 1.6 });
    expect(out.monthly_units).not.toHaveProperty(SEA_SURFACE);
    expect(out.notice).toBe(
      'sea_surface_temperature_anomaly has no values at this point: the monthly ones are null, which is how Open-Meteo marks a land cell. Move the point onto open water, clear of the coast by about one 36 km grid cell. The weekly numbers Open-Meteo sends for it on land are filler, so they are returned as null.',
    );
    expect(all).toContain('Move the point onto open water');
    expect(all).not.toContain(`${SEA_SURFACE}: 0.2`);
  });

  it('returns an empty weekly list and no monthly block for a weekly-only call on land', async () => {
    const { out } = await run({ weekly_variables: [SEA_SURFACE] });

    expect(sent().get('monthly')).toBe(`${SEA_SURFACE},temperature_2m_anomaly`);
    expect(out.weekly).toEqual([]);
    expect(out).not.toHaveProperty('monthly');
    expect(out.notice).toContain('which is how Open-Meteo marks a land cell');
  });

  it('keeps weekly sea surface values on open water, and a monthly column the caller asked for', async () => {
    answerWith(WATER);
    const added = await run({ weekly_variables: [SEA_SURFACE] });
    expect(added.out.weekly?.map((row) => row[SEA_SURFACE])).toEqual([
      5.4, 5.4, 5.4, 5.5, 5.4, 5.3,
    ]);
    expect(added.out).not.toHaveProperty('monthly');
    expect(added.out.notice).toBeUndefined();

    const asked = await run({ monthly_variables: [SEA_SURFACE], weekly_variables: [SEA_SURFACE] });
    expect(new URL(String(fetchMock.mock.calls[1]?.[0])).searchParams.get('monthly')).toBe(
      `${SEA_SURFACE},temperature_2m_anomaly`,
    );
    expect(asked.out.monthly?.[0]).toEqual({ time: '2026-12-01', [SEA_SURFACE]: 5.6 });
    expect(asked.out.monthly_units).toEqual({ time: 'iso8601', [SEA_SURFACE]: 'K' });
  });

  it('calls the point land for a monthly-only call too, from a column it requests and drops', async () => {
    const { all, out } = await run({ monthly_variables: [SEA_SURFACE] });

    expect(sent().get('monthly')).toBe(`${SEA_SURFACE},temperature_2m_anomaly`);
    expect(out.monthly).toEqual([]);
    expect(out.monthly_units).toEqual({ time: 'iso8601', [SEA_SURFACE]: 'K' });
    expect(all).not.toContain('temperature_2m_anomaly');
    expect(out.notice).toBe(
      'sea_surface_temperature_anomaly has no values at this point: the monthly ones are null, which is how Open-Meteo marks a land cell. Move the point onto open water, clear of the coast by about one 36 km grid cell.',
    );
  });

  it('does not call the point land when the monthly forecast itself is missing', async () => {
    answerWith({ monthly: {}, weekly: WATER.weekly });
    const monthly = await run({ monthly_variables: [SEA_SURFACE] });
    expect(monthly.out.notice).toBe(
      'sea_surface_temperature_anomaly returned no data: every monthly value is null. Open-Meteo has no sea surface temperature on land: if this point is on land or at the coast, move it onto open water.',
    );

    // Weekly values come from another ECMWF system, so they do not show the monthly one ran.
    const weekly = await run({ weekly_variables: [SEA_SURFACE, 'temperature_2m_anomaly'] });
    expect(weekly.out.weekly).toHaveLength(6);
    expect(weekly.out.notice).toBe(
      'The weekly sea_surface_temperature_anomaly values are returned as null because they could not be checked: on land they are filler, and the monthly values that tell land from water are all null, as is the rest of the monthly data. Open-Meteo has no sea surface temperature on land: if this point is on land or at the coast, move it onto open water.',
    );
  });

  it('says weekly sea surface values could not be checked when the whole monthly forecast is null', async () => {
    answerWith({ monthly: {}, weekly: WATER.weekly });
    const { out } = await run({
      monthly_variables: ['temperature_2m_anomaly'],
      weekly_variables: [SEA_SURFACE],
    });

    expect(out.weekly).toEqual([]);
    expect(out.notice).toBe(
      'temperature_2m_anomaly returned no data: every monthly value is null. The weekly sea_surface_temperature_anomaly values are returned as null because they could not be checked: on land they are filler, and the monthly values that tell land from water are all null, as is the rest of the monthly data. Open-Meteo has no sea surface temperature on land: if this point is on land or at the coast, move it onto open water.',
    );
  });
});

describe('openmeteo_get_seasonal refusals before any request', () => {
  afterEach(() => {
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([{}, { monthly_variables: [] }, { monthly_variables: '', weekly_variables: [' '] }])(
    'answers %j as no_variables_requested',
    async (args) => {
      expect((await fail(args)).data?.reason).toBe('no_variables_requested');
    },
  );

  it('answers a comma-only list as invalid_variable, offering to omit it only beside a named one', async () => {
    const alone = await fail({ monthly_variables: ',,' });
    expect(alone.data?.reason).toBe('invalid_variable');
    expect(alone.message).toBe(
      'monthly_variables contained only commas and whitespace, with no variable names. Provide one or more variable names.',
    );
    expect(alone.data?.recovery?.hint).not.toContain('omit');

    const beside = await fail({ monthly_variables: ',', weekly_variables: ['temperature_2m_efi'] });
    expect(beside.message).toContain('or omit monthly_variables to drop that cadence');
  });

  it.each([
    [
      'monthly',
      'sea_surface_temperature_mean',
      'Use sea_surface_temperature_anomaly in monthly_variables',
    ],
    [
      'weekly',
      'sea_surface_temperature_mean',
      'Use sea_surface_temperature_anomaly in weekly_variables',
    ],
    [
      'weekly',
      'wind_speed_10m_anomaly',
      'Use wind_u_component_10m_anomaly and wind_v_component_10m_anomaly in weekly_variables',
    ],
    [
      'weekly',
      'wind_speed_100m_anomaly',
      'Use wind_u_component_100m_anomaly and wind_v_component_100m_anomaly in weekly_variables',
    ],
    [
      'weekly',
      'wind_direction_10m_anomaly',
      'Use wind_u_component_10m_anomaly and wind_v_component_10m_anomaly in weekly_variables',
    ],
    [
      'weekly',
      'wind_direction_100m_anomaly',
      'Use wind_u_component_100m_anomaly and wind_v_component_100m_anomaly in weekly_variables',
    ],
    // Weekly-only names: refused for their values, not sent to the list that refuses them too.
    [
      'monthly',
      'wind_speed_100m_anomaly',
      'Use wind_u_component_100m_anomaly and wind_v_component_100m_anomaly in weekly_variables',
    ],
    [
      'monthly',
      'wind_direction_10m_anomaly',
      'Use wind_u_component_10m_anomaly and wind_v_component_10m_anomaly in monthly_variables',
    ],
    [
      'monthly',
      'wind_direction_100m_anomaly',
      'Use wind_u_component_100m_anomaly and wind_v_component_100m_anomaly in weekly_variables',
    ],
  ])('refuses %s %s as mislabeled, naming what to use and where', async (list, name, remedy) => {
    const error = await fail({ [`${list}_variables`]: ['temperature_2m_anomaly', name] });

    expect(error.data?.reason).toBe('variable_mislabeled');
    expect(error.message).toContain(`${name} is not accepted in ${list}_variables: `);
    expect(error.message).toContain(`${remedy} instead.`);
    expect(error.message).not.toContain('temperature_2m_anomaly is not');
  });

  it('checks mislabeled names before misplaced ones', async () => {
    const error = await fail({
      monthly_variables: ['temperature_2m_efi', 'sea_surface_temperature_mean'],
    });
    expect(error.data?.reason).toBe('variable_mislabeled');
  });

  it('names the right field for a misplaced variable in each direction', async () => {
    const error = await fail({
      monthly_variables: ['precipitation_anomaly_gt10'],
      weekly_variables: ['runoff_mean'],
    });
    expect(error.data?.reason).toBe('variable_wrong_cadence');
    expect(error.message).toBe(
      'precipitation_anomaly_gt10 is not valid in monthly_variables — Open-Meteo publishes it as a weekly variable. Move it to weekly_variables, or stay in monthly_variables with precipitation_anomaly. runoff_mean is not valid in weekly_variables — Open-Meteo publishes it as a monthly variable. Move it to monthly_variables or remove it.',
    );
  });
});

describe('openmeteo_get_seasonal answers from Open-Meteo', () => {
  it('serves wind_speed_10m_anomaly in monthly_variables', async () => {
    answerWith(WATER);
    const { out } = await run({ monthly_variables: ['wind_speed_10m_anomaly'] });
    expect(out.monthly?.[0]).toEqual({ time: '2026-12-01', wind_speed_10m_anomaly: -14.4 });
  });

  it('fails an unknown name as invalid_variable, naming the one Open-Meteo quotes', async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(
        new Response(
          '{"error":true,"reason":"Invalid value: Cannot initialize ForecastVariableMonthly from invalid String value bogus_a"}',
          { status: 400 },
        ),
      ),
    );
    const error = await fail({
      monthly_variables: ['temperature_2m_anomaly', 'bogus_a', 'bogus_b'],
    });

    expect(sent().get('monthly')).toBe('temperature_2m_anomaly,bogus_a,bogus_b');
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.data?.reason).toBe('invalid_variable');
    expect(error.message).toMatch(/^Unknown variable name: bogus_a\. /);
    expect(error.data?.recovery?.hint).toContain('if another is also unknown, the retry names it');
  });
});

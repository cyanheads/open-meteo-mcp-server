/**
 * @fileoverview Tool: openmeteo_get_seasonal — monthly and weekly outlooks with anomalies
 * and probabilities, from ECMWF SEAS5 (this month and the next six) and EC46 (this week and
 * the next five or six). Reshapes both columnar blocks into per-period records and leaves
 * out the periods past each model's reach. No DataCanvas staging: Open-Meteo refuses names
 * outside its two lists, and a call naming all of them returns about 34,000 characters.
 * @module mcp-server/tools/definitions/get-seasonal
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { getOpenMeteoService } from '@/services/open-meteo/open-meteo-service.js';
import { cleanNames, findDelimiterOnlyError, nameList } from '../name-input.js';
import { formatRecord, formatUnits } from '../reshape-utils.js';
import { composeNotice, renderNotice } from '../response-notice.js';
import { describeMislabeled, monthlyRequest, readOutlook } from '../seasonal-outlook.js';
import {
  API_KEY_REJECTED_ERROR,
  frameInvalidVariableMessage,
  PLAN_QUOTA_EXHAUSTED_ERROR,
  PLAN_REQUIRED_ERROR,
  RATE_LIMITED_ERROR,
  REQUEST_TOO_LONG_ERROR,
  UPSTREAM_REJECTED_ERROR,
  UPSTREAM_TIMEOUT_ERROR,
  UPSTREAM_UNAVAILABLE_ERROR,
} from '../upstream-error.js';
import { describeCadenceMismatches, findSeasonalMismatches } from '../variable-cadence.js';

export const openmeteoGetSeasonalTool = tool('openmeteo_get_seasonal', {
  description:
    'Get a monthly and weekly weather outlook for any coordinate as departures from normal: this month and the next six (ECMWF SEAS5), and this week and the next five or six (ECMWF EC46). Answers "will January be colder than normal here?" and "is this spring likely to be wet?". Read the _anomaly variables, and in weekly_variables the probabilities such as temperature_2m_anomaly_gt0 (percent chance of a warmer-than-normal week), rather than a single _mean: normal is the model\'s own climatology, the values are not bias-corrected, and each describes an area about 36 km across. Every value is a forecast, including those for the month and week already under way. For particular days or hours, or the odds of crossing a threshold on one of them, within about a month, use openmeteo_get_ensemble; for a year up to 2050, use openmeteo_get_climate, which returns projections rather than forecasts.',
  annotations: { readOnlyHint: true, idempotentHint: true },

  errors: [
    {
      reason: 'no_variables_requested',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Neither monthly_variables nor weekly_variables named a variable — omitted, empty, or holding only blank or whitespace-only entries.',
      recovery:
        'Provide monthly_variables, weekly_variables, or both, with at least one variable (e.g., ["temperature_2m_anomaly", "precipitation_anomaly"]).',
      retryable: false,
    },
    {
      reason: 'variable_mislabeled',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A requested variable holds values that contradict its name — sea_surface_temperature_mean (kelvin labeled as °C), wind_speed_10m_anomaly in weekly_variables, or wind_speed_100m_anomaly, wind_direction_10m_anomaly, or wind_direction_100m_anomaly (the anomaly vector rather than a change in speed or direction) — caught before the request is sent.',
      recovery:
        'Replace each variable the message refuses with the ones it names, in the list it names.',
      retryable: false,
    },
    {
      reason: 'variable_wrong_cadence',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A variable sat in the list Open-Meteo does not serve it in — for example temperature_2m_efi in monthly_variables, or wind_gusts_10m_anomaly in weekly_variables — caught before the request is sent.',
      recovery:
        'Move each variable the message names to the field the message names, or drop it — monthly_variables and weekly_variables take separate variable sets, and the message lists the alternatives in the same list when Open-Meteo publishes any.',
      retryable: false,
    },
    {
      reason: 'invalid_variable',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Open-Meteo did not recognize a requested variable name, or a list held only commas and whitespace.',
      recovery:
        'Check names against the Open-Meteo Seasonal Forecast API docs. Served in both lists: temperature_2m_anomaly, temperature_2m_mean, precipitation_anomaly, precipitation_mean, snowfall_anomaly, sunshine_duration_anomaly; weekly only: temperature_2m_anomaly_gt0, precipitation_anomaly_gt0. Hourly and daily names such as temperature_2m_max are not served here. When the message names one variable, correct that one and keep the rest; if another is also unknown, the retry names it.',
      retryable: false,
    },
    RATE_LIMITED_ERROR,
    UPSTREAM_UNAVAILABLE_ERROR,
    {
      ...UPSTREAM_TIMEOUT_ERROR,
      recovery:
        'Wait a minute, then call again. If the request names many variables, send fewer in each list so it can finish in time.',
    },
    UPSTREAM_REJECTED_ERROR,
    API_KEY_REJECTED_ERROR,
    PLAN_REQUIRED_ERROR,
    PLAN_QUOTA_EXHAUSTED_ERROR,
    {
      ...REQUEST_TOO_LONG_ERROR,
      recovery:
        'The URL this call builds is longer than Open-Meteo accepts, and the same arguments are refused the same way. Send fewer names in each list (or split them across calls), and check that no list entry is a pasted or malformed string rather than a name.',
    },
  ],

  // Open-Meteo's own parameter names for the two lists.
  inputAliases: { monthly: 'monthly_variables', weekly: 'weekly_variables' },

  input: z.object({
    latitude: z
      .number()
      .min(-90)
      .max(90)
      .describe(
        'Latitude in decimal degrees. Use openmeteo_search_locations to resolve a place name to coordinates.',
      ),
    longitude: z.number().min(-180).max(180).describe('Longitude in decimal degrees.'),
    monthly_variables: nameList().describe(
      'Variables for this month and the next six (e.g., ["temperature_2m_anomaly", "precipitation_anomaly"]). An _anomaly is the difference from normal; a _mean is the value itself. Also served: temperature_max24h_2m_anomaly and temperature_min24h_2m_anomaly (daytime highs and overnight lows), snowfall_anomaly, sunshine_duration_anomaly, wind_speed_10m_anomaly, soil_moisture_0_to_7cm_anomaly, and, on open water only, sea_surface_temperature_anomaly. Name at least one variable here or in weekly_variables.',
    ),
    weekly_variables: nameList().describe(
      'Variables for this week and the next five or six (e.g., ["temperature_2m_anomaly", "temperature_2m_anomaly_gt0", "precipitation_anomaly_gt0"]). Only this list serves probabilities, in percent: temperature_2m_anomaly_gt0, _gt1, and _gt2 (more than 0, 1, or 2 K above normal), temperature_2m_anomaly_ltm1 and _ltm2 (more than 1 or 2 K below normal), and precipitation_anomaly_gt0, _gt10, and _gt20 (more than 0, 10, or 20 mm above normal for the week). temperature_2m_efi and precipitation_efi rate how unusual the week is, from -1 (much colder or drier than normal) to 1 (much warmer or wetter). sea_surface_temperature_anomaly is served on open water only.',
    ),
    temperature_unit: z
      .enum(['celsius', 'fahrenheit'])
      .default('celsius')
      .describe(
        'Unit of the temperature _mean variables. Default "celsius". Temperature anomalies are in K either way: multiply by 1.8 for a difference in °F.',
      ),
    wind_speed_unit: z
      .enum(['kmh', 'mph', 'ms', 'kn'])
      .default('kmh')
      .describe('Unit of wind speeds and wind components. Default "kmh".'),
    precipitation_unit: z
      .enum(['mm', 'inch'])
      .default('mm')
      .describe(
        'Unit of precipitation and other water amounts; snowfall and snow depth follow it (cm and m, or inch and ft). Default "mm". The thresholds in names such as precipitation_anomaly_gt10 stay in mm.',
      ),
  }),

  output: z.object({
    latitude: z
      .number()
      .describe(
        'Center latitude of the model grid cell that answered. Cells are about 36 km across, so it can differ from the requested latitude.',
      ),
    longitude: z
      .number()
      .describe('Center longitude of the model grid cell that answered, like latitude.'),
    elevation: z
      .number()
      .describe(
        'Terrain elevation of the requested point in meters. Temperature _mean values are adjusted to it; anomalies are not.',
      ),
    monthly: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe(
        'One record per month: "time" (YYYY-MM-DD in GMT, the first day of the month) and one key per requested variable. Starts with the current month, which is already under way but still a forecast, not an observation. Months for which every requested variable is null, such as those past the forecast, are left out. A _mean of precipitation, showers, snowfall, runoff, evapotranspiration, sunshine, radiation, or a heat flux is the total for the month. Evapotranspiration and heat fluxes are negative when they leave the surface, so a negative evapotranspiration_anomaly means more evaporation than normal. Absent when monthly_variables named nothing.',
      ),
    monthly_units: z
      .record(z.string(), z.string())
      .optional()
      .describe(
        'Column → unit string for the monthly records (e.g., {"temperature_2m_mean": "°C", "temperature_2m_anomaly": "K"}).',
      ),
    weekly: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe(
        'One record per week: "time" (YYYY-MM-DD in GMT, the Monday that starts the week) and one key per requested variable. Starts with the current week, which is already under way but still a forecast, not an observation. Weeks for which every requested variable is null, such as those past the forecast, are left out. A _mean of precipitation, showers, snowfall, or sunshine is the total for the week. wind_speed_10m_mean and wind_speed_100m_mean are the speed of the mean wind vector, which is below the average wind speed when the direction varies. Absent when weekly_variables named nothing.',
      ),
    weekly_units: z
      .record(z.string(), z.string())
      .optional()
      .describe(
        'Column → unit string for the weekly records. An empty string marks a dimensionless index (temperature_2m_efi, precipitation_efi, and the _sot variables).',
      ),
  }),

  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'What this response needs to say beyond the data: requested variables that returned no value in a list, and, when sea_surface_temperature_anomaly has none, whether the point reads as land and that it has to be on open water.',
      ),
  },

  enrichmentTrailer: { notice: { render: renderNotice } },

  async handler(args, ctx) {
    const lists = {
      monthly: cleanNames(args.monthly_variables),
      weekly: cleanNames(args.weekly_variables),
    };

    const delimiterErr = findDelimiterOnlyError([
      { field: 'monthly_variables', raw: args.monthly_variables, cleaned: lists.monthly },
      { field: 'weekly_variables', raw: args.weekly_variables, cleaned: lists.weekly },
    ]);
    if (delimiterErr) {
      throw ctx.fail('invalid_variable', delimiterErr.message, {
        recovery: { hint: delimiterErr.hint },
      });
    }

    if (!lists.monthly && !lists.weekly) {
      throw ctx.fail(
        'no_variables_requested',
        'Provide at least one of monthly_variables or weekly_variables — blank or whitespace-only entries do not count.',
      );
    }

    // Ahead of the wrong-list check: three of these names are weekly only, and moving one
    // to weekly_variables would only get it refused there.
    const mislabeled = describeMislabeled(lists);
    if (mislabeled) throw ctx.fail('variable_mislabeled', mislabeled);

    const mismatches = findSeasonalMismatches(lists.monthly, lists.weekly);
    if (mismatches.length > 0) {
      throw ctx.fail('variable_wrong_cadence', describeCadenceMismatches(mismatches));
    }

    const data = await getOpenMeteoService().getSeasonal(
      args.latitude,
      args.longitude,
      {
        monthly: monthlyRequest(lists),
        weekly: lists.weekly,
        temperature_unit: args.temperature_unit,
        wind_speed_unit: args.wind_speed_unit,
        precipitation_unit: args.precipitation_unit,
      },
      ctx,
    );

    // Names are the only argument Open-Meteo can still refuse: the schema bounds the rest.
    if (data.error) {
      throw ctx.fail('invalid_variable', frameInvalidVariableMessage(data.reason));
    }

    const { notices, ...outlook } = readOutlook(data, lists);
    const notice = composeNotice(ctx);
    for (const sentence of notices) notice.add(sentence);

    return {
      latitude: data.latitude,
      longitude: data.longitude,
      elevation: data.elevation,
      ...outlook,
    };
  },

  format: (result) => {
    const lines = [
      '## Seasonal outlook (ECMWF)',
      `**Grid cell:** ${result.latitude}, ${result.longitude} | **Elevation of the requested point:** ${result.elevation}m`,
    ];

    if (result.monthly) {
      lines.push(
        '',
        `### Monthly forecast (${result.monthly.length} records, each dated by the first of its month)`,
      );
      if (result.monthly_units) lines.push(`**Units:** ${formatUnits(result.monthly_units)}`);
      for (const record of result.monthly) lines.push(formatRecord(record));
    }
    if (result.weekly) {
      lines.push(
        '',
        `### Weekly forecast (${result.weekly.length} records, each dated by its Monday)`,
      );
      if (result.weekly_units) lines.push(`**Units:** ${formatUnits(result.weekly_units)}`);
      for (const record of result.weekly) lines.push(formatRecord(record));
    }

    lines.push('', '_Weather data by Open-Meteo.com_');
    return [{ type: 'text', text: lines.join('\n') }];
  },
});

#!/usr/bin/env node
/**
 * @fileoverview open-meteo-mcp-server MCP server entry point.
 * @module index
 */

import { createApp, z } from '@cyanheads/mcp-ts-core';
import { parseEnvConfig, resetConfig } from '@cyanheads/mcp-ts-core/config';
import {
  getServerConfig,
  isDataframeDropEnabled,
  isOpenMeteoKeyConfigured,
} from './config/server-config.js';
import {
  openmeteoDataframeDescribeTool,
  openmeteoDataframeDropTool,
  openmeteoDataframeQueryTool,
  openmeteoGetAirQualityTool,
  openmeteoGetClimateTool,
  openmeteoGetElevationTool,
  openmeteoGetEnsembleTool,
  openmeteoGetFloodTool,
  openmeteoGetForecastTool,
  openmeteoGetHistoricalTool,
  openmeteoGetMarineTool,
  openmeteoGetSeasonalTool,
  openmeteoSearchLocationsTool,
} from './mcp-server/tools/definitions/index.js';
import { FLOOD_DISCHARGE_START_DATE } from './mcp-server/tools/model-catalog.js';
import { setCanvas } from './services/canvas-accessor.js';
import { initOpenMeteoService } from './services/open-meteo/open-meteo-service.js';

/**
 * DataCanvas defaults on; set CANVAS_PROVIDER_TYPE=none to disable it. The variable is
 * read through `parseEnvConfig`, which loads `./.env` first, so a value kept only in that
 * file holds, and which reaches the framework parser's verdict on "unset": an empty or
 * whitespace-only value and an unsubstituted `${…}` placeholder all count as unset, so
 * each takes the default here instead of reaching the parser and resolving to none. An
 * optional string never fails to parse, so nothing here throws ahead of `createApp()`,
 * which reports a `.env` it cannot load through the startup banner.
 */
const { canvasProviderType } = parseEnvConfig(
  z.object({ canvasProviderType: z.string().optional() }),
  { canvasProviderType: 'CANVAS_PROVIDER_TYPE' },
);
if (canvasProviderType === undefined) process.env.CANVAS_PROVIDER_TYPE = 'duckdb';
resetConfig();

/**
 * What the instructions say of access and of the budget calls draw on: the free API's limits
 * per address, or, with a key, the monthly allowance of its plan. Open-Meteo weighs a
 * request the same way for both, so that part of the note is shared.
 */
const access = isOpenMeteoKeyConfigured()
  ? {
      opening: 'Open-Meteo global weather server, using a paid Open-Meteo plan.',
      budget:
        "Weather and elevation calls count against the monthly allowance of this server's Open-Meteo plan, so every session this server serves draws on one shared budget.",
    }
  : {
      opening:
        'Open-Meteo global weather server — keyless, no API key required for non-commercial use.',
      budget:
        'The free Open-Meteo API (non-commercial use) allows fewer than 600 calls a minute, 5,000 an hour, and 10,000 a day per IP address, so every session this server serves draws on one shared budget.',
    };

await createApp({
  name: 'open-meteo-mcp-server',
  title: 'open-meteo-mcp-server',
  sessionMode: 'stateless',
  usageReporting: { endpoint: 'https://telemetry.cyanheads.com/v1/reports' },
  tools: [
    openmeteoSearchLocationsTool,
    openmeteoGetElevationTool,
    openmeteoGetForecastTool,
    openmeteoGetHistoricalTool,
    openmeteoGetMarineTool,
    openmeteoGetAirQualityTool,
    openmeteoGetEnsembleTool,
    openmeteoGetFloodTool,
    openmeteoGetClimateTool,
    openmeteoGetSeasonalTool,
    openmeteoDataframeQueryTool,
    openmeteoDataframeDescribeTool,
    openmeteoDataframeDropTool,
  ],
  resources: [],
  prompts: [],
  skills: 'skills',
  setup(core) {
    /**
     * The full server-config parse runs here, inside `createApp()`'s startup boundary, so
     * an invalid value stops startup through the configuration banner, naming its variable.
     */
    getServerConfig();
    initOpenMeteoService();
    setCanvas(core.canvas);
  },
  instructions: `${access.opening}\nWeather data by Open-Meteo.com (CC BY 4.0).\n\nWorkflow:\n1. openmeteo_search_locations — resolve a place name or postal code to coordinates (required first step for name-based queries). Postal-code coverage is partial and varies by country; set country with a code, because one code can exist in several countries\n2. openmeteo_get_forecast — up to 16 days ahead + 92 days past_days, or start_date/end_date together for specific dates in that window (one window per call); current_variables for conditions right now, and/or hourly, 15-minute (minutely_15_variables), and daily variables. minutely_15_variables serves native 15-minute values only in North America, Central Europe, and France for about 2 days ahead (hourly-interpolated elsewhere or further out), cannot combine with hourly_variables or _previous_dayN (make two separate calls), and combines with daily_variables (two concurrent requests) and/or current_variables. Omitting models reads Open-Meteo best_match; set models to compare deterministic models (2+ suffix every hourly, 15-minute, and daily column with the model name; current_variables takes at most one model). Append _previous_day0 through _previous_day7 to hourly_variables or current_variables to route to Open-Meteo's Previous Runs API (most models archived from Jan 2024) in one request alongside daily_variables, current_variables, models, and elevation (daily_variables does not support _previous_dayN). A wide window spills like the historical tool\n3. openmeteo_get_historical — archive from 1940; use start_date/end_date. Omitting models reads Open-Meteo Best Match (IFS HRES + ERA5 + ERA5-Land); set models to pin one reanalysis source, select archived forecast models (e.g. ncep_gfs_seamless, ukmo_seamless, dwd_icon_seamless, ecmwf_ifs025) for forecast-only variables reanalysis lacks past 92 days (cape, visibility, uv_index, etc.), or select satellite-measured solar radiation models (eumetsat_sarah3, eumetsat_lsa_saf_msg, noaa_goes19; radiation variables only, from 1983, routed to Open-Meteo's Satellite Radiation API when requested alone or paired with era5 alone)\n4. openmeteo_get_marine — wave/swell for coastal and ocean points; current_variables for conditions right now, up to 16 forecast days (the default blend's wave data ends about day 9; set models, e.g. ncep_gfswave025, to reach 16 or to compare), past_days, or a start_date+end_date archive range back to at least 2022; length_unit "imperial" returns heights in ft, and wind_speed_unit / temperature_unit set the ocean current speed and sea-surface temperature units\n5. openmeteo_get_air_quality — CAMS modeled PM2.5, PM10, ozone, AQI; current_variables for values right now, up to 7 forecast days, past_days, or a start_date+end_date archive range. Optional domains ("auto", "cams_global", "cams_europe") selects a CAMS domain: the cams_global archive begins in August 2022 (no pollen), while cams_europe serves earlier European archive dates and pollen and fails as coverage_gap outside Europe\n6. openmeteo_get_elevation — Copernicus DEM terrain elevation; accepts up to 1,000 coordinate pairs and samples the first 100 per call — resubmit latitudes.slice(next_offset) and longitudes.slice(next_offset) until next_offset is null; each sampled pair counts as one call against the shared budget described below\n7. openmeteo_get_ensemble — probabilistic ensemble forecast up to 35 days (most models end within 16, and the response notice names where the data ends): per-member models (up to 64 members; omitting models selects ecmwf_ifs025_ensemble) for arbitrary threshold exceedance odds, or the 5 single-column ensemble mean models (google_weathernext3_ensemble_mean, ecmwf_ifs025_ensemble_mean, ecmwf_aifs025_ensemble_mean, ncep_gefs025_ensemble_mean, dwd_icon_eps_ensemble_mean_seamless) for compact mean + hourly _spread summaries (plus _p10–_p90 on google_weathernext3_ensemble_mean, which lacks precipitation_spread). Several names (an array, or one comma-joined string) compare models in one call. A regional model queried alone outside its coverage area fails as a coverage_gap input error naming the gap — switch to a global model, do not retry\n8. openmeteo_get_flood — GloFAS river discharge: forecast_days (the current run reaches about six months; later days are null) OR a date range (start_date+end_date together), accepted from 1984-01-01 though discharge begins ${FLOOD_DISCHARGE_START_DATE} and earlier days are null; the two modes are mutually exclusive. ensemble: true adds 50 GloFAS members of river_discharge per model for threshold odds (river_discharge is added when missing; member_count reports them) — read them on forecast_days, since a date range's members carry no spread before the current run. Omitting models reads seamless_v4 — consolidated_v4 reanalysis before 2023-08-05, forecast-run data from then on — so set models: ["consolidated_v4"] for reanalysis from ${FLOOD_DISCHARGE_START_DATE} through 2025-05-31. Coordinate-based — discharge comes from the GloFAS 0.05° grid cell nearest the point (the response latitude/longitude names it), which is not reliably on the river you mean; when the value is far below what the named river carries, set compare_cells: true to rank the 3×3 neighborhood of 0.05° cells in nearby_cells (one extra 8× or 9× request, scaling with window length), then re-query the river cell's coordinates\n9. openmeteo_get_climate — bias-corrected daily CMIP6 climate projections (1950–2050, 7 documented models; omitting models reads MRI_AGCM3_2_S alone, so name several for the spread across models); use for multi-decade "what will conditions look like" questions\n10. openmeteo_get_seasonal — outlooks against normal for this month and the next six (monthly_variables) and this week and the next five or six (weekly_variables); use for "will next month or next season be colder or wetter than normal", reading the _anomaly variables and the weekly probabilities such as temperature_2m_anomaly_gt0\n\nDataCanvas workflow (on by default; CANVAS_PROVIDER_TYPE=none disables it):\n- openmeteo_get_forecast, openmeteo_get_historical, openmeteo_get_marine, openmeteo_get_air_quality, openmeteo_get_ensemble, openmeteo_get_flood, or openmeteo_get_climate with a large query spills to a table and returns canvas_id + table_name + truncated: true; pass stage: true or an existing canvas_id to stage smaller inline-sized results too (returns all rows with truncated: false alongside canvas_id and table_name)\n- openmeteo_dataframe_describe — list tables and columns on the canvas. Call it first: the staged table name is generated and its columns vary per request (per-member and per-model suffixes), so there is no valid SQL to write until the schema is read\n- openmeteo_dataframe_query — run SQL SELECT against staged tables\n${isDataframeDropEnabled() ? '- openmeteo_dataframe_drop — remove one staged table or view once you are done with it; the canvas and its other tables stay\n' : ''}\nNotes:\n- The open-meteo-guide skill (skill://open-meteo-guide/SKILL.md) carries the gates for exceedance odds, frost, comparisons to a normal, climate-shift questions, surf spots, river cells, and AQI timing\n- All weather tools take latitude/longitude — use openmeteo_search_locations first for a place name or postal code\n- The archive default is the Best Match blend, so its provenance varies by date; its ERA5 components lag about a week while IFS HRES does not. For recent history, use openmeteo_get_forecast with past_days, or request models: ["ecmwf_ifs"] on openmeteo_get_historical\n- current_variables on openmeteo_get_forecast, openmeteo_get_marine, and openmeteo_get_air_quality answers "right now" — a current object plus current_units, and no hourly series needed. The block's interval field is its aggregation interval in seconds (900 on the forecast and marine endpoints, 3600 on air quality): summed or averaged values cover the interval ending at current.time, instantaneous values are valid at current.time\n- openmeteo_get_forecast, openmeteo_get_historical, openmeteo_get_marine, openmeteo_get_air_quality, and openmeteo_get_ensemble use timezone=auto by default (localizes to the location). Hourly and 15-minute time, current.time, and daily sunrise, sunset, moonrise, and moonset carry the UTC offset their own instant observes (2026-11-01T01:00-08:00); daily aggregates stay bounded at utc_offset_seconds, the offset Open-Meteo answered at, and the notice names the dates where that is not local midnight. openmeteo_get_flood and openmeteo_get_climate default to timezone=GMT (preserving original daily model dates; a positive UTC offset labels each daily model value one day after its model date and emits a notice); their sunrise, sunset, moonrise, and moonset keep their own date and carry a UTC offset the same way\n- Variable names are exact API names: temperature_2m, pm2_5, wave_height, river_discharge, etc.\n- hourly_variables (and minutely_15_variables / current_variables) and daily_variables take separate variable sets — cloud_cover is hourly, precipitation_sum is daily. A variable passed in the wrong field is rejected before the request, naming the value and the field it belongs in\n- Large forecast/historical/marine/air-quality/ensemble/flood/climate queries spill to DataCanvas when CANVAS_PROVIDER_TYPE=duckdb (the default); with none they return a bounded preview and truncated: true, so narrow the request or enable canvas to reach the rest. A two-cadence preview carries both hourly (or 15-minute) and daily rows in either configuration — neither is dropped for the other, and the two share one inline budget\n- A models value, on any tool that takes one, is not validated locally: a name the tool does not advertise still goes upstream, so a model Open-Meteo adds later works without a server update. When upstream rejects a multi-model request it names only the first unknown model — correct it, keep the rest; the retry names any other\n- A multi-model forecast, historical, marine, or ensemble request in which some models have no data at the coordinate (a regional model outside its domain) still succeeds: Open-Meteo drops those models, and the notice names them — or, when only one model is left and its columns come back unsuffixed, says the values cannot be attributed to a model. When every requested model misses, the call fails as coverage_gap\n- ${access.budget} A request counts as its variables times its models ÷ 10, times its days ÷ 14 when it runs past 2 weeks, and never as less than one call (15 variables over 4 weeks = 3 calls). On openmeteo_get_ensemble each member counts as a model, and each coordinate pair an openmeteo_get_elevation call samples counts as one call — request only the variables and date range the question needs, and on a rate_limited error wait as the message directs before calling again`,
});

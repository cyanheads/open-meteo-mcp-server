---
name: open-meteo-mcp-server
status: designed
priority: high
difficulty: low-medium
category: external-data
api_docs: https://open-meteo.com/en/docs
---

# Open-Meteo MCP Server — Design

## MCP Surface

### Tools

| Name | Description | Key Inputs | Annotations |
|:-----|:------------|:-----------|:------------|
| `openmeteo_search_locations` | Resolve a place name or postal code to ranked coordinate matches. Required first step before any weather tool — weather tools take coordinates, not names. Postal-code coverage is partial and varies by country. Returns name, country, admin1/2, lat/lon, elevation, timezone, population, and feature type for disambiguation. | `name: string`, `country?: ISO 3166-1 alpha-2`, `count?: 1–100, default 5`, `language?: ISO 639-1` | `readOnlyHint: true`, `idempotentHint: true` |
| `openmeteo_get_forecast` | Weather forecast for coordinates: `current_variables` for conditions at this instant, and/or hourly, 15-minute (`minutely_15_variables`), and daily variables for up to 16 days. Optional `past_days` (up to 92) covers recent history when the archive's ERA5 components lag; `start_date`+`end_date` together read specific dates inside the same window (about 92 days back to 16 ahead), one window per call. `minutely_15_variables` serves native 15-minute values only in North America, Central Europe, and France for about 2 days ahead (hourly-interpolated elsewhere or further out), cannot combine with `hourly_variables` or `_previous_dayN` (`minutely_15_conflict`), and splits `daily_variables` into a concurrent second request so daily aggregates stay unmutated. Appending `_previous_day0`–`_previous_day7` to `hourly_variables` or `current_variables` routes automatically to Open-Meteo's Previous Runs API (most models archived from January 2024) in one request alongside any `daily_variables`, `current_variables`, `models`, and `elevation`. An omitted `models` reads `best_match`; `models` compares deterministic models, each hourly, 15-minute, and daily column suffixed with its model once 2+ are requested (ensemble-only mean models return all-null values with a redirect notice to `openmeteo_get_ensemble`). Reshapes columnar API response into per-timestamp records. `timezone=auto` default localizes to the location. Wide windows spill to DataCanvas, and `stage: true` or an existing `canvas_id` stages inline-sized results too. | `latitude`, `longitude`, `elevation?: -500–9000`, `current_variables?: string[]`, `hourly_variables?: string[]`, `minutely_15_variables?: string[]`, `daily_variables?: string[]`, `models?: string[]`, `forecast_days?: 1–16`, `past_days?: 0–92`, `start_date?: ISO date`, `end_date?: ISO date`, `wind_speed_unit?`, `temperature_unit?`, `cell_selection?: land | sea | nearest`, `tilt?: 0–90`, `azimuth?: -180–180`, `canvas_id?`, `stage?: boolean` | `readOnlyHint: true`, `idempotentHint: true` |
| `openmeteo_get_historical` | Historical weather from the Open-Meteo archive (1940–present), plus archived deterministic forecast models (for forecast-only variables reanalysis lacks past 92 days, such as `cape`, `visibility`, and `uv_index`) and satellite-measured solar radiation models (1983–present, radiation variables only, routed to Open-Meteo's Satellite Radiation API when requested alone or paired with `era5` alone). An omitted `models` reads Best Match (IFS HRES + ERA5 + ERA5-Land), so provenance varies by date; `models` pins the source. Date range required; same variable vocabulary as `openmeteo_get_forecast` so past and forecast are directly comparable. Large ranges spill to DataCanvas, and `stage: true` or an existing `canvas_id` stages inline-sized results too. | `latitude`, `longitude`, `elevation?: -500–9000`, `start_date: ISO date`, `end_date: ISO date`, `hourly_variables?: string[]`, `daily_variables?: string[]`, `models?: string[]`, `timezone?`, `temperature_unit?`, `wind_speed_unit?`, `cell_selection?: land | sea | nearest`, `tilt?: 0–90`, `azimuth?: -180–180`, `canvas_id?`, `stage?: boolean` | `readOnlyHint: true`, `idempotentHint: true` |
| `openmeteo_get_marine` | Marine wave and ocean conditions for a coastal or ocean coordinate: wave height/period/direction, wind-wave, swell components, for the current instant via `current_variables` or as hourly and daily series. Reshapes columnar response into per-timestamp records. One window per call: `forecast_days`/`past_days` for the forecast, or `start_date`+`end_date` together for the archive (real wave values back to at least 2022). An omitted `models` reads `best_match`, whose wave data runs about 9 days of the 16; `models` reaches further or compares wave models, each hourly and daily column suffixed with its model once 2+ are requested. Heights in m or ft (`length_unit`), ocean current speed in any `wind_speed_unit`, sea-surface temperature in either `temperature_unit`, all converted upstream. Best for open-ocean and coastal points; sheltered water returns near-zero wave values, and a land point well inland returns nulls the notice reports, while one near the coast is answered from a nearby sea cell with real values and no notice. Wide windows spill to DataCanvas, and `stage: true` or an existing `canvas_id` stages inline-sized results too. | `latitude`, `longitude`, `current_variables?: string[]`, `hourly_variables?: string[]`, `daily_variables?: string[]`, `models?: string[]`, `forecast_days?: 1–16`, `past_days?: 0–92`, `start_date?: ISO date`, `end_date?: ISO date`, `length_unit?`, `wind_speed_unit?`, `temperature_unit?`, `timezone?`, `canvas_id?`, `stage?: boolean` | `readOnlyHint: true`, `idempotentHint: true` |
| `openmeteo_get_air_quality` | Modeled CAMS air quality: PM2.5, PM10, NO2, SO2, O3, CO, dust, pollen (`cams_europe` only, in season), and European/US AQI indices, for the current instant via `current_variables` or as an hourly series. Modeled grid data — cross-reference `openaq-mcp-server` for measured station readings. Optional `domains` (`auto`, `cams_global`, `cams_europe`) pins a CAMS domain (`cams_europe` fails as `coverage_gap` outside Europe). One window per call: `forecast_days`/`past_days` for the forecast, or `start_date`+`end_date` together for the archive (the `cams_global` archive begins in August 2022, while `cams_europe` serves earlier European archive dates). Wide windows spill to DataCanvas, and `stage: true` or an existing `canvas_id` stages inline-sized results too. | `latitude`, `longitude`, `current_variables?: string[]`, `hourly_variables?: string[]`, `forecast_days?: 1–7`, `past_days?: 0–92`, `start_date?: ISO date`, `end_date?: ISO date`, `domains?: auto | cams_global | cams_europe`, `timezone?`, `canvas_id?`, `stage?: boolean` | `readOnlyHint: true`, `idempotentHint: true` |
| `openmeteo_get_elevation` | Terrain elevation from Copernicus DEM (~90m resolution) for one or more coordinates. Accepts up to 1,000 coordinate pairs and samples the first 100 (the per-request limit) in one upstream request; `unprocessed_count` and `next_offset` name the remainder to resubmit. | `latitudes: number[] (≤1,000)`, `longitudes: number[] (≤1,000)` | `readOnlyHint: true`, `idempotentHint: true` |
| `openmeteo_get_ensemble` | Probabilistic ensemble forecast up to 35 days ahead (most models end within 16; the coverage notice names where a model's data ends): per-member models (up to 64 members, each member as a suffixed column `temperature_2m_member01`) for arbitrary threshold exceedance odds, or the 5 single-column ensemble mean models (no individual members; `member_count` omitted when only mean models are requested) with hourly `_spread` (temperature spreads stay in `K` under `fahrenheit`) and WeatherNext 3 `_p10`–`_p90` percentiles (WeatherNext 3 lacks `precipitation_spread`) for compact uncertainty summaries. An omitted or blank `models` selects `ecmwf_ifs025_ensemble`; several names (an array, or one comma-joined string) compare models in one call, every column then ending in its model's name. Large multi-member pulls spill to DataCanvas, and `stage: true` or an existing `canvas_id` stages inline-sized results too. | `latitude`, `longitude`, `elevation?: -500–9000`, `hourly_variables?: string[]`, `daily_variables?: string[]`, `models?: string[]`, `forecast_days?: 1–35`, `past_days?: 0–92`, `cell_selection?: land | sea | nearest`, `tilt?: 0–90`, `azimuth?: -180–180`, `timezone?`, `canvas_id?`, `stage?: boolean` | `readOnlyHint: true`, `idempotentHint: true` |
| `openmeteo_get_flood` | GloFAS river discharge (m³/s) from the GloFAS 0.05° grid cell nearest the coordinates, with no river ID needed — that cell is not reliably on the river intended; set `compare_cells: true` to rank the 3×3 neighborhood of 0.05° cells around the answering cell in `nearby_cells` in one extra multi-location call (8× or 9× a single-cell call's quota weight, scaling with window length), then re-query the river cell's coordinates. One mode per call: `forecast_days` for the outlook (accepted to 210; the current GloFAS run reaches about six months), or `start_date`+`end_date` together for a range accepted from 1984-01-01 (discharge begins 1997-01-01). An omitted `models` reads `seamless_v4` — `consolidated_v4` reanalysis before 2023-08-05, `forecast_v4` run data from then on; `models` pins a source (`consolidated_v4` reanalysis ends 2025-05-31), each column suffixed with its model once 2+ are requested. `ensemble: true` adds the 50 GloFAS members of `river_discharge` per model for threshold odds, and the output reports `member_count`. Defaults to `timezone=GMT` (a positive UTC offset shifts daily labels one day late with a notice). Wide ranges spill to DataCanvas, and `stage: true` or an existing `canvas_id` stages inline-sized results too. | `latitude`, `longitude`, `daily_variables?: string[]`, `models?: string[]`, `forecast_days?: 1–210`, `start_date?: ISO date`, `end_date?: ISO date`, `ensemble?: boolean`, `compare_cells?: boolean`, `timezone? (default GMT)`, `canvas_id?`, `stage?: boolean` | `readOnlyHint: true`, `idempotentHint: true` |
| `openmeteo_get_climate` | Bias-corrected daily CMIP6 climate projections, 1950–2050 — the future-projection counterpart to `openmeteo_get_historical`. An omitted or blank `models` reads `MRI_AGCM3_2_S` alone; with 2+ models each variable is suffixed by model name. Daily resolution only. Defaults to `timezone=GMT` (a positive UTC offset shifts daily labels one day late with a notice). Multi-decade multi-model pulls spill to DataCanvas, and `stage: true` or an existing `canvas_id` stages inline-sized results too. | `latitude`, `longitude`, `elevation?: -500–9000`, `start_date: ISO date`, `end_date: ISO date`, `daily_variables?: string[]`, `models?: string[]`, `cell_selection?: land | sea | nearest`, `timezone? (default GMT)`, `canvas_id?`, `stage?: boolean` | `readOnlyHint: true`, `idempotentHint: true` |
| `openmeteo_get_seasonal` | Monthly and weekly outlooks as departures from normal: this month and the next six (ECMWF SEAS5), this week and the next five or six (ECMWF EC46), the weekly list with probabilities. Every value is a forecast, not bias-corrected, for an area about 36 km across. Returned whole, with no DataCanvas staging. | `latitude`, `longitude`, `monthly_variables?: string[]`, `weekly_variables?: string[]`, `temperature_unit?`, `wind_speed_unit?`, `precipitation_unit?` | `readOnlyHint: true`, `idempotentHint: true` |
| `openmeteo_dataframe_describe` | List the tables and columns staged on a DataCanvas by the seven spill-capable tools. Call before querying to discover table names. | `canvas_id: string` | `readOnlyHint: true`, `idempotentHint: true` |
| `openmeteo_dataframe_query` | Run a read-only SQL SELECT against tables staged on a DataCanvas. Takes the `canvas_id` and the `table_name` returned when a tool spills (`truncated: true`) or stages explicitly (`stage: true` or `canvas_id`, `truncated: false`). Returns the first `limit` rows (default 25), each whole, plus `row_count` — exact, or a lower bound flagged by `count_error` when counting fails or runs past 5 seconds — and `truncated`; the rest pages with `LIMIT` / `OFFSET`. | `canvas_id: string`, `sql: string`, `limit?: number` (default 25) | `readOnlyHint: true` |
| `openmeteo_dataframe_drop` | Remove one table or view from a DataCanvas, leaving the canvas and its other tables in place. Returns `dropped` and the `remaining_tables`; a name that is not staged returns `dropped: false`. Opt-in via `OPENMETEO_DATAFRAME_DROP_ENABLED=true` — otherwise listed as disabled. | `canvas_id: string`, `table_name: string` | `readOnlyHint: false`, `destructiveHint: true`, `idempotentHint: true`, `openWorldHint: false` |

### Resources

None. All data is ephemeral time-series — no stable URI pattern warrants a resource. Tool-only access is complete for every workflow.

### Prompts

None. The domain is data-lookup, not interactive guidance.

---

## Overview

Global weather and climate data via Open-Meteo — forecast up to 16 days, historical reanalysis back to 1940, marine/wave conditions, modeled air quality, monthly and weekly outlooks, place-name and postal-code geocoding, and terrain elevation. By default it reads the free API: no API key for non-commercial use, and a generous fair-use ceiling (~10k requests/day). `OPEN_METEO_API_KEY` sends requests through a paid plan instead.

Fills the **global** gap in keyless weather coverage that `nws-weather-mcp-server` and `noaa-cdo-mcp-server` leave: NWS is US-only; NOAA CDO has token management friction. Open-Meteo serves any coordinates on Earth with consistent variable names across both forecast and history, making past-vs-forecast comparisons on one schema practical.

The server is self-contained: `openmeteo_search_locations` resolves free-text place names and postal codes to coordinates so agents don't need an external geocoder.

**Attribution:** Weather data by Open-Meteo.com (CC BY 4.0). Non-commercial use is free and keyless; commercial use requires a paid plan, whose key goes in `OPEN_METEO_API_KEY`.

---

## Requirements

- Forecast: `api.open-meteo.com/v1/forecast` — hourly, 15-minute (`minutely_15`), and daily variables up to 16 days forward and 92 days back (via `past_days`, or a `start_date`/`end_date` range inside that window, which upstream rejects beside `forecast_days` or `past_days`), explicit variable selection, metric/imperial units, `timezone=auto`, optional `elevation` downscaling; `minutely_15` serves native 15-minute data only in North America, Central Europe, and France for about 2 days ahead (hourly-interpolated elsewhere/further out), cannot combine with `hourly` or `_previous_dayN`, and splits `daily` into a concurrent request so daily aggregates stay unmutated; `_previous_day0`–`_previous_day7` on `hourly` or `current` routes to `previous-runs-api.open-meteo.com/v1/forecast` (most models from January 2024) in one request alongside `daily`, `current`, `models`, and `elevation`
- Historical: `archive-api.open-meteo.com/v1/archive` — reanalysis 1940–present plus archived deterministic forecast models (for forecast-only variables past 92 days); `start_date`/`end_date` required. Omitting `models` selects Best Match (IFS HRES + ERA5 + ERA5-Land); the ERA5 family lags about a week, IFS HRES does not, and `cerra` is Europe-only. Satellite-measured solar radiation models (`eumetsat_sarah3`, `eumetsat_lsa_saf_msg`, `noaa_goes19`, plus three unlisted routed models) route to `satellite-api.open-meteo.com/v1/archive` (floor `1983-01-01`, radiation variables only) when requested alone or paired with `era5` alone
- Marine: `marine-api.open-meteo.com/v1/marine` — wave/swell/ocean variables; daily marine variables supported; `forecast_days` 1–16, but the default blend's wave columns run out after about 9 days, so reaching the full window takes a `models` value that runs longer (`ncep_gfswave025` runs 16 days); `past_days` 0–92, or a `start_date`/`end_date` archive range; `models` (ten documented marine models, with 2+ each hourly and daily column suffixed by model); `current` (15-minute data, `interval` 900) alongside either window; `length_unit` (`metric`/`imperial`), and `wind_speed_unit` / `temperature_unit` for `ocean_current_velocity` / `sea_surface_temperature` — the marine docs list only `length_unit`, but the wire parses and applies all three, and rejects an out-of-enum value with HTTP 400
- Air quality: `air-quality-api.open-meteo.com/v1/air-quality` — CAMS-modeled; `forecast_days` 1–7 (hard upstream cap), `past_days` 0–92, or a `start_date`/`end_date` archive range; optional `domains` (`auto`, `cams_global`, `cams_europe`)
- Geocoding: `geocoding-api.open-meteo.com/v1/search` — matches place names and postal codes by prefix; returns `results[]` array (absent/empty on no match); each result includes `id`, `name`, `latitude`, `longitude`, `elevation`, `timezone`, `country`, `country_code`, `admin1`, `admin2`, `population`, `feature_code`, and `postcodes` where GeoNames lists any
- Seasonal: `seasonal-api.open-meteo.com/v1/seasonal` — `monthly` (ECMWF SEAS5, this month and the next six) and `weekly` (EC46, this week and the next five or six) variable lists with anomalies against the model's climatology; `forecast_days=217`, no `timezone`
- Elevation: `api.open-meteo.com/v1/elevation` — batch coordinate input (`latitudes[]`, `longitudes[]`), returns `elevation[]`
- **All API responses are columnar** — `hourly.time: [...]`, `hourly.<variable>: [...]` parallel arrays. Handler-side reshaping into per-timestamp objects is a hard requirement.
- `timezone=auto` default on forecast, historical, marine, air quality, and ensemble; `timezone=GMT` default on flood and climate (preserving original daily model dates); expose override on all seven
- Responses include `<domain>_units` object (e.g., `hourly_units`, `daily_units`) with per-variable unit strings — include units in reshaped records
- Error shape: `{ "error": true, "reason": "..." }` — map to `ValidationError` or `ServiceUnavailable` by context
- No API key and no auth headers for non-commercial use. All endpoints accept plain HTTPS GET with query params. A paid plan is served from a `customer-` twin of each host, which takes the key in an `x-api-key` header.
- Fair use of the free API: ~10,000 req/day, 5,000/hour, 600/min per IP. No programmatic rate-limit signal — rely on 429 status. A paid plan has a monthly allowance instead. Both weigh a request the same way: per location, `max(1, variables × models / 10 × max(1, days / 14))` calls, each member of an ensemble-endpoint model counting as a model (a flood call's 50 members add nothing) and a seasonal variable as 1/120 of one, and one call per elevation pair.

---

## Confirmed API Shapes (live-probed 2026-05-30)

### Forecast / Historical / Marine / Air Quality response envelope

```json
{
  "latitude": 47.595562,
  "longitude": -122.32443,
  "generationtime_ms": 0.198,
  "utc_offset_seconds": -25200,
  "timezone": "America/Los_Angeles",
  "timezone_abbreviation": "GMT-7",
  "elevation": 59.0,
  "hourly_units": { "time": "iso8601", "temperature_2m": "°C", "precipitation": "mm" },
  "hourly": {
    "time": ["2026-05-30T00:00", "2026-05-30T01:00", ...],
    "temperature_2m": [10.1, 9.4, ...],
    "precipitation": [0.0, 0.0, ...]
  },
  "daily_units": { "time": "iso8601", "temperature_2m_max": "°C" },
  "daily": {
    "time": ["2026-05-30", ...],
    "temperature_2m_max": [15.9, ...]
  }
}
```

Columnar shape confirmed — parallel `time[]` and `<variable>[]` arrays in both `hourly` and `daily`. Variable keys are exact API parameter names (e.g., `temperature_2m`, not `temperature`).

Every timestamp in the envelope is a wall clock at `utc_offset_seconds`, the zone's offset when Open-Meteo answered, and daily rows are bounded there too; daylight-saving changes inside the requested range are ignored. The tools re-render the instants (see the offset-suffixed times decision), so the reshaped hourly `time` below carries an offset suffix.

**Reshape target** (per-timestamp record) — raw variable values only, no inline `unit` field; units live in the separate `hourly_units`/`daily_units` map:
```ts
{ time: "2026-05-30T10:00", temperature_2m: 12.0, precipitation: 0.0, ... }
// hourly_units: { temperature_2m: "°C", precipitation: "mm" }
```

### Geocoding response

```json
{
  "results": [
    {
      "id": 5809844,
      "name": "Seattle",
      "latitude": 47.60621,
      "longitude": -122.33207,
      "elevation": 56.0,
      "feature_code": "PPLA2",
      "country_code": "US",
      "country": "United States",
      "admin1": "Washington",
      "admin2": "King",
      "admin3": "City of Seattle",
      "admin1_id": 5815135,
      "admin2_id": 5799783,
      "admin3_id": 7174408,
      "timezone": "America/Los_Angeles",
      "population": 780995,
      "postcodes": ["98101", ...]
    }
  ],
  "generationtime_ms": 0.559
}
```

No-match response: `{"generationtime_ms": 0.085}` — `results` key absent. Handler must guard `results ?? []`.

### Elevation response

```json
{ "elevation": [325.0, 59.0, 0.0, nan] }
```

Parallel array matching input order. Batch-capable up to 100 coordinates per request; 101 answer HTTP 400 `Parameter 'latitude' and 'longitude' must not exceed 100 coordinates.` The tool accepts up to 1,000 pairs (a ceiling against absurd input), sends only the first 100 in its one request, and returns `unprocessed_count` and `next_offset` (`0` / `null` at 100 or fewer) so the caller resubmits `latitudes.slice(next_offset)` and `longitudes.slice(next_offset)`; `coordinate_count_mismatch` compares the full submitted arrays before slicing. Fanning out several upstream requests in one call was rejected: each counts against the shared per-IP budget, so one call would spend quota the caller did not ask for (#82). A point the Copernicus DEM has no value for comes back as a bare `nan` with HTTP 200 — latitude 90 at any longitude, and longitude 180 at any latitude. `nan` is not valid JSON, so the service reads a bare `nan` array element as `null` before parsing, on this response only; one bad point no longer fails the batch. A real sea-level reading arrives as `0.0` and stays `0`. Longitude 180 is sent upstream as -180 (the same meridian, which the DEM answers: `66,180` → 128 m), while the tool echoes the caller's value.

### Error response

```json
{ "error": true, "reason": "Latitude must be in range of -90 to 90°. Given: 999.0." }
```

Validated error format — thrown for out-of-range inputs, unknown variables, bad date ranges. Geocoding and elevation answer a rejected input with the same envelope on HTTP 400. A request target past Open-Meteo's length limit draws HTTP 414 with an HTML page instead. See Services → Resilience.

### Noted: marine ocean_current_velocity

`ocean_current_velocity` returns all `null` for inland/sheltered coordinates (confirmed: Puget Sound). Do not advertise this variable as reliable for non-open-ocean points.

---

## Services

| Service | Wraps | Used By |
|:--------|:------|:--------|
| `OpenMeteoService` | All eleven Open-Meteo hosts (forecast + Previous Runs, archive + Satellite Radiation, marine, air quality, geocoding, elevation, ensemble, flood, climate, seasonal) | All tools except the three dataframe tools |

Single service — all endpoints share the same base domain group, same auth model (none), same retry strategy, same error envelope. Split into sub-services only if handler composition demands it.

**Service structure:**
- `getGeocode(name, count, language, country)` → geocoding results
- `getForecast(lat, lon, params)` → columnar response (reshape in tool handler)
- `getHistorical(lat, lon, params)` → columnar response, routing pure satellite or satellite + `era5` calls to `satelliteBaseUrl` (reshape in tool handler)
- `getMarine(lat, lon, params)` → columnar response (reshape in tool handler)
- `getAirQuality(lat, lon, params)` → columnar response (reshape in tool handler)
- `getEnsemble(lat, lon, params)` → columnar response, member-suffixed or single-column mean columns (reshape in tool handler)
- `getFlood(lat, lon, params)` → columnar daily response (reshape in tool handler)
- `getFloodCells(latitudes, longitudes, params)` → multi-coordinate daily flood discharge array (or enveloped HTTP 400 error) for `compare_cells`
- `getClimate(lat, lon, params)` → columnar daily response, model-suffixed columns with 2+ models (reshape in tool handler)
- `getSeasonal(lat, lon, params)` → columnar `monthly` and `weekly` blocks (reshape in tool handler)
- `getElevation(latitudes, longitudes)` → elevation array

**Resilience:**
- Retry boundary: service method wraps full pipeline (fetch + parse)
- Max retries: 2, base delay: 500ms — transient failures only (`ServiceUnavailable`, `Timeout`, and the concurrency 429 below); a `ServiceUnavailable` carrying `data.retryable: false` (`upstream_rejected` below) is never retried
- HTTP 429 → `RateLimited`, classified by status ahead of every body-shape check, its message built from the upstream `reason` when the body carries one, its `data` exactly `{ reason: 'rate_limited' }`. A rate-limit window reopens on a clock, so no retry budget can clear it and the minute, hour, and day 429s — and any 429 without the concurrency reason — are never retried. The one 429 that names no window, `Too many concurrent requests`, clears once the requests in flight on that address (or, on a paid plan, that key) finish, so it takes the transient backoff (500 ms, then 1 s); if all three attempts get it, it still surfaces as `RateLimited`, with `retryAttempts: 3` added to `data`, rather than as an outage (#75). Every upstream-calling tool declares `rate_limited` (`thrownBy: 'service'`, no `retryable`), so the handler boundary fills the entry's `recovery` onto the wire
- Retry exhaustion → `ServiceUnavailable`, `Open-Meteo API unavailable after 3 attempts.`, whatever the ladder hit. Its `data` is `{ reason, retryAttempts: 3 }`, the reason named by the last attempt: `upstream_timeout` when it hit the 15 s per-attempt timeout, otherwise `upstream_unavailable` (unreachable host, 5xx, HTML page, unparseable body, which includes a JSON `null` or bare scalar on a 2xx or 5xx: it parses but is no Open-Meteo response). They stay separate reasons because their recoveries differ: a timeout can be the request's own size, so its recovery offers asking for less beside waiting. The wire code stays `ServiceUnavailable`, so nothing keyed on it moves. Every upstream-calling tool declares both (`thrownBy: 'service'`, no `retryable`) (#77)
- The service writes no request URL or credential into an error, its cause chain, or a log: the built URL and its headers go to `fetch` only, errors carry `status` (5xx envelope, `upstream_rejected`) or `retryAttempts` (retry exhaustion) where a field helps, and the retry log is `{ operation, attempt }`. A transport failure's cause is a fresh `Error` with the innermost error's name, message, and string `code` (`transportCause()`), because the runtime's own can hold the URL: Bun puts it on `path`, and a message can quote it, which fixed text then replaces. The host and port a connection failed on stay in that message where the runtime names them, for the operator's server-side failure record, and never reach the client (#59, #147)
- API key and plan refusals (`key-refusal.ts`): Open-Meteo checks the key after it reads the parameters and before it checks their values, so an invalid key is an enveloped 400 like a misspelled name. Each refusal is recognized by its status together with the start of its `reason`, after the 429, 408, and 414 branches and before the checks that blame the endpoint or the arguments. A 401 `API key required…` and a 400 `The supplied API key is invalid.` throw `ConfigurationError` with `api_key_rejected`; a 403 `This API endpoint requires the API Professional…` or `…Enterprise plan` throws `Forbidden` with `plan_required`, its message naming that plan; a 403 `Your API key is over quota.` throws `RateLimited` with `plan_quota_exhausted`. None is retried. Open-Meteo's text is never relayed, since it tells the reader to put the key in the URL. The two causes of `api_key_rejected` have different fixes, so the 401 carries its own recovery hint and the declared one covers the 400 (#146)
- HTTP status check: an HTTP 400 carrying Open-Meteo's `{"error": true}` envelope is an input rejection: on geocoding and elevation the service throws it as `input_rejected` (below), and on the eight time-series tools it goes back to the handler to classify as one, or becomes `coverage_gap`; a 5xx, envelope or not, is `ServiceUnavailable` (transient); a 429 is `RateLimited` (above); a 408 is transient and retried like a 5xx; a 414 is `request_too_long` (below), by status alone; a refused API key or plan is its own reason (above); an unfollowed redirect and every other 4xx are `upstream_rejected`
- Upstream rejection: an unfollowed 3xx (any on a request carrying the API key, which follows none; otherwise one without a `Location`), or a 4xx other than 429, 408, 414, a refused key or plan, or an enveloped 400 — whatever the body (an error page, JSON without the envelope, an empty body, `null`, or an envelope on a status other than 400, such as the 404 for a path the host does not serve) — throws `ServiceUnavailable` on the first attempt, its `data` `{ reason: 'upstream_rejected', status, retryable: false }`, and is never retried. Open-Meteo rejects a caller's arguments with a 400 and its envelope, or with a 414 when the request target is too long, so any other 4xx comes from the configured endpoint or a proxy or access layer in front of it, and no change to the arguments clears it; classifying by status keeps an access layer's error page from reading as a CDN outage to retry, or as a misspelled name. It shares `ServiceUnavailable` with the transient failures because the endpoint, not the call, is at fault, so `data.retryable: false` is what keeps it out of the retry loop. `status` is the only detail it carries, since the body can be a proxy's page naming hosts and paths. Every upstream-calling tool declares it (`thrownBy: 'service'`, `retryable: false`)
- Over-long request: an HTTP 414 from any configured host, whatever the body (Open-Meteo's front answers with an HTML page), throws a non-retryable `ValidationError` after one request, its `data` exactly `{ reason: 'request_too_long' }`, ahead of the `upstream_rejected` and HTML checks. Neither the URL nor the body is carried. The eight time-series tools and `openmeteo_search_locations` declare it (`thrownBy: 'service'`, `retryable: false`), each recovery naming only that tool's own text inputs (search locations: `language`; seasonal: the two variable lists); elevation sends bounded numbers and cannot build such a URL
- Input rejection on geocoding and elevation: an enveloped 400 throws a non-retryable `ValidationError`, `data` `{ reason: 'input_rejected' }`, its message quoting Open-Meteo's `reason` ("Open-Meteo rejected the request: <reason>.") or saying it gave none. Geocoding makes no second, script-inferred-language send after it. Both tools declare it (`thrownBy: 'service'`, `retryable: false`). A 400 without `"error": true`, an enveloped 422, and an HTML 400 or 404 stay `upstream_rejected`; a 200 without `results` stays `no_results`
- Parse failure: HTML body (CDN error page) → throw transient, not `SerializationError`
- Coverage gap (a coordinate the requested dataset does not reach), either shape upstream reports it in — `nan` coordinates in an unparseable HTTP 200 body, or an HTTP 400 `No data is available for this location` envelope (on any other 4xx it is `upstream_rejected`) → throw a non-retryable `ValidationError` naming the requested coordinate, its recovery split by whether switching models or domains can reach the point, its `data` `{ reason: 'coverage_gap' }`. The six tools whose endpoint answers a coordinate this way — `openmeteo_get_forecast`, `openmeteo_get_ensemble`, and `openmeteo_get_historical` (switch models), `openmeteo_get_air_quality` (`cams_europe` outside Europe: set `domains` to `"cams_global"` or omit `domains`), `openmeteo_get_flood` (move into the grid), and `openmeteo_get_marine` (worded per call, below) — declare `coverage_gap` with the recovery sentence the message already carries for a call that sent no models, so the filled hint is not repeated in `content[]`; `src/services/open-meteo/coverage-gap.ts` holds that sentence for both. Marine's wording follows what the call sent, and none of it claims that a model or the blend covers the point, since no wave model reaches a point on land or under sea ice (at −90, 0 the blend and every global model answer with all-null columns): with no `models`, the default blend missed, and at an open-water point a single model can fill a gap in it, so the recovery says to name one; with `models` that leave out `best_match`, it says to name another model or omit `models`; with `best_match` among them, it says to name other models, since omitting `models` reads the same blend. Each ends by saying a point on land or under sea ice has no wave data from any model, so the remedy there is a coordinate in open water. Every marine call that sent `models` carries its own sentence as the error's hint, and the handler boundary never fills the declared one beside it. On forecast, historical, ensemble, and climate the "omit models" remedy stays, because each of those defaults returns data at both poles, so a call that reached the gap did not send its default. Climate, elevation, and search locations declare no entry: none reaches the gap live (#77). Forecast, historical, marine, and ensemble reach it only when every requested model misses the coordinate; a list in which only some miss succeeds with those models dropped (#80, #83)
- Timeout: 15s (historical queries over large date ranges can be slow)
- Request encoding: comma-joined list parameters go on the wire with a literal comma, so upstream isolates the offending entry in a rejection; every value is `encodeURIComponent`-escaped and an empty one is omitted rather than sent as `key=`. A string `encodeURIComponent` cannot encode, one holding a lone UTF-16 surrogate (a JSON `\ud800` escape delivers one), is rejected before any request as an input error naming the tool input it came from; replacing it with U+FFFD would send a value the caller never wrote

---

## Config

| Env Var | Required | Default | Description |
|:--------|:---------|:--------|:------------|
| `OPEN_METEO_API_BASE_URL` | No | `https://api.open-meteo.com` | Override for testing or self-hosted |
| `OPEN_METEO_ARCHIVE_BASE_URL` | No | `https://archive-api.open-meteo.com` | Archive endpoint override |
| `OPEN_METEO_MARINE_BASE_URL` | No | `https://marine-api.open-meteo.com` | Marine endpoint override |
| `OPEN_METEO_AIR_QUALITY_BASE_URL` | No | `https://air-quality-api.open-meteo.com` | Air quality endpoint override |
| `OPEN_METEO_GEOCODING_BASE_URL` | No | `https://geocoding-api.open-meteo.com` | Geocoding endpoint override |
| `OPEN_METEO_ENSEMBLE_BASE_URL` | No | `https://ensemble-api.open-meteo.com` | Ensemble endpoint override |
| `OPEN_METEO_FLOOD_BASE_URL` | No | `https://flood-api.open-meteo.com` | GloFAS flood endpoint override |
| `OPEN_METEO_CLIMATE_BASE_URL` | No | `https://climate-api.open-meteo.com` | CMIP6 climate endpoint override |
| `OPEN_METEO_PREVIOUS_RUNS_BASE_URL` | No | `https://previous-runs-api.open-meteo.com` | Previous Runs API endpoint override (archived forecast runs by lead day) |
| `OPEN_METEO_SEASONAL_BASE_URL` | No | `https://seasonal-api.open-meteo.com` | Seasonal Forecast API endpoint override (monthly and weekly outlooks) |
| `OPEN_METEO_SATELLITE_BASE_URL` | No | `https://satellite-api.open-meteo.com` | Satellite Radiation API endpoint override (satellite-measured solar irradiance) |
| `OPEN_METEO_API_KEY` | No | — | API key of a paid Open-Meteo plan. Requests to `open-meteo.com` hosts then go to their `customer-` twins with it |
| `OPENMETEO_DATAFRAME_DROP_ENABLED` | No | `false` | `true` makes `openmeteo_dataframe_drop` callable; otherwise it is registered through `disabledTool()` and listed as disabled |
| `OPENMETEO_CLAMP_LIMITS` | No | `true` | `true` lowers an `openmeteo_dataframe_query` `limit` above its per-call cap or an `openmeteo_search_locations` `count` above 100 to the cap with a notice, and leaves weather tool variable and model lists uncapped; `false` advertises each cap (and legacy weather variable/model list caps) as the schema maximum and rejects larger values |

Each `*_BASE_URL` must be an `http://` or `https://` URL without a `#`: requests are built by appending a path, so any other value could never serve one. A user name and password in it must be percent-encoded, and go out as Basic auth. A query string is allowed, since a prefix proxy (`https://proxy.example.com/?https://api.open-meteo.com`) takes the path there. The API key may hold printable ASCII without spaces. An invalid value in any variable stops startup through the framework's configuration banner, naming the variable, and never quoting a value that can hold a secret.

Config is optional-only — the server works zero-config and keyless for non-commercial use.

---

## Tool Detail

> Design record, not a schema mirror. `src/mcp-server/tools/definitions/*.tool.ts` is the authoritative source for exact input, output, and error shapes; the blocks below explain why each tool looks the way it does and may lag the latest changes. A name-list field shown below as `nameList(n)` (or `z.array(z.string()).optional()`) is built by `nameList(maxNames)` in `name-input.ts`, which reads both an array and one comma-joined string, leaves item counts uncapped by default (`OPENMETEO_CLAMP_LIMITS=true`), and lazily advertises `maxItems: n` and enforces the legacy cap when `OPENMETEO_CLAMP_LIMITS=false`.

Every tool that calls Open-Meteo also declares `rate_limited` (`RateLimited`), `upstream_unavailable`, `upstream_timeout`, and `upstream_rejected` (all `ServiceUnavailable`, the last not retryable), every one but `openmeteo_search_locations`, whose host checks no key, declares `api_key_rejected` (`ConfigurationError`) and `plan_quota_exhausted` (`RateLimited`), the historical, climate, ensemble, seasonal, and forecast tools declare `plan_required` (`Forbidden`; the forecast's recovery is its own, since dropping the `_previous_dayN` variables clears it), the forecast, ensemble, historical, marine, air quality, and flood tools declare `coverage_gap` (`ValidationError`), the eight time-series tools and `openmeteo_search_locations` declare `request_too_long` (`ValidationError`; the search tool's recovery names `language`), and `openmeteo_search_locations` and `openmeteo_get_elevation` declare `input_rejected` (`ValidationError`) in their blocks — all `thrownBy: 'service'`; see Services → Resilience. The Errors blocks below leave them out. `openmeteo_get_ensemble`, `openmeteo_get_flood`, `openmeteo_get_climate`, and the three dataframe tools have no block here; the MCP Surface table and the design decisions cover them.

### `openmeteo_search_locations`

**Description:** Resolve a place name or postal code to ranked coordinate matches with country, region, elevation, timezone, and population. Required prerequisite for name-based queries — all weather tools take latitude/longitude, not place names. Search by a bare place name ("Paris", "Mount Rainier") or with one exact qualifier after a comma: a country name, a two-letter country code, a first-level administrative area, or that area’s abbreviation ("Paris, France", "Springfield, IL"). Only the text between the first and second comma is used; a space-separated suffix ("Baoding Hebei") or partial qualifier ("Springfield, Illin") can miss. An abbreviation that is also a country code reads as the administrative area ("IL" is Illinois, not Israel), so use the country input (ISO 3166-1 alpha-2, e.g. "US", "IL") for unambiguous country filtering and read admin1 and country on each ranked result. Populated places, countries, and some landmarks are indexed, though landmark coverage varies. Postal-code coverage is partial and varies by country, whatever the code’s format; set country with a postal code, because one code can exist in several countries. Returns up to count matches (default 5, at most 100), ranked by population and relevance.

**Input schema:**
```ts
{
  name: z.string().min(1).max(100)
    .describe('Place name or postal code to search — a bare city, region, or landmark ("Seattle", "Mount Rainier"), a postal code ("98101"), or a name followed by one exact comma qualifier: a country name, two-letter country code, first-level administrative area, or its abbreviation ("Paris, France", "Springfield, IL"). Only text between the first and second comma is used; text after a second comma is ignored and reported in notice. Avoid space-separated suffixes ("Baoding", not "Baoding Hebei") or partial qualifiers ("Springfield, Illin"). An abbreviation that is also a country code reads as the administrative area ("IL" is Illinois, not Israel); use the country input for unambiguous country filtering. Landmark coverage varies. Postal-code coverage is partial and varies by country, whatever the code’s format; set country with a postal code, because one code can exist in several countries. A one- or two-character native-script name ("서울", "大阪") needs the full administrative name ("서울특별시", "大阪市") or the romanized name ("Seoul", "Osaka") — see the language field. Weather tools require coordinates — use the lat/lon from this result.'),
  country: z.string().regex(/^[A-Za-z]{2}$/, { error: 'Must be an ISO 3166-1 alpha-2 code: two letters such as "NL" or "US", not a country name or a three-letter code. Omit country to search globally.' }).optional()
    .describe('ISO 3166-1 alpha-2 country code (e.g. "US", "FR") to disambiguate places that share a name. Omit for a global search.'),
  // The integer rule is its own `.check()` ahead of `.min(1)`, so a fraction fails on that rule alone; the 100 maximum
  // is a second `.check()` after it, advertised and enforced only when OPENMETEO_CLAMP_LIMITS=false. While clamping,
  // a larger value is lowered to 100.
  count: z.number().min(1).default(5)
    .describe('Matches to return, most relevant first. Default 5; a larger value returns at most 100 and says so. Ask for more to reach smaller places that share a common name such as "Springfield" or "Portland": the geocoder has no offset, so a place ranked past count is reached only by a larger count or by setting country.'),
  language: z.string().default('en')
    .describe('Language for matching and returning place names (two- or three-letter ISO 639 code, e.g., "en", "de", "zh"; trimmed, lowercased, and cut on "-" or "_" to the primary subtag, so "DE", "de-DE", "pt_BR", and "zh-Hans-CN" resolve to "de", "pt", and "zh"). A code without translations falls back to English or the native name. Blank values use "en"; a value whose primary subtag is not two or three ASCII letters falls back to "en" and is reported in notice. The API matches name against the localized index for this language, so set it to match the script of name — e.g. language "zh" for "上海", "ru" for "Москва". This resolves a native-script name of three or more characters, which is matched by normalized prefix; a one- or two-character name must equal an index entry exactly, so setting language alone will not find "서울" or "大阪" — retry those with the full administrative name ("서울특별시", "大阪市") or the romanized name ("Seoul", "Osaka"). Default "en"; a query in a recognized non-Latin script (CJK, Hangul, Cyrillic, Arabic, Greek, Hebrew, Thai, Devanagari) that misses under a clean "en" selection (omitted, blank, "EN", "en-US") is retried once with the language inferred from its script, and effective_language on the response names that language when the retry supplied the results.'),
}
```

**Output schema:**
```ts
{
  results: z.array(z.object({
    id: z.number().describe('Open-Meteo place ID — stable reference for this location'),
    name: z.string().describe('Place name'),
    latitude: z.number().describe('Latitude in decimal degrees'),
    longitude: z.number().describe('Longitude in decimal degrees'),
    elevation: z.number().nullable().describe('Elevation in meters above sea level'),
    timezone: z.string().nullable().describe('IANA timezone (e.g., "America/Los_Angeles") — pass to weather tools as the timezone parameter. Null when the API omits it.'),
    country: z.string().nullable().describe('Country name — null for non-country features like continents and oceans'),
    country_code: z.string().nullable().describe('ISO 3166-1 alpha-2 country code — null for non-country features like continents and oceans'),
    admin1: z.string().nullable().describe('State, province, or region'),
    admin2: z.string().nullable().describe('County or district'),
    population: z.number().nullable().describe('Population (when available) — useful for disambiguating same-named cities'),
    feature_code: z.string().describe('GeoNames feature code describing the place type (e.g., "PPLA" = first-order administrative seat / state capital, "PPLA2" = second-order administrative seat / county seat, "PPL" = populated place, "MT" = mountain)'),
  }).describe('A single geocoding result with coordinates and administrative context'))
    .describe('Ranked matches (most relevant first). Never empty — when nothing matches, the tool fails with no_results instead of returning an empty array.'),
  count: z.number().describe('Number of results returned'),
}
```

**Errors:**
```ts
errors: [
  {
    reason: 'no_results',
    code: JsonRpcErrorCode.NotFound,
    when: 'The search returned no matching places.',
    recovery: 'If a space-separated or partial qualifier was folded into name ("Baoding Hebei", "Springfield, Illin"), drop it to search the bare place name ("Baoding") or use one exact comma qualifier ("Springfield, IL", "Paris, France") — or use the country input and read admin1 on the results to disambiguate. A one- or two-character native-script name ("서울", "大阪", "東京") is matched only against an index entry of exactly that length, so retry with the full administrative name ("서울특별시", "大阪市", or "東京都" with language "ja") or the romanized name ("Seoul", "Osaka", "Tokyo") — setting language alone will not resolve it. Landmark and physical-feature coverage varies (e.g. "Mount Rainier" resolves, while "Sahara Desert" and "Banzai Pipeline" do not), so if a landmark misses, search the nearest town or city instead. Spell out an abbreviation inside the place name ("Mount", not "Mt"; "Fort", not "Ft"). Postal-code coverage is partial, so if a postal code misses, search the town name instead. Otherwise check the spelling.',
    retryable: false,
  },
  {
    reason: 'blank_name',
    code: JsonRpcErrorCode.ValidationError,
    when: 'The text before the first comma in name has no letter or number: name is blank, starts with a comma, or holds only punctuation or symbols.',
    recovery: 'Start name with the place name or postal code, written with at least one letter or number ("Paris", "98101"), and put any qualifier after a comma ("Paris, France").',
    retryable: false,
  },
  {
    reason: 'input_rejected',
    code: JsonRpcErrorCode.ValidationError,
    when: 'Open-Meteo answered HTTP 400 with its error envelope, rejecting a value this call sent.',
    recovery: "The message quotes Open-Meteo's reason when it gave one. Correct the input it points to — name, count, country, or language — and call again; the same arguments are rejected the same way.",
    retryable: false,
    thrownBy: 'service',
  },
]
```

**Enrichment:** `notice` composes everything the response needs to say beyond the data: the requested and applied `count` when `count` was above the geocoder's maximum of 100; an unrecognized `language` value that could not be normalized to a two- or three-letter primary subtag (falling back to `"en"` and disabling script-inferred retry); non-blank text ignored after a second comma in `name`; the results `name` matched by postal code (the code and place, whether the code is only longer than the searched text, and, with `country` unset, a request to check the country); and a low-confidence top match (null or sub-100,000 population), skipped when the top match was found by postal code. A postal match is read from each result's own `postcodes`, equal or starts-with, because no input pattern separates a code from a name such as "100 Mile House"; `postcodes` is not an output field. Before the request, whitespace and invisible characters in `name` are collapsed; a name whose inside changed is tried once as typed when the cleaned one finds nothing, in the requested language and again in one inferred from its script, because a few index entries hold a doubled space of their own ("Rangli  Rangliot"). `blank_name` is thrown before any request. `effective_language` is set only when a native-script query missed under a clean `"en"` selection (omitted, blank, `"EN"`, `"en-US"`) and the retry with a script-inferred language produced the results: it carries that ISO 639-1 code, since the results' `name`, `country`, `admin1`, and `admin2` come back localized in it (`上海` returns `country` "中国"). `enrichmentTrailer` labels it, so `content[]` renders `**Effective language:** zh`. It is a plain enrichment field rather than `ctx.enrich.echo()`, which writes `effectiveQuery` and renders `Query: …` — a language code is not a query.

---

### `openmeteo_get_forecast`

**Description:** Weather forecast for coordinates: hourly, 15-minute, and/or daily variables for up to 16 days ahead, with optional `past_days` (up to 92) for recent history, or `start_date` and `end_date` together for specific dates inside that window, about 92 days back to 16 ahead (a date outside it is rejected naming the window Open-Meteo serves today; older dates belong to `openmeteo_get_historical`). One window per call: a range is mutually exclusive with `forecast_days` and a non-zero `past_days`, and needs both ends. Use `past_days` or a range instead of `openmeteo_get_historical` for dates within the last week, since the archive's ERA5 components lag by about a week. Set `minutely_15_variables` (alias `minutely_15`) for 15-minute steps: native 15-minute values are served only in North America, Central Europe, and France for about 2 days ahead (`best_match`, `ncep_gfs_seamless`, `ncep_hrrr_conus`, `dwd_icon_seamless`, `dwd_icon_d2`, `meteofrance_seamless`); elsewhere, further out, or on `ecmwf_ifs`, `dwd_icon_eu`, `ncep_rrfs_conus`, `ncep_nbm_conus`, and `meteofrance_arome_france_hd`, rows are hourly-interpolated (four equal quarters per hour). `minutely_15_variables` cannot combine with `hourly_variables` or `_previous_dayN` (`minutely_15_conflict`); it combines with `daily_variables` (fetched in two concurrent requests so daily aggregates stay unmutated) and/or `current_variables`. For forecast verification against archived runs, append `_previous_day0` through `_previous_day7` to any `hourly_variables` or `current_variables` entry: the call routes automatically to Open-Meteo's Previous Runs API (most models archived from January 2024) in one request alongside any `daily_variables`, `current_variables`, `models`, and `elevation`, where each row's timestamp is the valid time and `_previous_dayN` is the value predicted N days earlier (`daily_variables` does not support `_previous_dayN`). Reshapes the columnar API response into per-timestamp records, each hourly or 15-minute `time` ISO 8601 with the UTC offset that instant observes (`2026-11-01T01:15-08:00`), `sunrise`, `sunset`, `moonrise`, and `moonset` likewise. Common hourly and 15-minute variables: `temperature_2m`, `precipitation`, `wind_speed_10m`, `relative_humidity_2m`, `cloud_cover`, `uv_index`, `apparent_temperature`, `precipitation_probability`, `weather_code`, `surface_pressure`, `visibility`, `wind_direction_10m`, `wind_gusts_10m`, `dew_point_2m`. Common daily variables: `temperature_2m_max`, `temperature_2m_min`, `precipitation_sum`, `wind_speed_10m_max`, `sunrise`, `sunset`, `uv_index_max`, `precipitation_hours`, `weather_code`. Set `current_variables` for conditions at this instant — Open-Meteo serves those from 15-minute model data, which is more precise than picking the nearest hourly row, and the response carries a `current` object plus a `current_units` map. Set `models` to compare deterministic models side by side — where they disagree, the forecast is uncertain; with 2+ models every hourly, 15-minute, and daily key carries the model name as a suffix, and with `models` omitted the data is Open-Meteo's `best_match` blend. A wide window — a large `past_days` or date range plus many hourly or 15-minute variables — produces thousands of records; these spill to DataCanvas for SQL querying when canvas is enabled, and return a bounded preview with `truncated: true` when it is not. Pass `stage: true` or an existing `canvas_id` to stage smaller inline-sized results too (`truncated: false` alongside `canvas_id` and `table_name`). At least one of `current_variables`, `hourly_variables`, `minutely_15_variables`, or `daily_variables` is required.

**Input schema:**
```ts
{
  latitude: z.number().min(-90).max(90)
    .describe('Latitude in decimal degrees (e.g., 47.6062 for Seattle). Use openmeteo_search_locations to resolve a place name to coordinates.'),
  longitude: z.number().min(-180).max(180)
    .describe('Longitude in decimal degrees (e.g., -122.3321 for Seattle).'),
  elevation: z.number().min(-500).max(9000).optional()
    .describe('Site elevation in meters above sea level (-500 to 9000, decimals allowed). Omitted, Open-Meteo uses the terrain DEM elevation at the coordinate; set 0 explicitly for sea level. Temperature follows the height (about 0.65 °C per 100 m), and dew point and surface pressure move with it. On most forecast, historical, and ensemble models, rain and snowfall are split again at the adjusted temperature, so a higher site can turn rain into snow while total precipitation stays the same. A fine-grid model can also answer from a neighboring cell whose height fits better, which can change any variable, wind and total precipitation included; cell_selection "nearest" keeps the cell fixed.'),
  current_variables: nameList(50)
    .describe('Variables to return for the current instant (e.g., ["temperature_2m", "precipitation", "wind_speed_10m", "weather_code"]). Uses Open-Meteo\'s 15-minute current-conditions data, so it answers "what is it doing right now?" without requesting an hourly series and picking a row. Takes the hourly variable names; a daily-only name such as precipitation_sum belongs in daily_variables and is rejected here. Append _previous_day0 through _previous_day7 (e.g., "temperature_2m_previous_day1") to route the call to Open-Meteo\'s Previous Runs API and fetch what was predicted N days earlier. Satisfies the variable requirement on its own.'),
  hourly_variables: nameList(50)
    .describe('Hourly variables to fetch (e.g., ["temperature_2m", "precipitation", "wind_speed_10m", "relative_humidity_2m", "cloud_cover", "uv_index", "apparent_temperature"]). Hourly names only — a daily aggregate such as precipitation_sum or wind_speed_10m_max belongs in daily_variables and is rejected here. Cannot be combined with minutely_15_variables in the same call. Append _previous_day0 through _previous_day7 (e.g., "temperature_2m_previous_day1", "temperature_2m_previous_day3") to route the call to Open-Meteo\'s Previous Runs API and compare archived forecast runs at the same valid time (most models archived from January 2024). At least one of current_variables, hourly_variables, minutely_15_variables, or daily_variables is required.'),
  minutely_15_variables: nameList(50)
    .describe('15-minute variables to fetch (e.g., ["precipitation", "shortwave_radiation", "temperature_2m", "wind_speed_10m"]). Takes the hourly variable set — a daily aggregate such as precipitation_sum belongs in daily_variables and is rejected here. Native 15-minute values are served only in North America, Central Europe, and France for about 2 days ahead on best_match, ncep_gfs_seamless, ncep_hrrr_conus, dwd_icon_seamless, dwd_icon_d2, and meteofrance_seamless; elsewhere, further out, or on ecmwf_ifs, dwd_icon_eu, ncep_rrfs_conus, ncep_nbm_conus, and meteofrance_arome_france_hd, rows are interpolated from hourly data (four equal quarters per hour). Cannot be combined with hourly_variables or with _previous_dayN lead-suffixed variables in minutely_15_variables or current_variables — make two separate calls instead. Combines with daily_variables (fetched in two concurrent requests so daily aggregates stay unmutated) and/or current_variables. Satisfies the variable requirement on its own.'),
  daily_variables: nameList(50)
    .describe('Daily summary variables (e.g., ["temperature_2m_max", "temperature_2m_min", "precipitation_sum", "wind_speed_10m_max", "sunrise", "sunset", "uv_index_max"]). Daily names only — an hourly name such as cloud_cover or temperature_2m belongs in hourly_variables and is rejected here; for a daily summary of an hourly variable use its published aggregate (cloud_cover_max, cloud_cover_mean, cloud_cover_min). moonrise, moonset, and moon_phase are daily names too; moon_phase runs from 0 to 1, where 0 and 1 are the new moon, 0.25 first quarter, 0.5 full, and 0.75 last quarter. Does not support _previous_dayN lead-time suffixes (rejected upstream with HTTP 400), though daily_variables can accompany _previous_day0–_previous_day7 hourly_variables or current_variables in the same Previous Runs request. At least one of current_variables, hourly_variables, minutely_15_variables, or daily_variables is required.'),
  models: nameList(57)
    .describe(`Deterministic forecast models to read from, to compare modeling centers side by side. Documented: ${FORECAST_MODEL_NAMES}. Older spellings such as gfs_seamless, icon_seamless, icon_d2, and gfs_hrrr still resolve. Omit to use Open-Meteo's best_match blend. With 2+ models every hourly and daily column and unit key is suffixed with the model name (temperature_2m_max_ecmwf_ifs025); one model keeps plain names. Regional models serve only their own domain: when every requested model misses the coordinate the call fails as coverage_gap, and when only some do, Open-Meteo drops those and the notice names them, or, when one model is left with unsuffixed columns, says the values cannot be attributed to a model. current_variables takes at most one model. A name outside this list is sent upstream rather than rejected here.`),
  forecast_days: z.number().int().min(1).max(16).optional()
    .describe('Number of forecast days (1–16). Omit for 7. Mutually exclusive with start_date/end_date — omit it entirely when sending a date range.'),
  past_days: z.number().int().min(0).max(92).default(0)
    .describe('Include this many days of past data before today (0–92). Use for recent history — the archive’s ERA5 components lag by about a week. Default 0. Must stay 0 when start_date/end_date are used.'),
  start_date: CalendarDateSchema.optional()
    .describe('First day of a date range (YYYY-MM-DD, e.g., "2026-12-04"), for specific dates in place of forecast_days / past_days. Must fall inside the window the endpoint serves — about 92 days back to 16 days ahead on standard forecast calls (older observed weather belongs to openmeteo_get_historical), or back to around January 2024 when hourly_variables or current_variables includes _previous_day0–_previous_day7 (Previous Runs API). Requires end_date — the pair must be sent together, and neither combines with forecast_days or a non-zero past_days.'),
  end_date: CalendarDateSchema.optional()
    .describe('Last day of the date range (YYYY-MM-DD, inclusive). Must be on or after start_date, inside the same window. Requires start_date — the pair must be sent together, and neither combines with forecast_days or a non-zero past_days.'),
  temperature_unit: z.enum(['celsius', 'fahrenheit']).default('celsius')
    .describe('Temperature unit. Default "celsius".'),
  wind_speed_unit: z.enum(['kmh', 'mph', 'ms', 'kn']).default('kmh')
    .describe('Wind speed unit: "kmh" (km/h), "mph", "ms" (m/s), or "kn" (knots). Default "kmh".'),
  precipitation_unit: z.enum(['mm', 'inch']).default('mm')
    .describe('Precipitation unit: "mm" or "inch". Default "mm".'),
  cell_selection: z.enum(['land', 'sea', 'nearest']).optional()
    .describe('Which grid cell answers the coordinate. Omitted, Open-Meteo picks a land cell, so a point offshore reads conditions on shore. Set "sea" for a point on the water — wind for sailing, surf, or offshore wind — so a water cell answers; keep the default for a point on land, which "sea" moves onto the water. "nearest" takes the closest cell, land or water. The response latitude and longitude name the cell that answered.'),
  tilt: z.number().min(0).max(90).optional()
    .describe('Panel tilt in degrees from horizontal (0–90: 0 flat, 90 vertical), for global_tilted_irradiance and global_tilted_irradiance_instant. Omitted, Open-Meteo computes them for a horizontal surface, the same irradiance as shortwave_radiation and shortwave_radiation_instant, and the notice says so. No other variable reads it.'),
  azimuth: z.number().min(-180).max(180).optional()
    .describe('Panel azimuth in degrees (-180–180): 0 south, -90 east, 90 west, ±180 north. Applies to global_tilted_irradiance and global_tilted_irradiance_instant once tilt is above 0. Omitted with tilt set, Open-Meteo faces the panel south (0) and the notice says so; a panel in the Southern Hemisphere usually faces north (180). No other variable reads it.'),
  timezone: z.string().default('auto')
    .describe('IANA timezone (e.g., "America/Los_Angeles") or "auto" to use the location\'s local timezone. Default "auto". The timezone from openmeteo_search_locations is ideal to pass here.'),
  canvas_id: CanvasIdSchema.optional()
    .describe('DataCanvas token to stage this response onto. When supplied, stages the full hourly, 15-minute, and/or daily rows onto that canvas at any size — both when a wide result spills (truncated: true) and when a smaller result fits inline (truncated: false), so multiple queries can be joined in SQL via openmeteo_dataframe_query. Omit to create a fresh canvas when a result spills or stage: true is set. An unknown or expired canvas_id gets a fresh canvas too, and the notice says so.'),
  stage: z.boolean().default(false)
    .describe('Stage the full hourly, 15-minute, and/or daily rows on a DataCanvas even when the response fits inline (truncated: false), so you can query them with openmeteo_dataframe_query. Pass canvas_id alongside it to add a table to an existing canvas, or omit canvas_id to create a fresh one. Ignored when there are no hourly, 15-minute, or daily rows (a current_variables-only call) or when DataCanvas is disabled — the notice says so. Default false.'),
}
```

**Output schema:**
```ts
{
  latitude: z.number().describe('Latitude of the grid cell that answered, picked by cell_selection (a land cell when omitted) — with models set, on the grid of the first listed model that covers the coordinate'),
  longitude: z.number().describe('Longitude of the grid cell that answered (with models set, on the grid of the first listed model that covers the coordinate)'),
  elevation: z.number().describe('Elevation used for downscaling (meters) — the requested elevation when provided, or the terrain elevation of the requested coordinate when omitted.'),
  timezone: z.string().describe('Resolved IANA timezone'),
  utc_offset_seconds: z.number().describe("UTC offset in seconds that Open-Meteo applied when it answered (the zone's offset at request time). It bounds the requested window and each daily row; every timestamp carries the offset of its own instant in its suffix, unless the notice says every time is given at this offset."),
  start_date: z.string().optional().describe('First day of the date range requested (YYYY-MM-DD) — echoes start_date. Absent when no range was sent, which means the forecast_days / past_days window answered.'),
  end_date: z.string().optional().describe('Last day of the date range requested (YYYY-MM-DD, inclusive) — echoes end_date. Absent when no range was sent.'),
  models: z.array(z.string()).optional()
    .describe("Forecast models requested — echoes the models parameter. Absent when models was omitted, which means the data came from Open-Meteo's best_match blend."),
  record_count: z.number().describe('Total number of records (hourly or 15-minute + daily rows) — the full upstream total when truncated is true, not the combined length of the previews.'),
  current: z.object({
    time: z.string().describe('Timestamp of these values (ISO 8601 with the UTC offset that instant observes in the resolved timezone, e.g. "2026-11-29T14:15-08:00")'),
    interval: z.number().describe('Aggregation interval of the current block, in seconds (900 = 15 minutes) — metadata, not a requested variable. Summed or averaged values such as precipitation and sunshine_duration cover the preceding interval seconds ending at current.time; instantaneous values such as temperature_2m are valid at current.time'),
  }).catchall(z.union([z.string(), z.number(), z.null()])).optional()
    .describe('Conditions at a single instant: one key per requested current variable alongside time and interval. Units are in the current_units map. Absent when current_variables was not requested.'),
  hourly: z.array(z.record(z.string(), z.unknown())).optional()
    .describe('Per-hour records. Each object has a "time" field (ISO 8601 with the UTC offset that instant observes in timezone, e.g. "2024-03-10T03:00-07:00"; "+00:00" for GMT) plus one key per requested variable with its value — one key per variable per model, suffixed with the model name (temperature_2m_ecmwf_ifs025), when 2+ models were requested. Units are in the hourly_units map. Absent when hourly_variables was not requested. When truncated, contains only a preview — query canvas_id for the full dataset when one is present.'),
  minutely_15: z.array(z.record(z.string(), z.unknown())).optional()
    .describe('Per-15-minute records. Each object has a "time" field (ISO 8601 with the UTC offset that instant observes in timezone, e.g. "2026-11-01T01:15-08:00"; "+00:00" for GMT) plus one key per requested variable with its value — one key per variable per model, suffixed with the model name (precipitation_dwd_icon_d2), when 2+ models were requested. Units are in the minutely_15_units map. Absent when minutely_15_variables was not requested. When truncated, contains only a preview — query canvas_id for the full dataset when one is present.'),
  daily: z.array(z.record(z.string(), z.unknown())).optional()
    .describe('Per-day records. Each object has a "time" field (YYYY-MM-DD) plus one key per requested variable with its value — per model, suffixed with the model name, when 2+ models were requested; sunrise, sunset, moonrise, and moonset carry the UTC offset their instant observes, like hourly "time", and a null moonrise or moonset means that event did not happen in the 24 hours that row covers. Units are in the daily_units map. Absent when daily_variables was not requested. When truncated, contains only a preview — query canvas_id for the full dataset when one is present.'),
  current_units: z.record(z.string(), z.string()).optional()
    .describe('Map of key → unit string for the current block, covering time and interval as well as each requested variable (e.g., {"interval": "seconds", "temperature_2m": "°C"}). Absent when no current_variables were requested.'),
  hourly_units: z.record(z.string(), z.string()).optional()
    .describe('Map of variable name → unit string for hourly data (e.g., {"temperature_2m": "°C", "precipitation": "mm"}), keyed by the same model-suffixed names as the records when 2+ models were requested. Absent when no hourly_variables were requested.'),
  minutely_15_units: z.record(z.string(), z.string()).optional()
    .describe('Map of variable name → unit string for 15-minute data (e.g., {"time": "iso8601", "precipitation": "mm", "temperature_2m": "°C"}), keyed by the same model-suffixed names as the records when 2+ models were requested. Absent when no minutely_15_variables were requested.'),
  daily_units: z.record(z.string(), z.string()).optional()
    .describe('Map of variable name → unit string for daily data, model-suffixed like the records when 2+ models were requested. Absent when no daily_variables were requested.'),
  canvas_id: z.string().optional()
    .describe('DataCanvas token for the staged full dataset. Present when DataCanvas is enabled (CANVAS_PROVIDER_TYPE=duckdb) and either the response spilled (truncated: true) or staging was explicitly requested (stage: true or canvas_id) with hourly, 15-minute, or daily rows to stage — absent otherwise. Pass to openmeteo_dataframe_describe to list the staged table and its columns, then to openmeteo_dataframe_query to run SQL against it.'),
  table_name: z.string().optional()
    .describe('DuckDB table name for the staged data — use as the FROM target in openmeteo_dataframe_query SQL; openmeteo_dataframe_describe lists its columns. Present only alongside canvas_id.'),
  truncated: z.boolean()
    .describe('True when the response was too large to return inline, so hourly, minutely_15, and/or daily carry a bounded preview rather than the full set. With DataCanvas enabled the complete data is staged at canvas_id — every hourly, 15-minute, and daily row, including any column the preview omits. With it disabled there is no canvas_id, and the omitted rows are reached only by narrowing the request.'),
}
```

**Errors:**
```ts
errors: [
  {
    reason: 'invalid_variable',
    code: JsonRpcErrorCode.ValidationError,
    when: 'An unknown variable name or forecast model was requested.',
    recovery: `Check the variable name against Open-Meteo docs. Common hourly: temperature_2m, precipitation, wind_speed_10m, relative_humidity_2m, cloud_cover, uv_index. Common daily: temperature_2m_max, temperature_2m_min, precipitation_sum. Documented models: ${FORECAST_MODEL_NAMES}. When the message names one model, correct that one and keep the rest of the models list; if another model in it is also unknown, the retry names it.`,
    retryable: false,
  },
  {
    reason: 'current_multi_model',
    code: JsonRpcErrorCode.ValidationError,
    when: 'current_variables was combined with two or more models — Open-Meteo answers current conditions from a single model in one unsuffixed block, so the values could not be attributed — caught before the request is sent.',
    recovery: 'Send current_variables with at most one model, and compare models through hourly_variables, minutely_15_variables, or daily_variables, whose columns carry a per-model suffix.',
    retryable: false,
  },
  {
    reason: 'minutely_15_conflict',
    code: JsonRpcErrorCode.ValidationError,
    when: 'minutely_15_variables was combined with hourly_variables, or with any _previous_dayN lead-suffixed variable in minutely_15_variables or current_variables — caught before any request is sent.',
    recovery: 'Make two separate openmeteo_get_forecast calls: one with minutely_15_variables (optionally alongside daily_variables or non-lead current_variables) and another with hourly_variables or _previous_day0–_previous_day7 variables. Open-Meteo alters hourly values when minutely_15 is requested in the same call and has no native 15-minute Previous Runs archive.',
    retryable: false,
  },
  {
    reason: 'variable_wrong_cadence',
    code: JsonRpcErrorCode.ValidationError,
    when: 'A variable sat in a field Open-Meteo does not serve it under — for example cloud_cover in daily_variables, or precipitation_sum in hourly_variables, minutely_15_variables, or current_variables — caught before the request is sent.',
    recovery: 'Move each variable the message names to the field the message names, or drop it — hourly_variables, minutely_15_variables, and current_variables take the hourly Open-Meteo variable set, daily_variables the daily one, and the message lists the same-cadence alternatives when the endpoint publishes any.',
    retryable: false,
  },
  {
    reason: 'no_variables_requested',
    code: JsonRpcErrorCode.ValidationError,
    when: 'None of current_variables, hourly_variables, minutely_15_variables, or daily_variables named a variable — blank or whitespace-only entries do not count.',
    recovery: 'Provide at least one of current_variables (conditions right now), hourly_variables, minutely_15_variables, or daily_variables.',
    retryable: false,
  },
  {
    reason: 'invalid_timezone',
    code: JsonRpcErrorCode.ValidationError,
    when: 'timezone contained only whitespace, or upstream did not recognize the requested time zone.',
    recovery: 'Set timezone to "auto" or an exact IANA time-zone name such as "America/Los_Angeles", or omit it entirely to use the "auto" default.',
    retryable: false,
  },
  {
    reason: 'request_too_large',
    code: JsonRpcErrorCode.ValidationError,
    when: 'Open-Meteo refused the request as asking for too much data in one call.',
    recovery: 'Narrow the request and retry: fewer past_days / forecast_days, or fewer current_variables / hourly_variables / minutely_15_variables / daily_variables, or fewer models when several were requested. Every requested name is valid — the size of the request is what was rejected, so re-checking spelling will not help.',
    retryable: false,
  },
  {
    reason: 'forecast_window_conflict',
    code: JsonRpcErrorCode.ValidationError,
    when: 'A start_date or end_date was combined with forecast_days or a non-zero past_days value — caught before the request is sent.',
    recovery: 'Drop forecast_days and past_days to pull the date range, or drop start_date and end_date to pull the forecast window — the endpoint accepts one window per call, never both.',
    retryable: false,
  },
  {
    reason: 'date_range_incomplete',
    code: JsonRpcErrorCode.ValidationError,
    when: 'Only one of start_date / end_date was provided — a date range needs the pair together — caught before the request is sent.',
    recovery: 'Provide both start_date and end_date for a date range, or omit both and use forecast_days / past_days for the forecast window.',
    retryable: false,
  },
  {
    reason: 'date_order_invalid',
    code: JsonRpcErrorCode.ValidationError,
    when: 'The end_date value is earlier than the start_date value — caught before the request is sent.',
    recovery: 'Ensure end_date is on or after start_date.',
    retryable: false,
  },
  {
    reason: 'date_out_of_range',
    code: JsonRpcErrorCode.ValidationError,
    when: "Upstream rejected start_date or end_date as outside the window the endpoint serves — about 92 days back to 16 days ahead on the forecast endpoint, or from around January 2024 on the Previous Runs API when requesting lead-suffixed variables (e.g. temperature_2m_previous_day0 through temperature_2m_previous_day7); its message names that window.",
    recovery: 'Move start_date and end_date inside the window the message names and retry. For observed history before the forecast window, use openmeteo_get_historical (archive from 1940); for archived forecast runs past 92 days back, request lead-suffixed variables (e.g. temperature_2m_previous_day0 through temperature_2m_previous_day7) on hourly_variables or current_variables (Previous Runs archive starts around January 2024 for most models).',
    retryable: false,
  },
]
```

**Enrichment:**
```ts
enrichment: {
  notice: z.string().optional()
    .describe('Everything this response needs to say beyond the data, composed into one advisory: when minutely_15_variables was requested, that native 15-minute values are served only in North America, Central Europe, and France for about 2 days ahead and are hourly-interpolated elsewhere or further out, plus any snapped coordinate mismatch between the separate 15-minute and daily requests; when _previous_day0–_previous_day7 variables routed the call to Open-Meteo’s Previous Runs API, that each row’s timestamp is the valid time and _previous_dayN is the value predicted N days earlier, and which column holds a _previous_day0 variable; columns the endpoint returned with the unit "undefined" (a name it parsed but does not serve, or — on a model-suffixed column — a variable that model does not serve); requested models Open-Meteo left out for having no data at this coordinate, or the plain-named columns a multi-model request cannot attribute to one model; current values that are null under a real unit (no coverage at this location and time, lead-time limits on _previous_dayN columns, or a redirect to openmeteo_get_ensemble for ensemble-only mean models); recognized variables that came back null under a real unit, with the timestamps that do carry values — a variable null across the whole window is redirected to openmeteo_get_ensemble when an ensemble-only mean model was requested, attributed to the selected model that returned it empty when another selected model returned values for it, to forecast horizon / Previous Runs archive start (most models January 2024) / 0–7 day lead limits for unserved _previous_dayN columns, and otherwise to the location, the window, or the selected models; a selected model Open-Meteo lists as discontinued, with that date, when its nulls run past its last data — in place of those causes when its data ended before the window, and always for a null current value; evapotranspiration values withheld as null because Open-Meteo reads NCEP models’ latent heat flux (best_match’s included) with the wrong sign, with how many and what to read instead, or left in place with a condensation caveat on named NCEP models; the plane Open-Meteo filled in for a requested global_tilted_irradiance or global_tilted_irradiance_instant (a horizontal surface when tilt was omitted, a south-facing panel when tilt was set without azimuth); the dates the sun stays up or stays down, on which daily sunrise and sunset are both 00:00 at utc_offset_seconds rather than events, per model where models differ; the dates whose moonrise or moonset is null because that event did not happen in the 24 hours that row covers, from 00:00 at utc_offset_seconds, per model where models differ; the daily dates whose aggregates do not run midnight to midnight local time, because Open-Meteo bounds every daily row at utc_offset_seconds and those dates observe another offset; that every time is given at utc_offset_seconds when this server cannot resolve the echoed time zone, or when its time-zone data gives that zone another offset at the moment Open-Meteo answered; and, when staged on a canvas (on spill or explicit stage / canvas_id), the canvas and table holding the full row set plus the two dataframe tools that read it — plus, when a truncated staged preview skipped leading rows without model data, the first shown timestamp and skipped count — that the canvas_id supplied was unknown or expired, so the rows went to a new canvas without the old one’s tables; or, when an explicit inline stage could not run (DataCanvas disabled, or no hourly, 15-minute, or daily rows) or a spilled result had DataCanvas disabled, why nothing was staged and how to proceed.'),
}
```

The same `variable_wrong_cadence` contract entry and cadence-aware pre-call guard are declared on `openmeteo_get_historical`, `openmeteo_get_marine`, `openmeteo_get_ensemble`, and, for its monthly and weekly lists, `openmeteo_get_seasonal`. `invalid_timezone` goes wider still — the seven weather tools that take a `timezone` all declare it: an exact empty string `""` resolves to each tool's default (`"auto"` on forecast, historical, marine, air quality, and ensemble; `"GMT"` on flood and climate), while a whitespace-only string (`" "`, `"   "`, `"\t"`) is rejected before the call; a `timezone` holding a comma, which upstream reads as a list of zones, one per coordinate, is reported under the same reason, with a message asking for one zone. The `notice` enrichment is on every weather tool that takes variable names, so `openmeteo_get_air_quality`, `openmeteo_get_flood`, and `openmeteo_get_climate` carry it without a cadence guard. `openmeteo_get_seasonal` uses it for values that did not come back. See the design decisions below for which tools carry which half, why, and how the notice sources compose into one string.

Beyond those, each tool declares what its own window shape can get wrong. `openmeteo_get_forecast`, `openmeteo_get_marine`, and `openmeteo_get_air_quality` serve a forecast window or a date range and never both, so each adds `date_range_incomplete` (one end of the pair supplied), `forecast_window_conflict` (`forecast_days` or a non-zero `past_days` alongside a date range), and `date_order_invalid`, plus `date_out_of_range` for a date upstream rejects as outside what the endpoint accepts. `openmeteo_get_flood` declares the same three under `forecast_days_conflict`, plus `date_out_of_range` for its 1984-01-01 request floor and upstream's end-date ceiling; `openmeteo_get_climate` declares `date_order_invalid` and `date_out_of_range` for the 1950–2050 CMIP6 window. The order, completeness, and window-conflict checks run before the request goes out: upstream answers a reversed range with a bare `Bad Request` and a mixed window with a message about variable names, neither of which tells the caller which input to change. The `date_out_of_range` classification of forecast, marine, and air quality is upstream's, recognized by `isDateOutOfRangeReason()`, not a local check. A forecast date-range call that draws `request_too_large` is sent a recovery naming a shorter range in place of the declared forecast-window levers, since a range takes neither `forecast_days` nor `past_days`.

---

### `openmeteo_get_historical`

**Description:** Historical weather from the Open-Meteo archive (1940–present). Requires `start_date` and `end_date` (ISO 8601 date, e.g., "2024-07-01"). With `models` omitted the archive answers from Best Match (IFS HRES + ERA5 + ERA5-Land), so the source varies by date; set `models` to pin a reanalysis source, select archived forecast models (for forecast-only variables reanalysis lacks past 92 days, such as `cape`, `visibility`, `uv_index`, `precipitation_probability`, `lifted_index`, and `freezing_level_height`), or select satellite-measured solar radiation models (radiation variables only, 1983–present — routes automatically to Open-Meteo's Satellite Radiation API when requested alone or paired with `era5` alone). The ERA5 family lags about a week and IFS HRES does not, so for the last week request `models: ["ecmwf_ifs"]` or use `openmeteo_get_forecast` with `past_days` instead. The description lists all three documented groups from `model-catalog.ts`. Uses the same variable names as the forecast API for direct comparison. Large date ranges (multi-year hourly) produce thousands of records — these spill to DataCanvas for SQL querying. At least one of `hourly_variables` or `daily_variables` is required.

**Input schema:**
```ts
{
  latitude: z.number().min(-90).max(90)
    .describe('Latitude in decimal degrees. Use openmeteo_search_locations to resolve a place name to coordinates.'),
  longitude: z.number().min(-180).max(180)
    .describe('Longitude in decimal degrees.'),
  elevation: z.number().min(-500).max(9000).optional()
    .describe('Site elevation in meters above sea level (-500 to 9000, decimals allowed). Omitted, Open-Meteo uses the terrain DEM elevation at the coordinate; set 0 explicitly for sea level. Temperature follows the height (about 0.65 °C per 100 m), and dew point and surface pressure move with it. On most forecast, historical, and ensemble models, rain and snowfall are split again at the adjusted temperature, so a higher site can turn rain into snow while total precipitation stays the same. A fine-grid model can also answer from a neighboring cell whose height fits better, which can change any variable, wind and total precipitation included; cell_selection "nearest" keeps the cell fixed.'),
  start_date: CalendarDateSchema
    .describe('Start date (YYYY-MM-DD, e.g., "2024-07-01"). The reanalysis archive covers from 1940-01-01 (satellite radiation models from 1983-01-01, archived forecast models from their listed start months); how close to today it reaches depends on the model — the ERA5 family runs about a week behind, IFS HRES is current.'),
  end_date: CalendarDateSchema
    .describe('End date (YYYY-MM-DD, inclusive). Must be on or after start_date. For the last few days, either request models: ["ecmwf_ifs"] or use openmeteo_get_forecast with past_days.'),
  hourly_variables: nameList(50)
    .describe('Hourly archive variables (e.g., ["temperature_2m", "precipitation", "wind_speed_10m", "relative_humidity_2m", "cloud_cover", "soil_moisture_0_to_7cm"]). Hourly names only — a daily aggregate such as precipitation_sum or wind_speed_10m_max belongs in daily_variables and is rejected here. At least one of hourly_variables or daily_variables required.'),
  daily_variables: nameList(50)
    .describe('Daily summary variables (e.g., ["temperature_2m_max", "temperature_2m_min", "precipitation_sum", "wind_speed_10m_max"]). Daily names only — an hourly name such as cloud_cover or temperature_2m belongs in hourly_variables and is rejected here; for a daily summary of an hourly variable use its published aggregate (cloud_cover_max, cloud_cover_mean, cloud_cover_min). moonrise, moonset, and moon_phase are daily names too; moon_phase runs from 0 to 1, where 0 and 1 are the new moon, 0.25 first quarter, 0.5 full, and 0.75 last quarter. At least one of hourly_variables or daily_variables required.'),
  models: nameList(8)
    .describe(`Models to read from. Omit to use Open-Meteo's Best Match default, which blends IFS HRES, ERA5, and ERA5-Land — pin a model instead when a consistent source matters across the range. Reanalysis models: ${ARCHIVE_MODEL_LIST}. Archived forecast models (for forecast-only variables reanalysis lacks past 92 days, such as cape, visibility, uv_index, precipitation_probability, lifted_index, and freezing_level_height): ${ARCHIVED_FORECAST_MODEL_LIST}. Satellite radiation models (measured solar irradiance, radiation variables only, 1983–present — routed to Open-Meteo's Satellite Radiation API when requested alone or paired with era5 alone; mixing with other models stays on the archive host): ${SATELLITE_RADIATION_MODEL_LIST}. With 2+ models each variable column is suffixed with the model name. Regional models (cerra, ncep_hrrr_conus, dwd_icon_d2, and the satellite models outside their footprints) are rejected as a coverage gap when requested alone outside their domain, and dropped beside a covering model with a notice. A name outside these lists is sent upstream rather than rejected here.`),
  temperature_unit: z.enum(['celsius', 'fahrenheit']).default('celsius')
    .describe('Temperature unit. Default "celsius".'),
  wind_speed_unit: z.enum(['kmh', 'mph', 'ms', 'kn']).default('kmh')
    .describe('Wind speed unit. Default "kmh".'),
  precipitation_unit: z.enum(['mm', 'inch']).default('mm')
    .describe('Precipitation unit. Default "mm".'),
  cell_selection: z.enum(['land', 'sea', 'nearest']).optional()
    .describe('Which grid cell answers the coordinate. Omitted, Open-Meteo picks a land cell, so a point offshore reads conditions on shore. Set "sea" for a point on the water — wind for sailing, surf, or offshore wind — so a water cell answers; keep the default for a point on land, which "sea" moves onto the water. "nearest" takes the closest cell, land or water. The response latitude and longitude name the cell that answered.'),
  tilt: z.number().min(0).max(90).optional()
    .describe('Panel tilt in degrees from horizontal (0–90: 0 flat, 90 vertical), for global_tilted_irradiance and global_tilted_irradiance_instant. Omitted, Open-Meteo computes them for a horizontal surface, the same irradiance as shortwave_radiation and shortwave_radiation_instant, and the notice says so. No other variable reads it.'),
  azimuth: z.number().min(-180).max(180).optional()
    .describe('Panel azimuth in degrees (-180–180): 0 south, -90 east, 90 west, ±180 north. Applies to global_tilted_irradiance and global_tilted_irradiance_instant once tilt is above 0. Omitted with tilt set, Open-Meteo faces the panel south (0) and the notice says so; a panel in the Southern Hemisphere usually faces north (180). No other variable reads it.'),
  timezone: z.string().default('auto')
    .describe('IANA timezone or "auto". Default "auto".'),
  canvas_id: CanvasIdSchema.optional()
    .describe('DataCanvas token to stage this response onto. When supplied, stages the full hourly/daily rows onto that canvas at any size — both when a wide result spills (truncated: true) and when a smaller result fits inline (truncated: false), so multiple windows can be joined in SQL via openmeteo_dataframe_query. Omit to create a fresh canvas when a result spills or stage: true is set. An unknown or expired canvas_id gets a fresh canvas too, and the notice says so.'),
  stage: z.boolean().default(false)
    .describe('Stage the full hourly/daily rows on a DataCanvas even when the response fits inline (truncated: false), so you can query them with openmeteo_dataframe_query. Pass canvas_id alongside it to add a table to an existing canvas, or omit canvas_id to create a fresh one. Ignored when DataCanvas is disabled — the notice says so. Default false.'),
}
```

**Output schema:**
```ts
{
  latitude: z.number().describe('Latitude of the grid cell that answered, picked by cell_selection (a land cell when omitted)'),
  longitude: z.number().describe('Longitude of the grid cell that answered'),
  elevation: z.number().describe('Elevation used for downscaling (meters) — the requested elevation when provided, or the terrain elevation of the requested coordinate when omitted.'),
  timezone: z.string().describe('Resolved IANA timezone'),
  utc_offset_seconds: z.number().describe("UTC offset in seconds that Open-Meteo applied when it answered (the zone's offset at request time). It bounds the requested window and each daily row; every timestamp carries the offset of its own instant in its suffix, unless the notice says every time is given at this offset."),
  models: z.array(z.string()).optional()
    .describe('Archive models requested — echoes the models parameter. Absent when models was omitted, which means the data came from Open-Meteo Best Match (IFS HRES + ERA5 + ERA5-Land) and the source varies by date.'),
  date_range: z.object({
    start: z.string().describe('First timestamp of the returned rows (offset-suffixed ISO 8601) when hourly rows were returned, otherwise the first daily date (YYYY-MM-DD)'),
    end: z.string().describe('Last timestamp of the returned rows (offset-suffixed ISO 8601) when hourly rows were returned, otherwise the last daily date (YYYY-MM-DD)'),
  }).describe('Span of the returned rows: hourly timestamps when hourly rows were returned, daily dates otherwise'),
  record_count: z.number().describe('Total number of records (hourly + daily rows) — the full upstream total when truncated is true, not the combined length of the hourly and daily previews.'),
  hourly: z.array(z.record(z.string(), z.unknown())).optional()
    .describe('Per-hour records with "time" (ISO 8601 with the UTC offset that instant observes in timezone, e.g. "2024-03-10T03:00-07:00"; "+00:00" for GMT) + variable keys. Absent when only daily_variables were requested. When truncated, contains only a preview — query canvas_id for the full dataset when one is present.'),
  daily: z.array(z.record(z.string(), z.unknown())).optional()
    .describe('Per-day records with "time" (YYYY-MM-DD) + variable keys; sunrise, sunset, moonrise, and moonset carry the UTC offset their instant observes, like hourly "time", and a null moonrise or moonset means that event did not happen in the 24 hours that row covers. Absent when only hourly_variables were requested. When truncated, contains only a preview — query canvas_id for the full dataset when one is present.'),
  hourly_units: z.record(z.string(), z.string()).optional()
    .describe('Variable → unit string for hourly data (e.g., {"temperature_2m": "°C", "precipitation": "mm"}). Absent when no hourly_variables were requested.'),
  daily_units: z.record(z.string(), z.string()).optional()
    .describe('Variable → unit string for daily data. Absent when no daily_variables were requested.'),
  canvas_id: z.string().optional()
    .describe('DataCanvas token for the staged full dataset. Present when DataCanvas is enabled (CANVAS_PROVIDER_TYPE=duckdb) and either the response spilled (truncated: true) or staging was explicitly requested (stage: true or canvas_id) with rows to stage — absent otherwise. Pass to openmeteo_dataframe_describe to list the staged table and its columns, then to openmeteo_dataframe_query to run SQL against it.'),
  table_name: z.string().optional()
    .describe('DuckDB table name for the staged data — use as the FROM target in openmeteo_dataframe_query SQL; openmeteo_dataframe_describe lists its columns. Present only alongside canvas_id.'),
  truncated: z.boolean()
    .describe('True when the response was too large to return inline, so hourly and daily carry a bounded preview rather than the full set. With DataCanvas enabled the complete data is staged at canvas_id — every hourly and daily row, including any column the preview omits. With it disabled there is no canvas_id, and the omitted rows are reached only by narrowing the request.'),
}
```

**Errors:**
```ts
errors: [
  {
    reason: 'date_out_of_range',
    code: JsonRpcErrorCode.ValidationError,
    when: 'start_date predates the endpoint floor (1940-01-01 on the reanalysis archive, or 1983-01-01 when routed to Open-Meteo’s Satellite Radiation API), or end_date falls after the last day the endpoint accepts (about today, whatever models selects), which upstream rejects with a message naming that day.',
    recovery: 'Keep start_date on or after 1940-01-01 (or 1983-01-01 for satellite radiation models) and end_date on or before the last day the endpoint accepts — about today, and named in the message when end_date was the one rejected — then retry. For days after today, use openmeteo_get_forecast instead.',
    retryable: false,
  },
  {
    reason: 'date_order_invalid',
    code: JsonRpcErrorCode.ValidationError,
    when: 'The end_date value is earlier than the start_date value.',
    recovery: 'Ensure end_date is on or after start_date.',
    retryable: false,
  },
  {
    reason: 'no_variables_requested',
    code: JsonRpcErrorCode.ValidationError,
    when: 'Neither hourly_variables nor daily_variables named a variable — blank or whitespace-only entries do not count.',
    recovery: 'Provide at least one of hourly_variables or daily_variables.',
    retryable: false,
  },
  {
    reason: 'invalid_variable',
    code: JsonRpcErrorCode.ValidationError,
    when: 'An unknown variable name or unsupported historical model was requested.',
    recovery: `Check the variable name against Open-Meteo docs. Common hourly: temperature_2m, precipitation, wind_speed_10m, relative_humidity_2m, cloud_cover. Common daily: temperature_2m_max, temperature_2m_min, precipitation_sum. Documented models: ${HISTORICAL_MODEL_NAMES}. When the message names one model, correct that one and keep the rest of the models list; if another model in it is also unknown, the retry names it.`,
    retryable: false,
  },
  {
    reason: 'variable_wrong_cadence',
    code: JsonRpcErrorCode.ValidationError,
    when: 'A variable sat in the cadence field Open-Meteo does not serve it under — for example cloud_cover in daily_variables, or precipitation_sum in hourly_variables — caught before the request is sent.',
    recovery: 'Move each variable the message names to the field the message names, or drop it — hourly_variables and daily_variables take separate archive variable sets, and the message lists the same-cadence alternatives when the archive publishes any.',
    retryable: false,
  },
  {
    reason: 'invalid_timezone',
    code: JsonRpcErrorCode.ValidationError,
    when: 'timezone contained only whitespace, or upstream did not recognize the requested time zone.',
    recovery: 'Set timezone to "auto" or an exact IANA time-zone name such as "America/Los_Angeles", or omit it entirely to use the "auto" default.',
    retryable: false,
  },
  {
    reason: 'request_too_large',
    code: JsonRpcErrorCode.ValidationError,
    when: 'Open-Meteo refused the request as asking for too much data in one call.',
    recovery: 'Narrow the request and retry: a shorter start_date–end_date range, fewer hourly_variables / daily_variables, or fewer models. Every requested name is valid and the dates are in range — the size of the request is what was rejected.',
    retryable: false,
  },
]
```

**Enrichment:** same composed `notice` field as `openmeteo_get_forecast` — a mixed-model routing note when a satellite radiation model is paired with any model other than `era5` (staying on `archive-api` instead of `satellite-api`), satellite-owned `"undefined"`-unit columns pointing to reanalysis models (radiation variables only), and other `"undefined"`-unit columns pointing to archived forecast models in `models` past 92 days (and `openmeteo_get_air_quality` for historical `uv_index` from August 2022 under `auto`/`cams_global`) or to the marine/air-quality tools; plus coverage gaps, dropped models, discontinued forecast models, and NCEP `evapotranspiration` null-masking / condensation caveats when `models` names an NCEP model. When Best Match or `ecmwf_ifs` returns non-null weather values past Open-Meteo's response time (`response.answeredAt`, from the HTTP `Date` header) or for the in-progress or future local day (computed from `answeredAt` + `utc_offset_seconds`), `describeHistoricalForecastRows()` flags those forecast rows; it excludes the nine purely astronomical variables listed in `astronomical-columns.ts` (`daylight_duration`, `is_day`, `moon_phase`, `moonrise`, `moonset`, `sunrise`, `sunset`, `terrestrial_radiation`, `terrestrial_radiation_instant`, including model-suffixed forms) and `"undefined"`-unit columns, runs after `applyInstantOffsets` and `maskPrecipitationHours` (so zero-filled `precipitation_hours` on lag days are already null), and stays silent when `answeredAt` is absent. The notice also names the daily dates whose aggregates Open-Meteo bounded at `utc_offset_seconds` rather than at the offset those dates observe, says so when every time is at `utc_offset_seconds` because the echoed time zone cannot be resolved here or this server's time-zone data gives it another offset at the moment Open-Meteo answered, and carries the spill / explicit-staging / staged-preview-skip disclosure. On a date the sun stays up or stays down, daily `sunrise` and `sunset` are day boundaries rather than events, and the notice names those dates, per model where models differ. It also names the dates whose `moonrise` or `moonset` is null because that event did not happen in the row's 24 hours.

---

### `openmeteo_get_marine`

**Description:** Marine wave and ocean conditions for a coastal or ocean coordinate: wave height, wave period, wave direction, wind-wave height, swell height, sea-surface temperature. Forecast horizon up to 16 days with optional `past_days` (up to 92), or `start_date` and `end_date` together for an archive range back to at least 2022 — one window per call, and a range needs both ends. With `models` omitted the data is Open-Meteo's `best_match` blend, whose wave data runs about 9 days — later days come back null and the notice says where the data ends. Set `models` to reach further (`ncep_gfswave025` runs 16 days, `ecmwf_wam` about 15) or to compare wave models side by side; with 2+ models every hourly and daily key carries the model name as a suffix (`wave_height_ecmwf_wam`). Reshapes columnar response into per-timestamp records. Wide windows spill to DataCanvas. Best for open-ocean and coastal exposed points — sheltered water such as a sound or bay returns near-zero wave values, and a land point well inland returns null values, which the notice reports. A land point near the coast is answered from a nearby sea cell with real values and no notice, so check the response latitude and longitude is the water you meant. Common hourly variables: `wave_height`, `wave_direction`, `wave_period`, `wind_wave_height`, `wind_wave_direction`, `wind_wave_period`, `swell_wave_height`, `swell_wave_direction`, `swell_wave_period`. Common daily: `wave_height_max`, `wave_direction_dominant`, `wave_period_max`. Note: `ocean_current_velocity` is null for non-open-ocean coordinates. Set `current_variables` for conditions at this instant — Open-Meteo serves those from 15-minute model data, and the response carries a `current` object plus a `current_units` map, alongside either window. `length_unit` `"imperial"` returns heights in ft, `wind_speed_unit` sets the `ocean_current_velocity` unit, and `temperature_unit` the `sea_surface_temperature` unit — converted upstream, with every unit read from the `*_units` maps. At least one of `current_variables`, `hourly_variables`, or `daily_variables` is required.

**Input schema:**
```ts
{
  latitude: z.number().min(-90).max(90)
    .describe('Latitude of a coastal or ocean point. Use openmeteo_search_locations to resolve a place name. Sheltered water returns near-zero wave values; a land point well inland returns null values, which the notice reports, while one near the coast is answered from a nearby sea cell with no notice — check the response latitude and longitude is the water you meant.'),
  longitude: z.number().min(-180).max(180)
    .describe('Longitude in decimal degrees.'),
  current_variables: nameList(50)
    .describe('Marine variables to return for the current instant (e.g., ["wave_height", "wave_period", "wave_direction", "sea_surface_temperature"]). Uses Open-Meteo\'s 15-minute current-conditions data, so it answers "what are the waves right now?" without requesting an hourly series and picking a row. Takes the hourly variable names — a daily aggregate such as wave_height_max belongs in daily_variables and is rejected here. Combines with past_days or a start_date/end_date range; the current block is always the present instant. Takes at most one model. Satisfies the variable requirement on its own.'),
  hourly_variables: nameList(50)
    .describe('Hourly marine variables (e.g., ["wave_height", "wave_direction", "wave_period", "wind_wave_height", "swell_wave_height"]). Hourly names only — a daily aggregate such as wave_height_max or wave_direction_dominant belongs in daily_variables and is rejected here. At least one of current_variables, hourly_variables, or daily_variables is required.'),
  daily_variables: nameList(50)
    .describe('Daily marine summary variables (e.g., ["wave_height_max", "wave_direction_dominant", "wave_period_max"]). Daily names only — an hourly name such as wave_height belongs in hourly_variables and is rejected here; for a daily summary use its published aggregate (wave_height_max). moonrise, moonset, and moon_phase are daily names too; moon_phase runs from 0 to 1, where 0 and 1 are the new moon, 0.25 first quarter, 0.5 full, and 0.75 last quarter. At least one of current_variables, hourly_variables, or daily_variables is required.'),
  models: nameList(10)
    .describe(`Marine models to read from — to reach past the default blend's horizon of about 9 days, or to compare wave models side by side. Documented: ${MARINE_MODEL_LIST}. Omit to use Open-Meteo's best_match blend. With 2+ models every hourly and daily column and unit key is suffixed with the model name (wave_height_ecmwf_wam, and best_match's as wave_height_marine_best_match); one model keeps plain names. A regional model serves only its own domain: when every requested model misses the coordinate the call fails as coverage_gap, and when only some do, Open-Meteo drops those and the notice names them, or, when one model is left with unsuffixed columns, says the values cannot be attributed to a model. current_variables takes at most one model. Works with either window. A name outside this list is sent upstream rather than rejected here.`),
  forecast_days: z.number().int().min(1).max(16).optional()
    .describe("Forecast horizon in days (1–16). Omit for the upstream default of 7. The default blend's wave data runs about 9 days, so later days come back null and the notice says where the data ends — set models to a model that runs longer, such as ncep_gfswave025 (16 days). Mutually exclusive with start_date/end_date — omit it entirely when pulling an archive range."),
  past_days: z.number().int().min(0).max(92).default(0)
    .describe('Include this many days of past data before today (0–92). Use for recent history instead of a start_date/end_date range. Default 0. Must stay 0 when start_date/end_date are used.'),
  start_date: CalendarDateSchema.optional()
    .describe('Start date for the archive range (YYYY-MM-DD, e.g., "2024-07-01"). Real wave values go back to at least 2022. Requires end_date — the pair must be sent together, and neither combines with forecast_days or past_days.'),
  end_date: CalendarDateSchema.optional()
    .describe('End date for the archive range (YYYY-MM-DD, inclusive). Must be on or after start_date. Requires start_date — the pair must be sent together, and neither combines with forecast_days or past_days.'),
  length_unit: z.enum(['metric', 'imperial']).default('metric')
    .describe('Unit for wave, wind-wave, and swell heights and sea_level_height_msl: "metric" (m) or "imperial" (ft). Periods stay in seconds and directions in degrees. Default "metric".'),
  wind_speed_unit: z.enum(['kmh', 'mph', 'ms', 'kn']).default('kmh')
    .describe('Unit for ocean_current_velocity: "kmh" (km/h), "mph" (labelled "mp/h" in the units maps), "ms" (m/s), or "kn" (knots). Default "kmh".'),
  temperature_unit: z.enum(['celsius', 'fahrenheit']).default('celsius')
    .describe('Unit for sea_surface_temperature: "celsius" or "fahrenheit". Default "celsius".'),
  timezone: z.string().default('auto')
    .describe('IANA timezone or "auto". Default "auto".'),
  canvas_id: CanvasIdSchema.optional()
    .describe('DataCanvas token to stage this response onto. When supplied, stages the full hourly/daily rows onto that canvas at any size — both when a wide result spills (truncated: true) and when a smaller result fits inline (truncated: false), so multiple queries can be joined in SQL via openmeteo_dataframe_query. Omit to create a fresh canvas when a result spills or stage: true is set. An unknown or expired canvas_id gets a fresh canvas too, and the notice says so.'),
  stage: z.boolean().default(false)
    .describe('Stage the full hourly/daily rows on a DataCanvas even when the response fits inline (truncated: false), so you can query them with openmeteo_dataframe_query. Pass canvas_id alongside it to add a table to an existing canvas, or omit canvas_id to create a fresh one. Ignored when there are no hourly or daily rows (a current_variables-only call) or when DataCanvas is disabled — the notice says so. Default false.'),
}
```

**Output schema:**
```ts
{
  latitude: z.number().describe('Latitude of the grid cell that answered — with models set, on the grid of the first listed model that covers the coordinate'),
  longitude: z.number().describe('Longitude of the grid cell that answered (with models set, on the grid of the first listed model that covers the coordinate)'),
  timezone: z.string().describe('Resolved IANA timezone'),
  utc_offset_seconds: z.number().describe("UTC offset in seconds that Open-Meteo applied when it answered (the zone's offset at request time). It bounds the requested window and each daily row; every timestamp carries the offset of its own instant in its suffix, unless the notice says every time is given at this offset."),
  models: z.array(z.string()).optional()
    .describe("Marine models requested — echoes the models input. Absent when models was omitted, which means the data came from Open-Meteo's best_match blend."),
  record_count: z.number().describe('Total number of records (hourly + daily rows) — the full upstream total when truncated is true, not the combined length of the hourly and daily previews.'),
  current: z.object({
    time: z.string().describe('Timestamp of these values (ISO 8601 with the UTC offset that instant observes in the resolved timezone, e.g. "2026-11-29T14:15-08:00")'),
    interval: z.number().describe('Aggregation interval of the current block, in seconds (900 = 15 minutes on this endpoint) — metadata, not a requested variable. The marine variables are instantaneous, so each value is valid at current.time'),
  }).catchall(z.union([z.string(), z.number(), z.null()])).optional()
    .describe('Conditions at a single instant: one key per requested current variable alongside time and interval. Units are in the current_units map. Absent when current_variables was not requested.'),
  hourly: z.array(z.record(z.string(), z.unknown())).optional()
    .describe('Per-hour records with "time" (ISO 8601 with the UTC offset that instant observes in timezone, e.g. "2024-03-10T03:00-07:00"; "+00:00" for GMT) + one key per requested variable (e.g., wave_height, wave_direction, wave_period) — one key per variable per model, suffixed with the model name (wave_height_ecmwf_wam), when 2+ models were requested. Units are in the hourly_units map: heights follow length_unit, ocean_current_velocity follows wind_speed_unit, sea_surface_temperature follows temperature_unit. Absent when only daily_variables were requested. When truncated, contains only a preview — query canvas_id for the full dataset when one is present.'),
  daily: z.array(z.record(z.string(), z.unknown())).optional()
    .describe('Per-day summary records with "time" (YYYY-MM-DD) + variable keys (e.g., wave_height_max, wave_direction_dominant, wave_period_max) — per model, suffixed with the model name, when 2+ models were requested; sunrise, sunset, moonrise, and moonset carry the UTC offset their instant observes, like hourly "time", and a null moonrise or moonset means that event did not happen in the 24 hours that row covers. Units are in the daily_units map; heights follow length_unit. Absent when only hourly_variables were requested. When truncated, contains only a preview — query canvas_id for the full dataset when one is present.'),
  current_units: z.record(z.string(), z.string()).optional()
    .describe('Key → unit string for the current block, covering time and interval as well as each requested variable (e.g., {"interval": "seconds", "wave_height": "ft"}). Absent when no current_variables were requested.'),
  hourly_units: z.record(z.string(), z.string()).optional()
    .describe('Variable → unit string for hourly data, as Open-Meteo labels it (e.g., {"wave_height": "ft", "wave_period": "s"} under length_unit "imperial"), keyed by the same model-suffixed names as the records when 2+ models were requested. Absent when no hourly_variables were requested.'),
  daily_units: z.record(z.string(), z.string()).optional()
    .describe('Variable → unit string for daily data, model-suffixed like the records when 2+ models were requested. Absent when no daily_variables were requested.'),
  canvas_id: z.string().optional()
    .describe('DataCanvas token for the staged full dataset. Present when DataCanvas is enabled (CANVAS_PROVIDER_TYPE=duckdb) and either the response spilled (truncated: true) or staging was explicitly requested (stage: true or canvas_id) with hourly/daily rows to stage — absent otherwise. Pass to openmeteo_dataframe_describe to list the staged table and its columns, then to openmeteo_dataframe_query to run SQL against it.'),
  table_name: z.string().optional()
    .describe('DuckDB table name for the staged data — use as the FROM target in openmeteo_dataframe_query SQL; openmeteo_dataframe_describe lists its columns. Present only alongside canvas_id.'),
  truncated: z.boolean()
    .describe('True when the response was too large to return inline, so hourly and daily carry a bounded preview rather than the full set. With DataCanvas enabled the complete data is staged at canvas_id — every hourly and daily row, including any column the preview omits. With it disabled there is no canvas_id, and the omitted rows are reached only by narrowing the request.'),
}
```

**Errors:**
```ts
errors: [
  {
    reason: 'invalid_variable',
    code: JsonRpcErrorCode.ValidationError,
    when: 'An unknown marine variable name or marine model was requested.',
    recovery: `Check variable names against Open-Meteo marine docs. Common: wave_height, wave_direction, wave_period, wind_wave_height, swell_wave_height, wave_height_max. Documented models: ${MARINE_MODEL_NAMES}. When the message names one model, correct that one and keep the rest of the models list; if another model in it is also unknown, the retry names it.`,
    retryable: false,
  },
  {
    reason: 'current_multi_model',
    code: JsonRpcErrorCode.ValidationError,
    when: 'current_variables was combined with two or more models — Open-Meteo answers current conditions from a single model in one unsuffixed block, so the values could not be attributed — caught before the request is sent.',
    recovery: 'Send current_variables with at most one model, and compare models through hourly_variables or daily_variables, whose columns carry a per-model suffix.',
    retryable: false,
  },
  {
    reason: 'variable_wrong_cadence',
    code: JsonRpcErrorCode.ValidationError,
    when: 'A variable sat in a field Open-Meteo does not document it under — for example wave_height in daily_variables, or wave_height_max in hourly_variables or current_variables — caught before the request is sent.',
    recovery: 'Move each variable the message names to the field the message names, or drop it — hourly_variables and current_variables take the hourly marine variable set, daily_variables the daily one, and the message lists the same-cadence alternatives when the endpoint publishes any.',
    retryable: false,
  },
  {
    reason: 'no_variables_requested',
    code: JsonRpcErrorCode.ValidationError,
    when: 'None of current_variables, hourly_variables, or daily_variables named a variable — blank or whitespace-only entries do not count.',
    recovery: 'Provide at least one of current_variables (conditions right now), hourly_variables, or daily_variables.',
    retryable: false,
  },
  {
    reason: 'date_range_incomplete',
    code: JsonRpcErrorCode.ValidationError,
    when: 'Only one of start_date / end_date was provided — the marine archive requires the pair together.',
    recovery: 'Provide both start_date and end_date to pull an archive range, or omit both and use forecast_days / past_days for the forecast window.',
    retryable: false,
  },
  {
    reason: 'forecast_window_conflict',
    code: JsonRpcErrorCode.ValidationError,
    when: 'A start_date or end_date range was combined with forecast_days or a non-zero past_days value.',
    recovery: 'Drop forecast_days and past_days to pull the archive range, or drop start_date and end_date to pull the forecast window — the endpoint accepts one window per call, never both.',
    retryable: false,
  },
  {
    reason: 'date_order_invalid',
    code: JsonRpcErrorCode.ValidationError,
    when: 'The end_date value is earlier than the start_date value.',
    recovery: 'Ensure end_date is on or after start_date.',
    retryable: false,
  },
  {
    reason: 'date_out_of_range',
    code: JsonRpcErrorCode.ValidationError,
    when: 'Upstream rejected start_date or end_date as outside the range the marine endpoint accepts; its message names that range.',
    recovery: 'Move start_date and end_date inside the range the message names — from the first day the marine archive accepts to the last day of its forecast — and retry. Real wave values go back to at least 2022.',
    retryable: false,
  },
  {
    reason: 'invalid_timezone',
    code: JsonRpcErrorCode.ValidationError,
    when: 'timezone contained only whitespace, or upstream did not recognize the requested time zone.',
    recovery: 'Set timezone to "auto" or an exact IANA time-zone name such as "America/Los_Angeles", or omit it entirely to use the "auto" default.',
    retryable: false,
  },
  {
    reason: 'request_too_large',
    code: JsonRpcErrorCode.ValidationError,
    when: 'Open-Meteo refused the request as asking for too much data in one call.',
    recovery: `Narrow the request and retry: fewer past_days / forecast_days or a shorter start_date–end_date range, or fewer current_variables / hourly_variables / daily_variables, or fewer models when several were requested. Every requested name is valid — the size of the request is what was rejected, so re-checking spelling will not help.`,
    retryable: false,
  },
]
```

**Enrichment:** the composed `notice` — `"undefined"`-unit columns (on a call that sent `models`, the model that answered is the other cause), models Open-Meteo left out of a multi-model response, null `current` values under a real unit, coverage gaps (a point well inland returns nulls, and a forecast window past the model's horizon ends in nulls), the daily dates whose aggregates upstream bounded at `utc_offset_seconds` rather than at the offset they observe (or that every time is at `utc_offset_seconds` because the echoed time zone could not be resolved or this server's time-zone data gave it another offset when Open-Meteo answered), the dates the sun stays up or down, on which daily `sunrise` and `sunset` are day boundaries rather than events, the dates whose `moonrise` or `moonset` is null because that event did not happen in the row's 24 hours, and the spill disclosure on either branch.

---

### `openmeteo_get_air_quality`

**Description:** Modeled CAMS (Copernicus Atmosphere Monitoring Service) air quality: PM2.5, PM10, nitrogen dioxide, sulphur dioxide, ozone, carbon monoxide, dust, pollen, and European/US AQI indices. This is modeled grid data, not measured station readings — for measured data, use `openaq-mcp-server`. Forecast horizon up to 7 days with optional `past_days` (up to 92), or `start_date` and `end_date` together for an archive range; the `cams_global` archive begins in August 2022 (earlier dates return rows of nulls under `cams_global`), while `cams_europe` serves earlier European archive dates (e.g., `2021-07-01`) — one window per call, and a range needs both ends. Use `domains` (`"auto"`, `"cams_global"`, `"cams_europe"`) to select a specific CAMS domain (`cams_europe` outside Europe fails as `coverage_gap`). Wide windows spill to DataCanvas, and `stage: true` or an existing `canvas_id` stages smaller inline-sized results too. Common variables: `pm2_5`, `pm10`, `carbon_monoxide`, `nitrogen_dioxide`, `sulphur_dioxide`, `ozone`, `dust`, `european_aqi`, `us_aqi`, `alder_pollen`, `birch_pollen`, `grass_pollen`, `mugwort_pollen`, `olive_pollen`, `ragweed_pollen`. Pollen is modeled for Europe only (`cams_europe`), and only in pollen season — elsewhere or under `cams_global` the pollen values come back null, and the notice names them. Set `current_variables` for pollutant and AQI values at this instant — returned as a `current` object plus a `current_units` map, and enough on its own without `hourly_variables`; the block's `interval` field is its aggregation interval in seconds (3600 on this endpoint).

**Input schema:**
```ts
{
  latitude: z.number().min(-90).max(90)
    .describe('Latitude in decimal degrees. Use openmeteo_search_locations to resolve a place name.'),
  longitude: z.number().min(-180).max(180)
    .describe('Longitude in decimal degrees.'),
  current_variables: nameList(50)
    .describe('Air quality variables to return for the current instant (e.g., ["pm2_5", "pm10", "european_aqi", "us_aqi"]). Uses Open-Meteo\'s current-conditions data, so it answers "what is the AQI now?" without requesting an hourly series and picking a row; the returned interval is the block\'s aggregation interval, 3600 seconds on this endpoint. Satisfies the variable requirement on its own.'),
  hourly_variables: nameList(50)
    .describe('Hourly air quality variables (e.g., ["pm2_5", "pm10", "ozone", "nitrogen_dioxide", "european_aqi", "us_aqi"]). At least one of current_variables or hourly_variables is required.'),
  forecast_days: z.number().int().min(1).max(7).optional()
    .describe('Forecast horizon in days (1–7). Omit for the upstream default of 5. Mutually exclusive with start_date/end_date — omit it entirely when pulling an archive range.'),
  past_days: z.number().int().min(0).max(92).default(0)
    .describe('Include this many days of past data before today (0–92). Use for recent history instead of a start_date/end_date range. Default 0. Must stay 0 when start_date/end_date are used.'),
  start_date: CalendarDateSchema.optional()
    .describe('Start date for the archive range (YYYY-MM-DD, e.g., "2024-07-01"). The cams_global archive begins in August 2022 (earlier dates return rows of nulls under cams_global), while cams_europe serves earlier European archive dates (e.g., 2021-07-01); us_aqi starts a day later than the cams_global pollutant series (european_aqi starts with it). Requires end_date — the pair must be sent together, and neither combines with forecast_days or past_days.'),
  end_date: CalendarDateSchema.optional()
    .describe('End date for the archive range (YYYY-MM-DD, inclusive). Must be on or after start_date. Requires start_date — the pair must be sent together, and neither combines with forecast_days or past_days.'),
  domains: z.enum(['auto', 'cams_global', 'cams_europe']).optional()
    .describe('CAMS domain to read from: "auto" (Open-Meteo selects cams_europe inside Europe and cams_global elsewhere), "cams_global" (global grid, archive from August 2022, no pollen), or "cams_europe" (European grid, includes pollen and earlier European archive dates such as 2021-07-01, fails as coverage_gap outside Europe). Omit for upstream\'s default domain selection; set "cams_global" to compare European and non-European locations on the same product.'),
  timezone: z.string().default('auto')
    .describe('IANA timezone or "auto". Default "auto".'),
  canvas_id: CanvasIdSchema.optional()
    .describe('DataCanvas token to stage this response onto. When supplied, stages the full hourly rows onto that canvas at any size — both when a wide result spills (truncated: true) and when a smaller result fits inline (truncated: false), so multiple queries can be joined in SQL via openmeteo_dataframe_query. Omit to create a fresh canvas when a result spills or stage: true is set. An unknown or expired canvas_id gets a fresh canvas too, and the notice says so.'),
  stage: z.boolean().default(false)
    .describe('Stage the full hourly rows on a DataCanvas even when the response fits inline (truncated: false), so you can query them with openmeteo_dataframe_query. Pass canvas_id alongside it to add a table to an existing canvas, or omit canvas_id to create a fresh one. Ignored when there are no hourly rows (a current_variables-only call) or when DataCanvas is disabled — the notice says so. Default false.'),
}
```

**Output schema:**
```ts
{
  latitude: z.number().describe('Snapped latitude'),
  longitude: z.number().describe('Snapped longitude'),
  timezone: z.string().describe('Resolved IANA timezone'),
  utc_offset_seconds: z.number().describe("UTC offset in seconds that Open-Meteo applied when it answered (the zone's offset at request time). It bounds the requested window; every timestamp carries the offset of its own instant in its suffix, unless the notice says every time is given at this offset."),
  record_count: z.number().describe('Total number of hourly records — the full upstream total when truncated is true, not the length of the hourly preview.'),
  current: z.object({
    time: z.string().describe('Timestamp of these values (ISO 8601 with the UTC offset that instant observes in the resolved timezone, e.g. "2026-11-29T14:00-08:00")'),
    interval: z.number().describe('Aggregation interval of the current block, in seconds (3600 on this endpoint) — metadata, not a requested variable. Pollutant concentrations are instantaneous at current.time; the AQI indices are computed over their own averaging windows, not over interval'),
  }).catchall(z.union([z.string(), z.number(), z.null()])).optional()
    .describe('Pollutant and index values at a single instant: one key per requested current variable alongside time and interval. Units are in the current_units map. Absent when current_variables was not requested.'),
  hourly: z.array(z.record(z.string(), z.unknown())).optional()
    .describe('Per-hour records with "time" (ISO 8601 with the UTC offset that instant observes in timezone, e.g. "2024-03-10T03:00-07:00"; "+00:00" for GMT) + one key per requested variable. Units: pm2_5/pm10/dust in μg/m³, carbon_monoxide in μg/m³, nitrogen_dioxide/sulphur_dioxide/ozone in μg/m³, european_aqi/us_aqi as index values. When truncated, contains only a preview — query canvas_id for the full dataset when one is present.'),
  current_units: z.record(z.string(), z.string()).optional()
    .describe('Key → unit string for the current block, covering time and interval as well as each requested variable (e.g., {"interval": "seconds", "pm2_5": "μg/m³"}). Absent when no current_variables were requested.'),
  hourly_units: z.record(z.string(), z.string()).optional()
    .describe('Variable → unit string for hourly data (e.g., {"pm2_5": "μg/m³", "european_aqi": "EAQI"}).'),
  data_source: z.literal('CAMS')
    .describe('Data source identifier — this is modeled CAMS data, forecast or archive, not measured station data.'),
  domains: z.enum(['auto', 'cams_global', 'cams_europe']).optional()
    .describe('CAMS domain requested — echoes the domains parameter when supplied. Absent when domains was omitted; "auto" does not identify which underlying domain supplied the values.'),
  canvas_id: z.string().optional()
    .describe('DataCanvas token for the staged full dataset. Present when DataCanvas is enabled (CANVAS_PROVIDER_TYPE=duckdb) and either the response spilled (truncated: true) or staging was explicitly requested (stage: true or canvas_id) with hourly rows to stage — absent otherwise. Pass to openmeteo_dataframe_describe to list the staged table and its columns, then to openmeteo_dataframe_query to run SQL against it.'),
  table_name: z.string().optional()
    .describe('DuckDB table name for the staged data — use as the FROM target in openmeteo_dataframe_query SQL; openmeteo_dataframe_describe lists its columns. Present only alongside canvas_id.'),
  truncated: z.boolean()
    .describe('True when the response was too large to return inline, so hourly carries a bounded preview rather than the full set. With DataCanvas enabled the complete data is staged at canvas_id. With it disabled there is no canvas_id, and the omitted rows are reached only by narrowing the request.'),
}
```

**Errors:**
```ts
errors: [
  {
    reason: 'invalid_variable',
    code: JsonRpcErrorCode.ValidationError,
    when: 'An unknown air quality variable name was requested.',
    recovery: 'Check variable names. Common: pm2_5, pm10, ozone, nitrogen_dioxide, sulphur_dioxide, carbon_monoxide, european_aqi, us_aqi.',
    retryable: false,
  },
  {
    reason: 'no_variables_requested',
    code: JsonRpcErrorCode.ValidationError,
    when: 'Neither current_variables nor hourly_variables named a variable — blank or whitespace-only entries do not count.',
    recovery: 'Provide at least one air quality variable in current_variables (values right now) or hourly_variables (a time series).',
    retryable: false,
  },
  {
    reason: 'date_range_incomplete',
    code: JsonRpcErrorCode.ValidationError,
    when: 'Only one of start_date / end_date was provided — the CAMS archive requires the pair together.',
    recovery: 'Provide both start_date and end_date to pull an archive range, or omit both and use forecast_days / past_days for the forecast window.',
    retryable: false,
  },
  {
    reason: 'forecast_window_conflict',
    code: JsonRpcErrorCode.ValidationError,
    when: 'A start_date or end_date range was combined with forecast_days or a non-zero past_days value.',
    recovery: 'Drop forecast_days and past_days to pull the archive range, or drop start_date and end_date to pull the forecast window — the endpoint accepts one window per call, never both.',
    retryable: false,
  },
  {
    reason: 'date_order_invalid',
    code: JsonRpcErrorCode.ValidationError,
    when: 'The end_date value is earlier than the start_date value.',
    recovery: 'Ensure end_date is on or after start_date.',
    retryable: false,
  },
  {
    reason: 'date_out_of_range',
    code: JsonRpcErrorCode.ValidationError,
    when: 'Upstream rejected start_date or end_date as outside the range the air-quality endpoint accepts; its message names that range.',
    recovery: 'Move start_date and end_date inside the range the message names — from the first day the endpoint accepts to the last day of its forecast — and retry. The cams_global archive begins in August 2022 (earlier days return rows of nulls under cams_global), while cams_europe serves earlier European dates (e.g., 2021-07-01).',
    retryable: false,
  },
  {
    reason: 'invalid_timezone',
    code: JsonRpcErrorCode.ValidationError,
    when: 'timezone contained only whitespace, or upstream did not recognize the requested time zone.',
    recovery: 'Set timezone to "auto" or an exact IANA time-zone name such as "America/Los_Angeles", or omit it entirely to use the "auto" default.',
    retryable: false,
  },
  {
    reason: 'request_too_large',
    code: JsonRpcErrorCode.ValidationError,
    when: 'Open-Meteo refused the request as asking for too much data in one call.',
    recovery: 'Narrow the request and retry: fewer past_days / forecast_days or a shorter start_date–end_date range, or fewer current_variables / hourly_variables. Every requested name is valid — the size of the request is what was rejected, so re-checking spelling will not help.',
    retryable: false,
  },
]
```

**Enrichment:** the composed `notice` — `"undefined"`-unit columns, pollen variables returning null under `domains: "cams_global"` (noting pollen is available only from `cams_europe`), other null `current` values under a real unit (pollen outside Europe), coverage gaps against the CAMS window, a note that every time is at `utc_offset_seconds` when the echoed time zone cannot be resolved or this server's time-zone data gives it another offset at the moment Open-Meteo answered, and the spill / explicit-staging / staged-preview-skip disclosure.

---

### `openmeteo_get_elevation`

**Description:** Terrain elevation from the Copernicus Digital Elevation Model (~90m resolution) for one or more coordinate pairs. Accepts up to 1,000 pairs and samples the first 100 in one upstream request; when more were submitted, unprocessed_count says how many remain and next_offset is where to resume — resubmit latitudes.slice(next_offset) and longitudes.slice(next_offset) of the arrays just sent, until next_offset is null. Open-Meteo counts each sampled pair as one call against its per-IP limit of 600 a minute, so a seventh full slice inside one minute comes back rate_limited — space later slices about a minute apart. Useful for geographic context, elevation-adjusted weather interpretation, or route planning. A point the DEM has no value for (latitude 90) returns elevation_m null; the other points in the call are unaffected.

With `OPEN_METEO_API_KEY` set, the sentence on the per-IP limit says instead that each pair counts against the plan's monthly allowance, which every session shares.

**Input schema:**
```ts
{
  latitudes: z.array(z.number().min(-90).max(90)).min(1).max(1000)
    .describe('Array of latitudes in decimal degrees (up to 1,000; the first 100 are sampled per call). Must be same length as longitudes.'),
  longitudes: z.array(z.number().min(-180).max(180)).min(1).max(1000)
    .describe('Array of longitudes in decimal degrees (up to 1,000; the first 100 are sampled per call). Must be same length as latitudes.'),
}
```

**Output schema:**
```ts
{
  elevations: z.array(z.object({
    latitude: z.number().describe('Input latitude'),
    longitude: z.number().describe('Input longitude'),
    elevation_m: z.number().nullable()
      .describe('Terrain elevation in meters above sea level; null when the DEM has no value for this point'),
  }).describe('Elevation for a single coordinate pair'))
    .describe('Elevation values for the sampled pairs (the first 100), in input order'),
  unprocessed_count: z.number()
    .describe('Submitted pairs that were not sampled in this call; 0 when 100 or fewer were submitted'),
  next_offset: z.number().nullable()
    .describe('Index to resume from: resubmit latitudes.slice(next_offset) and longitudes.slice(next_offset) of the arrays sent in this call. null when every submitted pair was sampled.'),
}
```

**Enrichment:** `notice`, present only when more than 100 pairs were submitted — names the sampled and remaining counts and the slice to resubmit.

**Errors:**
```ts
errors: [
  {
    reason: 'coordinate_count_mismatch',
    code: JsonRpcErrorCode.ValidationError,
    when: 'The latitudes and longitudes arrays have different lengths.',
    recovery: 'Provide equal-length latitude and longitude arrays.',
    retryable: false,
  },
  {
    reason: 'input_rejected',
    code: JsonRpcErrorCode.ValidationError,
    when: 'Open-Meteo answered HTTP 400 with its error envelope, rejecting a coordinate this call sent.',
    recovery: "The message quotes Open-Meteo's reason when it gave one. Correct the latitudes or longitudes it points to and call again; the same coordinates are rejected the same way.",
    retryable: false,
    thrownBy: 'service',
  },
]
```

---

### `openmeteo_get_seasonal`

**Description:** Get a monthly and weekly weather outlook for any coordinate as departures from normal: this month and the next six (ECMWF SEAS5), and this week and the next five or six (ECMWF EC46). Answers "will January be colder than normal here?" and "is this spring likely to be wet?". Read the _anomaly variables, and in weekly_variables the probabilities such as temperature_2m_anomaly_gt0 (percent chance of a warmer-than-normal week), rather than a single _mean: normal is the model's own climatology, the values are not bias-corrected, and each describes an area about 36 km across. Every value is a forecast, including those for the month and week already under way. For particular days or hours, or the odds of crossing a threshold on one of them, within about a month, use openmeteo_get_ensemble; for a year up to 2050, use openmeteo_get_climate, which returns projections rather than forecasts.

**Input schema:**
```ts
{
  latitude: z.number().min(-90).max(90)
    .describe('Latitude in decimal degrees. Use openmeteo_search_locations to resolve a place name to coordinates.'),
  longitude: z.number().min(-180).max(180)
    .describe('Longitude in decimal degrees.'),
  monthly_variables: nameList()
    .describe('Variables for this month and the next six (e.g., ["temperature_2m_anomaly", "precipitation_anomaly"]). An _anomaly is the difference from normal; a _mean is the value itself. Also served: temperature_max24h_2m_anomaly and temperature_min24h_2m_anomaly (daytime highs and overnight lows), snowfall_anomaly, sunshine_duration_anomaly, wind_speed_10m_anomaly, soil_moisture_0_to_7cm_anomaly, and, on open water only, sea_surface_temperature_anomaly. Name at least one variable here or in weekly_variables.'),
  weekly_variables: nameList()
    .describe('Variables for this week and the next five or six (e.g., ["temperature_2m_anomaly", "temperature_2m_anomaly_gt0", "precipitation_anomaly_gt0"]). Only this list serves probabilities, in percent: temperature_2m_anomaly_gt0, _gt1, and _gt2 (more than 0, 1, or 2 K above normal), temperature_2m_anomaly_ltm1 and _ltm2 (more than 1 or 2 K below normal), and precipitation_anomaly_gt0, _gt10, and _gt20 (more than 0, 10, or 20 mm above normal for the week). temperature_2m_efi and precipitation_efi rate how unusual the week is, from -1 (much colder or drier than normal) to 1 (much warmer or wetter). sea_surface_temperature_anomaly is served on open water only.'),
  temperature_unit: z.enum(['celsius', 'fahrenheit']).default('celsius')
    .describe('Unit of the temperature _mean variables. Default "celsius". Temperature anomalies are in K either way: multiply by 1.8 for a difference in °F.'),
  wind_speed_unit: z.enum(['kmh', 'mph', 'ms', 'kn']).default('kmh')
    .describe('Unit of wind speeds and wind components. Default "kmh".'),
  precipitation_unit: z.enum(['mm', 'inch']).default('mm')
    .describe('Unit of precipitation and other water amounts; snowfall and snow depth follow it (cm and m, or inch and ft). Default "mm". The thresholds in names such as precipitation_anomaly_gt10 stay in mm.'),
}
```

`monthly` and `weekly`, Open-Meteo's own parameter names, are accepted as aliases of the two lists.

**Output schema:**
```ts
{
  latitude: z.number().describe('Center latitude of the model grid cell that answered. Cells are about 36 km across, so it can differ from the requested latitude.'),
  longitude: z.number().describe('Center longitude of the model grid cell that answered, like latitude.'),
  elevation: z.number().describe('Terrain elevation of the requested point in meters. Temperature _mean values are adjusted to it; anomalies are not.'),
  monthly: z.array(z.record(z.string(), z.unknown())).optional()
    .describe('One record per month: "time" (YYYY-MM-DD in GMT, the first day of the month) and one key per requested variable. Starts with the current month, which is already under way but still a forecast, not an observation. Months for which every requested variable is null, such as those past the forecast, are left out. A _mean of precipitation, showers, snowfall, runoff, evapotranspiration, sunshine, radiation, or a heat flux is the total for the month. Evapotranspiration and heat fluxes are negative when they leave the surface, so a negative evapotranspiration_anomaly means more evaporation than normal. Absent when monthly_variables named nothing.'),
  monthly_units: z.record(z.string(), z.string()).optional()
    .describe('Column → unit string for the monthly records (e.g., {"temperature_2m_mean": "°C", "temperature_2m_anomaly": "K"}).'),
  weekly: z.array(z.record(z.string(), z.unknown())).optional()
    .describe('One record per week: "time" (YYYY-MM-DD in GMT, the Monday that starts the week) and one key per requested variable. Starts with the current week, which is already under way but still a forecast, not an observation. Weeks for which every requested variable is null, such as those past the forecast, are left out. A _mean of precipitation, showers, snowfall, or sunshine is the total for the week. wind_speed_10m_mean and wind_speed_100m_mean are the speed of the mean wind vector, which is below the average wind speed when the direction varies. Absent when weekly_variables named nothing.'),
  weekly_units: z.record(z.string(), z.string()).optional()
    .describe('Column → unit string for the weekly records. An empty string marks a dimensionless index (temperature_2m_efi, precipitation_efi, and the _sot variables).'),
}
```

**Errors:**
```ts
errors: [
  {
    reason: 'no_variables_requested',
    code: JsonRpcErrorCode.ValidationError,
    when: 'Neither monthly_variables nor weekly_variables named a variable — omitted, empty, or holding only blank or whitespace-only entries.',
    recovery: 'Provide monthly_variables, weekly_variables, or both, with at least one variable (e.g., ["temperature_2m_anomaly", "precipitation_anomaly"]).',
    retryable: false,
  },
  {
    reason: 'variable_mislabeled',
    code: JsonRpcErrorCode.ValidationError,
    when: 'A requested variable holds values that contradict its name — sea_surface_temperature_mean (kelvin labeled as °C), wind_speed_10m_anomaly in weekly_variables, or wind_speed_100m_anomaly, wind_direction_10m_anomaly, or wind_direction_100m_anomaly (the anomaly vector rather than a change in speed or direction) — caught before the request is sent.',
    recovery: 'Replace each variable the message refuses with the ones it names, in the list it names.',
    retryable: false,
  },
  {
    reason: 'variable_wrong_cadence',
    code: JsonRpcErrorCode.ValidationError,
    when: 'A variable sat in the list Open-Meteo does not serve it in — for example temperature_2m_efi in monthly_variables, or wind_gusts_10m_anomaly in weekly_variables — caught before the request is sent.',
    recovery: 'Move each variable the message names to the field the message names, or drop it — monthly_variables and weekly_variables take separate variable sets, and the message lists the alternatives in the same list when Open-Meteo publishes any.',
    retryable: false,
  },
  {
    reason: 'invalid_variable',
    code: JsonRpcErrorCode.ValidationError,
    when: 'Open-Meteo did not recognize a requested variable name, or a list held only commas and whitespace.',
    recovery: 'Check names against the Open-Meteo Seasonal Forecast API docs. Served in both lists: temperature_2m_anomaly, temperature_2m_mean, precipitation_anomaly, precipitation_mean, snowfall_anomaly, sunshine_duration_anomaly; weekly only: temperature_2m_anomaly_gt0, precipitation_anomaly_gt0. Hourly and daily names such as temperature_2m_max are not served here. When the message names one variable, correct that one and keep the rest; if another is also unknown, the retry names it.',
    retryable: false,
  },
]
```

**Enrichment:** `notice` — the requested variables that returned no value in a list, and, when `sea_surface_temperature_anomaly` has none, whether the point reads as land and that it has to be on open water. Rows where every requested value is null are dropped, so a list with no values returns an empty array and the notice names its variables.

---

## Implementation Order

1. **Config and server setup** — `src/config/server-config.ts` with base URL overrides (all optional); update `createApp()` instructions with geocode-before-forecast guidance and a note on the archive's lag (its ERA5 components; IFS HRES has none).
2. **OpenMeteoService** — HTTP client wrapping all six endpoints; columnar-to-records reshape helper; retry with 2 attempts, 500ms delay; error envelope detection.
3. **`openmeteo_search_locations`** — no reshape needed; guard `results ?? []`; `no_results` error contract.
4. **`openmeteo_get_elevation`** — simplest tool; validates array length parity; zips input coords with response array.
5. **`openmeteo_get_forecast`** — reshape helper for hourly + daily; `no_variables_requested` guard; rich `format()` output; DataCanvas spillover for wide `past_days` windows.
6. **`openmeteo_get_historical`** — same reshape; date validation; DataCanvas spillover for large ranges.
7. **`openmeteo_get_marine`** — same reshape; note ocean_current_velocity nullability; window guards and DataCanvas spillover.
8. **`openmeteo_get_air_quality`** — same reshape; surface `data_source: 'CAMS'` in output; window guards and DataCanvas spillover.

Each tool is independently testable. The reshape helper is the only shared internal logic.

---

## Design Decisions

**Single service, one method per endpoint.** All Open-Meteo endpoints share zero-auth, the same error envelope, and the same columnar response shape. Splitting into endpoint-specific services adds file count with no API seam — one `OpenMeteoService` covering all eleven Open-Meteo hosts (ten endpoint methods plus multi-location `getFloodCells` for `compare_cells`) is the right granularity.

**Handler-side reshape, not service-side.** The reshape from columnar arrays to per-timestamp records is in tool handlers (not the service). The service returns the raw API response; the tool reshapes it. This keeps the service return types exact mirrors of the API (easier to audit against upstream) and makes the reshape logic visible at the layer that designs the output schema.

**Shared reshape helper.** While reshape logic stays in handlers, the mechanical zip of `time[]` + `variable[][]` into `Record<string, unknown>[]` is identical across forecast, historical, marine, and air quality. A single `reshapeColumnar(hourlyData, hourlyUnits)` helper in a shared utils file avoids duplication without abstracting the handler logic.

**`past_days` on forecast vs. historical.** The lag of the archive's ERA5 components is variable (a probe on 2026-05-30 found data through 2026-05-29, about a day; on 2026-10-28 `era5` and `era5_land` ended at 2026-10-21, about a week). Rather than promise a fixed lag, the docs say "about a week." The tool descriptions direct agents to use `past_days` on forecast for "recent history" to sidestep the ambiguity entirely.

**No resources.** Weather time-series has no stable URI — it changes by the hour, is keyed by coordinates + variables + timezone, and doesn't map to addressable entities. Resources add no value here.

**DataCanvas for every tool with an unbounded response — spill and explicit staging.** Seven qualify: multi-year hourly archive pulls reach tens of thousands of rows; ensemble and climate fan a variable out into one column per member or per model, so a payload grows by width as well as by length; a flood range runs daily from 1984-01-01 (values from 1997-01-01), ~15.5k rows (~285 KB) from 1984-01-01 to the present; and forecast accepts `past_days: 92` alongside `forecast_days: 16`, a 108-day window that reaches the same class as the archive tool it defers to for recent history. Marine and air quality joined once they exposed `past_days` and a date range — 2,232 hourly rows at `past_days: 92` on both, and even the forecast-only window already reached ~135 KB (air quality, 20 variables × 7 days) and ~111 KB (marine, 12 variables × 7 days) inline with no retrieval path. Each of the seven gets optional `canvas_id` and `stage` (default `false`) inputs plus `truncated`/`record_count`/`canvas_id`/`table_name` output. Oversized results spill automatically (`truncated: true`), and smaller inline-sized results also stage when the caller passes `stage: true` or an existing `canvas_id` (`stageInlineIfRequested()` in `spill-utils.ts`, returning all rows with `truncated: false` alongside `canvas_id` and `table_name`). An unknown or expired explicit `canvas_id` stages on a fresh canvas with a `notice` naming the lost one, on both the spill and inline paths (`stageOnCanvas()`): Open-Meteo has already answered, and repeating the call with the same arguments would lose the canvas again, so the caller loses only the tables that were on it. Three non-fatal inline staging conditions leave all rows returned inline (`truncated: false`, no `canvas_id`/`table_name`) and compose a `notice`: empty time-series rows (such as a `current_variables`-only call), DataCanvas disabled (`CANVAS_PROVIDER_TYPE=none`), or a lost `canvas_id` while the canvas limit leaves no room for a fresh one. A result too large to inline has nowhere to go in that last case and fails as `canvas_capacity_exhausted`, raised again with the lost ID in its message because the framework's own hint is to pass an ID already held. Every other error propagates.

**A canvas can go before its `expires_at`, and the text that names an expiry says so.** Over HTTP without authentication every caller shares one pool, so the framework gives a new canvas the slot of the one idle longest, once that has gone 10 minutes unused; stdio and authenticated servers refuse the new one instead. The `openmeteo_dataframe_describe` `expires_at` description, the `canvas_not_found` contracts, and the capacity recovery all name the 10 minutes. `canvas_not_found`, `missing_table`, `system_catalog_access`, and `invalid_sql` reach the caller as the framework throws them: the dataframe tools declare each with `thrownBy: 'service'`, and the declared `recovery`, which names this server's tools, replaces the framework's default (its `invalid_sql` one describes a table by name, which `openmeteo_dataframe_describe` does not take). The cast hint an `invalid_sql` can carry is the framework's own and stays.

**An exceeded budget bounds the response whether or not a canvas exists.** With `CANVAS_PROVIDER_TYPE=none` (the `.mcpb` bundle's setting, since it ships without the DuckDB native), `getCanvas()` returns undefined. Gating the whole size check behind a canvas would let an over-budget result fall through to an unbounded inline return carrying `truncated: false` — the field a client reads to decide whether anything is missing — so `boundedPreview()` in `spill-utils.ts` truncates against the same row budget with no canvas behind it, and `format()` says why there is no `canvas_id` and how to reach the rest (enable `CANVAS_PROVIDER_TYPE=duckdb`, or narrow the request). `record_count` keeps reporting the full upstream total on that path, not the preview length, so the caller can tell how much is missing. Rejecting wide inputs was the alternative and is worse: those ranges are valid, and a caller who wants the whole set should still be able to get it by enabling canvas.

**DataCanvas is on by default.** The framework defaults `CANVAS_PROVIDER_TYPE` to `none`, so `src/index.ts` sets it to `duckdb` before `createApp()` when the variable is unset or empty (after `parseConfig()` has loaded any `.env`, so an explicit value wins). Wide pulls are this server's common case, and without a canvas the rows past the preview are unreachable. `none` stays an operator opt-out, and the `.mcpb` bundle fixes it to `none` because it ships without the DuckDB native.

**The ceiling bounds the whole response, not its rows, and it bounds both surfaces separately.** `INLINE_CHARS` (80,000, in `spill-utils.ts`) is the limit on the serialized `structuredContent` and, separately, on the rendered `content[0].text` — not on the row arrays inside them. Measuring rows alone let an honestly-truncated result overshoot on both: a 16-day `ncep_gefs025` pull whose preview rows fit comfortably still served 85,058 characters of `structuredContent` and 87,695 of `content[0].text`, because its 94 hourly and 63 daily member-suffixed unit entries were never charged against anything. `inlineBudget()` does the accounting before any row is measured — it subtracts a scaffold reserve (the scalar fields, the composed `notice`, and `format()`'s own header, spill notice, section headings and footer) and the serialized cost of the unit maps, and hands back what is left as the row budget. The reserve is 3,500 characters (`RESPONSE_SCAFFOLD_CHARS`), or 2,500 plus the notice's own length when that is more, so every handler calls it once the notice is composed. A notice grows with the models and dates it names: six ensemble models over 127 days draw about 6,500 characters. Reserving that much on every call was rejected, because it would take the same rows from a response with nothing to say. The two halves are computed together in one call so a row budget can never promise room the maps then take.

Rows are charged in a currency that covers both surfaces: a record costs its `JSON.stringify` length, plus one character per field, plus one for the separator. The separator is the row-boundary byte a per-row sum never counted, and the whole of the second reported overshoot — a 108-day six-variable forecast landed at ~101% of the budget on a 550-row preview from that byte alone. The per-field character covers `format()`, which spends `k: v` and ` | ` where JSON spends `"k":v` and `,`; charging it for every field (including the timestamp `format()` promotes to a label) is a bound rather than an exact figure, and errs by seven characters per row in the response's favour. Measured after: the ensemble case serves 74,219 / 76,286 with its unit map intact, and the forecast case 73,395 / 73,484.

Because that measure is stricter than `spillover()`'s own — which knows only JSON length — the two can disagree on a set near the boundary, and there `spillover()` would decline to stage and the handler would return everything inline under `truncated: false`, which is the overshoot the ceiling exists to prevent. So the decision is made once, by `exceedsInlineBudget()`, and `spillover()` is told to stage rather than asked: `stageSpill()` hands it `previewChars: 1`, the minimum it accepts. Its own preview buffer goes unused; every tool selects its own preview through `boundedPreview()`/`boundedPreviewByCadence()`, on both the canvas and canvas-less paths, under different budgets (see the canvas preview decision below).

Unit maps are always returned whole — never trimmed, with no `UNITS_CHARS` cap or `omittedUnits`. Units come from the upstream envelope and are never written into the DuckDB canvas schema, so `openmeteo_dataframe_describe` reports a staged column's SQL type and not its physical unit; dropping unit entries would lose unrecoverable metadata even when the full dataset is staged, while any fan-out wide enough to crowd the ceiling already spills anyway. `inlineBudget()` subtracts the scaffold reserve, any fixed `current` payload, any other whole inline field passed as `extra` (`nearby_cells` on `openmeteo_get_flood`), and the full serialized cost of the unit maps from `INLINE_CHARS`, flooring `rowBudget` at `MIN_ROW_CHARS` (8,000) so normal shapes keep the exact remaining ceiling and extreme fan-outs still spill reliably while preserving every unit. The alternative, collapsing per-member entries to one per base variable, was rejected: it changes the documented shape of `hourly_units` for every caller to save bytes in a case almost none of them will hit.

**The canvas-less preview starts at the first row carrying model data, and a truncated staged preview discloses any skipped leading rows.** A row carries model data when a column other than `time` and the astronomical ones (`astronomical-columns.ts`) is non-null: `sunrise`, `is_day`, and the rest are filled on rows no model reaches. On the canvas-less path the preview is everything the caller gets, and three real response shapes open with a run of all-null rows: an ensemble `past_days` response leads with placeholder rows the models don't hindcast; the forecast API serves fewer past days than `past_days: 92` allows, so the unserved head comes back null (a Seattle 92-day pull measured 733 null rows of 2,592, longer than the whole 80,000-character budget); and a GloFAS range opening before discharge begins on 1997-01-01 is null until then (4,749 null rows, 1984-01-01 to 1996-12-31). A chronological head spends the entire budget inside that run and returns a response with no data at all, so `boundedPreview()` skips it. Skipped rows are still counted in `record_count`, and when no row carries model data the head is returned as-is rather than an empty array. A two-cadence response gets the skip per cadence, since each array is bounded on its own. All seven tools take that same selection on the canvas path as well: `spillover()`'s own preview buffer measures rows in a different currency than the ceiling above, so the preview has to be selected here regardless. The same selection runs on both paths, so both skip the leading run; the canvas path then returns only `CANVAS_PREVIEW_CHARS` of rows, and `stagedPreviewSkipNotice()` appends one sentence per affected cadence (hourly then daily) naming the first shown timestamp and skipped row count so the caller knows those rows are still staged on the canvas (silent when the first row carries model data, when no row does, on inline-staged `truncated: false` responses, and on the canvas-less branch where `noCanvasNotice()` already discloses preview selection).

**Spill eligibility is payload size, not row count.** The spill-capable tools measure the cost of the records they are about to return against the row budget the decision above computed, and spill past it. A row-count gate can only disagree — it misses a wide result that overflows the budget in a few hundred rows (a 16-day ensemble fan-out is ~376 KB in 384 rows), and it acquires a canvas for a narrow result that fits, burning a per-tenant canvas slot the caller never learns about because `canvas_id` is only surfaced on a real spill. That row budget decides fit versus spill on both paths. A spilled response then previews `CANVAS_PREVIEW_CHARS` (8,000 characters) of rows when a canvas holds the rest, and the whole row budget when none does; how either budget divides between cadences is the next decision.

**A two-cadence preview is bounded per cadence on both branches, and the budget splits half-and-half with the unused half released.** A single `boundedPreview()` over the concatenated `[...hourly, ...daily]` array cannot reach the daily rows: hourly records lead, so a wide hourly window spends the whole row budget before the first daily row and `daily` comes back empty even though the rows exist — a 92-day marine pull serves 2,400 hourly and 100 daily rows and returned 343 hourly, 0 daily. `boundedPreviewByCadence()` bounds each array separately instead. The division: each cadence is guaranteed half the budget, and a cadence that needs less releases the rest — daily takes its half, hourly takes everything daily left, daily is re-taken against whatever hourly left in turn, floored at its first pass so an hourly overshoot on a single oversized row cannot claw the guarantee back. A fixed half each was rejected because it would halve a single-cadence response for no reason; a straight first-come split was rejected because it starves whichever cadence comes second, which is the bug. Daily leads because it is the cheap side — 100 daily rows against 2,400 hourly in that same pull, so daily takes about an eighth of the budget and never reaches its half. Measured against that live response: hourly goes from 343 rows to 301 and daily from 0 to all 100, inside the one budget. The pair overshoots by at most one row per cadence, exactly as one `boundedPreview()` does, and each cadence gets its own leading skip rather than only the hourly head's. `format()` headings keep reporting `record_count`, the full upstream total, not preview lengths.

The canvas branch takes the same bound. It previously split `spillover()`'s `previewRows` back apart by timestamp shape, which looked like a faithful view of what the helper drained and was exactly the same starvation one step later — those rows come off the head of the concatenated array, so on a wide hourly window none of them is daily and `daily` came back `[]` while the staged table held every row. Nothing about the staged table changed; the preview is selected from the source records instead. Ensemble converges here too: it had been calling the single-collection `boundedPreview()` once per cadence, each against the whole budget, so its two-cadence response carried roughly twice the ceiling every other tool caps at — on the widest payload the server serves, since a member fan-out suffixes every variable per member. Measured on a 64-member 108-day pull (193 columns, ~6 KB per row): 157,527 characters across the two cadences before, 78,999 after, with 7 hourly and 6 daily rows surviving rather than either cadence starving. One selection, one shape, all four two-cadence tools, both branches; the half-and-half division applies to whichever budget the branch passes.

**Once rows are staged, the preview is bounded to `CANVAS_PREVIEW_CHARS`, not the whole row budget.** With every row on the canvas, the preview's job is to show the column set and the leading rows; the caller reads the rest with SQL, so it should not spend the whole row budget on rows it will query anyway. `CANVAS_PREVIEW_CHARS` equals `MIN_ROW_CHARS` (8,000), the row floor every response is already guaranteed, so it never exceeds the budget the spill was decided on and `rowBudget` alone still decides fit versus spill. When that truncated staged preview skips one or more leading rows without model data, `stagedPreviewSkipNotice()` discloses the first shown timestamp and skipped count per affected cadence (hourly / 15-minute then daily) in the composed `notice`. On `openmeteo_get_forecast`, `minutely_15` + `daily` uses the same `boundedPreviewByCadence()` split as `hourly` + `daily`. It holds the column set and a few leading rows of the common 51-member width, and the keep-the-first-row rule still returns one row of the widest shape. Rejected: about 4,400, a second constant that leaves 2 rows on a two-cadence member response; and 12,000, which adds 50% to every spill with no gain on the widest shape. The canvas-less branch keeps the whole row budget, because the preview is everything that caller receives.

**Spill schemas are derived from the full record set, never sniffed.** The spill-capable tools pass `spillover()` an explicit `schema` built from every staged row. Left to infer, `spillover()` takes the table's columns from its own preview buffer and the first row past it, and hourly records are concatenated ahead of daily ones, so no daily row is among them and every daily-only column would be left off the table. A declared column refuses a value its type has no reading for, so the types come from every value being staged rather than a sample: `precipitation` arrives as `[0, 0.5, 0]`, whose leading `0` alone would type the column BIGINT and fail the spill on `0.5`; an ensemble `past_days` response opens with a long run of all-null placeholder rows (the models don't hindcast); and `sunrise`/`sunset` are ISO 8601 strings, so a blanket "weather columns are numeric" rule would refuse them.

**One union table, not per-cadence tables.** Hourly (or 15-minute) and daily records stage into a single table under a union schema (`hourly_variables` and `minutely_15_variables` are mutually exclusive on `openmeteo_get_forecast`, so a table never mixes two sub-daily cadences). The tools' output exposes one `table_name`, so separate tables would need a second handle; and the canvas append path treats a key missing from a row exactly like an explicit null, so ragged rows need no padding. Callers separate cadences by timestamp shape — hourly and 15-minute rows are `YYYY-MM-DDTHH:MM±HH:MM`, daily is `YYYY-MM-DD` (`WHERE time LIKE '%T%'`) — the same guarantee the tools' own preview-splitting relies on, so a dedicated discriminator column would be redundant. That is why `time` stays `VARCHAR` (as do daily `sunrise`, `sunset`, `moonrise`, and `moonset`): typed as `TIMESTAMP`, daily `2024-01-01` becomes `2024-01-01 00:00:00`, equal to the hourly midnight row, and the `LIKE '%T%'` split stops working. DuckDB's date functions take only `DATE` or `TIMESTAMP`, so SQL over these columns casts first — `strftime(CAST(time AS TIMESTAMP), '%Y-%m')` — and the `openmeteo_dataframe_query` `sql` description says so in its examples. Because hourly and 15-minute `time` carries its UTC offset, `CAST(time AS TIMESTAMP)` keeps the local wall clock and drops the offset (a repeated fall-back hour or quarter-hour reads as one), while `CAST(time AS TIMESTAMPTZ)` keeps the instant and is what to order by, since text order can misplace a repeated hour east of UTC. Every canvas runs in UTC whatever the host's zone, so a `TIMESTAMPTZ` reads in UTC when selected and inside a date function, and the local clock comes from `time` or its `TIMESTAMP` cast. A real-DuckDB test runs the description's examples verbatim from the description on daily-only, hourly-only, mixed, and member-suffixed tables (#78).

**Marine `daily_variables` included.** Live probe confirmed the marine API supports `daily` alongside `hourly`. Surfacing both mirrors the forecast/historical UX and lets agents get daily wave summaries without parsing 168 hourly records.

**`ocean_current_velocity` noted as unreliable for non-ocean points.** Live probe: all `null` for Puget Sound coordinates. Document this in the tool description rather than filtering the variable — agents should know to expect nulls.

**Marine and air quality expose the endpoints' full time range, not just the forecast half.** Both endpoints serve `past_days` and a `start_date`/`end_date` range alongside `forecast_days`, and both return real values well before today — CAMS from August 2022, marine waves from at least 2022. The CAMS bound is Open-Meteo's own published availability for the global composition product, and matches a live probe at 47.6062,-122.3321: the first non-null `pm2_5` and `european_aqi` are both 2022-08-03T17:00, with `us_aqi` following 24 hours later. The marine boundary stays unpinned — it sits somewhere in 2022, and a precise date would be a claim the probe does not support. The two windows are mutually exclusive upstream, which is why `forecast_days` carries no schema default on either tool — a Zod default is indistinguishable from an explicit value, so a defaulted `forecast_days` would ride along with every archive-range call and upstream would reject it. Omitting it falls through to the endpoint's own default (5 days air quality, 7 marine), matching the previous behavior exactly. The forecast tool follows the same rule since it gained a range: its `forecast_days` has no schema default, and a call without a range that omits it still sends 7, so no existing request changes.

**Variable validation rejects a confident misplacement, never an unknown name.** Open-Meteo keeps a separate variable set per cadence, and a name in the wrong bucket draws an HTTP 400 that rejects it as an unknown name, in both directions: the message names the value, but not the field the value belongs in, and it has no notion of the same-cadence alternative a caller actually wants, so the caller is sent to check a spelling that is already correct. A sweep on 2026-11-17 requested every name the catalogs file under one cadence alone at the other, on the forecast, archive, ensemble, and marine endpoints: each name not served there drew that 400, and none came back as an all-null column. A closed allowlist would catch it but was ruled out because Open-Meteo's variable set evolves and a stale allowlist converts a working call into a local error. The rule: reject a name only when it is filed in the bucket *opposite* the one it arrived in and not in the one it arrived in; a name in neither set is unknown, not invalid, and goes upstream untouched. The catalogs also hold seven names Open-Meteo serves at the cadence its documentation does not list them under (forecast hourly `temperature_2m_max`, `temperature_2m_min`, `growing_degree_days_base_0_limit_50`; archive hourly `temperature_2m_max`, `temperature_2m_min`; ensemble daily `sunshine_duration`, `weather_code`), so a name served at both cadences sits in both sets and passes either way. `src/mcp-server/tools/variable-cadence.ts` holds the catalogs, sourced from each endpoint's published documentation page and that sweep.

**One catalog per endpoint, not one shared catalog.** Each endpoint's sets are read from its own documentation page and probed against that endpoint, so what one endpoint changes is corrected in that endpoint's sets alone, and the sets stay as provenance of each endpoint's documented list: the archive carries ERA5-specific `*_spread` columns (`temperature_2m_spread`, `precipitation_spread`) that no other endpoint publishes. Four hourly/daily catalogs — forecast, historical, marine, ensemble — and the seasonal endpoint's monthly and weekly sets, which `findSeasonalMismatches()` checks the same way. A tool with one bucket (air quality, flood, climate) cannot have a misplacement and carries no guard.

**`current_variables` and `minutely_15_variables` are cadence-guarded on forecast (and `current_variables` on marine), not on air quality.** `current` and `minutely_15` take the hourly names on every endpoint that serves them, and a daily-only name there draws the same unknown-name HTTP 400 as at hourly cadence: on 2026-11-17 all 54 names the forecast sets file under daily alone drew it at `current` on the forecast endpoint, as `current=wave_height_max` did on marine, and `minutely_15=precipitation_sum` drew it on 2026-12-29; the invalid-variable framing would call a valid daily name unknown. So `findCadenceMismatches()` checks a forecast `current_variables` or `minutely_15_variables` list (and marine `current_variables`) against the hourly set and points a daily name at `daily_variables`. A name both forecast sets carry is served at `current` (`current=temperature_2m_max` returns a value under a real unit) and passes, like any name valid in the bucket it arrived in. Air quality has one bucket and no daily set to check against.

**Marine unit inputs omit their defaults from the request.** `length_unit`, `wind_speed_unit`, and `temperature_unit` carry the forecast tool's enums and defaults (`metric`, `kmh`, `celsius`), which are also the marine endpoint's own defaults. The handler sends none of them at its default value, so a call that leaves the units alone, or names the defaults, makes the same request marine callers made before the inputs existed. The forecast tool sends its defaults explicitly, which is harmless there because those parameters were on its requests from the start. Units are converted upstream and read from the `*_units` maps on every surface; the server converts nothing, so it needs no table of which marine variables are lengths, speeds, or temperatures.

**The `"undefined"` unit is a runtime backstop on every tool that takes variable names.** The catalogs deliberately do not know every name, so an unserved variable can still come back as a silent all-null column — and this is not confined to the cadence-guarded tools. Every weather endpoint shares the forecast API's variable parser: a name the parser *resolves* but the endpoint does not serve at all returns HTTP 200 with an all-null column whose unit is the literal string `"undefined"`, so that unit marks a name served nowhere on that endpoint (an air-quality or marine name sent to the weather endpoints), never a cadence mismatch, which draws the 400 above; a name the parser cannot resolve (`bogus_xyz`) draws a 400 as well. Probed live: `hourly=temperature_2m` on marine, `hourly=precipitation_probability` on ensemble, `daily=precipitation_sum` on flood, and `daily=river_discharge_max` on climate all take the silent path. Dimensionless variables like `is_day` and `uv_index` carry an empty unit rather than `"undefined"`, so the tell is unambiguous. All seven weather tools with hourly, 15-minute, daily, or current variables surface it as an `enrichment` notice — reaching `structuredContent` and `content[]` both — rather than throwing, because the name may be perfectly valid and simply unserved for that endpoint or model: `hourly=pm2_5` or `hourly=wave_height` on `/v1/ensemble` comes back all-null with the unit `"undefined"`. The notice says the endpoint parsed the name but serves no data for it, and points to the tool that serves that kind of variable (marine variables to `openmeteo_get_marine`, air-quality variables to `openmeteo_get_air_quality`, forecast-only variables on the archive to archived forecast models in `models` past 92 days or `openmeteo_get_forecast` — and historical `uv_index` also to `openmeteo_get_air_quality` from August 2022 under `auto`/`cams_global`); `describeUnservedColumns()` in `response-notice.ts` writes it. On `openmeteo_get_historical`, `partitionSatelliteUndefinedColumns()` separates satellite-owned `"undefined"` columns first so non-radiation variables on satellite models receive a radiation-only notice pointing to reanalysis (`era5`, `era5_seamless`, or omitting `models`) without duplicate reporting. The ensemble tool writes its own: it offers reading a name from another requested model where the response shows one serving it under a real unit, routes unserved `_spread` names to another ensemble mean model (noting `google_weathernext3_ensemble_mean` lacks `precipitation_spread`) and `_p10`–`_p90` names to `google_weathernext3_ensemble_mean` (without looping back when WeatherNext 3 itself lacks a percentile variable), and otherwise sends the caller to the tool that serves that kind of variable. Air quality, flood, and climate get the notice without a cadence guard — one bucket makes a misplacement structurally impossible, but not an unserved name. The ensemble notice strips the `_memberNN` suffix, whether it ends the column or sits before a `_<model>` suffix, before naming a variable, so a 51-member fan-out reports one name rather than fifty-one and coverage is grouped per variable and model.

**A real unit with null values is a coverage gap, and it needs its own signal.** The `"undefined"` tell above only fires for a name the endpoint does not serve. A *recognized* variable whose requested window or location falls outside the dataset's coverage comes back with a real unit and null values, as ordinary success: an air-quality archive range opening before the CAMS global archive begins reports `pm2_5: "μg/m³"` and 48 nulls, a 16-day `ncep_gefs025` pull reports `temperature_2m_max: "°C"` with the last 6 of 16 daily values null, matching the model's ~10-day horizon, pollen outside Europe reports `grass_pollen: "grains/m³"` and nulls for any window, and a marine pull at a land point reports `wave_height_max: "m"` and nulls. Nothing distinguished any of them from a populated result. `findCoverageGaps()` in `response-notice.ts` classifies each requested variable per cadence as all-null or partial, and the message names the variables and either attributes the gap or gives the first and last timestamp that carries data, with the null-row count. With `models` sent, a column that is empty while another selected model returned values for the same variable is put on its model, naming the serving models and not the location or window; when no selected model served it, the sentence names the location, the window, or the selected models, and offers omitting `models` only when the tool's default model was not among those requested, since a default that came back empty too cannot help, and offers another model only when one is left: `openmeteo_get_climate` passes its seven CMIP6 models as a closed set (`acceptedModels`), so a call naming all seven ends at the cause, while the other tools' catalogs are open and keep the remedy; with no `models`, it says this location or the window is outside coverage; on marine, which supplies its own wording (`allNullWording` on the selection, `MARINE_ALL_NULL_WORDING` in the tool), a call with no `models` is told the default blend has no data there and offered naming a single model and moving to open water, and a gap that no requested model served ends with the open-water sentence, since no wave model has data on land or under sea ice. A sibling variable is never coverage evidence: `daylight_duration` is astronomical (and `sunrise`/`sunset` carry instants for every date), so a model serves a variable only through its own column for that variable carrying a value (#90). Daily `precipitation_hours` used to read `0` (or a partial-day count at a horizon cutoff) on days where the model had no precipitation data (`era5_land`, `cerra`, ERA5 lag, past-horizon forecast/ensemble days); `withPrecipitationSumForHours()` and `maskPrecipitationHours()` in `precip-hours.ts` now piggyback `precipitation_sum` on the same upstream request when `precipitation_hours` is requested without it, null-mask every `precipitation_hours*` column (plain, model-suffixed, and member-suffixed) wherever its paired `precipitation_sum*` cell is null before `inlineBudget`, notices, reshaping, and staging run, and strip internally added `precipitation_sum*` columns and units so they never leak into output. The `current` block, a single instant, gets the same check from `findCurrentGaps()`: a requested current value that is null under a real unit (`lightning_potential: "J/kg"` at Seattle, `grass_pollen` outside Europe) is named in its own sentence, while `time`, `interval`, and `"undefined"`-unit keys are skipped. `record_count` is untouched — it reports rows, and the rows are real; what the caller could not see is that the values in them are not. Columns already flagged `"undefined"` are skipped rather than reported twice, member fan-outs are grouped back to the variable that was asked for while model columns are reported per column and split per empty model and serving set, and variables that ran out at the same timestamp are named together in one sentence, since the common cause is the model's horizon rather than the variable. This is a different axis from the coordinate coverage-gap classifier in `open-meteo-service.ts`, which rejects an out-of-domain *coordinate* before a response exists; this one runs on a successful 200 whose values are null anyway — a requested *time window* out of range, or a point the dataset carries nothing for — and on the non-spilling path as well, where a 48-record all-null response never reaches the preview logic at all. The six tools other than air quality reach both analyses through `describeNullValues()`.

**A null `moonrise` or `moonset` is never a coverage gap.** The moon rises later each day, so some rows hold no rise or no set, and at high latitudes neither happens for days. `findCoverageGaps()` skips both columns, and `describeMoonlessRows()` (`moon-events.ts`) names the dates and says the event did not happen in the 24 hours that row covers, from 00:00 at `utc_offset_seconds`, on flood and climate too. Where both are null, the next event after the stretch says whether the moon was up (a moonset) or down (a moonrise); the last event before it can point the wrong way, since a row holds only the first of each in its 24 hours. `moon_phase` is never null and is analyzed like any other variable.

**A discontinued model's nulls are put on the discontinuation.** A model in `DISCONTINUED_MODELS` answers HTTP 200 with values up to its last data and then nulls, which the coverage analysis would blame on the location, window, or lead time. Two dates are stored and only the documented `endedOn` is shown, being the one a caller can check: the measured `lastDataOn` runs later, because the last runs forecast past the end. Trailing nulls are compared with `endedOn` by the row's date, and an all-null window with `lastDataOn` in GMT. A value dated more than a day past a model's last data means it is running again, so it is left out of the sentence for the whole response. Astronomical columns, `evapotranspiration`, and `precipitation_hours` are filled where a model holds nothing, so their values are no sign of that (`discontinued-models.ts`). A discontinued model whose values stop inside the window is also left out of the models a caller is told to read a missing variable from, unless no other requested model has it.

**`evapotranspiration` is null where Open-Meteo derives it with the wrong sign.** Open-Meteo stores no evapotranspiration: it computes `max(latent_heat_flux × −3600 / 2.5e6, 0)`, which takes a negative flux as evaporation. ICON reports it that way and the NCEP models report the opposite, so NCEP evaporation comes back as `0` and condensation as a small positive value, on `best_match` too, which is NCEP data over the continental US and past ICON's horizon elsewhere (at 39, −95, 291 of 384 hours were a `0` beside a positive flux on 2026-12-27). The ensemble endpoint also answers `0` where the flux is null. `evapotranspiration.ts` adds `latent_heat_flux` to an `hourly`, `minutely_15`, or `current` list that asks for `evapotranspiration` (or its `_previous_day0`) without it, reads each plain, model-suffixed, and `_memberNN` column against its own flux, and drops an added one before anything else reads the blocks. A value becomes null where (1) it is 0 and the flux is null, on any model; (2) it is 0 and the flux is positive, on `best_match` and on names starting `ncep_` or `gfs`; (3) it is above 0 and the flux negative, on a named NCEP series column (`hourly` or `minutely_15`) whose flux sums above 0 — and on `current` as well when the same response carries a `latent_heat_flux` column in `hourly` or `minutely_15` for that single named NCEP model summing above 0 (including repeated-model suffixed columns or `latent_heat_flux` requested without series `evapotranspiration`).

- *Null, not a recomputed value:* a `best_match` row does not say which model it came from, so flipping the sign would invent evaporation where dew forms, and no rule nulls NCEP's evaporation once Open-Meteo returns it correctly, where a flip would start corrupting it.
- *Rule 2 costs some correct zeros on `best_match`:* under ICON a `0` beside a positive flux is dew. Nothing in the response separates the two (ICON dew reached +138.9 W/m², while half of NCEP's evaporation is under 27.8), and no value above 0 is ever nulled there.
- *Rule 3 needs a positive-sum series column* because a column of net condensation or a standalone `current` instant (still 1 request, no hidden hourly fetch) proves nothing about the sign. On a named NCEP model, standalone `current` values and condensation-only series columns (`count === 0` with positive values beside negative flux, across forecast, `minutely_15`, ensemble, and historical) stay in place and emit a dedicated condensation caveat notice. `best_match` with `count === 0` stays silent so European ICON rows never trigger false positives.
- *Two readings of the blocks:* rule 1 is missing data and is reported as the end of the model's data; rules 2 and 3 are not, so `describeNullValues()` reads the blocks from between them, and `describeWithheldEvapotranspiration()` counts the rest (or warns on unwithheld named-NCEP condensation) and says what to read instead, and that condensation can still be among the values above 0 it left. The sentences that say which requested model to read a missing variable from leave out one whose values were withheld or hold unverified NCEP condensation (`withheldSources()`). On `best_match` it sends the caller to `latent_heat_flux` from `ncep_gfs_seamless`: the blend's own flux is negative for evaporation on ICON rows and positive on NCEP ones, without saying which is which. Forecast offers `dwd_icon_seamless (about 7 days ahead)`, historical offers `dwd_icon_seamless (from November 2022 on)`, and ensemble omits ICON since no ensemble model outside NCEP serves the variable. A preview that starts past withheld rows (hourly or 15-minute) says so in its own sentence, in place of the one that says they have no model data.
- *Historical piggybacks flux only for NCEP models:* `openmeteo_get_historical` calls `withFluxForEvapotranspiration()` only when `hasNcepModel(input.models)` is true (`ncep_*` or `gfs*`), because Best Match, ERA5, IFS, `cerra`, and non-NCEP forecast models need no extra `latent_heat_flux` variable. `member-columns.ts` strips `_archive_best_match` (and `_marine_best_match`) as `best_match` so pairing `best_match` with an NCEP model on historical attributes every column accurately.

**One composed `notice`, not three enrichment fields.** `ctx.enrich.notice()` writes a single `notice` key and is last-write-wins, so the three things a response can need to say — an unserved variable name, a coverage gap, and the canvas pointer — cannot each call it; the last would silently drop the rest, and all three can fire in one call. `composeNotice()` collects the parts and rewrites the whole string on every addition, so the final write always carries every source and no handler has to remember an emit step before each of its return paths. A dedicated enrichment field per concern was the alternative: it avoids the overwrite by construction, but adds a field to all eight weather `enrichment` blocks and renders as several separate blockquotes in `content[]` where one reads better. The composed string stays on one line so it reads as one paragraph, and `renderNotice()` renders it into `content[]` as an escaped block quote, so a CommonMark parse of `content[]` equals `structuredContent.notice`. The escaping happens on the rendered surface only, never in the stored notice, so `structuredContent` carries no rendering markup. All eight weather tools and `openmeteo_search_locations` render their notice this way.

**Both dataframe tools are named wherever a `canvas_id` is returned, `describe` first.** A response carrying a `canvas_id` used to name `openmeteo_dataframe_query` in `format()` alone — not in `structuredContent`, and never `openmeteo_dataframe_describe`. That leaves the agent to already know this server registers those tools and to infer the `openmeteo_` prefix; weaker models do neither, and either report the truncation and stop or re-call the weather tool with a narrower window, re-fetching data that is already staged one query away. `describe` leads because the staged table is named `spilled_<hex>` and its columns vary per request — per-member and per-model suffixes, a union of the two cadence column sets — so there is no valid SQL to write until the schema has been read. Both names appear in the composed `notice` (so `structuredContent` carries them), in the matching `format()` line, in the `canvas_id` and `table_name` output descriptions, in the `canvas_id` input description, and in each tool's own description, so the two-call path is legible before the tool runs as well as after.

**`openmeteo_dataframe_query` pages by the caller's `limit`, and never cuts a value.** The page size is `limit` (default 25, or the per-call cap when an operator sets it lower, so the advertised default is never a value the cap rejects), the caller's own bound: rows come back whole, a cut value is a wrong value, and a page's size rests on `limit` and the columns the SQL selects (the tool and `limit` descriptions tell a caller to select the columns the question needs from a member-suffixed ensemble table). One response carries at most 8,000,000 characters of row data (`ROW_DATA_CEILING_CHARS` in `row-data-ceiling.ts`: the rows written as JSON, a character that needs escaping counted at the longer of its JSON and Markdown escapes; an estimate of the larger surface, since `content[]` escapes a string nested in a list or struct a second time and adds the table's header rows), measured right after the data query and before the count or either surface is built. A page over it is refused as `result_too_large` (`ValidationError`, not retryable), never cut: the ceiling bounds what one response costs the server to build, and a cut page would be a wrong page. The refusal says how many leading rows fit, so its recovery is a `limit` the next call can use; when the first row alone is over, it says to return less per row instead. Every engine or framework error message the tool relays, and each string `data` field, is cut to 2,000 characters with a marker naming the full length, its code and `data.reason` unchanged, so the error path is bounded too. `limit` is capped at `min(10,000, CANVAS_DEFAULT_ROW_LIMIT)`, since the canvas refuses a `rowLimit` above its own cap, and the data query asks the canvas for no more than the page, so a large result is never materialized just to be sliced. With `OPENMETEO_CLAMP_LIMITS=true` (the default) a larger `limit`, whatever its size (`1e20`, past the safe-integer range, included), is lowered to the cap and returns 10,000 rows (or the lower `CANVAS_DEFAULT_ROW_LIMIT`), with a `notice`, an info log line, and a counter increment, and the schema advertises no maximum; with `false` the cap is the advertised maximum and a larger value, one past the safe-integer range included, is rejected naming the cap alone. A fraction is rejected on the integer rule alone in both modes, since the integer check is a `.check()` that runs first and stops the later checks. The cap and mode are read lazily, so the advertised maximum and the applied cap come from one configuration. A `truncated` output field (the canvas's own `truncated`) says the result holds more rows than the page; it is the server's existing vocabulary, and it satisfies the linter's `capped-list-no-truncation` rule without a suppression. The notice says to continue at `OFFSET <rows.length>` under an `ORDER BY`, since DuckDB guarantees no row order between calls (#94).

**`row_count` is counted, not read off the preview, within a budget.** The canvas caps a query at 10,000 rows by default, so a total taken from the returned rows stopped there. The data query asks for no more rows than the page, and only when that read reports more rows behind it does a `SELECT COUNT(*) FROM (<caller SQL>)` run through the same gate (a trailing `;` stripped). The count re-executes the caller's SQL in full where the data query stopped after its preview, so a result that streams its first rows at once can still take minutes to count; it gets 5 seconds (`COUNT_BUDGET_MS`). The count runs after the data query succeeds, so a refusal still comes from the caller's own SQL with its own reason, and a count that fails or runs out of time leaves the rows in place: `row_count` is then a lower bound (`limit` + 1, the rows the read confirmed) and `count_error` carries the reason — `count_timeout` past the budget, otherwise the error's `data.reason` (`count_failed` when it carries none). Cancelling the call cancels the count too, and that propagates rather than degrading to a lower bound.

**`content[]` cells are escaped so a GFM parse reads back the `structuredContent` value.** Headers and cells go through one renderer so each table row stays on one line with the header's column count. A string goes through `escapeMarkdownInline` as it is, one line at a time, which escapes what could parse as markdown or HTML syntax (`|` included) and encodes edge whitespace; each line terminator between the lines (CRLF, CR, LF, U+2028, U+2029) becomes its numeric character reference. Any string of length ≥ 2 that starts and ends with `"` (checked by `isQuoteBracketed`, for both cells and headers) is serialized with `JSON.stringify` first before `escapeMarkdownInline`, so the empty string (`""`), the literal `'""'` (`"\"\""`), and every other quote-bracketed string stay distinct and round-trip back via `JSON.parse`. Structs and lists render as compact JSON, escaped the same way; numbers, booleans, and pre-marshaled BIGINT/DATE/TIMESTAMP strings render bare; the empty string renders `""` so it stays distinct from null (an empty cell). The earlier scheme of JSON string escaping plus `\uXXXX` and `\|` left markdown and HTML characters live, and a value such as `*x*` parsed as emphasis rather than reading back as written. `structuredContent` carries the values unescaped (#86).

**`openmeteo_dataframe_drop` is opt-in and idempotent.** A drop is destructive, and on a no-auth deployment a canvas is reachable by anyone holding its id, so the tool is registered through `disabledTool()` until `OPENMETEO_DATAFRAME_DROP_ENABLED=true`: operators see it on the landing page with the enable hint, and clients cannot call it. A name that is not staged returns `dropped: false` rather than failing, matching the framework's `drop()` contract, so a retried or repeated drop is safe and only an input that can never name a table (`invalid_table_name`) or a canvas the caller cannot reach (`canvas_not_found`) is an error. The response lists `remaining_tables` so the agent sees the post-drop canvas without a follow-up `openmeteo_dataframe_describe`.

**The canvas-less branch discloses on both surfaces too.** `noCanvasNotice()` says why there is no `canvas_id` and how to reach the omitted rows, and it reached `content[]` through `format()` alone — a `structuredContent`-only client saw `truncated: true`, no `canvas_id`, and nothing explaining either, or worse, a `notice` carrying an unrelated coverage-gap sentence and reading as more complete than a response with no `notice` at all. Each of the seven tools now composes the same text into `notice` on that branch, the way the canvas branch composes its pointer, so the two spill outcomes are disclosed symmetrically. The framework also renders `notice` as a `content[]` trailer, so `format()` carries only the short `noCanvasLine()` pointer — the counterpart of `canvasPointerLine()` — and the full disclosure reaches `content[]` exactly once. One narrowing string per tool feeds the disclosure on both surfaces and the `request_too_large` message below, so the levers a caller is told to pull cannot drift between them. Ensemble's is the one built per request: with several models the lever is "fewer models", since each adds a full set of member columns; with one, its `models` lever names catalog models with fewer members than the requested one (the nearest smaller global model and the smallest), never a regional model, and is dropped when no global model is smaller — a fixed list pointed a caller already on a 31-member model at a 51-member one.

**A partial coverage gap needs a floor before it earns a full sentence; under-floor gaps get one compact `Isolated nulls:` line.** Every full sentence in the composed `notice` reads with the same weight, so a single stray null — a climate pull whose final projected day is empty, 1 row of 36,890 — arrived looking exactly as consequential as a model running out of forecast horizon. `describeCoverageGaps()` gives a `partial` gap a full `Partial … coverage` sentence only at six or more null rows anywhere, or when its edge rows (leading plus trailing) reach 1% of the window; an interior run keeps the six-row floor. Six is the smallest interior gap observed live that a caller can act on (`ncep_gefs025` over sixteen days serves ten and returns six null daily rows, which `forecast_days` or a different model answers), and an edge run is a horizon or an archive start, so a short one is actionable: `ncep_gefs05` 1 of 35 rows, `era5` 5 of 100, `era5_land` 4 of 10, and flood `consolidated_v4` 3 of 5. 1% sits between 1 of 36,890 (noise) and 1 of 35 (actionable) (#91). Partial gaps below that floor are not dropped silently: they are grouped into one compact trailing `Isolated nulls:` sentence listing variable name(s) and null counts (capped at `MAX_NAMED` = 4 entries and 4 names per entry, with `and N more`), including edge dates only where the leading and/or trailing edge of the window is null (interior-only nulls give counts only and no date) and carrying no remedy text. The floor is on message prominence rather than on `findCoverageGaps()`, so the analysis stays complete for any other reader, and `all-null` is never filtered whatever its row count — absent data is the answer to the request, not a gap in it.

**A cadence that was never requested stays absent on the truncated path.** The non-truncated return sets `hourly`/`daily` from `reshapeColumnar(...)` or `undefined`, matching the output schema's promise that the key is absent when its `_variables` field was not supplied. The truncated return went through `boundedPreviewByCadence(hourlyRecords ?? [], dailyRecords ?? [], …)`, which erased that distinction before the function saw it and published `daily: []` on an hourly-only request and `hourly: []` on a daily-only one — the same request shape answering differently depending on its size. The helper now takes `T[] | undefined` per cadence and returns `undefined` for one it was not given; an empty array still means requested-but-served-nothing. `openmeteo_get_air_quality`, `openmeteo_get_flood`, and `openmeteo_get_climate` are single-cadence and unaffected.

**`models` stays a free-form string, with a documented catalog behind it for advertising only.** `openmeteo_get_historical`, `openmeteo_get_ensemble`, `openmeteo_get_climate`, `openmeteo_get_forecast`, `openmeteo_get_marine`, and `openmeteo_get_flood` take model names, and a misplacement cannot occur there — one field, no opposite bucket — so the cadence mechanism has nothing to compare against. The problem the catalog solves is staleness in what the tools advertise: the ensemble catalog holds eighteen per-member models plus five separate single-column ensemble mean models (`ENSEMBLE_MEAN_MODELS`, kept out of `ENSEMBLE_MODELS` so `fewerMembersLever()` never ranks memberless models), and the historical catalog groups eight reanalysis models (`ARCHIVE_MODELS`), eight archived deterministic forecast models (`ARCHIVED_FORECAST_MODELS`), and three satellite-measured solar radiation models (`SATELLITE_RADIATION_MODELS`) separately so callers pick by data kind. The forecast and ensemble lists leave out the models Open-Meteo has discontinued (`DISCONTINUED_MODELS`), whose names still resolve but answer nulls past their last data, and published ensemble names that duplicate another's members or returned no data. A `z.enum` on both fields would fix the advertising and break the pass-through, rejecting locally every model Open-Meteo adds — the same staleness converted into a hard failure. `src/mcp-server/tools/model-catalog.ts` is instead a dated catalog sourced from each endpoint's documentation page. No request is validated against it, before it is sent or after; the one exception is the climate list, the one closed catalog, which the coverage analysis compares with the call's `models` after the response so the notice does not offer a model that does not exist. It supplies the advertised lists, so the description, the `models` field description, and the `invalid_variable` recovery hint cannot drift apart. The hint carries the model list only when the call sent `models`: without them upstream can only have rejected a variable, so the forecast, historical, marine, and flood tools return the variable half of the hint alone (the ensemble tool always sends a model, and so does the climate tool, whose hint keys on the caller's own `models` rather than the default it sent). A name the catalog does not carry goes upstream untouched, and a rejection is reported in upstream's own terms.

**Archived forecast models on `openmeteo_get_historical` stay opt-in and separate from reanalysis.** Reanalysis (`best_match`, ERA5, IFS) lacks forecast-only variables such as `cape`, `visibility`, `uv_index`, `precipitation_probability`, `lifted_index`, and `freezing_level_height`. Open-Meteo's archive endpoint serves eight archived deterministic forecast models (`ncep_gfs_seamless`, `ncep_hrrr_conus`, `ukmo_seamless`, `dwd_icon_seamless`, `dwd_icon_d2`, `meteofrance_seamless`, `cmc_gem_seamless`, `ecmwf_ifs025`) with start months between 2018 and 2024; advertising them as `ARCHIVED_FORECAST_MODELS` beside `ARCHIVE_MODELS` keeps Best Match as the default, keeps every call at one request, and never silently switches a reanalysis query onto forecast-archive data. Past 92 days, the archive's `"undefined"`-unit notice points to archived forecast models here, and for historical `uv_index` also to `openmeteo_get_air_quality` (`auto`/`cams_global`, from August 2022; `cams_europe` carries no `uv_index`).

**Satellite-measured solar radiation routes to `satellite-api` only for pure satellite or satellite + `era5` requests.** `src/services/open-meteo/satellite-radiation.ts` is a shared leaf module (so `open-meteo-service.ts` never imports from `mcp-server/tools/`) listing the three advertised models (`eumetsat_sarah3`, `eumetsat_lsa_saf_msg`, `noaa_goes19`) and three unlisted routed models (`jma_jaxa_himawari`, `jma_jaxa_mtg_fci`, `satellite_radiation_seamless`). `getHistorical()` routes to `OPEN_METEO_SATELLITE_BASE_URL` (`https://satellite-api.open-meteo.com`, rewritten to `customer-satellite-api.open-meteo.com` under `OPEN_METEO_API_KEY`) iff `models` names at least one satellite model and every entry is either a satellite model or `era5` — `satellite-api` serves `era5` identically to `archive-api` for one-call irradiance comparisons, whereas mixing any non-`era5` model (`ecmwf_ifs`, `era5_land`, `best_match`, `ncep_gfs_seamless`, …) stays on `archive-api` with a `notice` explaining why and advising separate calls or pairing with `era5` alone. The satellite host enforces a `1983-01-01` floor (`date_out_of_range`) and serves solar radiation variables only (with `tilt`, `azimuth`, and `elevation`); non-radiation variables return unit `"undefined"` and are partitioned out by `partitionSatelliteUndefinedColumns()` for a dedicated radiation-only notice pointing to reanalysis.

**Flood `compare_cells` ranks the 3×3 GloFAS neighborhood in one extra multi-location call.** GloFAS snaps a coordinate to the nearest 0.05° grid cell, which can sit beside the intended river channel. When `compare_cells: true` (default `false`), `openmeteo_get_flood` builds the 3×3 ±0.05° neighborhood around the main response's snapped `(latitude, longitude)` (dropping latitudes outside GloFAS's `[-60°, 90°]` grid and wrapping longitudes across `±180°`, with east steps from `>= 179.90°` targeting `-179.975°` so they cross the antimeridian instead of snapping back to `179.92502°`). When the main call already fetched `river_discharge` (including via `ensemble: true`, reading `river_discharge_<models[0]>` on multi-model calls), the answering cell's series is reused and only the 8 surrounding cells (5 at the north pole or `-60°` south grid edge) are requested via `service.getFloodCells()` — otherwise all 9 (6 at the north pole or `-60°` south grid edge), forwarding the exact window, the first requested model (or omitted for `seamless_v4`), no `ensemble`, and the answering cell's resolved `data.timezone`. Out-of-grid responses (`latitude == null || longitude == null`, south of `-60°` or at `±90°`) are dropped, remaining cells are deduplicated by snapped coordinates, ocean/no-data cells inside the grid stay with `null` stats, and each cell's daily `river_discharge` series is summarized into `{ latitude, longitude, river_discharge_mean, river_discharge_max, max_date }` (mean rounded to 2 decimals, exact max, earliest `max_date` on ties — explicitly distinguished from the daily ensemble-statistic variables) and ranked largest mean first (nulls last, then max desc, lat desc, lon asc). `daily` stays answering-cell only; `nearby_cells` is always returned whole (not staged to DataCanvas), charged against `INLINE_CHARS` via `inlineBudget({ extra: nearbyCells })`, rendered as a table in `format()`, and secondary failures propagate (with `request_too_large` naming `compare_cells: false`). Descriptions disclose the 8×/9× quota weight scaling with window length.

**15-minute forecasts (`minutely_15_variables`) split daily into a concurrent call and forbid `hourly_variables` and `_previous_dayN`.** On `openmeteo_get_forecast`, `minutely_15_variables` (alias `minutely_15`, `nameList(50)`) accepts the hourly variable set (`findCadenceMismatches()` rejects daily-only names as `variable_wrong_cadence`) and returns `minutely_15` and `minutely_15_units`. A pre-request `minutely_15_conflict` guard rejects combining `minutely_15_variables` with `hourly_variables` (Open-Meteo alters hourly values when `minutely_15` is requested alongside them, and both share ISO timestamps in one staged table) or with any `_previous_dayN` variable in `minutely_15_variables` or `current_variables` (no native 15-minute Previous Runs archive). Combining `minutely_15_variables` with `daily_variables` runs two concurrent requests (`minutely_15` alone; `daily` + optional `current`), because combining `minutely_15` and `daily` in one upstream call mutates daily aggregates on both `best_match` and explicit models; either failure aborts the sibling (preferring permanent input/config errors when both fail), `readPolarDays()` and `applyInstantOffsets()` run per response with each response's own `utc_offset_seconds` and `answeredAt` before merging under the daily cell's top-level metadata, and differing snapped cells emit a coordinate-mismatch notice. Alone or with `current_variables`, `minutely_15_variables` sends 1 request. Every response carrying `minutely_15` emits a coverage notice explaining that native 15-minute values are served only in North America, Central Europe, and France for about 2 days ahead (`best_match`, `ncep_gfs_seamless`, `ncep_hrrr_conus`, `dwd_icon_seamless`, `dwd_icon_d2`, `meteofrance_seamless`) and are interpolated from hourly data (splitting hourly accumulations into four equal quarters) elsewhere, further out, or on models without native 15-minute data (`ecmwf_ifs`, `dwd_icon_eu`, `ncep_rrfs_conus`, `ncep_nbm_conus`, `meteofrance_arome_france_hd`).

**Ensemble mean models stay separate from per-member models, and `openmeteo_get_forecast` redirects ensemble-only mean names.** `openmeteo_get_ensemble` advertises five single-column ensemble mean models (`google_weathernext3_ensemble_mean`, `ecmwf_ifs025_ensemble_mean`, `ecmwf_aifs025_ensemble_mean`, `ncep_gefs025_ensemble_mean`, `dwd_icon_eps_ensemble_mean_seamless`) in `ENSEMBLE_MEAN_MODELS`, apart from `ENSEMBLE_MODELS`, for compact uncertainty summaries without a 51-member fan-out. Hourly `hourly_variables` accepts `_spread` (standard deviation; temperature spreads stay in `K` under `fahrenheit`) on mean models plus `_p10`/`_p25`/`_p50`/`_p75`/`_p90` on `google_weathernext3_ensemble_mean` only (which lacks `precipitation_spread`, returning `"undefined"` / nulls); plain `daily_variables` work without suffixes while suffixed daily names fail upstream. Because mean models carry no `_memberNN` columns, `member_count` is optional and omitted when only mean models are requested (`format()` omits `| **Members:** ...`, and `describeModelColumns()` notes there is no `member_count` on multi-mean-model calls); arbitrary threshold exceedance odds still require per-member models. Separately, Open-Meteo's `/v1/forecast` endpoint parses ensemble-only mean names and answers with all-null columns under real units; `openmeteo_get_forecast` sets `ensembleMeanRedirect: true` on its `ModelSelection` so `describeNullValues()` and `describeCurrentGaps()` detect all-null models ending in `_ensemble_mean` or `_ensemble_mean_seamless` — excluding `ncep_hgefs025_ensemble_mean` and `ncep_aigefs025_ensemble_mean`, which `/v1/forecast` serves live — and redirect the caller to `openmeteo_get_ensemble` across single-model, mixed multi-model, and `current_variables`-only calls.

**Flood names its source, because the default stitches two.** GloFAS answers an omitted `models` from `seamless_v4`, which serves `consolidated_v4` reanalysis through 2023-08-04 and `forecast_v4` run data from 2023-08-05 into the live forecast, so a date range was reanalysis only up to that switch, and from it on the ensemble statistics carry real spread rather than repeating `river_discharge`. `consolidated_v4` itself runs through 2025-05-31, and no input reached it past the switch. `openmeteo_get_flood` takes `models` like the other model tools, the catalog advertises the three v4 models with their spans (measured live; the docs page's "1984 – July 2022" reanalysis span is stale at both ends: discharge begins 1997-01-01, held as `FLOOD_DISCHARGE_START_DATE` in the catalog, and `consolidated_v4` runs to 2025-05-31), and the v3 trio passes through unadvertised: a frozen 0.1° dataset that resolves a coordinate to a different reach, which invites a silent wrong-river comparison. `format()` titles every response `GloFAS river discharge` with a `**Model:**` line, since the result carries no mode and a `seamless_v4` range is mixed provenance either way. No per-response switch notice — it would hard-code the switch date into logic that decays silently when Open-Meteo moves it; the dates live in the catalog, and the existing coverage notice reports each call's actual data bounds (`consolidated_v4` past its end, or on any `forecast_days` call, comes back null). GloFAS never drops a requested model — one with nothing for the window still returns its null suffixed column — so the dropped-model notice below does not apply, and a coverage gap keeps the grid recovery, because every GloFAS model shares one grid.

**Flood members are opt-in, and only `river_discharge` fans out.** `ensemble: true` goes upstream only when true, so every existing call's request and output are unchanged. GloFAS fans `river_discharge_member01` … `_member50` out per model from `river_discharge` alone, never from its statistics, and `river_discharge` is their control run (`river_discharge_mean` averages it with the members). A request without that variable therefore has it added and the notice says so, rather than refusing a call that has one reading. `member_count` is read from the member columns by the ensemble tool's reader (`member-columns.ts`), since the envelope carries no member metadata, and counts a member whether or not it carries values. On a date range the members carry spread only on days of the current GloFAS run: they are null on reanalysis days and track `river_discharge` on past forecast-run days, so the notice says so and those nulls are not a coverage gap. Member columns group back to `river_discharge` in the gap analysis, so a horizon gap is named once rather than once per member. Odds come from counting members past a threshold per day, which the fixed statistics cannot answer.

**A model upstream silently drops is named, never guessed at.** A multi-model forecast, archive, marine, or ensemble request in which some models have no data at the coordinate comes back HTTP 200 with those models left out and nothing saying so (`gfs_seamless,ecmwf_ifs025,icon_d2` at Seattle returns two suffixed columns; 14 of the 54 documented forecast models are dropped at Vienna); only when every model misses does upstream reject the request, which the service already raises as `coverage_gap`. `describeDroppedModels()` in `response-notice.ts`, shared by those four handlers, keys on exact `<variable>_<model>` column names (beside another model the archive suffixes Best Match `_archive_best_match` and the marine endpoint `_marine_best_match`, both of which count as `best_match`) and names each requested model with none. When one model is left its columns come back with plain names (`era5,cerra` at Seattle), and the response alone cannot say which model that is — the snapped grid coordinates are the only hint and too fragile to attribute by — so the notice calls the values unattributable and names the candidates. The same column attribution splits the unit-`"undefined"` backstop: on a model-suffixed column that unit means the model does not serve the variable (`lightning_potential_gfs_hrrr`), not a cadence mistake. `current_variables` with 2+ models is rejected before the request as `current_multi_model` on forecast and marine, both building the message with `currentMultiModelMessage()` in `current-input.ts`: upstream answers `current` with one unsuffixed block from the first listed in-domain model, which beside a comparison reads as every model's current conditions.

**Comma-joined parameters go on the wire with a literal comma, so upstream names the offender.** `URLSearchParams` percent-encodes a comma. Open-Meteo splits a valid `%2C`-joined list (`daily=temperature_2m_max%2Cprecipitation_sum` answers both columns), but rejects an invalid one with the whole joined value in the message: `models=MRI_AGCM3_2_S%2CBOGUS_MODEL` is rejected as `invalid String value MRI_AGCM3_2_S,BOGUS_MODEL`, naming a valid model as a suspect, and `daily=temperature_2m_max%2CBOGUS_VAR` the same way. Sent with a literal comma, both come back naming only `BOGUS_MODEL` / `BOGUS_VAR` — verified against the keyless endpoints in both forms. A comma is a sub-delimiter RFC 3986 permits unencoded in a query value, so this is a legal request, not a trick; `openMeteoUrl()` in the service runs `encodeURIComponent` per list element and per scalar, so `&`, `=`, `#`, `?`, `%`, whitespace, and non-ASCII bytes are percent-encoded. A comma *inside* an element would become `%2C`, which upstream splits like a separator, but none arrives: every tool runs its name lists through `cleanNames()`, which splits such an element into the names it joins before calling the service. What holds is that no value can add, replace, or truncate a parameter. What it leaves literal beyond the separator — `!`, `'`, `(`, `)`, `~`, `*`, and a space as `%20` where a form encoder emits `+` — are characters RFC 3986 permits unencoded in a query value, and none is a delimiter, so no caller-supplied value can split a parameter or truncate the query. Every value in every request originates in tool input, so that property is pinned by a test over a hostile-character set rather than argued. An empty value is omitted rather than sent as a bare `key=`: no Open-Meteo parameter reads one as a default, and `models=` in particular draws `No data is available for this location` — pointing the caller at the coordinate for what is a blank field. An absent `models` is rejected there too, so `openmeteo_get_ensemble` replaces a blank or omitted value with its default model before calling the service (see the ensemble default below). The climate tool sends its default as well, although the climate endpoint answers an omitted `models` on its own (see the climate default below). It applies to every list the service sends — `models`, `hourly`, `daily`, `monthly`, `weekly`, and the elevation coordinate lists — and a valid list fans out identically in either form (per-model suffixed climate columns, per-variable blocks elsewhere, elevations in input order), which is what made the change safe to apply uniformly rather than to `models` alone.

The local isolation this replaces is gone rather than kept as a second layer. `isolateUnknownClimateModels`/`describeUnknownClimateModels` reconstructed the offending climate model by diffing the echoed list against the documented catalog; with the echo narrowed to one name, that path can only do one of two things, and neither is belt-and-braces. On a multi-model request its length guard fails and it silently no-ops. On a single-model request it fires and asserts something now false — that "the upstream message below names every requested model." A layer whose only outcomes are silence and a wrong claim is worse than none, and it depended on a catalog that has to be refreshed to stay correct, which is exactly what deferring to upstream avoids. `frameInvalidVariableMessage` still reframes the raw Swift type-init text and still handles a multi-value message, since the shape of that message is upstream's to decide.

**An unparseable body from a reachable endpoint is not automatically transient.** Most regional ensemble models answer a coordinate outside their domain with HTTP 200 and a body carrying a bare `nan` where each coordinate belongs and no data blocks — reproduced on `icon_eu_eps`, `icon_d2_eps`, `ecmwf_ifs_europe_ensemble`, `ecmwf_aifs_europe_ensemble`, and `ukmo_uk_ensemble_2km`; the `meteoswiss_*` pair instead returns a 400 with `No data is available for this location`. `nan` is not valid JSON, so it reached `JSON.parse`, threw, and was classified `ServiceUnavailable` — retryable — which burned all three attempts and reported `Open-Meteo API unavailable after 3 attempts` for an input error that can never succeed, steering the caller toward "wait and retry" instead of "pick a different model." The guard matches that body shape specifically, alongside the existing HTML one, and throws a non-retryable `ValidationError` naming the coverage gap. The `meteoswiss_*` envelope is matched in the same place and throws the same rejection: returning it to a handler instead routes it through `frameInvalidVariableMessage`, which leads with "the API rejected a requested variable or model name" and demotes the coordinate to a trailing parenthetical — a non-retryable error, but pointed at the spelling of a name rather than the gap. One shape in, one message out — but not one *recovery*. Both checks fire inside `openMeteoFetch`, which every endpoint shares, while only on `openmeteo_get_forecast`, `openmeteo_get_ensemble`, `openmeteo_get_climate`, and `openmeteo_get_historical`, and on `openmeteo_get_marine` when the call sent `models`, does a different model reach a missed coordinate (the archive's Europe-only `cerra` and regional forecast models such as `icon_d2` reach the same shapes outside their domains): "switch to a model whose domain includes this coordinate" named a parameter air quality has no field for, and one that changes nothing on flood, whose models share one grid; "omit the model" described the state their callers were already in. The per-call `operation` label already threaded through to the retry wrapper now travels as a `RequestOrigin` carrying the requested coordinate alongside it, and selects between two recoveries — the models wording where a different model reaches the point, and everywhere else the honest statement that the named dataset's grid does not cover the coordinate, for which a different coordinate is the only remedy — except marine, which has its own wording per call (see the Resilience coverage-gap bullet) rather than either. Reproduced live at the poles on `openmeteo_get_marine` (the envelope shape) and `openmeteo_get_flood` (the `nan` shape); `air-quality` reaches the non-model wording by construction rather than by a case of its own, since the split is keyed on the endpoint's own `models` capability. Both branches name the refused coordinate, and both stay non-retryable. Snapping the coordinate to the nearest covered grid cell was ruled out — it answers for a location the caller did not ask about. Making *every* unparseable response non-retryable was the alternative and was rejected: it costs the retries a genuinely truncated body deserves, and buys nothing, because a bare `nan` token cannot appear in a valid JSON response so the narrow match has no false positives. A stream cut mid-response does not land here at all — `response.text()` throws a `TypeError`, which the retry classifier already treats as transient.

**A rate limit is not a transient failure, and "too much data" is not a misspelled name.** Two upstream rejections were reported as something they are not. HTTP 429 was in the service's transient set, so a quota rejection burned all three attempts against a window that reopens on a clock — and the retry wrapper's trailing `.catch()` then re-reported it as a generic `ServiceUnavailable` outage, discarding both the `RateLimited` code and Open-Meteo's own explanation. It is now classified by status ahead of every body-shape check, so an edge 429 answering with an HTML page cannot be mistaken for a CDN outage either, and the message relays the upstream `reason` when the body carries one (`Daily API request limit exceeded. Please try again tomorrow.`) rather than asserting a reset window the free API's per-minute, per-hour and per-day limits contradict. The one exception is `Too many concurrent requests`, the cap on in-flight requests per address or, on a paid plan, per key: it names no window and clears as soon as those requests finish, so it takes the transient backoff and surfaces as `RateLimited` only if it outlasts all three attempts. Separately, `Your API call requests too much data…` arrives in the same `{"error":true,"reason":…}` envelope an unknown variable name does, so all seven time-series tools fell through to `frameInvalidVariableMessage` and told the caller to check spelling that was already correct. `isRequestTooLargeReason()`/`frameRequestTooLargeMessage()` in `upstream-error.ts` follow the `timezone-input.ts` detector/framer precedent — anchored on the literal upstream string, checked ahead of the date and unknown-name branches — and each tool declares `request_too_large` with the levers that actually shrink its own payload.

**Dates are real calendar dates at argument validation.** Every `start_date` / `end_date` is `z.iso.date()` (the shared `CalendarDateSchema` in `date-input.ts`), not a `YYYY-MM-DD` shape check. Open-Meteo does not reject an impossible date: it rolls an overflowing day into the next month (`2024-02-30` answers for `2024-03-01`) and returns a success for a window the caller never asked for, while a month past 12 comes back as a bare `Bad Request` on `/v1/flood` (`/v1/archive` and `/v1/climate` answer `Invalid date`) that the tools would frame as an unknown variable. The schema checks month lengths and leap years, so the rejection is a `-32602` naming the field before any request, and `tools/list` advertises `format: "date"` with a calendar-aware `pattern` a validating client can enforce itself.

**A date rejection is recognized by upstream's own wording at the head of the reason.** `isDateOutOfRangeReason()` in `upstream-error.ts` matches `Parameter 'start_date'` / `'end_date' is out of allowed range` and `Invalid date` at the start of the reason, the way `isRequestTooLargeReason()` anchors on the volume wording. A substring test for `date` or `range` sent unknown-name rejections to the date recovery, because upstream's unknown-name message quotes the caller's own name (`temperature_2m_range`, `era5_update`). All six date-taking tools use it: historical, climate, and flood already branched on a date reason, and marine, air quality, and forecast gained the branch and a `date_out_of_range` entry, since upstream answers their out-of-range dates in the same envelope. The recovery names both ends, `start_date` and `end_date`, because the archive's ceiling is endpoint-wide (about today, whatever `models` selects): ERA5 lag shows up as null rows with a coverage notice, not as a rejection (#89).

**The forecast tool takes a date range, and the window's bounds are upstream's to name.** Forecast is the sixth date-taking tool, with marine's checks in marine's order: `forecast_window_conflict` (`forecast_days` or a non-zero `past_days` beside either date), then `date_range_incomplete`, then `date_order_invalid`, all before any request. A lone date and a reversed pair draw upstream reasons the date predicate does not claim, which would land on the unknown-variable framing, so they are local checks. The window itself (about 92 days back to 16 ahead, the same whatever `models` selects) is not pre-checked: Open-Meteo computes it on its own clock, so a client-side bound would drift from it (Seattle and Tokyo get the same window while their local dates differ), and its rejection already names the window. A range goes out without `forecast_days` or `past_days`; `current_variables` combines with it.

**Instants are rendered at the offset they observe, recovered from `utc_offset_seconds`; `timeformat=unixtime` was rejected.** Open-Meteo renders every timestamp of a response at the zone's offset when it answered and ignores daylight-saving changes inside the range, so a date in the other season read an hour off and a spring-forward night carried a local hour that never occurred. `applyInstantOffsets()` (`instant-offsets.ts`) takes upstream's wall clock minus `utc_offset_seconds` as the instant and renders it as `YYYY-MM-DDTHH:MM±HH:MM` at the offset the echoed `timezone` has at that instant: hourly `time`, `minutely_15` `time`, `current.time`, and every daily `iso8601` column other than `time` (`sunrise`, `sunset`, `moonrise`, `moonset`, model-suffixed forms). The suffix is always present (`+00:00` for GMT/UTC), so a repeated fall-back hour is two distinct strings. The conversion runs once on the success envelope, ahead of notices, the inline budget, reshaping, and staging, so every surface carries the same strings; offsets cost one `Intl` lookup per UTC day the response spans, plus one per row on a day whose offset changes, and nothing is cached across calls. An offset with a seconds part (Monrovia before 1972) truncates toward zero to whole minutes with the wall clock rendered at that offset, so the string names the same instant. A zone the runtime's `Intl` cannot resolve (Bun rejects `EST5EDT`, `CST6CDT`, `MST7MDT`, `PST8PDT`, which Open-Meteo accepts) never fails the call: instants render at `utc_offset_seconds` and the notice says per-instant offsets were unavailable. The same fallback covers time-zone data that disagrees with Open-Meteo's: the service passes each response's `Date` header to the conversion as `answeredAt`, and when the runtime's offset for the zone at that instant is not `utc_offset_seconds`, every instant renders at `utc_offset_seconds` and the notice names both offsets, with no zone-name advice. `utc_offset_seconds` is the zone's offset when Open-Meteo answered (archive answers for 1940 dates carry today's offset), so one lookup at that instant shows whether the two sides' data agree; without the check, a tzdata release one side has adopted and the other has not moved every time in the request-time season off the local clock (America/Havana read an hour behind under Node 26's tz 2026e). The check reads only that instant, so a disagreement confined to other dates in the window still renders by the runtime's data. `timeformat=unixtime` was rejected because Open-Meteo bounds daily rows at the same single offset, and a daily date derived from a unix time east of UTC lands on the wrong day. Daily `time` stays `YYYY-MM-DD` and every `*_units` map is unchanged. Daily aggregates cannot be moved: upstream bounds them at `utc_offset_seconds`, so the forecast, historical, marine, air-quality, and ensemble tools return it on both surfaces, and the notice names the daily dates whose day upstream bounded at another offset than they observe, only when the daily block holds an aggregate (`sunrise`, `sunset`, `moonrise`, and `moonset` are instants, so a request for those alone stays quiet). Flood and climate run the same conversion as `model-day`: `sunrise`, `sunset`, `moonrise`, and `moonset` carry the offset their instant observes, and no daily-boundary sentence applies, because their rows are the model's fixed days. Because both endpoints serve fixed daily model rows, a positive UTC offset (`utc_offset_seconds > 0`) labels each daily model value one day after its model date; both tools therefore default `timezone` to `"GMT"` (preserving original model dates) and emit `dailyDateShiftNotice()` whenever a caller-chosen timezone resolves to a positive UTC offset and the daily block holds a model value. Sun and moon variables belong to the date they sit on at any offset.

**Polar dates are read from `sunrise` and `sunset` together, not from `daylight_duration`.** On a date the sun does not cross the horizon Open-Meteo fills both columns with day boundaries: `sunrise` is the row's `<date>T00:00`, and `sunset` is the same string while the sun stays down or the next date's `T00:00` while it stays up. They read as ordinary timestamps, so the notice names the dates. `withBothSunEvents()` adds whichever of the two the caller left out to the same request, and `readPolarDays()` reads upstream's own strings and drops the added column before the offset conversion, which would move a boundary in the other daylight-saving season to 01:00 or 23:00. Equal values alone prove nothing, since a day under a minute long has a real sunrise and sunset in the same minute. `daylight_duration` is not used: it is short of 86,400 s on some polar-day rows and 0 on a real sub-minute day, and it is an aggregate that would switch on the daily-boundary sentence. The six tools with sun variables say this (`polar-days.ts`).

**A 414 is classified by status alone, with no input cap and no pre-request length check.** Open-Meteo's front answers a request target past its limit with an HTML page on every endpoint, which the HTML guard read as a CDN error and retried three times into `upstream_unavailable`, whose recovery says to send the same arguments again. The status identifies the condition wherever it arrives, so the service throws a non-retryable `request_too_long` on the first response, ahead of the `upstream_rejected` and HTML checks, whatever the body. A length check or cap on names, `timezone`, or `language` was rejected: it would copy a limit upstream owns and refuse calls Open-Meteo answers today (geocoding answers an 8,100-character `language`). `request_too_large` stays separate, since its levers (fewer days, variables, or models) do not shorten a URL.

**An enveloped 400 from geocoding or elevation is thrown by the service as `input_rejected`.** The time-series handlers classify the envelope's reason (unknown name, zone, date, volume). Geocoding and elevation take none of those inputs, so their handlers read the envelope as data: a missing `results` became `no_results`, telling the caller the place does not exist, and a missing `elevation` array became an internal error. Throwing at the service gives each call one failure that quotes Open-Meteo's reason. Neither tool sends anything the endpoints are known to answer with a 400, so the path opens only when Open-Meteo adds or tightens a rule.

**Weather variable and model lists are uncapped by default under `OPENMETEO_CLAMP_LIMITS=true`.** `nameList(maxNames)` in `name-input.ts` leaves item counts uncapped and advertises no `maxItems` while `OPENMETEO_CLAMP_LIMITS=true` (the default), logging and counting cleaned lists that exceed their former cap via `noteOverFormerCap()`. When `OPENMETEO_CLAMP_LIMITS=false`, `nameList(maxNames)` lazily advertises `maxItems: maxNames` and enforces the legacy raw element-count cap (50 on forecast/historical/marine/air-quality/ensemble/climate variables, 20 on flood variables, 57 on forecast models and 10 on marine models, 8 on historical models, 6 on flood models, 7 on climate models). Both seasonal lists call `nameList()` with no argument. Ensemble `models` does the same and stays uncapped in both modes, matching the unbounded string form previous releases accepted (`model` in the output stays one comma-joined string).

**Blank and padded names are cleaned, never sent; delimiter-only lists are rejected; every list field also takes one comma-joined string.** The eight weather tools with name lists split every variable and model element on commas, trim every name, and drop blank ones (`cleanNames` in `name-input.ts`) before the cadence check, the `no_variables_requested` guard, and the request. Upstream answers a blank name with a timestamp-only success that reads as a real query, and rejects a padded one under a message that prints it as a valid-looking name. Truly blank or empty inputs (`""`, `[]`, `[" "]`) still read as unset (selecting the default model on `models` or omitting an optional cadence). By contrast, a non-blank list containing only commas and whitespace (`","`, `",,,"`, `" , "`, `[" ", ","]`) is preserved as a single element by `splitJoinedNames` and rejected as `invalid_variable` by `findDelimiterOnlyError()` / `delimiterOnlyError()` before any default model applies or cadence is dropped. Every list field (`*_variables`, and `models` on forecast, historical, marine, ensemble, flood, and climate) also takes Open-Meteo's own format, one comma-joined string, which `nameList()` splits before any strict-mode cap runs. A string opening with `[` or `{` is left to the framework's JSON-string repair. The weather tools also accept Open-Meteo's `hourly`, `minutely_15`, `daily`, and `current` keys through `inputAliases`, only where the target field exists, the seasonal tool takes `monthly` and `weekly`, and the forecast tool takes `days` for `forecast_days`. Neither form is advertised, so `inputSchema` is unchanged: the cleanup is a mapping with one reading, not a rule a caller has to learn. The wrong-type message lives on the inner array, since a field behind `z.preprocess()` gets no framework-written "Send … as an array" hint (#96).

**A blank optional field is read as unset by the framework, not by wrappers here.** A form client can submit every field it shows, the empty ones as `""`. On a `readOnlyHint: true` tool the framework drops `""` from an optional field whose own schema refuses it — dates, units, `country`, `canvas_id`, and the number and boolean inputs alike — so the default or the field's absence applies, and the fields declare their formats plainly. The advertised schemas do not change. It keeps one reading per input: a blank `start_date` beside a real `end_date` is a lone date and fails as `date_range_incomplete`. Still refused: a required field (`name`, the historical and climate dates, the dataframe tools' `canvas_id`), a string of only whitespace, a malformed value, and any blank on `openmeteo_dataframe_drop`, which writes. The same step takes a listed option in another case (`"Fahrenheit"`) and trims a date or ID its pattern refused for surrounding whitespace. `timezone`, `language`, and the name lists accept `""` themselves, so each keeps its own rule (#120).

**`country` states its rule.** `openmeteo_search_locations` validates `country` against `^[A-Za-z]{2}$`, and a rejection carries `Must be an ISO 3166-1 alpha-2 code: two letters such as "NL" or "US", not a country name or a three-letter code. Omit country to search globally.` A bare pattern failure told a caller who sent `"USA"` or `"Netherlands"` nothing about the rule; the framework prefixes the field name, so the message starts at `Must be` (#97).

**`openmeteo_search_locations` takes `query`, `countryCode`, and `limit` for `name`, `country`, and `count`.** Each can mean only one of its inputs: `name` is the one free-text field, `countryCode` is the geocoding API's own parameter, and `limit` is what `openmeteo_dataframe_query` calls its cap. The framework matches a declared alias in other case styles, so `country_code`, the field in this tool's results, needs no entry of its own. A value keeps its input's rules, an alias beside its input is rejected, and none is advertised. The weather tools get no such alias for a place name, since they take coordinates (#145).

**`count` reaches the geocoder's page maximum, and the switch that governs `openmeteo_dataframe_query`'s `limit` governs it.** The geocoder answers `count=101` with HTTP 400 `Parameter count must be between 1 and 100.` and has no offset, so a place it ranks past the requested count is out of reach whatever the call asks for. `count` therefore takes up to 100 (default 5), so a caller disambiguating a common name such as "Springfield" can reach the smaller places, and `country` narrows the same search to one country. With `OPENMETEO_CLAMP_LIMITS=true` a larger value is lowered to 100 with a `notice`, an info log line, and a counter increment, and the schema advertises no maximum; with `false`, 100 is the advertised maximum and a larger value is rejected. The integer rule is its own `.check()` ahead of `.min(1)` instead of `.int()`, whose safe-integer range would reject `1e20` where clamping lowers it to the cap, so a fraction fails on that rule alone.

**`cell_selection` reaches the four endpoints that take it, and is sent only when set.** Open-Meteo answers the forecast, archive, ensemble, and climate endpoints from a land cell by default, so a point offshore reads on-shore conditions; `snaps to the nearest grid point` holds for flood and air quality only. Forecast, historical, ensemble, and climate take `cell_selection` (`land`, `sea`, `nearest`) with no default, so an omitted value leaves the request URL unchanged. `sea` is for a point on the water (wind for sailing, surf, or offshore wind) and moves a point on land onto the water, so the description says to keep the default for land. Marine, air quality, and flood do not expose it: their endpoints do not answer from a land cell by default. The service param stays an open string like the unit params, and the tool schema closes it with `z.enum`. On the climate endpoint the reported latitude and longitude can stay the same while the values change, so the climate output descriptions say they do not identify the answering cell (#93).

**`tilt` and `azimuth` are bounded in the schema, and the notice names the plane Open-Meteo filled in.** Forecast, historical, and ensemble take `tilt` (0–90°) and `azimuth` (−180–180°) for `global_tilted_irradiance` and `global_tilted_irradiance_instant`, sent only when set; no other variable reads either, and `tilt-input.ts` holds the fields so the three tools cannot drift apart. Open-Meteo fills an unset one silently — `tilt` with 0, a horizontal surface, and `azimuth` with 0, south-facing — so a tilted column can carry a plane the caller did not choose under a name that says otherwise. The bounds sit in the schema because Open-Meteo's 400 for an out-of-range value arrives in the unknown-variable envelope and would be framed as a bad variable name. There is no echo field: the `notice` names the plane when the call requested a tilted variable and left it to upstream — a horizontal surface, the same irradiance as `shortwave_radiation`, when `tilt` was unset; a south-facing panel when `tilt` was set without `azimuth` — and stays silent when the caller chose the plane, `tilt: 0` included. The trigger is the requested names, not the response columns, so model and member suffixes need no parsing, and every ensemble member is computed for the same plane. Tracker modes (`nan`) are out of scope, because a JSON number cannot carry them.

**The server config is parsed in full inside `setup()`; a setting read at import takes only its own variable.** `dataframe-drop.tool.ts` decides at import whether to register the drop tool, before `createApp()` has an error boundary, so a full parse there turned an invalid value in any server variable into a raw stack trace. The gate reads `OPENMETEO_DATAFRAME_DROP_ENABLED` alone through `isDataframeDropEnabled()`, which parses that variable through `parseEnvConfig` (loading `./.env` first, under Node as under Bun) and reads a rejected value as the default; `setup()` then calls `getServerConfig()`, whose full parse stops startup through the configuration banner naming the variable. `src/index.ts` reads `CANVAS_PROVIDER_TYPE` through `parseEnvConfig` with a schema that cannot fail, so `.env` loads before the DataCanvas default is seeded. The server instructions and the elevation description are built at import too, and what they say of access depends on `OPEN_METEO_API_KEY`, so `isOpenMeteoKeyConfigured()` reads that variable the same way and returns only whether there is a key.

**Credentials live in `server-config.ts` and leave it as request headers.** Each base-URL field parses to an endpoint: the URL without credentials, and the `fetch` options every request to it is sent with. The service passes both to `fetch` and never handles a key or a password by name, so no URL it builds can leak one. A user name and password in a base URL become Basic auth because Node's `fetch` refuses a URL holding them, with an error that quotes it, while Bun sends the same header itself (#147). The key goes in `x-api-key`, which Open-Meteo documents beside the `apikey` query parameter; the parameter would put the secret in every URL (#146). A base URL with a `#` is refused, since a path appended behind one is never sent. One with a query string is not, because a prefix proxy works that way.

**The API key follows the host name, not the setting.** A paid plan is served from `customer-` plus the public host, so with a key set every host under `open-meteo.com` is mapped to its twin over `https` and sent the key, and every other host keeps its URL and never gets it. Comparing the setting to its default instead would leave an operator who wrote `http://api.open-meteo.com` on the free API without a word. A keyed request follows no redirect: on one that leaves the origin, `fetch` drops `Authorization` but keeps a custom header.

**A refused key is the server's configuration, not the caller's credentials.** `api_key_rejected` is a `ConfigurationError`, because `Unauthorized` reads as the MCP caller's own sign-in. A used-up monthly quota has its own reason beside `rate_limited`, whose recovery is to wait. No tool can fix either, so each recovery says the arguments are not at fault and names the operator.

**The ensemble horizon is the endpoint's, not any one model's.** `forecast_days` on `openmeteo_get_ensemble` takes 1–35, the Ensemble API's documented range, with no per-model cap. Most models end within 16 days, but `ncep_gefs05` runs to about day 34 and `gem_global_ensemble` carries a 39-day run twice a week, so a 16-day ceiling blocked the week-3-to-5 outlooks those models exist for. A model whose run ends sooner returns nulls under a real unit past its horizon, which the coverage notice already reports with the last timestamp that carries data; a per-model cap would have to track run schedules the API does not publish.

**An omitted ensemble `models` selects `ecmwf_ifs025_ensemble`.** The Ensemble API has no default model of its own: a request without `models` is rejected with HTTP 400 `Model 'best_match' is not supported by the Ensemble API. Please select a specific ensemble model.` (reproduced live 2026-10-12), so an optional `models` that reached the wire absent failed every call. The tool substitutes the default after splitting and trimming, so an omitted value, an empty list, or a whitespace-only input selects it (while a delimiter-only list such as `" , "` or `","` fails as `invalid_variable` before the default applies), a repeated name collapses to one, and `model` echoes the result on every response. `ecmwf_ifs025_ensemble` is global, at 0.25°, with 51 members; a regional default would fail as a coverage gap for most coordinates.

**An omitted climate `models` selects `MRI_AGCM3_2_S`.** Open-Meteo's documentation marks the Climate API's `models` required with no default, yet the endpoint answers a request without it from this model: measured live 2026-11-17, the omitted response matched `MRI_AGCM3_2_S` value for value, and no other model, at three locations, two years, and two variables. The tool sends that name, which keeps it off the undocumented behavior and lets the response name its source: `models` is always present in the output. It is a default, not a selection: the unknown-variable hint and the coverage-gap attribution read the caller's own `models`, so a call that omitted it is never told to omit models, nor handed the model list for a misspelled variable. One model is one projection, so the spread across models comes from naming several.

**Seasonal outlooks are their own tool, not an ensemble mode.** Monthly and weekly records, anomalies, and probabilities share neither the ensemble tool's variables nor its member columns.

**Five mislabeled seasonal variables are refused, not converted.** `sea_surface_temperature_mean` comes back in kelvin labeled `°C`, and `wind_speed_100m_anomaly`, the two `wind_direction_*_anomaly` names, and the weekly `wind_speed_10m_anomaly` hold the length or direction of the anomaly vector, not a change in speed or direction. A conversion here would corrupt the values the day Open-Meteo fixes them, so the call fails as `variable_mislabeled`, naming the variables that hold what the name promises. The monthly `wind_speed_10m_anomaly` is a real speed anomaly and is served. This check runs ahead of the wrong-list one, since moving a weekly-only name there would only get it refused.

**Two monthly columns decide whether a point is land.** On land the monthly `sea_surface_temperature_anomaly` is null but the weekly one is filler numbers. A call that names the variable in either list requests the monthly one and the monthly `temperature_2m_anomaly`, which has values everywhere. When only the sea surface column is null, the notice calls the point land; when both are, the monthly forecast is missing and the notice says the weekly values could not be checked. Weekly values can't show that the monthly forecast ran, because they come from EC46 and the monthly ones from SEAS5. Either way the weekly column is blanked, and columns the caller did not ask for are dropped from the output with their units.

**The seasonal request sends `forecast_days=217` and no `timezone`.** The endpoint's default of 183 days ends before the seventh month SEAS5 forecasts, and 217 is the longest window it accepts. A `timezone` west of UTC labels every row a day early and changes no value.

**Seasonal results are not staged on a DataCanvas.** Open-Meteo refuses names outside its two lists, and a call naming all of them returns about 34,000 characters, so every result fits inline.

**No `weather_code` decoding table inline.** WMO weather interpretation codes (0–99) map to text descriptions. Rather than embed a decoding table in the tool (bloat), the handler reshapes codes as-is and the `format()` includes a brief mapping for the most common codes. Agents can request decoded descriptions if needed.

---

## Known Limitations

- **Archive recency depends on the model** — the default Best Match blend draws on IFS HRES (no delay) as well as ERA5 and ERA5-Land (about a week behind), so a pinned ERA5 model can return an empty result for "yesterday". `models: ["ecmwf_ifs"]`, or the `past_days` parameter on the forecast tool, is the reliable path for recent history.
- **Marine data for sheltered water and land points** — Low wave values are accurate for sheltered water (a sound or bay) but can be confusing for agents expecting open-ocean data for a coastal city; a land point well inland returns nulls, which the notice reports, while a land point near the coast is answered from a nearby sea cell with real values and no notice (an inland Anaheim point, 33.80, −117.85, returned waves from 33.708, −117.958), so the response `latitude`/`longitude` is the signal. The tool description warns about all three.
- **Air quality is modeled, not measured** — CAMS resolution is coarser than ground stations. Values can differ significantly from local measurements. Cross-reference `openaq-mcp-server` for point measurements.
- **Fair-use ceiling** — ~10,000 req/day on the free API, for non-commercial use. A paid plan has a monthly allowance instead, which every session of the server shares. No per-request signal when approaching the limit. The server should rely on 429 HTTP status detection only.
- **Grid-cell selection** — Open-Meteo snaps inputs to the nearest grid point on the flood and air quality endpoints only. The forecast, archive, ensemble, and climate endpoints answer from a land cell by default, changeable with `cell_selection`, so a point offshore reads on-shore conditions unless `sea` is set. The response `latitude`/`longitude` name the cell that answered, not the exact input, on every endpoint but climate, where they can stay the same while the values change with `cell_selection`. For flood the nearest-cell rule is the whole selection: discharge comes from the GloFAS 0.05° cell nearest the input, which can miss the river (downtown Cologne, 50.94, 6.96, is answered from 50.925, 6.975 with ~1 m³/s, while 50.925, 6.925 returns ~1,400 m³/s, the Rhine); set `compare_cells: true` on `openmeteo_get_flood` to rank the 3×3 neighborhood in `nearby_cells` in one extra call.
- **Daily aggregates keep the request-time offset** — Open-Meteo bounds every daily row, and the hourly window, at `utc_offset_seconds`, the zone's offset when it answered, and this server cannot move that boundary. On a date observing another offset (the other daylight-saving season) a daily sum or extreme covers an hour-shifted day, so it differs from the hourly rows carrying that date; the `notice` names those dates. The timestamps themselves carry their own offsets.
- **15-minute forecast native coverage** — Open-Meteo serves native 15-minute values only in North America, Central Europe, and France for about 2 days ahead on `best_match`, `ncep_gfs_seamless`, `ncep_hrrr_conus`, `dwd_icon_seamless`, `dwd_icon_d2`, and `meteofrance_seamless`; elsewhere, further out, or on other models, 15-minute rows are interpolated from hourly data (splitting hourly accumulations into four equal quarters). `minutely_15_variables` cannot combine with `hourly_variables` or `_previous_dayN`.
- **Satellite solar radiation scope** — Satellite radiation models on `openmeteo_get_historical` serve solar radiation variables only (non-radiation variables return unit `"undefined"`), enforce a `1983-01-01` start floor, and have regional satellite footprints (`eumetsat_sarah3` / `eumetsat_lsa_saf_msg` over Europe/Africa/South America; `noaa_goes19` over North and South America from `2025-04-08`). Only pure satellite or satellite + `era5` requests route to `satellite-api.open-meteo.com`.
- **`evapotranspiration` is mostly null on NCEP models and on `best_match` in the US** — the values Open-Meteo derives there have the wrong sign and are withheld across `openmeteo_get_forecast` (hourly, `minutely_15`, and `current` when a paired series proves reversed sign), `openmeteo_get_ensemble`, and `openmeteo_get_historical` for named NCEP models (see Design Decisions). Some condensation still reads as evaporation: on `best_match`, where it can't be told from real evaporation (up to 0.04 mm an hour at 34 points on 2026-12-27), and on a named NCEP standalone `current` value or condensation-only column whose own flux doesn't show the sign (which emit a condensation caveat notice).
- **No WMO weather code text** — `weather_code` variable returns integer codes (WMO 4677). Decoding is not built in; agents can request the `weather_code` variable and interpret using the standard table.

---

## API Reference

### Base URLs

| Endpoint | Base URL |
|:---------|:---------|
| Forecast | `https://api.open-meteo.com/v1/forecast` |
| Previous Runs | `https://previous-runs-api.open-meteo.com/v1/forecast` |
| Historical | `https://archive-api.open-meteo.com/v1/archive` |
| Satellite Radiation | `https://satellite-api.open-meteo.com/v1/archive` |
| Marine | `https://marine-api.open-meteo.com/v1/marine` |
| Air Quality | `https://air-quality-api.open-meteo.com/v1/air-quality` |
| Geocoding | `https://geocoding-api.open-meteo.com/v1/search` |
| Elevation | `https://api.open-meteo.com/v1/elevation` |
| Ensemble | `https://ensemble-api.open-meteo.com/v1/ensemble` |
| Flood | `https://flood-api.open-meteo.com/v1/flood` |
| Climate | `https://climate-api.open-meteo.com/v1/climate` |
| Seasonal | `https://seasonal-api.open-meteo.com/v1/seasonal` |

### Key query parameters (weather endpoints)

| Parameter | Weather tools | Description |
|:----------|:-------------|:------------|
| `latitude` / `longitude` | all | Decimal degrees |
| `elevation` | forecast, historical, ensemble, climate | Optional site elevation (−500 to 9,000 m, decimals allowed; `0` = sea level) replacing the terrain DEM elevation: temperature, dew point, and surface pressure follow it, most forecast, historical, and ensemble models split rain and snowfall again, and a fine-grid model can answer from another cell; sent only when set |
| `current` | forecast, marine, air quality | Comma-separated variable names for the current instant (supports `_previous_day0`–`_previous_day7` on forecast) |
| `hourly` | forecast, historical, marine, air quality, ensemble | Comma-separated variable names (supports `_previous_day0`–`_previous_day7` on forecast) |
| `minutely_15` | forecast | Comma-separated 15-minute variable names (hourly variable set; cannot combine with `hourly` or `_previous_dayN`) |
| `daily` | forecast, historical, marine, ensemble, flood, climate | Comma-separated daily variable names |
| `monthly` / `weekly` | seasonal | Comma-separated variable names, in separate sets |
| `models` | forecast, historical, marine, ensemble, flood, climate | Comma-separated model names; ensemble sends `ecmwf_ifs025_ensemble` and climate `MRI_AGCM3_2_S` when omitted |
| `domains` | air quality | `auto`, `cams_global`, or `cams_europe`; sent only when set (`cams_europe` fails as `coverage_gap` outside Europe) |
| `cell_selection` | forecast, historical, ensemble, climate | `land`, `sea`, or `nearest`; sent only when the caller sets it, so upstream's default (a land cell) answers otherwise |
| `tilt` | forecast, historical, ensemble | 0–90° from horizontal, for `global_tilted_irradiance` and `global_tilted_irradiance_instant`; sent only when set, otherwise Open-Meteo uses a horizontal surface |
| `azimuth` | forecast, historical, ensemble | −180–180° (0 south, −90 east, 90 west, ±180 north); sent only when set, otherwise Open-Meteo faces a panel with `tilt` set south |
| `timezone` | all but seasonal | IANA timezone, `"GMT"`, or `"auto"` — defaults to `"auto"` on forecast, historical, marine, air quality, and ensemble, and to `"GMT"` on flood and climate (preserving original daily model dates); empty `""` resolves to the tool's default |
| `forecast_days` | forecast, marine, air quality, ensemble, flood, seasonal | forecast 1–16; marine 1–16; air quality 1–7; ensemble 1–35; flood 1–210; seasonal always sends 217 (not an input) |
| `past_days` | forecast, marine, air quality, ensemble | 0–92; default 0 |
| `ensemble` | flood | `true` adds the 50 GloFAS members of `river_discharge` per model as `river_discharge_memberNN`; sent only when `true` |
| `start_date` / `end_date` | historical (required), climate (required), forecast, marine, air quality, flood | YYYY-MM-DD, a real calendar date; sent as a pair, never with `forecast_days`/`past_days` |
| `temperature_unit` | forecast, historical, marine, ensemble, climate, seasonal | `celsius` (default) or `fahrenheit`; on marine, `sea_surface_temperature`; on seasonal, `_mean` temperatures only (anomalies stay in K) |
| `wind_speed_unit` | forecast, historical, marine, ensemble, climate, seasonal | `kmh` (default), `mph`, `ms`, `kn`; on marine, `ocean_current_velocity` (`mph` is labelled `mp/h`) |
| `precipitation_unit` | forecast, historical, ensemble, climate, seasonal | `mm` (default) or `inch` |
| `length_unit` | marine | `metric` (default) or `imperial`: wave, wind-wave, and swell heights and `sea_level_height_msl` in m or ft |

### Rate limits

Free API (non-commercial): ~10,000 req/day, 5,000/hour, 600/min per IP. HTTP 429 on excess. A paid plan, which commercial use requires, has no such windows: it has a monthly allowance, and HTTP 403 when Open-Meteo enforces it.

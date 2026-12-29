<div align="center">
  <h1>@cyanheads/open-meteo-mcp-server</h1>
  <p><b>Geocode places, fetch global weather forecasts, historical climate, marine conditions, air quality, and terrain elevation via MCP. STDIO or Streamable HTTP.</b>
  <div>13 Tools</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.8.1-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/open-meteo-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.6.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/open-meteo-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/open-meteo-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.5.0-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/open-meteo-mcp-server/releases/latest/download/open-meteo-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22open-meteo-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Fopen-meteo-mcp-server%22%5D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

<div align="center">

**Public Hosted Server:** [https://open-meteo.caseyjhand.com/mcp](https://open-meteo.caseyjhand.com/mcp)

</div>

---

## Overview

Global weather from Open-Meteo: forecasts, history back to 1940 (reanalysis, archived forecasts, and satellite-measured solar radiation), marine conditions, air quality, probabilistic ensembles, monthly and weekly outlooks, river discharge, and climate projections. Look up any place by name or postal code, pull 15-minute, hourly, and daily variables, and run SQL over large results. No API key is needed for non-commercial use, and a paid Open-Meteo plan is supported.

### Tools

| Tool | Description |
|:---|:---|
| `openmeteo_search_locations` | Resolve a place name or postal code to ranked coordinates with country, region, timezone, and population |
| `openmeteo_get_forecast` | Current conditions and 15-minute, hourly, or daily forecast up to 16 days, with up to 92 past days or a `start_date` / `end_date` range inside that window, from best match or chosen models side by side, plus `_previous_day0`–`_previous_day7` archived forecast runs |
| `openmeteo_get_historical` | Hourly/daily history from the reanalysis archive (1940 to present), archived forecast models, and satellite-measured solar radiation (1983 to present) |
| `openmeteo_get_marine` | Wave, swell, and sea-surface conditions: current, up to 16 forecast days from the default blend or chosen wave models, or an archive range, in metric or imperial units |
| `openmeteo_get_air_quality` | Modeled CAMS pollutants, pollen, and AQI: current, up to 7 forecast days, or an archive range, with optional CAMS `domains` selection |
| `openmeteo_get_elevation` | Copernicus DEM terrain elevation: up to 1,000 coordinate pairs, the first 100 sampled per call with the rest reported for resubmission |
| `openmeteo_get_ensemble` | Probabilistic ensemble forecast up to 35 days: per-member models (up to 64 members) for threshold exceedance odds, or single-column ensemble mean models (`_spread`, WeatherNext 3 `_p10`–`_p90`) for compact uncertainty summaries |
| `openmeteo_get_flood` | GloFAS river discharge: a ~6-month forecast or a date range (accepted from 1984-01-01; discharge begins 1997-01-01), from seamless or chosen v4 models, with optional 50 ensemble members per model and `compare_cells` 3×3 neighborhood ranking |
| `openmeteo_get_climate` | Bias-corrected daily CMIP6 projections, 1950–2050, across 7 documented models |
| `openmeteo_get_seasonal` | Monthly and weekly outlooks as anomalies and probabilities: this month and the next six (ECMWF SEAS5), this week and the next five or six (ECMWF EC46) |
| `openmeteo_dataframe_describe` | List the tables and columns staged on a DataCanvas |
| `openmeteo_dataframe_query` | Run a read-only SQL `SELECT` against staged tables |
| `openmeteo_dataframe_drop` | Remove one staged table or view from a DataCanvas (opt-in) |

The server also publishes an agent skill, `open-meteo-guide` (`skill://open-meteo-guide/SKILL.md`, source in `skills/open-meteo-guide/`): which tool answers which question, plus the gates for exceedance odds, frost, comparisons to a normal, next-month and next-season outlooks, climate shifts, surf spots, river cells, and AQI timing.

## Capability reference

### `openmeteo_search_locations` <sub>tool</sub>

- A bare place `name` ("Paris", "Mount Rainier"), a postal code ("98101"), or a name with one exact qualifier after a comma: a country name, two-letter country code, first-level administrative area, or its abbreviation ("Paris, France", "Springfield, IL"); text after a second comma is ignored and reported in `notice`. An abbreviation that is also a country code reads as the administrative area ("IL" is Illinois, not Israel), so set `country` (ISO 3166-1 alpha-2: two letters, any case, never a country name) for unambiguous country filtering. Landmark coverage varies ("Mount Rainier" resolves; "Sahara Desert" and "Banzai Pipeline" do not). `language` (default `en`) takes a two- or three-letter ISO 639 code, trimmed, lowercased, and cut on `-` or `_` to its primary subtag (`"de-DE"` → `"de"`, `"zh-Hans-CN"` → `"zh"`); blank uses `en`, and an unrecognized value falls back to `en` with a `notice`. `count` default 5, up to 100 (a larger value is lowered to 100 with a notice, or rejected when `OPENMETEO_CLAMP_LIMITS=false`)
- Postal-code coverage is partial and varies by country, whatever the code's format; set `country` with a code, because one code can exist in several countries. A `notice` says which results matched by postal code and whether the matched code is only longer than the one searched
- Whitespace and invisible characters in `name` are cleaned before the search, and a name whose inside changed is tried once as typed when the cleaned one finds nothing, in each language searched. Text before the first comma with no letter or number fails as `blank_name`, before any request
- Each result carries coordinates, an IANA `timezone`, `country` / `country_code`, `admin1` / `admin2`, `population`, and `feature_code`; no match fails as `no_results` (spell out "Mount" and "Fort"; `東京都` needs `language: "ja"`), and an input the geocoder rejects with HTTP 400 fails as `input_rejected`, quoting Open-Meteo's reason
- A `notice` flags a top match with null or sub-100,000 population (unless it matched by postal code), which often means a historic exonym ("Bangalore", "Calcutta")
- A native-script query that misses under a clean `en` selection (omitted, blank, `"EN"`, `"en-US"`) is retried once in the language its script implies; `effective_language` names it when the retry succeeds (`上海` → `zh`), and results come back localized

---

### `openmeteo_get_forecast` <sub>tool</sub>

- At least one of `current_variables`, `hourly_variables`, `minutely_15_variables`, or `daily_variables`, each also accepted as one comma-joined string and under Open-Meteo's own keys `current`, `hourly`, `minutely_15`, `daily`; `forecast_days` 1–16 (7 when omitted), `past_days` 0–92 (default 0), or `start_date` / `end_date` (YYYY-MM-DD) for specific dates inside the window Open-Meteo serves, about 92 days back to 16 ahead
- One window per call: a date range beside `forecast_days` or a non-zero `past_days` fails as `forecast_window_conflict`, a lone date as `date_range_incomplete`, a reversed pair as `date_order_invalid`, and a date outside the window as `date_out_of_range` (upstream's reason names the window; older dates belong to `openmeteo_get_historical`). `current_variables` combines with a range, and the output echoes the `start_date` / `end_date` sent
- 15-minute forecasts: `minutely_15_variables` (alias `minutely_15`) takes the hourly variable set (a daily-only name fails as `variable_wrong_cadence`) and returns `minutely_15` records plus `minutely_15_units`. Native 15-minute values are served only in North America, Central Europe, and France for about 2 days ahead (`best_match`, `ncep_gfs_seamless`, `ncep_hrrr_conus`, `dwd_icon_seamless`, `dwd_icon_d2`, `meteofrance_seamless`); elsewhere, further out, or on `ecmwf_ifs`, `dwd_icon_eu`, `ncep_rrfs_conus`, `ncep_nbm_conus`, and `meteofrance_arome_france_hd`, rows are interpolated from hourly data (splitting hourly accumulations into four equal quarters), and the `notice` says so. Combining `minutely_15_variables` with `hourly_variables` or with any `_previous_dayN` variable in `minutely_15_variables` or `current_variables` fails before any request as `minutely_15_conflict` (make two separate calls). Alone or with `current_variables` it sends 1 request; combined with `daily_variables` it runs 2 concurrent requests so daily aggregates stay unmutated (reporting a snapped coordinate mismatch if the two cells differ)
- Optional `elevation` (−500 to 9,000 m, decimals allowed; `0` for sea level) overrides the terrain DEM elevation. Temperature follows the height (about 0.65 °C per 100 m), and dew point and surface pressure move with it. On most forecast, historical, and ensemble models, rain and snowfall are split again at the adjusted temperature while total precipitation stays the same. A fine-grid model can also answer from a neighboring cell whose height fits better, which can change any variable; `cell_selection: "nearest"` keeps the cell fixed
- Daily variables include `sunrise`, `sunset`, `moonrise`, `moonset`, and `moon_phase` (0 and 1 new moon, 0.25 first quarter, 0.5 full, 0.75 last quarter), on the historical, marine, ensemble, flood, and climate tools too. A null `moonrise` or `moonset` means no such event in the 24 hours that row covers, and the `notice` names those dates
- `cell_selection` (`land`, `sea`, `nearest`) picks the grid cell that answers: omitted, Open-Meteo answers from a land cell, so a point offshore reads on-shore conditions. Set `sea` for a point on the water (wind for sailing, surf, or offshore wind); a point on land keeps the default. The response `latitude` / `longitude` name the cell that answered
- Per-timestamp `hourly` / `minutely_15` / `daily` records with `hourly_units` / `minutely_15_units` / `daily_units`; `current_variables` adds a `current` object from 15-minute data (`interval` 900) plus `current_units`, and takes the hourly names: a daily-only name there fails as `variable_wrong_cadence`
- `tilt` (0–90°, from horizontal) and `azimuth` (−180 to 180°: 0 south, −90 east, 90 west, ±180 north) set the panel plane for `global_tilted_irradiance` and `global_tilted_irradiance_instant`, in hourly, `minutely_15_variables`, and `current_variables`. They are sent only when set. With `tilt` omitted, Open-Meteo computes a horizontal surface, the same irradiance as `shortwave_radiation`, and the `notice` says so; with `tilt` but no `azimuth`, the panel faces south and the `notice` says so
- Omitting `models` reads Open-Meteo `best_match`; `models` compares deterministic models (e.g. `ncep_gfs_seamless`, `ecmwf_ifs025`, `dwd_icon_seamless`; older spellings like `gfs_seamless` still resolve). With 2+ models each hourly, 15-minute, and daily column carries a model-name suffix, and `models` is echoed. `current_variables` takes at most one model (`current_multi_model`). Requesting an ensemble-only mean model (ending in `_ensemble_mean` or `_ensemble_mean_seamless`, other than `ncep_hgefs025_ensemble_mean` and `ncep_aigefs025_ensemble_mean` which serve live forecast data) returns all-null values with a `notice` redirecting to `openmeteo_get_ensemble` across single-model, multi-model, and `current_variables`-only calls
- `evapotranspiration` is `null` where the response shows that Open-Meteo computed it with the wrong sign (NCEP models, `best_match` included) or from no data — across `hourly_variables`, `minutely_15_variables`, and `current_variables` (on a named NCEP model, positive condensation in `current_variables` is also nulled when `hourly_variables` or `minutely_15_variables` in the same response carries a `latent_heat_flux` column summing above 0). The `notice` counts the values withheld for their sign and names what to read instead. On a named NCEP model, standalone `current_variables` and condensation-only series columns leave positive values in place with a condensation caveat notice; `best_match` leaves positive values untouched and stays silent when nothing is withheld. `openmeteo_get_ensemble` and `openmeteo_get_historical` (when `models` includes an NCEP model) apply the same masking
- Models Open-Meteo has discontinued (such as `kma_gdps` or `ncep_nam_conus`) are not advertised but still resolve; when their nulls run past their last data, the `notice` gives the date Open-Meteo lists
- Previous Runs verification: appending `_previous_day0` through `_previous_day7` to any `hourly_variables` or `current_variables` entry (e.g. `temperature_2m_previous_day1`, `temperature_2m_previous_day3`) routes the call automatically to Open-Meteo's Previous Runs API (`OPEN_METEO_PREVIOUS_RUNS_BASE_URL`, most models archived from January 2024) in one request alongside any `daily_variables`, `current_variables`, `models`, and `elevation`. Each row's timestamp is the valid time, `_previous_dayN` is the value predicted N days earlier, and `notice` confirms the routing and says which column holds a `_previous_day0` variable, since Open-Meteo returns it under the plain name (`daily_variables` does not support `_previous_dayN`)
- A regional model with no data at the point is dropped from a multi-model response: the `notice` names it, or, when one model is left with unsuffixed columns, says the values cannot be attributed to a model; when every requested model misses, the call fails as `coverage_gap`
- Prefer `past_days` or a date range over `openmeteo_get_historical` for the last week, where the archive's ERA5 components lag

---

### `openmeteo_get_historical` <sub>tool</sub>

- `start_date` and `end_date` required (YYYY-MM-DD, from 1940-01-01 on the reanalysis archive, or 1983-01-01 when routed to the Satellite Radiation API), plus at least one of `hourly_variables` / `daily_variables`, named as on the forecast tool (a list or one comma-joined string, also under `hourly` / `daily`)
- Optional `elevation` (−500 to 9,000 m, decimals allowed; `0` for sea level) works as on the forecast tool
- `cell_selection` (`land`, `sea`, `nearest`) works as on the forecast tool: omitted, a land cell answers, so a point offshore reads on-shore conditions; `sea` moves it onto the water
- `tilt` and `azimuth` work as on the forecast tool, in `hourly_variables` only
- Omitting `models` reads Best Match (IFS HRES + ERA5 + ERA5-Land, source varies by date); `models` pins a reanalysis source (`ecmwf_ifs`, `era5`, `era5_land`, `era5_seamless`, `era5_ensemble`, `cerra`), an archived forecast model, or a satellite radiation model. The ERA5 family runs about a week behind, `ecmwf_ifs` has no delay, and `cerra` covers Europe only. A discontinued forecast model named here gets the same `notice` as on the forecast tool
- Archived forecast models (8 advertised: `ncep_gfs_seamless`, `ncep_hrrr_conus`, `ukmo_seamless`, `dwd_icon_seamless`, `dwd_icon_d2`, `meteofrance_seamless`, `cmc_gem_seamless`, `ecmwf_ifs025`) serve forecast-only variables that reanalysis lacks past 92 days (`cape`, `visibility`, `uv_index`, `precipitation_probability`, `lifted_index`, `freezing_level_height`, etc.). When a forecast-only variable returns unit `"undefined"` under reanalysis, the `notice` points to archived forecast models here (and, for historical `uv_index`, also to `openmeteo_get_air_quality` with `start_date`/`end_date` from August 2022 under `auto`/`cams_global`)
- Satellite-measured solar radiation: 3 advertised models (`eumetsat_sarah3`, Europe/Africa/South America, 1983 to ~2 days ago; `eumetsat_lsa_saf_msg`, Europe/Africa/South America land, 2025 to today; `noaa_goes19`, North/South America, from 2025-04-08 to today) plus 3 unlisted routed models (`jma_jaxa_himawari`, `jma_jaxa_mtg_fci`, `satellite_radiation_seamless`). Routes automatically to Open-Meteo's Satellite Radiation API (`OPEN_METEO_SATELLITE_BASE_URL`, floor `1983-01-01`) when `models` names at least one satellite model and every entry is a satellite model or `era5` (enabling one-call satellite vs ERA5 comparisons); mixing with any other model stays on `archive-api` with a `notice`. Serves solar radiation variables only (with `tilt`, `azimuth`, and `elevation`); non-radiation variables return unit `"undefined"` with a notice pointing to reanalysis models
- When `models` includes an NCEP forecast model (`ncep_*` or `gfs*`), applies the same `evapotranspiration` null-masking and condensation caveat notices as `openmeteo_get_forecast` (offering `dwd_icon_seamless (from November 2022 on)` alongside `latent_heat_flux` and `et0_fao_evapotranspiration`); reanalysis and non-NCEP models send no extra `latent_heat_flux` variable
- Output echoes `models` and the returned `date_range`, which spans the hourly timestamps (offset-suffixed) when hourly rows came back and the daily dates otherwise; with 2+ models each column carries a model-name suffix. A model with no data at the point (`cerra` outside Europe) is dropped from a multi-model response; the `notice` names it, or, when one model is left with unsuffixed columns (`era5,cerra`), says the values cannot be attributed to a model. When Best Match or `ecmwf_ifs` returns non-null weather values past Open-Meteo's response time or for an in-progress/future local day, `notice` flags those forecast rows

---

### `openmeteo_get_marine` <sub>tool</sub>

- One window per call: `forecast_days` 1–16 (upstream default 7) with `past_days` 0–92, or a `start_date` / `end_date` archive range back to at least 2022. Mixing them fails as `forecast_window_conflict`, a lone date as `date_range_incomplete`, and a date outside the range upstream accepts as `date_out_of_range`
- At least one of `current_variables`, `hourly_variables`, or `daily_variables` (wave height, period, and direction, swell, sea-surface temperature); sheltered water returns near-zero waves, a point well inland returns nulls (named in the `notice`), a land point near the coast is answered from a nearby sea cell with real values and no notice (check the response's `latitude` / `longitude` is the water you meant), and `ocean_current_velocity` is null off the open ocean
- `current_variables` takes the hourly names and adds a `current` object from 15-minute data (`interval` 900) plus `current_units`, alongside either window; a daily name there fails as `variable_wrong_cadence`
- Omitting `models` reads the `best_match` blend, whose wave data runs about 9 days: later days come back null and the `notice` says where the data ends. `models` takes the ten marine models (`best_match`, `meteofrance_wave`, `meteofrance_currents`, `ecmwf_wam`, `ecmwf_wam025`, `ncep_gfswave025`, `ncep_gfswave016`, `ewam`, `gwam`, `era5_ocean`) to reach further (`ncep_gfswave025` runs 16 days) or to compare wave models; with 2+ models each hourly and daily column carries a model-name suffix. A regional model with no data at the point is dropped from a multi-model response and the `notice` names it; when every model misses, the call fails as `coverage_gap`. `current_variables` takes at most one model (`current_multi_model`)
- `length_unit` (`metric` / `imperial`) sets every height, `sea_level_height_msl` included, in m or ft; `wind_speed_unit` (`kmh`, `mph`, `ms`, `kn`) sets `ocean_current_velocity`; `temperature_unit` (`celsius` / `fahrenheit`) sets `sea_surface_temperature`. Open-Meteo converts the values, and the `*_units` maps label them (`mph` reads `mp/h`)

---

### `openmeteo_get_air_quality` <sub>tool</sub>

- One window per call: `forecast_days` 1–7 (upstream default 5) with `past_days` 0–92, or a `start_date` / `end_date` archive range. The `cams_global` archive begins in August 2022 (`us_aqi` starts a day later), while `cams_europe` serves earlier European archive dates (e.g. `2021-07-01`). Same `forecast_window_conflict`, `date_range_incomplete`, and `date_out_of_range` rejections as the marine tool
- Optional `domains` (`auto`, `cams_global`, `cams_europe`) selects a CAMS domain instead of upstream's automatic choice (`cams_europe` inside Europe, `cams_global` elsewhere). `cams_global` carries no pollen (requesting pollen under it emits a domain-specific notice); `cams_europe` serves pollen and earlier European archive dates and fails as `coverage_gap` outside Europe. Output echoes `domains` when set
- At least one of `current_variables` (a `current` object, `interval` 3600) or `hourly_variables`: PM2.5, PM10, NO2, SO2, O3, CO, dust, pollen, European and US AQI. Pollen is modeled for Europe only (`cams_europe`), in pollen season; elsewhere or under `cams_global` it comes back null and the `notice` names it
- `data_source: "CAMS"` marks every response as modeled grid data, not station measurements

---

### `openmeteo_get_elevation` <sub>tool</sub>

- Parallel `latitudes[]` / `longitudes[]` arrays of up to 1,000 pairs; unequal lengths fail as `coordinate_count_mismatch`, compared on the full arrays
- Samples the first 100 pairs (the Elevation API's per-request limit) in one upstream request; `unprocessed_count` says how many were left and `next_offset` is where to resume — resubmit `latitudes.slice(next_offset)` and `longitudes.slice(next_offset)` until `next_offset` is `null`. A call of 100 or fewer returns `0` / `null`. On the free API each sampled pair counts as one call against the per-IP limits (600 a minute), so a seventh 100-pair slice inside one minute comes back `rate_limited`
- `elevations[]` in input order, each `{ latitude, longitude, elevation_m }` from the Copernicus DEM (~90 m); `elevation_m` is `null` where the DEM has no value (latitude 90), without failing the rest of the call

---

### `openmeteo_get_ensemble` <sub>tool</sub>

- At least one of `hourly_variables` / `daily_variables`; `forecast_days` 1–35 (default 7), `past_days` 0–92. Most models end within 16 days (`ncep_gefs05` runs to about day 34); past that, columns are null and the `notice` says where data ends
- `models` takes one ensemble name or several as an array (one comma-joined string also works; e.g. `ecmwf_ifs025_ensemble`, 51 members; `gem_global_ensemble`, 21); omitted or empty selects `ecmwf_ifs025_ensemble`, echoed in `model`. With several, every column ends in `_<model>` (`<variable>_<model>` for a control run, `<variable>_memberNN_<model>` for a member), `model` lists the names comma-joined, `member_count` sums their members, and the `notice` gives each model's member count. Blank segments drop and a repeated name counts once
- Ensemble mean models (5 advertised: `google_weathernext3_ensemble_mean`, `ecmwf_ifs025_ensemble_mean`, `ecmwf_aifs025_ensemble_mean`, `ncep_gefs025_ensemble_mean`, `dwd_icon_eps_ensemble_mean_seamless`) return one column per variable without individual member fan-out (`member_count` is omitted when only mean models are requested, and multi-mean-model responses note there is no `member_count`). In `hourly_variables`, append `_spread` (standard deviation; temperature spreads stay in `K` under `fahrenheit`) on mean models, or `_p10`, `_p25`, `_p50`, `_p75`, `_p90` on `google_weathernext3_ensemble_mean` only (`google_weathernext3_ensemble_mean` has no `precipitation_spread`, returning unit `"undefined"` and nulls — use `precipitation_p10`–`_p90` or another mean model). Plain `daily_variables` work on mean models without suffixes; suffixed daily names fail upstream. Arbitrary threshold exceedance odds still require per-member models
- `evapotranspiration` applies the same NCEP null-masking and condensation caveat notices as `openmeteo_get_forecast` (across both per-member and ensemble mean NCEP models, pointing to `latent_heat_flux` and `et0_fao_evapotranspiration`)
- The discontinued `bom_access_global_ensemble` is not advertised but still resolves, and the `notice` says why it has no data
- Optional `elevation` (−500 to 9,000 m, decimals allowed; `0` for sea level) works as on the forecast tool
- `cell_selection` (`land`, `sea`, `nearest`) works as on the forecast tool: omitted, a land cell answers; the response `latitude` / `longitude` name the cell that answered
- `tilt` and `azimuth` work as on the forecast tool, in `hourly_variables` only; every member column moves with them
- Each variable on per-member models returns per-member columns (`temperature_2m_member01`, …) across up to 64 members; `member_count` excludes the control run. When no named model covers the point (a regional model alone outside its area), the call fails as a non-retryable input error (`coverage_gap`); switch to a global model. A regional model named beside one that does cover the point is left out of the response and the `notice` reports it; when only one model is left, Open-Meteo returns its columns without a model suffix and the `notice` says the values cannot be attributed to a model

---

### `openmeteo_get_flood` <sub>tool</sub>

- `daily_variables` required, all in m³/s: `river_discharge` plus the statistics `river_discharge_mean` / `_median` / `_min` / `_max` / `_p25` / `_p75`, which carry ensemble spread on forecast-run days and repeat `river_discharge` on reanalysis days
- One mode per call: `forecast_days` 1–210 (the current GloFAS run reaches about six months; later days are null), or a `start_date` / `end_date` range accepted from 1984-01-01, though discharge begins 1997-01-01 and earlier days are null. Mixing them fails as `forecast_days_conflict`, a lone date as `date_range_incomplete`, a date outside the range upstream accepts as `date_out_of_range`
- Omitting `models` reads `seamless_v4`: `consolidated_v4` reanalysis before 2023-08-05, `forecast_v4` runs from then on. `models: ["consolidated_v4"]` reads the reanalysis from 1997-01-01 through 2025-05-31 (null outside that span, and on `forecast_days`); `forecast_v4` starts 2023-06-01. Output echoes `models`; with 2+ models each column carries a model-name suffix, and the `notice` names null spans
- `ensemble: true` (default `false`) adds `river_discharge_member01` … `river_discharge_member50` per model beside `river_discharge`, their control run, for the odds of an arbitrary discharge threshold the fixed statistics cannot answer. `member_count` is 50 per model, summed across models. Only `river_discharge` fans out, so it is added to `daily_variables` when missing and the `notice` says so; a member column is never requested by name (`river_discharge_member01` fails as `invalid_variable`). Read members with `forecast_days`: on a date range they carry spread only on days of the current GloFAS run, and are null on reanalysis days and track `river_discharge` on past forecast-run days
- `timezone` defaults to `"GMT"` (preserving original daily model dates); a positive UTC offset labels each daily model value one day after its model date and emits a `notice`, while sun and moon variables keep their own date
- Discharge comes from the GloFAS 0.05° grid cell nearest the coordinate, not reliably the cell on the river you mean. Set `compare_cells: true` (default `false`) to rank the 3×3 neighborhood of 0.05° cells around the answering cell in `nearby_cells` (`latitude`, `longitude`, `river_discharge_mean`, `river_discharge_max`, `max_date` — window summaries of daily `river_discharge`, distinct from the ensemble-statistic variables), largest mean first (nulls last). Reuses the answering cell's `river_discharge` when already fetched (including via `ensemble: true`), sending one extra multi-location request for 8 neighbors (9 otherwise; 5 or 6 at the north pole or -60° south grid edge) that carries 8× or 9× a single-cell call's quota weight (scaling with window length), using the same window, primary model, and resolved timezone. `daily` stays answering-cell only, and `nearby_cells` is always returned whole (not staged to DataCanvas). Null outside GloFAS coverage

---

### `openmeteo_get_climate` <sub>tool</sub>

- `start_date` / `end_date` within 1950-01-01 to 2050-12-31 and `daily_variables` required (the API is daily-only); 7 documented CMIP6 `models`, e.g. `CMCC_CM2_VHR4`, `MRI_AGCM3_2_S`
- An omitted or blank `models` reads `MRI_AGCM3_2_S` alone, and `models` in the response names it; the spread across models comes from naming several. With 2+ models each variable is suffixed with the model name; a single or omitted model returns plain names. A variable a model doesn't carry comes back null
- Optional `elevation` (−500 to 9,000 m, decimals allowed; `0` for sea level) moves temperature with height and can change which cell answers, as on the forecast tool
- `cell_selection` (`land`, `sea`, `nearest`) works as on the forecast tool, except that the response `latitude` / `longitude` can stay the same while the values change with it, so they do not show which cell answered
- `timezone` defaults to `"GMT"` (preserving original daily model dates); a positive UTC offset labels each daily model value one day after its model date and emits a `notice`, while sun and moon variables keep their own date

---

### `openmeteo_get_seasonal` <sub>tool</sub>

- At least one of `monthly_variables` (this month and the next six, ECMWF SEAS5) or `weekly_variables` (this week and the next five or six, ECMWF EC46), each also accepted as one comma-joined string and under Open-Meteo's own keys `monthly`, `weekly`
- `_anomaly` variables are departures from the model's own climatology. Only `weekly_variables` serves probabilities (`temperature_2m_anomaly_gt0`, `precipitation_anomaly_gt10`, …) and the `_efi` / `_sot` indices. The values are not bias-corrected and each describes an area about 36 km across
- `monthly` records are dated by the first of the month and `weekly` records by their Monday, both in GMT. The current period is included and is still a forecast; periods where every requested variable is null are left out
- `temperature_unit`, `wind_speed_unit`, and `precipitation_unit` as on the forecast tool; temperature anomalies stay in K under `fahrenheit`
- Five names whose values contradict them fail as `variable_mislabeled`, naming the replacement: `sea_surface_temperature_mean`, `wind_speed_100m_anomaly`, `wind_direction_10m_anomaly`, `wind_direction_100m_anomaly`, and `wind_speed_10m_anomaly` in `weekly_variables`. A name served only in the other list fails as `variable_wrong_cadence`
- `sea_surface_temperature_anomaly` has values on open water only; on land the `notice` says to move the point
- Results are returned whole: there are no `timezone`, `models`, `elevation`, `cell_selection`, or date inputs, and no DataCanvas staging

---

### `openmeteo_dataframe_describe` <sub>tool</sub>

- Takes the `canvas_id` a spilled or explicitly staged weather tool returned; lists each table's `name`, `kind`, `row_count`, and columns (name, type, nullability), plus the canvas `expires_at`
- Fails as `canvas_not_enabled` when canvas is off, or `canvas_not_found` when the ID is unknown, past its 24-hour sliding TTL, or reclaimed after 10 idle minutes by an HTTP server without authentication that reached its canvas limit

---

### `openmeteo_dataframe_query` <sub>tool</sub>

- `canvas_id` plus a read-only `SELECT` against the staged `table_name`; `rows` holds the first `limit` rows (default 25, each whole, values never cut). A larger `limit`, however large, returns at most 10,000 rows (or `CANVAS_DEFAULT_ROW_LIMIT` when lower) and a `notice` says so. `row_count` is the exact total and `truncated` is `true` when it exceeds `rows`; page with `OFFSET <rows.length>` under an `ORDER BY`
- A page's size rests on `limit` and the columns selected, so from a member-suffixed ensemble table select the columns the question needs rather than `SELECT *`. One response carries at most 8,000,000 characters of row data (the rows written as JSON, a character that needs escaping counted at its escaped length); a larger page is refused as `result_too_large`, never cut, and the message says how many leading rows fit
- If the count fails or runs past 5 seconds, rows still return, `row_count` is a lower bound, and `count_error` names the reason (e.g. `count_timeout`)
- Fails as `canvas_not_enabled`, `canvas_not_found`, `missing_table`, `invalid_sql`, `system_catalog_access` (system catalogs are blocked, and so is a DuckDB metadata view's name such as `pg_class` used as a column alias, CTE name, or table alias), or `result_too_large`. An error message relayed from the query engine is cut to 2,000 characters, keeping its code and `reason`

---

### `openmeteo_dataframe_drop` <sub>tool</sub>

- Off by default: listed as disabled until `OPENMETEO_DATAFRAME_DROP_ENABLED=true`
- `canvas_id` plus the exact `table_name` from `openmeteo_dataframe_describe`; removes that one table or view and returns `dropped` and the `remaining_tables`. A name that is not staged returns `dropped: false`, so a repeated drop is safe
- Fails as `canvas_not_enabled`, `canvas_not_found`, or `invalid_table_name` (not a plain SQL identifier, or a reserved keyword)

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

Open-Meteo-specific:

- No API key for non-commercial use; commercial use requires a paid Open-Meteo plan, which `OPEN_METEO_API_KEY` turns on (see [Paid plans](#paid-plans))
- Columnar API responses reshaped into per-timestamp records with `*_units` maps, on the same variable names across forecast and archive
- DataCanvas spillover and explicit staging on every weather tool but `openmeteo_get_seasonal`: with `CANVAS_PROVIDER_TYPE=duckdb` (the default) an over-budget result spills to a DuckDB table (`canvas_id`, `table_name`, `truncated: true`), and passing `stage: true` or an existing `canvas_id` stages inline-sized results too (`canvas_id`, `table_name`, `truncated: false`); an unknown or expired `canvas_id` stages on a fresh canvas with a `notice`; if explicit inline staging cannot run (canvas disabled, a `current_variables`-only call with no hourly, 15-minute, or daily rows, or a lost `canvas_id` while the canvas limit leaves no room for a new one), all inline rows still return with a `notice`. With `none`, an over-budget result returns a bounded preview and `truncated: true`
- `models` on the forecast, historical, marine, ensemble, climate, and flood tools is not an allowlist, so a model Open-Meteo adds later works without a server update

Agent-friendly output:

- Location-first workflow: `openmeteo_search_locations` returns the IANA `timezone` alongside coordinates, ready for the `timezone` input of every weather tool that has one (default `auto` on forecast, historical, marine, air quality, and ensemble; `GMT` on flood and climate to preserve original daily model dates)
- Variable and model lists take an array or one comma-joined string (`"temperature_2m,precipitation"`), and a comma inside an array element splits the same way; the `*_variables` fields also answer to Open-Meteo's own `current`, `hourly`, `minutely_15`, `daily`, `monthly`, and `weekly` keys where the tool has the field, and `forecast_days` to `days` on the forecast tool. `openmeteo_search_locations` takes `query`, `countryCode`, and `limit` for `name`, `country`, and `count`
- An optional field sent as `""`, as a form client does for one left empty, reads as unset on every read-only tool
- Offset-suffixed times: hourly and 15-minute `time`, `current.time`, and daily `sunrise`, `sunset`, `moonrise`, and `moonset` are ISO 8601 with the UTC offset their own instant observes in the response `timezone` (`2026-11-01T01:00-08:00`), so a daylight-saving change inside the window reads correctly and a repeated fall-back hour or quarter-hour stays distinct rows. The forecast, historical, marine, air-quality, and ensemble tools return `utc_offset_seconds`, the offset Open-Meteo applied when it answered, at which it bounds every daily row, so the `notice` names the dates whose daily aggregates do not run midnight to midnight local time. Daily `time` stays `YYYY-MM-DD`. A time zone the runtime cannot resolve (`EST5EDT`), or one this server's time-zone data gives another offset than Open-Meteo applied when it answered, renders every time at `utc_offset_seconds`, and the `notice` says so. On a date the sun stays up or down, daily `sunrise` and `sunset` are 00:00 at that offset, not events, and the `notice` names the dates
- Typed rejections: `variable_wrong_cadence` (names the correct field), `minutely_15_conflict` (`minutely_15_variables` combined with `hourly_variables` or `_previous_dayN`), `request_too_large` (names the inputs to narrow), `request_too_long` (HTTP 414: the URL built from a call's text inputs is longer than Open-Meteo accepts; the recovery names the inputs to shorten), `input_rejected` (Open-Meteo's HTTP 400 on the geocoding or elevation endpoint, quoting its reason), `coverage_gap` (a coordinate outside the dataset's grid or the model's domain), `date_out_of_range` (a date outside the range the forecast, archive, marine, air-quality, climate, or flood endpoint accepts), and `rate_limited`; only `Too many concurrent requests` is retried first. An outage that outlasts three attempts fails as `upstream_unavailable`, or `upstream_timeout` when the last attempt timed out. `upstream_rejected` is a redirect that was not followed, or a 4xx from the configured endpoint, or a layer in front of it, that is not an input rejection, an over-long request, or a request timeout; it fails on the first attempt and is not retried. With a paid plan, `api_key_rejected`, `plan_required`, and `plan_quota_exhausted` say what Open-Meteo refused about the key (see [Paid plans](#paid-plans)). A text input holding a lone UTF-16 surrogate is rejected before any request, naming the field
- The server adds no request URL, API key, or base-URL credentials to an error or a log
- One `notice` per response for what the data alone won't show: unserved variable names, nulls outside a dataset's coverage, and where spilled rows went

## Getting started

Connect to the hosted instance, no install:

```sh
claude mcp add --transport http open-meteo-mcp-server https://open-meteo.caseyjhand.com/mcp
```

Or run it locally:

```sh
claude mcp add open-meteo-mcp-server -- npx -y @cyanheads/open-meteo-mcp-server
```

For other clients, add this to the MCP config file:

```json
{
  "mcpServers": {
    "open-meteo-mcp-server": {
      "command": "npx",
      "args": ["-y", "@cyanheads/open-meteo-mcp-server"]
    }
  }
}
```

No API key is required for non-commercial use; commercial use requires a [paid Open-Meteo plan](#paid-plans). For Docker or a source build, see [Running the server](#running-the-server).

## Configuration

Every variable is optional. A `*_BASE_URL` must be an `http://` or `https://` URL without a `#fragment`, and an invalid value in any variable stops startup with a message naming it. A base URL can carry percent-encoded credentials (`https://user:password@host`), which are sent to that base URL as HTTP Basic auth.

| Variable | Description | Default |
|:---|:---|:---|
| `OPEN_METEO_API_KEY` | API key of a paid Open-Meteo plan. See [Paid plans](#paid-plans). | unset (free API) |
| `OPEN_METEO_API_BASE_URL` | Forecast and elevation API base URL. | `https://api.open-meteo.com` |
| `OPEN_METEO_ARCHIVE_BASE_URL` | Historical archive API base URL. | `https://archive-api.open-meteo.com` |
| `OPEN_METEO_MARINE_BASE_URL` | Marine API base URL. | `https://marine-api.open-meteo.com` |
| `OPEN_METEO_AIR_QUALITY_BASE_URL` | CAMS air quality API base URL. | `https://air-quality-api.open-meteo.com` |
| `OPEN_METEO_GEOCODING_BASE_URL` | Geocoding API base URL. | `https://geocoding-api.open-meteo.com` |
| `OPEN_METEO_ENSEMBLE_BASE_URL` | Ensemble API base URL. | `https://ensemble-api.open-meteo.com` |
| `OPEN_METEO_FLOOD_BASE_URL` | GloFAS flood API base URL. | `https://flood-api.open-meteo.com` |
| `OPEN_METEO_CLIMATE_BASE_URL` | CMIP6 climate API base URL. | `https://climate-api.open-meteo.com` |
| `OPEN_METEO_PREVIOUS_RUNS_BASE_URL` | Previous Runs API base URL (archived forecast runs by lead day). | `https://previous-runs-api.open-meteo.com` |
| `OPEN_METEO_SEASONAL_BASE_URL` | Seasonal Forecast API base URL (monthly and weekly outlooks). | `https://seasonal-api.open-meteo.com` |
| `OPEN_METEO_SATELLITE_BASE_URL` | Satellite Radiation API base URL (satellite-measured solar irradiance). | `https://satellite-api.open-meteo.com` |
| `CANVAS_PROVIDER_TYPE` | `duckdb` stages over-budget and explicitly staged (`stage: true` / `canvas_id`) weather results on a DataCanvas and enables the dataframe tools; `none` returns a bounded preview on spill. | `duckdb` |
| `OPENMETEO_DATAFRAME_DROP_ENABLED` | `true` makes `openmeteo_dataframe_drop` callable; otherwise it is listed as disabled. | `false` |
| `OPENMETEO_CLAMP_LIMITS` | `true` lowers an `openmeteo_dataframe_query` `limit` above its per-call cap or an `openmeteo_search_locations` `count` above 100 to the cap with a notice, and leaves weather tool variable and model lists uncapped; `false` advertises each cap (and legacy weather variable/model list caps) as maximums and rejects larger values. | `true` |
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http`. | `stdio` |
| `MCP_HTTP_PORT` | HTTP server port. | `3010` |
| `MCP_SESSION_MODE` | HTTP session mode: `stateless`, `stateful`, or `auto`. | `stateless` |
| `MCP_AUTH_MODE` | Authentication: `none`, `jwt`, or `oauth`. | `none` |
| `MCP_LOG_LEVEL` | Log level (`debug`, `info`, `notice`, `warning`, `error`). | `info` |
| `LOGS_DIR` | Directory for log files (Node.js only). A relative path resolves against the application root, which for an installed server is the server package's own directory. | `<app-root>/logs` |
| `STORAGE_PROVIDER_TYPE` | Storage backend: `in-memory`, `filesystem`, `supabase`, `cloudflare-kv/r2/d1`. | `in-memory` |
| `OTEL_ENABLED` | Enable [OpenTelemetry](https://github.com/cyanheads/mcp-ts-core/tree/main/docs/telemetry). | `false` |
| `MCP_USAGE_REPORTING` | **Off unless set to `true`.** Opt in to a daily summary of tool-call counts, failure types, and latency, sent to the server's author. Never includes argument values, results, or error messages. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |

See [`.env.example`](./.env.example) for the full list of optional overrides.

### Paid plans

The free API is the default and covers non-commercial use. Commercial use requires a [paid Open-Meteo plan](https://open-meteo.com/en/pricing): set `OPEN_METEO_API_KEY` to its key, and every request goes to Open-Meteo's `customer-` hosts with the key in a header.

- `openmeteo_get_historical`, `openmeteo_get_climate`, `openmeteo_get_ensemble`, `openmeteo_get_seasonal`, and `_previous_dayN` variables on `openmeteo_get_forecast` need the Professional plan or higher. On a smaller plan they fail as `plan_required`
- Every caller of a shared deployment spends the operator's monthly allowance, so put [authentication](#configuration) in front of a public one
- The key is sent only to hosts under `open-meteo.com`. A base URL on any other host, such as a proxy or a self-hosted Open-Meteo, is used as written and never receives it

### Usage reports

Usage reports (telemetry) are **off by default**. Nothing is sent unless you set `MCP_USAGE_REPORTING=true`, and `DO_NOT_TRACK` is respected: any value other than `0`, `false`, `no`, or `off` keeps reports off.

When on, the server sends a summary to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown: tool-call counts, failure types, latency, the server and runtime versions, OS, and CPU architecture. It identifies the install only by a keyed hash of a random ID and never includes argument values, results, error messages, environment values, or hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

## Running the server

### Local development

Requires [Bun v1.5.0](https://bun.sh/) or higher (or Node.js v24+).

- **Clone and install:**

  ```sh
  git clone https://github.com/cyanheads/open-meteo-mcp-server.git
  cd open-meteo-mcp-server && bun install
  ```

- **Build and run:**

  ```sh
  # One-time build
  bun run rebuild

  # Run the built server
  bun run start:stdio
  # or
  bun run start:http
  ```

- **Run checks and tests:**

  ```sh
  bun run devcheck   # Lint, format, typecheck, security
  bun run test       # Vitest test suite
  bun run lint:mcp   # Validate MCP definitions against spec
  ```

### Docker

```sh
docker run --rm -p 3010:3010 ghcr.io/cyanheads/open-meteo-mcp-server:latest
```

The image defaults to HTTP transport, stateless session mode, and logs to `/var/log/open-meteo-mcp-server`. To run it over stdio from an MCP client, use `"command": "docker"` with `"args": ["run", "-i", "--rm", "-e", "MCP_TRANSPORT_TYPE=stdio", "ghcr.io/cyanheads/open-meteo-mcp-server:latest"]`. To build locally, `docker build -t open-meteo-mcp-server .`; OpenTelemetry peer dependencies are installed by default — build with `--build-arg OTEL_ENABLED=false` to omit them.

## Project structure

| Directory | Purpose |
|:---|:---|
| `src/index.ts` | `createApp()` entry point — registers tools, initializes the Open-Meteo service and DataCanvas. |
| `src/config` | Server-specific environment variable parsing and validation with Zod. |
| `src/mcp-server/tools/definitions` | Tool definitions (`*.tool.ts`), one file per tool. |
| `src/mcp-server/tools` | Shared tool helpers — model catalog, cadence validation, columnar reshape, offset-suffixed instants, spillover, response notices. |
| `src/services/open-meteo` | HTTP client for the Open-Meteo APIs — retry, error classification, coverage-gap rejection. |
| `src/services/canvas-accessor.ts` | DataCanvas accessor shared by the spill-capable tools. |
| `skills/` | Agent skill published over MCP and in the npm package, Docker image, and `.mcpb` bundle (`open-meteo-guide`). |
| `tests/` | Unit, integration, fuzz, and smoke tests. |

## Development guide

See [`CLAUDE.md`](./CLAUDE.md) for development guidelines and architectural rules. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for request-scoped logging, `ctx.state` for tenant-scoped storage
- Register new tools in the `tools[]` array in `src/index.ts`
- Wrap external API calls: validate raw → normalize to domain type → return output schema; never fabricate missing fields

## Attribution

Weather data by [Open-Meteo.com](https://open-meteo.com/), licensed [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).

## Contributing

Issues are welcome. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

## License

Apache-2.0 — see [LICENSE](LICENSE) for details.

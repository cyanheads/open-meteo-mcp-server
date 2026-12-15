---
name: open-meteo-guide
description: Tool choice, gates, and workflows for the openmeteo_* weather tools, covering threshold odds from the ensemble, frost, anomalies against a normal, 2050 projections, surf spots, river flood outlooks, and air quality for a set hour. Use before answering a weather, climate, marine, river, or air-quality question from openmeteo_* output, above all a probability, a comparison to normal or to the past, or a question about one beach or river.
license: Apache-2.0
metadata:
  author: cyanheads
  version: "1.0.4"
---

## Scope

Modeled, gridded data from Open-Meteo, keyless: deterministic and ensemble forecasts, the reanalysis archive, marine waves, CAMS air quality, GloFAS river discharge, CMIP6 climate projections, terrain elevation, and a place geocoder (populated places, countries, and some landmarks). Not here: official watches and warnings, station observations, and weather forecasts past the ensemble's 35-day ceiling. For next month's or next season's weather, say no tool covers it; never substitute a climate projection.

| The question | Tool | Not |
|:--|:--|:--|
| What will it do (one expected value) | `openmeteo_get_forecast` | — |
| What was forecast N days ahead (fixed-lead verification) | `openmeteo_get_forecast` with `_previous_day0`–`_previous_day7` | `openmeteo_get_historical` alone |
| How likely is X, or above a threshold | `openmeteo_get_ensemble` | `precipitation_probability` on the forecast |
| What happened, or how it compares to normal | `openmeteo_get_historical`, one pinned model | `openmeteo_get_climate` |
| How the climate shifts by the 2040s | `openmeteo_get_climate`, several models | the archive as the baseline |
| Waves and swell; wind for them | `openmeteo_get_marine`; `openmeteo_get_forecast` | — |
| River flow and flood odds | `openmeteo_get_flood` | — |
| Pollutants, AQI, pollen (`cams_europe` only; null elsewhere or under `cams_global`, with a coverage notice) | `openmeteo_get_air_quality` (`domains` to pin CAMS domain) | — |

## Identifiers

- **Coordinates** come from `openmeteo_search_locations`, which accepts a bare name or one exact comma qualifier ("Paris, France", "Springfield, IL"; an abbreviation that is also a country code reads as the administrative area — "IL" is Illinois, not Israel — so use `country` for unambiguous country filtering). It indexes populated places, countries, and some landmarks, though landmark coverage varies ("Mount Rainier" resolves, while "Banzai Pipeline" and "Sahara Desert" return `no_results`). When a landmark or surf break misses, geocode the nearest town, then move the coordinate onto the water or the river channel (Gates 5 and 6).
- **The served cell.** Each weather response's `latitude`/`longitude` is the grid cell that answered, not the input, and it can sit kilometres away: `era5` (0.25° grid) answered Seattle from 47.5, −122.25. Forecast, historical, ensemble, and climate answer from a land cell unless `cell_selection` says otherwise, so a point on the water reads on-shore conditions: set `cell_selection: "sea"` for one (Gate 5). On climate the response coordinate can stay the same while the values change with `cell_selection`, so it does not name the cell that answered. Once a marine or flood cell is chosen, send that served coordinate on every follow-up call so all the numbers come from one cell.
- **`canvas_id` and `table_name`** come from a response that spilled (`truncated: true`) or was staged explicitly with `stage: true` or an existing `canvas_id` (`truncated: false` alongside `canvas_id` and `table_name`, when DataCanvas is enabled and hourly/daily rows exist).

## Gates

1. **Odds come from the ensemble.** `precipitation_probability` is the chance of more than 0.1 mm in the preceding hour, and daily `precipitation_probability_max` is the highest hourly value of the day. Neither answers "more than 20 mm" or "a wet day". For a threshold, count ensemble values over it (Workflows). In one probe the default forecast gave 21.8 mm and a 74 % maximum hourly probability for a day on which 5 of 51 ensemble values passed 20 mm.
2. **Frost is a surface question.** `temperature_2m_min` is air at 2 m. Request hourly `soil_temperature_0cm` (the surface temperature on land) beside it before saying "no frost": one probe returned daily minima of 0.6 °C and 1.0 °C while the surface fell to −0.7 °C and −1.8 °C. For the odds of an air frost, count ensemble `temperature_2m_min` members below 0.
3. **A projection is not a forecast.** `openmeteo_get_climate` returns a plausible value for any date to 2050 (it answered 2027-07-01 with no warning), and its models disagree by several degrees on a single day (5.1 to 12.7 °C at one point on 2041-01-01). Never read a date, a month, or a season from it. Compare multi-year windows only, take each model's change against its own baseline window, and report the range across models.
4. **One model across a comparison.** The archive's default blend changes source by date, and sources differ by more than a degree on the same day (`era5` 20.5 °C, `ecmwf_ifs` 18.8 °C). Pin one archive model for the baseline and the period you compare to it. An ERA5-family pin leaves the last week or so null; on 2026-10-28, `era5` ended at 2026-10-21. End the comparison at the date the notice names, on a short window as on a long one; never splice in another model or forecast `past_days`. Under Best Match or `ecmwf_ifs`, an archive window reaching today can carry forecast values for hours past Open-Meteo's response time or for an in-progress or future local day, and the response notice flags those rows. Not every archive model reaches 1940: `era5_land` returned nulls for July 1945 where `era5` had values. Pick the model by the variable, since a model that does not carry one returns it with a real unit and all nulls, and the notice then names that model. As measured for 2020-06 at 42.03, −93.62 and 52.52, 13.41: `era5_land` carries no precipitation, rain, snowfall, wind speed or gusts, shortwave radiation, `et0_fao_evapotranspiration`, `sunshine_duration`, or `weather_code` in either cadence, and no hourly `cloud_cover` or `surface_pressure` (`precipitation_hours` is null-masked wherever paired `precipitation_sum` is null — including `era5_land`, ERA5 lag, and past-horizon cutoff days), so a sibling variable with values is no sign the window is covered. `ecmwf_ifs` serves daily `temperature_2m_max` and `temperature_2m_min` only after its archive begins (returning nulls on earlier dates such as 2020-06). `era5_seamless` served every variable tested.
5. **Check the marine cell.** A coastal land point does not come back null. It is answered from a nearby sea cell: an inland point in Anaheim (33.80, −117.85) returned real waves from 33.708, −117.958. Only points far inland return nulls. Close to shore, neighbouring cells differ: two cells about 8 km apart off Huntington Beach gave swell of 10.3 s from 224° and 7.4 s from 274°. Place the coordinate just offshore of the break, confirm the served cell is the one you meant, and compare one neighbouring offshore cell before you commit.
6. **Check the river's magnitude.** GloFAS cells sit on a 0.05° grid (snapped values such as 50.925, 6.975), and the cell that answers is not reliably the biggest river nearby. Downtown Cologne (50.94, 6.96) is answered by a cell carrying a few m³/s, while the cell 0.05° west carries over 1,000 m³/s, the Rhine. If the discharge is orders of magnitude below what the named river carries, try neighbouring cells in 0.05° steps across the channel and keep the one that fits.
7. **The AQI looks backward.** `us_aqi` and the `us_aqi_*` sub-indices average over preceding hours: 24 h for particulates, and for ozone the higher of the hourly and 8 h values. In one probe `us_aqi_pm2_5` fell from 30 to 22 while hourly `pm2_5` rose from 1.4 to 2.6 μg/m³. For conditions at a given hour, read the hourly concentrations (`pm2_5`, `ozone`) for that hour alongside the index. The scales also differ: `us_aqi` 0–50 is good, while `european_aqi` 20–40 is only "fair". Use `domains` (`"auto"`, `"cams_global"`, `"cams_europe"`) when domain consistency matters: `cams_global` begins in August 2022 and carries no pollen, while `cams_europe` serves pollen and earlier European archive dates (e.g. 2021-07-01) and fails as `coverage_gap` outside Europe.

## Workflows

### Exceedance odds ("chance of more than 20 mm on Saturday", "will it freeze")

Call `openmeteo_get_ensemble` with only the daily variable you need (`precipitation_sum`, `temperature_2m_min`) and `forecast_days` that reach the day. Each row carries the unsuffixed control column plus `_member01` and up: the default `ecmwf_ifs025_ensemble` gives 51 values per row, and `member_count` reports 50 because it leaves out the control. Naming several `models` (an array) ends every column in its model (control `<variable>_<model>`, members `<variable>_memberNN_<model>`) and makes `member_count` the sum across models, so count each model's values separately. Probability = values past the threshold ÷ non-null values in that row. A small pull returns inline, so count it yourself — or pass `stage: true` (or an existing `canvas_id`) to stage it for SQL. For a staged table, the `sql` parameter of `openmeteo_dataframe_query` describes a member-count pattern; it matches `_member` columns only, so its denominator leaves out the control (50 where this count uses 51).

### Anomaly against a normal ("how does this October compare")

1. Baseline: `openmeteo_get_historical` with one pinned model, one or two daily variables, and the full normal window (1991–2020). That spills: 10,958 daily rows went to the canvas in one call.
2. Target: the same model, coordinate, and variable for the period in question. This returns inline — pass the baseline's `canvas_id` to stage it beside the baseline for one SQL comparison.
3. Match the days. Average the baseline over the same calendar days the target actually covers. In one probe, 2026-10-01 to 10-21 averaged 12.69 °C against a 12.2 °C normal for October 1–21 and 11.46 °C for all of October; the whole-month normal would have reported +1.2 °C instead of +0.5 °C.

### Climate shift ("summer heat around Seattle by the 2040s")

Run `openmeteo_get_climate` twice with the same models and variables: once for a future window and once for a baseline window. Pass `stage: true` on the first call if it fits inline, then pass its `canvas_id` to the second so both tables sit on one canvas even when either window is small. Compute per-model statistics for each window, then report the per-model deltas as a range. In one probe the summer mean daily maximum rose 0.6 to 3.2 °C depending on the model. A model can end before 2050 (`EC_Earth3P_HR` stopped at 2049-12-31), so read the coverage notice before averaging.

### River flood outlook ("flood risk next month")

1. Find the cell (Gate 6), then reuse its served coordinate.
2. Climatology: a date range with `models: ["consolidated_v4"]`, which holds 1997-01-01 to 2025-05-31; earlier days, which the endpoint accepts back to 1984-01-01, and later days are null. It spills; take quantiles in SQL (`quantile_cont(river_discharge, 0.9)`), or the median of annual maxima.
3. Outlook: `forecast_days`, with `river_discharge_p75` and `river_discharge_max` beside `river_discharge`. `river_discharge` is one value, not the ensemble centre, and it can fall below `river_discharge_p25`. Judge the risk from the upper statistics against the cell's own quantiles, and report how many days ahead the exceedance appears.
4. Odds of a threshold ("the chance the river tops 3,500 m³/s next week"): the statistics are fixed quantiles and cannot answer it, so set `ensemble: true` on the `forecast_days` call. It adds `river_discharge_member01` to `_member50` beside `river_discharge` (the control run) and reports `member_count` (50 per model); `river_discharge` is added to the request when missing. Probability = members past the threshold ÷ non-null members in that row, counted inline or with the member-count pattern in the `sql` description of `openmeteo_dataframe_query` on a staged table (counts come back as strings). Members carry spread only on days of the current GloFAS run: on a date range they are null on reanalysis days and track `river_discharge` on past forecast-run days, so they give no odds there.

### Surf session at a named beach

Geocode the town, then move the coordinate offshore of the break (Gate 5). Read the marine hourly `swell_wave_height`, `swell_wave_period`, and `swell_wave_direction`, and the forecast's `wind_speed_10m` and `wind_direction_10m` at the same point for onshore or offshore wind, with `cell_selection: "sea"` on the forecast call so a water cell answers for the point on the water. Wave and wind directions both give where they come from: at one open-ocean point, wind waves from 70° sat under wind from 66°.

### Conventions

- Hourly `time`, `current.time`, and daily `sunrise` / `sunset` carry the UTC offset their own instant observes in the response `timezone` (the default `auto` on forecast, historical, marine, air quality, and ensemble is the location's zone; `openmeteo_get_flood` and `openmeteo_get_climate` default to `GMT` to preserve original daily model dates, and a positive UTC offset labels each daily value one day after its model date with a notice), so they are right in either daylight-saving season. Daily rows are not recomputed: Open-Meteo bounds each at the response's `utc_offset_seconds`, the offset it answered at. Daily sums match the hourly rows carrying that date only on dates at that offset, and "Saturday" is still the location's Saturday; on a date in the other season the day runs an hour off local midnight, and the notice names those dates. Sum the hourly rows over the local day where it matters. The hourly window is bounded at `utc_offset_seconds` as well, so on such dates the first or last local day of the range comes up an hour short: widen the requested range by a day at each end and sum only the days you need. Daily minima and maxima can differ from the hourly extremes by a few tenths of a degree.
- Optional `elevation` (−500 to 9,000 m, decimals allowed; `0` for sea level) on `openmeteo_get_forecast`, `openmeteo_get_historical`, `openmeteo_get_ensemble`, and `openmeteo_get_climate` overrides the terrain DEM elevation for lapse-rate temperature downscaling; precipitation, snowfall, and wind speed are unaffected.
- For fixed-lead forecast verification ("what was forecast N days ahead?"), append `_previous_day0` through `_previous_day7` to `hourly_variables` or `current_variables` on `openmeteo_get_forecast`: the call routes automatically to Open-Meteo's Previous Runs API (most models archived from January 2024) in one request alongside any `daily_variables`, `current_variables`, `models`, and `elevation` (`daily_variables` does not support `_previous_dayN`). Each row's timestamp is the valid time, and `_previous_dayN` is the value predicted N days earlier.
- In polar day or night, `sunrise` and `sunset` are Open-Meteo's day-boundary markers, not events, and after the offset conversion they can sit off local midnight: McMurdo on 2025-06-18 returned sunrise = sunset = `2025-06-17T23:00+12:00`. Read `daylight_duration` to tell the two apart: 86,400 s is polar day, 0 is polar night.
- Daily `weather_code` is the most severe condition of the day, not its prevailing weather. Codes: [references/weather-codes.md](references/weather-codes.md).

### DataCanvas

Results too large to return inline spill automatically to a DataCanvas table (`truncated: true`), and smaller inline-sized results stage too when you pass `stage: true` or an existing `canvas_id` (`truncated: false`); either way the response carries `canvas_id` and `table_name`. Call `openmeteo_dataframe_describe` with `canvas_id` for the staged table and column names before writing SQL, then `openmeteo_dataframe_query` with a read-only query. It returns the first `limit` rows (default 25, at most 10,000), each whole; `row_count` is the exact total and `truncated` says more rows exist, so set `limit` to the rows you need, or page with `LIMIT` / `OFFSET` under an `ORDER BY`. Pass the same `canvas_id` back to stage further results beside the first (whether they spill or fit inline); the tables expire with the canvas.

For per-model columns, stack two windows and turn the model suffix into a value:

```sql
WITH u AS (SELECT 'base' AS period, * FROM <baseline_table>
           UNION ALL BY NAME SELECT 'future' AS period, * FROM <future_table>),
l AS (UNPIVOT u ON COLUMNS('^temperature_2m_max_') INTO NAME model VALUE tmax)
SELECT model, period, avg(tmax) AS mean_tmax, count(*) FILTER (WHERE tmax > 30) AS hot_days
FROM l WHERE substr(time, 6, 2) IN ('06', '07', '08') GROUP BY ALL ORDER BY model, period
```

Integer aggregates such as `count(*)` come back as strings (`"64"`). Averages come back as numbers.

## References

- [references/weather-codes.md](references/weather-codes.md): WMO weather interpretation codes returned by `weather_code`.

# Changelog

All notable changes to this project. Each entry links to its full per-version file in [changelog/](changelog/).

## [0.8.1](changelog/0.8.x/0.8.1.md) — 2026-12-29

15-minute forecasts, GloFAS 3x3 river-cell comparison, satellite solar radiation, archived forecast and ensemble mean models, plus NCEP evapotranspiration fixes.

## [0.8.0](changelog/0.8.x/0.8.0.md) — 2026-12-27 · ⚠️ Breaking

Paid Open-Meteo plans via OPEN_METEO_API_KEY, wrong evapotranspiration values returned as null, and blank optional fields read as unset on read-only tools.

## [0.7.0](changelog/0.7.x/0.7.0.md) — 2026-12-22

New openmeteo_get_seasonal tool for monthly and weekly outlooks, plus documented postal-code search, advertised moon variables and new models, and fixes for lost canvas IDs, discontinued models, polar day and night, and messy location names.

## [0.6.3](changelog/0.6.x/0.6.3.md) — 2026-12-14

Explicit DataCanvas staging, Previous Runs fixed-lead routing, elevation downscaling, CAMS domains, GMT daily defaults, opt-in usage reports, and input, notice, and Markdown fixes across the weather and dataframe tools.

## [0.6.2](changelog/0.6.x/0.6.2.md) — 2026-11-29

openmeteo_get_forecast takes a start_date/end_date range, ensemble models is an array, and flood adds ensemble members for threshold odds; hourly times and sunrise/sunset carry the UTC offset of their own instant, and an over-long request or a geocode/elevation rejection fails once with its own reason.

## [0.6.1](changelog/0.6.x/0.6.1.md) — 2026-11-17

Adds marine models and 16 forecast days, tilt and azimuth for tilted irradiance, and a search_locations count up to 100; names in a comma-joined list element are split and checked like separate elements, and a 4xx that is not an input rejection fails once as upstream_rejected.

## [0.6.0](changelog/0.6.x/0.6.0.md) — 2026-11-10 · ⚠️ Breaking

Adds cell_selection for points on the water, Open-Meteo's own hourly/daily/current keys and comma-joined lists, and a limit page size (default 25 rows) on openmeteo_dataframe_query; coverage notices name the model that lacks a variable. Breaking: the query tool refuses internal metadata view names as aliases.

## [0.5.0](changelog/0.5.x/0.5.0.md) — 2026-10-28

Publishes the open-meteo-guide agent skill over MCP and in every package, corrects the flood, marine, and ERA5-lag guidance in tool descriptions, and moves to mcp-ts-core 0.13.18 with DuckDB 2 and an .mcpb that no longer ships tests, coverage, sources, or scripts.

## [0.4.2](changelog/0.4.x/0.4.2.md) — 2026-10-24

openmeteo_get_forecast and openmeteo_get_flood take a models input, openmeteo_get_marine adds current_variables and unit inputs, openmeteo_get_elevation accepts up to 1,000 pairs, and DataCanvas is on by default (CANVAS_PROVIDER_TYPE=none disables it).

## [0.4.1](changelog/0.4.x/0.4.1.md) — 2026-10-12

Upstream rate limits fail as a declared rate_limited error on all nine upstream tools, ensemble forecasts default to ecmwf_ifs025_ensemble and reach 35 days, impossible dates are rejected and blank names dropped before the request, and dataframe_query returns an exact row_count under a size-bounded preview.

## [0.4.0](changelog/0.4.x/0.4.0.md) — 2026-10-03

New opt-in openmeteo_dataframe_drop tool removes a staged DataCanvas table or view, enabled with OPENMETEO_DATAFRAME_DROP_ENABLED=true. mcp-ts-core ^0.13.11 adds a request id to every tool error result and fills each tool's declared recovery hint from its contract.

## [0.3.11](changelog/0.3.x/0.3.11.md) — 2026-09-21

canvas_id inputs are validated against the minted token shape at argument time. From mcp-ts-core 0.13.3–0.13.5: argument rejections carry a reason and recovery hint, tool error text ends with its reason, case-style keys and stringified arrays are repaired before validation, and a DuckDB data error is a validation error.

## [0.3.10](changelog/0.3.x/0.3.10.md) — 2026-09-16 · 🛡️ Security

Session mode is now declared in src (closes #47) instead of relying on env alone. Adopts mcp-ts-core ^0.13.2: stripSqlComments over openmeteo_dataframe_query's SQL is a linear-time scan, empty or unsubstituted env values read as unset, and the skill tree moves from skills/ to framework-skills/.

## [0.3.9](changelog/0.3.x/0.3.9.md) — 2026-09-09

Adds current-conditions data to forecast and air quality, a models selector to historical (default relabeled from ERA5 to Best Match), corrected flood river-selection wording, and a low-confidence notice on geocoding.

## [0.3.8](changelog/0.3.x/0.3.8.md) — 2026-09-09

Stops retrying HTTP 429, tells 'too much data' apart from a misspelled variable, and fixes two disclosure gaps in the truncation path.

## [0.3.7](changelog/0.3.x/0.3.7.md) — 2026-09-09

Bounds the whole inline response — not just preview rows — against the size ceiling, adds temporal coverage-gap notices, and names both dataframe tools on every canvas pointer.

## [0.3.6](changelog/0.3.x/0.3.6.md) — 2026-09-09

Declares invalid_timezone and date_order_invalid error reasons, splits coverage-gap recovery by whether the endpoint exposes models, extends search_locations recovery to short native-script names, documents stateless as the default MCP_SESSION_MODE, and bumps mcp-ts-core to 0.12.8.

## [0.3.5](changelog/0.3.x/0.3.5.md) — 2026-08-22 · ⚠️ Breaking

Adopts mcp-ts-core 0.12.3 with strict tool inputs, JSON Schema 2020-12, declared error envelopes, and current MCP protocol support.

## [0.3.4](changelog/0.3.x/0.3.4.md) — 2026-07-30

Ensemble and the three other two-cadence tools bound their preview to one shared per-cadence budget on both branches; a regional model outside its coverage now fails fast as an input error instead of retrying into a false outage; list parameters go on the wire with a literal comma so upstream isolates the rejected name itself.

## [0.3.3](changelog/0.3.x/0.3.3.md) — 2026-07-30

Canvas-less forecast/historical/marine previews no longer drop daily rows on a wide hourly window; ensemble and climate models are backed by a documented catalog that isolates a rejected model instead of echoing the whole list.

## [0.3.2](changelog/0.3.x/0.3.2.md) — 2026-07-30

openmeteo_get_marine and openmeteo_get_air_quality gain past_days/archive access and DataCanvas spillover; a variable placed in the wrong hourly/daily field no longer silently returns null data.

## [0.3.1](changelog/0.3.x/0.3.1.md) — 2026-07-30

Spill-capable tools no longer return unbounded payloads with truncated: false when DataCanvas is disabled; openmeteo_get_forecast gains the same spillover pattern as its siblings.

## [0.3.0](changelog/0.3.x/0.3.0.md) — 2026-07-30 · ⚠️ Breaking

openmeteo_geocode renamed to openmeteo_search_locations with no compatibility alias; mcp-ts-core 0.11.0 adopted; .mcpb bundle strips platform-specific DuckDB natives, cutting it from 42.9 MB to 5.86 MB.

## [0.2.5](changelog/0.2.x/0.2.5.md) — 2026-07-16

openmeteo_get_flood gains DataCanvas spillover for wide reanalysis pulls and guards its mutually-exclusive forecast/reanalysis date modes; openmeteo_dataframe_query renders struct and list cells as JSON with escaped pipes, and formatUnits keeps the time unit in content[].

## [0.2.4](changelog/0.2.x/0.2.4.md) — 2026-07-15

DataCanvas spill fixes: eligibility is serialized payload size rather than row count, and staged tables keep numeric column types and daily-only columns.

## [0.2.3](changelog/0.2.x/0.2.3.md) — 2026-07-11

content[]/structuredContent row parity across all seven time-series tools and dataframe_query's preview cap; flood/climate accept empty daily_variables; historical/ensemble/climate spill results carry the exact staged table_name

## [0.2.2](changelog/0.2.x/0.2.2.md) — 2026-07-06

openmeteo_geocode description and no_results recovery no longer imply nonexistent country/admin1 inputs; adds an optional country filter (ISO 3166-1 alpha-2) mapped to the upstream countryCode param for real input-side disambiguation

## [0.2.1](changelog/0.2.x/0.2.1.md) — 2026-07-06

openmeteo_dataframe_query surfaces declared recovery hints and points missing-table errors at dataframe_describe; truncated preview headings report the staged record_count; get_ensemble previews skip leading null past_days rows; mcp-ts-core ^0.10.14

## [0.2.0](changelog/0.2.x/0.2.0.md) — 2026-07-02

New openmeteo_get_climate tool — bias-corrected daily CMIP6 climate projections (1950-01-01 to 2050-12-31, up to 7 selectable models) with DataCanvas spillover; new optional OPEN_METEO_CLIMATE_BASE_URL override

## [0.1.8](changelog/0.1.x/0.1.8.md) — 2026-07-02

Unknown-variable errors lead with actionable guidance instead of upstream Swift jargon; declared recovery hints now reach the wire at every ctx.fail site; canvas_id only returned when data actually spilled

## [0.1.7](changelog/0.1.x/0.1.7.md) — 2026-07-02 · 🛡️ Security

openmeteo_geocode tolerates sparse results and retries native-script queries; openmeteo_get_ensemble populates model/member_count; mcp-ts-core ^0.10.10 clears the transitive js-yaml advisory

## [0.1.6](changelog/0.1.x/0.1.6.md) — 2026-06-20

mcp-ts-core ^0.10.9 maintenance — check-dependency-specifiers + plugin-manifest devcheck gates, ctx.content and invalid_sql skill sync, dependency refresh

## [0.1.5](changelog/0.1.x/0.1.5.md) — 2026-06-12 · 🛡️ Security

mcp-ts-core ^0.10.6 adoption, dataframe_query system-catalog deny, Docker healthcheck + bundle cleaner

## [0.1.4](changelog/0.1.x/0.1.4.md) — 2026-06-04

Ensemble forecast + GloFAS flood tools (openmeteo_get_ensemble, openmeteo_get_flood)

## [0.1.3](changelog/0.1.x/0.1.3.md) — 2026-06-02

Adopt @cyanheads/mcp-ts-core 0.9.21 — per-request log context fix, secret-stripping in fetchWithTimeout, fail-fast withRetry; client config key renamed to package name; new scripts and skills.

## [0.1.2](changelog/0.1.x/0.1.2.md) — 2026-05-31

DataCanvas integration for openmeteo_get_historical: dataframe_query + dataframe_describe complete the historical spillover (#1)

## [0.1.1](changelog/0.1.x/0.1.1.md) — 2026-05-30

Public hosted endpoint at https://open-meteo.caseyjhand.com/mcp

## [0.1.0](changelog/0.1.x/0.1.0.md) — 2026-05-30

Initial release — 6 tools for global keyless weather via Open-Meteo: geocoding, forecast (≤16d), ERA5 archive (1940–present), marine, air quality, and elevation.

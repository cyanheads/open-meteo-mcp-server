# open-meteo-mcp-server - Directory Structure

Generated on: 2026-12-29 16:03:01

```text
open-meteo-mcp-server/
├── .claude-plugin/
│   └── plugin.json
├── .codex-plugin/
│   ├── mcp.json
│   └── plugin.json
├── .github/
│   ├── ISSUE_TEMPLATE/
│   │   ├── bug_report.yml
│   │   ├── config.yml
│   │   └── feature_request.yml
│   ├── workflows/
│   │   └── codeql.yml
│   ├── CODE_OF_CONDUCT.md
│   ├── CONTRIBUTING.md
│   ├── FUNDING.yml
│   └── SECURITY.md
├── .vscode/
│   ├── extensions.json
│   └── settings.json
├── changelog/
│   ├── 0.1.x/
│   ├── 0.2.x/
│   ├── 0.3.x/
│   ├── 0.4.x/
│   ├── 0.5.x/
│   ├── 0.6.x/
│   ├── 0.7.x/
│   ├── 0.8.x/
│   └── template.md
├── docs/
│   ├── design.md
│   └── idea.md
├── framework-skills/
│   ├── add-app-tool/
│   │   └── SKILL.md
│   ├── add-prompt/
│   │   └── SKILL.md
│   ├── add-resource/
│   │   └── SKILL.md
│   ├── add-service/
│   │   └── SKILL.md
│   ├── add-skill/
│   │   └── SKILL.md
│   ├── add-test/
│   │   └── SKILL.md
│   ├── add-tool/
│   │   └── SKILL.md
│   ├── api-auth/
│   │   └── SKILL.md
│   ├── api-canvas/
│   │   └── SKILL.md
│   ├── api-config/
│   │   └── SKILL.md
│   ├── api-context/
│   │   └── SKILL.md
│   ├── api-errors/
│   │   └── SKILL.md
│   ├── api-linter/
│   │   └── SKILL.md
│   ├── api-mirror/
│   │   └── SKILL.md
│   ├── api-services/
│   │   ├── references/
│   │   │   ├── graph.md
│   │   │   ├── llm.md
│   │   │   └── speech.md
│   │   └── SKILL.md
│   ├── api-telemetry/
│   │   └── SKILL.md
│   ├── api-testing/
│   │   └── SKILL.md
│   ├── api-utils/
│   │   ├── references/
│   │   │   ├── formatting.md
│   │   │   ├── parsing.md
│   │   │   └── security.md
│   │   └── SKILL.md
│   ├── api-workers/
│   │   └── SKILL.md
│   ├── code-simplifier/
│   │   └── SKILL.md
│   ├── design-mcp-server/
│   │   └── SKILL.md
│   ├── field-test/
│   │   └── SKILL.md
│   ├── git-wrapup/
│   │   └── SKILL.md
│   ├── maintenance/
│   │   └── SKILL.md
│   ├── orchestrations/
│   │   ├── workflows/
│   │   │   ├── field-test-fix.md
│   │   │   ├── fix-wrapup-release.md
│   │   │   ├── greenfield-build.md
│   │   │   └── maintenance-release.md
│   │   └── SKILL.md
│   ├── polish-docs-meta/
│   │   ├── references/
│   │   │   ├── agent-protocol.md
│   │   │   ├── package-meta.md
│   │   │   ├── readme.md
│   │   │   └── server-json.md
│   │   └── SKILL.md
│   ├── release-and-publish/
│   │   └── SKILL.md
│   ├── release-pr-review/
│   │   └── SKILL.md
│   ├── report-issue-framework/
│   │   └── SKILL.md
│   ├── report-issue-local/
│   │   └── SKILL.md
│   ├── security-pass/
│   │   └── SKILL.md
│   ├── setup/
│   │   └── SKILL.md
│   ├── techniques/
│   │   ├── references/
│   │   │   └── outline-on-overflow.md
│   │   └── SKILL.md
│   └── tool-defs-analysis/
│       └── SKILL.md
├── scripts/
│   ├── build-changelog.ts
│   ├── build.ts
│   ├── check-dependency-specifiers.ts
│   ├── check-docs-sync.ts
│   ├── check-framework-antipatterns.ts
│   ├── check-skill-versions.ts
│   ├── check-skills-sync.ts
│   ├── clean-mcpb.ts
│   ├── clean.ts
│   ├── devcheck.ts
│   ├── install-otel.ts
│   ├── lint-mcp.ts
│   ├── lint-packaging.ts
│   ├── list-skills.ts
│   ├── release-github.ts
│   └── tree.ts
├── skills/
│   └── open-meteo-guide/
│       ├── references/
│       │   └── weather-codes.md
│       └── SKILL.md
├── src/
│   ├── config/
│   │   └── server-config.ts
│   ├── mcp-server/
│   │   ├── prompts/
│   │   │   └── definitions/
│   │   ├── resources/
│   │   │   └── definitions/
│   │   └── tools/
│   │       ├── definitions/
│   │       │   ├── dataframe-describe.tool.ts
│   │       │   ├── dataframe-drop.tool.ts
│   │       │   ├── dataframe-query.tool.ts
│   │       │   ├── get-air-quality.tool.ts
│   │       │   ├── get-climate.tool.ts
│   │       │   ├── get-elevation.tool.ts
│   │       │   ├── get-ensemble.tool.ts
│   │       │   ├── get-flood.tool.ts
│   │       │   ├── get-forecast.tool.ts
│   │       │   ├── get-historical.tool.ts
│   │       │   ├── get-marine.tool.ts
│   │       │   ├── get-seasonal.tool.ts
│   │       │   ├── index.ts
│   │       │   └── search-locations.tool.ts
│   │       ├── astronomical-columns.ts
│   │       ├── current-input.ts
│   │       ├── date-input.ts
│   │       ├── date-runs.ts
│   │       ├── discontinued-models.ts
│   │       ├── elevation-input.ts
│   │       ├── evapotranspiration.ts
│   │       ├── instant-offsets.ts
│   │       ├── integer-check.ts
│   │       ├── member-columns.ts
│   │       ├── model-catalog.ts
│   │       ├── model-columns.ts
│   │       ├── moon-events.ts
│   │       ├── name-input.ts
│   │       ├── polar-days.ts
│   │       ├── precip-hours.ts
│   │       ├── reshape-utils.ts
│   │       ├── response-notice.ts
│   │       ├── row-data-ceiling.ts
│   │       ├── seasonal-outlook.ts
│   │       ├── spill-utils.ts
│   │       ├── tilt-input.ts
│   │       ├── timezone-input.ts
│   │       ├── upstream-error.ts
│   │       └── variable-cadence.ts
│   ├── services/
│   │   ├── open-meteo/
│   │   │   ├── coverage-gap.ts
│   │   │   ├── key-refusal.ts
│   │   │   ├── open-meteo-service.ts
│   │   │   ├── previous-runs.ts
│   │   │   ├── satellite-radiation.ts
│   │   │   └── types.ts
│   │   └── canvas-accessor.ts
│   └── index.ts
├── tests/
│   ├── config/
│   │   └── server-config.test.ts
│   ├── fuzz/
│   │   └── search-locations.tool.fuzz.test.ts
│   ├── helpers/
│   │   ├── cause-chain.ts
│   │   ├── commonmark.ts
│   │   ├── content.ts
│   │   ├── cpu-time.ts
│   │   ├── fixed-offset-hours.ts
│   │   ├── gfm-table.ts
│   │   ├── inline-surface.ts
│   │   ├── marker-config.ts
│   │   ├── no-canvas.ts
│   │   ├── seasonal-names.ts
│   │   ├── stdio-server.ts
│   │   ├── upstream-calls.ts
│   │   ├── upstream-spy.ts
│   │   └── wire-error.ts
│   ├── integration/
│   │   ├── index-canvas-default.int.test.ts
│   │   ├── index-env-file.int.test.ts
│   │   ├── index-usage-reporting.int.test.ts
│   │   └── search-locations-contract.int.test.ts
│   ├── prompts/
│   ├── resources/
│   ├── scripts/
│   │   ├── bundle-agent-docs.test.ts
│   │   └── packaging-entry-regex-sync.test.ts
│   ├── services/
│   │   ├── coverage-gap.test.ts
│   │   ├── key-refusal.test.ts
│   │   ├── open-meteo-service-credentials.test.ts
│   │   ├── open-meteo-service-redaction.test.ts
│   │   └── open-meteo-service.test.ts
│   ├── smoke/
│   │   └── definitions.smoke.test.ts
│   └── tools/
│       ├── blank-optional-fields.test.ts
│       ├── canvas-id-input.test.ts
│       ├── canvas-preview.test.ts
│       ├── cell-selection.test.ts
│       ├── current-input.test.ts
│       ├── dataframe-describe.tool.test.ts
│       ├── dataframe-drop.tool.test.ts
│       ├── dataframe-query.tool.test.ts
│       ├── date-input.test.ts
│       ├── date-rejection.test.ts
│       ├── date-runs.test.ts
│       ├── discontinued-models.test.ts
│       ├── elevation-input.test.ts
│       ├── error-contract.test.ts
│       ├── evapotranspiration.test.ts
│       ├── get-air-quality.tool.test.ts
│       ├── get-climate.tool.test.ts
│       ├── get-elevation.tool.test.ts
│       ├── get-ensemble.tool.test.ts
│       ├── get-flood.tool.test.ts
│       ├── get-forecast.tool.test.ts
│       ├── get-historical.tool.test.ts
│       ├── get-marine.tool.test.ts
│       ├── get-seasonal.tool.test.ts
│       ├── instant-offsets.test.ts
│       ├── member-columns.test.ts
│       ├── model-catalog.test.ts
│       ├── model-columns.test.ts
│       ├── moon-events.test.ts
│       ├── name-input.test.ts
│       ├── name-list-input.test.ts
│       ├── notice-wiring.test.ts
│       ├── polar-days.test.ts
│       ├── precip-hours.test.ts
│       ├── rate-limit-contract.test.ts
│       ├── response-notice.test.ts
│       ├── row-data-ceiling.test.ts
│       ├── search-locations.tool.test.ts
│       ├── spill-utils.test.ts
│       ├── tilt-input.test.ts
│       ├── timezone-input.test.ts
│       ├── tool-surface.test.ts
│       ├── upstream-error.test.ts
│       ├── upstream-failure-contract.test.ts
│       └── variable-cadence.test.ts
├── .dockerignore
├── .env.example
├── .gitattributes
├── .gitignore
├── .mcpbignore
├── AGENTS.md
├── biome.json
├── bun.lock
├── bunfig.toml
├── CHANGELOG.md
├── CITATION.cff
├── CLAUDE.md
├── devcheck.config.json
├── Dockerfile
├── LICENSE
├── manifest.json
├── mcp.json
├── package.json
├── plugin.json
├── README.md
├── server.json
├── tsconfig.build.json
├── tsconfig.json
├── tsconfig.scripts.json
└── vitest.config.ts
```

_Note: This tree excludes files and directories matched by .gitignore and default patterns._

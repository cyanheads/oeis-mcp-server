# oeis-mcp-server - Directory Structure

Generated on: 2026-12-28 17:22:50

```text
oeis-mcp-server/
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
│   └── template.md
├── docs/
│   └── design.md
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
│   ├── install-duckdb.ts
│   ├── install-otel.ts
│   ├── lint-mcp.ts
│   ├── lint-packaging.ts
│   ├── list-skills.ts
│   ├── release-github.ts
│   └── tree.ts
├── skills/
│   └── oeis-guide/
│       └── SKILL.md
├── src/
│   ├── config/
│   │   └── server-config.ts
│   ├── mcp-server/
│   │   ├── resources/
│   │   │   └── definitions/
│   │   │       ├── index.ts
│   │   │       └── oeis-sequence.resource.ts
│   │   ├── shared/
│   │   │   ├── data-line-limit.ts
│   │   │   ├── lifecycle-notice.ts
│   │   │   ├── markdown.ts
│   │   │   └── oeis-schemas.ts
│   │   └── tools/
│   │       └── definitions/
│   │           ├── index.ts
│   │           ├── oeis-dataframe-describe.tool.ts
│   │           ├── oeis-dataframe-query.tool.ts
│   │           ├── oeis-get-cross-refs.tool.ts
│   │           ├── oeis-get-sequence.tool.ts
│   │           ├── oeis-get-terms.tool.ts
│   │           ├── oeis-identify-sequence.tool.ts
│   │           ├── oeis-list-reference.tool.ts
│   │           ├── oeis-read-file.tool.ts
│   │           └── oeis-search-sequences.tool.ts
│   ├── services/
│   │   ├── oeis/
│   │   │   ├── file-url.ts
│   │   │   ├── internal-format.ts
│   │   │   ├── lru-cache.ts
│   │   │   ├── normalize-record.ts
│   │   │   ├── oeis-service.ts
│   │   │   └── types.ts
│   │   └── canvas-accessor.ts
│   └── index.ts
├── tests/
│   ├── fixtures/
│   │   ├── a000108-record.ts
│   │   ├── cpu-time.ts
│   │   ├── oeis-upstream.ts
│   │   ├── rendered-markdown.ts
│   │   ├── scripted-fetch.ts
│   │   └── tool-service.ts
│   ├── resources/
│   │   └── oeis-sequence.resource.test.ts
│   ├── services/
│   │   ├── oeis/
│   │   │   ├── file-url.test.ts
│   │   │   ├── internal-format.test.ts
│   │   │   ├── lru-cache.test.ts
│   │   │   ├── normalize-record.test.ts
│   │   │   └── oeis-service.test.ts
│   │   └── canvas-accessor.test.ts
│   ├── shared/
│   │   ├── markdown.test.ts
│   │   └── oeis-schemas.test.ts
│   └── tools/
│       ├── oeis-dataframe-describe.tool.test.ts
│       ├── oeis-dataframe-query.tool.test.ts
│       ├── oeis-get-cross-refs.tool.test.ts
│       ├── oeis-get-sequence.tool.test.ts
│       ├── oeis-get-terms.tool.test.ts
│       ├── oeis-identify-sequence.tool.test.ts
│       ├── oeis-list-reference.tool.test.ts
│       ├── oeis-read-file.tool.test.ts
│       └── oeis-search-sequences.tool.test.ts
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

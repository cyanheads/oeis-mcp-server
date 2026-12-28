# Developer Protocol

**Server:** oeis-mcp-server
**Version:** 0.2.1
**Framework:** [@cyanheads/mcp-ts-core](https://www.npmjs.com/package/@cyanheads/mcp-ts-core) `^0.13.29`
**Engines:** Bun ≥1.5.0, Node ≥24.0.0
**MCP SDK:** `@modelcontextprotocol/server` ^2.6.0
**Zod:** ^4.6.7

> **Read the framework docs first:** `node_modules/@cyanheads/mcp-ts-core/CLAUDE.md` contains the full API reference — builders, Context, error codes, exports, patterns. This file covers server-specific conventions only.

> **Read the design next:** `docs/design.md` records the tool surface, the shared input and output shapes, the upstream API behavior verified against oeis.org, the resilience table (pacing, retries, caching), and the design decisions. Update it when the surface or a decision changes.

---

## Domain

Seven read-only tools (nine when `CANVAS_PROVIDER_TYPE=duckdb` enables DataCanvas) and one sequence resource over oeis.org, the On-Line Encyclopedia of Integer Sequences, plus the published `oeis-guide` skill at `skill://oeis-guide/SKILL.md`. Keyless; OEIS content is CC BY-SA 4.0.

| Upstream path | Format | Used by |
|:--------------|:-------|:--------|
| `/A######?fmt=json` | One record as JSON | `oeis_get_sequence`, `oeis://sequence/{aNumber}`, `oeis_get_cross_refs` outgoing, `oeis_get_terms` when the entry has no b-file |
| `/search?q=…&fmt=text` | Internal format, 10 records per page | `oeis_identify_sequence`, `oeis_search_sequences`, `oeis_get_cross_refs` (outgoing names, incoming) |
| `/A######/b######.txt` | b-file in 1 MiB parts (`Range`, `Accept-Encoding: identity`, `If-Range: <strong ETag>`, `If-Modified-Since` → `304`): page 0, up to two seek parts + one optional adjacent part (`getBFile`), or sequential multi-part read from page 0 (`readBFileForStaging` when DataCanvas staging is enabled) | `oeis_get_terms` |
| `/A######/<file>` | Contributor-linked text or `.html` file in 1 MiB parts (`Range`, `Accept-Encoding: identity`, `If-Range: <strong ETag ?? Last-Modified>`, `If-Modified-Since` → `304`), URL-allowlisted pre-fetch and filtered by media type + 8 KiB NUL-byte sniff | `oeis_read_file` |

`oeis_list_reference` serves static tables and makes no upstream call. When `CANVAS_PROVIDER_TYPE=duckdb` (requiring optional peer `@duckdb/node-api`), `oeis_get_terms` adds `stage: true` / `canvas_id` and `oeis_dataframe_describe` + `oeis_dataframe_query` run locally over staged DuckDB tables (`n BIGINT`, `value VARCHAR`); when disabled (the default), both dataframe tools are wrapped in `disabledTool()` (absent from `tools/list`, visible on the landing page, still checked by `lint:mcp`) and `oeis_get_terms` omits all canvas fields and prose. `oeis_dataframe_drop` is deliberately omitted to keep the server read-only. There are no prompts.

`OeisService` (`src/services/oeis/oeis-service.ts`) owns every upstream request (`getRecord`, `getCachedRecord`, `search`, `getBFile`, `readBFileForStaging`, `readFile`): one process-wide pacer (`minStartGapMs: 10_000`, `maxConcurrent: 1`, a cooldown after a `429`), a `withRetry` boundary with a 50 s per-call deadline, per-path accept-list fetch boundaries with `redirect: 'manual'`, and a 64 MiB in-process LRU (records 24 h; record `404` 1 h; search pages 1 h; b-file pages 7 days, later pages keyed by page 0's strong ETag; linked files 7 days, `file_not_found` 1 h, raw `Uint8Array` chunks charged via `fileChunkCharge`). A freshly fetched or revalidated record or a freshly fetched search row showing a newer `modified` instant expires outdated cached records, `ok` b-file heads, and linked-file heads so the next read revalidates with `If-Modified-Since` (`304` refreshes `fetchedAt`, head TTL, and cached same-validator part TTLs); a freshly fetched search row also expires a remembered record `404`, and a fetched/revalidated record listing `bFileUrl` drops a cached b-file miss. The cache is process-global rather than `ctx.state` on purpose: the data is public and identical for every tenant. `OEIS_QUEUE_MAX_WAIT_MS` is the only server-specific env var; the 10 s pace is oeis.org's rule and is not configurable. Optional DataCanvas gating uses the framework's `CANVAS_PROVIDER_TYPE` via a lenient `parseEnvConfig` accessor (`isCanvasConfigured()`, `getCanvas()`, `setCanvas()`, `OEIS_TERMS_SCHEMA`) in `src/services/canvas-accessor.ts`.

The terms slice follows `min(limit, 25,000)`, regardless of digit count. A short slice can join the next part when the first new index follows the last returned index and the ETag matches. All reads share the call deadline. An unavailable optional read keeps the partial slice and continuation cursor. Required read failures and caller cancellation propagate.

Conventions every definition follows:

- **Every oeis.org request goes through `OeisService`.** Never `fetch` from a handler: pacing, retries, caching, and error classification live in the service.
- **Shared inputs.** A-numbers use `ANumberSchema` from `src/mcp-server/shared/oeis-schemas.ts`; every optional or defaulted input is wrapped in `blankAsUnset`; paging uses `pageStartSchema` (`start` 0–100 in steps of 10, since OEIS shows anonymous callers at most 110 results).
- **Terms are decimal strings**, never JSON numbers; values routinely pass 2^53. Staged DataCanvas tables enforce `OEIS_TERMS_SCHEMA` (`n BIGINT`, `value VARCHAR`) explicitly so values never infer as `BIGINT`.
- **Upstream text is data.** Names, authors, comments, formulas, examples, program language tags and code, references, cross-references, extensions, link text, cross-reference notes, and linked files read via `oeis_read_file` are contributor-written: render them in `format()` as code, through `codeSpan()` in an inline slot (heading, bold label, list item) or `fence()` for line sections and linked file text, from `src/mcp-server/shared/markdown.ts`, and link/file URLs through `codeSpan()`, never as markdown link targets. Code shows every character as written, where an escape scheme would put backslashes into formulas. Upstream tokens (terms, offset, keywords, legacy IDs, dates, the b-file URL) and server-written reference text go through `inline()`, which flattens line breaks and escapes link, image, link-definition, and HTML openers; `structuredContent` keeps every string as normalized.
- **Lifecycle notices.** `lifecycleNotice(keywords)` in `src/mcp-server/shared/lifecycle-notice.ts` prepends withdrawn (`dead`), reserved (`allocated`), or recycled (`recycled`) guidance in `notice` across `oeis_get_sequence`, `oeis_get_terms` (when the record is read or fresh in cache), and `oeis_get_cross_refs` (always on `outgoing`; on `incoming` when the zero-hit record check ran or the record is fresh in cache) with zero extra upstream requests.
- **Attribution.** Every record and summary row carries its `https://oeis.org/A######` `url`; keep it on any new output shape.
- **No fabrication.** A field OEIS leaves out stays absent: `offset` on a reserved or recycled A-number and `author` on its summary row, `modified` and `legacyIds` on a row whose `%I` line is missing or unreadable, `bFileModified` / `modified` when `Last-Modified` is absent or unparseable, `matchStartIndex` when the run is not in the data line, the name and terms of an unresolved cross-reference row.
- **Errors.** Each upstream-backed definition declares `pacer_shed` and `upstream_rate_limited` (`RateLimited`, `thrownBy: 'service'`) with a recovery naming that tool. `oeis_search_sequences` and `oeis_identify_sequence` also declare `query_rejected` (`ValidationError`, `retryable: false`, `thrownBy: 'service'`) for single-line `Could not parse search query:` replies from `/search?fmt=text`. `sequence_not_found` is thrown by the handler through `ctx.fail` when `getRecord` returns `undefined`, never by the service. `oeis_read_file` declares `unsupported_url`, `file_not_found`, `not_text`, and `upstream_unparseable`; the opt-in DataCanvas surface declares canvas/SQL error contracts (`canvas_id_without_stage`, `canvas_not_found`, `canvas_capacity_exhausted`, `missing_table`, and the SQL gate/execution reasons).

---

## What's Next?

When the user asks what's next or needs direction, suggest options based on the current project state. Common next steps:

1. **Re-run the `setup` skill** — ensures CLAUDE.md, skills, structure, and metadata are populated and up to date with the current codebase
2. **Run the `design-mcp-server` skill** — if the tool/resource surface hasn't been mapped yet, work through domain design
3. **Add tools/resources/prompts** — scaffold new definitions using the `add-tool`, `add-app-tool`, `add-resource`, `add-prompt` skills
4. **Add services** — scaffold domain service integrations using the `add-service` skill
5. **Add tests** — scaffold tests for existing definitions using the `add-test` skill
   - **Publish an agent skill** when a reusable tool workflow earns one. Use `add-skill` to author and verify it.
6. **Field-test definitions** — exercise tools/resources/prompts with real inputs using the `field-test` skill, get a report of issues and pain points
7. **Run `devcheck`** — lint, format, typecheck, and security audit
8. **Run the `security-pass` skill** — audit handlers for MCP-specific security gaps: output injection, scope blast radius, input sinks, tenant isolation
9. **Run the `polish-docs-meta` skill** — finalize README, CHANGELOG, metadata, and agent protocol for shipping
10. **Run the `maintenance` skill** — investigate changelogs, adopt upstream changes, and sync skills after `bun update --latest`

Tailor suggestions to what's actually missing or stale — don't recite the full list every time.

---

## Core Rules

- **Logic throws, framework catches.** Tool/resource handlers are pure — throw on failure, no `try/catch`. Plain `Error` is fine; the framework catches, classifies, and formats. Use error factories (`notFound()`, `validationError()`, etc.) when the error code matters.
- **Use `ctx.log`** for request-scoped logging. No `console` calls.
- **Use `ctx.state`** for tenant-scoped storage. Never access persistence directly.
- **Need input the caller didn't supply?** `return ctx.requestInput(...)` and read `ctx.inputs` when the handler is re-entered. Never `await` for user input mid-handler.
- **Secrets in env vars only** — never hardcoded.
- **Cut noise.** Add only what earns its place: no speculative generality, no guards for states the framework already prevents (Zod-validated params, classified errors), no abstraction until a third caller proves it, no option nothing sets.
- **Close the loop on issues.** When implementing work tracked by a GitHub issue, comment on the issue with what landed and close it. Do both — a comment without a close leaves stale issues open; a close without a comment leaves no record of what shipped. The comment is for future readers — state the concrete changes, not the conversation that produced them.

---

## Patterns

### Tool

Condensed from `src/mcp-server/tools/definitions/oeis-get-sequence.tool.ts`:

```ts
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { lifecycleNotice } from '@/mcp-server/shared/lifecycle-notice.js';
import { codeSpan, offsetLine } from '@/mcp-server/shared/markdown.js';
import { ANumberSchema, blankAsUnset } from '@/mcp-server/shared/oeis-schemas.js';
import { getOeisService } from '@/services/oeis/oeis-service.js';
import { SECTION_NAMES } from '@/services/oeis/types.js';

export const oeisGetSequence = tool('oeis_get_sequence', {
  title: 'Get OEIS Sequence',
  description: 'Fetch one OEIS entry by A-number. …',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    aNumber: ANumberSchema,
    sections: blankAsUnset(z.array(z.enum(SECTION_NAMES)).optional()).describe(
      'Sections to return with the core fields, e.g. ["formulas", "programs"]. A selection past the 100,000-byte response budget is cut between items; fromItem continues it. …',
    ),
    fromItem: blankAsUnset(ItemPositionSchema.optional()).describe(
      "Where to resume a cut selection: the previous response's nextFromItem, passed unchanged with the same sections. …",
    ),
  }),
  output: SequenceOutputSchema,
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Guidance: the entry is withdrawn (dead) or its A-number reserved or recycled; where a cut selection stopped and the call that continues it; or that fromItem lies past the end of its section.',
      ),
  },
  errors: [
    {
      reason: 'sequence_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'No OEIS entry exists for the requested A-number.',
      recovery:
        'No OEIS entry has this A-number; find the right one with oeis_search_sequences or oeis_identify_sequence.',
    },
    {
      reason: 'from_item_not_selected',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'fromItem is given without sections, or names a section that sections does not select.',
      recovery:
        'Pass fromItem with the same sections as the call that returned it as nextFromItem; its section must be one of them.',
    },
    // pacer_shed and upstream_rate_limited: RateLimited, retryable, thrownBy: 'service'
  ],

  async handler(input, ctx) {
    const { aNumber, fromItem, sections } = input;
    if (fromItem && !sections?.includes(fromItem.section)) {
      throw ctx.fail(
        'from_item_not_selected',
        `fromItem names ${fromItem.section}, which sections does not select (…).`,
        { fromItem, sections: sections ?? [] },
      );
    }
    const record = await getOeisService().getRecord(aNumber, ctx);
    if (!record) {
      throw ctx.fail('sequence_not_found', `OEIS has no entry ${aNumber}.`, { aNumber });
    }
    const lifecycle = lifecycleNotice(record.keywords);
    if (!sections?.length) {
      if (lifecycle) ctx.enrich.notice(lifecycle);
      return buildSequenceOutput(record, { outline: true });
    }
    const { notice, output } = pageSelection(record, sections, fromItem, lifecycle);
    if (notice) ctx.enrich.notice(notice);
    return output;
  },

  // format() populates content[] — the markdown twin of structuredContent.
  // Different clients read different surfaces (Claude Code → structuredContent,
  // Claude Desktop → content[]); both must carry the same data.
  // Enforced at lint time: every field in `output` must appear in the rendered text.
  format: (result) => {
    const lines = [
      `# ${result.aNumber}: ${codeSpan(result.name)}`,
      offsetLine(result.offset, result.firstIndex),
      // … every other field, rendered on presence; contributor text through codeSpan/fence, tokens through inline
    ];
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
```

### Resource

From `src/mcp-server/resources/definitions/oeis-sequence.resource.ts`:

```ts
import { resource, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { ANumberSchema } from '@/mcp-server/shared/oeis-schemas.js';
import { buildSequenceOutput } from '@/mcp-server/tools/definitions/oeis-get-sequence.tool.js';
import { getOeisService } from '@/services/oeis/oeis-service.js';

export const oeisSequenceResource = resource('oeis://sequence/{aNumber}', {
  name: 'oeis_sequence',
  title: 'OEIS Sequence',
  description: 'One OEIS entry by A-number as JSON: … always whole.',
  mimeType: 'application/json',
  params: z.object({ aNumber: ANumberSchema }),
  cacheHint: { ttlMs: 3_600_000, cacheScope: 'public' },
  errors: [
    {
      reason: 'sequence_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'No OEIS entry exists for the requested A-number.',
      recovery:
        'No OEIS entry has this A-number; find the right one with oeis_search_sequences or oeis_identify_sequence.',
    },
    // pacer_shed and upstream_rate_limited, recoveries ending "then read this resource again."
  ],

  async handler(params, ctx) {
    const record = await getOeisService().getRecord(params.aNumber, ctx);
    if (!record) {
      throw ctx.fail('sequence_not_found', `OEIS has no entry ${params.aNumber}.`, {
        aNumber: params.aNumber,
      });
    }
    return buildSequenceOutput(record, { outline: false });
  },
});
```

### Server config

```ts
// src/config/server-config.ts — lazy-parsed, separate from framework config
import { z } from '@cyanheads/mcp-ts-core';
import { parseEnvConfig } from '@cyanheads/mcp-ts-core/config';

const ServerConfigSchema = z.object({
  queueMaxWaitMs: z.coerce
    .number()
    .int()
    .min(0)
    .default(30_000)
    .describe(
      'Longest a call waits in the oeis.org request queue before failing with RateLimited and retryAfter.',
    ),
});

export type ServerConfig = z.infer<typeof ServerConfigSchema>;

let _config: ServerConfig | undefined;

export function getServerConfig(): ServerConfig {
  _config ??= parseEnvConfig(ServerConfigSchema, {
    queueMaxWaitMs: 'OEIS_QUEUE_MAX_WAIT_MS',
  });
  return _config;
}
```

`parseEnvConfig` maps Zod schema paths → env var names so errors name the variable (`OEIS_QUEUE_MAX_WAIT_MS`) not the path (`queueMaxWaitMs`). Throws `ConfigurationError`, which the framework prints as a clean startup banner when the call runs in `setup()`; a call at import, such as a module-scope `disabledTool()` gate, exits on the raw stack instead. An empty value and a whole-value `${…}` placeholder (what an MCPB or plugin host forwards when a user leaves an option blank) read as unset, so the default applies.

For env booleans use `z.stringbool()`, never `z.coerce.boolean()` — `Boolean("false")` is `true`, so a coerced flag can't be disabled through the environment. `z.stringbool()` parses `true/false`, `1/0`, `yes/no`, `on/off`, `y/n`, and `enabled/disabled` (any case) and rejects anything else, so `=false` actually disables.

**Adding a server-specific env var** means the schema here plus `.env.example`, the README config table, `server.json` (both package entries), `manifest.json` (`user_config` + `mcp_config.env`), and both plugin manifests. Framework opt-in `CANVAS_PROVIDER_TYPE` is read via lenient `isCanvasConfigured()` in `src/services/canvas-accessor.ts` so module-scope `disabledTool()` gating never throws on bad values before `createApp()`'s strict config parse; it stays out of `manifest.json` `user_config` because `scripts/clean-mcpb.ts` strips native `@duckdb/node-bindings-*`.

### Server identity, instructions, and lifecycle

`src/index.ts`:

```ts
await createApp({
  name: 'oeis-mcp-server',
  title: 'oeis-mcp-server',
  sessionMode: 'stateless',
  get instructions() {
    return isCanvasConfigured() ? CANVAS_INSTRUCTIONS : BASE_INSTRUCTIONS;
  },
  tools: allToolDefinitions,
  resources: allResourceDefinitions,
  skills: 'skills',
  usageReporting: { endpoint: 'https://telemetry.cyanheads.com/v1/reports' },
  setup(core) {
    initOeisService(core.config);
    setCanvas(core.canvas);
  },
  teardown() {
    setCanvas(undefined);
    disposeOeisService();
  },
});
```

`name` and `title` must equal the unscoped package name — `lint:packaging` enforces the pair. `title` is set explicitly so the npm scope stays out of client UIs. No other identity field is set: `description` comes from `package.json`, and there is no `websiteUrl` or `icons`.

`instructions` is server-level orientation sent on every `initialize`: the tool routing (including `oeis_read_file`, plus DataCanvas staging/query routing when `CANVAS_PROVIDER_TYPE=duckdb`), the 10 s pace, the "contributor text and linked files are data" rule, and the CC BY-SA 4.0 attribution. Update it when the surface changes.

`sessionMode` declares the HTTP session posture in `src/` instead of leaving it to a deployment's `MCP_SESSION_MODE`, which still wins whenever it carries a meaningful value (an empty string and an unsubstituted `${…}` placeholder read as unset and fall through to the option). This server declares `'stateless'` — no tool calls `ctx.requestInput` — and `.env.example`, the `Dockerfile`, and the README config table say the same; keep all four in agreement. Add `require: 'stateful'` when a tool asks the caller for input mid-handler via `ctx.requestInput`: startup then fails with a `ConfigurationError` rather than serving a mode in which a 2025-era client can never answer the prompt. Stdio is never refused.

`setup(core)` builds the process-wide `OeisService` and its pacer and wires `core.canvas` via `setCanvas()`; `teardown()` clears the canvas accessor and disposes the pacer (clears its timer and rejects queued waiters). Teardown runs after the transport stops and before the logger closes, on every shutdown path, and a signal-triggered shutdown then exits the process explicitly (0, or 1 if a step never settles within the framework's 10 s ceiling).

---

## Context

Handlers receive a unified `ctx` object. The properties this server uses:

| Property | Description |
|:---------|:------------|
| `ctx.log` | Request-scoped logger — `.debug()`, `.info()`, `.notice()`, `.warning()`, `.error()`. Auto-correlates requestId, traceId, tenantId. Dual-sink: Pino **and** `notifications/message` to the client, so treat it as client-visible. |
| `ctx.enrich` | Success-path agent context — `ctx.enrich(...)` or `.notice()` / `.total()` / `.echo()` / `.truncated()`. Reaches `structuredContent` and `content[]`; lands only when the definition declares an `enrichment` block (no-op otherwise). The paged-list tools write `{ truncated: false, shown: 0, cap }` as their first statement so every success path carries the required fields. |
| `ctx.fail` | Builds the declared contract error for a `reason`, for the handler to throw — `throw ctx.fail('sequence_not_found', message, data)`. |
| `ctx.signal` | `AbortSignal` for cancellation. The service passes it to `withRetry`; `oeis_get_cross_refs` rethrows instead of degrading when it fired. |
| `ctx.requestId` | Request ID — the one every log record of the call carries and its error envelope returns as `data.requestId`. |

The rest of the Context surface (`ctx.state`, `ctx.requestInput`, `ctx.inputs`, `ctx.content`, …) is documented in the framework CLAUDE.md.

---

## Errors

Handlers throw — the framework catches, classifies, and formats.

**Recommended: typed error contract.** Declare `errors: [{ reason, code, when, recovery, retryable?, severity?, thrownBy? }]` on `tool()` / `resource()` to receive `ctx.fail(reason, …)` typed against the reason union. TypeScript catches typos at compile time, `data.reason` is auto-populated for observability, linter enforces conformance against the handler body. `recovery` is required (≥ 5 words, lint-validated) — the single source of truth for the agent's next move. The framework puts it on the wire whenever a failure carrying that `reason` arrives without a hint — a bare `ctx.fail('reason')` or a service throw with `data: { reason }` — as `data.recovery.hint`, mirrored into `content[]` text unless the message already contains it verbatim; override with an explicit `{ recovery: { hint: '...' } }` when dynamic runtime context matters. A declared `retryable` reaches the same failures the same way, as `data.retryable`, unless the throw sets its own. Every error envelope also carries `data.requestId`, the id the server's log records for that call carry, and `content[]` closes with `(reason … · request <id>)`. Mark an entry the service layer throws with `thrownBy: 'service'` so `error-contract-unthrown` skips it — lint-only metadata, nothing at runtime reads it. Baseline codes (`InternalError`, `ServiceUnavailable`, `Timeout`, `ValidationError`, `SerializationError`, `RequestCancelled`) bubble freely and don't need declaring.

```ts
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';

errors: [
  { reason: 'sequence_not_found', code: JsonRpcErrorCode.NotFound,
    when: 'No OEIS entry exists for the requested A-number.',
    recovery: 'No OEIS entry has this A-number; find the right one with oeis_search_sequences or oeis_identify_sequence.' },
],
async handler(input, ctx) {
  const record = await getOeisService().getRecord(input.aNumber, ctx);
  if (!record) throw ctx.fail('sequence_not_found', `OEIS has no entry ${input.aNumber}.`);
  // … the full entry or an outline, or a page of the selected sections (see the Tool pattern)
}
```

**Declare contracts inline on each tool.** The contract is part of the tool's public surface — one file should give the full picture. Don't extract a shared `errors[]` constant; per-tool repetition is the intended cost of locality.

**Fallback (no contract entry fits):** throw via factories or plain `Error`.

```ts
// Error factories — explicit code
import { notFound, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
throw notFound('Item not found', { itemId });
throw serviceUnavailable('API unavailable', { url }, { cause: err });

// Plain Error — framework auto-classifies from message patterns
throw new Error('Item not found');           // → NotFound
throw new Error('Invalid query format');     // → ValidationError

// McpError — when no factory exists for the code
import { McpError, JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
throw new McpError(JsonRpcErrorCode.InitializationFailed, 'Connection failed', { pool: 'primary' });
```

See framework CLAUDE.md and the `api-errors` skill for the full auto-classification table, all available factories, and the contract reference.

---

## Structure

```text
src/
  index.ts                                # createApp() entry point, server instructions, canvas wiring
  config/
    server-config.ts                      # OEIS_QUEUE_MAX_WAIT_MS (Zod schema)
  services/
    canvas-accessor.ts                    # Optional DataCanvas accessor, lenient gate, OEIS_TERMS_SCHEMA
    oeis/
      oeis-service.ts                     # oeis.org client: pacer, retry, fetch boundaries, LRU, b-file & linked-file readers
      file-url.ts                         # Pre-fetch allowlist, canonicalization, and userinfo masking for linked file URLs
      internal-format.ts                  # Parser for /search?fmt=text pages and query_rejected classification
      normalize-record.ts                 # JSON record → normalized SequenceRecord
      lru-cache.ts                        # Byte-budgeted LRU
      types.ts                            # Domain types, SECTION_NAMES
  mcp-server/
    shared/
      oeis-schemas.ts                     # ANumberSchema, blankAsUnset, pageStartSchema, SequenceSummarySchema
      markdown.ts                         # codeSpan / fence for contributor text, inline for tokens, summaryLines
      data-line-limit.ts                  # Data-line trigger and sentence for the term-matching zero-hit notices
      lifecycle-notice.ts                 # Shared dead / allocated / recycled lifecycle notice
    tools/definitions/
      index.ts                            # allToolDefinitions barrel
      oeis-identify-sequence.tool.ts
      oeis-search-sequences.tool.ts
      oeis-get-sequence.tool.ts
      oeis-get-terms.tool.ts              # Plain slice + optional DataCanvas staging when enabled
      oeis-dataframe-describe.tool.ts     # Opt-in DataCanvas describe (disabledTool() when off)
      oeis-dataframe-query.tool.ts        # Opt-in DataCanvas read-only SQL SELECT (disabledTool() when off)
      oeis-read-file.tool.ts              # Contributor-linked text / .html file reader
      oeis-get-cross-refs.tool.ts
      oeis-list-reference.tool.ts
    resources/definitions/
      index.ts                            # allResourceDefinitions barrel
      oeis-sequence.resource.ts           # oeis://sequence/{aNumber}
tests/                                    # Mirrors src/; fixtures/ holds upstream payloads and fetch fakes
docs/
  design.md                               # Tool surface, upstream API reference, design decisions
```

---

## Naming

| What | Convention | Example |
|:-----|:-----------|:--------|
| Files | kebab-case with suffix | `oeis-get-terms.tool.ts` |
| Tool/resource names | snake_case, `oeis_` prefix | `oeis_get_terms` |
| Directories | kebab-case | `src/services/oeis/` |
| Descriptions | Single string or template literal, no `+` concatenation | `'List terms a(n) of a sequence with their indices n. …'` |

---

## Skills

Development skills live in `framework-skills/`. Read the matching skill directly and run `bun run list-skills` for the registry. Root `skills/` is reserved for skills that teach clients how to use the server's tools. Plugin hosts discover them there, and MCP clients can access them when the server enables `createApp({ skills: 'skills' })`. Use `add-skill` and validate the tree with `bun run lint:packaging`.

**Agent skill directory:** Copy skills into the directory your agent discovers (Claude Code: `.claude/skills/`, others: equivalent). Skills then load as context without referencing `framework-skills/` paths. After framework updates, run the `maintenance` skill — Phase B re-syncs the agent directory.

Available skills:

| Skill | Purpose |
|:------|:--------|
| `setup` | Post-init project orientation |
| `design-mcp-server` | Design tool surface, resources, and services for a new server |
| `add-tool` | Scaffold a new tool definition |
| `add-app-tool` | Scaffold an MCP App tool + paired UI resource |
| `add-resource` | Scaffold a new resource definition |
| `add-prompt` | Scaffold a new prompt definition |
| `add-skill` | Author and verify a skill the server publishes to its users' agents |
| `add-service` | Scaffold a new service integration |
| `add-test` | Scaffold test file for a tool, resource, or service |
| `field-test` | Exercise tools/resources/prompts with real inputs, verify behavior, report issues |
| `tool-defs-analysis` | Read-only audit of MCP definition language across the surface — voice, leaks, defaults, recovery hints, output descriptions |
| `security-pass` | Audit server for MCP-flavored security gaps: output injection, scope blast radius, input sinks, tenant isolation |
| `code-simplifier` | Post-session cleanup against `git diff` — modernize syntax, consolidate duplication, align with the codebase |
| `polish-docs-meta` | Finalize docs, README, metadata, and agent protocol for shipping |
| `git-wrapup` | Land working-tree changes as a commit stack — version bump, changelog, verify, commit by concern, release commit on top. No tag, no push to main; opens the release PR when the project declares release PR mode |
| `release-pr-review` | Review pass on an open release PR — simplifier + correctness review, fixes as ordinary commits on top of the stack, PR body kept in sync. Release PR mode only |
| `release-and-publish` | Fast-forward merge (release PR mode) + tag + push + npm + MCP Registry + GH Release + Docker. Picks up from `git-wrapup` |
| `maintenance` | Investigate changelogs, adopt upstream changes, sync skills to agent dirs |
| `orchestrations` | Chain task skills into a gated multi-phase pipeline — build-out, QA-fix, update-ship — when you can spawn sub-agents |
| `report-issue-framework` | File a bug or feature request against `@cyanheads/mcp-ts-core` via `gh` CLI |
| `report-issue-local` | File a bug or feature request against this server's own repo via `gh` CLI |
| `techniques` | Catalog of response/data-shaping techniques — overflow handling, payload shaping, retrieval patterns |
| `api-auth` | Auth modes, scopes, JWT/OAuth |
| `api-canvas` | DataCanvas: register tabular data, run SQL, export, plus the `spillover()` helper for big result sets — Tier 3 opt-in |
| `api-config` | AppConfig, parseConfig, env vars |
| `api-context` | Context interface, RequestContext, logger, state, multi-round-trip input |
| `api-errors` | McpError, JsonRpcErrorCode, error patterns |
| `api-linter` | Definition linter rule catalog — invoked by `bun run lint:mcp` and `devcheck` |
| `api-mirror` | MirrorService: persistent self-refreshing local mirror (embedded SQLite + FTS5) of a bulk upstream dataset — Tier 3 opt-in |
| `api-services` | LLM, Speech, Graph services |
| `api-testing` | createMockContext, test patterns |
| `api-utils` | Formatting, parsing, security, pagination, scheduling, telemetry helpers |
| `api-telemetry` | OTel catalog: spans, metrics, completion logs, env config, cardinality rules |
| `api-workers` | Cloudflare Workers runtime |

**Chaining skills into pipelines.** When the user wants a multi-phase effort — build this server out, QA-and-fix the surface, update-and-ship — *and you can spawn sub-agents*, `framework-skills/orchestrations/SKILL.md` sequences the task skills above into a gated pipeline with verification at each step. Read it to drive the run. Optional: skip it if you can't orchestrate sub-agents, and ignore it entirely if you were *spawned* as one — you've already been scoped to a single phase.

When you complete a skill's checklist, check the boxes and add a completion timestamp at the end (e.g., `Completed: 2026-03-11`).

---

## Commands

**Runtime:** Scripts use Bun's native TypeScript execution — `bun run <cmd>` is the standard invocation. `npm run <cmd>` also works (npm delegates to bun).

| Command | Purpose |
|:--------|:--------|
| `bun run build` | Compile TypeScript |
| `bun run rebuild` | Clean + build |
| `bun run clean` | Remove build artifacts |
| `bun run devcheck` | Lint + format + typecheck + security + changelog sync |
| `bun run audit:fix` | `bun audit fix` — upgrade vulnerable packages to the lowest safe version within existing ranges (`--dry-run` previews, `--latest` rewrites ranges). First response when `devcheck` flags a transitive advisory; then `bun update <name>`, then `bun dedupe` |
| `bun run audit:refresh` | Delete `bun.lock` and reinstall. Last resort after `audit:fix`, `bun update <name>`, and `bun dedupe` — re-resolves every ranged dep (the framework pin included) and rewrites the lockfile as `lockfileVersion: 2` |
| `bun run lint:mcp` | Run the MCP definition linter standalone (rule catalog: `api-linter` skill) |
| `bun run lint:packaging` | Packaging surface checks — `package.json` `author`, `server.json`/`manifest.json` env-var parity, `.mcpbignore` coverage, plugin manifests, the published `skills/` tree, one `@opentelemetry/api` version for the framework and the OTel SDK (run by devcheck) |
| `bun run list-skills` | Print the skill registry |
| `bun run tree` | Generate directory structure doc |
| `bun run format` | Auto-fix formatting (safe fixes only) |
| `bun run format:unsafe` | Also apply Biome's unsafe autofixes — review the diff; they can change behavior |
| `bun run test` | Run tests (Vitest — use `bun run test`, not `bun test`) |
| `bun run test:coverage` | Run tests with coverage |
| `bun run start:stdio` | Production mode (stdio) |
| `bun run start:http` | Production mode (HTTP) |
| `bun run changelog:build` | Regenerate `CHANGELOG.md` from `changelog/*.md` |
| `bun run changelog:check` | Verify `CHANGELOG.md` is in sync (used by devcheck) |
| `bun run bundle` | Build, pack, and clean a `.mcpb` for one-click Claude Desktop install |
| `bun run release:github` | Create the GitHub Release from the version's annotated tag and attach the `.mcpb` bundle (run by `release-and-publish`) |
| `bun run publish-mcp` | Log in to the MCP Registry and publish `server.json` (run by `release-and-publish`) |

**CI is one file.** `.github/workflows/codeql.yml` (scaffolded) is the only GitHub Actions workflow: CodeQL is GitHub-owned end to end, and the file runs only while the repo's CodeQL *default setup* is turned off. Verification — `devcheck`, tests, the release gates — runs locally; don't add a workflow that re-runs it.

---

## Bundling

`bun run bundle` builds a stdio `.mcpb` bundle for Claude Desktop. `mcpb pack` reads `.mcpbignore`, so add a root-anchored entry for each new development path (such as `/docs/`). Root `skills/` ships with the bundle. `scripts/clean-mcpb.ts` prunes dev dependencies, dependency-shipped agent docs, platform-specific native bindings, node-gyp build output, build-only package files, and dependency test suites. Runtime SDK modules inside a dependency's nested `skills/` directory stay in the bundle.

**Adding an env var requires both files:** `server.json` (registry discovery, `environmentVariables[]`) and `manifest.json` (bundle install UX, `mcp_config.env` + `user_config`). `lint:packaging` (run by `devcheck`) verifies the env var names match, that every `user_config` option is wired into `mcp_config.env` as `"X": "${user_config.X}"` (the host substitutes nothing else — `"${X}"` reaches the server as that literal string), and that an optional string option carries `"default": ""`.

**README install badges** (Claude Desktop `.mcpb`, Codex, GitHub Copilot) and the `encodeURIComponent` config-generation command are ship-time concerns — run the `polish-docs-meta` skill, which carries the badge format, layout, and generation snippets in `framework-skills/polish-docs-meta/references/readme.md`.

---

## Changelog

Directory-based, grouped by minor series via the `.x` semver-wildcard convention. Source of truth: `changelog/<major.minor>.x/<version>.md` (e.g. `changelog/0.1.x/0.1.0.md`) — one file per release, shipped in the npm package. At release, author the per-version file with a concrete version and date, then run `npm run changelog:build` to regenerate the rollup. `changelog/template.md` is a **pristine format reference** — never edited or moved; read it for the frontmatter + section layout when scaffolding. `CHANGELOG.md` is a **navigation index** (header + link + summary per version), regenerated by `npm run changelog:build` — devcheck hard-fails on drift; never hand-edit it.

Each per-version file opens with YAML frontmatter:

```markdown
---
summary: "One-line headline, ≤350 chars"  # required — powers the rollup index
breaking: false                            # optional — true flags breaking changes
security: false                            # optional — true ONLY for a source-code security fix, never a dependency CVE bump
---

# 0.1.0 — YYYY-MM-DD
...
```

`breaking: true` renders a `· ⚠️ Breaking` badge — use it when consumers must update code on upgrade (signature changes, removed APIs, config renames). `security: true` renders a `· 🛡️ Security` badge and pairs with a `## Security` body section — set it only for a security fix in this server's *own source code*, never for a routine dependency or transitive CVE bump (record those under `## Dependencies`). When both are set, badges render `· ⚠️ Breaking · 🛡️ Security`.

`agent-notes` is an optional free-form field for maintenance agents processing the release downstream. Content here won't appear in the rendered CHANGELOG — it's consumed by agents running the `maintenance` skill. Use it for adoption instructions that don't fit the human-facing sections: new files to create, fields to populate, one-time migration steps. Omit entirely when there's nothing to say.

**Section order:** the Keep a Changelog sequence — Added, Changed, Deprecated, Removed, Fixed, Security — then `Dependencies` last. Include only sections with entries — don't ship empty headers.

**Tag annotations** render as GitHub Release bodies via `--notes-from-tag`. They must be structured markdown — never a flat comma-separated string. Subject omits the version number (GitHub prepends it). See `changelog/template.md` for the full format reference.

---

## Publishing

**Every release goes through a release PR, straight-through** — `git-wrapup`'s "Release PR mode", mode `straight-through`. One run: `git-wrapup` lands the commit stack on `release/<version>`, pushes it, and opens the PR (title = the release commit subject, body = the release digest: theme line, `## Changes`, `## Gates`, changelog link last); `release-and-publish` then fast-forwards `main` locally with `git merge --ff-only`, creates the tag on `main`'s tip, pushes `main` and the tag, deletes the branch, and publishes. A caller's brief may run a given release as `gated` instead — a `release-pr-review` pass on the open PR before `release-and-publish`. **Never merge through the GitHub UI or `gh pr merge`**: squash and rebase-merge are disabled in the repo settings because both rewrite the stack (rebase-merge also strips the SSH signatures), and a merge commit breaks the linear history.

---

## Imports

```ts
// Framework — z is re-exported, no separate zod import needed
import { tool, z } from '@cyanheads/mcp-ts-core';
import { McpError, JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';

// Server's own code — via path alias
import { getOeisService } from '@/services/oeis/oeis-service.js';
```

---

## Checklist

- [ ] Zod schemas: all fields have `.describe()`, only JSON-Schema-serializable types (no `z.custom()`, `z.date()`, `z.bigint()`, `z.symbol()`, `z.void()`, `z.map()`, `z.set()`, `z.function()`, `z.nan()`; no `.transform()` in `output`, though one in `input` lists as its input type)
- [ ] Optional and defaulted inputs wrapped in `blankAsUnset`; A-numbers through `ANumberSchema`; paging through `pageStartSchema`
- [ ] Every oeis.org request goes through `OeisService` (paced, retried, cached); no `fetch` in a handler
- [ ] Terms and b-file values stay decimal strings; every record and row keeps its `https://oeis.org/A######` `url`
- [ ] Contributor-written text reaches `format()` only through `codeSpan()` (inline slots) or `fence()` (line sections and linked files); link and file URLs through `codeSpan()`; upstream tokens through `inline()`
- [ ] `pacer_shed` and `upstream_rate_limited` declared (`thrownBy: 'service'`) with recoveries naming the tool; `sequence_not_found` thrown by the handler via `ctx.fail`
- [ ] JSDoc `@fileoverview` + `@module` on every file
- [ ] `ctx.log` for logging, `ctx.enrich` for notices, totals, and paging context
- [ ] Handlers throw on failure — error factories or plain `Error`, no try/catch (the cross-references name batch, which degrades to unresolved rows, is the one deliberate exception)
- [ ] `format()` renders all data the LLM needs — different clients forward different surfaces (Claude Code → `structuredContent`, Claude Desktop → `content[]`); both must carry the same data
- [ ] Raw/domain/output schemas reviewed against real upstream sparsity: a field OEIS leaves out stays absent, never invented
- [ ] Tests include at least one sparse payload case with omitted upstream fields; upstream responses come from fixtures, never the live site
- [ ] Registered in `createApp()` arrays via the barrels in `src/mcp-server/*/definitions/index.ts`
- [ ] Tests use `createMockContext()` from `@cyanheads/mcp-ts-core/testing`
- [ ] `docs/design.md` updated when the surface or a design decision changes
- [ ] New env var added everywhere: `.env.example`, README config table, `server.json` (both entries), `manifest.json`, `.claude-plugin/plugin.json`, `.codex-plugin/mcp.json` `env_vars`
- [ ] `.codex-plugin/plugin.json` populated — `name`, `version`, `description`, `repository`, `license` from `package.json`; `interface.displayName` = the unscoped repo name (never the npm scope — `lint:packaging` enforces this); `interface.shortDescription` from `package.json` description
- [ ] `.codex-plugin/mcp.json` updated — server name key is the unscoped repo name; every user-supplied variable (API key, contact email, instance URL) is listed in `env_vars` so Codex forwards it from the user's environment. Never write `"KEY": ""` into `env` — an empty value replaces the user's exported key and is read as unset
- [ ] `.claude-plugin/plugin.json` populated — `name`, `version`, `description`, `author`, `repository`, `license`, `keywords` from `package.json`; inline `mcpServers` entry keyed by the unscoped repo name. Every user-supplied variable is declared under `userConfig` (`type`, `title`, `description`; `sensitive: true` for keys and tokens; `required: true` or `default: ""`) and referenced from `env` as `"KEY": "${user_config.<option>}"` — mirror the `user_config` block in `manifest.json`. Never write `"KEY": ""` into `env`
- [ ] `npm run devcheck` passes

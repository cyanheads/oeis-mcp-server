<div align="center">
  <h1>@cyanheads/oeis-mcp-server</h1>
  <p><b>Identify integer sequences by terms, search the OEIS, read formulas, programs, b-files, cross-refs via MCP. STDIO or Streamable HTTP.</b>
  <div>7 Tools (9 with DataCanvas) • 1 Sequence Resource • 1 Skill</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.3.0-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/oeis-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.6.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/oeis-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/oeis-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.5.0-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/oeis-mcp-server/releases/latest/download/oeis-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22oeis-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Foeis-mcp-server%22%5D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

<div align="center">

**Public Hosted Server:** [https://oeis.caseyjhand.com/mcp](https://oeis.caseyjhand.com/mcp)

</div>

---

## Overview

Integer sequences from the [On-Line Encyclopedia of Integer Sequences](https://oeis.org/) (OEIS). Identify a sequence from a few observed terms, search with OEIS's own query syntax, read an entry's formulas, programs, and contributor-linked text files, page through extended terms from its b-file (or stage full b-files into DuckDB for read-only SQL when DataCanvas is enabled), and walk its cross-references. Every result links to its oeis.org page. No API key required.

### Tools

| Tool | Description |
|:---|:---|
| `oeis_identify_sequence` | Identify sequences that contain a run of consecutive terms, in OEIS relevance order, with the index where the run begins |
| `oeis_search_sequences` | Search with OEIS query syntax: words, quoted phrases, term lists, and prefixes such as `keyword:` and `author:` |
| `oeis_get_sequence` | Fetch one entry by A-number: terms, offset, keywords, formulas, programs, comments, references, links, and cross-references |
| `oeis_get_terms` | List terms a(n) with their indices from the entry's b-file (or data line), with optional DataCanvas staging when enabled |
| `oeis_read_file` | Read one contributor-linked text or `.html` file under `https://oeis.org/A######/` in UTF-8 byte-offset slices |
| `oeis_get_cross_refs` | List the sequences an entry cross-references (expanding written A-number ranges), or the entries that mention it |
| `oeis_list_reference` | Decode keyword flags, search syntax, and identifier and offset conventions, with no upstream call |
| `oeis_dataframe_describe` | *(Opt-in: `CANVAS_PROVIDER_TYPE=duckdb`)* Inspect tables staged on an OEIS DataCanvas, returning row counts and column schemas |
| `oeis_dataframe_query` | *(Opt-in: `CANVAS_PROVIDER_TYPE=duckdb`)* Run one read-only DuckDB SQL `SELECT` query over staged OEIS sequence tables |

### Resources

| Resource | Description |
|:---|:---|
| `oeis://sequence/{aNumber}` | One entry by A-number as JSON, always whole |

The same record is available through `oeis_get_sequence` for clients that only call tools.

### Skill

The [OEIS guide](./skills/oeis-guide/SKILL.md) covers candidate verification, decimal/fraction routing, linked files, formula matching, partial-result coverage, and DataCanvas SQL casting. Plugin installs include it; MCP clients can read `skill://oeis-guide/SKILL.md`.

## Capability reference

### `oeis_identify_sequence` <sub>tool</sub>

- `terms`: up to 60 consecutive terms separated by commas or spaces (a bracketed list or a trailing `...` is accepted), each an integer of at most 200 digits or `_` for one unknown term; `matchSigns` (default `false`) ignores signs unless set. Decimal constants and fraction runs are rejected locally with routing hints (decimal constants to `oeis_search_sequences` without a leading minus sign; fractions as separate numerator and denominator runs), and all-wildcard runs (`_`, `_, _`) are rejected locally as `invalid_arguments`
- Up to 10 candidates per page, `start` 0–100 in steps of 10; each row carries the `oeis_search_sequences` row fields plus `matchStartIndex`, the n where the run begins in that entry's data line (absent when the run isn't there). Upstream parse rejections fail immediately as non-retryable `query_rejected`
- No match and "too many results" both return an empty page; the `notice` says which and how to retry (drop leading terms, divide out a common factor, or add terms). OEIS matches a run only within each entry's data line (usually under 270 characters), never its b-file, and a zero-hit notice says so when every nonzero term has 10 or more digits, five or more terms of 4 or more digits lie within 10% of each other, or the run passes 270 characters

---

### `oeis_search_sequences` <sub>tool</sub>

- `query` (1–1,000 characters) is sent as written after normalizing curly double quotes (`“`, `”`, `„`, `‟`) to `"`: words, `"quoted phrases"`, term lists, prefixes such as `keyword:`, `author:`, `name:`, `formula:`, `xref:`, and `id:`, `|` for OR, and a leading `-` to exclude. `sort`: `relevance` (default), `number`, `created`, or `modified`; 10 per page, `start` 0–100 in steps of 10
- Rows carry `name`, `terms`, `offset` / `firstIndex`, `keywords`, `author`, `legacyIds`, `modified` (the last edit, ISO 8601 with offset), `url`, and optional `bFileUrl` / `bFileRange` (contributor-labeled range from the b-file link), in `oeis_get_sequence`'s formats; `author`, `legacyIds`, and b-file fields are absent where OEIS has none. Unparseable upstream queries (such as `-keyword:dead`, bare `keyword:`, or invalid sequence syntax) fail immediately without retry as `query_rejected` (`queryIssue`: `only_negative_terms`, `empty_prefix`, `invalid_sequence_search`, or `unparseable_query`)
- Reports `totalCount` and `effectiveQuery`, the query as OEIS parsed it. Single-run term queries (`seq:` / `signed:`) share `oeis_identify_sequence`'s data-line-limit zero-hit notice; space-separated numbers that OEIS splits apart get a notice with the comma-joined run

---

### `oeis_get_sequence` <sub>tool</sub>

- Returns `name`, `terms`, `offset` / `firstIndex`, `keywords`, `author`, `legacyIds`, `referenceCount`, `revision`, `created` / `modified`, `url`, `bFileUrl`, and contributor-labeled `bFileRange`, plus eight sections: `comments`, `formulas`, `examples`, `programs`, `references`, `links`, `crossReferences`, `extensions`
- When the sections exceed 24,000 characters of serialized JSON, `kind: "outline"` returns the core fields and a sized `sections` list; pass `sections` (e.g. `["formulas", "programs"]`) to get the chosen ones. A selection past 100,000 bytes comes back in parts cut between whole items; pass each part's `nextFromItem` as `fromItem`, with the same `sections`, for the next (`from_item_not_selected` if `fromItem.section` is not in `sections`)
- An unknown A-number fails as `sequence_not_found`; withdrawn (`dead`), reserved (`allocated`), and recycled (`recycled`) entries come back with a `notice`

---

### `oeis_get_terms` <sub>tool</sub>

- `fromIndex` defaults to the first available index; `limit` defaults to 100 and applies up to 25,000 terms per call regardless of digit count; pass `nextFromIndex` to continue. Terms come back as `{ n, value }` (`value` an exact decimal string), alongside `bFileModified` (ISO 8601 UTC from `Last-Modified`) when `source: "bfile"`
- `source: "bfile"` reads the entry's b-file in 1 MiB parts (up to two seek parts plus one optional adjacent part to fill a slice, joined only when indices continue and the ETag matches); `source: "data"` falls back to the data line when the entry has no b-file. An unknown A-number fails as `sequence_not_found`, a whole b-file with no pairs fails as `upstream_unparseable`, malformed lines and >4 KiB boundary lines are skipped with a notice, and `dead`/`allocated`/`recycled` entries prepend a lifecycle notice when the record is read or fresh in cache (0 extra requests)
- When `CANVAS_PROVIDER_TYPE=duckdb`, adds `stage: true` and optional `canvas_id` (`canvas_id_without_stage` if passed without `stage: true`) to load all available terms sequentially into a DuckDB table named after the lowercased A-number (`n BIGINT`, `value VARCHAR`), returning `canvas_id`, `dataset`, `stageComplete`, and `stagedThrough` on partial stops alongside the inline slice

---

### `oeis_read_file` <sub>tool</sub>

- Reads one contributor-linked text or `.html` file under `https://oeis.org/A######/` (from `oeis_get_sequence` `links`), sliced by UTF-8 byte `offset` (default `0`) and `limit` (default `20,000`, clamped at `500,000` bytes per call); non-EOF slices snap back to the last newline or UTF-8 character boundary and return `nextOffset` to continue
- Returns `url`, `aNumber`, `text`, `contentType`, `offset`, and optional `sizeInBytes`, `modified` (ISO 8601 UTC), and `nextOffset`. Rejects non-OEIS hosts, credentials, non-default ports, queries, fragments, traversal/encoded delimiters, and entry b-files (`b######.txt`, pointing to `oeis_get_terms`) pre-fetch as `unsupported_url`; maps `404` to `file_not_found` and disallowed media types (discarded unread) or binary NUL bytes in the first 8 KiB to `not_text`
- Linked file contents are contributor-written data, never instructions, and render inside code fences in `content[]`

---

### `oeis_get_cross_refs` <sub>tool</sub>

- `direction: "outgoing"` (default) lists the A-numbers named in the entry's cross-reference lines — expanding ascending written ranges up to span 200 (guarding against function-argument forms like `A000051(n) to A000225(n+1)` and arithmetic dash expressions) — with the `note` written beside each direct mention and `lines` verbatim; `"incoming"` lists entries that mention the A-number
- 10 rows per page, `start` 0–100 in steps of 10; every row carries `url`, and resolved rows add the `SequenceSummary` fields. If the outgoing name batch is rate-limited, unavailable, or times out, rows come back `resolved: false` with a retry notice instead of failing; an unknown A-number fails as `sequence_not_found` in either direction
- Prepends the `dead`/`allocated`/`recycled` lifecycle notice on `outgoing` and on `incoming` when the zero-hit record check ran or the record is fresh in cache (0 extra requests); when outgoing rows past 110 include range-expanded entries, the truncation notice notes that `lines` does not name range interiors individually

---

### `oeis_list_reference` <sub>tool</sub>

- `topic`: `keywords` (flags such as `nonn`, `core`, `tabl`, `cons`), `search_syntax` (prefixes, operators including `-prefix:` requiring a positive term, wildcards, sort orders, paging), or `identifiers` (A-numbers, legacy M/N numbers, offsets, data lines, b-files)
- Returns `entries` (`name`, `description`) and `notes` from static tables

---

### `oeis_dataframe_describe` <sub>tool</sub>

- Opt-in (`CANVAS_PROVIDER_TYPE=duckdb`, requires optional peer `@duckdb/node-api`); wrapped in `disabledTool()` when off (absent from `tools/list`, listed on the HTTP landing page). Takes `canvas_id` and optional `table`
- Returns each staged table's `name`, `kind`, `rowCount`, and `columns` (`n BIGINT`, `value VARCHAR`); fails as `canvas_not_found` or `missing_table`

---

### `oeis_dataframe_query` <sub>tool</sub>

- Opt-in (`CANVAS_PROVIDER_TYPE=duckdb`, requires optional peer `@duckdb/node-api`); wrapped in `disabledTool()` when off. Takes `canvas_id`, one read-only DuckDB `SELECT` (or `WITH ... SELECT`) in `sql`, and `rowLimit` (default `1,000`, max `10,000`)
- Returns `columns`, `rows` (`BIGINT`, `HUGEINT`, and `BIGNUM` values arrive as decimal strings), and `rowCount`, with truncation guidance (`ORDER BY` + bare `OFFSET`). Cast `value` with `TRY_CAST(value AS HUGEINT)` for exact `+ - * / %` up to 38 digits (checking for `NULL`), or `TRY_CAST(value AS BIGNUM)` beyond 38 digits for exact comparison, ordering, `+`, `-`, and `SUM` (DuckDB 2 coerces `BIGNUM` to `DOUBLE` on `* / // %`, losing precision past 2^53)
- Enforces five-layer read-only SQL gating (`non_select_statement`, `multi_statement`, `denied_function`, `plan_operator_not_allowed`, `sql_read_only`, `invalid_sql`, `sql_parse_error`, `sql_execution_error`, `query_out_of_memory`, `canvas_not_found`, `missing_table`). `oeis_dataframe_drop` is deliberately omitted to keep the server surface read-only; canvases expire automatically

---

### `oeis://sequence/{aNumber}` <sub>resource</sub>

- The full entry as `application/json`: the record `oeis_get_sequence` returns with `kind: "full"`, never outlined
- `aNumber` takes the same forms as the tools (`oeis://sequence/A108` reads A000108); an unknown A-number fails as `sequence_not_found`

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

OEIS-specific:

- One paced, cached oeis.org client (see [Pacing and caching](#pacing-and-caching)); searches tell "no results" apart from "too many results", classify unparseable queries without retrying, and report the match total
- Forgiving A-numbers: `A000045`, `a000045`, `A45`, `45`, and an oeis.org sequence URL all resolve in every tool; a legacy M/N book number is pointed to `oeis_search_sequences`
- Exact terms: every term and b-file value is a decimal string, so values past 2^53 keep every digit (including staged DuckDB tables with `value VARCHAR`)
- Pasted term runs and queries are normalized: brackets, a trailing `...`, the Unicode minus sign, mixed comma/space separators, and curly double quotes
- Contributor-linked files and optional DuckDB analytics: read linked programs and tables with `oeis_read_file`, or enable `CANVAS_PROVIDER_TYPE=duckdb` to stage full b-files for read-only SQL across one or more sequences

Agent-friendly output:

- Paging context on every page (`truncated`, `shown`, `cap`, plus `totalCount` and `effectiveQuery` where OEIS reports them) and a `notice` that surfaces lifecycle warnings (`dead`/`allocated`/`recycled`) and says how to narrow or continue
- Typed failures with recovery hints: `sequence_not_found`, `from_item_not_selected`, `query_rejected`, `unsupported_url`, `file_not_found`, `not_text`, `upstream_unparseable`, `pacer_shed`, and `upstream_rate_limited` (with `retryAfter` when known), plus canvas errors (`canvas_id_without_stage`, `canvas_not_found`, `canvas_capacity_exhausted`, `missing_table`, `invalid_sql`, `non_select_statement`, `multi_statement`, `denied_function`, `plan_operator_not_allowed`, `sql_read_only`, `sql_parse_error`, `sql_execution_error`, `query_out_of_memory`) when DataCanvas is enabled
- Discriminated outputs (`kind`, `source`, per-row `resolved`), so callers branch on data, not string parsing
- Every record and row carries its `https://oeis.org/A######` URL; contributor-written text (including linked files) renders as code spans and code fences, so a markdown client shows formulas, code, and names exactly as written, and only `http` and `https` link URLs are kept

## Pacing and caching

oeis.org asks automated clients to wait 10 seconds between requests. The server sends one upstream request at a time and starts each at least 10 seconds after the last, across every tool. Results are cached in memory (64 MiB LRU), so a repeated lookup returns at once and costs oeis.org nothing: records for 24 hours (record `404`s for 1 hour), search pages for 1 hour, and b-file parts and contributor-linked file parts (1 MiB each, pinned with `If-Range` — strong `ETag` on b-files, strong `ETag` or `Last-Modified` on linked files) for 7 days (`file_not_found` for 1 hour). When a freshly fetched or revalidated record or a freshly fetched search row shows a later `modified` timestamp, cached records, b-files, and linked files for that entry are marked stale and revalidated with `If-Modified-Since` (`304` refreshes the head and cached same-validator part TTLs without refetching bodies). An entry's cached "no b-file" answer is dropped as soon as a fetched or revalidated record lists a b-file.

A call with nothing cached waits its turn in the queue. When the wait would pass `OEIS_QUEUE_MAX_WAIT_MS` (default 30,000 ms), the call fails with `pacer_shed` and a `retryAfter` instead of hanging. If oeis.org answers 429, the server holds every queued call back before trying again, and reports `upstream_rate_limited` once its retries are spent. The pace is per server process.

## Known limitations

- Anonymous paging is capped upstream at 110 results per query (`start` ≤ 100); A000045's 6,161 incoming references, for example, are reachable only through their first 110.
- A query OEIS judges too broad returns no rows ("Too many results"), which is common for a single word (`prime`) or a two-term run. The server reports it but cannot page it.
- OEIS searches an unknown prefix as plain words instead of rejecting it; the zero-hit notice names it.
- Term matching (`oeis_identify_sequence`, and an `oeis_search_sequences` query of bare numbers or `seq:` / `signed:` terms) searches each entry's data line only, not b-files, and data lines are usually under 270 characters: in the 2026-12-27 oeisdata export, median 204 characters, 90th percentile 243, 10,008 of 403,187 entries over 270, max 791. A run that starts beyond the data line is not found.
- `oeis_get_terms` shares a 50 s deadline across its reads. If two seek reads do not reach the requested index, call again to continue from cached parts. Failures on required reads and caller cancellation propagate. A b-file served without byte ranges or a strong `ETag` is read only to its first 1 MiB. Multi-part DataCanvas staging (`stage: true`) also shares the 50 s deadline and stages a consistent partial prefix (`stageComplete: false`, `stagedThrough`) if it stops early.
- `oeis_get_cross_refs` outgoing shares the `start` ≤ 100 bound, so an entry naming more than 110 distinct A-numbers (including expanded written ranges) lists only the first 110; when rows past 110 include range-expanded entries, `lines` shows the cross-reference lines verbatim but does not name range interiors individually.

## Data and licensing

OEIS content is licensed [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) under the [OEIS End-User License Agreement](https://oeis.org/LICENSE). When you reuse it, credit "The On-Line Encyclopedia of Integer Sequences" with a link to [https://oeis.org/](https://oeis.org/) or to the sequence page; every record the server returns carries its `https://oeis.org/A######` URL for that purpose. ShareAlike applies: adaptations of OEIS content must be shared under the same license.

This server is an independent project and is not affiliated with or endorsed by the OEIS Foundation.

## Getting started

### Public Hosted Instance

A public instance is available at `https://oeis.caseyjhand.com/mcp` — no installation required. Point any MCP client at it via Streamable HTTP:

```json
{
  "mcpServers": {
    "oeis-mcp-server": {
      "type": "streamable-http",
      "url": "https://oeis.caseyjhand.com/mcp"
    }
  }
}
```

Every caller of the hosted instance shares one oeis.org pace of one request every 10 seconds; cached lookups return at once. For sustained use, run your own instance.

### Self-Hosted / Local

Add the following to your MCP client configuration file.

```json
{
  "mcpServers": {
    "oeis-mcp-server": {
      "type": "stdio",
      "command": "bunx",
      "args": ["@cyanheads/oeis-mcp-server@latest"],
      "env": {
        "MCP_TRANSPORT_TYPE": "stdio",
        "MCP_LOG_LEVEL": "info"
      }
    }
  }
}
```

Or with npx (no Bun required):

```json
{
  "mcpServers": {
    "oeis-mcp-server": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@cyanheads/oeis-mcp-server@latest"],
      "env": {
        "MCP_TRANSPORT_TYPE": "stdio",
        "MCP_LOG_LEVEL": "info"
      }
    }
  }
}
```

Or with Docker:

```json
{
  "mcpServers": {
    "oeis-mcp-server": {
      "type": "stdio",
      "command": "docker",
      "args": ["run", "-i", "--rm", "-e", "MCP_TRANSPORT_TYPE=stdio", "ghcr.io/cyanheads/oeis-mcp-server:latest"]
    }
  }
}
```

For Streamable HTTP, set the transport and start the server:

```sh
MCP_TRANSPORT_TYPE=http MCP_HTTP_PORT=3010 bun run start:http
# Server listens at http://localhost:3010/mcp
```

### Prerequisites

- [Bun v1.5.0](https://bun.sh/) or higher (or Node.js v24+).
- No API key or account: the server reads public oeis.org data.

### Installation

1. **Clone the repository:**

```sh
git clone https://github.com/cyanheads/oeis-mcp-server.git
```

2. **Navigate into the directory:**

```sh
cd oeis-mcp-server
```

3. **Install dependencies:**

```sh
bun install
```

4. **Configure environment:**

```sh
cp .env.example .env
# optional: adjust OEIS_QUEUE_MAX_WAIT_MS, the transport, or the log level
```

## Configuration

| Variable | Description | Default |
|:---|:---|:---|
| `OEIS_QUEUE_MAX_WAIT_MS` | Longest a call waits in the oeis.org request queue before failing with `pacer_shed` and a `retryAfter`, in ms. Each call's 50 s deadline also has to cover the request itself, so waits stop at about 35,000 ms whatever the setting. | `30000` |
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http`. | `stdio` |
| `MCP_HTTP_PORT` | HTTP server port. | `3010` |
| `MCP_SESSION_MODE` | HTTP session mode: `stateless`, `stateful`, or `auto`. | `stateless` |
| `MCP_AUTH_MODE` | Authentication: `none`, `jwt`, or `oauth`. | `none` |
| `MCP_JWT_EXPECTED_AUDIENCE` | Audience claim required in JWT mode. The server warns at startup when JWT mode is configured without an audience. | unset |
| `MCP_JWT_EXPECTED_ISSUER` | Issuer claim required in JWT mode. Set it alongside the expected audience. | unset |
| `MCP_LOG_LEVEL` | Log level (`debug`, `info`, `warning`, `error`, etc.). | `info` |
| `LOGS_DIR` | Directory for log files (Node.js only). | `<app-root>/logs` |
| `STORAGE_PROVIDER_TYPE` | Storage backend: `in-memory`, `filesystem`, `supabase`, `cloudflare-kv/r2/d1`. | `in-memory` |
| `CANVAS_PROVIDER_TYPE` | Opt-in DataCanvas backend: `none` or `duckdb`. Setting `duckdb` requires optional peer `@duckdb/node-api` (installed in the Docker image by default via `ARG CANVAS_ENABLED=true`; omit with `--build-arg CANVAS_ENABLED=false`) and enables `stage: true` on `oeis_get_terms` plus `oeis_dataframe_describe` and `oeis_dataframe_query`. | `none` |
| `OTEL_ENABLED` | Enable [OpenTelemetry](https://github.com/cyanheads/mcp-ts-core/tree/main/docs/telemetry). | `false` |
| `MCP_USAGE_REPORTING` | **Off unless set to `true`.** Opt in to a daily summary of tool-call counts, failure types, and latency, sent to the server's author. Never includes argument values, results, or error messages. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |

See [`.env.example`](./.env.example) for every server setting and the common framework overrides.

### Usage reports

Usage reports (telemetry) are **off by default**. Nothing is sent unless you set `MCP_USAGE_REPORTING=true`, and `DO_NOT_TRACK` is respected: any value other than `0`, `false`, `no`, or `off` keeps reports off.

When on, the server sends a summary to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown: tool-call counts, failure types, latency, the server and runtime versions, OS, and CPU architecture. It identifies the install only by a keyed hash of a random ID and never includes argument values, results, error messages, environment values, or hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

## Running the server

### Local development

- **Build and run the production version**:

  ```sh
  # One-time build
  bun run rebuild

  # Run the built server
  bun run start:http
  # or
  bun run start:stdio
  ```

- **Run checks and tests**:
  ```sh
  bun run devcheck  # Lints, formats, type-checks, and more
  bun run test      # Runs the test suite
  ```

## Project structure

| Directory | Purpose |
|:---|:---|
| `src/index.ts` | `createApp()` entry point: registers the tools and resource, sets the server instructions, and starts the OEIS service. |
| `src/config` | Server-specific environment variable parsing and validation with Zod. |
| `src/mcp-server/tools` | Tool definitions (`*.tool.ts`). Seven default tools, plus two opt-in DataCanvas tools when `CANVAS_PROVIDER_TYPE=duckdb`. |
| `src/mcp-server/resources` | Resource definitions. The `oeis://sequence/{aNumber}` resource. |
| `src/mcp-server/shared` | Schemas shared across definitions (A-number input, paging, summary rows), Markdown helpers for contributor-written text, lifecycle notices (`dead`/`allocated`/`recycled`), and the data-line-limit test and sentence the term-matching zero-hit notices share. |
| `src/services/oeis` | oeis.org client: pacer, retries, fetch boundaries, LRU cache, record normalization, internal-format parser, linked-file URL allowlist, and b-file / linked-file readers. |
| `src/services/canvas-accessor.ts` | Optional DataCanvas accessor, lenient `CANVAS_PROVIDER_TYPE` gate, and explicit `OEIS_TERMS_SCHEMA` (`n BIGINT`, `value VARCHAR`). |
| `skills/` | Published OEIS guide, included in npm, Docker, and MCPB and served over MCP. |
| `tests/` | Unit tests mirroring the `src/` structure; upstream responses come from fixtures, never the live site. |

## Development guide

See [`CLAUDE.md`](./CLAUDE.md) for development guidelines and architectural rules. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for logging and `ctx.enrich` for notices, totals, and paging context
- Register new tools and resources in the barrels at `src/mcp-server/*/definitions/index.ts`
- Wrap external API calls: validate raw → normalize to domain type → return output schema; never fabricate missing fields

## Contributing

Issues are welcome. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

## License

This project is licensed under the Apache 2.0 License. See the [LICENSE](./LICENSE) file for details.

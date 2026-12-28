# Changelog

All notable changes to this project. Each entry links to its full per-version file in [changelog/](changelog/).

## [0.3.0](changelog/0.3.x/0.3.0.md) — 2026-12-28

Add oeis_read_file for contributor-linked files, opt-in DuckDB DataCanvas SQL over staged b-files, 25,000-term slices, cache revalidation on edits, parser and query-rejection fixes, and mcp-ts-core 0.13.29.

## [0.2.1](changelog/0.2.x/0.2.1.md) — 2026-12-23

Add contributor-labeled b-file ranges to summary rows and records, coerce blank-wrapped string inputs, fix incoming cross-reference 404 checks and #n search notices, enable opt-in usage reporting, and adopt mcp-ts-core 0.13.27.

## [0.2.0](changelog/0.2.x/0.2.0.md) — 2026-11-11

Read complete OEIS term slices across adjacent b-file parts and verify candidates with the OEIS guide.

## [0.1.3](changelog/0.1.x/0.1.3.md) — 2026-10-18

oeis_search_sequences says when OEIS split numbers into separate searches, oeis_get_terms revalidates a cached no-b-file answer, counts malformed b-file lines, and serves a limit above 1000 at 1000, and content[] shows contributor text as code.

## [0.1.2](changelog/0.1.x/0.1.2.md) — 2026-10-02

oeis_get_terms reads b-file terms past the first 1 MiB, oeis_get_sequence pages section selections past its response budget, and summary rows carry author, last edit, and legacy IDs.

## [0.1.1](changelog/0.1.x/0.1.1.md) — 2026-09-30

First published release — six tools and a sequence resource over the OEIS: identify a sequence from a run of terms, search with OEIS query syntax, and read entries, b-file terms, and cross-references through a paced, cached oeis.org client.

## [0.1.0](changelog/0.1.x/0.1.0.md) — 2026-09-29

Unpublished project scaffold from @cyanheads/mcp-ts-core — no package was released under this version.

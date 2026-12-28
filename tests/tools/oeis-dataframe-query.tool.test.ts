/**
 * @fileoverview Tests for `oeis_dataframe_query` over a real DuckDB DataCanvas: feature gating via
 * `disabledTool()`, DuckDB v2.0.1 `HUGEINT` and `BIGNUM` >38-digit arithmetic, `SELECT` / `WITH`
 * CTEs and cross-sequence joins, `rowLimit` truncation and bare `OFFSET` paging, read-only SQL gate
 * enforcement, `missing_table` / `canvas_not_found` / `invalid_sql` / `sql_execution_error` error
 * contracts on both surfaces, cancellation, and `Object.entries(row)` CommonMark safety.
 * @module tests/tools/oeis-dataframe-query.tool.test
 */

import { type DisabledMetadata, validateDefinitions, z } from '@cyanheads/mcp-ts-core';
import { createCanvasService, type DataCanvas } from '@cyanheads/mcp-ts-core/canvas';
import { parseConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildOeisDataframeQuery } from '@/mcp-server/tools/definitions/oeis-dataframe-query.tool.js';
import { OEIS_TERMS_SCHEMA, setCanvas } from '@/services/canvas-accessor.js';
import { codeTexts, elements, headings, render } from '../fixtures/rendered-markdown.js';
import { blocksText } from '../fixtures/tool-service.js';

type Result = Awaited<ReturnType<typeof runToolContract>>;

const structured = (result: Result) => result.structuredContent as Record<string, unknown>;
const textOf = (result: Result) =>
  result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
const errorOf = (result: Result) =>
  structured(result).error as { code: number; data: Record<string, unknown>; message: string };
const hintOf = (result: Result) =>
  String((errorOf(result).data.recovery as { hint?: string } | undefined)?.hint ?? '');

const disabledMetaOf = (def: unknown): DisabledMetadata | undefined =>
  (def as { __mcpDisabled?: DisabledMetadata }).__mcpDisabled;

describe('oeis_dataframe_query', () => {
  const queryTool = buildOeisDataframeQuery(true);

  describe('feature gating, schema, and description guidance', () => {
    it('wraps with disabledTool() when canvas is disabled and unwraps when enabled', () => {
      const off = buildOeisDataframeQuery(false);
      expect(disabledMetaOf(off)).toEqual({
        reason: 'DataCanvas is not enabled in this deployment.',
        hint: 'CANVAS_PROVIDER_TYPE=duckdb',
      });
      expect(disabledMetaOf(queryTool)).toBeUndefined();

      for (const candidate of [off, queryTool]) {
        const report = validateDefinitions({ tools: [candidate] });
        expect(report.errors).toEqual([]);
        expect(report.warnings).toEqual([]);
      }
    });

    it('advertises rowLimit bounds and carries DuckDB 2 HUGEINT/BIGNUM and bare OFFSET guidance', () => {
      expect(queryTool.annotations).toEqual({
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      });
      const jsonSchema = z.toJSONSchema(queryTool.input, { io: 'input', unrepresentable: 'any' });
      expect(jsonSchema.properties?.rowLimit).toMatchObject({
        type: 'integer',
        minimum: 1,
        maximum: 10_000,
        default: 1000,
      });
      expect(queryTool.description).toContain('TRY_CAST(value AS HUGEINT)');
      expect(queryTool.description).toContain('TRY_CAST(value AS BIGNUM)');
      expect(queryTool.description).toContain('DOUBLE');
      expect(queryTool.description).toContain('OFFSET');
      expect(queryTool.description).toContain('LIMIT');
    });

    it('fails with ServiceUnavailable when DataCanvas is not wired', async () => {
      setCanvas(undefined);
      const result = await runToolContract(queryTool, {
        canvas_id: 'AbCdEf0123',
        sql: 'SELECT 1 AS x',
      });
      expect(result.isError).toBe(true);
      expect(errorOf(result).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    });
  });

  describe('input validation', () => {
    it.each(['', 'x', 'a005132'])('rejects malformed canvas_id %j', async (canvas_id) => {
      const result = await runToolContract(queryTool, { canvas_id, sql: 'SELECT 1' });
      expect(result.isError).toBe(true);
      expect(errorOf(result)).toMatchObject({
        code: JsonRpcErrorCode.InvalidParams,
        data: { reason: 'invalid_arguments' },
      });
    });

    it.each(['', '   '])('rejects blank sql %j', async (sql) => {
      const result = await runToolContract(queryTool, { canvas_id: 'AbCdEf0123', sql });
      expect(result.isError).toBe(true);
      expect(errorOf(result)).toMatchObject({
        code: JsonRpcErrorCode.InvalidParams,
        data: { reason: 'invalid_arguments' },
      });
    });

    it('defaults blank rowLimit to 1000 and rejects out-of-range rowLimit', () => {
      expect(
        queryTool.input.parse({ canvas_id: 'AbCdEf0123', sql: 'SELECT 1', rowLimit: '' }).rowLimit,
      ).toBe(1000);
      expect(
        queryTool.input.parse({ canvas_id: 'AbCdEf0123', sql: 'SELECT 1', rowLimit: '25' })
          .rowLimit,
      ).toBe(25);
      for (const bad of [0, -1, 10_001, 1.5]) {
        expect(
          queryTool.input.safeParse({ canvas_id: 'AbCdEf0123', sql: 'SELECT 1', rowLimit: bad })
            .success,
        ).toBe(false);
      }
    });
  });

  describe('real DuckDB queries, truncation, and SQL gate', () => {
    let canvas: DataCanvas;
    let canvasId: string;

    // 50-digit exact values (>38-digit HUGEINT limit) for BIGNUM testing.
    const BIG_A = '12345678901234567890123456789012345678901234567890';
    const BIG_B = '98765432109876543210987654321098765432109876543210';
    const BIG_SUM = '111111111011111111101111111110111111111011111111100';
    const HUGE_38 = '12345678901234567890123456789012345678';

    beforeAll(async () => {
      const ctx = createMockContext();
      const created = createCanvasService(
        parseConfig({ CANVAS_PROVIDER_TYPE: 'duckdb', CANVAS_SWEEPER_INTERVAL_MS: '0' }),
      );
      if (!created) throw new Error('Expected DuckDB canvas service');
      canvas = created;
      setCanvas(canvas);

      const instance = await canvas.acquire(undefined, ctx);
      canvasId = instance.canvasId;

      // Table 1: 25 sequential rows for paging & basic SELECT/CTE tests.
      await instance.registerTable(
        'a000027',
        Array.from({ length: 25 }, (_, i) => ({ n: i + 1, value: String((i + 1) * 10) })),
        { schema: [...OEIS_TERMS_SCHEMA] },
      );

      // Table 2: Ramanujan tau-like & sigma_11-like synthetic tables for HUGEINT mod 691 join.
      await instance.registerTable(
        'a000594',
        [
          { n: 1, value: '1' },
          { n: 2, value: '-24' },
          { n: 3, value: '252' },
          { n: 4, value: HUGE_38 },
          { n: 5, value: BIG_A },
        ],
        { schema: [...OEIS_TERMS_SCHEMA] },
      );
      await instance.registerTable(
        'a013959',
        [
          { n: 1, value: '1' },
          { n: 2, value: '2049' },
          { n: 3, value: '177148' },
          { n: 4, value: '515' },
          { n: 5, value: BIG_B },
        ],
        { schema: [...OEIS_TERMS_SCHEMA] },
      );
    }, 30_000);

    beforeEach(() => {
      setCanvas(canvas);
    });

    afterAll(async () => {
      setCanvas(undefined);
      await canvas.shutdown(createMockContext());
    });

    it('runs SELECT and WITH CTEs, returning decimal strings and complete enrichment', async () => {
      const result = await runToolContract(queryTool, {
        canvas_id: canvasId,
        sql: 'WITH top AS (SELECT n, value FROM a000027 WHERE n <= 3) SELECT n, value FROM top ORDER BY n',
      });
      expect(result.isError).toBeUndefined();
      expect(structured(result)).toEqual({
        canvas_id: canvasId,
        columns: ['n', 'value'],
        rows: [
          { n: '1', value: '10' },
          { n: '2', value: '20' },
          { n: '3', value: '30' },
        ],
        rowCount: 3,
        truncated: false,
        shown: 3,
        cap: 1000,
      });
      const text = textOf(result);
      expect(text).toContain(`**Canvas ID:** \`${canvasId}\``);
      expect(text).toContain('**Columns:** `n`, `value`');
      expect(text).toContain('**Rows returned:** 3');
      expect(text).toContain('1. `n` = `1` | `value` = `10`');
      expect(text).toContain('3. `n` = `3` | `value` = `30`');
    });

    it('supports exact HUGEINT modulo/join arithmetic and flags NULL for >38-digit terms', async () => {
      const result = await runToolContract(queryTool, {
        canvas_id: canvasId,
        sql: `
          SELECT
            t.n,
            TRY_CAST(t.value AS HUGEINT) IS NULL AS overflowed,
            ((TRY_CAST(t.value AS HUGEINT) % 691) + 691) % 691 AS tau_mod,
            ((TRY_CAST(s.value AS HUGEINT) % 691) + 691) % 691 AS sig_mod
          FROM a000594 t
          JOIN a013959 s ON t.n = s.n
          ORDER BY t.n
        `,
      });
      expect(result.isError).toBeUndefined();
      const rows = structured(result).rows as Record<string, unknown>[];
      expect(rows).toEqual([
        { n: '1', overflowed: false, tau_mod: '1', sig_mod: '1' },
        { n: '2', overflowed: false, tau_mod: '667', sig_mod: '667' },
        { n: '3', overflowed: false, tau_mod: '252', sig_mod: '252' },
        { n: '4', overflowed: false, tau_mod: '515', sig_mod: '515' },
        { n: '5', overflowed: true, tau_mod: null, sig_mod: null },
      ]);
    });

    it('supports exact BIGNUM comparisons, +, -, and SUM beyond 38 digits', async () => {
      const result = await runToolContract(queryTool, {
        canvas_id: canvasId,
        sql: `
          SELECT
            TRY_CAST(t.value AS BIGNUM) < TRY_CAST(s.value AS BIGNUM) AS t_lt_s,
            TRY_CAST(t.value AS BIGNUM) + TRY_CAST(s.value AS BIGNUM) AS exact_sum,
            TRY_CAST(s.value AS BIGNUM) - TRY_CAST(t.value AS BIGNUM) AS exact_diff
          FROM a000594 t
          JOIN a013959 s ON t.n = s.n
          WHERE t.n = 5
        `,
      });
      expect(result.isError).toBeUndefined();
      expect(structured(result).rows).toEqual([
        {
          t_lt_s: true,
          exact_sum: BIG_SUM,
          exact_diff: '86419753208641975320864197532086419753208641975320',
        },
      ]);

      // Exact SUM aggregate over BIGNUM values beyond 38 digits.
      const agg = await runToolContract(queryTool, {
        canvas_id: canvasId,
        sql: `
          SELECT SUM(TRY_CAST(value AS BIGNUM)) AS total
          FROM (
            SELECT value FROM a000594 WHERE n = 5
            UNION ALL
            SELECT value FROM a013959 WHERE n = 5
          )
        `,
      });
      expect(agg.isError).toBeUndefined();
      expect(structured(agg).rows).toEqual([{ total: BIG_SUM }]);
    });

    it('truncates at rowLimit with bare OFFSET guidance and pages cleanly through all 25 rows', async () => {
      const page1 = await runToolContract(queryTool, {
        canvas_id: canvasId,
        sql: 'SELECT n, value FROM a000027 ORDER BY n',
        rowLimit: 10,
      });
      expect(page1.isError).toBeUndefined();
      expect(structured(page1)).toMatchObject({
        rowCount: 10,
        truncated: true,
        shown: 10,
        cap: 10,
      });
      const notice = String(structured(page1).notice ?? '');
      expect(notice).toContain('OFFSET 10');
      expect(notice).toContain('LIMIT');
      expect(textOf(page1)).toContain('OFFSET 10');

      const page2 = await runToolContract(queryTool, {
        canvas_id: canvasId,
        sql: 'SELECT n, value FROM a000027 ORDER BY n OFFSET 10',
        rowLimit: 10,
      });
      expect(page2.isError).toBeUndefined();
      expect(structured(page2)).toMatchObject({
        rowCount: 10,
        truncated: true,
        shown: 10,
        cap: 10,
      });
      const page2Notice = String(structured(page2).notice ?? '');
      expect(page2Notice).toMatch(/current OFFSET/i);
      expect(page2Notice).toContain('add 10');

      const page3 = await runToolContract(queryTool, {
        canvas_id: canvasId,
        sql: 'SELECT n, value FROM a000027 ORDER BY n OFFSET 20',
        rowLimit: 10,
      });
      expect(page3.isError).toBeUndefined();
      expect(structured(page3)).toMatchObject({
        rowCount: 5,
        truncated: false,
        shown: 5,
        cap: 10,
      });
      expect(structured(page3).notice).toBeUndefined();

      const allNs = [
        ...(structured(page1).rows as { n: string }[]),
        ...(structured(page2).rows as { n: string }[]),
        ...(structured(page3).rows as { n: string }[]),
      ].map((r) => Number(r.n));
      expect(allNs).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
    });

    it.each([
      ['DROP TABLE a000027', 'non_select_statement'],
      ["INSERT INTO a000027 VALUES (99, '99')", 'non_select_statement'],
      ["SELECT * FROM read_csv('/etc/passwd')", 'denied_function'],
      ["PRAGMA table_info('a000027')", 'non_select_statement'],
      ["SELECT * FROM pragma_table_info('a000027')", 'denied_function'],
      ['SELECT 1; SELECT 2', 'multi_statement'],
      ["SELECT * FROM '/etc/passwd'", 'sql_read_only'],
      ['SELECT * FROM duckdb_tables()', 'plan_operator_not_allowed'],
    ] as const)('rejects non-read-only SQL %j as %s with OEIS recovery', async (sql, reason) => {
      const result = await runToolContract(queryTool, { canvas_id: canvasId, sql });
      expect(result.isError).toBe(true);
      expect(errorOf(result)).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason },
      });
      expect(hintOf(result)).toContain('oeis_');
      expect(textOf(result)).toContain(`reason ${reason}`);
      expect(textOf(result)).toContain(hintOf(result));
    });

    it('returns missing_table with OEIS hints and literal table name on both surfaces', async () => {
      const result = await runToolContract(queryTool, {
        canvas_id: canvasId,
        sql: 'SELECT * FROM a999999',
      });
      expect(result.isError).toBe(true);
      expect(errorOf(result)).toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'missing_table', tableName: 'a999999' },
      });
      expect(hintOf(result)).toContain('oeis_get_terms');
      expect(hintOf(result)).toContain('oeis_dataframe_describe');
      const text = textOf(result);
      expect(text).toContain('`a999999`');
      expect(text).toContain('reason missing_table');
      expect(text).toContain('oeis_dataframe_describe');
    });

    it('returns canvas_not_found with OEIS hint (no drop tool) for unknown canvas_id', async () => {
      const result = await runToolContract(queryTool, {
        canvas_id: 'ZzZzZz0123',
        sql: 'SELECT 1',
      });
      expect(result.isError).toBe(true);
      expect(errorOf(result)).toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'canvas_not_found' },
      });
      expect(hintOf(result)).toContain('oeis_get_terms');
      expect(hintOf(result)).not.toContain('dataframe_drop');
      expect(textOf(result)).toContain('reason canvas_not_found');
    });

    it('routes unknown column invalid_sql to OEIS hint while preserving syntax and execution-error hints', async () => {
      const badCol = await runToolContract(queryTool, {
        canvas_id: canvasId,
        sql: 'SELECT nope FROM a000027',
      });
      expect(badCol.isError).toBe(true);
      expect(errorOf(badCol)).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_sql' },
      });
      expect(hintOf(badCol)).toContain('oeis_dataframe_describe');

      const badSyntax = await runToolContract(queryTool, {
        canvas_id: canvasId,
        sql: 'SELECT FROM a000027',
      });
      expect(badSyntax.isError).toBe(true);
      expect(errorOf(badSyntax)).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_sql' },
      });
      expect(hintOf(badSyntax)).toContain('syntax');

      const execErr = await runToolContract(queryTool, {
        canvas_id: canvasId,
        sql: "SELECT CAST('not_a_number' AS BIGINT) AS x FROM a000027 LIMIT 1",
      });
      expect(execErr.isError).toBe(true);
      expect(errorOf(execErr)).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'sql_execution_error' },
      });
      expect(hintOf(execErr)).toContain('TRY_CAST');
    });

    it('propagates caller abort as RequestCancelled', async () => {
      const controller = new AbortController();
      controller.abort();
      const result = await runToolContract(
        queryTool,
        { canvas_id: canvasId, sql: 'SELECT 1 AS x' },
        { context: { signal: controller.signal } },
      );
      expect(result.isError).toBe(true);
      expect(errorOf(result).code).toBe(JsonRpcErrorCode.RequestCancelled);
    });
  });

  describe('format and CommonMark safety', () => {
    it('renders every cell type via Object.entries(row) and keeps hostile strings inert under marked', () => {
      const hostile = '[click](https://evil.example) ![b](https://x) <img src=x>\n# Injected';
      const markdown = blocksText(
        queryTool.format?.({
          canvas_id: 'AbCdEf0123',
          columns: [hostile, 'num', 'flag', 'nil', 'empty', 'nested'],
          rows: [
            {
              [hostile]: hostile,
              num: 42,
              flag: true,
              nil: null,
              empty: '',
              nested: { list: [1, 2], tag: hostile },
            },
          ],
          rowCount: 1,
        }),
      );
      expect(markdown).toContain('42');
      expect(markdown).toContain('true');
      expect(markdown).toContain('NULL');
      expect(markdown).toContain('`empty` = ""');
      expect(markdown).toContain('{"list":[1,2]');

      const { html } = render(markdown);
      expect(headings(html)).toEqual(['h1 OEIS Dataframe Query Result', 'h2 Rows']);
      for (const tag of ['a', 'img']) {
        expect(elements(html, tag), tag).toEqual([]);
      }
      expect(codeTexts(html)).toContain(
        '[click](https://evil.example) ![b](https://x) <img src=x> # Injected',
      );
    });

    it('renders empty row sets cleanly', () => {
      const markdown = blocksText(
        queryTool.format?.({
          canvas_id: 'AbCdEf0123',
          columns: [],
          rows: [],
          rowCount: 0,
        }),
      );
      expect(markdown).toContain('**Columns:** none');
      expect(markdown).toContain('No rows returned.');
    });
  });
});

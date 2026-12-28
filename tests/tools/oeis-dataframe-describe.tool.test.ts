/**
 * @fileoverview Tests for `oeis_dataframe_describe` over a real DuckDB DataCanvas: feature gating
 * via `disabledTool()`, `CanvasIdSchema` validation, blank form-client `table`, listing all tables
 * and filtering to one table, 0-row tables with explicit `n BIGINT` / `value VARCHAR` schema,
 * `missing_table` and `canvas_not_found` error contracts on both surfaces, empty-canvas notice,
 * cancellation, and `format()` parity + CommonMark safety.
 * @module tests/tools/oeis-dataframe-describe.tool.test
 */

import { type DisabledMetadata, validateDefinitions } from '@cyanheads/mcp-ts-core';
import { createCanvasService, type DataCanvas } from '@cyanheads/mcp-ts-core/canvas';
import { parseConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildOeisDataframeDescribe } from '@/mcp-server/tools/definitions/oeis-dataframe-describe.tool.js';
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

const disabledMetaOf = (def: unknown): DisabledMetadata | undefined =>
  (def as { __mcpDisabled?: DisabledMetadata }).__mcpDisabled;

describe('oeis_dataframe_describe', () => {
  const describeTool = buildOeisDataframeDescribe(true);

  describe('feature gating and definition metadata', () => {
    it('wraps with disabledTool() when canvas is disabled and unwraps when enabled', () => {
      const off = buildOeisDataframeDescribe(false);
      expect(disabledMetaOf(off)).toEqual({
        reason: 'DataCanvas is not enabled in this deployment.',
        hint: 'CANVAS_PROVIDER_TYPE=duckdb',
      });
      expect(disabledMetaOf(describeTool)).toBeUndefined();

      for (const [candidate, pairedQuery] of [
        [off, buildOeisDataframeQuery(false)],
        [describeTool, buildOeisDataframeQuery(true)],
      ] as const) {
        const report = validateDefinitions({ tools: [candidate, pairedQuery] });
        expect(report.errors).toEqual([]);
        expect(report.warnings).toEqual([]);
      }
    });

    it('declares read-only non-open-world annotations', () => {
      expect(describeTool.annotations).toEqual({
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      });
    });

    it('fails with ServiceUnavailable when DataCanvas is not wired', async () => {
      setCanvas(undefined);
      const result = await runToolContract(describeTool, { canvas_id: 'AbCdEf0123' });
      expect(result.isError).toBe(true);
      expect(errorOf(result).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(errorOf(result).message).toContain('CANVAS_PROVIDER_TYPE=duckdb');
    });
  });

  describe('input validation', () => {
    it.each(['', 'x', 'a005132', 'too-long-123', 'bad!char12'])(
      'rejects malformed canvas_id %j as invalid_arguments',
      async (canvas_id) => {
        const result = await runToolContract(describeTool, { canvas_id });
        expect(result.isError).toBe(true);
        expect(errorOf(result)).toMatchObject({
          code: JsonRpcErrorCode.InvalidParams,
          data: { reason: 'invalid_arguments' },
        });
        expect(errorOf(result).message).toContain('10 characters');
      },
    );

    it('reads blank table from form clients as omitted', () => {
      for (const blank of ['', '  ', '\t']) {
        expect(describeTool.input.parse({ canvas_id: 'AbCdEf0123', table: blank }).table).toBe(
          undefined,
        );
      }
      expect(describeTool.input.parse({ canvas_id: 'AbCdEf0123', table: ' a005132 ' }).table).toBe(
        'a005132',
      );
    });
  });

  describe('real DuckDB describe', () => {
    let canvas: DataCanvas;
    let populatedCanvasId: string;
    let emptyCanvasId: string;

    beforeAll(async () => {
      const ctx = createMockContext();
      const created = createCanvasService(
        parseConfig({ CANVAS_PROVIDER_TYPE: 'duckdb', CANVAS_SWEEPER_INTERVAL_MS: '0' }),
      );
      if (!created) throw new Error('Expected DuckDB canvas service');
      canvas = created;
      setCanvas(canvas);

      const populated = await canvas.acquire(undefined, ctx);
      populatedCanvasId = populated.canvasId;
      await populated.registerTable(
        'a005132',
        [
          { n: 0, value: '0' },
          { n: 1, value: '1' },
          { n: 2, value: '3' },
        ],
        { schema: [...OEIS_TERMS_SCHEMA] },
      );
      await populated.registerTable('a397217', [], { schema: [...OEIS_TERMS_SCHEMA] });

      const empty = await canvas.acquire(undefined, ctx);
      emptyCanvasId = empty.canvasId;
    }, 30_000);

    beforeEach(() => {
      setCanvas(canvas);
    });

    afterEach(() => {
      setCanvas(canvas);
    });

    afterAll(async () => {
      setCanvas(undefined);
      await canvas.shutdown(createMockContext());
    });

    it('lists every staged table with exact rowCount and non-null BIGINT/VARCHAR columns', async () => {
      const result = await runToolContract(describeTool, { canvas_id: populatedCanvasId });
      expect(result.isError).toBeUndefined();
      expect(structured(result)).toEqual({
        canvas_id: populatedCanvasId,
        tables: [
          {
            name: 'a005132',
            kind: 'table',
            rowCount: 3,
            columns: [
              { name: 'n', type: 'BIGINT', engineType: 'BIGINT', nullable: false },
              { name: 'value', type: 'VARCHAR', engineType: 'VARCHAR', nullable: false },
            ],
          },
          {
            name: 'a397217',
            kind: 'table',
            rowCount: 0,
            columns: [
              { name: 'n', type: 'BIGINT', engineType: 'BIGINT', nullable: false },
              { name: 'value', type: 'VARCHAR', engineType: 'VARCHAR', nullable: false },
            ],
          },
        ],
      });
      const text = textOf(result);
      expect(text).toContain(`**Canvas ID:** \`${populatedCanvasId}\``);
      expect(text).toContain('**Tables:** 2');
      expect(text).toContain('## `a005132`');
      expect(text).toContain('**Kind:** table | **Rows:** 3');
      expect(text).toContain('- `n`: type BIGINT, engineType `BIGINT`, nullable false');
      expect(text).toContain('- `value`: type VARCHAR, engineType `VARCHAR`, nullable false');
      expect(text).toContain('## `a397217`');
      expect(text).toContain('**Kind:** table | **Rows:** 0');
    });

    it('filters to a single table when table is supplied (and treats blank table as omitted)', async () => {
      const filtered = await runToolContract(describeTool, {
        canvas_id: populatedCanvasId,
        table: ' a005132 ',
      });
      expect(filtered.isError).toBeUndefined();
      const tables = structured(filtered).tables as { name: string; rowCount: number }[];
      expect(tables).toHaveLength(1);
      expect(tables[0]).toMatchObject({ name: 'a005132', rowCount: 3 });

      const blank = await runToolContract(describeTool, {
        canvas_id: populatedCanvasId,
        table: '   ',
      });
      expect(blank.isError).toBeUndefined();
      expect((structured(blank).tables as unknown[]).length).toBe(2);
    });

    it('returns missing_table with OEIS recovery hints on both surfaces when table is absent', async () => {
      const result = await runToolContract(describeTool, {
        canvas_id: populatedCanvasId,
        table: 'a999999',
      });
      expect(result.isError).toBe(true);
      expect(errorOf(result)).toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        data: {
          reason: 'missing_table',
          tableName: 'a999999',
          recovery: {
            hint: expect.stringContaining('oeis_dataframe_describe'),
          },
        },
      });
      const hint = String(
        (errorOf(result).data.recovery as { hint?: string } | undefined)?.hint ?? '',
      );
      expect(hint).toContain('oeis_get_terms');
      expect(hint).not.toContain('dataframe_drop');
      const text = textOf(result);
      expect(text).toContain('`a999999`');
      expect(text).toContain('reason missing_table');
      expect(text).toContain('oeis_dataframe_describe');
      expect(text).toContain('oeis_get_terms');
    });

    it('returns empty tables with a guidance notice on an empty canvas', async () => {
      const result = await runToolContract(describeTool, { canvas_id: emptyCanvasId });
      expect(result.isError).toBeUndefined();
      expect(structured(result)).toMatchObject({
        canvas_id: emptyCanvasId,
        tables: [],
        notice: expect.stringContaining('oeis_get_terms'),
      });
      const text = textOf(result);
      expect(text).toContain('No tables staged on this canvas.');
      expect(text).toContain('oeis_get_terms');
    });

    it('returns canvas_not_found with OEIS recovery hint (naming no drop tool) for unknown canvas_id', async () => {
      const result = await runToolContract(describeTool, { canvas_id: 'ZzZzZz0123' });
      expect(result.isError).toBe(true);
      expect(errorOf(result)).toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        data: {
          reason: 'canvas_not_found',
          recovery: {
            hint: expect.stringContaining('oeis_get_terms'),
          },
        },
      });
      const hint = String(
        (errorOf(result).data.recovery as { hint?: string } | undefined)?.hint ?? '',
      );
      expect(hint).not.toContain('dataframe_drop');
      const text = textOf(result);
      expect(text).toContain('reason canvas_not_found');
      expect(text).toContain('oeis_get_terms');
      expect(text).not.toContain('dataframe_drop');
    });

    it('propagates caller abort as RequestCancelled', async () => {
      const controller = new AbortController();
      controller.abort();
      const result = await runToolContract(
        describeTool,
        { canvas_id: populatedCanvasId },
        { context: { signal: controller.signal } },
      );
      expect(result.isError).toBe(true);
      expect(errorOf(result).code).toBe(JsonRpcErrorCode.RequestCancelled);
    });
  });

  describe('format and CommonMark safety', () => {
    it('renders hostile names and engineTypes safely under CommonMark (marked GFM)', () => {
      const hostile = '[evil](https://attacker.example) ![b](https://x) <img src=x>\n# Injected';
      const markdown = blocksText(
        describeTool.format?.({
          canvas_id: 'AbCdEf0123\n## fake',
          tables: [
            {
              name: hostile,
              kind: 'table',
              rowCount: 1,
              columns: [{ name: hostile, type: 'VARCHAR', engineType: hostile, nullable: true }],
            },
            {
              name: 'empty_cols',
              kind: 'view',
              rowCount: 0,
              columns: [],
            },
          ],
        }),
      );
      const { html } = render(markdown);
      expect(headings(html)).toEqual([
        'h1 OEIS Dataframe Schema',
        'h2 [evil](https://attacker.example) ![b](https://x) <img src=x> # Injected',
        'h2 empty_cols',
      ]);
      for (const tag of ['a', 'img']) {
        expect(elements(html, tag), tag).toEqual([]);
      }
      expect(codeTexts(html)).toContain(
        '[evil](https://attacker.example) ![b](https://x) <img src=x> # Injected',
      );
      expect(markdown).toContain('No columns.');
    });
  });
});

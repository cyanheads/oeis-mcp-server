/**
 * @fileoverview oeis_dataframe_describe — inspects tables staged on an OEIS DataCanvas by
 * `oeis_get_terms` (`stage: true`). Gated behind `CANVAS_PROVIDER_TYPE=duckdb` via
 * `disabledTool()` so default deployments omit it from `tools/list` while `lint:mcp` still
 * validates the definition.
 * @module mcp-server/tools/definitions/oeis-dataframe-describe
 */

import { disabledTool, tool, z } from '@cyanheads/mcp-ts-core';
import { CanvasIdSchema } from '@cyanheads/mcp-ts-core/canvas';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { codeSpan, inline } from '@/mcp-server/shared/markdown.js';
import { blankAsUnset } from '@/mcp-server/shared/oeis-schemas.js';
import { isCanvasConfigured, requireCanvas } from '@/services/canvas-accessor.js';

const DescribedColumnSchema = z
  .object({
    name: z.string().describe('Column name (e.g. "n" or "value").'),
    type: z
      .enum([
        'VARCHAR',
        'INTEGER',
        'BIGINT',
        'DOUBLE',
        'BOOLEAN',
        'TIMESTAMP',
        'DATE',
        'JSON',
        'BLOB',
      ])
      .describe('Coarse DataCanvas column type tag.'),
    engineType: z.string().describe('Exact DuckDB column type (e.g. "BIGINT" or "VARCHAR").'),
    nullable: z.boolean().describe('Whether NULL values are permitted in this column.'),
  })
  .describe('One column of a staged table.');

const DescribedTableSchema = z
  .object({
    name: z.string().describe('Staged table or view name (e.g. "a005132").'),
    kind: z.enum(['table', 'view']).describe('Canvas object kind: table or view.'),
    rowCount: z.number().describe('Exact number of rows in the staged object.'),
    columns: z.array(DescribedColumnSchema).describe('Columns in declaration order.'),
  })
  .describe('Metadata for one staged table or view on the canvas.');

/**
 * Builds the `oeis_dataframe_describe` tool definition, wrapping it in `disabledTool()` when
 * DataCanvas is turned off so default deployments keep it out of `tools/list`.
 */
export function buildOeisDataframeDescribe(canvasEnabled: boolean) {
  const def = tool('oeis_dataframe_describe', {
    title: 'Describe OEIS Dataframe',
    description:
      'Inspect tables staged on an OEIS DataCanvas by oeis_get_terms (with stage: true). Returns each staged table name, kind, row count, and column schema (each OEIS sequence table has columns n BIGINT and value VARCHAR). Pass table to inspect one specific table, or omit it to list every table staged on the canvas.',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    input: z.object({
      canvas_id: CanvasIdSchema.describe('Canvas ID returned by oeis_get_terms with stage: true.'),
      table: blankAsUnset(z.string().trim().min(1).optional()).describe(
        'Optional table name to inspect (e.g. "a005132"). Omit to list every table staged on the canvas.',
      ),
    }),
    output: z.object({
      canvas_id: z.string().describe('Canvas ID that was inspected.'),
      tables: z
        .array(DescribedTableSchema)
        .describe(
          'Tables staged on the canvas, ordered by name (empty when no tables are staged).',
        ),
    }),
    enrichment: {
      notice: z.string().optional().describe('Guidance when no tables are staged on the canvas.'),
    },
    errors: [
      {
        reason: 'canvas_not_found',
        code: JsonRpcErrorCode.NotFound,
        when: 'The supplied canvas_id does not match an active canvas (unknown, expired, or evicted).',
        thrownBy: 'service',
        recovery:
          'The canvas is no longer active; call oeis_get_terms with stage: true (omitting canvas_id) to stage terms on a fresh canvas.',
      },
      {
        reason: 'missing_table',
        code: JsonRpcErrorCode.NotFound,
        when: 'The requested table name is not staged on this canvas.',
        recovery:
          'Call oeis_dataframe_describe without table to list staged tables, or stage the sequence with oeis_get_terms using stage: true and this canvas_id (OEIS tables use lowercased A-numbers, e.g. a005132).',
      },
    ],

    async handler(input, ctx) {
      const canvas = requireCanvas();
      const instance = await canvas.acquire(input.canvas_id, ctx, { signal: ctx.signal });
      const rawTables = await instance.describe({
        ...(input.table !== undefined && { tableName: input.table }),
        signal: ctx.signal,
      });
      if (input.table !== undefined && rawTables.length === 0) {
        throw ctx.fail(
          'missing_table',
          `Table "${input.table}" is not staged on canvas ${instance.canvasId}.`,
          { canvas_id: instance.canvasId, tableName: input.table },
          { literals: [input.table] },
        );
      }
      const tables = rawTables.map((t) => ({
        name: t.name,
        kind: t.kind,
        rowCount: t.rowCount,
        columns: t.columns.map((c) => ({
          name: c.name,
          type: c.type,
          engineType: c.engineType ?? c.type,
          nullable: c.nullable ?? true,
        })),
      }));
      if (tables.length === 0) {
        ctx.enrich.notice(
          `No tables are staged on canvas ${instance.canvasId}. Call oeis_get_terms with stage: true and this canvas_id to stage a sequence.`,
        );
      }
      return {
        canvas_id: instance.canvasId,
        tables,
      };
    },

    format: (result) => {
      const lines = [
        '# OEIS Dataframe Schema',
        '',
        `**Canvas ID:** ${codeSpan(result.canvas_id)}`,
        `**Tables:** ${result.tables.length}`,
      ];
      if (result.tables.length === 0) {
        lines.push('', 'No tables staged on this canvas.');
      } else {
        for (const table of result.tables) {
          lines.push(
            '',
            `## ${codeSpan(table.name)}`,
            '',
            `**Kind:** ${inline(table.kind)} | **Rows:** ${table.rowCount}`,
            '',
          );
          if (table.columns.length === 0) {
            lines.push('No columns.');
          } else {
            for (const col of table.columns) {
              lines.push(
                `- ${codeSpan(col.name)}: type ${inline(col.type)}, engineType ${codeSpan(col.engineType)}, nullable ${col.nullable ? 'true' : 'false'}`,
              );
            }
          }
        }
      }
      return [{ type: 'text', text: lines.join('\n') }];
    },
  });

  return canvasEnabled
    ? def
    : disabledTool(def, {
        reason: 'DataCanvas is not enabled in this deployment.',
        hint: 'CANVAS_PROVIDER_TYPE=duckdb',
      });
}

export const oeisDataframeDescribe = buildOeisDataframeDescribe(isCanvasConfigured());

/**
 * @fileoverview oeis_dataframe_query — runs one read-only DuckDB SQL `SELECT` query over tables
 * staged on an OEIS DataCanvas by `oeis_get_terms` (`stage: true`). Gated behind
 * `CANVAS_PROVIDER_TYPE=duckdb` via `disabledTool()` so default deployments omit it from
 * `tools/list` while `lint:mcp` still validates the definition.
 * @module mcp-server/tools/definitions/oeis-dataframe-query
 */

import { disabledTool, tool, z } from '@cyanheads/mcp-ts-core';
import { CanvasIdSchema } from '@cyanheads/mcp-ts-core/canvas';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { codeSpan } from '@/mcp-server/shared/markdown.js';
import { blankAsUnset } from '@/mcp-server/shared/oeis-schemas.js';
import { isCanvasConfigured, requireCanvas } from '@/services/canvas-accessor.js';

/** Formats one JSON-safe query cell value as CommonMark-safe inline markdown. */
function formatCellValue(value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'string') return codeSpan(value) || '""';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value === 'bigint') return value.toString();
  return codeSpan(JSON.stringify(value) ?? String(value));
}

/**
 * Builds the `oeis_dataframe_query` tool definition, wrapping it in `disabledTool()` when
 * DataCanvas is turned off so default deployments keep it out of `tools/list`.
 */
export function buildOeisDataframeQuery(canvasEnabled: boolean) {
  const def = tool('oeis_dataframe_query', {
    title: 'Query OEIS Dataframe',
    description:
      'Run one read-only DuckDB SQL SELECT query over tables staged on an OEIS DataCanvas by oeis_get_terms (with stage: true). Each sequence table is named after its lowercased A-number (e.g. a005132) with columns n (BIGINT, returned as a decimal string) and value (VARCHAR, exact decimal string). For exact arithmetic (+, -, *, /, %) up to 38 digits, use TRY_CAST(value AS HUGEINT) and check for NULL so oversized terms are not silently dropped. Beyond 38 digits, use TRY_CAST(value AS BIGNUM) for exact comparison, ordering, +, -, and SUM — note that DuckDB 2 coerces BIGNUM to DOUBLE on *, /, //, and %, losing precision past 2^53. Call oeis_dataframe_describe to inspect staged tables. Results return at most rowLimit rows (default 1000, max 10000); to page a truncated result, add ORDER BY with a bare OFFSET advancing cumulatively by rowCount per page (omitting a page-sized LIMIT, which caps the lookahead and flips truncated to false, and placing OFFSET before any trailing semicolon or -- comment).',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    input: z.object({
      canvas_id: CanvasIdSchema.describe('Canvas ID returned by oeis_get_terms with stage: true.'),
      sql: z
        .string()
        .trim()
        .min(1)
        .describe(
          'One read-only DuckDB SELECT (or WITH ... SELECT) statement over staged tables such as a005132. Writes, DDL, file readers, and multi-statement SQL are rejected.',
        ),
      rowLimit: blankAsUnset(z.number().int().min(1).max(10_000).default(1000)).describe(
        'Maximum rows to return (default 1000, max 10000). When the query produces more rows, truncated is true; aggregate or page with ORDER BY and bare OFFSET.',
      ),
    }),
    output: z.object({
      canvas_id: z.string().describe('Canvas ID that was queried.'),
      columns: z.array(z.string()).describe('Result column names in projection order.'),
      rows: z
        .array(z.record(z.string(), z.unknown()).describe('One result row keyed by column name.'))
        .describe(
          'Result rows as JSON objects keyed by column name (BIGINT, HUGEINT, and BIGNUM values arrive as decimal strings).',
        ),
      rowCount: z
        .number()
        .describe(
          'Number of rows returned (at most rowLimit; when truncated is true, the full query result is larger).',
        ),
    }),
    enrichment: {
      truncated: z.boolean().describe('True when the query produced more rows than rowLimit.'),
      shown: z.number().describe('Number of rows returned in this response.'),
      cap: z.number().describe('The rowLimit applied to this query.'),
      notice: z.string().optional().describe('Guidance when results were truncated at rowLimit.'),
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
        when: 'The SQL statement references a table that is not staged on this canvas.',
        thrownBy: 'service',
        recovery:
          'Stage the sequence with oeis_get_terms using stage: true and this canvas_id (table names are lowercased A-numbers, e.g. a005132), or call oeis_dataframe_describe to list staged tables.',
      },
      {
        reason: 'invalid_sql',
        code: JsonRpcErrorCode.ValidationError,
        when: 'The SELECT statement failed to parse or prepare (syntax error, unknown column, invalid expression, or missing cast).',
        thrownBy: 'service',
        recovery:
          'Correct the column or function the message names; call oeis_dataframe_describe to inspect staged table names and columns (OEIS term tables have columns n and value).',
      },
      {
        reason: 'non_select_statement',
        code: JsonRpcErrorCode.ValidationError,
        when: 'The SQL statement is not a read-only SELECT (e.g. DDL, DML, or utility statement).',
        thrownBy: 'service',
        recovery:
          'Send a single read-only SELECT statement over tables staged by oeis_get_terms; oeis_dataframe_query cannot create, alter, insert, update, or drop tables.',
      },
      {
        reason: 'multi_statement',
        code: JsonRpcErrorCode.ValidationError,
        when: 'The SQL input contains more than one statement.',
        thrownBy: 'service',
        recovery:
          'Send exactly one read-only SELECT statement per oeis_dataframe_query call; split multiple statements into separate calls.',
      },
      {
        reason: 'denied_function',
        code: JsonRpcErrorCode.ValidationError,
        when: 'The SQL statement calls a disallowed file-reading, PRAGMA, or settings function.',
        thrownBy: 'service',
        recovery:
          'Remove the disallowed function named in the error; oeis_dataframe_query only reads tables staged on the canvas by oeis_get_terms.',
      },
      {
        reason: 'plan_operator_not_allowed',
        code: JsonRpcErrorCode.ValidationError,
        when: 'The query plan uses a disallowed scan or system-catalog operator.',
        thrownBy: 'service',
        recovery:
          'Query only tables staged on this canvas by oeis_get_terms; call oeis_dataframe_describe to inspect staged table and column names.',
      },
      {
        reason: 'sql_read_only',
        code: JsonRpcErrorCode.ValidationError,
        when: 'The SQL statement references an external file path or attempts a write operation.',
        thrownBy: 'service',
        recovery:
          'Send a read-only SELECT over tables staged on the canvas by oeis_get_terms; oeis_dataframe_query reads no external files and cannot modify tables. Call oeis_dataframe_describe to list staged tables.',
      },
      {
        reason: 'sql_parse_error',
        code: JsonRpcErrorCode.ValidationError,
        when: 'DuckDB could not parse the SQL statement.',
        thrownBy: 'service',
        recovery:
          'Fix the SQL syntax error named in the message and send a single read-only SELECT statement (use AS before aliases that are SQL keywords, or double-quote them).',
      },
      {
        reason: 'sql_execution_error',
        code: JsonRpcErrorCode.ValidationError,
        when: 'The prepared SELECT failed while executing on staged values (e.g. cast conversion or numeric overflow).',
        thrownBy: 'service',
        recovery:
          'Use TRY_CAST(value AS HUGEINT) or TRY_CAST(value AS BIGNUM) and filter invalid or out-of-range rows before computing.',
      },
      {
        reason: 'query_out_of_memory',
        code: JsonRpcErrorCode.DatabaseError,
        when: 'The query exceeded the canvas memory limit.',
        thrownBy: 'service',
        recovery:
          'Filter rows before joining, unnesting, or aggregating, select fewer columns, or aggregate in stages; queries running concurrently share canvas memory, so retrying may also succeed.',
      },
    ],

    async handler(input, ctx) {
      ctx.enrich({ truncated: false, shown: 0, cap: input.rowLimit });
      const canvas = requireCanvas();
      const instance = await canvas.acquire(input.canvas_id, ctx, { signal: ctx.signal });
      const result = await instance.query(input.sql, {
        rowLimit: input.rowLimit,
        signal: ctx.signal,
      });
      if (result.truncated) {
        ctx.enrich.truncated({
          shown: result.rowCount,
          cap: input.rowLimit,
          guidance: `Query result exceeded rowLimit (${input.rowLimit}); showing ${result.rowCount} rows. Aggregate in SQL, or page with ORDER BY and a bare OFFSET (start at OFFSET ${result.rowCount} after page 1, and add ${result.rowCount} to your current OFFSET for each later page; omit a page-sized LIMIT, which caps the lookahead and flips truncated to false, and place OFFSET before any trailing semicolon or -- comment).`,
        });
      } else {
        ctx.enrich({ shown: result.rowCount });
      }
      return {
        canvas_id: instance.canvasId,
        columns: result.columns,
        rows: result.rows,
        rowCount: result.rowCount,
      };
    },

    format: (result) => {
      const lines = [
        '# OEIS Dataframe Query Result',
        '',
        `**Canvas ID:** ${codeSpan(result.canvas_id)}`,
        `**Columns:** ${result.columns.length ? result.columns.map((col) => codeSpan(col) || '""').join(', ') : 'none'}`,
        `**Rows returned:** ${result.rowCount}`,
        '',
        '## Rows',
        '',
      ];
      if (result.rows.length === 0) {
        lines.push('No rows returned.');
      } else {
        for (let i = 0; i < result.rows.length; i++) {
          const row = result.rows[i];
          if (!row) continue;
          const pairs = Object.entries(row).map(
            ([key, value]) => `${codeSpan(key) || '""'} = ${formatCellValue(value)}`,
          );
          lines.push(`${i + 1}. ${pairs.length ? pairs.join(' | ') : '(empty row)'}`);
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

export const oeisDataframeQuery = buildOeisDataframeQuery(isCanvasConfigured());

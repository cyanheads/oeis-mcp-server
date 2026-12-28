/**
 * @fileoverview oeis_get_terms — lists terms a(n) with their indices from an entry's b-file, or
 * from its data line when the entry has no b-file. When DataCanvas is enabled
 * (`CANVAS_PROVIDER_TYPE=duckdb`), also supports staging the available terms into a DuckDB table
 * (`n BIGINT`, `value VARCHAR`) for follow-up queries with `oeis_dataframe_describe` and
 * `oeis_dataframe_query`.
 * @module mcp-server/tools/definitions/oeis-get-terms
 */

import { type Context, tool, z } from '@cyanheads/mcp-ts-core';
import { CanvasIdSchema } from '@cyanheads/mcp-ts-core/canvas';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { lifecycleNotice } from '@/mcp-server/shared/lifecycle-notice.js';
import { codeSpan, inline } from '@/mcp-server/shared/markdown.js';
import { ANumberSchema, blankAsUnset } from '@/mcp-server/shared/oeis-schemas.js';
import {
  isCanvasConfigured,
  OEIS_TERMS_SCHEMA,
  requireCanvas,
} from '@/services/canvas-accessor.js';
import { bFileUrl, DEFAULT_DEADLINE_MS, getOeisService } from '@/services/oeis/oeis-service.js';
import type {
  BFileRead,
  BFileStageRead,
  BFileStageStopReason,
  BFileTerm,
  SequenceRecord,
} from '@/services/oeis/types.js';

/** Most terms one call returns inline; a larger `limit` is served at this. */
const MAX_TERMS = 25_000;

const BASE_DESCRIPTION =
  "List terms a(n) of a sequence with their indices n. Reads the entry's b-file when it has one — often thousands of terms beyond the data line — and otherwise the data line itself. Values are exact decimal strings of any size. A slice returns up to limit terms (at most 25,000 per call) and may read the next b-file part to fill it. Pass nextFromIndex to continue.";

const CANVAS_DESCRIPTION = `${BASE_DESCRIPTION} Set stage: true to also load the available terms into a DuckDB DataCanvas table named after the lowercased A-number (e.g. a005132) with columns n (BIGINT) and value (VARCHAR), returning canvas_id and dataset for oeis_dataframe_describe and oeis_dataframe_query; pass an existing canvas_id with stage: true to stage multiple sequences onto the same canvas for cross-sequence joins.`;

const BASE_INPUT_SHAPE = {
  aNumber: ANumberSchema,
  fromIndex: blankAsUnset(z.number().int().optional()).describe(
    'First index n to return; defaults to the first available index. Pass nextFromIndex from the previous call to continue.',
  ),
  limit: blankAsUnset(z.number().int().min(1).default(100)).describe(
    'Maximum number of terms to return (default 100). One call returns at most 25,000, so a larger limit is served as 25,000. A slice can end early when fewer terms are available to this call. Pass nextFromIndex to continue.',
  ),
};

const CANVAS_INPUT_SHAPE = {
  ...BASE_INPUT_SHAPE,
  stage: blankAsUnset(z.boolean().default(false)).describe(
    'When true, stage all available terms into a DataCanvas table named after the lowercased A-number (e.g. a005132) with columns n (BIGINT) and value (VARCHAR), returning canvas_id and dataset alongside the normal inline slice.',
  ),
  canvas_id: blankAsUnset(CanvasIdSchema.optional()).describe(
    'Optional canvas ID from an earlier oeis_get_terms (stage: true) call, to stage another sequence onto the same canvas for cross-sequence joins. Requires stage: true; omit to start a fresh canvas.',
  ),
};

const BASE_OUTPUT_SHAPE = {
  aNumber: z.string().describe('A-number, e.g. "A000045".'),
  source: z
    .enum(['bfile', 'data'])
    .describe(
      "bfile: read from the entry's b-file of extended terms. data: the entry has no b-file, so these are its data-line terms.",
    ),
  terms: z
    .array(
      z
        .object({
          n: z.number().describe('The index n.'),
          value: z.string().describe('a(n) as an exact decimal string, sign kept.'),
        })
        .describe('One term.'),
    )
    .describe(
      'Terms in index order, from the first index at or after fromIndex (or the first available index).',
    ),
  firstAvailableIndex: z
    .number()
    .optional()
    .describe('Lowest index n read for this entry; absent when no terms were read.'),
  lastAvailableIndex: z
    .number()
    .optional()
    .describe(
      'Highest index n read so far for this entry; when bFileCut is true the b-file may contain terms beyond it. Absent when no terms were read.',
    ),
  nextFromIndex: z
    .number()
    .optional()
    .describe(
      'Pass as fromIndex for the next slice. Absent when no slice follows this one: the terms ended, or the notice says how to reach the rest.',
    ),
  bFileUrl: z
    .string()
    .optional()
    .describe('URL of the b-file the terms came from; absent when source is data.'),
  bFileSizeInBytes: z
    .number()
    .optional()
    .describe('Full size of the b-file as OEIS reported it; absent when not reported.'),
  bFileModified: z
    .string()
    .optional()
    .describe(
      'Last-Modified timestamp of the b-file in ISO 8601 UTC; absent when source is data or OEIS sent no parseable Last-Modified header.',
    ),
  bFileCut: z
    .boolean()
    .describe(
      'True when the b-file may contain terms beyond lastAvailableIndex. Follow nextFromIndex or the notice to check, or consult bFileUrl.',
    ),
  url: z.string().describe('Sequence page on oeis.org; cite it wherever the terms are reused.'),
};

const CANVAS_OUTPUT_SHAPE = {
  ...BASE_OUTPUT_SHAPE,
  canvas_id: z
    .string()
    .optional()
    .describe(
      'Canvas ID holding the staged table; pass to oeis_dataframe_describe, oeis_dataframe_query, or another oeis_get_terms (stage: true) call. Absent when stage is false.',
    ),
  dataset: z
    .string()
    .optional()
    .describe(
      'Staged DuckDB table name (lowercased A-number, e.g. "a005132") with columns n (BIGINT) and value (VARCHAR). Absent when stage is false.',
    ),
  stagedThrough: z
    .number()
    .optional()
    .describe(
      'Last index n included in a partial staged prefix when stageComplete is false and at least one term was staged; absent otherwise.',
    ),
  stageComplete: z
    .boolean()
    .optional()
    .describe(
      'True when every available term was staged into dataset, false when staging stopped early with a consistent prefix. Absent when stage is false.',
    ),
};

const BaseTermsOutputSchema = z.object(BASE_OUTPUT_SHAPE);
const CanvasTermsOutputSchema = z.object(CANVAS_OUTPUT_SHAPE);

type BaseTermsOutput = z.infer<typeof BaseTermsOutputSchema>;
type CanvasTermsOutput = z.infer<typeof CanvasTermsOutputSchema>;

/** Streams `BFileTerm` pairs as plain row objects for `instance.registerTable`. */
function* asCanvasRows(items: readonly BFileTerm[]): Iterable<Record<string, unknown>> {
  for (const { n, value } of items) {
    yield { n, value };
  }
}

/** Human-readable explanation for why multi-part b-file staging stopped early. */
function stageStopExplanation(stopReason: BFileStageStopReason): string {
  switch (stopReason) {
    case 'deadline':
      return 'the 50-second call deadline was reached';
    case 'etag_changed':
      return 'the b-file changed on oeis.org while reading parts';
    case 'first_mib_only':
      return 'oeis.org served only the first 1 MiB without byte ranges or a strong ETag';
    case 'pacer_shed':
      return 'the oeis.org request queue wait budget was exceeded';
    case 'upstream_error':
      return 'oeis.org returned an error on a later part';
  }
}

type ReadableTerms = Pick<
  Extract<BFileRead, { status: 'ok' }>,
  'bFileModified' | 'cut' | 'firstIndex' | 'lastIndex' | 'sizeInBytes' | 'terms'
> & { nextIndex?: number };

type ResolvedTermsSource<R extends { status: 'ok' }> =
  | { found: false }
  | {
      dataLine: BFileTerm[];
      found: true;
      read: R | undefined;
      record: SequenceRecord | undefined;
    };

/**
 * Resolves an entry's terms from its b-file (via `readBFile`) or falls back to its record data
 * line when the b-file is absent. A fresh cached record without `bFileUrl` skips the b-file
 * request; a fetched record that links a b-file retries the b-file once.
 */
async function resolveTermsSource<R extends { status: 'ok' }>(params: {
  aNumber: string;
  ctx: Context;
  readBFile: (deadlineMs: number) => Promise<R | { status: 'missing' }>;
  remainingMs: () => number;
}): Promise<ResolvedTermsSource<R>> {
  const { aNumber, ctx, readBFile, remainingMs } = params;
  const service = getOeisService();
  const cached = service.getCachedRecord(aNumber);
  const knownWithoutBFile = cached !== undefined && !cached.bFileUrl;
  const bFile = knownWithoutBFile ? undefined : await readBFile(remainingMs());

  let read = bFile?.status === 'ok' ? bFile : undefined;
  let record = cached;
  let dataLine: BFileTerm[] = [];
  if (!read) {
    const fetched = await service.getRecord(aNumber, ctx, { deadlineMs: remainingMs() });
    if (!fetched) return { found: false };
    record = fetched;
    // A record that lists the b-file outranks the miss just read; getRecord dropped a cached one.
    if (bFile?.status === 'missing' && fetched.bFileUrl) {
      const again = await readBFile(remainingMs());
      if (again.status === 'ok') read = again;
    }
    // A reserved or recycled A-number has no offset, so its data line has no indices.
    const { firstIndex } = fetched;
    if (!read && firstIndex !== undefined) {
      dataLine = fetched.terms.map((value, i) => ({ n: firstIndex + i, value }));
    }
  }
  return { found: true, read, record, dataLine };
}

/** Slices available terms, builds shared opening notices, and constructs the base output object. */
function prepareTermsSlice(params: {
  aNumber: string;
  dataLine: BFileTerm[];
  fromIndex: number | undefined;
  limit: number;
  read: ReadableTerms | undefined;
  record: SequenceRecord | undefined;
}) {
  const { aNumber, dataLine, fromIndex, limit, read, record } = params;
  const terms = read?.terms ?? dataLine;
  const first = read ? read.firstIndex : dataLine[0]?.n;
  const last = read ? read.lastIndex : dataLine.at(-1)?.n;
  const source: 'bfile' | 'data' = read ? 'bfile' : 'data';
  const bFileCut = read?.cut === true;

  const found = fromIndex === undefined ? 0 : terms.findIndex((term) => term.n >= fromIndex);
  const begin = found === -1 ? terms.length : found;
  const slice = terms.slice(begin, begin + limit);
  const nextTerm = terms[begin + slice.length];
  // A slice that reaches the end of a b-file page continues in the next page.
  const next = nextTerm?.n ?? (slice.length > 0 ? read?.nextIndex : undefined);

  const notices: string[] = [];
  const lifecycle = record ? lifecycleNotice(record.keywords) : undefined;
  if (lifecycle) notices.push(lifecycle);
  if (last === undefined) {
    notices.push(
      bFileCut
        ? `Only the first 1 MiB of the b-file was read, and it holds no terms; the rest of the file is at ${bFileUrl(aNumber)}.`
        : 'OEIS publishes no terms for this entry.',
    );
  }
  if (last !== undefined && fromIndex !== undefined && fromIndex > last && !bFileCut) {
    notices.push(
      `No terms at n ≥ ${fromIndex} in what OEIS publishes for this entry; the last available index is ${last}.`,
    );
  }

  const output: BaseTermsOutput = {
    aNumber,
    source,
    terms: slice,
    ...(first !== undefined && { firstAvailableIndex: first }),
    ...(last !== undefined && { lastAvailableIndex: last }),
    ...(next !== undefined && { nextFromIndex: next }),
    ...(source === 'bfile' && { bFileUrl: bFileUrl(aNumber) }),
    ...(read?.sizeInBytes !== undefined && { bFileSizeInBytes: read.sizeInBytes }),
    ...(read?.bFileModified !== undefined && { bFileModified: read.bFileModified }),
    bFileCut,
    url: `https://oeis.org/${aNumber}`,
  };

  return { last, next, nextTerm, notices, output, slice, source, terms };
}

/** Emits the shared `shown` / `truncated` / `notice` enrichment for `oeis_get_terms`. */
function applyTermsEnrichment(
  ctx: Context,
  built: { notices: string[]; shown: number; truncated: boolean },
  limit: number,
): void {
  ctx.enrich({ shown: built.shown });
  if (built.truncated) {
    ctx.enrich.truncated({ shown: built.shown, cap: limit, guidance: built.notices.join(' ') });
  } else if (built.notices.length) {
    ctx.enrich.notice(built.notices.join(' '));
  }
}

/** Builds the plain (non-staging) output and enrichment notices from a b-file or data-line read. */
function buildSliceResult(params: {
  aNumber: string;
  dataLine: BFileTerm[];
  fromIndex: number | undefined;
  limit: number;
  read: Extract<BFileRead, { status: 'ok' }> | undefined;
  record: SequenceRecord | undefined;
  requestedLimit: number;
}): {
  notices: string[];
  output: BaseTermsOutput;
  shown: number;
  truncated: boolean;
} {
  const { aNumber, fromIndex, limit, read, requestedLimit } = params;
  const { last, next, nextTerm, notices, output, slice, source, terms } = prepareTermsSlice(params);

  if (read?.unreached) {
    notices.push(
      `n = ${fromIndex} lies outside the parts of the b-file read so far; call again with fromIndex ${fromIndex} to read further, or read the whole file at ${bFileUrl(aNumber)}.`,
    );
  }
  if (read?.firstMibOnly && last !== undefined) {
    notices.push(
      `Only the first 1 MiB of the b-file was read; terms past n = ${last} are at ${bFileUrl(aNumber)}.`,
    );
  }
  if (read?.skippedLine && terms[0]) {
    notices.push(
      `The b-file line just before n = ${terms[0].n} is longer than 4 KiB and spans two of the 1 MiB parts the file is read in, so it was skipped; it is at ${bFileUrl(aNumber)}.`,
    );
  }
  if (read?.malformedLines) {
    notices.push(
      read.malformedLines === 1
        ? `The part of the b-file this slice comes from has 1 line that is not an n a(n) pair; it was skipped, so a term may be missing. The file is at ${bFileUrl(aNumber)}.`
        : `The part of the b-file this slice comes from has ${read.malformedLines} lines that are not n a(n) pairs; they were skipped, so terms may be missing. The file is at ${bFileUrl(aNumber)}.`,
    );
  }
  if (source === 'data') {
    notices.push('This entry has no b-file; these are the data-line terms only.');
  }
  if (read?.nextPartMalformedLines) {
    const count = read.nextPartMalformedLines;
    notices.push(
      count === 1
        ? `The next b-file part has 1 line that is not an n a(n) pair. It was skipped; the file is at ${bFileUrl(aNumber)}.`
        : `The next b-file part has ${count} lines that are not n a(n) pairs. They were skipped; the file is at ${bFileUrl(aNumber)}.`,
    );
  }
  if (read?.nextPartSkippedLine) {
    notices.push(
      `A b-file line at the next part boundary is longer than the 4 KiB overlap and could not be read whole. The file is at ${bFileUrl(aNumber)}.`,
    );
  }
  if (next !== undefined) {
    let continuation = `More terms follow; call again with fromIndex ${next}.`;
    if (read?.nextPartUnavailable) {
      continuation = `The next b-file part could not extend this slice; call again with fromIndex ${next}.`;
    } else if (slice.length < limit) {
      continuation = `The b-file parts read ended after ${slice.length} ${slice.length === 1 ? 'term' : 'terms'} (limit ${limit}); call again with fromIndex ${next} to continue.`;
    } else if (requestedLimit > limit && nextTerm !== undefined) {
      // The per-call cap, not the caller's limit, ended a slice whose page goes on.
      continuation = `Stopped after ${limit} terms, the most one call returns (limit was ${requestedLimit}); call again with fromIndex ${next}.`;
    }
    notices.push(continuation);
  }

  return { notices, shown: slice.length, truncated: next !== undefined, output };
}

/** Builds the staged output and enrichment notices from a staging read or data-line fallback. */
function buildStagedResult(params: {
  aNumber: string;
  canvasId: string;
  dataLine: BFileTerm[];
  dataset: string;
  fromIndex: number | undefined;
  limit: number;
  record: SequenceRecord | undefined;
  requestedLimit: number;
  stageRead: Extract<BFileStageRead, { status: 'ok' }> | undefined;
}): {
  notices: string[];
  output: CanvasTermsOutput;
  shown: number;
  truncated: boolean;
} {
  const { aNumber, canvasId, dataset, limit, requestedLimit, stageRead } = params;
  const { next, nextTerm, notices, output, slice, source, terms } = prepareTermsSlice({
    ...params,
    read: stageRead,
  });
  const stageComplete = stageRead ? stageRead.stageComplete : true;
  const stagedThrough = stageRead && !stageRead.stageComplete ? stageRead.stagedThrough : undefined;

  if (stageRead?.skippedLine) {
    notices.push(
      `At least one b-file line at a part boundary is longer than the 4 KiB overlap between 1 MiB parts and was skipped; the full file is at ${bFileUrl(aNumber)}.`,
    );
  }
  if (stageRead?.malformedLines) {
    notices.push(
      stageRead.malformedLines === 1
        ? `The b-file parts read had 1 line that is not an n a(n) pair; it was skipped, so a term may be missing. The file is at ${bFileUrl(aNumber)}.`
        : `The b-file parts read had ${stageRead.malformedLines} lines that are not n a(n) pairs; they were skipped, so terms may be missing. The file is at ${bFileUrl(aNumber)}.`,
    );
  }
  if (source === 'data') {
    notices.push('This entry has no b-file; these are the data-line terms only.');
  }
  if (stageRead && !stageRead.stageComplete) {
    const reasonText = stageStopExplanation(stageRead.stopReason);
    const termCount = terms.length === 1 ? '1 term' : `${terms.length} terms`;
    if (stagedThrough !== undefined) {
      notices.push(
        stageRead.stopReason === 'first_mib_only'
          ? `Staging stopped early at n = ${stagedThrough} because ${reasonText}; the partial prefix (${termCount}) is staged in ${dataset} on canvas ${canvasId}, and terms past n = ${stagedThrough} are at ${bFileUrl(aNumber)}.`
          : `Staging stopped early at n = ${stagedThrough} because ${reasonText}; the consistent prefix (${termCount}) is staged in ${dataset} on canvas ${canvasId}. There is no continuation token for staging — call oeis_get_terms with stage: true again to retry (already-read parts are cached).`,
      );
    } else {
      notices.push(
        `Staging stopped early with 0 terms because ${reasonText}; an empty table ${dataset} was staged on canvas ${canvasId}.`,
      );
    }
  }
  if (next !== undefined) {
    const continuation =
      requestedLimit > limit && nextTerm !== undefined
        ? `Stopped after ${limit} terms, the most one call returns (limit was ${requestedLimit}); call again with fromIndex ${next}.`
        : `More terms follow; call again with fromIndex ${next}.`;
    notices.push(continuation);
  }

  return {
    notices,
    shown: slice.length,
    truncated: next !== undefined,
    output: {
      ...output,
      canvas_id: canvasId,
      dataset,
      ...(stagedThrough !== undefined && { stagedThrough }),
      stageComplete,
    },
  };
}

/** Markdown twin for `oeis_get_terms`, rendering optional staging metadata on presence. */
function formatTerms(result: CanvasTermsOutput) {
  const lines = [
    `# ${result.aNumber} terms`,
    '',
    `**Source:** ${result.source === 'bfile' ? 'bfile (the b-file of extended terms)' : 'data (the data line; this entry has no b-file)'}`,
    `**First available index:** ${
      result.firstAvailableIndex ??
      (result.bFileCut ? 'none in the first 1 MiB of the b-file' : 'none (OEIS publishes no terms)')
    }`,
  ];
  if (result.lastAvailableIndex !== undefined) {
    lines.push(`**Last available index:** ${result.lastAvailableIndex}`);
  }
  if (result.bFileUrl) lines.push(`**b-file:** ${result.bFileUrl}`);
  if (result.bFileSizeInBytes !== undefined) {
    lines.push(`**b-file size:** ${result.bFileSizeInBytes} bytes`);
  }
  if (result.bFileModified) {
    lines.push(`**b-file modified:** ${inline(result.bFileModified)}`);
  }
  lines.push(
    `**b-file may contain later terms:** ${result.bFileCut ? 'yes, see the b-file URL' : 'no'}`,
    `**URL:** ${result.url}`,
  );
  if (result.canvas_id !== undefined) {
    lines.push(`**Canvas ID:** ${codeSpan(result.canvas_id)}`);
  }
  if (result.dataset !== undefined) {
    lines.push(`**Dataset table:** ${codeSpan(result.dataset)}`);
  }
  if (result.stageComplete !== undefined) {
    lines.push(`**Stage complete:** ${result.stageComplete ? 'true' : 'false'}`);
  }
  if (result.stagedThrough !== undefined) {
    lines.push(`**Staged through:** n = ${result.stagedThrough}`);
  }
  lines.push(
    '',
    '## Terms',
    '',
    result.terms.length
      ? result.terms.map(({ n, value }) => `a(${n}) = ${inline(value)}`).join('\n')
      : 'None in this slice.',
  );
  if (result.nextFromIndex !== undefined) {
    lines.push('', `**Next slice:** call again with fromIndex ${result.nextFromIndex}.`);
  }
  return [{ type: 'text' as const, text: lines.join('\n') }];
}

function createBaseTermsTool() {
  return tool('oeis_get_terms', {
    title: 'Get OEIS Sequence Terms',
    description: BASE_DESCRIPTION,
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    input: z.object(BASE_INPUT_SHAPE),
    output: BaseTermsOutputSchema,
    enrichment: {
      truncated: z.boolean().describe('True when nextFromIndex is set.'),
      shown: z.number().describe('Terms in this slice.'),
      cap: z
        .number()
        .describe('The limit that was applied: limit, or 25,000 when limit is larger.'),
      notice: z
        .string()
        .optional()
        .describe(
          'Guidance: the entry is withdrawn (dead) or its A-number reserved or recycled; continuing the slice, a short or empty slice, skipped b-file lines, the b-file read bounds, or data-line-only terms.',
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
        reason: 'pacer_shed',
        code: JsonRpcErrorCode.RateLimited,
        when: 'The oeis.org request queue would exceed its wait budget.',
        retryable: true,
        thrownBy: 'service',
        recovery:
          'oeis.org requests are paced to one every 10 seconds and the queue is backed up; wait the retryAfter seconds in the error data (30 seconds if none is shown), then call oeis_get_terms again.',
      },
      {
        reason: 'upstream_rate_limited',
        code: JsonRpcErrorCode.RateLimited,
        when: 'oeis.org answered HTTP 429 Too Many Requests on the b-file or the record and retries within the call did not clear it.',
        retryable: true,
        thrownBy: 'service',
        recovery:
          'oeis.org answered 429 Too Many Requests; wait the retryAfter seconds in the error data, or 30 seconds if none is shown, then call oeis_get_terms again.',
      },
      {
        reason: 'upstream_unparseable',
        code: JsonRpcErrorCode.ServiceUnavailable,
        when: 'oeis.org answered with a body that is not a b-file or a sequence record (an HTML maintenance page, a b-file with no n a(n) line, or a record in an unknown shape) and retries within the call did not clear it.',
        thrownBy: 'service',
        recovery:
          'oeis.org returned a page this server cannot read, often during site maintenance; wait a minute, then call oeis_get_terms again, or read the data-line terms with oeis_get_sequence.',
      },
    ],

    async handler(input, ctx) {
      const limit = Math.min(input.limit, MAX_TERMS);
      ctx.enrich({ truncated: false, shown: 0, cap: limit });
      const { aNumber, fromIndex } = input;
      const service = getOeisService();
      const startedAt = Date.now();
      /** Time left on the deadline shared by all upstream reads. */
      const remainingMs = () => Math.max(0, DEFAULT_DEADLINE_MS - (Date.now() - startedAt));

      const resolved = await resolveTermsSource({
        aNumber,
        ctx,
        readBFile: (deadlineMs) => service.getBFile(aNumber, ctx, { fromIndex, limit, deadlineMs }),
        remainingMs,
      });
      if (!resolved.found) {
        throw ctx.fail('sequence_not_found', `OEIS has no entry ${aNumber}.`, { aNumber });
      }
      const built = buildSliceResult({
        aNumber,
        dataLine: resolved.dataLine,
        fromIndex,
        limit,
        read: resolved.read,
        record: resolved.record,
        requestedLimit: input.limit,
      });
      applyTermsEnrichment(ctx, built, limit);
      return built.output;
    },

    format: formatTerms,
  });
}

function createCanvasTermsTool() {
  return tool('oeis_get_terms', {
    title: 'Get OEIS Sequence Terms',
    description: CANVAS_DESCRIPTION,
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    input: z.object(CANVAS_INPUT_SHAPE),
    output: CanvasTermsOutputSchema,
    enrichment: {
      truncated: z.boolean().describe('True when nextFromIndex is set.'),
      shown: z.number().describe('Terms in this slice.'),
      cap: z
        .number()
        .describe('The limit that was applied: limit, or 25,000 when limit is larger.'),
      notice: z
        .string()
        .optional()
        .describe(
          'Guidance: the entry is withdrawn (dead) or its A-number reserved or recycled; continuing the slice, a short or empty slice, skipped b-file lines, the b-file read bounds, partial staging stops, or data-line-only terms.',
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
        reason: 'canvas_id_without_stage',
        code: JsonRpcErrorCode.InvalidParams,
        when: 'canvas_id was provided without stage: true.',
        recovery:
          'Pass stage: true alongside canvas_id to stage terms onto that canvas, or omit canvas_id to fetch a normal slice.',
      },
      {
        reason: 'canvas_not_found',
        code: JsonRpcErrorCode.NotFound,
        when: 'The supplied canvas_id does not match an active canvas (unknown, expired, or evicted).',
        thrownBy: 'service',
        recovery:
          'The supplied canvas_id is no longer active; omit canvas_id and call oeis_get_terms with stage: true to start a fresh canvas.',
      },
      {
        reason: 'canvas_capacity_exhausted',
        code: JsonRpcErrorCode.RateLimited,
        when: 'The server has reached its active canvas limit for this tenant while minting a new canvas.',
        retryable: true,
        thrownBy: 'service',
        recovery:
          'Reuse a canvas_id you already hold with oeis_get_terms, call oeis_get_terms without stage: true for a plain slice, or retry after idle canvases expire.',
      },
      {
        reason: 'pacer_shed',
        code: JsonRpcErrorCode.RateLimited,
        when: 'The oeis.org request queue would exceed its wait budget.',
        retryable: true,
        thrownBy: 'service',
        recovery:
          'oeis.org requests are paced to one every 10 seconds and the queue is backed up; wait the retryAfter seconds in the error data (30 seconds if none is shown), then call oeis_get_terms again.',
      },
      {
        reason: 'upstream_rate_limited',
        code: JsonRpcErrorCode.RateLimited,
        when: 'oeis.org answered HTTP 429 Too Many Requests on the b-file or the record and retries within the call did not clear it.',
        retryable: true,
        thrownBy: 'service',
        recovery:
          'oeis.org answered 429 Too Many Requests; wait the retryAfter seconds in the error data, or 30 seconds if none is shown, then call oeis_get_terms again.',
      },
      {
        reason: 'upstream_unparseable',
        code: JsonRpcErrorCode.ServiceUnavailable,
        when: 'oeis.org answered with a body that is not a b-file or a sequence record (an HTML maintenance page, a b-file with no n a(n) line, or a record in an unknown shape) and retries within the call did not clear it.',
        thrownBy: 'service',
        recovery:
          'oeis.org returned a page this server cannot read, often during site maintenance; wait a minute, then call oeis_get_terms again, or read the data-line terms with oeis_get_sequence.',
      },
    ],

    async handler(input, ctx) {
      const limit = Math.min(input.limit, MAX_TERMS);
      ctx.enrich({ truncated: false, shown: 0, cap: limit });

      if (input.canvas_id && !input.stage) {
        throw ctx.fail(
          'canvas_id_without_stage',
          'canvas_id requires stage: true on oeis_get_terms.',
          { canvas_id: input.canvas_id },
        );
      }

      const { aNumber, fromIndex } = input;
      const service = getOeisService();
      const startedAt = Date.now();
      /** Time left on the deadline shared by all upstream reads. */
      const remainingMs = () => Math.max(0, DEFAULT_DEADLINE_MS - (Date.now() - startedAt));

      if (!input.stage) {
        const resolved = await resolveTermsSource({
          aNumber,
          ctx,
          readBFile: (deadlineMs) =>
            service.getBFile(aNumber, ctx, { fromIndex, limit, deadlineMs }),
          remainingMs,
        });
        if (!resolved.found) {
          throw ctx.fail('sequence_not_found', `OEIS has no entry ${aNumber}.`, { aNumber });
        }
        const built = buildSliceResult({
          aNumber,
          dataLine: resolved.dataLine,
          fromIndex,
          limit,
          read: resolved.read,
          record: resolved.record,
          requestedLimit: input.limit,
        });
        applyTermsEnrichment(ctx, built, limit);
        return built.output;
      }

      const canvas = requireCanvas();

      // Eagerly resolve a caller-supplied canvas_id before hitting oeis.org so unknown or
      // expired IDs fail with canvas_not_found at 0 upstream requests.
      const held = input.canvas_id
        ? await canvas.acquire(input.canvas_id, ctx, { signal: ctx.signal })
        : undefined;

      const resolved = await resolveTermsSource({
        aNumber,
        ctx,
        readBFile: (deadlineMs) => service.readBFileForStaging(aNumber, ctx, { deadlineMs }),
        remainingMs,
      });
      if (!resolved.found) {
        throw ctx.fail('sequence_not_found', `OEIS has no entry ${aNumber}.`, { aNumber });
      }

      // Mint lazily only once upstream terms are ready so errors or aborts never leak canvases.
      ctx.signal.throwIfAborted();
      const instance = held ?? (await canvas.acquire(undefined, ctx, { signal: ctx.signal }));
      const dataset = aNumber.toLowerCase();
      const termsToStage = resolved.read?.terms ?? resolved.dataLine;
      try {
        await instance.registerTable(dataset, asCanvasRows(termsToStage), {
          schema: [...OEIS_TERMS_SCHEMA],
          signal: ctx.signal,
        });
      } catch (err) {
        if (!held) {
          await canvas.drop(instance.canvasId, ctx).catch(() => {});
        }
        throw err;
      }

      const built = buildStagedResult({
        aNumber,
        canvasId: instance.canvasId,
        dataLine: resolved.dataLine,
        dataset,
        fromIndex,
        limit,
        record: resolved.record,
        requestedLimit: input.limit,
        stageRead: resolved.read,
      });
      applyTermsEnrichment(ctx, built, limit);
      return built.output;
    },

    format: formatTerms,
  });
}

export type BaseOeisGetTermsTool = ReturnType<typeof createBaseTermsTool>;
export type CanvasOeisGetTermsTool = ReturnType<typeof createCanvasTermsTool>;

/**
 * Builds the `oeis_get_terms` tool definition for the requested DataCanvas mode. When
 * `canvasEnabled` is `false`, canvas inputs, outputs, prose, and error entries are omitted so
 * `tools/list` on default deployments carries zero disabled-tool references.
 */
export function buildOeisGetTerms(canvasEnabled: true): CanvasOeisGetTermsTool;
export function buildOeisGetTerms(canvasEnabled: false): BaseOeisGetTermsTool;
export function buildOeisGetTerms(canvasEnabled: boolean): BaseOeisGetTermsTool;
export function buildOeisGetTerms(
  canvasEnabled: boolean,
): BaseOeisGetTermsTool | CanvasOeisGetTermsTool {
  return canvasEnabled ? createCanvasTermsTool() : createBaseTermsTool();
}

export const oeisGetTerms = buildOeisGetTerms(isCanvasConfigured());

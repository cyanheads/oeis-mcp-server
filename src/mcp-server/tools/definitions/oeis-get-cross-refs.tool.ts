/**
 * @fileoverview oeis_get_cross_refs — lists sequences related to an OEIS entry: the A-numbers its
 * cross-reference lines name (outgoing, expanding ascending written ranges and resolving names and
 * terms one page at a time), or the entries that mention it (incoming).
 * @module mcp-server/tools/definitions/oeis-get-cross-refs
 */

import { type Context, tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { lifecycleNotice } from '@/mcp-server/shared/lifecycle-notice.js';
import { bFileLine, codeSpan, fence, inline } from '@/mcp-server/shared/markdown.js';
import {
  ANumberSchema,
  BFileRangeSchema,
  blankAsUnset,
  MAX_START,
  PAGE_SIZE,
  pagedListEnrichment,
  pageStartSchema,
} from '@/mcp-server/shared/oeis-schemas.js';
import { toANumber } from '@/services/oeis/normalize-record.js';
import { DEFAULT_DEADLINE_MS, getOeisService } from '@/services/oeis/oeis-service.js';
import type { SequenceRecord, SequenceSummary } from '@/services/oeis/types.js';

const A_NUMBER = /\bA\d{6,7}(?!\d)/g;

/** Largest ascending A-number span (`end - start`) expanded from a written range. */
const MAX_RANGE_SPAN = 200;

/** Arithmetic and comparison operators adjacent to a dash-joined pair that mark an expression. */
const DASH_OPERATORS = new Set(['=', '+', '-', '*', '/', '^', '<', '>']);

const WORD_CHAR = /\w/;

/**
 * Batch-lookup failures that degrade the page to unresolved rows instead of failing the call, each
 * with the reason code the notice names when the error carries none.
 */
const DEGRADING_CODES: ReadonlyMap<JsonRpcErrorCode, string> = new Map([
  [JsonRpcErrorCode.RateLimited, 'rate_limited'],
  [JsonRpcErrorCode.ServiceUnavailable, 'upstream_unavailable'],
  [JsonRpcErrorCode.Timeout, 'upstream_timeout'],
]);

const DEFAULT_RETRY_AFTER_SECONDS = 10;

/** One distinct A-number named in an entry's cross-reference lines or expanded from a written range. */
export interface OutgoingRef {
  aNumber: string;
  /** True while every appearance came from expanding a written range rather than a direct mention. */
  fromRange: boolean;
  /** Index into the cross-reference lines of the first line naming or spanning it. */
  lineIndex: number;
  note?: string;
}

interface ParenSpan {
  close: number;
  hasEq: boolean;
}

interface MentionToken {
  aNumber: string;
  end: number;
  num: number;
  start: number;
}

/** Outcome of resolving one page of A-numbers to summary rows. */
type NameResolution =
  | { kind: 'resolved'; rows: Map<string, SequenceSummary> }
  | { kind: 'degraded'; failure: string; retryAfterSeconds: number };

function isHorizontalSpace(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t';
}

/**
 * Balanced `(` positions in `line` mapped to their closing `)` index and whether any `=` appears
 * inside the span. An unclosed `(` has no entry.
 */
function parenSpans(line: string): Map<number, ParenSpan> {
  const spans = new Map<number, ParenSpan>();
  const stack: { open: number; hasEq: boolean }[] = [];
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '(') {
      stack.push({ open: i, hasEq: false });
    } else if (ch === '=') {
      const top = stack.at(-1);
      if (top) top.hasEq = true;
    } else if (ch === ')') {
      const top = stack.pop();
      if (top !== undefined) {
        spans.set(top.open, { close: i, hasEq: top.hasEq });
        const parent = stack.at(-1);
        if (parent && top.hasEq) parent.hasEq = true;
      }
    }
  }
  return spans;
}

/** Bounds of the balanced parenthetical immediately after position `at` (spaces skipped), if any. */
function parenAfter(
  line: string,
  at: number,
  spans: ReadonlyMap<number, ParenSpan>,
): { open: number; close: number } | undefined {
  let open = at;
  while (line[open] === ' ') open++;
  const span = spans.get(open);
  return span === undefined ? undefined : { open, close: span.close };
}

function noteOf(
  line: string,
  paren: { open: number; close: number } | undefined,
): string | undefined {
  return paren === undefined
    ? undefined
    : line.slice(paren.open + 1, paren.close).trim() || undefined;
}

/**
 * True when `at` opens a direct (no space) balanced parenthetical starting with `n`, `k`, or `m`
 * followed by a non-word character (or `)`) and containing no `=`, such as `A000051(n)` or
 * `A000225(n+1)`.
 */
function isArgParen(line: string, at: number, spans: ReadonlyMap<number, ParenSpan>): boolean {
  if (line[at] !== '(') return false;
  const span = spans.get(at);
  if (!span || span.hasEq) return false;
  const first = line[at + 1];
  if (first !== 'n' && first !== 'k' && first !== 'm') return false;
  const next = line[at + 2];
  return at + 2 === span.close || (next !== undefined && !WORD_CHAR.test(next));
}

/**
 * Classifies `line[from..to)` between two consecutive A-number tokens (after any balanced
 * parenthetical on the first) as a dash joiner, a non-dash joiner, or neither.
 */
function joinerKind(line: string, from: number, to: number): 'dash' | 'plain' | undefined {
  let lo = from;
  let hi = to;
  while (lo < hi && isHorizontalSpace(line[lo])) lo++;
  while (hi > lo && isHorizontalSpace(line[hi - 1])) hi--;
  const len = hi - lo;
  if (len === 0) return undefined;
  if (len === 1) {
    const ch = line[lo];
    return ch === '-' || ch === '\u2013' || ch === '\u2014' ? 'dash' : undefined;
  }
  if (len === 2) {
    if (line[lo] === '.' && line[lo + 1] === '.') return 'plain';
    if (lo > from && hi < to && line.slice(lo, hi).toLowerCase() === 'to') return 'plain';
    return undefined;
  }
  if (len === 3) {
    return line[lo] === '.' && line[lo + 1] === '.' && line[lo + 2] === '.' ? 'plain' : undefined;
  }
  if (len === 4 && lo > from && hi < to && line.slice(lo, hi).toLowerCase() === 'thru') {
    return 'plain';
  }
  if (len === 7 && lo > from && hi < to && line.slice(lo, hi).toLowerCase() === 'through') {
    return 'plain';
  }
  if (line[lo] === ',' && line[hi - 1] === ',') {
    let innerLo = lo + 1;
    let innerHi = hi - 1;
    while (innerLo < innerHi && isHorizontalSpace(line[innerLo])) innerLo++;
    while (innerHi > innerLo && isHorizontalSpace(line[innerHi - 1])) innerHi--;
    if (
      innerHi - innerLo === 3 &&
      line[innerLo] === '.' &&
      line[innerLo + 1] === '.' &&
      line[innerLo + 2] === '.'
    ) {
      return 'plain';
    }
  }
  return undefined;
}

/** True when the nearest non-space character before `firstStart` or after `secondEnd` is an operator. */
function hasAdjacentOperator(line: string, firstStart: number, secondEnd: number): boolean {
  let before = firstStart - 1;
  while (before >= 0 && isHorizontalSpace(line[before])) before--;
  if (before >= 0 && DASH_OPERATORS.has(line[before] ?? '')) return true;

  let after = secondEnd;
  while (after < line.length && isHorizontalSpace(line[after])) after++;
  return after < line.length && DASH_OPERATORS.has(line[after] ?? '');
}

/**
 * The distinct A-numbers named in the cross-reference lines — expanding ascending written ranges up
 * to span 200 — in order of first appearance, without the entry itself. A note is the first
 * parenthetical written beside any direct mention of the A-number.
 */
export function outgoingRefs(aNumber: string, lines: readonly string[]): OutgoingRef[] {
  const refs = new Map<string, OutgoingRef>();
  const expandedRanges = new Set<string>();

  const addRef = (
    ref: string,
    lineIndex: number,
    note: string | undefined,
    fromRange: boolean,
  ): void => {
    if (ref === aNumber) return;
    const known = refs.get(ref);
    if (!known) {
      refs.set(ref, { aNumber: ref, lineIndex, ...(note && { note }), fromRange });
      return;
    }
    if (!fromRange) {
      known.fromRange = false;
      if (note && !known.note) known.note = note;
    }
  };

  lines.forEach((line, lineIndex) => {
    const tokens: MentionToken[] = [];
    for (const match of line.matchAll(A_NUMBER)) {
      const ref = match[0];
      tokens.push({
        aNumber: ref,
        num: Number.parseInt(ref.slice(1), 10),
        start: match.index,
        end: match.index + ref.length,
      });
    }
    if (!tokens.length) return;

    const spans = parenSpans(line);

    for (let i = 0; i < tokens.length; i++) {
      const first = tokens[i];
      if (!first) continue;
      const firstParen = parenAfter(line, first.end, spans);
      const known = refs.get(first.aNumber);
      const note = first.aNumber !== aNumber && !known?.note ? noteOf(line, firstParen) : undefined;
      addRef(first.aNumber, lineIndex, note, false);

      const second = tokens[i + 1];
      if (!second) continue;

      const span = second.num - first.num;
      if (span <= 1 || span > MAX_RANGE_SPAN) continue;

      const afterFirst =
        firstParen !== undefined && firstParen.close < second.start
          ? firstParen.close + 1
          : first.end;
      const kind = joinerKind(line, afterFirst, second.start);
      if (!kind) continue;
      if (isArgParen(line, first.end, spans) || isArgParen(line, second.end, spans)) continue;
      if (kind === 'dash' && hasAdjacentOperator(line, first.start, second.end)) continue;

      const rangeKey = `${first.num}:${second.num}`;
      if (expandedRanges.has(rangeKey)) continue;
      expandedRanges.add(rangeKey);
      for (let n = first.num + 1; n < second.num; n++) {
        addRef(toANumber(n), lineIndex, undefined, true);
      }
    }
  });

  return [...refs.values()];
}

/** Seconds a failure asks the caller to wait, from `data.retryAfter` (delta-seconds) when present. */
function retryAfterSeconds(err: McpError): number {
  const value = Number(err.data?.retryAfter);
  return Number.isFinite(value) && value > 0 ? Math.ceil(value) : DEFAULT_RETRY_AFTER_SECONDS;
}

/**
 * Resolves one page of A-numbers to names and terms with a single `id:…|id:…` search. Once the
 * service's retries are spent, a rate limit, outage, or timeout degrades to unresolved rows named
 * by a reason code, never by the error's message; a cancelled request and any other failure
 * rethrow.
 */
async function resolveNames(
  refs: readonly OutgoingRef[],
  ctx: Context,
  deadlineMs: number,
): Promise<NameResolution> {
  try {
    const page = await getOeisService().search(
      { q: refs.map((ref) => `id:${ref.aNumber}`).join('|'), sort: 'relevance', start: 0 },
      ctx,
      { deadlineMs },
    );
    return { kind: 'resolved', rows: new Map(page.rows.map((row) => [row.aNumber, row])) };
  } catch (err) {
    if (ctx.signal.aborted || !(err instanceof McpError)) throw err;
    const fallback = DEGRADING_CODES.get(err.code);
    if (fallback === undefined) throw err;
    const reason = typeof err.data?.reason === 'string' ? err.data.reason : fallback;
    ctx.log.warning('Cross-reference name lookup failed; returning unresolved rows', {
      code: err.code,
      reason,
    });
    return { kind: 'degraded', failure: reason, retryAfterSeconds: retryAfterSeconds(err) };
  }
}

const RelatedSchema = z
  .object({
    aNumber: z
      .string()
      .describe('Related A-number; pass it to oeis_get_sequence for the full entry.'),
    resolved: z
      .boolean()
      .describe(
        'True when name and terms were fetched. False when OEIS returned no record for this A-number or the lookup could not be made (see notice); name, terms, offset, firstIndex, keywords, author, legacyIds, modified, bFileUrl, and bFileRange are then absent.',
      ),
    name: z
      .string()
      .optional()
      .describe('Sequence name, written by OEIS contributors; absent when not resolved.'),
    terms: z
      .array(z.string())
      .optional()
      .describe('Data-line terms as exact decimal strings, signs kept; absent when not resolved.'),
    offset: z
      .string()
      .optional()
      .describe(
        'Offset "i,p": i is the index n of the first term, p the 1-based position of the first term with |a(n)| > 1. Absent when not resolved, and on a reserved or recycled A-number (keyword allocated or recycled).',
      ),
    firstIndex: z
      .number()
      .optional()
      .describe('The index n of the first term; absent with offset.'),
    keywords: z
      .array(z.string())
      .optional()
      .describe(
        'Keyword flags such as nonn, core, tabl (oeis_list_reference topic keywords decodes them); absent when not resolved.',
      ),
    author: z
      .string()
      .optional()
      .describe(
        'Author line as OEIS records it, written by OEIS contributors; absent when not resolved, and when the entry has none, as on a reserved or recycled A-number.',
      ),
    legacyIds: z
      .array(z.string())
      .optional()
      .describe(
        'Legacy book numbers, e.g. ["M0692", "N0256"]; absent when not resolved, on entries that have none, and when OEIS sends no readable edit line.',
      ),
    modified: z
      .string()
      .optional()
      .describe(
        'When the entry was last edited, ISO 8601 with offset, e.g. "2026-09-23T16:08:09-04:00"; absent when not resolved, and when OEIS sends no readable edit time.',
      ),
    url: z.string().describe('Sequence page on oeis.org; cite it wherever the entry is reused.'),
    bFileUrl: z
      .string()
      .optional()
      .describe(
        "URL of the entry's b-file of extended terms when linked; absent when not resolved or when the entry has no b-file link. oeis_get_terms reads it.",
      ),
    bFileRange: BFileRangeSchema.optional().describe(
      "Contributor-labeled index range parsed from the entry's b-file link text (e.g. n = 0..2000), not a verified range; oeis_get_terms is authoritative for actual b-file coverage. Absent when not resolved or when the link text names no range.",
    ),
    note: z
      .string()
      .optional()
      .describe(
        'Outgoing only: the parenthetical written beside the A-number in a cross-reference line, e.g. "phi"; written by OEIS contributors.',
      ),
    lineIndex: z
      .number()
      .optional()
      .describe(
        'Outgoing only: 0-based index into lines of the first cross-reference line naming this A-number (or a written range covering it).',
      ),
  })
  .describe('One related sequence.');

export const oeisGetCrossRefs = tool('oeis_get_cross_refs', {
  title: 'Get OEIS Cross-References',
  description:
    "List sequences related to an OEIS entry. direction outgoing returns the A-numbers named in the entry's cross-reference (Cf.) lines, expanding ascending written ranges up to span 200, with any parenthetical note beside each written mention; direction incoming returns entries that mention this A-number anywhere. Each row carries the related sequence's name and first terms. 10 rows per page.",
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    aNumber: ANumberSchema,
    direction: blankAsUnset(z.enum(['outgoing', 'incoming']).default('outgoing')).describe(
      'outgoing (default): the A-numbers this entry cross-references. incoming: the entries that mention this A-number.',
    ),
    start: pageStartSchema.describe(
      'Row offset: 0, 10, … 100 (at most 110 rows are reachable per entry and direction). Pass nextStart from the previous page.',
    ),
  }),
  output: z.object({
    aNumber: z.string().describe('The entry whose relations are listed, e.g. "A000045".'),
    direction: z.enum(['outgoing', 'incoming']).describe('The direction listed.'),
    related: z
      .array(RelatedSchema)
      .describe(
        'Related sequences on this page: outgoing in order of first mention, incoming in OEIS relevance order.',
      ),
    lines: z
      .array(z.string())
      .optional()
      .describe(
        "Outgoing only: the entry's cross-reference lines verbatim, written by OEIS contributors; lineIndex points into this list.",
      ),
    start: z
      .number()
      .describe(
        'The row offset of this page. For incoming, as OEIS served it: below the requested start when that start was past the last entry (OEIS then serves the last page).',
      ),
    nextStart: z
      .number()
      .optional()
      .describe('Pass as start for the next page; absent on the last reachable page.'),
  }),
  enrichment: {
    ...pagedListEnrichment,
    notice: z
      .string()
      .optional()
      .describe(
        'Guidance: the entry is withdrawn (dead) or its A-number reserved or recycled; why nothing matched, degraded name lookup, how to narrow the query, or how to reach the next page.',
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
      when: 'The oeis.org request queue would exceed its wait budget on the record fetch or the incoming search.',
      retryable: true,
      thrownBy: 'service',
      recovery:
        'oeis.org requests are paced to one every 10 seconds and the queue is backed up; wait the retryAfter seconds in the error data (30 seconds if none is shown), then call oeis_get_cross_refs again.',
    },
    {
      reason: 'upstream_rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: 'oeis.org answered HTTP 429 Too Many Requests on the record fetch or the incoming search, and retries within the call did not clear it.',
      retryable: true,
      thrownBy: 'service',
      recovery:
        'oeis.org answered 429 Too Many Requests; wait the retryAfter seconds in the error data, or 30 seconds if none is shown, then call oeis_get_cross_refs again.',
    },
  ],

  async handler(input, ctx) {
    ctx.enrich({ truncated: false, shown: 0, cap: PAGE_SIZE });
    const { aNumber, direction } = input;
    const service = getOeisService();
    const notices: string[] = [];
    let start = input.start;
    let related: z.infer<typeof RelatedSchema>[];
    let total: number | undefined;
    let lines: string[] | undefined;
    let hasRangeExpandedTail = false;
    const startedAt = Date.now();
    const remainingMs = () => Math.max(0, DEFAULT_DEADLINE_MS - (Date.now() - startedAt));

    if (direction === 'incoming') {
      const page = await service.search(
        { q: `${aNumber} -id:${aNumber}`, sort: 'relevance', start },
        ctx,
      );
      ctx.enrich.echo(page.effectiveQuery);
      total = page.total;
      start = page.start ?? start;
      related = page.rows.map((row) => ({ ...row, resolved: true }));
      let record: SequenceRecord | undefined;
      if (page.status === 'none') {
        record = await service.getRecord(aNumber, ctx, { deadlineMs: remainingMs() });
        if (!record) {
          throw ctx.fail('sequence_not_found', `OEIS has no entry ${aNumber}.`, { aNumber });
        }
      } else {
        record = service.getCachedRecord(aNumber);
      }
      const lifecycle = record ? lifecycleNotice(record.keywords) : undefined;
      if (lifecycle) notices.push(lifecycle);
      if (start < input.start) {
        notices.push(
          `Start ${input.start} is past the last of ${total} entries; this is the last page, from start ${start}.`,
        );
      }
      if (page.status === 'none') {
        notices.push('No other OEIS entry mentions this A-number.');
      }
      if (page.status === 'too_many') {
        notices.push(
          `OEIS reports too many entries mentioning ${aNumber} to list; narrow with oeis_search_sequences, e.g. "${aNumber} keyword:core".`,
        );
      }
    } else {
      const record = await service.getRecord(aNumber, ctx);
      if (!record) {
        throw ctx.fail('sequence_not_found', `OEIS has no entry ${aNumber}.`, { aNumber });
      }
      const lifecycle = lifecycleNotice(record.keywords);
      if (lifecycle) notices.push(lifecycle);
      lines = record.crossReferences;
      const refs = outgoingRefs(aNumber, lines);
      total = refs.length;
      hasRangeExpandedTail = refs.some((ref, i) => i >= MAX_START + PAGE_SIZE && ref.fromRange);
      const pageRefs = refs.slice(start, start + PAGE_SIZE);
      const resolution: NameResolution = pageRefs.length
        ? await resolveNames(pageRefs, ctx, remainingMs())
        : { kind: 'resolved', rows: new Map() };

      related = pageRefs.map((ref) => {
        const row = resolution.kind === 'resolved' ? resolution.rows.get(ref.aNumber) : undefined;
        return {
          ...(row ?? { aNumber: ref.aNumber, url: `https://oeis.org/${ref.aNumber}` }),
          resolved: row !== undefined,
          ...(ref.note && { note: ref.note }),
          lineIndex: ref.lineIndex,
        };
      });
      if (!refs.length) {
        notices.push(
          'This entry names no other A-numbers in its cross-reference lines; try direction incoming.',
        );
      } else if (!pageRefs.length) {
        const lastPageStart = Math.floor((refs.length - 1) / PAGE_SIZE) * PAGE_SIZE;
        notices.push(
          `This entry names ${refs.length} other A-numbers; start ${start} is past the last of them. Call again with start ${Math.min(lastPageStart, MAX_START)}.`,
        );
      }
      if (resolution.kind === 'degraded') {
        notices.push(
          `Names and terms for these A-numbers could not be fetched (${resolution.failure}); call oeis_get_cross_refs again with the same start after about ${resolution.retryAfterSeconds} seconds, or pass an A-number to oeis_get_sequence.`,
        );
      }
    }

    if (total !== undefined) ctx.enrich.total(total);
    ctx.enrich({ shown: related.length });
    const hasMore = total !== undefined && start + related.length < total;
    const nextStart = hasMore && start + PAGE_SIZE <= MAX_START ? start + PAGE_SIZE : undefined;
    if (hasMore) {
      if (nextStart !== undefined) {
        notices.push(
          `Showing ${start + 1}-${start + related.length} of ${total}; call again with start ${nextStart} for the next page.`,
        );
      } else if (direction === 'outgoing') {
        notices.push(
          hasRangeExpandedTail
            ? `Only the first ${MAX_START + PAGE_SIZE} of ${total} related A-numbers can be paged here; lines shows the cross-reference lines verbatim but does not name range interiors individually.`
            : `Only the first ${MAX_START + PAGE_SIZE} of ${total} related A-numbers can be paged here; lines names the rest.`,
        );
      } else {
        notices.push(
          `OEIS lists only the first ${MAX_START + PAGE_SIZE} of ${total} entries that mention ${aNumber} without an account; narrow with oeis_search_sequences, e.g. "${aNumber} keyword:core".`,
        );
      }
      ctx.enrich.truncated({ shown: related.length, cap: PAGE_SIZE, guidance: notices.join(' ') });
    } else if (notices.length) {
      ctx.enrich.notice(notices.join(' '));
    }

    return {
      aNumber,
      direction,
      related,
      ...(lines && { lines }),
      start,
      ...(nextStart !== undefined && { nextStart }),
    };
  },

  format: (result) => {
    const out = [
      result.direction === 'outgoing'
        ? `# Sequences ${result.aNumber} cross-references (start ${result.start})`
        : `# Entries that mention ${result.aNumber} (start ${result.start})`,
      '',
      `**Direction:** ${result.direction}`,
    ];
    if (!result.related.length) out.push('', 'No related sequences on this page.');
    result.related.forEach((row, i) => {
      out.push(
        '',
        `## ${result.start + i + 1}. ${row.aNumber}${row.name === undefined ? '' : `: ${codeSpan(row.name)}`}`,
        `**Resolved:** ${row.resolved ? 'yes' : 'no (name and terms not fetched)'}`,
      );
      if (row.note !== undefined) out.push(`**Note:** ${codeSpan(row.note)}`);
      if (row.lineIndex !== undefined) out.push(`**Cross-reference line:** ${row.lineIndex}`);
      if (row.terms) {
        out.push(`**Terms:** ${row.terms.length ? inline(row.terms.join(', ')) : 'none listed'}`);
      }
      if (row.offset !== undefined) out.push(`**Offset:** ${inline(row.offset)}`);
      if (row.firstIndex !== undefined) out.push(`**First term:** a(${row.firstIndex})`);
      if (row.keywords) {
        out.push(`**Keywords:** ${row.keywords.length ? inline(row.keywords.join(', ')) : 'none'}`);
      }
      if (row.author !== undefined) out.push(`**Author:** ${codeSpan(row.author)}`);
      if (row.legacyIds) out.push(`**Legacy IDs:** ${inline(row.legacyIds.join(', '))}`);
      if (row.modified !== undefined) out.push(`**Modified:** ${inline(row.modified)}`);
      out.push(`**URL:** ${row.url}`);
      const bFile = bFileLine(row.bFileUrl, row.bFileRange);
      if (bFile) out.push(bFile);
    });
    if (result.lines) {
      out.push('', '## Cross-reference lines');
      result.lines.forEach((line, i) => {
        out.push('', `Line ${i}:`, fence(line));
      });
      if (!result.lines.length) out.push('', 'None.');
    }
    if (result.nextStart !== undefined) {
      out.push('', `**Next page:** call again with start ${result.nextStart}.`);
    }
    return [{ type: 'text', text: out.join('\n') }];
  },
});

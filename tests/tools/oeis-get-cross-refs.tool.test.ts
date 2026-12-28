/**
 * @fileoverview Tests for oeis_get_cross_refs through the tool contract over a real OeisService
 * with a scripted fetch: A-number, direction, and start input with blank form-client values; the
 * outgoing flow (A-number extraction, notes, dedupe, batch name lookup, paging to the 110-row
 * window), the incoming flow, the degrade-to-unresolved-rows path and its cancellation rethrow, the
 * sequence_not_found and pacer_shed contracts, every notice, required enrichment on the zero-result
 * and under-cap pages, unsafe hrefs, upstream failure classes, and `format()` parity with
 * `structuredContent`.
 * @module tests/tools/oeis-get-cross-refs.tool.test
 */

import { JsonRpcErrorCode, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { createPacer } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pagedListEnrichment } from '@/mcp-server/shared/oeis-schemas.js';
import {
  oeisGetCrossRefs,
  outgoingRefs,
} from '@/mcp-server/tools/definitions/oeis-get-cross-refs.tool.js';
import { OeisService } from '@/services/oeis/oeis-service.js';
import { cpuMs, cpuMsAsync } from '../fixtures/cpu-time.js';
import {
  capturedBFileSearchRecords,
  capturedSearchRecords,
  fibonacciRecordJson,
  fibonacciSearchRecord,
  htmlMaintenanceBody,
  noResultsSearchPage,
  type RawRecord,
  recordBody,
  recordWith,
  reservedRecordJson,
  reservedSearchRecordText,
  type SearchFixtureRecord,
  searchPageText,
  signInRefusalBody,
  syntheticSearchPage,
  tooManySearchPage,
} from '../fixtures/oeis-upstream.js';
import { codeTexts, elements, headings, render } from '../fixtures/rendered-markdown.js';
import { hang, res, scriptedFetch } from '../fixtures/scripted-fetch.js';
import {
  blocksText,
  immediatePacer,
  queryOf,
  serviceOver,
  withBackoff,
} from '../fixtures/tool-service.js';

const holder = vi.hoisted(() => ({ service: undefined as unknown }));
vi.mock('@/services/oeis/oeis-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/oeis/oeis-service.js')>()),
  getOeisService: () => holder.service,
}));

type Result = Awaited<ReturnType<typeof runToolContract>>;
type Related = {
  aNumber: string;
  author?: string;
  bFileRange?: { first: number; last: number };
  bFileUrl?: string;
  firstIndex?: number;
  keywords?: string[];
  legacyIds?: string[];
  lineIndex?: number;
  modified?: string;
  name?: string;
  note?: string;
  offset?: string;
  resolved: boolean;
  terms?: string[];
  url: string;
};

const record = (raw: RawRecord = fibonacciRecordJson) =>
  res(recordBody(raw), { status: 200, headers: { 'content-type': 'application/json' } });
const missing = () => res('<html>Not found</html>', { status: 404 });
const page = (body: string) => res(body, { status: 200 });

const aNum = (n: number) => `A${String(n).padStart(6, '0')}`;

/** A summary record for `aNumber`, named after it. */
const summary = (aNumber: string, overrides: Partial<SearchFixtureRecord> = {}) => ({
  ...fibonacciSearchRecord,
  aNumber,
  name: `Name of ${aNumber}.`,
  ...overrides,
});

/** A `Showing 1-n of n` batch page holding `aNumbers`, in the order given. */
function batchPage(...aNumbers: string[]): string {
  return searchPageText({
    query: aNumbers.map((a) => `id:${a.toLowerCase()}`).join('|'),
    status: `Showing 1-${aNumbers.length} of ${aNumbers.length}`,
    records: aNumbers.map((a) => summary(a)),
  });
}

/** The Fibonacci record with its cross-reference lines replaced. */
const withXref = (xref: string[]) => recordWith({ xref });

/** A record whose cross-reference lines name `count` distinct A-numbers from A100001. */
const withManyRefs = (count: number) =>
  withXref(
    Array.from(
      { length: Math.ceil(count / 5) },
      (_, line) =>
        `Cf. ${Array.from({ length: 5 }, (_, i) => line * 5 + i + 1)
          .filter((n) => n <= count)
          .map((n) => aNum(100_000 + n))
          .join(', ')}.`,
    ),
  );

const batchOf = (from: number, count: number) =>
  batchPage(...Array.from({ length: count }, (_, i) => aNum(100_000 + from + i)));

async function crossRefs(
  input: Record<string, unknown>,
  ...steps: ReturnType<typeof res>[]
): Promise<{ calls: ReturnType<typeof serviceOver>['calls']; result: Result }> {
  const { calls, service } = serviceOver(...steps);
  holder.service = service;
  return { calls, result: await runToolContract(oeisGetCrossRefs, input as never) };
}

const structured = (result: Result) => result.structuredContent as Record<string, unknown>;
const related = (result: Result) => structured(result).related as Related[];
const textOf = (result: Result) =>
  result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
const errorOf = (result: Result) =>
  structured(result).error as { code: number; data: Record<string, unknown>; message: string };

afterEach(() => {
  holder.service = undefined;
});

describe('oeis_get_cross_refs', () => {
  describe('input', () => {
    it('normalizes every accepted A-number form to the zero-padded one', () => {
      for (const given of ['A000045', 'a000045', 'A45', '45', 'https://oeis.org/A000045']) {
        expect(oeisGetCrossRefs.input.parse({ aNumber: given }).aNumber).toBe('A000045');
      }
    });

    it.each(['M1459', '', 'A12345678', 'abc', 'A45x'])('rejects the A-number %j', (aNumber) => {
      expect(oeisGetCrossRefs.input.safeParse({ aNumber }).success).toBe(false);
    });

    it('defaults direction to outgoing and start to 0', () => {
      expect(oeisGetCrossRefs.input.parse({ aNumber: 'A45' })).toEqual({
        aNumber: 'A000045',
        direction: 'outgoing',
        start: 0,
      });
    });

    it('reads blank direction and start (form clients send "") as the defaults', () => {
      for (const blank of ['', '   ']) {
        expect(
          oeisGetCrossRefs.input.parse({ aNumber: 'A45', direction: blank, start: blank }),
        ).toEqual({ aNumber: 'A000045', direction: 'outgoing', start: 0 });
      }
    });

    it.each(['sideways', 'Outgoing', 'both', 5, null])('rejects direction %j', (direction) => {
      expect(oeisGetCrossRefs.input.safeParse({ aNumber: 'A45', direction }).success).toBe(false);
    });

    it.each([0, 10, 100])('accepts start %i', (start) => {
      expect(oeisGetCrossRefs.input.parse({ aNumber: 'A45', start }).start).toBe(start);
    });

    it.each([
      ['20', 20],
      [' 10 ', 10],
    ])('accepts start string %j as %i', (start, expected) => {
      expect(oeisGetCrossRefs.input.parse({ aNumber: 'A45', start }).start).toBe(expected);
    });

    it.each([
      ['not a multiple of ten', 5],
      ['a string not a multiple of ten', '15'],
      ['past the window', 110],
      ['negative', -10],
      ['non-canonical numeric string', '020'],
      ['null', null],
    ])('rejects start that is %s', (_label, start) => {
      expect(oeisGetCrossRefs.input.safeParse({ aNumber: 'A45', start }).success).toBe(false);
    });

    it('accepts start as a string and null optional fields through the contract', async () => {
      const { calls, result } = await crossRefs(
        { aNumber: '45', direction: null, start: '0' },
        record(),
        page(batchPage('A000032', 'A001045', 'A011973')),
      );
      expect(result.isError).toBeUndefined();
      expect(structured(result)).toMatchObject({ direction: 'outgoing', start: 0 });
      expect(calls).toHaveLength(2);
    });

    it('answers a rejected input with invalid_arguments and no request', async () => {
      const { calls, result } = await crossRefs({ aNumber: 'M1459' }, record());
      expect(errorOf(result)).toMatchObject({
        code: JsonRpcErrorCode.InvalidParams,
        data: { reason: 'invalid_arguments' },
      });
      expect(calls).toHaveLength(0);
    });

    it('runs a form-client payload as outgoing, first page', async () => {
      const { calls, result } = await crossRefs(
        { aNumber: '45', direction: '', start: '' },
        record(),
        page(batchPage('A000032', 'A001045', 'A011973')),
      );
      expect(result.isError).toBeUndefined();
      expect(structured(result)).toMatchObject({ direction: 'outgoing', start: 0 });
      expect(calls).toHaveLength(2);
    });
  });

  describe('outgoing', () => {
    it('fetches the record, then names the cross-referenced A-numbers in one batch search', async () => {
      const { calls, result } = await crossRefs(
        { aNumber: 'A45' },
        record(),
        page(batchPage('A000032', 'A001045', 'A011973')),
      );
      expect(result.isError).toBeUndefined();
      expect(calls).toHaveLength(2);
      expect(new URL(calls[0]?.url ?? '').pathname).toBe('/A000045');
      expect(queryOf(calls[0]).get('fmt')).toBe('json');
      expect(new URL(calls[1]?.url ?? '').pathname).toBe('/search');
      expect(queryOf(calls[1]).get('q')).toBe('id:A000032|id:A001045|id:A011973');
      expect(queryOf(calls[1]).get('fmt')).toBe('text');
      expect(queryOf(calls[1]).has('start')).toBe(false);
      expect(queryOf(calls[1]).has('sort')).toBe(false);

      expect(structured(result)).toMatchObject({
        aNumber: 'A000045',
        direction: 'outgoing',
        start: 0,
        lines: ['Cf. A000032, A001045.', 'Row sums of A011973.'],
      });
      expect(structured(result)).not.toHaveProperty('nextStart');
      expect(related(result)).toEqual([
        expect.objectContaining({
          aNumber: 'A000032',
          resolved: true,
          name: 'Name of A000032.',
          lineIndex: 0,
          url: 'https://oeis.org/A000032',
          firstIndex: 0,
          offset: '0,4',
          keywords: expect.arrayContaining(['nonn']),
          terms: expect.arrayContaining(['0', '1']),
        }),
        expect.objectContaining({ aNumber: 'A001045', resolved: true, lineIndex: 0 }),
        expect.objectContaining({ aNumber: 'A011973', resolved: true, lineIndex: 1 }),
      ]);
    });

    it('lists rows in the order the lines name them, not the order the batch returns', async () => {
      const { result } = await crossRefs(
        { aNumber: 'A45' },
        record(),
        page(batchPage('A011973', 'A001045', 'A000032')),
      );
      expect(related(result).map((row) => row.aNumber)).toEqual(['A000032', 'A001045', 'A011973']);
      expect(related(result).map((row) => row.name)).toEqual([
        'Name of A000032.',
        'Name of A001045.',
        'Name of A011973.',
      ]);
    });

    it('resolves a page whose batch holds a reserved A-number with no %O line', async () => {
      const body = searchPageText({
        query: 'id:a000032|id:a397217',
        status: 'Showing 1-2 of 2',
        records: [summary('A000032'), reservedSearchRecordText('A397217')],
      });
      const { result } = await crossRefs(
        { aNumber: 'A45' },
        record(withXref(['Cf. A000032, A397217.'])),
        page(body),
      );
      expect(result.isError).toBeUndefined();
      expect(related(result)).toEqual([
        expect.objectContaining({ aNumber: 'A000032', resolved: true, offset: '0,4' }),
        expect.objectContaining({ aNumber: 'A397217', resolved: true, keywords: ['allocated'] }),
      ]);
      expect(related(result)[1]).not.toHaveProperty('offset');
      expect(structured(result).notice).toBeUndefined();
    });

    it('ignores batch records it did not ask for', async () => {
      const { result } = await crossRefs(
        { aNumber: 'A45' },
        record(),
        page(batchPage('A000032', 'A999999', 'A001045', 'A011973')),
      );
      expect(related(result).map((row) => row.aNumber)).toEqual(['A000032', 'A001045', 'A011973']);
    });

    it('marks an A-number the batch has no record for as unresolved, without inventing fields', async () => {
      const { result } = await crossRefs(
        { aNumber: 'A45' },
        record(withXref(['Cf. A000032 (Lucas), A001045.'])),
        page(batchPage('A000032')),
      );
      const [resolved, unresolved] = related(result);
      expect(resolved).toMatchObject({ aNumber: 'A000032', resolved: true, note: 'Lucas' });
      expect(unresolved).toEqual({
        aNumber: 'A001045',
        resolved: false,
        url: 'https://oeis.org/A001045',
        lineIndex: 0,
      });
      expect(structured(result).notice).toBeUndefined();
      expect(textOf(result)).toContain('**Resolved:** no (name and terms not fetched)');
    });

    it('carries author, modified, and legacyIds on resolved rows and none on an unresolved one', async () => {
      const batch = searchPageText({
        query: 'id:a007318|id:a033191|id:a001045',
        status: 'Showing 1-2 of 2',
        records: [capturedSearchRecords.A007318, capturedSearchRecords.A033191],
      });
      const { result } = await crossRefs(
        { aNumber: 'A45' },
        record(withXref(['Cf. A007318 (Pascal), A033191, A001045.'])),
        page(batch),
      );
      expect(result.isError).toBeUndefined();
      const [pascal, norton, unresolved] = related(result);
      expect(pascal).toMatchObject({
        aNumber: 'A007318',
        resolved: true,
        note: 'Pascal',
        author: '_N. J. A. Sloane_ and _Mira Bernstein_, Apr 28 1994',
        modified: '2026-09-25T10:59:50-04:00',
        legacyIds: ['M0082'],
      });
      expect(norton).toMatchObject({
        aNumber: 'A033191',
        resolved: true,
        author: 'Simon P. Norton',
        modified: '2026-06-30T19:56:59-04:00',
      });
      expect(norton).not.toHaveProperty('legacyIds');
      expect(unresolved).toEqual({
        aNumber: 'A001045',
        resolved: false,
        url: 'https://oeis.org/A001045',
        lineIndex: 0,
      });

      const [first, second, third] = textOf(result).split('\n\n## ').slice(1);
      expect(first).toContain(
        [
          '**Keywords:** nonn, tabl, nice, easy, core, look, hear, changed',
          '**Author:** `_N. J. A. Sloane_ and _Mira Bernstein_, Apr 28 1994`',
          '**Legacy IDs:** M0082',
          '**Modified:** 2026-09-25T10:59:50-04:00',
          '**URL:** https://oeis.org/A007318',
        ].join('\n'),
      );
      expect(second).toContain(
        '**Author:** `Simon P. Norton`\n**Modified:** 2026-06-30T19:56:59-04:00',
      );
      expect(second).not.toContain('**Legacy IDs:**');
      for (const label of ['**Author:**', '**Legacy IDs:**', '**Modified:**']) {
        expect(third).not.toContain(label);
      }
    });

    it('keeps a resolved row with no terms and no keywords', async () => {
      const sparse = searchPageText({
        query: 'id:a000032',
        status: 'Showing 1-1 of 1',
        records: [summary('A000032', { terms: [], keywords: '' })],
      });
      const { result } = await crossRefs(
        { aNumber: 'A45' },
        record(withXref(['Cf. A000032.'])),
        page(sparse),
      );
      expect(related(result)[0]).toMatchObject({ resolved: true, terms: [], keywords: [] });
      const text = textOf(result);
      expect(text).toContain('**Terms:** none listed');
      expect(text).toContain('**Keywords:** none');
    });

    describe('A-number extraction', () => {
      const refsOf = async (xref: string[]) => {
        const aNumbers = [...new Set(xref.join(' ').match(/\bA\d{6,7}(?!\d)/g) ?? [])].filter(
          (a) => a !== 'A000045',
        );
        const { result } = await crossRefs(
          { aNumber: 'A45' },
          record(withXref(xref)),
          page(batchPage(...aNumbers)),
        );
        return related(result);
      };

      it('dedupes in order of first appearance and drops the entry itself', async () => {
        const rows = await refsOf([
          'Cf. A000032, A001045, A000045.',
          'Also A001045 and A000032, then A011973.',
        ]);
        expect(rows.map((row) => row.aNumber)).toEqual(['A000032', 'A001045', 'A011973']);
        expect(rows.map((row) => row.lineIndex)).toEqual([0, 0, 1]);
      });

      it('matches six- and seven-digit A-numbers only', async () => {
        const { calls } = await crossRefs(
          { aNumber: 'A45' },
          record(withXref(['A12345 A123456 A1234567 A12345678 xA000032'])),
          page(batchPage('A123456', 'A1234567')),
        );
        expect(queryOf(calls[1]).get('q')).toBe('id:A123456|id:A1234567');
      });

      it('reads an A-number glued to a function suffix, as OEIS writes A048720bi(x,y) and A326722_row(n)', async () => {
        const rows = await refsOf(['a(n) = A048720bi(21,n) + A326722_row(2*n).']);
        expect(rows.map((row) => row.aNumber)).toEqual(['A048720', 'A326722']);
      });

      it('takes the parenthetical beside an A-number as its note, balancing nested parentheses', async () => {
        const rows = await refsOf([
          'Cf. A001622 (phi), A000032 (Lucas (with a nested) note), A001045 (unclosed.',
        ]);
        expect(rows.map((row) => [row.aNumber, row.note])).toEqual([
          ['A001622', 'phi'],
          ['A000032', 'Lucas (with a nested) note'],
          ['A001045', undefined],
        ]);
      });

      it('skips spaces before the parenthesis but not a comma', async () => {
        const rows = await refsOf(['Cf. A001622   (spaced), A000032, (not a note).']);
        expect(rows.map((row) => row.note)).toEqual(['spaced', undefined]);
      });

      it('ignores an empty parenthetical', async () => {
        const rows = await refsOf(['Cf. A001622 (), A000032 (   ).']);
        expect(rows.map((row) => row.note)).toEqual([undefined, undefined]);
      });

      it('keeps the first note found and the first line that names the A-number', async () => {
        const rows = await refsOf([
          'Cf. A001622.',
          'The golden ratio, A001622 (phi). Also A001622 (other).',
          'A000032 (first), A000032 (second).',
        ]);
        expect(rows).toEqual([
          expect.objectContaining({ aNumber: 'A001622', note: 'phi', lineIndex: 0 }),
          expect.objectContaining({ aNumber: 'A000032', note: 'first', lineIndex: 2 }),
        ]);
      });

      it('finds A-numbers inside the anchors OEIS writes into cross-reference lines', async () => {
        const rows = await refsOf([
          'Cf. <a href="/A000032" title="Lucas numbers">A000032</a> (Lucas), <a href="/A001045">A001045</a>.',
        ]);
        expect(rows.map((row) => row.aNumber)).toEqual(['A000032', 'A001045']);
        expect(rows.map((row) => row.url)).toEqual([
          'https://oeis.org/A000032',
          'https://oeis.org/A001045',
        ]);
      });

      it('records the first line index even when a later line carries the note', async () => {
        const rows = await refsOf(['Cf. A000032.', 'See A000032 (Lucas numbers).']);
        expect(rows[0]).toMatchObject({ lineIndex: 0, note: 'Lucas numbers' });
      });

      it('balances a later parenthetical inside an earlier unclosed one', async () => {
        const rows = await refsOf(['Cf. A000032 (open A001045 (closed) and A001622 (x)']);
        expect(rows.map((row) => [row.aNumber, row.note])).toEqual([
          ['A000032', undefined],
          ['A001045', 'closed'],
          ['A001622', 'x'],
        ]);
      });

      it('reads 1 MiB of mentions before unclosed parentheses in linear time', async () => {
        const line = `Cf. ${'A000032 ('.repeat(Math.floor((1024 * 1024) / 9))}`;
        let rows: Awaited<ReturnType<typeof refsOf>> = [];
        expect(await cpuMsAsync(async () => (rows = await refsOf([line])))).toBeLessThan(1_000);
        expect(rows.map((row) => [row.aNumber, row.note])).toEqual([['A000032', undefined]]);
      });
    });

    describe('range expansion', () => {
      /** Fetches a single page of outgoing cross-refs with every requested A-number resolved. */
      const expandPage = async (
        aNumber: string,
        xref: string[],
        options: { expectedBatch: string[]; start?: number },
      ) =>
        crossRefs(
          { aNumber, ...(options.start !== undefined && { start: options.start }) },
          record(recordWith({ number: Number(aNumber.slice(1)), xref })),
          page(batchPage(...options.expectedBatch)),
        );

      describe('characterization — non-range forms stay endpoints-only', () => {
        it.each<[string, string, string[], string[]]>([
          [
            'function-argument parens on both endpoints (A377701)',
            'A377701',
            ['A000225(n) counts the interval from A000051(n) to A000225(n+1).'],
            ['A000225', 'A000051'],
          ],
          [
            'trailing = after dash pair (A089473 accepted miss)',
            'A089473',
            ['Cf. A090031 - A090036 = other sliding block puzzles.'],
            ['A090031', 'A090036'],
          ],
          [
            'leading * before dash pair (A190589)',
            'A190589',
            ['Equals 2*A190586 - A190587.'],
            ['A190586', 'A190587'],
          ],
          [
            'trailing = in difference equation (A366749)',
            'A366749',
            ['The version for alternating prime indices is A346697 - A346698 = A316524.'],
            ['A346697', 'A346698', 'A316524'],
          ],
          [
            'descending dash pair with leading = (A000200)',
            'A000200',
            ['A000200 = A000602 - A000022 for n>0.'],
            ['A000602', 'A000022'],
          ],
          [
            'descending word joiner without arithmetic operator',
            'A000045',
            ['Cf. A000602 to A000022.'],
            ['A000602', 'A000022'],
          ],
          [
            'equal endpoints',
            'A000045',
            ['Cf. A000050 - A000050, A000060 to A000060.'],
            ['A000050', 'A000060'],
          ],
          [
            'span 201 (just past the 200 cap)',
            'A000045',
            ['Cf. A100000 - A100201.'],
            ['A100000', 'A100201'],
          ],
          [
            'word joiner without surrounding whitespace',
            'A000045',
            ['Cf. A010360to A010363, A010370 (a)to A010373, A010380 (a)through A010383.'],
            ['A010360', 'A010363', 'A010370', 'A010373', 'A010380', 'A010383'],
          ],
          [
            'chained subtraction A - B - C',
            'A000045',
            ['Cf. A000001 - A000003 - A000005.'],
            ['A000001', 'A000003', 'A000005'],
          ],
          [
            'parenthetical containing another A-number before dash',
            'A000045',
            ['Cf. A000001 (see A000002) - A000005.'],
            ['A000001', 'A000002', 'A000005'],
          ],
          [
            'single-dot sentence break and four-dot run',
            'A000045',
            ['See A000001. A000004....A000007.'],
            ['A000001', 'A000004', 'A000007'],
          ],
        ])('leaves %s unexpanded', async (_label, aNumber, xref, expected) => {
          const { result } = await expandPage(aNumber, xref, { expectedBatch: expected });
          expect(result.isError).toBeUndefined();
          expect(related(result).map((row) => row.aNumber)).toEqual(expected);
          expect(structured(result).totalCount).toBe(expected.length);
        });

        it('leaves self-equal range empty with the no-other-A-numbers notice', async () => {
          const { calls, result } = await crossRefs(
            { aNumber: 'A000045' },
            record(withXref(['Cf. A000045 - A000045.'])),
          );
          expect(calls).toHaveLength(1);
          expect(related(result)).toEqual([]);
          expect(structured(result).totalCount).toBe(0);
          expect(structured(result).notice).toContain('names no other A-numbers');
        });
      });

      it('expands A005188 (A010343 to A010354 (bases 4 to 9)) across pages with note on A010354 on both surfaces', async () => {
        const xref = [
          'Cf. A001694, A007532, A005934, A003321, A014576, A046074.',
          'Similar to but different from A023052.',
          'Cf. A151543.',
          'Cf. A010343 to A010354 (bases 4 to 9). - _R. J. Mathar_, Jun 28 2009',
        ];
        const page0Expected = [
          'A001694',
          'A007532',
          'A005934',
          'A003321',
          'A014576',
          'A046074',
          'A023052',
          'A151543',
          'A010343',
          'A010344',
        ];
        const page1Expected = [
          'A010345',
          'A010346',
          'A010347',
          'A010348',
          'A010349',
          'A010350',
          'A010351',
          'A010352',
          'A010353',
          'A010354',
        ];

        const first = await expandPage('A005188', xref, {
          start: 0,
          expectedBatch: page0Expected,
        });
        expect(first.result.isError).toBeUndefined();
        expect(structured(first.result)).toMatchObject({
          totalCount: 20,
          shown: 10,
          truncated: true,
          nextStart: 10,
        });
        expect(related(first.result).map((row) => row.aNumber)).toEqual(page0Expected);
        expect(related(first.result)[9]).toMatchObject({ aNumber: 'A010344', lineIndex: 3 });
        expect(related(first.result)[9]).not.toHaveProperty('note');
        expect(textOf(first.result)).toContain('## 10. A010344:');
        expect(textOf(first.result)).toContain('**20 total**');

        const second = await expandPage('A005188', xref, {
          start: 10,
          expectedBatch: page1Expected,
        });
        expect(second.result.isError).toBeUndefined();
        expect(structured(second.result)).toMatchObject({
          totalCount: 20,
          shown: 10,
          truncated: false,
        });
        expect(structured(second.result)).not.toHaveProperty('nextStart');
        expect(related(second.result).map((row) => row.aNumber)).toEqual(page1Expected);
        for (const row of related(second.result).slice(0, 9)) {
          expect(row.lineIndex).toBe(3);
          expect(row).not.toHaveProperty('note');
        }
        expect(related(second.result)[9]).toMatchObject({
          aNumber: 'A010354',
          lineIndex: 3,
          note: 'bases 4 to 9',
        });
        const secondText = textOf(second.result);
        expect(secondText).toContain('## 11. A010345:');
        expect(secondText).toContain('## 20. A010354:');
        expect(secondText).toContain('**Note:** `bases 4 to 9`');

        // Past-the-end start counts expanded rows too.
        const past = await crossRefs(
          { aNumber: 'A005188', start: 20 },
          record(recordWith({ number: 5188, xref })),
        );
        expect(structured(past.result)).toMatchObject({ totalCount: 20, shown: 0 });
        expect(structured(past.result).notice).toBe(
          'This entry names 20 other A-numbers; start 20 is past the last of them. Call again with start 10.',
        );
      });

      it('expands compact hyphen, en-dash, em-dash, dot, and comma-ellipsis joiners', async () => {
        // A000043 compact hyphen A057951-A057958
        const hyphen = await expandPage('A000043', ['Cf. A057951-A057958.'], {
          expectedBatch: Array.from({ length: 8 }, (_, i) => aNum(57_951 + i)),
        });
        expect(related(hyphen.result).map((row) => row.aNumber)).toEqual([
          'A057951',
          'A057952',
          'A057953',
          'A057954',
          'A057955',
          'A057956',
          'A057957',
          'A057958',
        ]);

        // En-dash, em-dash, .., ..., , ..., , and case-insensitive word joiners
        const mixed = await expandPage(
          'A000045',
          [
            'Cf. A100001\u2013A100003, A100010 \u2014 A100012, A100020..A100022.',
            'Also A100030 ... A100032, A100040, ..., A100042, A100050 TO A100052.',
            'Plus A100060 Through A100062 and A100070 THRU A100072.',
          ],
          {
            start: 0,
            expectedBatch: [
              'A100001',
              'A100002',
              'A100003',
              'A100010',
              'A100011',
              'A100012',
              'A100020',
              'A100021',
              'A100022',
              'A100030',
            ],
          },
        );
        expect(structured(mixed.result).totalCount).toBe(24);
        expect(related(mixed.result).map((row) => row.aNumber)).toEqual([
          'A100001',
          'A100002',
          'A100003',
          'A100010',
          'A100011',
          'A100012',
          'A100020',
          'A100021',
          'A100022',
          'A100030',
        ]);
      });

      it('expands optional parenthetical before joiner and keeps notes on written ends only (A010570, A007908, A026741)', async () => {
        // A010570: A010567 (d=3) - A010569 (d=5)
        const a010570 = await expandPage('A010570', ['Cf. A010567 (d=3) - A010569 (d=5).'], {
          expectedBatch: ['A010567', 'A010568', 'A010569'],
        });
        expect(related(a010570.result).map((r) => [r.aNumber, r.note])).toEqual([
          ['A010567', 'd=3'],
          ['A010568', undefined],
          ['A010569', 'd=5'],
        ]);

        // A007908: A262571 (leave out 1) through A262582 (leave out 12)
        const a007908First = await expandPage(
          'A007908',
          ['We get sequences A262571 (leave out 1) through A262582 (leave out 12), etc.'],
          { start: 0, expectedBatch: Array.from({ length: 10 }, (_, i) => aNum(262_571 + i)) },
        );
        expect(structured(a007908First.result).totalCount).toBe(12);
        expect(related(a007908First.result)[0]?.note).toBe('leave out 1');
        expect(related(a007908First.result)[1]?.note).toBeUndefined();

        const a007908Second = await expandPage(
          'A007908',
          ['We get sequences A262571 (leave out 1) through A262582 (leave out 12), etc.'],
          { start: 10, expectedBatch: ['A262581', 'A262582'] },
        );
        expect(related(a007908Second.result).map((r) => [r.aNumber, r.note])).toEqual([
          ['A262581', undefined],
          ['A262582', 'leave out 12'],
        ]);

        // A026741: thru ranges
        const a026741 = await expandPage(
          'A026741',
          ['See also A106608 thru A106612 (k = 7 thru 11), A051724 (k = 12).'],
          { expectedBatch: ['A106608', 'A106609', 'A106610', 'A106611', 'A106612', 'A051724'] },
        );
        expect(related(a026741.result).map((r) => [r.aNumber, r.note])).toEqual([
          ['A106608', undefined],
          ['A106609', undefined],
          ['A106610', undefined],
          ['A106611', undefined],
          ['A106612', 'k = 7 thru 11'],
          ['A051724', 'k = 12'],
        ]);
      });

      it('excludes self on insert (never before pairing): interior (A093253, A332113), start, and end', async () => {
        // A093253 interior self in A093212, ..., A093299 (88 total: A093211 + A093212..A093299 minus A093253)
        const a093253 = await expandPage('A093253', ['Cf. A093211, A093212, ..., A093299.'], {
          start: 40,
          expectedBatch: [
            'A093251',
            'A093252',
            'A093254',
            'A093255',
            'A093256',
            'A093257',
            'A093258',
            'A093259',
            'A093260',
            'A093261',
          ],
        });
        expect(structured(a093253.result).totalCount).toBe(88);
        expect(related(a093253.result).map((r) => r.aNumber)).toEqual([
          'A093251',
          'A093252',
          'A093254',
          'A093255',
          'A093256',
          'A093257',
          'A093258',
          'A093259',
          'A093260',
          'A093261',
        ]);

        // A332113 interior self in A332112 .. A332119 (and constant-step A332123 .. A332193 expands by 1)
        const a332113 = await expandPage(
          'A332113',
          [
            'Cf. A332123 .. A332193 (variants with different repeated digit 2, ..., 9).',
            'Cf. A332112 .. A332119 (variants with different middle digit 2, ..., 9).',
          ],
          {
            start: 70,
            expectedBatch: [
              'A332193',
              'A332112',
              'A332114',
              'A332115',
              'A332116',
              'A332117',
              'A332118',
              'A332119',
            ],
          },
        );
        expect(structured(a332113.result).totalCount).toBe(78);
        expect(related(a332113.result).map((r) => [r.aNumber, r.lineIndex, r.note])).toEqual([
          ['A332193', 0, 'variants with different repeated digit 2, ..., 9'],
          ['A332112', 1, undefined],
          ['A332114', 1, undefined],
          ['A332115', 1, undefined],
          ['A332116', 1, undefined],
          ['A332117', 1, undefined],
          ['A332118', 1, undefined],
          ['A332119', 1, 'variants with different middle digit 2, ..., 9'],
        ]);

        // Self as start endpoint (with and without parenthetical before joiner)
        const selfStart = await expandPage('A010567', ['Cf. A010567 (d=3) - A010570 (d=6).'], {
          expectedBatch: ['A010568', 'A010569', 'A010570'],
        });
        expect(related(selfStart.result).map((r) => [r.aNumber, r.note])).toEqual([
          ['A010568', undefined],
          ['A010569', undefined],
          ['A010570', 'd=6'],
        ]);

        // Self as end endpoint
        const selfEnd = await expandPage('A010570', ['Cf. A010567 (d=3) to A010570 (d=6).'], {
          expectedBatch: ['A010567', 'A010568', 'A010569'],
        });
        expect(related(selfEnd.result).map((r) => [r.aNumber, r.note])).toEqual([
          ['A010567', 'd=3'],
          ['A010568', undefined],
          ['A010569', undefined],
        ]);
      });

      it('expands exact span 200 and 6-to-7-digit crossover (A999999 .. A1000001)', async () => {
        const span200 = await expandPage('A000045', ['Cf. A100000 - A100200.'], {
          start: 0,
          expectedBatch: Array.from({ length: 10 }, (_, i) => aNum(100_000 + i)),
        });
        expect(structured(span200.result).totalCount).toBe(201);

        const crossover = await expandPage('A000045', ['Cf. A999999 .. A1000001.'], {
          expectedBatch: ['A999999', 'A1000000', 'A1000001'],
        });
        expect(related(crossover.result).map((r) => r.aNumber)).toEqual([
          'A999999',
          'A1000000',
          'A1000001',
        ]);
      });

      it('dedupes preserving first-seen lineIndex and separate-mention note in either order', async () => {
        // Explicit mention before range
        const before = await expandPage(
          'A000045',
          ['Cf. A020137 (earlier note).', 'Cf. A020136-A020139 (range end).'],
          { expectedBatch: ['A020137', 'A020136', 'A020138', 'A020139'] },
        );
        expect(related(before.result).map((r) => [r.aNumber, r.lineIndex, r.note])).toEqual([
          ['A020137', 0, 'earlier note'],
          ['A020136', 1, undefined],
          ['A020138', 1, undefined],
          ['A020139', 1, 'range end'],
        ]);

        // Explicit mention after range (preserves lineIndex 0, adopts note from line 1)
        const after = await expandPage(
          'A000045',
          ['Cf. A020136-A020139 (range end).', 'See A020137 (later note).'],
          { expectedBatch: ['A020136', 'A020137', 'A020138', 'A020139'] },
        );
        expect(related(after.result).map((r) => [r.aNumber, r.lineIndex, r.note])).toEqual([
          ['A020136', 0, undefined],
          ['A020137', 0, 'later note'],
          ['A020138', 0, undefined],
          ['A020139', 0, 'range end'],
        ]);
      });

      it('honors both sides of the arg guard and dash guard', async () => {
        // Arg guard: no-space (n)/(k)/(m,n) blocks on either endpoint; (=), space, word char, other letter expand
        const argBlocked = await expandPage(
          'A000045',
          [
            'Cf. A100001(n) to A100004, A100010 to A100013(n+1), A100020(k) - A100023, A100030 .. A100033(m,n).',
          ],
          {
            expectedBatch: [
              'A100001',
              'A100004',
              'A100010',
              'A100013',
              'A100020',
              'A100023',
              'A100030',
              'A100033',
            ],
          },
        );
        expect(related(argBlocked.result).map((r) => r.aNumber)).toEqual([
          'A100001',
          'A100004',
          'A100010',
          'A100013',
          'A100020',
          'A100023',
          'A100030',
          'A100033',
        ]);

        const argAllowed = await expandPage(
          'A000045',
          ['Cf. A100001(n=1) to A100003(n=3), A100010 (n) - A100012, A100020(name) .. A100022.'],
          {
            expectedBatch: [
              'A100001',
              'A100002',
              'A100003',
              'A100010',
              'A100011',
              'A100012',
              'A100020',
              'A100021',
              'A100022',
            ],
          },
        );
        expect(related(argAllowed.result).map((r) => r.aNumber)).toEqual([
          'A100001',
          'A100002',
          'A100003',
          'A100010',
          'A100011',
          'A100012',
          'A100020',
          'A100021',
          'A100022',
        ]);

        // Dash guard applies only to dashes, not to .. or word joiners; trailing note + author dash still expands
        const dashOtherSide = await expandPage(
          'A000045',
          [
            'A100001 .. A100003 = family; (A100010 - A100012); A100020 (a) - A100022 (c) - _Author_, 2026.',
          ],
          {
            expectedBatch: [
              'A100001',
              'A100002',
              'A100003',
              'A100010',
              'A100011',
              'A100012',
              'A100020',
              'A100021',
              'A100022',
            ],
          },
        );
        expect(related(dashOtherSide.result).map((r) => r.aNumber)).toEqual([
          'A100001',
          'A100002',
          'A100003',
          'A100010',
          'A100011',
          'A100012',
          'A100020',
          'A100021',
          'A100022',
        ]);
      });

      it('describes range expansion in the tool description and totalCount enrichment', () => {
        expect(oeisGetCrossRefs.description).toMatch(/range/i);
        expect(oeisGetCrossRefs.description).toContain('200');
        expect(oeisGetCrossRefs.enrichment?.totalCount?.description).toMatch(/range/i);
      });

      describe('outgoingRefs exhaustive boundaries, guards, dedupe, and combinations', () => {
        it('enforces exact span boundaries (1, 2, 200, 201), equal, and descending', () => {
          expect(outgoingRefs('A000045', ['Cf. A100000 - A100001.'])).toEqual([
            { aNumber: 'A100000', lineIndex: 0, fromRange: false },
            { aNumber: 'A100001', lineIndex: 0, fromRange: false },
          ]);

          expect(outgoingRefs('A000045', ['Cf. A100000 - A100002.'])).toEqual([
            { aNumber: 'A100000', lineIndex: 0, fromRange: false },
            { aNumber: 'A100001', lineIndex: 0, fromRange: true },
            { aNumber: 'A100002', lineIndex: 0, fromRange: false },
          ]);

          const span200 = outgoingRefs('A000045', ['Cf. A100000 - A100200.']);
          expect(span200).toHaveLength(201);
          expect(span200[0]).toEqual({ aNumber: 'A100000', lineIndex: 0, fromRange: false });
          expect(span200[1]).toEqual({ aNumber: 'A100001', lineIndex: 0, fromRange: true });
          expect(span200[199]).toEqual({ aNumber: 'A100199', lineIndex: 0, fromRange: true });
          expect(span200[200]).toEqual({ aNumber: 'A100200', lineIndex: 0, fromRange: false });

          const span201 = outgoingRefs('A000045', ['Cf. A100000 - A100201.']);
          expect(span201).toEqual([
            { aNumber: 'A100000', lineIndex: 0, fromRange: false },
            { aNumber: 'A100201', lineIndex: 0, fromRange: false },
          ]);

          expect(outgoingRefs('A000045', ['Cf. A100005 .. A100005.'])).toEqual([
            { aNumber: 'A100005', lineIndex: 0, fromRange: false },
          ]);
          expect(outgoingRefs('A000045', ['Cf. A100005 .. A100001.'])).toEqual([
            { aNumber: 'A100005', lineIndex: 0, fromRange: false },
            { aNumber: 'A100001', lineIndex: 0, fromRange: false },
          ]);
        });

        it('handles 6-to-7-digit crossover including self at A1000000', () => {
          expect(
            outgoingRefs('A000045', ['Cf. A999998 - A1000002.']).map((r) => r.aNumber),
          ).toEqual(['A999998', 'A999999', 'A1000000', 'A1000001', 'A1000002']);

          expect(
            outgoingRefs('A1000000', ['Cf. A999999 .. A1000001.']).map((r) => r.aNumber),
          ).toEqual(['A999999', 'A1000001']);
        });

        it('blocks dash expansion across -, en-dash, and em-dash for every arithmetic operator before or after', () => {
          const ops = ['=', '+', '-', '*', '/', '^', '<', '>'];
          const dashes = ['-', '\u2013', '\u2014'];
          for (const dash of dashes) {
            for (const op of ops) {
              // Operator immediately or space-separated before first end
              expect(
                outgoingRefs('A000045', [`x${op}A100001 ${dash} A100004`]).map((r) => r.aNumber),
                `before tight ${op} ${dash}`,
              ).toEqual(['A100001', 'A100004']);
              expect(
                outgoingRefs('A000045', [`x ${op} A100001 ${dash} A100004`]).map((r) => r.aNumber),
                `before spaced ${op} ${dash}`,
              ).toEqual(['A100001', 'A100004']);
              // Operator immediately or space-separated after second end
              expect(
                outgoingRefs('A000045', [`A100001 ${dash} A100004${op}1`]).map((r) => r.aNumber),
                `after tight ${op} ${dash}`,
              ).toEqual(['A100001', 'A100004']);
              expect(
                outgoingRefs('A000045', [`A100001 ${dash} A100004 ${op} 1`]).map((r) => r.aNumber),
                `after spaced ${op} ${dash}`,
              ).toEqual(['A100001', 'A100004']);
            }
            // Non-operator boundaries still expand (start/end of line, parens, comma, period)
            expect(
              outgoingRefs('A000045', [`A100001${dash}A100003`]).map((r) => r.aNumber),
              `bare ${dash}`,
            ).toEqual(['A100001', 'A100002', 'A100003']);
          }
          // Non-dash joiners are NOT blocked by adjacent operators
          for (const joiner of [' .. ', ' ... ', ', ..., ', ' to ', ' through ', ' thru ']) {
            expect(
              outgoingRefs('A000045', [`2*A100001${joiner}A100003 = x`]).map((r) => r.aNumber),
              `non-dash ${joiner}`,
            ).toEqual(['A100001', 'A100002', 'A100003']);
          }
        });

        it('applies the arg guard on either endpoint (self included) and allows non-arg parens', () => {
          // Guarded forms (first only, second only, self endpoint)
          for (const line of [
            'A100001(n) to A100004',
            'A100001(n-1) - A100004',
            'A100001(k) .. A100004',
            'A100001(m,n) through A100004',
            'A100001 to A100004(n)',
            'A100001 - A100004(k+1)',
            'A100001 thru A100004(m)',
          ]) {
            expect(
              outgoingRefs('A000045', [line]).map((r) => r.aNumber),
              line,
            ).toEqual(['A100001', 'A100004']);
          }
          // Self as guarded start endpoint must still block expansion
          expect(outgoingRefs('A100001', ['A100001(n) to A100004']).map((r) => r.aNumber)).toEqual([
            'A100004',
          ]);

          // Allowed forms on the other side of the guard
          for (const line of [
            'A100001(d=3) - A100003(d=5)',
            'A100001(n=1) to A100003(n=3)',
            'A100001(n (a=1)) to A100003',
            'A100001 (n) to A100003',
            'A100001(name) to A100003',
            'A100001(mod 2) - A100003',
            'A100001(k2) .. A100003',
            'A100001(n_1) .. A100003',
            'A100001(x) to A100003',
            'A100001() to A100003',
          ]) {
            expect(
              outgoingRefs('A000045', [line]).map((r) => r.aNumber),
              line,
            ).toEqual(['A100001', 'A100002', 'A100003']);
          }
        });

        it('handles chained, overlapping, repeated, nested-paren, unclosed-paren, tab, and newline combinations', () => {
          // Chained ranges on one line
          expect(
            outgoingRefs('A000045', ['Cf. A100001 - A100003, A100005 to A100007.']).map(
              (r) => r.aNumber,
            ),
          ).toEqual(['A100001', 'A100002', 'A100003', 'A100005', 'A100006', 'A100007']);

          // Overlapping ranges with note on interior turned endpoint
          expect(
            outgoingRefs('A000045', ['Cf. A100001 - A100004, A100003 (mid) - A100006.']),
          ).toEqual([
            { aNumber: 'A100001', lineIndex: 0, fromRange: false },
            { aNumber: 'A100002', lineIndex: 0, fromRange: true },
            { aNumber: 'A100003', lineIndex: 0, note: 'mid', fromRange: false },
            { aNumber: 'A100004', lineIndex: 0, fromRange: false },
            { aNumber: 'A100005', lineIndex: 0, fromRange: true },
            { aNumber: 'A100006', lineIndex: 0, fromRange: false },
          ]);

          // Repeated identical ranges across lines keep first-seen lineIndex
          expect(
            outgoingRefs('A000045', ['Cf. A100001 - A100003.', 'See A100001 - A100003.']),
          ).toEqual([
            { aNumber: 'A100001', lineIndex: 0, fromRange: false },
            { aNumber: 'A100002', lineIndex: 0, fromRange: true },
            { aNumber: 'A100003', lineIndex: 0, fromRange: false },
          ]);

          // Same-line dedupe in both orders (explicit before vs after range)
          expect(
            outgoingRefs('A000045', ['Cf. A100002 (before), A100001 - A100003 (end).']),
          ).toEqual([
            { aNumber: 'A100002', lineIndex: 0, note: 'before', fromRange: false },
            { aNumber: 'A100001', lineIndex: 0, fromRange: false },
            { aNumber: 'A100003', lineIndex: 0, note: 'end', fromRange: false },
          ]);
          expect(
            outgoingRefs('A000045', ['Cf. A100001 - A100003 (end), A100002 (after).']),
          ).toEqual([
            { aNumber: 'A100001', lineIndex: 0, fromRange: false },
            { aNumber: 'A100002', lineIndex: 0, note: 'after', fromRange: false },
            { aNumber: 'A100003', lineIndex: 0, note: 'end', fromRange: false },
          ]);

          // Nested balanced paren before joiner expands; unclosed paren before joiner does not
          expect(outgoingRefs('A000045', ['Cf. A100001 (d=3 (even)) - A100003 (d=5).'])).toEqual([
            { aNumber: 'A100001', lineIndex: 0, note: 'd=3 (even)', fromRange: false },
            { aNumber: 'A100002', lineIndex: 0, fromRange: true },
            { aNumber: 'A100003', lineIndex: 0, note: 'd=5', fromRange: false },
          ]);
          expect(outgoingRefs('A000045', ['Cf. A100001 (unclosed - A100003.'])).toEqual([
            { aNumber: 'A100001', lineIndex: 0, fromRange: false },
            { aNumber: 'A100003', lineIndex: 0, fromRange: false },
          ]);

          // Horizontal tabs separate word joiners; newlines do not join across lines
          expect(outgoingRefs('A000045', ['A100001\tto\tA100003']).map((r) => r.aNumber)).toEqual([
            'A100001',
            'A100002',
            'A100003',
          ]);
          expect(outgoingRefs('A000045', ['A100001\nto\nA100003']).map((r) => r.aNumber)).toEqual([
            'A100001',
            'A100003',
          ]);
          expect(outgoingRefs('A000045', ['A100001\n- A100003']).map((r) => r.aNumber)).toEqual([
            'A100001',
            'A100003',
          ]);
        });

        it('matches live captured A001567 dedupe and A002865 / A000930 / A026741 ranges', () => {
          // A001567: A020137 on line 0 is deduped when A020136-A020228 expands on line 2 (total 105)
          const a001567 = outgoingRefs('A001567', [
            'Cf. A002997, A005382, A020137, A052155, A083737, A084653, A153508.',
            'Cf. A001220 = Wieferich primes p: p^2 divides 2^(p-1) - 1.',
            'Cf. A005935, A005936, A005937, A005938, A005939, A020136-A020228 (pseudoprimes to bases 3 through 100).',
          ]);
          expect(a001567).toHaveLength(105);
          expect(a001567[2]).toEqual({ aNumber: 'A020137', lineIndex: 0, fromRange: false });
          expect(a001567.at(-1)).toEqual({
            aNumber: 'A020228',
            lineIndex: 2,
            note: 'pseudoprimes to bases 3 through 100',
            fromRange: false,
          });

          // A002865 line 10: A185325 - A185329 (m = 5 through 9)
          expect(
            outgoingRefs('A002865', [
              'Number of partitions of n into parts >= m: A008483 (m = 3), A008484 (m = 4), A185325 - A185329 (m = 5 through 9).',
            ]).map((r) => [r.aNumber, r.note]),
          ).toEqual([
            ['A008483', 'm = 3'],
            ['A008484', 'm = 4'],
            ['A185325', undefined],
            ['A185326', undefined],
            ['A185327', undefined],
            ['A185328', undefined],
            ['A185329', 'm = 5 through 9'],
          ]);

          // A000930 line 0: A017898 - A017904
          expect(
            outgoingRefs('A000930', [
              'For Lamé sequences of orders 1 through 9 see A000045, this sequence, and A017898 - A017904.',
            ]).map((r) => r.aNumber),
          ).toEqual([
            'A000045',
            'A017898',
            'A017899',
            'A017900',
            'A017901',
            'A017902',
            'A017903',
            'A017904',
          ]);

          // A026741 line 1: two thru ranges
          expect(
            outgoingRefs('A026741', [
              'See also A106608 thru A106612 (k = 7 thru 11), A051724 (k = 12), A106614 thru A106621 (k = 13 thru 20).',
            ]).map((r) => r.aNumber),
          ).toEqual([
            'A106608',
            'A106609',
            'A106610',
            'A106611',
            'A106612',
            'A051724',
            'A106614',
            'A106615',
            'A106616',
            'A106617',
            'A106618',
            'A106619',
            'A106620',
            'A106621',
          ]);
        });
      });

      describe('linear-time adversarial inputs', () => {
        const MIB = 1024 * 1024;

        interface TimingCase {
          assertOutput: (refs: ReturnType<typeof outgoingRefs>, line: string) => void;
          build: (chars: number) => string;
          from: number;
          name: string;
        }

        /**
         * Measures `outgoingRefs` across a 64× size span, timing the baseline size beside each
         * larger size in every sample so host-load changes hit both equally, and checks exact
         * output at every size.
         */
        function expectLinearOutgoing(tc: TimingCase) {
          const REPEAT = 5;
          const SAMPLES = 3;
          const baseLine = tc.build(tc.from);
          tc.assertOutput(outgoingRefs('A000045', [baseLine]), baseLine);

          const ratios: number[] = [];
          for (let chars = tc.from * 2; chars <= tc.from * 64; chars *= 2) {
            const largeLine = tc.build(chars);
            tc.assertOutput(outgoingRefs('A000045', [largeLine]), largeLine);
            let bestBase = Number.POSITIVE_INFINITY;
            let bestLarge = Number.POSITIVE_INFINITY;
            for (let s = 0; s < SAMPLES; s++) {
              const baseMs = cpuMs(() => {
                for (let r = 0; r < REPEAT; r++) outgoingRefs('A000045', [baseLine]);
              });
              const largeMs = cpuMs(() => {
                for (let r = 0; r < REPEAT; r++) outgoingRefs('A000045', [largeLine]);
              });
              if (baseMs < bestBase) bestBase = baseMs;
              if (largeMs < bestLarge) bestLarge = largeMs;
            }
            expect(bestLarge, `${tc.name} at ${chars} chars`).toBeLessThan(1_000);
            ratios.push(bestLarge / Math.max(bestBase, 0.001));
          }
          expect(ratios.at(-1) ?? Number.NaN, `${tc.name} 64x ratio`).toBeLessThan(256);
        }

        const CASES: TimingCase[] = [
          {
            name: 'plain digit run (64x span to 320k)',
            from: 5_000,
            build: (chars) => '9'.repeat(chars),
            assertOutput: (refs) => expect(refs).toEqual([]),
          },
          {
            name: 'repeated unclosed parens after A-number',
            from: 1_000,
            build: (chars) => 'A000001 ('.repeat(Math.floor(chars / 9)),
            assertOutput: (refs) =>
              expect(refs).toEqual([{ aNumber: 'A000001', lineIndex: 0, fromRange: false }]),
          },
          {
            name: 'nested parens on repeated mentions',
            from: 1_000,
            build: (chars) => {
              const n = Math.floor(chars / 10);
              return `${'A000001 ('.repeat(n)}${')'.repeat(n)}`;
            },
            assertOutput: (refs, line) => {
              expect(refs).toHaveLength(1);
              expect(refs[0]).toEqual({
                aNumber: 'A000001',
                lineIndex: 0,
                note: line.slice(9, line.length - 1),
                fromRange: false,
              });
            },
          },
          {
            name: 'nested arg parens on repeated dash pairs',
            from: 1_000,
            build: (chars) => {
              const n = Math.floor(chars / 21);
              return `${'A000001 - A000003(n '.repeat(n)}${')'.repeat(n)}`;
            },
            assertOutput: (refs, line) => {
              expect(refs).toEqual([
                { aNumber: 'A000001', lineIndex: 0, fromRange: false },
                {
                  aNumber: 'A000003',
                  lineIndex: 0,
                  note: line.slice(18, line.length - 1).trim(),
                  fromRange: false,
                },
              ]);
            },
          },
          {
            name: 'long dash run between A-numbers',
            from: 1_000,
            build: (chars) => `A000001${'-'.repeat(chars)}A000003`,
            assertOutput: (refs) =>
              expect(refs).toEqual([
                { aNumber: 'A000001', lineIndex: 0, fromRange: false },
                { aNumber: 'A000003', lineIndex: 0, fromRange: false },
              ]),
          },
          {
            name: 'long dot run between A-numbers',
            from: 1_000,
            build: (chars) => `A000001${'.'.repeat(chars)}A000003`,
            assertOutput: (refs) =>
              expect(refs).toEqual([
                { aNumber: 'A000001', lineIndex: 0, fromRange: false },
                { aNumber: 'A000003', lineIndex: 0, fromRange: false },
              ]),
          },
          {
            name: 'repeated dash-separated mentions',
            from: 1_000,
            build: (chars) => 'A000001 - '.repeat(Math.floor(chars / 10)),
            assertOutput: (refs) =>
              expect(refs).toEqual([{ aNumber: 'A000001', lineIndex: 0, fromRange: false }]),
          },
          {
            name: 'repeated max-span ranges',
            from: 1_000,
            build: (chars) => 'A000001-A000201 '.repeat(Math.floor(chars / 16)),
            assertOutput: (refs) => {
              // 201 entries in A000001..A000201 minus self A000045
              expect(refs).toHaveLength(200);
              expect(refs[0]).toEqual({ aNumber: 'A000001', lineIndex: 0, fromRange: false });
              expect(refs[1]).toEqual({ aNumber: 'A000002', lineIndex: 0, fromRange: true });
              expect(refs[199]).toEqual({ aNumber: 'A000201', lineIndex: 0, fromRange: false });
              expect(refs.some((r) => r.aNumber === 'A000045')).toBe(false);
            },
          },
          {
            name: 'one long line before a line break',
            from: 1_000,
            build: (chars) => `${'A000001 - '.repeat(Math.floor(chars / 10))}\ny`,
            assertOutput: (refs) =>
              expect(refs).toEqual([{ aNumber: 'A000001', lineIndex: 0, fromRange: false }]),
          },
          {
            name: 'CRLF runs interleaved with spaces between A-numbers',
            from: 1_000,
            build: (chars) => `A000001${'  \r\n'.repeat(Math.floor(chars / 4))}A000003`,
            assertOutput: (refs) =>
              expect(refs).toEqual([
                { aNumber: 'A000001', lineIndex: 0, fromRange: false },
                { aNumber: 'A000003', lineIndex: 0, fromRange: false },
              ]),
          },
        ];

        it.each(CASES)('scales linearly over 64x span for $name', { timeout: 0 }, (tc) => {
          expectLinearOutgoing(tc);
        });

        it.each(CASES)(
          'finishes 1 MiB of $name under 1,000 ms CPU with exact output',
          { timeout: 0 },
          (tc) => {
            const line = tc.build(MIB);
            let refs: ReturnType<typeof outgoingRefs> = [];
            expect(cpuMs(() => (refs = outgoingRefs('A000045', [line])))).toBeLessThan(1_000);
            tc.assertOutput(refs, line);
          },
        );
      });
    });

    describe('unsafe hrefs', () => {
      const unsafeLinks = [
        '<a href="javascript:alert(1)">Evil</a>',
        '<a href="data:text/html,<script>alert(1)</script>">Data</a>',
        '<a href="JaVaScRiPt:alert(2)">Mixed</a>',
      ];

      it('never lets a javascript: or data: href in the record reach the output', async () => {
        const raw = recordWith({ link: unsafeLinks, xref: ['Cf. A000032, A001045.'] });
        const { result } = await crossRefs(
          { aNumber: 'A45' },
          record(raw),
          page(batchPage('A000032', 'A001045')),
        );
        const everything = JSON.stringify(structured(result)) + textOf(result);
        expect(everything).not.toMatch(/javascript:/i);
        expect(everything).not.toMatch(/data:text/i);
      });

      it('gives every row the canonical oeis.org URL, whatever hrefs the cross-reference line carries', async () => {
        const raw = withXref([
          'Cf. <a href="javascript:alert(1)">A000032</a>, <a href="data:text/html,x">A001045</a>.',
        ]);
        const { result } = await crossRefs(
          { aNumber: 'A45' },
          record(raw),
          page(batchPage('A000032', 'A001045')),
        );
        expect(related(result).map((row) => row.url)).toEqual([
          'https://oeis.org/A000032',
          'https://oeis.org/A001045',
        ]);
        for (const row of related(result)) {
          expect(JSON.stringify(row)).not.toMatch(/javascript:|data:/i);
        }
      });

      it('keeps a javascript: href in a cross-reference line out of lines and content[]', async () => {
        const raw = withXref([
          'Cf. <a href="javascript:alert(1)">A000032</a>, <a href=\'data:text/html,x\'>A001045</a>.',
        ]);
        const { result } = await crossRefs(
          { aNumber: 'A45' },
          record(raw),
          page(batchPage('A000032', 'A001045')),
        );
        expect(structured(result).lines).toEqual(['Cf. <a>A000032</a>, <a>A001045</a>.']);
        expect(related(result).map((row) => row.aNumber)).toEqual(['A000032', 'A001045']);
        expect(textOf(result)).not.toMatch(/javascript:|data:/i);
      });

      it('renders link, image, and HTML syntax in notes and lines as inert text, and keeps both verbatim in structuredContent', async () => {
        const line =
          'Cf. A000032 (see [here](https://attacker.example/n)), A001045 (<img src=x onerror=alert(7)>).';
        const { result } = await crossRefs(
          { aNumber: 'A45' },
          record(withXref([line])),
          page(batchPage('A000032', 'A001045')),
        );
        expect(related(result).map((row) => row.note)).toEqual([
          'see [here](https://attacker.example/n)',
          '<img src=x onerror=alert(7)>',
        ]);
        expect(structured(result).lines).toEqual([line]);
        const text = textOf(result);
        expect(text).toContain('**Note:** `see [here](https://attacker.example/n)`');
        expect(text).toContain('**Note:** `<img src=x onerror=alert(7)>`');
        expect(text).toContain(`Line 0:\n\`\`\`\n${line}\n\`\`\``);

        const { html } = render(text);
        expect(codeTexts(html)).toEqual(
          expect.arrayContaining([
            'see [here](https://attacker.example/n)',
            '<img src=x onerror=alert(7)>',
            `${line}\n`,
          ]),
        );
        expect(html).not.toContain('attacker.example/n"');
        expect(elements(html, 'img')).toEqual([]);
      });
    });

    describe('empty and past-the-end pages', () => {
      it('reports an entry that names no other A-number, without a batch request', async () => {
        const { calls, result } = await crossRefs(
          { aNumber: 'A45' },
          record(withXref(['Cf. A000045 (itself).', 'Nothing else here.'])),
        );
        expect(calls).toHaveLength(1);
        expect(related(result)).toEqual([]);
        expect(structured(result)).toMatchObject({
          lines: ['Cf. A000045 (itself).', 'Nothing else here.'],
          truncated: false,
          shown: 0,
          totalCount: 0,
        });
        expect(structured(result).notice).toBe(
          'This entry names no other A-numbers in its cross-reference lines; try direction incoming.',
        );
        expect(textOf(result)).toContain('No related sequences on this page.');
      });

      it('reports an entry with no cross-reference lines at all', async () => {
        const { calls, result } = await crossRefs(
          { aNumber: 'A388000' },
          record(recordWith({ number: 388000, xref: undefined })),
        );
        expect(calls).toHaveLength(1);
        expect(structured(result)).toMatchObject({ related: [], lines: [] });
        expect(structured(result).notice).toContain('names no other A-numbers');
        expect(textOf(result)).toContain('## Cross-reference lines');
        expect(textOf(result)).toContain('None.');
      });

      it('answers a start past the last A-number with the last page start and no batch request', async () => {
        const { calls, result } = await crossRefs(
          { aNumber: 'A45', start: 30 },
          record(withManyRefs(25)),
        );
        expect(calls).toHaveLength(1);
        expect(related(result)).toEqual([]);
        expect(structured(result)).toMatchObject({
          start: 30,
          truncated: false,
          shown: 0,
          totalCount: 25,
        });
        expect(structured(result)).not.toHaveProperty('nextStart');
        expect(structured(result).notice).toBe(
          'This entry names 25 other A-numbers; start 30 is past the last of them. Call again with start 20.',
        );
      });

      it('names start 0 as the last page when exactly one page of A-numbers exists', async () => {
        const { result } = await crossRefs({ aNumber: 'A45', start: 10 }, record(withManyRefs(10)));
        expect(structured(result).notice).toBe(
          'This entry names 10 other A-numbers; start 10 is past the last of them. Call again with start 0.',
        );
      });

      it('caps the suggested start at 100 for an entry with more than 110 A-numbers', async () => {
        const { result } = await crossRefs(
          { aNumber: 'A45', start: 100 },
          record(withManyRefs(100)),
        );
        expect(structured(result).notice).toContain('Call again with start 90.');
      });
    });

    describe('paging', () => {
      it('slices ten A-numbers per page, resolves only that slice, and offers nextStart', async () => {
        const { calls, result } = await crossRefs(
          { aNumber: 'A45' },
          record(withManyRefs(25)),
          page(batchOf(1, 10)),
        );
        expect(queryOf(calls[1]).get('q')).toBe(
          Array.from({ length: 10 }, (_, i) => `id:${aNum(100_001 + i)}`).join('|'),
        );
        expect(related(result)).toHaveLength(10);
        expect(structured(result)).toMatchObject({
          start: 0,
          nextStart: 10,
          truncated: true,
          shown: 10,
          cap: 10,
          totalCount: 25,
        });
        expect(structured(result).notice).toBe(
          'Showing 1-10 of 25; call again with start 10 for the next page.',
        );
        expect(structured(result).lines).toHaveLength(5);
      });

      it('walks the middle and last pages by start', async () => {
        const middle = await crossRefs(
          { aNumber: 'A45', start: 10 },
          record(withManyRefs(25)),
          page(batchOf(11, 10)),
        );
        expect(queryOf(middle.calls[1]).get('q')?.split('|')[0]).toBe(`id:${aNum(100_011)}`);
        expect(related(middle.result)[0]?.aNumber).toBe(aNum(100_011));
        expect(structured(middle.result)).toMatchObject({ start: 10, nextStart: 20 });
        expect(structured(middle.result).notice).toBe(
          'Showing 11-20 of 25; call again with start 20 for the next page.',
        );

        const last = await crossRefs(
          { aNumber: 'A45', start: 20 },
          record(withManyRefs(25)),
          page(batchOf(21, 5)),
        );
        expect(related(last.result)).toHaveLength(5);
        expect(structured(last.result)).toMatchObject({
          truncated: false,
          shown: 5,
          totalCount: 25,
        });
        expect(structured(last.result)).not.toHaveProperty('nextStart');
        expect(structured(last.result).notice).toBeUndefined();

        for (const { result } of [middle, last]) {
          for (const row of related(result)) {
            expect(row).toMatchObject({
              resolved: true,
              author: '_N. J. A. Sloane_, Apr 30 1991',
              modified: '2026-09-15T21:11:07-04:00',
              legacyIds: ['M0692', 'N0256'],
            });
          }
          expect(textOf(result).match(/\*\*Modified:\*\* /g)).toHaveLength(related(result).length);
        }
      });

      it('serves the record from the cache across pages', async () => {
        const { service, calls } = serviceOver(
          record(withManyRefs(25)),
          page(batchOf(1, 10)),
          page(batchOf(11, 10)),
        );
        holder.service = service;
        await runToolContract(oeisGetCrossRefs, { aNumber: 'A45' });
        await runToolContract(oeisGetCrossRefs, { aNumber: 'A45', start: 10 });
        expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
          '/A000045',
          '/search',
          '/search',
        ]);
      });

      it('stops at start 100 and says lines names the rest', async () => {
        const { result } = await crossRefs(
          { aNumber: 'A45', start: 100 },
          record(withManyRefs(120)),
          page(batchOf(101, 10)),
        );
        expect(related(result)).toHaveLength(10);
        expect(structured(result)).toMatchObject({
          start: 100,
          truncated: true,
          shown: 10,
          totalCount: 120,
        });
        expect(structured(result)).not.toHaveProperty('nextStart');
        expect(structured(result).notice).toBe(
          'Only the first 110 of 120 related A-numbers can be paged here; lines names the rest.',
        );
      });

      it('stops at start 100 and notes lines does not name range interiors when rows past 110 are range-expanded', async () => {
        const { result } = await crossRefs(
          { aNumber: 'A45', start: 100 },
          record(withXref(['Cf. A100001 - A100120.'])),
          page(batchOf(101, 10)),
        );
        expect(related(result)).toHaveLength(10);
        expect(structured(result)).toMatchObject({
          start: 100,
          truncated: true,
          shown: 10,
          totalCount: 120,
        });
        expect(structured(result)).not.toHaveProperty('nextStart');
        expect(structured(result).notice).toBe(
          'Only the first 110 of 120 related A-numbers can be paged here; lines shows the cross-reference lines verbatim but does not name range interiors individually.',
        );
        expect(textOf(result)).toContain('does not name range interiors individually');
      });

      it('keeps the plain >110 notice when ranges only fall within the first 110 rows or tail rows are also named directly', async () => {
        // Range in rows 0..9, then 110 directly named rows -> rows past 110 are all directly named.
        const directTail = Array.from({ length: 110 }, (_, i) => aNum(200_001 + i));
        const { result } = await crossRefs(
          { aNumber: 'A45', start: 100 },
          record(withXref(['Cf. A100001 - A100010.', `Cf. ${directTail.join(', ')}.`])),
          page(batchPage(...directTail.slice(90, 100))),
        );
        expect(structured(result)).toMatchObject({ totalCount: 120, shown: 10, truncated: true });
        expect(structured(result).notice).toBe(
          'Only the first 110 of 120 related A-numbers can be paged here; lines names the rest.',
        );

        // Range spans rows 0..119, but rows 110..119 are ALSO named directly on line 1 -> plain notice!
        const rementionedTail = Array.from({ length: 10 }, (_, i) => aNum(100_111 + i));
        const directAgain = await crossRefs(
          { aNumber: 'A45', start: 100 },
          record(withXref(['Cf. A100001 - A100120.', `See also ${rementionedTail.join(', ')}.`])),
          page(batchOf(101, 10)),
        );
        expect(structured(directAgain.result)).toMatchObject({
          totalCount: 120,
          shown: 10,
          truncated: true,
        });
        expect(structured(directAgain.result).notice).toBe(
          'Only the first 110 of 120 related A-numbers can be paged here; lines names the rest.',
        );
      });

      it('has no window notice when start 100 reaches the last A-number', async () => {
        const { result } = await crossRefs(
          { aNumber: 'A45', start: 100 },
          record(withManyRefs(105)),
          page(batchOf(101, 5)),
        );
        expect(structured(result)).toMatchObject({ truncated: false, shown: 5 });
        expect(structured(result).notice).toBeUndefined();
      });
    });

    describe('name lookup failures', () => {
      beforeEach(() => {
        vi.useFakeTimers();
      });
      afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
      });

      const NOTE_LINES = ['Cf. A000032 (Lucas), A001045.', 'Row sums of A011973.'];

      const degraded = async (batch: Parameters<typeof serviceOver>, start = 0) => {
        const { calls, service } = serviceOver(record(withXref(NOTE_LINES)), ...batch);
        holder.service = service;
        const result = await withBackoff(
          runToolContract(oeisGetCrossRefs, { aNumber: 'A45', start }),
        );
        return { calls, result };
      };

      const expectUnresolvedPage = (result: Result) => {
        expect(result.isError).toBeUndefined();
        expect(related(result)).toEqual([
          {
            aNumber: 'A000032',
            resolved: false,
            url: 'https://oeis.org/A000032',
            note: 'Lucas',
            lineIndex: 0,
          },
          { aNumber: 'A001045', resolved: false, url: 'https://oeis.org/A001045', lineIndex: 0 },
          { aNumber: 'A011973', resolved: false, url: 'https://oeis.org/A011973', lineIndex: 1 },
        ]);
        expect(structured(result)).toMatchObject({
          lines: NOTE_LINES,
          truncated: false,
          shown: 3,
          cap: 10,
          totalCount: 3,
        });
      };

      it('degrades a batch that keeps failing with 5xx to unresolved rows plus a notice', async () => {
        const { calls, result } = await degraded([res('oops', { status: 502 })]);
        expectUnresolvedPage(result);
        expect(calls).toHaveLength(4);
        expect(structured(result).notice).toBe(
          'Names and terms for these A-numbers could not be fetched (upstream_unavailable); call oeis_get_cross_refs again with the same start after about 10 seconds, or pass an A-number to oeis_get_sequence.',
        );
      });

      it('names a reason code, never the failure message, when the failure carries no reason', async () => {
        const { service } = serviceOver(record(withXref(NOTE_LINES)));
        holder.service = service;
        vi.spyOn(service, 'search').mockRejectedValueOnce(
          serviceUnavailable('<h1>Backend db01 down</h1>'),
        );
        const result = await runToolContract(oeisGetCrossRefs, { aNumber: 'A45' });
        expectUnresolvedPage(result);
        expect(structured(result).notice).toContain('could not be fetched (upstream_unavailable)');
        expect(JSON.stringify(result)).not.toContain('db01');
      });

      it('names the upstream reason when the failure carries one', async () => {
        const { result } = await degraded([res(htmlMaintenanceBody, { status: 200 })]);
        expectUnresolvedPage(result);
        expect(structured(result).notice).toContain('could not be fetched (upstream_unparseable)');
      });

      it('degrades an edge refusal with its reason', async () => {
        const { calls, result } = await degraded([res('<html>blocked</html>', { status: 403 })]);
        expectUnresolvedPage(result);
        expect(structured(result).notice).toContain('could not be fetched (upstream_refused)');
        expect(calls).toHaveLength(2);
      });

      it('degrades a network failure to unresolved rows', async () => {
        const { result } = await degraded([new TypeError('fetch failed')]);
        expectUnresolvedPage(result);
        expect(structured(result).notice).toContain('could not be fetched (upstream_unavailable)');
      });

      it('degrades a timeout to unresolved rows', async () => {
        const { service } = serviceOver(
          record(withXref(NOTE_LINES)),
          new DOMException('timed out', 'TimeoutError'),
        );
        holder.service = service;
        await service.getRecord('A000045', createMockContext());
        vi.spyOn(AbortSignal, 'timeout').mockImplementation(() =>
          AbortSignal.abort(new DOMException('timed out', 'TimeoutError')),
        );
        const result = await withBackoff(runToolContract(oeisGetCrossRefs, { aNumber: 'A45' }));
        expectUnresolvedPage(result);
        expect(structured(result).notice).toContain('could not be fetched (upstream_timeout)');
      });

      it('carries a 429 Retry-After into the notice, in whole seconds', async () => {
        const { calls, result } = await degraded([
          res('slow', { status: 429, headers: { 'retry-after': '45' } }),
        ]);
        expectUnresolvedPage(result);
        expect(structured(result).notice).toContain(
          'again with the same start after about 45 seconds',
        );
        expect(calls).toHaveLength(2);
      });

      it('falls back to ten seconds when a 429 names no usable Retry-After', async () => {
        const { result } = await degraded([
          res('slow', { status: 429, headers: { 'retry-after': '0' } }),
        ]);
        expectUnresolvedPage(result);
        expect(structured(result).notice).toContain('after about 10 seconds');
      });

      it('puts the failure notice before the paging notice on a degraded first page', async () => {
        const { service } = serviceOver(record(withManyRefs(25)), new TypeError('fetch failed'));
        holder.service = service;
        const result = await withBackoff(runToolContract(oeisGetCrossRefs, { aNumber: 'A45' }));
        expect(related(result)).toHaveLength(10);
        expect(related(result).every((row) => !row.resolved)).toBe(true);
        expect(structured(result)).toMatchObject({ truncated: true, nextStart: 10, shown: 10 });
        const notice = String(structured(result).notice);
        expect(notice.indexOf('could not be fetched')).toBeGreaterThanOrEqual(0);
        expect(notice.indexOf('could not be fetched')).toBeLessThan(
          notice.indexOf('Showing 1-10 of 25'),
        );
      });

      it('rethrows a failure that is not a rate limit, outage, or timeout', async () => {
        const { calls, result } = await degraded([res(signInRefusalBody, { status: 403 })]);
        expect(result.isError).toBe(true);
        expect(errorOf(result)).toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'result_window_exceeded' },
        });
        expect(calls).toHaveLength(2);
      });

      it('rethrows an error that is not an McpError', async () => {
        const { service } = serviceOver(record(withXref(NOTE_LINES)));
        holder.service = service;
        vi.spyOn(service, 'search').mockRejectedValueOnce(new Error('boom'));
        const result = await runToolContract(oeisGetCrossRefs, { aNumber: 'A45' });
        expect(result.isError).toBe(true);
        expect(errorOf(result).code).toBe(JsonRpcErrorCode.InternalError);
      });

      it('rethrows a classified failure from an unlisted code', async () => {
        const { service } = serviceOver(record(withXref(NOTE_LINES)));
        holder.service = service;
        vi.spyOn(service, 'search').mockRejectedValueOnce(
          Object.assign(serviceUnavailable('x'), { code: JsonRpcErrorCode.Forbidden }),
        );
        const result = await runToolContract(oeisGetCrossRefs, { aNumber: 'A45' });
        expect(result.isError).toBe(true);
        expect(errorOf(result).code).toBe(JsonRpcErrorCode.Forbidden);
      });

      it('rethrows a cancellation instead of degrading to unresolved rows', async () => {
        const controller = new AbortController();
        const { service } = serviceOver(record(withXref(NOTE_LINES)), async () => {
          controller.abort();
          throw new TypeError('fetch failed');
        });
        holder.service = service;
        const result = await runToolContract(
          oeisGetCrossRefs,
          { aNumber: 'A45' },
          { context: { signal: controller.signal } },
        );
        expect(result.isError).toBe(true);
        expect(errorOf(result).code).toBe(JsonRpcErrorCode.RequestCancelled);
      });

      it('rethrows a cancellation that surfaces as a classified 5xx', async () => {
        const controller = new AbortController();
        const { service } = serviceOver(record(withXref(NOTE_LINES)), async () => {
          controller.abort();
          return new Response('oops', { status: 503 });
        });
        holder.service = service;
        const result = await runToolContract(
          oeisGetCrossRefs,
          { aNumber: 'A45' },
          { context: { signal: controller.signal } },
        );
        expect(result.isError).toBe(true);
        expect(errorOf(result).code).toBe(JsonRpcErrorCode.RequestCancelled);
      });
    });

    describe('record failures', () => {
      it('answers sequence_not_found when the record is 404', async () => {
        const { calls, result } = await crossRefs({ aNumber: 'A999999' }, missing());
        expect(result.isError).toBe(true);
        expect(errorOf(result)).toMatchObject({
          code: JsonRpcErrorCode.NotFound,
          data: {
            reason: 'sequence_not_found',
            aNumber: 'A999999',
            recovery: { hint: expect.stringContaining('oeis_search_sequences') },
          },
        });
        expect(textOf(result)).toContain('reason sequence_not_found');
        expect(calls).toHaveLength(1);
      });

      it('fails the call on a record 429 with retryAfter, without a batch request', async () => {
        const { calls, result } = await crossRefs(
          { aNumber: 'A45' },
          res('slow', { status: 429, headers: { 'retry-after': '120' } }),
        );
        expect(errorOf(result)).toMatchObject({
          code: JsonRpcErrorCode.RateLimited,
          data: { retryAfter: 120 },
        });
        expect(calls).toHaveLength(1);
      });

      it('fails the call on a record edge 403', async () => {
        const { result } = await crossRefs(
          { aNumber: 'A45' },
          res('<html>blocked</html>', { status: 403 }),
        );
        expect(errorOf(result)).toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: { reason: 'upstream_refused', retryable: false },
        });
      });

      it('fails the call on a record that is missing required fields, once', async () => {
        const { calls, result } = await crossRefs(
          { aNumber: 'A45' },
          res(JSON.stringify({ number: 45 }), { status: 200 }),
        );
        expect(errorOf(result)).toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: { reason: 'upstream_unparseable', retryable: false },
        });
        expect(calls).toHaveLength(1);
      });

      describe('retried classes', () => {
        beforeEach(() => {
          vi.useFakeTimers();
        });
        afterEach(() => {
          vi.useRealTimers();
        });

        it('retries a record 5xx and then fails with the attempt count', async () => {
          const { service, calls } = serviceOver(res('oops', { status: 502 }));
          holder.service = service;
          const result = await withBackoff(runToolContract(oeisGetCrossRefs, { aNumber: 'A45' }));
          expect(errorOf(result)).toMatchObject({
            code: JsonRpcErrorCode.ServiceUnavailable,
            data: { retryAttempts: 3 },
          });
          expect(calls).toHaveLength(3);
        });

        it('reports an HTML maintenance page in place of the record as upstream_unparseable', async () => {
          const { service } = serviceOver(res(htmlMaintenanceBody, { status: 200 }));
          holder.service = service;
          const result = await withBackoff(runToolContract(oeisGetCrossRefs, { aNumber: 'A45' }));
          expect(errorOf(result)).toMatchObject({
            code: JsonRpcErrorCode.ServiceUnavailable,
            data: { reason: 'upstream_unparseable', retryAttempts: 3 },
          });
        });

        it('reports a malformed JSON record as upstream_unparseable', async () => {
          const { service } = serviceOver(res('{"number": 45,', { status: 200 }));
          holder.service = service;
          const result = await withBackoff(runToolContract(oeisGetCrossRefs, { aNumber: 'A45' }));
          expect(errorOf(result).data).toMatchObject({ reason: 'upstream_unparseable' });
        });

        it('maps a network failure on the record to "oeis.org is unreachable"', async () => {
          const { service } = serviceOver(new TypeError('fetch failed'));
          holder.service = service;
          const result = await withBackoff(runToolContract(oeisGetCrossRefs, { aNumber: 'A45' }));
          expect(errorOf(result).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
          expect(errorOf(result).message).toContain('oeis.org is unreachable.');
        });
      });
    });
  });

  describe('incoming', () => {
    const incoming = (input: Record<string, unknown> = {}) => ({
      aNumber: 'A45',
      direction: 'incoming',
      ...input,
    });
    const mentionsPage = (options: { count: number; firstRow?: number; total: number }) =>
      syntheticSearchPage({ ...options, query: 'a000045 -id:a000045' });

    it('searches for the A-number minus the entry itself, with no record fetch', async () => {
      const { calls, result } = await crossRefs(
        incoming(),
        page(mentionsPage({ count: 3, total: 3 })),
      );
      expect(result.isError).toBeUndefined();
      expect(calls).toHaveLength(1);
      expect(new URL(calls[0]?.url ?? '').pathname).toBe('/search');
      expect(queryOf(calls[0]).get('q')).toBe('A000045 -id:A000045');
      expect(queryOf(calls[0]).get('fmt')).toBe('text');
      expect(queryOf(calls[0]).has('start')).toBe(false);
    });

    it('lists the mentioning entries in relevance order as resolved rows without outgoing-only fields', async () => {
      const { result } = await crossRefs(incoming(), page(mentionsPage({ count: 3, total: 3 })));
      expect(structured(result)).toMatchObject({
        aNumber: 'A000045',
        direction: 'incoming',
        start: 0,
        truncated: false,
        shown: 3,
        cap: 10,
        totalCount: 3,
        effectiveQuery: 'a000045 -id:a000045',
      });
      expect(structured(result)).not.toHaveProperty('lines');
      expect(structured(result)).not.toHaveProperty('nextStart');
      expect(related(result).map((row) => row.aNumber)).toEqual(['A100000', 'A100001', 'A100002']);
      for (const row of related(result)) {
        expect(row).toMatchObject({ resolved: true, url: `https://oeis.org/${row.aNumber}` });
        expect(row).not.toHaveProperty('note');
        expect(row).not.toHaveProperty('lineIndex');
      }
      expect(structured(result).notice).toBeUndefined();
    });

    it('carries author, modified, and legacyIds on every mentioning entry, on both surfaces', async () => {
      const body = searchPageText({
        query: 'a000108 -id:a000108',
        status: 'Showing 1-3 of 3',
        records: [
          capturedSearchRecords.A068875,
          capturedSearchRecords.A005700,
          capturedSearchRecords.A397217,
        ],
      });
      const { result } = await crossRefs({ aNumber: 'A108', direction: 'incoming' }, page(body));
      expect(result.isError).toBeUndefined();
      const [winter, legacy, reserved] = related(result);
      expect(winter).toMatchObject({
        aNumber: 'A068875',
        resolved: true,
        author: '_N. J. A. Sloane_, Jun 06 2002',
        modified: '2026-01-15T13:24:20-05:00',
      });
      expect(winter).not.toHaveProperty('legacyIds');
      expect(legacy).toMatchObject({
        aNumber: 'A005700',
        author: '_N. J. A. Sloane_',
        modified: '2026-07-30T18:33:54-04:00',
        legacyIds: ['M2975'],
      });
      expect(reserved).toMatchObject({ aNumber: 'A397217', modified: '2026-09-29T20:19:41-04:00' });
      expect(reserved).not.toHaveProperty('author');

      const [first, second, third] = textOf(result).split('\n\n## ').slice(1);
      expect(first).toContain(
        '**Author:** `_N. J. A. Sloane_, Jun 06 2002`\n**Modified:** 2026-01-15T13:24:20-05:00\n**URL:** https://oeis.org/A068875',
      );
      expect(second).toContain(
        '**Author:** `_N. J. A. Sloane_`\n**Legacy IDs:** M2975\n**Modified:** 2026-07-30T18:33:54-04:00',
      );
      expect(third).toContain('**Modified:** 2026-09-29T20:19:41-04:00');
      expect(third).not.toContain('**Author:**');
    });

    it('pages by start and offers nextStart within the window', async () => {
      const { calls, result } = await crossRefs(
        incoming({ start: 30 }),
        page(mentionsPage({ count: 10, firstRow: 31, total: 6161 })),
      );
      expect(queryOf(calls[0]).get('start')).toBe('30');
      expect(structured(result)).toMatchObject({
        start: 30,
        nextStart: 40,
        truncated: true,
        shown: 10,
        totalCount: 6161,
      });
      expect(structured(result).notice).toBe(
        'Showing 31-40 of 6161; call again with start 40 for the next page.',
      );
    });

    it('stops at start 100 and names the 110-entry window', async () => {
      const { result } = await crossRefs(
        incoming({ start: 100 }),
        page(mentionsPage({ count: 10, firstRow: 101, total: 6161 })),
      );
      expect(structured(result)).toMatchObject({ start: 100, truncated: true, shown: 10 });
      expect(structured(result)).not.toHaveProperty('nextStart');
      expect(structured(result).notice).toBe(
        'OEIS lists only the first 110 of 6161 entries that mention A000045 without an account; narrow with oeis_search_sequences, e.g. "A000045 keyword:core".',
      );
    });

    it('reports no mention at any start for an existing entry, after verifying the record (2 requests)', async () => {
      const none = await crossRefs(incoming(), page(noResultsSearchPage), record());
      expect(none.calls).toHaveLength(2);
      expect(related(none.result)).toEqual([]);
      expect(structured(none.result)).toMatchObject({ truncated: false, shown: 0, totalCount: 0 });
      expect(structured(none.result).notice).toBe('No other OEIS entry mentions this A-number.');
      const later = await crossRefs(incoming({ start: 20 }), page(noResultsSearchPage), record());
      expect(later.calls).toHaveLength(2);
      expect(structured(later.result)).toMatchObject({ start: 20, shown: 0 });
      expect(structured(later.result).notice).toBe('No other OEIS entry mentions this A-number.');
    });

    it('fails with sequence_not_found on an uncached nonexistent A-number after checking the record (2 requests)', async () => {
      const { calls, result } = await crossRefs(
        { aNumber: 'A999999', direction: 'incoming' },
        page(searchPageText({ query: 'a999999 -id:a999999', status: 'No results.' })),
        missing(),
      );
      expect(result.isError).toBe(true);
      expect(errorOf(result)).toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'sequence_not_found', aNumber: 'A999999' },
      });
      expect(textOf(result)).toContain('reason sequence_not_found');
      expect(calls).toHaveLength(2);
      expect(new URL(calls[0]?.url ?? '').pathname).toBe('/search');
      expect(new URL(calls[1]?.url ?? '').pathname).toBe('/A999999');
    });

    it('uses a cached 404 or cached fresh record on incoming No results. with 0 extra record requests', async () => {
      // Cached 404: 1 record fetch to prime, then 1 search fetch, 0 extra record fetches.
      const miss = serviceOver(
        missing(),
        page(searchPageText({ query: 'a999999 -id:a999999', status: 'No results.' })),
      );
      holder.service = miss.service;
      await miss.service.getRecord('A999999', createMockContext());
      expect(miss.calls).toHaveLength(1);
      const notFoundRes = await runToolContract(oeisGetCrossRefs, {
        aNumber: 'A999999',
        direction: 'incoming',
      });
      expect(notFoundRes.isError).toBe(true);
      expect(errorOf(notFoundRes)).toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'sequence_not_found', aNumber: 'A999999' },
      });
      expect(miss.calls).toHaveLength(2);

      // Cached fresh record: 1 record fetch to prime, then 1 search fetch, 0 extra record fetches.
      const hit = serviceOver(record(), page(noResultsSearchPage));
      holder.service = hit.service;
      await hit.service.getRecord('A000045', createMockContext());
      expect(hit.calls).toHaveLength(1);
      const emptyRes = await runToolContract(oeisGetCrossRefs, incoming() as never);
      expect(emptyRes.isError).toBeUndefined();
      expect(structured(emptyRes).notice).toBe('No other OEIS entry mentions this A-number.');
      expect(hit.calls).toHaveLength(2);
    });

    it('treats an uncached reserved or recycled entry with incoming No results. as an empty page, not sequence_not_found', async () => {
      for (const keyword of ['allocated', 'recycled']) {
        const { calls, result } = await crossRefs(
          { aNumber: 'A397217', direction: 'incoming' },
          page(searchPageText({ query: 'a397217 -id:a397217', status: 'No results.' })),
          record(recordWith({ keyword }, reservedRecordJson)),
        );
        expect(result.isError).toBeUndefined();
        expect(related(result)).toEqual([]);
        expect(structured(result).notice).toBe(
          'This A-number is reserved or recycled and has no published sequence yet. No other OEIS entry mentions this A-number.',
        );
        expect(calls).toHaveLength(2);
      }
    });

    it('shares the 50 s call deadline with the incoming No results. record check and sends nothing if exhausted', async () => {
      vi.useFakeTimers();
      try {
        const { calls, service } = serviceOver(async () => {
          vi.advanceTimersByTime(50_000);
          return new Response(noResultsSearchPage, { status: 200 });
        }, record());
        holder.service = service;
        const result = await runToolContract(oeisGetCrossRefs, incoming() as never);
        expect(result.isError).toBe(true);
        expect(errorOf(result)).toMatchObject({
          code: JsonRpcErrorCode.Timeout,
          data: { reason: 'retry_deadline_exceeded', deadlineMs: 0 },
        });
        expect(calls).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('propagates a mid-flight stalled Timeout on the incoming No results. record check', async () => {
      let elapsed = 0;
      const realNow = Date.now;
      vi.spyOn(Date, 'now').mockImplementation(() => realNow() + elapsed);
      try {
        const { calls, service } = serviceOver(
          async () => {
            elapsed = 49_950;
            return new Response(noResultsSearchPage, { status: 200 });
          },
          ({ init }) => hang(init.signal),
        );
        holder.service = service;
        const result = await runToolContract(oeisGetCrossRefs, incoming() as never);
        expect(result.isError).toBe(true);
        expect(errorOf(result)).toMatchObject({
          code: JsonRpcErrorCode.Timeout,
          data: { reason: 'retry_deadline_exceeded' },
        });
        expect(calls).toHaveLength(2);
      } finally {
        vi.restoreAllMocks();
      }
    });

    it('propagates non-404 getRecord failures on incoming No results. and hits the cached search page on retry', async () => {
      // upstream_rate_limited (429)
      {
        const { calls, service } = serviceOver(
          page(noResultsSearchPage),
          res('slow', { status: 429, headers: { 'retry-after': '120' } }),
          record(),
        );
        holder.service = service;
        const failed = await runToolContract(oeisGetCrossRefs, incoming() as never);
        expect(failed.isError).toBe(true);
        expect(errorOf(failed)).toMatchObject({
          code: JsonRpcErrorCode.RateLimited,
          data: { reason: 'upstream_rate_limited', retryAfter: 120 },
        });
        expect(calls).toHaveLength(2);
        // Retry hits the 1 h cached search page and makes only the getRecord call.
        const retried = await runToolContract(oeisGetCrossRefs, incoming() as never);
        expect(retried.isError).toBeUndefined();
        expect(structured(retried).notice).toBe('No other OEIS entry mentions this A-number.');
        expect(calls).toHaveLength(3);
        expect(new URL(calls[2]?.url ?? '').pathname).toBe('/A000045');
      }

      // 5xx ServiceUnavailable
      vi.useFakeTimers();
      try {
        const { calls, service } = serviceOver(
          page(noResultsSearchPage),
          res('oops', { status: 502 }),
        );
        holder.service = service;
        const failed = await withBackoff(runToolContract(oeisGetCrossRefs, incoming() as never));
        expect(failed.isError).toBe(true);
        expect(errorOf(failed)).toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: { retryAttempts: 3 },
        });
        expect(calls).toHaveLength(4);
      } finally {
        vi.useRealTimers();
      }

      // caller abort → RequestCancelled
      {
        const controller = new AbortController();
        const { service } = serviceOver(page(noResultsSearchPage), async () => {
          controller.abort();
          throw new TypeError('fetch failed');
        });
        holder.service = service;
        const aborted = await runToolContract(oeisGetCrossRefs, incoming() as never, {
          context: { signal: controller.signal },
        });
        expect(aborted.isError).toBe(true);
        expect(errorOf(aborted).code).toBe(JsonRpcErrorCode.RequestCancelled);
      }

      // pacer_shed on the follow-up getRecord
      const pacer = createPacer({
        name: 'oeis-xref-incoming-shed-test',
        minStartGapMs: 10_000,
        maxConcurrent: 1,
      });
      try {
        const { calls, fetch } = scriptedFetch(page(noResultsSearchPage), record());
        holder.service = new OeisService({ fetch, pacer, queueMaxWaitMs: 1_000 });
        const shed = await runToolContract(oeisGetCrossRefs, incoming() as never);
        expect(shed.isError).toBe(true);
        expect(errorOf(shed)).toMatchObject({
          code: JsonRpcErrorCode.RateLimited,
          data: { reason: 'pacer_shed' },
        });
        expect(calls).toHaveLength(1);
      } finally {
        pacer.dispose();
      }
    });

    it('reports a too-many page with the narrowing example for this A-number and makes only 1 request', async () => {
      const { calls, result } = await crossRefs(incoming(), page(tooManySearchPage));
      expect(calls).toHaveLength(1);
      expect(related(result)).toEqual([]);
      expect(structured(result)).toMatchObject({ truncated: false, shown: 0, cap: 10 });
      expect(structured(result)).not.toHaveProperty('totalCount');
      expect(structured(result).notice).toBe(
        'OEIS reports too many entries mentioning A000045 to list; narrow with oeis_search_sequences, e.g. "A000045 keyword:core".',
      );
    });

    it.each([30, 100])(
      'labels a start of %i past the last entry as the last page OEIS served, from start 20',
      async (start) => {
        const { result } = await crossRefs(
          incoming({ start }),
          page(mentionsPage({ count: 6, firstRow: 21, total: 26 })),
        );
        expect(related(result)).toHaveLength(6);
        expect(structured(result)).toMatchObject({
          start: 20,
          truncated: false,
          shown: 6,
          totalCount: 26,
          notice: `Start ${start} is past the last of 26 entries; this is the last page, from start 20.`,
        });
        expect(structured(result)).not.toHaveProperty('nextStart');
        expect(textOf(result)).toContain('# Entries that mention A000045 (start 20)');
        expect(textOf(result)).toContain('## 21. A100000:');
        expect(textOf(result)).toContain('## 26. A100005:');
        expect(textOf(result)).not.toContain('## 31.');
      },
    );

    it('fails the call, never degrading, on a search 5xx or 429', async () => {
      const limited = await crossRefs(
        incoming(),
        res('slow', { status: 429, headers: { 'retry-after': '120' } }),
      );
      expect(errorOf(limited.result)).toMatchObject({
        code: JsonRpcErrorCode.RateLimited,
        data: { retryAfter: 120 },
      });
      vi.useFakeTimers();
      try {
        const { service, calls } = serviceOver(res('oops', { status: 502 }));
        holder.service = service;
        const result = await withBackoff(runToolContract(oeisGetCrossRefs, incoming() as never));
        expect(errorOf(result)).toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: { retryAttempts: 3 },
        });
        expect(calls).toHaveLength(3);
      } finally {
        vi.useRealTimers();
      }
    });

    it('turns the anonymous paging-cap 403 into result_window_exceeded', async () => {
      const { result } = await crossRefs(
        incoming({ start: 100 }),
        res(signInRefusalBody, { status: 403 }),
      );
      expect(errorOf(result)).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'result_window_exceeded' },
      });
    });

    it('reports an unknown status line as non-retryable upstream_unparseable', async () => {
      const { calls, result } = await crossRefs(
        incoming(),
        page(searchPageText({ query: 'a', status: 'Something new' })),
      );
      expect(errorOf(result)).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'upstream_unparseable', retryable: false },
      });
      expect(calls).toHaveLength(1);
    });
  });

  describe('required enrichment', () => {
    it('carries truncated, shown, and cap on the zero-result page (outgoing, no A-numbers)', async () => {
      const { result } = await crossRefs({ aNumber: 'A45' }, record(withXref([])));
      expect(result.isError).toBeUndefined();
      expect(structured(result)).toMatchObject({
        related: [],
        truncated: false,
        shown: 0,
        cap: 10,
        totalCount: 0,
      });
      expect(structured(result).notice).toEqual(expect.any(String));
      expect(textOf(result)).toContain('**truncated:** false');
      expect(textOf(result)).toContain('**shown:** 0');
      expect(textOf(result)).toContain('**cap:** 10');
    });

    it('carries them on the zero-result pages of a past-the-end start and an empty incoming search', async () => {
      const pastEnd = await crossRefs({ aNumber: 'A45', start: 50 }, record());
      expect(structured(pastEnd.result)).toMatchObject({ truncated: false, shown: 0, cap: 10 });
      const none = await crossRefs(
        { aNumber: 'A45', direction: 'incoming' },
        page(noResultsSearchPage),
        record(),
      );
      expect(structured(none.result)).toMatchObject({ truncated: false, shown: 0, cap: 10 });
    });

    it('carries them on an under-cap outgoing page, with totalCount and no effectiveQuery', async () => {
      const { result } = await crossRefs(
        { aNumber: 'A45' },
        record(),
        page(batchPage('A000032', 'A001045', 'A011973')),
      );
      expect(related(result)).toHaveLength(3);
      expect(structured(result)).toMatchObject({
        truncated: false,
        shown: 3,
        cap: 10,
        totalCount: 3,
      });
      expect(structured(result)).not.toHaveProperty('effectiveQuery');
    });

    it('carries them on an under-cap incoming page, with effectiveQuery', async () => {
      const { result } = await crossRefs(
        { aNumber: 'A45', direction: 'incoming' },
        page(syntheticSearchPage({ count: 4, total: 4, query: 'a000045 -id:a000045' })),
      );
      expect(structured(result)).toMatchObject({
        truncated: false,
        shown: 4,
        cap: 10,
        totalCount: 4,
        effectiveQuery: 'a000045 -id:a000045',
      });
    });

    it('carries them on a full page', async () => {
      const { result } = await crossRefs(
        { aNumber: 'A45' },
        record(withManyRefs(10)),
        page(batchOf(1, 10)),
      );
      expect(structured(result)).toMatchObject({
        truncated: false,
        shown: 10,
        cap: 10,
        totalCount: 10,
      });
    });

    it('renders the enrichment block in content[]', async () => {
      const { result } = await crossRefs(
        { aNumber: 'A45' },
        record(withManyRefs(25)),
        page(batchOf(1, 10)),
      );
      const text = textOf(result);
      expect(text).toContain('**truncated:** true');
      expect(text).toContain('**shown:** 10');
      expect(text).toContain('**cap:** 10');
      expect(text).toContain('**25 total**');
    });
  });

  describe('pacer_shed', () => {
    const withShedService = async (steps: ReturnType<typeof res>[], run: () => Promise<void>) => {
      const pacer = createPacer({
        name: 'oeis-xref-tool-test',
        minStartGapMs: 10_000,
        maxConcurrent: 1,
      });
      try {
        const { calls, fetch } = scriptedFetch(...steps);
        holder.service = new OeisService({ fetch, pacer, queueMaxWaitMs: 1_000 });
        await run();
        return calls;
      } finally {
        pacer.dispose();
      }
    };

    it('sheds a queued record fetch through the contract: RateLimited, retryable, with recovery', async () => {
      const calls = await withShedService([record(withXref([]))], async () => {
        const first = await runToolContract(oeisGetCrossRefs, { aNumber: 'A45' });
        expect(first.isError).toBeUndefined();
        const shed = await runToolContract(oeisGetCrossRefs, { aNumber: 'A108' });
        expect(shed.isError).toBe(true);
        expect(errorOf(shed)).toMatchObject({
          code: JsonRpcErrorCode.RateLimited,
          data: {
            reason: 'pacer_shed',
            retryAfter: expect.anything(),
            recovery: { hint: expect.stringContaining('oeis_get_cross_refs again') },
          },
        });
        expect(textOf(shed)).toContain('reason pacer_shed');
      });
      expect(calls).toHaveLength(1);
    });

    it('sheds a queued incoming search through the same contract', async () => {
      const hitPage = syntheticSearchPage({ count: 1, total: 1, query: 'a000045 -id:a000045' });
      const calls = await withShedService([page(hitPage)], async () => {
        const first = await runToolContract(oeisGetCrossRefs, {
          aNumber: 'A45',
          direction: 'incoming',
        });
        expect(first.isError).toBeUndefined();
        const shed = await runToolContract(oeisGetCrossRefs, {
          aNumber: 'A108',
          direction: 'incoming',
        });
        expect(errorOf(shed)).toMatchObject({
          code: JsonRpcErrorCode.RateLimited,
          data: { reason: 'pacer_shed' },
        });
      });
      expect(calls).toHaveLength(1);
    });

    it('degrades, rather than fails, when only the name batch is shed', async () => {
      await withShedService([record()], async () => {
        const result = await runToolContract(oeisGetCrossRefs, { aNumber: 'A45' });
        expect(result.isError).toBeUndefined();
        expect(related(result).map((row) => row.resolved)).toEqual([false, false, false]);
        expect(related(result).map((row) => row.aNumber)).toEqual([
          'A000032',
          'A001045',
          'A011973',
        ]);
        expect(structured(result).notice).toContain('could not be fetched (pacer_shed)');
        expect(structured(result).notice).toMatch(
          /again with the same start after about \d+ seconds/,
        );
        expect(structured(result)).toMatchObject({ truncated: false, shown: 3, totalCount: 3 });
      });
    });

    it('declares sequence_not_found, pacer_shed, and upstream_rate_limited', () => {
      expect(oeisGetCrossRefs.errors).toEqual([
        expect.objectContaining({
          reason: 'sequence_not_found',
          code: JsonRpcErrorCode.NotFound,
          when: 'No OEIS entry exists for the requested A-number.',
        }),
        expect.objectContaining({
          reason: 'pacer_shed',
          code: JsonRpcErrorCode.RateLimited,
          retryable: true,
          thrownBy: 'service',
        }),
        expect.objectContaining({
          reason: 'upstream_rate_limited',
          code: JsonRpcErrorCode.RateLimited,
          retryable: true,
          thrownBy: 'service',
          recovery: expect.stringContaining('oeis_get_cross_refs again'),
        }),
      ]);
    });
  });

  describe('format', () => {
    it('carries every row field and the cross-reference lines of an outgoing result', async () => {
      const { result } = await crossRefs(
        { aNumber: 'A45' },
        record(withXref(['Cf. A000032 (Lucas), A001045.', 'Row sums of A011973.'])),
        page(batchPage('A000032', 'A001045', 'A011973')),
      );
      const text = textOf(result);
      expect(text).toContain('# Sequences A000045 cross-references (start 0)');
      expect(text).toContain('**Direction:** outgoing');
      related(result).forEach((row, i) => {
        expect(text).toContain(`## ${i + 1}. ${row.aNumber}: \`${row.name}\``);
        expect(text).toContain('**Resolved:** yes');
        expect(text).toContain(`**Terms:** ${row.terms?.join(', ')}`);
        expect(text).toContain(`**Offset:** ${row.offset}`);
        expect(text).toContain(`**First term:** a(${row.firstIndex})`);
        expect(text).toContain(`**Keywords:** ${row.keywords?.join(', ')}`);
        expect(text).toContain(`**Author:** \`${row.author}\``);
        expect(text).toContain(`**Legacy IDs:** ${row.legacyIds?.join(', ')}`);
        expect(text).toContain(`**Modified:** ${row.modified}`);
        expect(text).toContain(`**URL:** ${row.url}`);
      });
      expect(text).toContain('**Note:** `Lucas`');
      expect(text).toContain('**Cross-reference line:** 0');
      expect(text).toContain('**Cross-reference line:** 1');
      expect(text).toContain('## Cross-reference lines');
      expect(text).toContain('Line 0:\n```\nCf. A000032 (Lucas), A001045.\n```');
      expect(text).toContain('Line 1:\n```\nRow sums of A011973.\n```');
    });

    it('renders contributor names, notes, authors, and lines verbatim and inert, as a markdown renderer shows them', async () => {
      const factorial =
        'Factorial numbers: n! = 1*2*3*4*...*n (order of symmetric group S_n, number of permutations of n letters).';
      const bell = 'Bell numbers: `1234, `2`134, `23`14 ``` [x](https://e.example) <img src=x>';
      const lines = [
        'Cf. A000142 (1*2*...*n), A000110 (`23`14 [ref]: https://e.example).',
        '# not a heading',
        '- not a list ~~x~~',
        '1. not a list',
      ];
      const { result } = await crossRefs(
        { aNumber: 'A45' },
        record(withXref(lines)),
        page(
          searchPageText({
            query: 'id:a000142|id:a000110',
            status: 'Showing 1-2 of 2',
            records: [summary('A000142', { name: factorial }), summary('A000110', { name: bell })],
          }),
        ),
      );
      const rows = related(result);
      const author = '_N. J. A. Sloane_, Apr 30 1991';
      expect(rows.map((row) => [row.name, row.note, row.author])).toEqual([
        [factorial, '1*2*...*n', author],
        [bell, '`23`14 [ref]: https://e.example', author],
      ]);
      const { html, text } = render(textOf(result));
      expect(headings(html)).toEqual([
        'h1 Sequences A000045 cross-references (start 0)',
        `h2 1. A000142: ${factorial}`,
        `h2 2. A000110: ${bell}`,
        'h2 Cross-reference lines',
      ]);
      for (const row of rows) expect(text).toContain(`Note: ${row.note}`);
      expect(text.split(`Author: ${author}`)).toHaveLength(rows.length + 1);
      for (const line of lines) expect(codeTexts(html)).toContain(`${line}\n`);
      for (const tag of ['em', 'del', 'img', 'li']) expect(elements(html, tag), tag).toEqual([]);
      expect(html).not.toMatch(/(?:href|src)="[^"]*e\.example/);
    });

    it('renders an incoming result with its heading and no cross-reference lines section', async () => {
      const { result } = await crossRefs(
        { aNumber: 'A45', direction: 'incoming', start: 20 },
        page(
          syntheticSearchPage({ count: 10, firstRow: 21, total: 60, query: 'a000045 -id:a000045' }),
        ),
      );
      const text = textOf(result);
      expect(text).toContain('# Entries that mention A000045 (start 20)');
      expect(text).toContain('**Direction:** incoming');
      expect(text).toContain('## 21. A100000: `Synthetic 0.`');
      expect(text).not.toContain('## Cross-reference lines');
      expect(text).not.toContain('**Cross-reference line:**');
      expect(text).toContain('**Next page:** call again with start 30.');
    });

    it('renders an unresolved row without a name and says it was not fetched', async () => {
      const { result } = await crossRefs(
        { aNumber: 'A45' },
        record(withXref(['Cf. A000032 (Lucas).'])),
        page(noResultsSearchPage),
      );
      const text = textOf(result);
      expect(text).toContain('## 1. A000032\n');
      expect(text).toContain('**Resolved:** no (name and terms not fetched)');
      expect(text).toContain('**Note:** `Lucas`');
      expect(text).not.toContain('**Terms:**');
      expect(text).not.toContain('**Offset:**');
      expect(text).toContain('**URL:** https://oeis.org/A000032');
    });

    it('prints the zero-result heading and the guidance from the enrichment block', async () => {
      const { result } = await crossRefs({ aNumber: 'A45' }, record(withXref([])));
      const text = textOf(result);
      expect(text).toContain('# Sequences A000045 cross-references (start 0)');
      expect(text).toContain('No related sequences on this page.');
      expect(text).toContain(String(structured(result).notice));
    });

    it('flattens CR/LF in every inline slot and fences a multi-line cross-reference line whole', () => {
      const blocks = oeisGetCrossRefs.format?.({
        aNumber: 'A000001',
        direction: 'outgoing',
        related: [
          {
            aNumber: 'A000002',
            resolved: true,
            name: 'a\nb\r\nc',
            terms: ['1', '2\n3'],
            offset: '0,1\n# x',
            firstIndex: 0,
            keywords: ['nonn\n## y', 'easy'],
            note: 'n1\n# n2',
            lineIndex: 0,
            url: 'https://oeis.org/A000002',
          },
        ],
        lines: ['Cf. A000002\n# not a heading\r\n- not a list'],
        start: 10,
      });
      const text = blocksText(blocks);
      expect(text).toContain('## 11. A000002: `a b c`');
      expect(text).toContain('**Note:** `n1 # n2`');
      expect(text).toContain('**Terms:** 1, 2 3');
      expect(text).toContain('**Offset:** 0,1 # x');
      expect(text).toContain('**Keywords:** nonn ## y, easy');
      expect(text).toContain('Line 0:\n```\nCf. A000002\n# not a heading\r\n- not a list\n```');
      const { html } = render(text);
      expect(headings(html)).toEqual([
        'h1 Sequences A000001 cross-references (start 10)',
        'h2 11. A000002: a b c',
        'h2 Cross-reference lines',
      ]);
      expect(elements(html, 'li')).toEqual([]);
    });

    it('renders empty terms and keywords as none, an empty lines list as None, and nextStart only when present', () => {
      const base = {
        aNumber: 'A000001',
        direction: 'outgoing' as const,
        related: [
          {
            aNumber: 'A000002',
            resolved: true,
            name: 'x',
            terms: [],
            keywords: [],
            url: 'https://oeis.org/A000002',
          },
        ],
        lines: [],
        start: 0,
      };
      const text = blocksText(oeisGetCrossRefs.format?.(base));
      expect(text).toContain('**Terms:** none listed');
      expect(text).toContain('**Keywords:** none');
      expect(text).toContain('## Cross-reference lines\n\nNone.');
      expect(text).not.toContain('Next page');
      expect(blocksText(oeisGetCrossRefs.format?.({ ...base, nextStart: 10 }))).toContain(
        '**Next page:** call again with start 10.',
      );
    });

    it('renders the author, legacy IDs, and last edit of a resolved row, with markup in the author inert', () => {
      const text = blocksText(
        oeisGetCrossRefs.format?.({
          aNumber: 'A000108',
          direction: 'incoming',
          related: [
            {
              aNumber: 'A000002',
              resolved: true,
              name: 'x',
              terms: ['1'],
              keywords: ['nonn'],
              author: '<a>Eve</a> [site](https://attacker.example)\n# Mallory',
              legacyIds: ['M0001', 'N0002'],
              modified: '2026-11-01T01:30:00-04:00',
              url: 'https://oeis.org/A000002',
            },
          ],
          start: 0,
        }),
      );
      expect(text).toContain(
        [
          '**Keywords:** nonn',
          '**Author:** `<a>Eve</a> [site](https://attacker.example) # Mallory`',
          '**Legacy IDs:** M0001, N0002',
          '**Modified:** 2026-11-01T01:30:00-04:00',
          '**URL:** https://oeis.org/A000002',
        ].join('\n'),
      );
      const { html } = render(text);
      expect(headings(html)).toEqual([
        'h1 Entries that mention A000108 (start 0)',
        'h2 1. A000002: x',
      ]);
      expect(html).not.toContain('attacker.example"');
    });

    it('carries bFileUrl and bFileRange on resolved outgoing/incoming rows with GFM autolinking, and omits both on unresolved/degraded rows', async () => {
      const batch = searchPageText({
        query: 'id:a000105|id:a005132|id:a181630',
        status: 'Showing 1-3 of 3',
        records: [
          capturedBFileSearchRecords.A000105,
          capturedBFileSearchRecords.A005132,
          capturedBFileSearchRecords.A181630,
        ],
      });
      const out = await crossRefs(
        { aNumber: 'A45' },
        record(withXref(['Cf. A000105, A005132, A181630, A000999.'])),
        page(batch),
      );
      const [poly, recaman, dead, unresolved] = related(out.result);
      expect(poly).toMatchObject({
        aNumber: 'A000105',
        resolved: true,
        bFileUrl: 'https://oeis.org/A000105/b000105.txt',
        bFileRange: { first: 0, last: 59 },
      });
      expect(recaman).toMatchObject({
        aNumber: 'A005132',
        resolved: true,
        bFileUrl: 'https://oeis.org/A005132/b005132.txt',
      });
      expect(recaman).not.toHaveProperty('bFileRange');
      expect(dead).not.toHaveProperty('bFileUrl');
      expect(dead).not.toHaveProperty('bFileRange');
      expect(unresolved).toMatchObject({ aNumber: 'A000999', resolved: false });
      expect(unresolved).not.toHaveProperty('bFileUrl');
      expect(unresolved).not.toHaveProperty('bFileRange');

      const outText = textOf(out.result);
      expect(outText).toContain('**b-file:** https://oeis.org/A000105/b000105.txt (n = 0..59)');
      expect(outText).toContain('**b-file:** https://oeis.org/A005132/b005132.txt\n');
      const { html } = render(outText);
      expect(elements(html, 'a')).toContain('<a href="https://oeis.org/A000105/b000105.txt">');
      expect(elements(html, 'a')).toContain('<a href="https://oeis.org/A005132/b005132.txt">');

      const inc = await crossRefs({ aNumber: 'A45', direction: 'incoming' }, page(batch));
      expect(related(inc.result)[0]).toMatchObject({
        aNumber: 'A000105',
        bFileUrl: 'https://oeis.org/A000105/b000105.txt',
        bFileRange: { first: 0, last: 59 },
      });
      expect(textOf(inc.result)).toContain(
        '**b-file:** https://oeis.org/A000105/b000105.txt (n = 0..59)',
      );
    });

    it('renders resolved and unresolved rows without author, modified, or legacyIds line for line', () => {
      const text = blocksText(
        oeisGetCrossRefs.format?.({
          aNumber: 'A000045',
          direction: 'outgoing',
          related: [
            {
              aNumber: 'A000032',
              resolved: true,
              name: 'Lucas numbers.',
              terms: ['2', '1', '3'],
              offset: '0,1',
              firstIndex: 0,
              keywords: ['nonn', 'core'],
              url: 'https://oeis.org/A000032',
              note: 'Lucas',
              lineIndex: 0,
            },
            { aNumber: 'A001045', resolved: false, url: 'https://oeis.org/A001045', lineIndex: 0 },
          ],
          lines: ['Cf. A000032 (Lucas), A001045.'],
          start: 0,
          nextStart: 10,
        }),
      );
      expect(text).toBe(
        [
          '# Sequences A000045 cross-references (start 0)',
          '',
          '**Direction:** outgoing',
          '',
          '## 1. A000032: `Lucas numbers.`',
          '**Resolved:** yes',
          '**Note:** `Lucas`',
          '**Cross-reference line:** 0',
          '**Terms:** 2, 1, 3',
          '**Offset:** 0,1',
          '**First term:** a(0)',
          '**Keywords:** nonn, core',
          '**URL:** https://oeis.org/A000032',
          '',
          '## 2. A001045',
          '**Resolved:** no (name and terms not fetched)',
          '**Cross-reference line:** 0',
          '**URL:** https://oeis.org/A001045',
          '',
          '## Cross-reference lines',
          '',
          'Line 0:',
          '```',
          'Cf. A000032 (Lucas), A001045.',
          '```',
          '',
          '**Next page:** call again with start 10.',
        ].join('\n'),
      );
    });
  });

  describe('lifecycle notice', () => {
    const HOUR = 60 * 60 * 1000;
    const incomingHitsPage = (aNumber: string, count = 2, total = count) =>
      syntheticSearchPage({
        count,
        total,
        query: `${aNumber.toLowerCase()} -id:${aNumber.toLowerCase()}`,
      });

    it('omits the lifecycle notice on a cold incoming search for a dead entry with hits without fetching the record', async () => {
      const { calls, result } = await crossRefs(
        { aNumber: 'A305309', direction: 'incoming' },
        page(incomingHitsPage('A305309', 2, 2)),
      );
      expect(result.isError).toBeUndefined();
      expect(calls).toHaveLength(1);
      expect(new URL(calls[0]?.url ?? '').pathname).toBe('/search');
      expect(structured(result).notice).toBeUndefined();
      expect(textOf(result)).not.toContain('withdrawn');
    });

    it('omits the lifecycle notice on an incoming search with hits when a cached dead record is stale past 24 h', async () => {
      const clock = { now: 1_800_000_000_000 };
      const deadRecord = recordWith(
        { number: 305309, keyword: 'dead', name: 'Duplicate of A085643.' },
        fibonacciRecordJson,
      );
      const { calls, fetch } = scriptedFetch(
        record(deadRecord),
        page(incomingHitsPage('A305309', 2, 2)),
      );
      const service = new OeisService({ fetch, now: () => clock.now, pacer: immediatePacer() });
      holder.service = service;
      await service.getRecord('A305309', createMockContext());
      clock.now += 25 * HOUR;

      const result = await runToolContract(oeisGetCrossRefs, {
        aNumber: 'A305309',
        direction: 'incoming',
      });
      expect(result.isError).toBeUndefined();
      expect(calls).toHaveLength(2);
      expect(new URL(calls[1]?.url ?? '').pathname).toBe('/search');
      expect(structured(result).notice).toBeUndefined();
    });

    it('adds no lifecycle notice on outgoing or cached incoming for ordinary or substring keywords', async () => {
      for (const keyword of ['nonn,core', 'deadline,allocation']) {
        const ordinary = recordWith(
          { number: 45, keyword, xref: ['Cf. A000032.'] },
          fibonacciRecordJson,
        );
        const { calls, service } = serviceOver(
          record(ordinary),
          page(batchPage('A000032')),
          page(incomingHitsPage('A000045', 2, 2)),
        );
        holder.service = service;
        const out = await runToolContract(oeisGetCrossRefs, { aNumber: 'A000045' });
        expect(out.isError).toBeUndefined();
        expect(structured(out).notice).toBeUndefined();

        const inc = await runToolContract(oeisGetCrossRefs, {
          aNumber: 'A000045',
          direction: 'incoming',
        });
        expect(inc.isError).toBeUndefined();
        expect(structured(inc).notice).toBeUndefined();
        expect(calls).toHaveLength(3);
      }
    });

    const DEAD_NOTICE =
      'This entry is withdrawn (keyword dead); its name gives the reason and usually the replacement A-number — pass that to oeis_get_sequence.';
    const RESERVED_NOTICE =
      'This A-number is reserved or recycled and has no published sequence yet.';

    it('prepends the dead notice on outgoing single-page, empty, paginated, >110 range-expanded, and degraded pages', async () => {
      // Single page resolved (A305309 shape).
      const single = await crossRefs(
        { aNumber: 'A305309' },
        record(
          recordWith(
            {
              number: 305309,
              keyword: 'dead',
              name: 'Duplicate of A085643.',
              xref: ['Cf. A000041, A085643.'],
            },
            fibonacciRecordJson,
          ),
        ),
        page(batchPage('A000041', 'A085643')),
      );
      expect(single.result.isError).toBeUndefined();
      expect(single.calls).toHaveLength(2);
      expect(structured(single.result)).toMatchObject({
        truncated: false,
        shown: 2,
        notice: DEAD_NOTICE,
      });
      expect(textOf(single.result)).toContain(DEAD_NOTICE);

      // Empty outgoing xrefs.
      const empty = await crossRefs(
        { aNumber: 'A305309' },
        record(recordWith({ number: 305309, keyword: 'dead', xref: [] }, fibonacciRecordJson)),
      );
      expect(empty.result.isError).toBeUndefined();
      expect(empty.calls).toHaveLength(1);
      const expectedEmpty = `${DEAD_NOTICE} This entry names no other A-numbers in its cross-reference lines; try direction incoming.`;
      expect(structured(empty.result).notice).toBe(expectedEmpty);
      expect(textOf(empty.result)).toContain(expectedEmpty);

      // Paginated outgoing (>10 refs).
      const paged = await crossRefs(
        { aNumber: 'A305309' },
        record(recordWith({ number: 305309, keyword: 'dead' }, withManyRefs(12))),
        page(batchOf(1, 10)),
      );
      expect(paged.result.isError).toBeUndefined();
      const expectedPaged = `${DEAD_NOTICE} Showing 1-10 of 12; call again with start 10 for the next page.`;
      expect(structured(paged.result)).toMatchObject({
        truncated: true,
        shown: 10,
        nextStart: 10,
        notice: expectedPaged,
      });
      expect(textOf(paged.result)).toContain(expectedPaged);

      // >110 range-expanded outgoing at start 100.
      const overWindow = await crossRefs(
        { aNumber: 'A305309', start: 100 },
        record(
          recordWith(
            { number: 305309, keyword: 'dead', xref: ['Cf. A100001 - A100120.'] },
            fibonacciRecordJson,
          ),
        ),
        page(batchOf(101, 10)),
      );
      expect(overWindow.result.isError).toBeUndefined();
      const expectedOverWindow = `${DEAD_NOTICE} Only the first 110 of 120 related A-numbers can be paged here; lines shows the cross-reference lines verbatim but does not name range interiors individually.`;
      expect(structured(overWindow.result)).toMatchObject({
        truncated: true,
        shown: 10,
        notice: expectedOverWindow,
      });
      expect(textOf(overWindow.result)).toContain(expectedOverWindow);

      // Degraded name batch on paginated outgoing: lifecycle first, then degraded, then paging.
      const degraded = await crossRefs(
        { aNumber: 'A305309' },
        record(recordWith({ number: 305309, keyword: 'dead' }, withManyRefs(12))),
        res('rate limited', { status: 429, headers: { 'retry-after': '120' } }),
      );
      expect(degraded.result.isError).toBeUndefined();
      const degradedNotice = structured(degraded.result).notice as string;
      expect(
        degradedNotice.startsWith(
          `${DEAD_NOTICE} Names and terms for these A-numbers could not be fetched`,
        ),
      ).toBe(true);
      expect(degradedNotice).toContain(
        'Showing 1-10 of 12; call again with start 10 for the next page.',
      );
      expect(textOf(degraded.result)).toContain(degradedNotice);
    });

    it.each([
      ['allocated', RESERVED_NOTICE],
      ['recycled', RESERVED_NOTICE],
      ['allocated,dead', DEAD_NOTICE],
    ])(
      'prepends the lifecycle notice on outgoing cross-refs for keyword %s',
      async (keyword, expectedNotice) => {
        const { calls, result } = await crossRefs(
          { aNumber: 'A397217' },
          record(
            recordWith({ number: 397217, keyword, xref: ['Cf. A000032.'] }, reservedRecordJson),
          ),
          page(batchPage('A000032')),
        );
        expect(result.isError).toBeUndefined();
        expect(calls).toHaveLength(2);
        expect(structured(result).notice).toBe(expectedNotice);
        expect(textOf(result)).toContain(expectedNotice);
      },
    );

    it('prepends the dead notice on incoming No results. after the zero-hit record check (2 requests)', async () => {
      const deadRecord = recordWith(
        { number: 305309, keyword: 'dead', name: 'Duplicate of A085643.' },
        fibonacciRecordJson,
      );
      const { calls, result } = await crossRefs(
        { aNumber: 'A305309', direction: 'incoming' },
        page(searchPageText({ query: 'a305309 -id:a305309', status: 'No results.' })),
        record(deadRecord),
      );
      expect(result.isError).toBeUndefined();
      expect(calls).toHaveLength(2);
      const expected = `${DEAD_NOTICE} No other OEIS entry mentions this A-number.`;
      expect(structured(result).notice).toBe(expected);
      expect(textOf(result)).toContain(expected);
    });

    it('prepends the dead notice on incoming hits, paginated, past-the-end start, and too_many pages when cached fresh (0 extra requests)', async () => {
      const deadRecord = recordWith(
        { number: 305309, keyword: 'dead', name: 'Duplicate of A085643.' },
        fibonacciRecordJson,
      );
      const { calls, service } = serviceOver(
        record(deadRecord),
        page(incomingHitsPage('A305309', 2, 2)),
        page(
          syntheticSearchPage({
            count: 10,
            firstRow: 11,
            total: 25,
            query: 'a305309 -id:a305309',
          }),
        ),
        page(
          syntheticSearchPage({
            count: 5,
            firstRow: 11,
            total: 15,
            query: 'a305309 -id:a305309',
          }),
        ),
        page(
          searchPageText({
            query: 'a305309 -id:a305309',
            status: 'Too many results. Please narrow search.',
          }),
        ),
      );
      holder.service = service;
      await service.getRecord('A305309', createMockContext());
      expect(calls).toHaveLength(1);

      // Single-page incoming hits (0 extra record requests).
      const hits = await runToolContract(oeisGetCrossRefs, {
        aNumber: 'A305309',
        direction: 'incoming',
      });
      expect(hits.isError).toBeUndefined();
      expect(calls).toHaveLength(2);
      expect(structured(hits).notice).toBe(DEAD_NOTICE);
      expect(textOf(hits)).toContain(DEAD_NOTICE);

      // Paginated incoming hits (0 extra record requests).
      const paged = await runToolContract(oeisGetCrossRefs, {
        aNumber: 'A305309',
        direction: 'incoming',
        start: 10,
      });
      expect(paged.isError).toBeUndefined();
      expect(calls).toHaveLength(3);
      const expectedPaged = `${DEAD_NOTICE} Showing 11-20 of 25; call again with start 20 for the next page.`;
      expect(structured(paged).notice).toBe(expectedPaged);
      expect(textOf(paged)).toContain(expectedPaged);

      // Past-the-end start served from start 10 (0 extra record requests).
      const pastEnd = await runToolContract(oeisGetCrossRefs, {
        aNumber: 'A305309',
        direction: 'incoming',
        start: 40,
      });
      expect(pastEnd.isError).toBeUndefined();
      expect(calls).toHaveLength(4);
      const expectedPastEnd = `${DEAD_NOTICE} Start 40 is past the last of 15 entries; this is the last page, from start 10.`;
      expect(structured(pastEnd).notice).toBe(expectedPastEnd);
      expect(textOf(pastEnd)).toContain(expectedPastEnd);

      // too_many incoming page (0 extra record requests).
      const tooMany = await runToolContract(oeisGetCrossRefs, {
        aNumber: 'A305309',
        direction: 'incoming',
        start: 20,
      });
      expect(tooMany.isError).toBeUndefined();
      expect(calls).toHaveLength(5);
      const expectedTooMany = `${DEAD_NOTICE} OEIS reports too many entries mentioning A305309 to list; narrow with oeis_search_sequences, e.g. "A305309 keyword:core".`;
      expect(structured(tooMany).notice).toBe(expectedTooMany);
      expect(textOf(tooMany)).toContain(expectedTooMany);
    });

    it.each(['allocated', 'recycled'])(
      'prepends the reserved/recycled notice on incoming hits when a fresh %s record is cached (0 extra requests)',
      async (keyword) => {
        const reserved = recordWith({ keyword }, reservedRecordJson);
        const { calls, service } = serviceOver(
          record(reserved),
          page(incomingHitsPage('A397217', 2, 2)),
        );
        holder.service = service;
        await service.getRecord('A397217', createMockContext());
        expect(calls).toHaveLength(1);

        const hits = await runToolContract(oeisGetCrossRefs, {
          aNumber: 'A397217',
          direction: 'incoming',
        });
        expect(hits.isError).toBeUndefined();
        expect(calls).toHaveLength(2);
        expect(structured(hits).notice).toBe(RESERVED_NOTICE);
        expect(textOf(hits)).toContain(RESERVED_NOTICE);
      },
    );

    it('overrides enrichment.notice locally on oeis_get_cross_refs without changing pagedListEnrichment', () => {
      const localDesc = oeisGetCrossRefs.enrichment?.notice?.description ?? '';
      expect(localDesc).toContain('withdrawn (dead)');
      expect(localDesc).toContain('reserved or recycled');
      expect(pagedListEnrichment.notice.description).not.toContain('withdrawn');
      expect(pagedListEnrichment.notice.description).not.toContain('reserved');
    });
  });
});

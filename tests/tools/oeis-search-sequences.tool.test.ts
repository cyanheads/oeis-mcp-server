/**
 * @fileoverview Tests for oeis_search_sequences through the tool contract over a real OeisService
 * with a scripted fetch: query/sort/start input and blank form-client values, the query sent
 * upstream, paging to start 100 and the result-window refusal past it, the zero-hit, unknown-prefix,
 * split-run, too-many, and start-past-total notices, required enrichment on the zero-result and
 * under-cap pages, upstream failure classes, `format()` parity with `structuredContent`, and the
 * linear-time reading of OEIS's `Search:` echo.
 * @module tests/tools/oeis-search-sequences.tool.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { createPacer } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  oeisSearchSequences,
  readEcho,
  unknownPrefixes,
} from '@/mcp-server/tools/definitions/oeis-search-sequences.tool.js';
import { OeisService } from '@/services/oeis/oeis-service.js';
import { cpuMs } from '../fixtures/cpu-time.js';
import {
  capturedBFileSearchRecords,
  capturedEcho,
  capturedQueryParseErrors,
  capturedSearchRecords,
  clampedSearchPage,
  type EchoCaptureQuery,
  echoCapturePage,
  htmlMaintenanceBody,
  moebiusSearchRecord,
  noResultsSearchPage,
  reservedSearchRecordText,
  resultsSearchPage,
  searchPageText,
  signInRefusalBody,
  syntheticSearchPage,
  syntheticSearchRecords,
  tooManySearchPage,
} from '../fixtures/oeis-upstream.js';
import { elements, headings, render } from '../fixtures/rendered-markdown.js';
import { res, scriptedFetch } from '../fixtures/scripted-fetch.js';
import { blocksText, queryOf, serviceOver, withBackoff } from '../fixtures/tool-service.js';

const holder = vi.hoisted(() => ({ service: undefined as unknown }));
vi.mock('@/services/oeis/oeis-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/oeis/oeis-service.js')>()),
  getOeisService: () => holder.service,
}));

type Result = Awaited<ReturnType<typeof runToolContract>>;
type Row = {
  aNumber: string;
  author?: string;
  bFileRange?: { first: number; last: number };
  bFileUrl?: string;
  firstIndex: number;
  keywords: string[];
  legacyIds?: string[];
  modified?: string;
  name: string;
  offset: string;
  terms: string[];
  url: string;
};

const page = (body: string) => res(body, { status: 200 });

async function search(
  input: Record<string, unknown>,
  ...steps: ReturnType<typeof res>[]
): Promise<{ calls: ReturnType<typeof serviceOver>['calls']; result: Result }> {
  const { calls, service } = serviceOver(...steps);
  holder.service = service;
  return { calls, result: await runToolContract(oeisSearchSequences, input as never) };
}

const structured = (result: Result) => result.structuredContent as Record<string, unknown>;
const rows = (result: Result) => structured(result).results as Row[];
const textOf = (result: Result) =>
  result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
const errorOf = (result: Result) =>
  structured(result).error as { code: number; data: Record<string, unknown>; message: string };

afterEach(() => {
  holder.service = undefined;
});

describe('oeis_search_sequences', () => {
  describe('input', () => {
    it('trims the query and applies the sort and start defaults', () => {
      expect(oeisSearchSequences.input.parse({ query: '  keyword:core fibonacci \n' })).toEqual({
        query: 'keyword:core fibonacci',
        sort: 'relevance',
        start: 0,
      });
    });

    it('reads blank sort and start (form clients send "") as the defaults', () => {
      for (const blank of ['', '   ', '\t']) {
        expect(oeisSearchSequences.input.parse({ query: 'a', sort: blank, start: blank })).toEqual({
          query: 'a',
          sort: 'relevance',
          start: 0,
        });
      }
    });

    it.each(['', '   ', '\n\t'])('rejects the blank query %j', (query) => {
      expect(oeisSearchSequences.input.safeParse({ query }).success).toBe(false);
    });

    it('rejects a missing, null, or non-string query', () => {
      expect(oeisSearchSequences.input.safeParse({}).success).toBe(false);
      expect(oeisSearchSequences.input.safeParse({ query: null }).success).toBe(false);
      expect(oeisSearchSequences.input.safeParse({ query: 5 }).success).toBe(false);
      expect(oeisSearchSequences.input.safeParse({ query: ['a'] }).success).toBe(false);
    });

    it('accepts 1000 characters and rejects 1001, measured after the trim', () => {
      expect(oeisSearchSequences.input.safeParse({ query: 'a'.repeat(1000) }).success).toBe(true);
      expect(
        oeisSearchSequences.input.safeParse({ query: `  ${'a'.repeat(1000)}  ` }).success,
      ).toBe(true);
      expect(oeisSearchSequences.input.safeParse({ query: 'a'.repeat(1001) }).success).toBe(false);
    });

    it('emits identical query JSON Schema in both default and input modes', () => {
      const asInput = z.toJSONSchema(oeisSearchSequences.input, { io: 'input' }).properties?.query;
      const asDefault = z.toJSONSchema(oeisSearchSequences.input).properties?.query;
      expect(asInput).toMatchObject({ type: 'string', minLength: 1, maxLength: 1000 });
      expect(asDefault).toEqual(asInput);
    });

    it.each([
      ['straight double quotes', '"golden ratio" keyword:core'],
      ['single curly quotes', '‘Catalan’ Sloane’s'],
      ['accents', 'Möbius Recamán'],
      ['en and em dashes', '2–3 a—b'],
      ['Unicode minus U+2212', '−1 −2'],
    ])('preserves %s unchanged in query', (_label, query) => {
      expect(oeisSearchSequences.input.parse({ query }).query).toBe(query);
    });

    it.each([
      [
        'left/right curly double quotes',
        '“golden ratio” keyword:core',
        '"golden ratio" keyword:core',
      ],
      ['low-9 and high-reversed-9 double quotes', '„golden ratio‟', '"golden ratio"'],
      ['all four curly double quote marks', '“a” „b‟', '"a" "b"'],
      ['a prefixed curly-quoted phrase', 'name:“golden ratio”', 'name:"golden ratio"'],
      ['mixed straight and curly quotes (inch mark)', '"27” monitor"', '"27" monitor"'],
      ['nested straight inside curly quotes', '“a "b" c”', '"a "b" c"'],
    ])('normalizes %s to straight double quotes', (_label, raw, expected) => {
      expect(oeisSearchSequences.input.parse({ query: raw }).query).toBe(expected);
    });

    it('enforces the 1000-character cap after trim on curly-quoted queries', () => {
      const exact = `“${'a'.repeat(998)}”`;
      expect(oeisSearchSequences.input.parse({ query: `  ${exact}  ` }).query).toBe(
        `"${'a'.repeat(998)}"`,
      );
      expect(oeisSearchSequences.input.safeParse({ query: `“${'a'.repeat(999)}”` }).success).toBe(
        false,
      );
    });

    it.each(['relevance', 'number', 'created', 'modified'])('accepts sort %s', (sort) => {
      expect(oeisSearchSequences.input.parse({ query: 'a', sort }).sort).toBe(sort);
    });

    it.each(['references', 'Number', 'bogus', 5, null])('rejects sort %j', (sort) => {
      expect(oeisSearchSequences.input.safeParse({ query: 'a', sort }).success).toBe(false);
    });

    it.each([0, 10, 50, 100])('accepts start %i', (start) => {
      expect(oeisSearchSequences.input.parse({ query: 'a', start }).start).toBe(start);
    });

    it.each([
      ['0', 0],
      ['20', 20],
      [' 50 ', 50],
    ])('accepts canonical integer string start %j as %i', (start, expected) => {
      expect(oeisSearchSequences.input.parse({ query: 'a', start }).start).toBe(expected);
    });

    it.each([
      ['not a multiple of ten', 5],
      ['a string not a multiple of ten', '15'],
      ['past the anonymous window', 110],
      ['negative', -10],
      ['fractional', 10.5],
      ['non-canonical numeric string', '020'],
      ['null', null],
    ])('rejects start that is %s', (_label, start) => {
      expect(oeisSearchSequences.input.safeParse({ query: 'a', start }).success).toBe(false);
    });

    it('accepts start as a string and null optional fields through the contract', async () => {
      const { calls, result } = await search(
        { query: 'catalan', sort: null, start: '20' },
        page(syntheticSearchPage({ count: 3, firstRow: 21, total: 23 })),
      );
      expect(result.isError).toBeUndefined();
      expect(queryOf(calls[0]).get('start')).toBe('20');
      expect(structured(result)).toMatchObject({ sort: 'relevance', start: 20 });
    });

    it('answers a blank query with invalid_arguments and no request', async () => {
      const { calls, result } = await search({ query: '  ' }, page(resultsSearchPage));
      expect(result.isError).toBe(true);
      expect(errorOf(result)).toMatchObject({
        code: JsonRpcErrorCode.InvalidParams,
        data: { reason: 'invalid_arguments' },
      });
      expect(calls).toHaveLength(0);
    });

    it('answers an out-of-window start with invalid_arguments and no request', async () => {
      const { calls, result } = await search({ query: 'a', start: 110 }, page(resultsSearchPage));
      expect(errorOf(result)).toMatchObject({
        code: JsonRpcErrorCode.InvalidParams,
        data: { reason: 'invalid_arguments' },
      });
      expect(calls).toHaveLength(0);
    });
  });

  describe('upstream query', () => {
    it('sends the query as written and neither sort nor start for the first relevance page', async () => {
      const { calls } = await search(
        { query: '  keyword:core "Catalan numbers" -author:Sloane | id:A000045 ' },
        page(resultsSearchPage),
      );
      expect(calls).toHaveLength(1);
      const url = new URL(calls[0]?.url ?? '');
      expect(url.origin + url.pathname).toBe('https://oeis.org/search');
      expect(url.searchParams.get('q')).toBe(
        'keyword:core "Catalan numbers" -author:Sloane | id:A000045',
      );
      expect(url.searchParams.get('fmt')).toBe('text');
      expect(url.searchParams.has('sort')).toBe(false);
      expect(url.searchParams.has('start')).toBe(false);
    });

    it('sends sort for the three non-default orders and start from 10 up', async () => {
      const { calls } = await search(
        { query: 'fibonacci', sort: 'modified', start: 20 },
        page(syntheticSearchPage({ count: 10, firstRow: 21, total: 80 })),
      );
      expect(queryOf(calls[0]).get('sort')).toBe('modified');
      expect(queryOf(calls[0]).get('start')).toBe('20');
      const created = await search({ query: 'a', sort: 'created' }, page(resultsSearchPage));
      expect(queryOf(created.calls[0]).get('sort')).toBe('created');
      const byNumber = await search({ query: 'a', sort: 'number' }, page(resultsSearchPage));
      expect(queryOf(byNumber.calls[0]).get('sort')).toBe('number');
    });

    it('omits sort when relevance is given explicitly or sent blank', async () => {
      const explicit = await search({ query: 'a', sort: 'relevance' }, page(resultsSearchPage));
      expect(queryOf(explicit.calls[0]).has('sort')).toBe(false);
      const blank = await search({ query: 'a', sort: '', start: '' }, page(resultsSearchPage));
      expect(blank.result.isError).toBeUndefined();
      expect(queryOf(blank.calls[0]).has('sort')).toBe(false);
      expect(queryOf(blank.calls[0]).has('start')).toBe(false);
      expect(structured(blank.result)).toMatchObject({ sort: 'relevance', start: 0 });
    });

    it('percent-encodes reserved characters of the query so they stay one parameter', async () => {
      const { calls } = await search({ query: 'a&sort=number #x' }, page(resultsSearchPage));
      expect(queryOf(calls[0]).get('q')).toBe('a&sort=number #x');
      expect(queryOf(calls[0]).has('sort')).toBe(false);
    });

    it('serves a repeated identical query from the cache', async () => {
      const { service, calls } = serviceOver(page(resultsSearchPage));
      holder.service = service;
      await runToolContract(oeisSearchSequences, { query: 'catalan' });
      const second = await runToolContract(oeisSearchSequences, { query: 'catalan' });
      expect(second.isError).toBeUndefined();
      expect(rows(second)).toHaveLength(2);
      expect(calls).toHaveLength(1);
    });

    it('sends straight quotes upstream for curly-quoted queries and shares cache with straight quotes', async () => {
      const goldenPage = searchPageText({
        query: '"golden ratio" keyword:core',
        status: 'Showing 1-2 of 14',
        records: syntheticSearchRecords(2),
      });
      const { service, calls } = serviceOver(page(goldenPage));
      holder.service = service;

      const curly = await runToolContract(oeisSearchSequences, {
        query: '“golden ratio” keyword:core',
      });
      expect(curly.isError).toBeUndefined();
      expect(queryOf(calls[0]).get('q')).toBe('"golden ratio" keyword:core');
      expect(structured(curly)).toMatchObject({
        effectiveQuery: '"golden ratio" keyword:core',
        totalCount: 14,
      });

      const straight = await runToolContract(oeisSearchSequences, {
        query: '"golden ratio" keyword:core',
      });
      expect(straight.isError).toBeUndefined();
      expect(structured(straight)).toMatchObject({
        effectiveQuery: '"golden ratio" keyword:core',
        totalCount: 14,
      });
      expect(calls).toHaveLength(1);
    });
  });

  describe('results and paging', () => {
    it('maps each hit to a summary row, with the applied sort echoed', async () => {
      const { result } = await search({ query: '1,2,5,14,42,132,429' }, page(resultsSearchPage));
      expect(result.isError).toBeUndefined();
      expect(structured(result)).toMatchObject({ start: 0, sort: 'relevance' });
      expect(rows(result)).toEqual([
        {
          aNumber: 'A000108',
          name: 'Catalan numbers: C(n) = binomial(2n,n)/(n+1) = (2n)!/(n!(n+1)!).',
          terms: ['1', '1', '2', '5', '14', '42', '132', '429', '1430', '4862', '16796', '58786'],
          offset: '0,3',
          firstIndex: 0,
          keywords: ['core', 'nonn', 'easy', 'eigen', 'nice', 'changed'],
          author: '_N. J. A. Sloane_, Apr 30 1991',
          modified: '2026-09-15T21:11:07-04:00',
          legacyIds: ['M1459', 'N0577'],
          url: 'https://oeis.org/A000108',
          bFileUrl: 'https://oeis.org/A000108/b000108.txt',
        },
        expect.objectContaining({
          aNumber: 'A000045',
          firstIndex: 0,
          bFileUrl: 'https://oeis.org/A000045/b000045.txt',
        }),
      ]);
    });

    it('carries bFileUrl and bFileRange on both surfaces with GFM autolinking intact', async () => {
      const body = searchPageText({
        query: 'keyword:core',
        status: 'Showing 1-4 of 4',
        records: [
          capturedBFileSearchRecords.A000045,
          capturedBFileSearchRecords.A000521,
          capturedBFileSearchRecords.A005132,
          capturedBFileSearchRecords.A181630,
        ],
      });
      const { result } = await search({ query: 'keyword:core' }, page(body));
      expect(result.isError).toBeUndefined();
      expect(rows(result).map((r) => [r.aNumber, r.bFileUrl, r.bFileRange])).toEqual([
        ['A000045', 'https://oeis.org/A000045/b000045.txt', { first: 0, last: 2000 }],
        ['A000521', 'https://oeis.org/A000521/b000521.txt', { first: -1, last: 10000 }],
        ['A005132', 'https://oeis.org/A005132/b005132.txt', undefined],
        ['A181630', undefined, undefined],
      ]);
      const text = textOf(result);
      expect(text).toContain('**b-file:** https://oeis.org/A000045/b000045.txt (n = 0..2000)');
      expect(text).toContain('**b-file:** https://oeis.org/A000521/b000521.txt (n = -1..10000)');
      expect(text).toContain('**b-file:** https://oeis.org/A005132/b005132.txt\n');
      expect(text).not.toContain('b181630.txt');
      const { html } = render(text);
      expect(elements(html, 'a')).toContain('<a href="https://oeis.org/A000045/b000045.txt">');
      expect(elements(html, 'a')).toContain('<a href="https://oeis.org/A000521/b000521.txt">');
      expect(elements(html, 'a')).toContain('<a href="https://oeis.org/A005132/b005132.txt">');
    });

    it('carries author, modified, and legacyIds on each row, and leaves out what a row lacks', async () => {
      const body = searchPageText({
        query: 'keyword:core',
        status: 'Showing 1-4 of 4',
        records: [
          capturedSearchRecords.A000045,
          capturedSearchRecords.A399236,
          capturedSearchRecords.A397217,
          capturedSearchRecords.A395050,
        ],
      });
      const { result } = await search({ query: 'keyword:core', sort: 'modified' }, page(body));
      expect(result.isError).toBeUndefined();
      const [fibonacci, knight, reserved, recycled] = rows(result);
      expect(fibonacci).toMatchObject({
        aNumber: 'A000045',
        author: '_N. J. A. Sloane_, 1964',
        modified: '2026-09-23T16:08:09-04:00',
        legacyIds: ['M0692', 'N0256'],
      });
      expect(knight).toMatchObject({
        aNumber: 'A399236',
        author: '_Benjamin Simon Strang_, Aug 23 2026',
        modified: '2026-10-01T14:35:22-04:00',
      });
      expect(knight).not.toHaveProperty('legacyIds');
      expect(reserved).toMatchObject({ aNumber: 'A397217', modified: '2026-09-29T20:19:41-04:00' });
      expect(recycled).toMatchObject({ aNumber: 'A395050', modified: '2026-09-22T17:49:40-04:00' });
      for (const row of [reserved, recycled]) {
        expect(row).not.toHaveProperty('author');
        expect(row).not.toHaveProperty('legacyIds');
      }

      const sections = textOf(result).split('\n\n## ').slice(1);
      expect(sections[0]).toContain(
        [
          '**Keywords:** nonn, core, nice, easy, hear, changed',
          '**Author:** `_N. J. A. Sloane_, 1964`',
          '**Legacy IDs:** M0692, N0256',
          '**Modified:** 2026-09-23T16:08:09-04:00',
          '**URL:** https://oeis.org/A000045',
        ].join('\n'),
      );
      expect(sections[1]).toContain('**Author:** `_Benjamin Simon Strang_, Aug 23 2026`');
      expect(sections[1]).not.toContain('**Legacy IDs:**');
      for (const [i, row] of [reserved, recycled].entries()) {
        expect(sections[i + 2]).toContain(`**Modified:** ${row?.modified}`);
        expect(sections[i + 2]).not.toContain('**Author:**');
        expect(sections[i + 2]).not.toContain('**Legacy IDs:**');
      }
    });

    it('carries the fields on every row of a full page and of the last page OEIS clamps to', async () => {
      const full = await search(
        { query: 'prime', start: 10 },
        page(syntheticSearchPage({ count: 10, firstRow: 11, total: 183 })),
      );
      const clamped = await search({ query: '1,2,5,14,42', start: 30 }, page(clampedSearchPage));
      expect(structured(full.result)).toMatchObject({ truncated: true, shown: 10, nextStart: 20 });
      expect(structured(clamped.result)).toMatchObject({ start: 20, shown: 6 });
      for (const { result } of [full, clamped]) {
        for (const row of rows(result)) {
          expect(row).toMatchObject({
            author: '_N. J. A. Sloane_, Apr 30 1991',
            modified: '2026-09-15T21:11:07-04:00',
            legacyIds: ['M0692', 'N0256'],
          });
        }
        expect(textOf(result).match(/\*\*Modified:\*\* /g)).toHaveLength(rows(result).length);
      }
    });

    it('keeps signed terms and a non-zero first index', async () => {
      const { result } = await search(
        { query: 'id:A008683' },
        page(
          searchPageText({
            query: 'id:a008683',
            status: 'Showing 1-1 of 1',
            records: [moebiusSearchRecord],
          }),
        ),
      );
      expect(rows(result)[0]).toMatchObject({
        aNumber: 'A008683',
        terms: expect.arrayContaining(['-1', '0', '1']),
        firstIndex: 1,
      });
    });

    it('offers nextStart when more rows follow within the window', async () => {
      const { result } = await search(
        { query: 'prime', start: 10 },
        page(syntheticSearchPage({ count: 10, firstRow: 11, total: 183 })),
      );
      expect(structured(result)).toMatchObject({
        start: 10,
        nextStart: 20,
        truncated: true,
        shown: 10,
        cap: 10,
        totalCount: 183,
      });
      expect(structured(result).notice).toBe(
        'Showing 11-20 of 183; call again with start 20 for the next page.',
      );
    });

    it('walks start 90 to 100 and stops there, naming the 110-result window', async () => {
      const at90 = await search(
        { query: 'keyword:core', start: 90 },
        page(syntheticSearchPage({ count: 10, firstRow: 91, total: 183 })),
      );
      expect(structured(at90.result)).toMatchObject({ start: 90, nextStart: 100 });

      const at100 = await search(
        { query: 'keyword:core', start: 100 },
        page(syntheticSearchPage({ count: 10, firstRow: 101, total: 183 })),
      );
      expect(structured(at100.result)).toMatchObject({
        start: 100,
        truncated: true,
        shown: 10,
        totalCount: 183,
      });
      expect(structured(at100.result)).not.toHaveProperty('nextStart');
      expect(structured(at100.result).notice).toBe(
        'OEIS lists only the first 110 of 183 matches without an account; add a word, a quoted phrase, or a prefix to narrow the query.',
      );
      expect(queryOf(at100.calls[0]).get('start')).toBe('100');
    });

    it('has no nextStart or window notice when start 100 holds the last rows', async () => {
      const { result } = await search(
        { query: 'keyword:core', start: 100 },
        page(syntheticSearchPage({ count: 5, firstRow: 101, total: 105 })),
      );
      expect(structured(result)).toMatchObject({ truncated: false, shown: 5, totalCount: 105 });
      expect(structured(result)).not.toHaveProperty('nextStart');
      expect(structured(result).notice).toBeUndefined();
    });

    it('ends paging on a short last page', async () => {
      const { result } = await search(
        { query: 'a', start: 20 },
        page(syntheticSearchPage({ count: 3, firstRow: 21, total: 23 })),
      );
      expect(rows(result)).toHaveLength(3);
      expect(structured(result)).not.toHaveProperty('nextStart');
      expect(structured(result)).toMatchObject({ truncated: false, shown: 3 });
    });

    it('turns the anonymous paging-cap 403 into the result_window_exceeded validation error', async () => {
      const { calls, result } = await search(
        { query: 'keyword:core', start: 100 },
        res(signInRefusalBody, { status: 403 }),
      );
      expect(result.isError).toBe(true);
      expect(errorOf(result)).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'result_window_exceeded' },
      });
      expect(errorOf(result).message).toContain('narrow the query instead of paging deeper');
      expect(calls).toHaveLength(1);
    });
  });

  describe('zero-hit and refusal notices', () => {
    const noticeFor = async (input: Record<string, unknown>, body = noResultsSearchPage) => {
      const { result } = await search(input, page(body));
      expect(result.isError).toBeUndefined();
      return structured(result).notice as string;
    };
    const LOOSEN =
      'Loosen the query: drop a prefix filter or a quoted phrase, or use | between alternatives.';
    const SYNTAX = 'oeis_list_reference topic search_syntax lists the valid prefixes.';
    const NUMBERS =
      'Drop the first term or two and retry, since sources disagree on where a sequence starts; or put subseq: before the terms to match them with other terms in between.';
    const SPLIT =
      'OEIS split these numbers into separate searches (see effectiveQuery): with spaces alone, a negative term starts a new run and fewer than three numbers are not joined. To search them as one run, separate them with commas';
    /** The split notice: it ends with the comma-joined run when every token of the echo holds terms. */
    const splitNotice = (run?: string) => (run === undefined ? `${SPLIT}.` : `${SPLIT}: "${run}".`);

    it('answers an ordinary miss with the loosening advice alone', async () => {
      expect(await noticeFor({ query: 'zzzz qqqq' })).toBe(LOOSEN);
    });

    it('flags an unknown prefix as searched-as-words, with the syntax pointer and no loosening advice', async () => {
      const notice = await noticeFor({ query: 'kewyord:core' });
      expect(notice).toBe(
        `"kewyord:" is not an OEIS prefix, so OEIS searched it as plain words. ${SYNTAX}`,
      );
    });

    it('lists several unknown prefixes once each, in the plural form', async () => {
      const notice = await noticeFor({ query: 'foo:a bar:b foo:c' });
      expect(notice).toBe(
        `"foo:", "bar:" are not OEIS prefixes, so OEIS searched them as plain words. ${SYNTAX}`,
      );
    });

    it('treats | and - as token separators when looking for prefixes', async () => {
      expect(await noticeFor({ query: 'foo:a|bar:b' })).toContain('"foo:", "bar:" are not');
      expect(await noticeFor({ query: '-foo:a' })).toContain('"foo:" is not an OEIS prefix');
    });

    it.each([
      'keyword:core',
      'KEYWORD:core',
      '-author:Sloane',
      'id:A000045|seq:1,2,3',
      'signedsubseq:1,-1',
      'extension:x',
      'xref:A000045',
    ])('does not flag the known prefix in %j', async (query) => {
      expect(await noticeFor({ query })).toBe(LOOSEN);
    });

    it('skips a prefix-looking token inside a quoted phrase (closed or unclosed, straight or curly)', async () => {
      expect(await noticeFor({ query: '"foo:bar baz" fibonacci' })).toBe(LOOSEN);
      expect(await noticeFor({ query: '“foo:bar”' })).toBe(LOOSEN);
      expect(await noticeFor({ query: '"foo bar:baz' })).toBe(LOOSEN);
      expect(await noticeFor({ query: '“foo:bar baz' })).toBe(LOOSEN);
      expect(await noticeFor({ query: 'foo:a "bar:b' })).toBe(
        `"foo:" is not an OEIS prefix, so OEIS searched it as plain words. ${SYNTAX}`,
      );
      expect(await noticeFor({ query: '"27” foo:bar"' })).toBe(
        `"foo:" is not an OEIS prefix, so OEIS searched it as plain words. ${SYNTAX}`,
      );
    });

    it('still emits the split notice when #n sits inside a curly-quoted phrase', async () => {
      const body = searchPageText({
        query: '"foo 1729 bar" 1729 4104',
        status: 'Showing 1-1 of 1',
        records: [moebiusSearchRecord],
      });
      const { result } = await search({ query: '“foo #1729 bar” 1729 4104' }, page(body));
      expect(result.isError).toBeUndefined();
      expect(structured(result).notice).toBe(splitNotice());
      expect(textOf(result)).toContain(`> ${splitNotice()}`);
    });

    it('does not read a word with digits before the colon as a prefix', async () => {
      expect(await noticeFor({ query: 'a1:b' })).toBe(LOOSEN);
    });

    it.each([
      ['1,2,3', 'seq:1,2,3'],
      ['1 2 3', 'seq:1,2,3'],
      ['-1, 2, -3', 'seq:-1,2,-3'],
    ])(
      'answers a multi-term query %j, echoed %j, with term-run advice, not a pointer to identify',
      async (query, echo) => {
        const noHits = searchPageText({ query: echo, status: 'No results.' });
        expect(await noticeFor({ query }, noHits)).toBe(NUMBERS);
      },
    );

    it.each([
      ['42', '42'],
      ['739104628351907', '739104628351907'],
      ['#9876543212345', '9876543212345'],
      ['seq:42', 'seq:42'],
      ['"#1729"', '1729'],
    ])(
      'answers a lone number or single short seq: query %j, echoed %j, with the loosening advice',
      async (query, echo) => {
        const noHits = searchPageText({ query: echo, status: 'No results.' });
        expect(await noticeFor({ query }, noHits)).toBe(LOOSEN);
      },
    );

    it('does not treat a numbers-and-words query as numbers only', async () => {
      expect(await noticeFor({ query: '1,2,3 prime' })).toBe(LOOSEN);
    });

    it('gives the same guidance at a later start, since OEIS answers "No results." there only for a query that matches nothing', async () => {
      expect(await noticeFor({ query: 'zzzz', start: 30 })).toBe(LOOSEN);
      expect(await noticeFor({ query: 'foo:1', start: 20 })).toBe(
        `"foo:" is not an OEIS prefix, so OEIS searched it as plain words. ${SYNTAX}`,
      );
      expect(
        await noticeFor(
          { query: '1,2,3', start: 10 },
          searchPageText({ query: 'seq:1,2,3', status: 'No results.' }),
        ),
      ).toBe(NUMBERS);
    });

    it('reports a too-many page with the narrowing advice and no rows', async () => {
      const { result } = await search({ query: 'prime' }, page(tooManySearchPage));
      expect(result.isError).toBeUndefined();
      expect(rows(result)).toEqual([]);
      expect(structured(result)).toMatchObject({ truncated: false, shown: 0, cap: 10 });
      expect(structured(result)).not.toHaveProperty('totalCount');
      expect(structured(result)).not.toHaveProperty('nextStart');
      expect(structured(result).notice).toBe(
        'OEIS matched too many entries to list. Add a word, a quoted phrase, or a prefix such as keyword:nice or author:<name>.',
      );
    });

    it.each([30, 100])(
      'labels a start of %i past the total as the last page OEIS served, from start 20',
      async (start) => {
        const { result } = await search(
          { query: '1,2,5,14,42,132,429', start },
          page(clampedSearchPage),
        );
        expect(result.isError).toBeUndefined();
        expect(rows(result)).toHaveLength(6);
        expect(structured(result)).toMatchObject({
          start: 20,
          truncated: false,
          shown: 6,
          totalCount: 26,
          notice: `Start ${start} is past the last of 26 results; this is the last page, from start 20.`,
        });
        expect(structured(result)).not.toHaveProperty('nextStart');
        expect(textOf(result)).toContain('# OEIS search results (start 20, sort relevance)');
        expect(textOf(result)).toContain('## 21. A100000:');
        expect(textOf(result)).toContain('## 26. A100005:');
        expect(textOf(result)).not.toContain('## 31.');
      },
    );

    it('has no notice when the whole list fits on the page', async () => {
      const { result } = await search(
        { query: 'catalan' },
        page(syntheticSearchPage({ count: 4, total: 4 })),
      );
      expect(structured(result).notice).toBeUndefined();
    });

    describe('data-line limit on a query OEIS reads as one run', () => {
      const DATA_LINE =
        'OEIS matches only the first terms of each entry (its data line, usually under 270 characters), so a long run or one from far into a sequence is not found; give about 6 of the earliest terms you have.';
      const PAST_DATA_LINE = `${DATA_LINE} ${NUMBERS}`;
      const F60_64 = '1548008755920 2504730781961 4052739537881 6557470319842 10610209857723';
      /** `count` consecutive four-digit terms from 1000, joined by `separator`. */
      const fourDigit = (count: number, separator: string) =>
        Array.from({ length: count }, (_, i) => String(1000 + i)).join(separator);
      /** The echo OEIS gives bare numbers it reads as one run: `seq:` and the terms joined by commas. */
      const seqEcho = (query: string) => `seq:${query.split(/[\s,]+/).join(',')}`;

      /**
       * Runs a zero-hit search whose `Search:` line echoes `echo`, and asserts `expected` on
       * structuredContent and in the content[] trailer.
       */
      async function zeroHitNotice(
        input: { query: string; start?: number },
        expected: string,
        echo = seqEcho(input.query),
      ) {
        const noHits = searchPageText({ query: echo, status: 'No results.' });
        const { result } = await search(input, page(noHits));
        expect(result.isError).toBeUndefined();
        expect(structured(result).notice).toBe(expected);
        expect(textOf(result)).toContain(`> ${expected}`);
      }

      it('pins the whole notice for a numbers-only zero-hit of small terms', async () => {
        await zeroHitNotice({ query: '3 7 12 19 28' }, NUMBERS);
      });

      it('keeps the notice for F(40)..F(44), whose terms have nine digits', async () => {
        await zeroHitNotice(
          { query: '102334155 165580141 267914296 433494437 701408733' },
          NUMBERS,
        );
      });

      it('keeps the notice for a run of zeros', async () => {
        await zeroHitNotice({ query: '0 0 0 0 0' }, NUMBERS);
      });

      it('measures the length on the terms joined with commas, not on the query as written', async () => {
        const query = `${fourDigit(53, ', ')}, 10000`;
        expect(query.length).toBeGreaterThan(270);
        expect(query.split(', ').join(',')).toHaveLength(270);
        await zeroHitNotice({ query }, NUMBERS);
      });

      it('names the data line before the term-run advice for F(60)..F(64)', async () => {
        await zeroHitNotice({ query: F60_64 }, PAST_DATA_LINE);
      });

      it.each([
        ['commas', F60_64.replaceAll(' ', ',')],
        ['commas and spaces', F60_64.replaceAll(' ', ', ')],
        [
          'signs, counted by absolute value',
          '-6227020801, 87178291200, -1307674368000, 20922789888000',
        ],
        ['a leading 0, which the digit test skips', `0 ${F60_64}`],
        ['60 four-digit terms, past the 270-character threshold', fourDigit(60, ' ')],
      ])('names the data line for a run written with %s', async (_case, query) => {
        await zeroHitNotice({ query }, PAST_DATA_LINE);
      });

      it.each([
        ['a seq: prefix', `seq:${F60_64.replaceAll(' ', ',')}`, PAST_DATA_LINE],
        ['a signed: prefix', `signed:${F60_64.replaceAll(' ', ',')}`, PAST_DATA_LINE],
        ['a seq: prefix on a single large term', 'seq:10610209857723', DATA_LINE],
      ])(
        'names the data line for a run written with %s, which OEIS echoes as written',
        async (_case, query, expected) => {
          await zeroHitNotice({ query }, expected, query);
        },
      );

      it('names the data line from 271 characters joined with commas', async () => {
        const query = `${fourDigit(53, ' ')} 100000`;
        expect(query.replaceAll(' ', ',')).toHaveLength(271);
        await zeroHitNotice({ query }, PAST_DATA_LINE);
      });

      it('gives the same notice at a later start', async () => {
        await zeroHitNotice({ query: F60_64, start: 10 }, PAST_DATA_LINE);
      });

      it.each([
        ['a subseq: prefix', `subseq:${F60_64.replaceAll(' ', ',')}`, undefined, LOOSEN],
        // A word ahead of the numbers leaves them to the spacing rule: `mobius 1 seq:-1 …`.
        ['a word', `fibonacci ${F60_64}`, `fibonacci ${seqEcho(F60_64)}`, LOOSEN],
        [
          'an unknown prefix',
          `foo:${F60_64.replaceAll(' ', ',')}`,
          undefined,
          `"foo:" is not an OEIS prefix, so OEIS searched it as plain words. ${SYNTAX}`,
        ],
      ])(
        'never adds the sentence to a large-term query with %s',
        async (_case, query, echo, expected) => {
          await zeroHitNotice({ query }, expected, echo ?? query);
        },
      );

      it('names the data line before the term-run advice for a wildcard run OEIS echoes as one seq: run', async () => {
        const query = '190392490709135 _ 498454011879264 _ 1304969544928657';
        await zeroHitNotice({ query }, PAST_DATA_LINE, capturedEcho(query));
      });

      it('names the data line for a run that opens with a _ wildcard, which OEIS drops from the echo', async () => {
        const query = `_ ${F60_64}`;
        await zeroHitNotice({ query }, PAST_DATA_LINE, capturedEcho(query));
      });

      it('gives the term-run advice without the sentence to a wildcard run of small terms', async () => {
        await zeroHitNotice({ query: '1 1 _ 3 5 8' }, NUMBERS, capturedEcho('1 1 _ 3 5 8'));
      });

      it('adds no zero-hit text to a large-term numbers-only query that hits', async () => {
        const { result } = await search(
          { query: F60_64 },
          page(syntheticSearchPage({ count: 2, total: 2 })),
        );
        expect(structured(result).notice).toBeUndefined();
        expect(textOf(result)).not.toContain('OEIS matches only the first terms');

        const tooMany = await search({ query: fourDigit(60, ' ') }, page(tooManySearchPage));
        expect(structured(tooMany.result).notice).toBe(
          'OEIS matched too many entries to list. Add a word, a quoted phrase, or a prefix such as keyword:nice or author:<name>.',
        );
      });
    });

    describe('numbers OEIS splits into separate searches', () => {
      const MOEBIUS_RUN = '1,-1,-1,0,-1,1,-1,0,0,1';
      const TOO_MANY =
        'OEIS matched too many entries to list. Add a word, a quoted phrase, or a prefix such as keyword:nice or author:<name>.';
      const paging = (total: number) =>
        `Showing 1-10 of ${total}; call again with start 10 for the next page.`;

      /**
       * Runs `query` against the page OEIS served for it and asserts `expected` (or no notice) on
       * structuredContent and in the content[] trailer.
       */
      async function captured(query: EchoCaptureQuery, expected: string | undefined) {
        const { result } = await search({ query }, page(echoCapturePage(query)));
        expect(result.isError).toBeUndefined();
        expect(structured(result).effectiveQuery).toBe(capturedEcho(query));
        expect(structured(result).notice).toBe(expected);
        if (expected === undefined) expect(textOf(result)).not.toContain('OEIS split');
        else expect(textOf(result)).toContain(`> ${expected}`);
        return result;
      }

      it('names the split and the comma-joined run ahead of the paging text on a hit page', async () => {
        const result = await captured(
          '1 -1 -1 0 -1 1 -1 0 0 1',
          `${splitNotice(MOEBIUS_RUN)} ${paging(7824)}`,
        );
        expect(rows(result)).toHaveLength(10);
        expect(structured(result)).toMatchObject({
          truncated: true,
          totalCount: 7824,
          nextStart: 10,
        });
      });

      it('gives the split notice alone on a zero-hit, with neither the data-line sentence nor the term-run advice its large terms would get as one run', async () => {
        await captured(
          '-6227020801 87178291200 -1307674368000 20922789888000',
          splitNotice('-6227020801,87178291200,-1307674368000,20922789888000'),
        );
      });

      it('puts the split notice ahead of the unchanged too-many text', async () => {
        await captured('1 -1 1 -1', `${splitNotice('1,-1,1,-1')} ${TOO_MANY}`);
      });

      it.each([
        ['seq:1 -1 -1 0 -1 1 -1 0 0 1', MOEBIUS_RUN, 7824],
        ['signed:1 -1 -1 0 -1 1 -1 0 0 1', `signed:${MOEBIUS_RUN}`, 7814],
        ['1,-1,-1,0 -1 1 -1 0 0 1', MOEBIUS_RUN, 3558],
        ['14 42', '14,42', 30017],
        ['1 2 3 -5 6 7', '1,2,3,-5,6,7', 6967],
        ['1 2 -5 14 42 132', '1,2,-5,14,42,132', 51],
      ] as const)('joins every term of the echo for %j as "%s"', async (query, run, total) => {
        await captured(query, `${splitNotice(run)} ${paging(total)}`);
      });

      it('ends without a run when the echo holds a word', async () => {
        await captured('mobius 1 -1 -1 0 -1 1 -1 0 0 1', `${splitNotice()} ${paging(175)}`);
      });

      it.each([
        ['1,-1,-1,0,-1,1,-1,0,0,1', 202],
        ['1, -1, -1, 0, -1, 1, -1, 0, 0, 1', 202],
        ['signed:1,-1,-1,0,-1,1,-1,0,0,1', 12],
        ['1 2 5 14 42 132', 50],
        ['-1 2 5 14 42 132', 50],
        ['5 14 42', 126],
        ['-42', 36344],
        ['1 1 _ 3 5 8', 344],
      ] as const)(
        'adds nothing to the paging text for %j, which OEIS echoes as one run',
        async (query, total) => {
          await captured(query, paging(total));
        },
      );

      it('adds no notice to the one-hit wildcard run', async () => {
        await captured('1548008755920 _ 4052739537881 6557470319842', undefined);
      });

      it('follows the start-past-end text', async () => {
        const lastPage = searchPageText({
          query: capturedEcho('14 42'),
          status: 'Showing 21-26 of 26',
          records: syntheticSearchRecords(6),
        });
        const { result } = await search({ query: '14 42', start: 30 }, page(lastPage));
        expect(structured(result).notice).toBe(
          `Start 30 is past the last of 26 results; this is the last page, from start 20. ${splitNotice('14,42')}`,
        );
      });

      it('precedes the result-window text at start 100', async () => {
        const windowEnd = searchPageText({
          query: capturedEcho('1 -1 -1 0 -1 1 -1 0 0 1'),
          status: 'Showing 101-110 of 7824',
          records: syntheticSearchRecords(10),
        });
        const { result } = await search(
          { query: '1 -1 -1 0 -1 1 -1 0 0 1', start: 100 },
          page(windowEnd),
        );
        expect(structured(result)).not.toHaveProperty('nextStart');
        expect(structured(result).notice).toBe(
          `${splitNotice(MOEBIUS_RUN)} OEIS lists only the first 110 of 7824 matches without an account; add a word, a quoted phrase, or a prefix to narrow the query.`,
        );
      });

      it('follows the unknown-prefix text on a zero-hit', async () => {
        // OEIS echoes an unknown prefix as a quoted phrase: kewyord:core → "kewyord core".
        const noHits = searchPageText({ query: '"kewyord core" 14 42', status: 'No results.' });
        expect(await noticeFor({ query: 'kewyord:core 14 42' }, noHits)).toBe(
          `"kewyord:" is not an OEIS prefix, so OEIS searched it as plain words. ${SYNTAX} ${splitNotice()}`,
        );
      });

      it.each([
        ['numbers inside a quoted phrase', '"in 3 4 dimensions"'],
        ['one run beside a word', 'seq:1,2,3 prime'],
        ['numbers apart from each other', '14 prime 42'],
      ])('adds no split notice to an echo with %s', async (_case, echo) => {
        const noHits = searchPageText({ query: echo, status: 'No results.' });
        expect(await noticeFor({ query: echo }, noHits)).toBe(LOOSEN);
      });

      it('adds no split notice to #n word searches or -#n exclusions', async () => {
        await captured('#1729 #4104 #13832', undefined);
        await captured('-#1729 4104', paging(264));
        await captured('1729 #4104', paging(15));
        await captured('1729 #4104 13832', undefined);
        await captured('#1729 4104 13832', undefined);
        await captured('#-5', TOO_MANY);

        const authorHash = searchPageText({
          query: 'author:sloane 1729 4104',
          status: 'Showing 1-1 of 1',
          records: [moebiusSearchRecord],
        });
        const { result } = await search({ query: 'author:Sloane #1729 #4104' }, page(authorHash));
        expect(structured(result).notice).toBeUndefined();
      });

      it('aligns duplicate digits positionally between #n and bare numbers', async () => {
        const echo = '1729 1729 4104';
        const hit = searchPageText({
          query: echo,
          status: 'Showing 1-1 of 1',
          records: [moebiusSearchRecord],
        });
        // `#1729` separates the two bare numbers: no adjacent term tokens → no split notice.
        const separated = await search({ query: '1729 #1729 4104' }, page(hit));
        expect(structured(separated.result).notice).toBeUndefined();
        // `#1729` is first, leaving bare `1729 4104` adjacent → split notice without a whole-query run.
        const adjacent = await search({ query: '#1729 1729 4104' }, page(hit));
        expect(structured(adjacent.result).notice).toBe(splitNotice());
        expect(textOf(adjacent.result)).toContain(`> ${splitNotice()}`);

        // Joined leading bare run followed by `#1729` with duplicate digit: `#1729` still aligns to hash.
        expect(readEcho('seq:1,2,3,1729 1729', '1 2 3 1729 #1729')).toEqual({});
        // Leading `#n` folded into a synthesized `seq:` run followed by a later bare split pair
        // (live-verified: `#1729 4104 13832 prime 1729 4104` → `seq:1729,4104,13832 prime 1729 4104`).
        expect(
          readEcho('seq:1729,4104,13832 prime 1729 4104', '#1729 4104 13832 prime 1729 4104'),
        ).toEqual({ splitNotice: splitNotice() });
        // Explicit `seq:` or comma-joined run must not consume a following `#n` with the same digits.
        expect(readEcho('seq:1729,4104 1729 1729', 'seq:1729,4104 #1729 1729')).toEqual({});
        expect(readEcho('seq:1729,4104 1729 1729', '1729,4104 #1729 1729')).toEqual({});
        // Parenthesized `#n` (live-verified: OEIS strips `(` / `)` around `#n`).
        expect(readEcho('1729 4104', '(#1729) 4104')).toEqual({});
        expect(readEcho('1729 4104 01729 4104', '(#1729) #4104 | #01729 4104')).toEqual({});
        // Direct readEcho(effectiveQuery) without query remains backward-compatible.
        expect(readEcho('14 42')).toEqual({ splitNotice: splitNotice('14,42') });
      });

      it('flags genuinely split numbers beside #n without suggesting a whole-query run', async () => {
        await captured('#1729 1 -1 -1 0', `${splitNotice()} ${paging(341)}`);
      });

      it('answers lone #n and lone bare integers on zero-hit with the loosening notice', async () => {
        await captured('#9876543212345', LOOSEN);
        await captured('9876543212345', LOOSEN);
      });
    });
  });

  describe('required enrichment', () => {
    it('carries truncated, shown, and cap on the zero-result page', async () => {
      const { result } = await search({ query: 'id:Axyz' }, page(noResultsSearchPage));
      expect(result.isError).toBeUndefined();
      expect(structured(result)).toMatchObject({
        results: [],
        start: 0,
        sort: 'relevance',
        truncated: false,
        shown: 0,
        cap: 10,
        totalCount: 0,
        effectiveQuery: 'id:axyz',
      });
      expect(structured(result)).not.toHaveProperty('nextStart');
      expect(structured(result).notice).toEqual(expect.any(String));
      expect(textOf(result)).toContain('No sequences on this page.');
    });

    it('carries truncated, shown, and cap on an under-cap page', async () => {
      const { result } = await search({ query: '1,2,5,14,42,132,429' }, page(resultsSearchPage));
      expect(rows(result)).toHaveLength(2);
      expect(structured(result)).toMatchObject({
        truncated: true,
        shown: 2,
        cap: 10,
        totalCount: 26,
        effectiveQuery: 'seq:1,2,5,14,42,132,429',
      });
    });

    it('carries them on an under-cap page that is the whole list', async () => {
      const { result } = await search(
        { query: 'catalan' },
        page(syntheticSearchPage({ count: 3, total: 3, query: 'catalan' })),
      );
      expect(structured(result)).toMatchObject({
        truncated: false,
        shown: 3,
        cap: 10,
        totalCount: 3,
        effectiveQuery: 'catalan',
      });
    });

    it('carries them on a too-many page and on a full page', async () => {
      const tooMany = await search({ query: 'prime' }, page(tooManySearchPage));
      expect(structured(tooMany.result)).toMatchObject({ truncated: false, shown: 0, cap: 10 });
      const full = await search(
        { query: 'catalan' },
        page(syntheticSearchPage({ count: 10, total: 10 })),
      );
      expect(structured(full.result)).toMatchObject({ truncated: false, shown: 10, cap: 10 });
    });

    it('renders the enrichment block in content[]', async () => {
      const { result } = await search({ query: '1,2,5,14,42,132,429' }, page(resultsSearchPage));
      const text = textOf(result);
      expect(text).toContain('**truncated:** true');
      expect(text).toContain('**shown:** 2');
      expect(text).toContain('**cap:** 10');
      expect(text).toContain('**26 total**');
      expect(render(text).text).toContain('Query: seq:1,2,5,14,42,132,429');
    });
  });

  describe('upstream failures', () => {
    it('reports an unknown status line once, as non-retryable upstream_unparseable', async () => {
      const { calls, result } = await search(
        { query: 'a' },
        page(searchPageText({ query: 'a', status: 'Something new' })),
      );
      expect(errorOf(result)).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'upstream_unparseable', retryable: false },
      });
      expect(calls).toHaveLength(1);
    });

    it.each([
      [
        'only negative terms',
        '-keyword:dead',
        capturedQueryParseErrors.onlyNegativeTerms,
        { queryIssue: 'only_negative_terms' },
        'only negative terms',
      ],
      [
        'empty known prefix',
        'keyword:',
        capturedQueryParseErrors.emptyPrefixKeyword,
        { queryIssue: 'empty_prefix', prefix: 'keyword' },
        '"keyword:"',
      ],
      [
        'invalid sequence search',
        'seq:_,_',
        capturedQueryParseErrors.invalidSequenceSearch,
        { queryIssue: 'invalid_sequence_search' },
        'invalid sequence',
      ],
    ])(
      'surfaces a %s upstream parse error as non-retryable query_rejected in 1 attempt on both surfaces',
      async (_label, query, body, expectedData, messageFragment) => {
        const { calls, result } = await search({ query }, page(body));
        expect(result.isError).toBe(true);
        expect(calls).toHaveLength(1);
        expect(errorOf(result)).toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          message: expect.stringContaining(messageFragment),
          data: {
            reason: 'query_rejected',
            retryable: false,
            ...expectedData,
            recovery: { hint: expect.stringContaining('oeis_search_sequences') },
          },
        });
        const text = textOf(result);
        expect(text).toContain(messageFragment);
        expect(text).toContain('Recovery:');
        expect(text).toContain('oeis_list_reference');
        expect(text).toContain('reason query_rejected');
        expect(text).toContain('not retryable');
        const rendered = render(text).text;
        expect(rendered).toContain(errorOf(result).message);
        expect(rendered).toContain((errorOf(result).data.recovery as { hint: string }).hint);
      },
    );

    it('keeps valid -1,-2,-3,-4 and unknown: queries succeeding normally', async () => {
      const negRun = await search(
        { query: '-1,-2,-3,-4' },
        page(
          searchPageText({
            query: 'seq:-1,-2,-3,-4',
            status: 'Showing 1-1 of 13921',
            records: [moebiusSearchRecord],
          }),
        ),
      );
      expect(negRun.result.isError).toBeUndefined();
      expect(structured(negRun.result)).toMatchObject({
        effectiveQuery: 'seq:-1,-2,-3,-4',
        totalCount: 13921,
      });

      const unknownWord = await search(
        { query: 'unknown:' },
        page(
          searchPageText({
            query: 'unknown',
            status: 'Showing 1-1 of 856',
            records: [moebiusSearchRecord],
          }),
        ),
      );
      expect(unknownWord.result.isError).toBeUndefined();
      expect(structured(unknownWord.result)).toMatchObject({
        effectiveQuery: 'unknown',
        totalCount: 856,
      });
    });

    it('does not cache query_rejected errors across repeated calls', async () => {
      const { calls, service } = serviceOver(page(capturedQueryParseErrors.onlyNegativeTerms));
      holder.service = service;
      const first = await runToolContract(oeisSearchSequences, { query: '-keyword:dead' });
      const second = await runToolContract(oeisSearchSequences, { query: '-keyword:dead' });
      expect(first.isError).toBe(true);
      expect(second.isError).toBe(true);
      expect(errorOf(first).data).toMatchObject({ reason: 'query_rejected' });
      expect(errorOf(second).data).toMatchObject({ reason: 'query_rejected' });
      expect(calls).toHaveLength(2);
    });

    it('surfaces an edge 403 as upstream_refused, never Forbidden, without retrying', async () => {
      const { calls, result } = await search(
        { query: 'a' },
        res('<html>Attention Required</html>', { status: 403 }),
      );
      expect(errorOf(result)).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'upstream_refused', retryable: false },
      });
      expect(calls).toHaveLength(1);
    });

    it('surfaces a 429 with a long Retry-After as RateLimited carrying retryAfter', async () => {
      const { calls, result } = await search(
        { query: 'a' },
        res('slow down', { status: 429, headers: { 'retry-after': '120' } }),
      );
      expect(errorOf(result)).toMatchObject({
        code: JsonRpcErrorCode.RateLimited,
        data: { retryAfter: 120 },
      });
      expect(calls).toHaveLength(1);
    });

    it('does not follow the 301 that a blank q would have drawn', async () => {
      const { calls, result } = await search(
        { query: 'a' },
        res(null, { status: 301, headers: { location: 'https://oeis.org/' } }),
      );
      expect(result.isError).toBe(true);
      expect(calls).toHaveLength(1);
    });

    describe('retried classes', () => {
      beforeEach(() => {
        vi.useFakeTimers();
      });
      afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
      });

      const run = async (steps: ReturnType<typeof res>[]) => {
        const { calls, service } = serviceOver(...steps);
        holder.service = service;
        const result = await withBackoff(runToolContract(oeisSearchSequences, { query: 'a' }));
        return { calls, result };
      };

      it('retries a 5xx and then reports ServiceUnavailable with the attempt count', async () => {
        const { calls, result } = await run([res('oops', { status: 502 })]);
        expect(errorOf(result)).toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: { retryAttempts: 3 },
        });
        expect(calls).toHaveLength(3);
      });

      it('recovers when a 503 is followed by a good page', async () => {
        const { calls, result } = await run([
          res('oops', { status: 503 }),
          page(resultsSearchPage),
        ]);
        expect(result.isError).toBeUndefined();
        expect(rows(result)).toHaveLength(2);
        expect(calls).toHaveLength(2);
      });

      it('reports an HTML maintenance page as retryable upstream_unparseable', async () => {
        const { calls, result } = await run([res(htmlMaintenanceBody, { status: 200 })]);
        expect(errorOf(result)).toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: { reason: 'upstream_unparseable', retryAttempts: 3 },
        });
        expect(calls).toHaveLength(3);
      });

      it('reports an empty body as upstream_unparseable', async () => {
        const { result } = await run([res('', { status: 200 })]);
        expect(errorOf(result).data).toMatchObject({ reason: 'upstream_unparseable' });
      });

      it('maps a network failure to "oeis.org is unreachable"', async () => {
        const { result } = await run([new TypeError('fetch failed')]);
        expect(errorOf(result).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
        expect(errorOf(result).message).toContain('oeis.org is unreachable.');
      });

      it('maps the per-attempt timer firing to Timeout', async () => {
        vi.spyOn(AbortSignal, 'timeout').mockImplementation(() =>
          AbortSignal.abort(new DOMException('timed out', 'TimeoutError')),
        );
        const { result } = await run([new DOMException('timed out', 'TimeoutError')]);
        expect(errorOf(result).code).toBe(JsonRpcErrorCode.Timeout);
        expect(errorOf(result).message).toContain('OEIS did not answer within 15 s.');
      });
    });

    it('settles a call aborted mid-request as RequestCancelled', async () => {
      const controller = new AbortController();
      const { service } = serviceOver(async () => {
        controller.abort();
        throw new Error('socket closed');
      });
      holder.service = service;
      const result = await runToolContract(
        oeisSearchSequences,
        { query: 'a' },
        { context: { signal: controller.signal } },
      );
      expect(result.isError).toBe(true);
      expect(errorOf(result).code).toBe(JsonRpcErrorCode.RequestCancelled);
    });

    it('sheds a queued call through the pacer_shed contract: RateLimited, retryable, with recovery', async () => {
      const pacer = createPacer({
        name: 'oeis-search-tool-test',
        minStartGapMs: 10_000,
        maxConcurrent: 1,
      });
      try {
        const { calls, fetch } = scriptedFetch(page(resultsSearchPage));
        holder.service = new OeisService({ fetch, pacer, queueMaxWaitMs: 1_000 });
        const first = await runToolContract(oeisSearchSequences, { query: 'catalan' });
        expect(first.isError).toBeUndefined();
        const shed = await runToolContract(oeisSearchSequences, { query: 'fibonacci' });
        expect(shed.isError).toBe(true);
        expect(errorOf(shed)).toMatchObject({
          code: JsonRpcErrorCode.RateLimited,
          data: {
            reason: 'pacer_shed',
            retryAfter: expect.anything(),
            recovery: { hint: expect.stringContaining('oeis_search_sequences again') },
          },
        });
        expect(textOf(shed)).toContain('reason pacer_shed');
        expect(calls).toHaveLength(1);
      } finally {
        pacer.dispose();
      }
    });

    it('declares query_rejected, pacer_shed, and upstream_rate_limited as service errors', () => {
      expect(oeisSearchSequences.errors).toEqual([
        expect.objectContaining({
          reason: 'query_rejected',
          code: JsonRpcErrorCode.ValidationError,
          retryable: false,
          thrownBy: 'service',
          recovery: expect.stringContaining('oeis_search_sequences'),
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
          recovery: expect.stringContaining('oeis_search_sequences again'),
        }),
      ]);
    });
  });

  describe('partial rows', () => {
    it('keeps a row with no keywords and no terms and renders them as none', async () => {
      const { result } = await search(
        { query: 'a' },
        page(
          searchPageText({
            query: 'a',
            status: 'Showing 1-1 of 1',
            records: [
              {
                aNumber: 'A388000',
                name: 'Sparse entry.',
                terms: [],
                offset: '1,1',
                keywords: '',
              },
            ],
          }),
        ),
      );
      expect(rows(result)[0]).toMatchObject({ aNumber: 'A388000', terms: [], keywords: [] });
      const text = textOf(result);
      expect(text).toContain('**Terms:** none listed');
      expect(text).toContain('**Keywords:** none');
    });

    it('lists a reserved row, which has no %O offset, beside ordinary rows instead of failing the page', async () => {
      const body = searchPageText({
        query: 'keyword:allocated',
        status: 'Showing 1-2 of 2',
        records: [moebiusSearchRecord, reservedSearchRecordText()],
      });
      const { result } = await search({ query: 'keyword:allocated', sort: 'created' }, page(body));
      expect(result.isError).toBeUndefined();
      expect(rows(result).map((row) => row.aNumber)).toEqual(['A008683', 'A397217']);
      expect(rows(result)[1]).toMatchObject({ terms: [], keywords: ['allocated'] });
      expect(rows(result)[1]).not.toHaveProperty('offset');
      expect(rows(result)[1]).not.toHaveProperty('firstIndex');
      const text = textOf(result);
      expect(text).toContain('**Offset:** 1,1 (first term is a(1))');
      expect(text).toContain('**Offset:** none (reserved or recycled A-number)');
    });
  });

  describe('format', () => {
    it('carries the rank, A-number, name, terms, offset, keywords, and URL of every row', async () => {
      const { result } = await search({ query: '1,2,5,14,42,132,429' }, page(resultsSearchPage));
      const text = textOf(result);
      expect(text).toContain('# OEIS search results (start 0, sort relevance)');
      rows(result).forEach((row, i) => {
        expect(text).toContain(`## ${i + 1}. ${row.aNumber}: \`${row.name}\``);
        expect(text).toContain(`**Terms:** ${row.terms.join(', ')}`);
        expect(text).toContain(`**Offset:** ${row.offset} (first term is a(${row.firstIndex}))`);
        expect(text).toContain(`**Keywords:** ${row.keywords.join(', ')}`);
        expect(text).toContain(`**Author:** \`${row.author}\``);
        expect(text).toContain(`**Legacy IDs:** ${row.legacyIds?.join(', ')}`);
        expect(text).toContain(`**Modified:** ${row.modified}`);
        expect(text).toContain(`**URL:** ${row.url}`);
      });
    });

    it('renders each row name and author verbatim and inert, as a markdown renderer shows them', async () => {
      const factorial =
        'Factorial numbers: n! = 1*2*3*4*...*n (order of symmetric group S_n, number of permutations of n letters).';
      const hostile =
        '1. `23`14, ``` [ref]: https://e.example [x](https://e.example) <img src=x> ~~x~~';
      const body = searchPageText({
        query: 'factorial',
        status: 'Showing 1-2 of 2',
        records: [
          { ...moebiusSearchRecord, aNumber: 'A000142', name: factorial },
          { ...moebiusSearchRecord, aNumber: 'A000110', name: hostile },
        ],
      });
      const { result } = await search({ query: 'factorial' }, page(body));
      expect(rows(result).map((row) => row.name)).toEqual([factorial, hostile]);
      const { html, text } = render(textOf(result));
      expect(headings(html)).toEqual([
        'h1 OEIS search results (start 0, sort relevance)',
        `h2 1. A000142: ${factorial}`,
        `h2 2. A000110: ${hostile}`,
      ]);
      expect(text).toContain('Author: _N. J. A. Sloane_, Apr 30 1991');
      for (const tag of ['em', 'del', 'img', 'ol']) expect(elements(html, tag), tag).toEqual([]);
      expect(html).not.toMatch(/(?:href|src)="[^"]*e\.example/);
    });

    it('numbers ranks from start and names the sort and the next page', async () => {
      const { result } = await search(
        { query: 'a', sort: 'created', start: 20 },
        page(syntheticSearchPage({ count: 10, firstRow: 21, total: 60 })),
      );
      const text = textOf(result);
      expect(text).toContain('# OEIS search results (start 20, sort created)');
      expect(text).toContain('## 21. A100000: `Synthetic 0.`');
      expect(text).toContain('## 30. A100009: `Synthetic 9.`');
      expect(text).toContain('**Next page:** call again with start 30.');
    });

    it('prints the zero-result heading and the guidance from the enrichment block', async () => {
      const { result } = await search({ query: 'kewyord:core' }, page(noResultsSearchPage));
      const text = textOf(result);
      expect(text).toContain('# OEIS search results (start 0, sort relevance)');
      expect(text).toContain('No sequences on this page.');
      expect(text).toContain(String(structured(result).notice));
    });

    it('omits the next-page line when there is no nextStart', async () => {
      const { result } = await search(
        { query: 'a' },
        page(syntheticSearchPage({ count: 2, total: 2 })),
      );
      expect(textOf(result)).not.toContain('Next page');
    });

    it('flattens CR/LF in every inline slot of a hand-built output', () => {
      const blocks = oeisSearchSequences.format?.({
        results: [
          {
            aNumber: 'A000001',
            name: 'a\nb\r\nc',
            terms: ['1', '2\n3'],
            offset: '0,1\n# x',
            firstIndex: 0,
            keywords: ['nonn\n## y', 'easy'],
            url: 'https://oeis.org/A000001',
          },
        ],
        start: 10,
        sort: 'number',
      });
      const text = blocksText(blocks);
      expect(text).toContain('## 11. A000001: `a b c`');
      expect(text).toContain('**Terms:** 1, 2 3');
      expect(text).toContain('**Offset:** 0,1 # x (first term is a(0))');
      expect(text).toContain('**Keywords:** nonn ## y, easy');
      expect(text.split('\n').filter((line) => line.startsWith('#'))).toEqual([
        '# OEIS search results (start 10, sort number)',
        '## 11. A000001: `a b c`',
      ]);
    });

    it('renders nextStart only when present', () => {
      const base = { results: [], start: 20, sort: 'relevance' as const };
      expect(blocksText(oeisSearchSequences.format?.(base))).not.toContain('Next page');
      expect(blocksText(oeisSearchSequences.format?.({ ...base, nextStart: 30 }))).toContain(
        '**Next page:** call again with start 30.',
      );
    });

    it('renders rows without author, modified, or legacyIds as the summary lines alone', () => {
      const text = blocksText(
        oeisSearchSequences.format?.({
          results: [
            {
              aNumber: 'A000045',
              name: 'Fibonacci numbers.',
              terms: ['0', '1', '1'],
              offset: '0,4',
              firstIndex: 0,
              keywords: ['nonn', 'core'],
              url: 'https://oeis.org/A000045',
            },
            {
              aNumber: 'A397217',
              name: 'allocated for Jane Doe',
              terms: [],
              keywords: ['allocated'],
              url: 'https://oeis.org/A397217',
            },
          ],
          start: 0,
          nextStart: 10,
          sort: 'modified',
        }),
      );
      expect(text).toBe(
        [
          '# OEIS search results (start 0, sort modified)',
          '',
          '## 1. A000045: `Fibonacci numbers.`',
          '**Terms:** 0, 1, 1',
          '**Offset:** 0,4 (first term is a(0))',
          '**Keywords:** nonn, core',
          '**URL:** https://oeis.org/A000045',
          '',
          '## 2. A397217: `allocated for Jane Doe`',
          '**Terms:** none listed',
          '**Offset:** none (reserved or recycled A-number)',
          '**Keywords:** allocated',
          '**URL:** https://oeis.org/A397217',
          '',
          '**Next page:** call again with start 10.',
        ].join('\n'),
      );
    });
  });

  describe('echo reading', () => {
    /**
     * Asserts `readEcho` takes time linear in its input: each doubling of `shape` from `from`
     * characters to 64 times that stays under the CPU bound before the next size is tried, and over
     * the full span the cost grows less than 256-fold (64-fold when linear, 4,096-fold when
     * quadratic).
     */
    function expectLinear(
      shape: (chars: number) => string | readonly [echo: string, query: string],
      from: number,
    ) {
      const REPEAT = 20;
      const SAMPLES = 3;
      const fastest: number[] = [];
      const run = (input: string | readonly [string, string]) =>
        typeof input === 'string' ? readEcho(input) : readEcho(input[0], input[1]);
      run(shape(from));
      for (let chars = from; chars <= from * 64; chars *= 2) {
        const input = shape(chars);
        const spent = Array.from({ length: SAMPLES }, () =>
          cpuMs(() => {
            for (let i = 0; i < REPEAT; i++) run(input);
          }),
        );
        const ms = Math.min(...spent);
        expect(ms, `${chars} characters`).toBeLessThan(1_000);
        fastest.push(ms);
      }
      expect((fastest.at(-1) ?? Number.NaN) / (fastest[0] ?? Number.NaN)).toBeLessThan(256);
    }

    /**
     * Echo shapes sized to `chars`: a digit run carries the full 64× span from 5,000 characters; the
     * others stop at 64,000, below Bun's regex slow-mode switch.
     */
    it.each<[string, (chars: number) => string, number]>([
      ['a digit run', (chars) => '9'.repeat(chars), 5_000],
      ['a term list with no last term', (chars) => `seq:${'1,'.repeat(chars / 2)}`, 1_000],
      ['adjacent term tokens', (chars) => '1 '.repeat(chars / 2), 1_000],
      ['signed: runs of wildcards', (chars) => 'signed:_,-1 '.repeat(chars / 12), 1_000],
      ['an unclosed quote', (chars) => `"${'1 '.repeat(chars / 2)}`, 1_000],
      ['alternating quotes', (chars) => '"a'.repeat(chars / 2), 1_000],
      ['repeated prefixes', (chars) => 'seq:'.repeat(chars / 4), 1_000],
      ['one long line, then a line break', (chars) => `${'§1 x'.repeat(chars / 4)}\ny`, 1_000],
      [
        'line breaks interleaved with blank space after a term',
        (chars) => `1${'  \r\n'.repeat(chars / 4)}`,
        1_000,
      ],
    ])(
      'reads an echo of %s in linear time',
      (_shape, shape, from) => {
        expectLinear(shape, from);
      },
      0,
    );

    it.each<[string, (chars: number) => readonly [string, string], number]>([
      [
        'mismatched numeric query and echo',
        (chars) => ['2 '.repeat(chars / 2), '1 '.repeat(chars / 2)],
        1_000,
      ],
      [
        'repeated #n tokens matching the echo',
        (chars) => ['1 '.repeat(chars / 2), '#1 '.repeat(chars / 3)],
        1_000,
      ],
      [
        'unclosed quote in query',
        (chars) => ['1 '.repeat(chars / 2), `"${'#1 '.repeat(chars / 3)}`],
        1_000,
      ],
    ])(
      'aligns %s in linear time',
      (_label, shape, from) => {
        expectLinear(shape, from);
      },
      0,
    );

    it('scans unknownPrefixes (closed and unclosed quotes) in linear time across a 64x span', {
      timeout: 0,
    }, () => {
      const shapes: readonly {
        build: (chars: number) => string;
        expected: string[];
      }[] = [
        { build: (chars) => `"${'foo:bar '.repeat(Math.floor(chars / 8))}`, expected: [] },
        { build: (chars) => '"a:b'.repeat(Math.floor(chars / 4)), expected: ['a'] },
        { build: (chars) => `${'…'.repeat(chars)}\ny`, expected: [] },
        { build: (chars) => `foo:x${'  \r\n'.repeat(Math.floor(chars / 4))}`, expected: ['foo'] },
        { build: (chars) => `"${'…'.repeat(chars)}\ny`, expected: [] },
        {
          build: (chars) => `bar:1 "${'  \r\n'.repeat(Math.floor(chars / 4))}baz:2`,
          expected: ['bar'],
        },
      ];
      const sizes = [1_000, 8_000, 64_000];
      const SPAN = 64;
      const SAMPLES = 5;
      const REPEAT = 5;
      const inputs = sizes.map((n) => shapes.map((s) => s.build(n)));

      for (const group of inputs) {
        group.forEach((query, idx) => {
          expect(unknownPrefixes(query)).toEqual(shapes[idx]?.expected);
        });
      }

      const spent = sizes.map((): number[] => []);
      for (let sample = 0; sample < SAMPLES; sample++) {
        inputs.forEach((group, idx) => {
          spent[idx]?.push(
            cpuMs(() => {
              for (let r = 0; r < REPEAT; r++) {
                for (const query of group) unknownPrefixes(query);
              }
            }),
          );
        });
      }

      const fastest = spent.map((s) => Math.min(...s));
      const smallest = fastest[0] ?? Number.NaN;
      const largest = fastest.at(-1) ?? Number.NaN;
      expect(largest / Math.max(smallest, 0.05)).toBeLessThan(SPAN * 4);
      expect(largest / REPEAT).toBeLessThan(150);
    });
  });
});

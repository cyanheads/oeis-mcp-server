/**
 * @fileoverview Tests for oeis_get_terms through the tool contract over a real OeisService with a
 * scripted fetch: A-number, fromIndex, and limit input with blank form-client values; the b-file
 * request (a whole 206, a b-file served without ranges and cut at 1 MiB), ranged pages past the
 * first 1 MiB (If-Range, joins, the unreached and skipped-line notices, failures on a page
 * request), the data-line fallback on a missing b-file, the cached-record routes that skip the
 * b-file request, the sequence_not_found, pacer_shed, and upstream_rate_limited contracts, slicing
 * and nextFromIndex, every notice, required enrichment on the zero-result and under-cap pages,
 * upstream failure classes, and `format()` parity with `structuredContent`.
 * @module tests/tools/oeis-get-terms.tool.test
 */

import { validateDefinitions, z } from '@cyanheads/mcp-ts-core';
import { createCanvasService, type DataCanvas } from '@cyanheads/mcp-ts-core/canvas';
import { parseConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode, validationError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { createPacer } from '@cyanheads/mcp-ts-core/utils';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildOeisDataframeDescribe } from '@/mcp-server/tools/definitions/oeis-dataframe-describe.tool.js';
import { buildOeisDataframeQuery } from '@/mcp-server/tools/definitions/oeis-dataframe-query.tool.js';
import {
  buildOeisGetTerms,
  oeisGetTerms,
} from '@/mcp-server/tools/definitions/oeis-get-terms.tool.js';
import { setCanvas } from '@/services/canvas-accessor.js';
import { OeisService } from '@/services/oeis/oeis-service.js';
import {
  bFileText,
  fibonacciBFile,
  fibonacciRecordJson,
  fixedWidthBFile,
  htmlMaintenanceBody,
  longLineBFile,
  minimalRecordJson,
  oversizedBFile,
  type RawRecord,
  recordBody,
  recordWith,
  reservedRecordJson,
  SIGMA_ETAG,
  searchPageText,
  sigmaBFile,
  sigmaOf,
  steppedBFile,
  synthesizedBFile,
  trailingCommentsBFile,
} from '../fixtures/oeis-upstream.js';
import { elements, headings, render } from '../fixtures/rendered-markdown.js';
import { hang, rangedFile, res, scriptedFetch } from '../fixtures/scripted-fetch.js';
import { blocksText, immediatePacer, serviceOver, withBackoff } from '../fixtures/tool-service.js';

const holder = vi.hoisted(() => ({ service: undefined as unknown }));
vi.mock('@/services/oeis/oeis-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/oeis/oeis-service.js')>()),
  getOeisService: () => holder.service,
}));

type Result = Awaited<ReturnType<typeof runToolContract>>;
type Term = { n: number; value: string };

const FIB_BFILE_URL = 'https://oeis.org/A000045/b000045.txt';
const SIGMA_BFILE_URL = 'https://oeis.org/A000203/b000203.txt';
const ONE_MIB = 1_048_576;

const record = (raw: RawRecord = fibonacciRecordJson) =>
  res(recordBody(raw), { status: 200, headers: { 'content-type': 'application/json' } });
const missing = () => res('<html>Not found</html>', { status: 404 });
const bFile = (body: string, headers: Record<string, string> = {}) =>
  res(body, { status: 200, headers: { 'content-type': 'text/plain', ...headers } });
const bFilePartial = (body: string, total = body.length) =>
  res(body, {
    status: 206,
    headers: {
      'content-range': `bytes 0-${body.length - 1}/${total}`,
      'content-type': 'text/plain',
    },
  });

async function getTerms(
  input: Record<string, unknown>,
  ...steps: ReturnType<typeof res>[]
): Promise<{ calls: ReturnType<typeof serviceOver>['calls']; result: Result }> {
  const { calls, service } = serviceOver(...steps);
  holder.service = service;
  return { calls, result: await runToolContract(oeisGetTerms, input as never) };
}

const structured = (result: Result) => result.structuredContent as Record<string, unknown>;
const terms = (result: Result) => structured(result).terms as Term[];
const ns = (result: Result) => terms(result).map((term) => term.n);
const textOf = (result: Result) =>
  result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
const errorOf = (result: Result) =>
  structured(result).error as { code: number; data: Record<string, unknown>; message: string };

afterEach(() => {
  holder.service = undefined;
});

describe('oeis_get_terms', () => {
  describe('input', () => {
    it('normalizes every accepted A-number form to the zero-padded one', () => {
      for (const given of ['A000045', 'a000045', 'A45', '45', ' 45 ', 'https://oeis.org/A000045']) {
        expect(oeisGetTerms.input.parse({ aNumber: given }).aNumber).toBe('A000045');
      }
      expect(oeisGetTerms.input.parse({ aNumber: 'oeis.org/A000045/b000045.txt' }).aNumber).toBe(
        'A000045',
      );
      expect(oeisGetTerms.input.parse({ aNumber: 'A1234567' }).aNumber).toBe('A1234567');
    });

    it.each(['M1459', 'N0256', '', 'A', 'A12345678', 'abc', 'A00004x', '-5'])(
      'rejects the A-number %j',
      (aNumber) => {
        expect(oeisGetTerms.input.safeParse({ aNumber }).success).toBe(false);
      },
    );

    it('rejects a missing or non-string A-number', () => {
      expect(oeisGetTerms.input.safeParse({}).success).toBe(false);
      expect(oeisGetTerms.input.safeParse({ aNumber: 45 }).success).toBe(false);
      expect(oeisGetTerms.input.safeParse({ aNumber: null }).success).toBe(false);
    });

    it('defaults limit to 100 and leaves fromIndex unset', () => {
      const parsed = oeisGetTerms.input.parse({ aNumber: 'A45' });
      expect(parsed.limit).toBe(100);
      expect(parsed.fromIndex).toBeUndefined();
    });

    it('reads blank fromIndex and limit (form clients send "") as unset and the default', () => {
      for (const blank of ['', '  ', '\t']) {
        const parsed = oeisGetTerms.input.parse({ aNumber: 'A45', fromIndex: blank, limit: blank });
        expect(parsed.limit).toBe(100);
        expect(parsed.fromIndex).toBeUndefined();
      }
    });

    it.each([1, 100, 1000, 25_000])('accepts limit %i', (limit) => {
      expect(oeisGetTerms.input.parse({ aNumber: 'A45', limit }).limit).toBe(limit);
    });

    it.each([25_001, 200_000, Number.MAX_SAFE_INTEGER])(
      'accepts limit %i past the 25,000-term cap, unclamped by the schema',
      (limit) => {
        expect(oeisGetTerms.input.parse({ aNumber: 'A45', limit }).limit).toBe(limit);
      },
    );

    it.each([
      ['50', 50],
      [' 50 ', 50],
      ['9007199254740991', Number.MAX_SAFE_INTEGER],
    ])('accepts canonical integer string limit %j as %i', (limit, expected) => {
      expect(oeisGetTerms.input.parse({ aNumber: 'A45', limit }).limit).toBe(expected);
    });

    it.each([
      ['zero', 0],
      ['zero string', '0'],
      ['negative', -1],
      ['past the safe-integer bound', Number.MAX_SAFE_INTEGER + 1],
      ['unsafe integer string', '9007199254740992'],
      ['fractional', 10.5],
      ['fractional string', '50.5'],
      ['scientific notation string', '1e2'],
      ['leading-plus string', '+5'],
      ['leading-zero string', '05'],
      ['negative-zero string', '-0'],
      ['non-numeric string', 'abc'],
      ['null', null],
    ])('rejects limit that is %s', (_label, limit) => {
      expect(oeisGetTerms.input.safeParse({ aNumber: 'A45', limit }).success).toBe(false);
    });

    it.each([0, -1, 10.5, Number.MAX_SAFE_INTEGER + 1])(
      'answers limit %d with invalid_arguments and no request',
      async (limit) => {
        const { calls, result } = await getTerms({ aNumber: 'A45', limit }, bFile(fibonacciBFile));
        expect(result.isError).toBe(true);
        expect(errorOf(result)).toMatchObject({
          code: JsonRpcErrorCode.InvalidParams,
          data: { reason: 'invalid_arguments' },
        });
        expect(errorOf(result).message).toContain('limit');
        expect(calls).toHaveLength(0);
      },
    );

    it('advertises limit as a positive integer with the safe-integer bound as its only ceiling', () => {
      const limit = z.toJSONSchema(oeisGetTerms.input, { io: 'input', unrepresentable: 'any' })
        .properties?.limit;
      expect(limit).toMatchObject({
        type: 'integer',
        minimum: 1,
        maximum: Number.MAX_SAFE_INTEGER,
        default: 100,
      });
      expect(oeisGetTerms.input.shape.limit.description).toContain(
        'One call returns at most 25,000, so a larger limit is served as 25,000.',
      );
    });

    it.each([0, 5, -3, 100_000])('accepts the integer fromIndex %i', (fromIndex) => {
      expect(oeisGetTerms.input.parse({ aNumber: 'A45', fromIndex }).fromIndex).toBe(fromIndex);
    });

    it.each([
      ['5', 5],
      ['-5', -5],
      [' 0 ', 0],
    ])('accepts canonical integer string fromIndex %j as %i', (fromIndex, expected) => {
      expect(oeisGetTerms.input.parse({ aNumber: 'A45', fromIndex }).fromIndex).toBe(expected);
    });

    it.each([
      ['fractional', 1.5],
      ['fractional string', '5.5'],
      ['non-canonical numeric string', '-0'],
      ['leading-plus string', '+5'],
      ['leading-zero string', '05'],
      ['unsafe integer string', '9007199254740993'],
      ['null', null],
      ['a word', 'start'],
    ])('rejects fromIndex that is %s', (_label, fromIndex) => {
      expect(oeisGetTerms.input.safeParse({ aNumber: 'A45', fromIndex }).success).toBe(false);
    });

    it('accepts combined string inputs and null optionals through the contract', async () => {
      const { result } = await getTerms(
        { aNumber: '45', limit: '50', fromIndex: '-5' },
        bFile(fibonacciBFile),
      );
      expect(result.isError).toBeUndefined();
      expect(structured(result)).toMatchObject({ aNumber: 'A000045', cap: 50 });
      expect(ns(result)).toEqual(Array.from({ length: 15 }, (_, i) => i));

      const withNulls = await getTerms(
        { aNumber: '45', limit: null, fromIndex: null },
        bFile(fibonacciBFile),
      );
      expect(withNulls.result.isError).toBeUndefined();
      expect(structured(withNulls.result)).toMatchObject({ cap: 100 });
    });

    it('answers a rejected A-number with invalid_arguments and no request', async () => {
      const { calls, result } = await getTerms({ aNumber: 'M1459' }, bFile(fibonacciBFile));
      expect(result.isError).toBe(true);
      expect(errorOf(result)).toMatchObject({
        code: JsonRpcErrorCode.InvalidParams,
        data: { reason: 'invalid_arguments' },
      });
      expect(calls).toHaveLength(0);
    });

    it('runs a form-client payload as the defaults', async () => {
      const { result } = await getTerms(
        { aNumber: '45', fromIndex: '', limit: '' },
        bFile(fibonacciBFile),
      );
      expect(result.isError).toBeUndefined();
      expect(ns(result)).toEqual(Array.from({ length: 15 }, (_, i) => i));
      expect(structured(result)).toMatchObject({ cap: 100 });
    });
  });

  describe('b-file route', () => {
    it('requests only the canonical b-file, with a 1 MiB Range, when nothing is cached', async () => {
      const { calls, result } = await getTerms({ aNumber: 'A45' }, bFile(fibonacciBFile));
      expect(result.isError).toBeUndefined();
      expect(calls).toHaveLength(1);
      expect(calls[0]?.url).toBe(FIB_BFILE_URL);
      expect(calls[0]?.headers.get('range')).toBe(`bytes=0-${ONE_MIB - 1}`);
      expect(calls[0]?.headers.get('if-range')).toBeNull();
      expect(calls[0]?.init.redirect).toBe('manual');
    });

    it('returns the terms of a complete 200 b-file with their indices', async () => {
      const { result } = await getTerms({ aNumber: 'A000045' }, bFile(fibonacciBFile));
      expect(structured(result)).toMatchObject({
        aNumber: 'A000045',
        source: 'bfile',
        firstAvailableIndex: 0,
        lastAvailableIndex: 14,
        bFileUrl: FIB_BFILE_URL,
        bFileCut: false,
        url: 'https://oeis.org/A000045',
      });
      expect(structured(result)).not.toHaveProperty('nextFromIndex');
      expect(structured(result)).not.toHaveProperty('bFileSizeInBytes');
      expect(terms(result).slice(0, 4)).toEqual([
        { n: 0, value: '0' },
        { n: 1, value: '1' },
        { n: 2, value: '1' },
        { n: 3, value: '2' },
      ]);
      expect(terms(result).at(-1)).toEqual({ n: 14, value: '377' });
    });

    it('reports the full size from Content-Length on a 200', async () => {
      const { result } = await getTerms(
        { aNumber: 'A000045' },
        bFile(fibonacciBFile, { 'content-length': String(fibonacciBFile.length) }),
      );
      expect(structured(result)).toMatchObject({
        bFileSizeInBytes: fibonacciBFile.length,
        bFileCut: false,
      });
    });

    it('starts at the first index a b-file carries when that is not 0', async () => {
      const { result } = await getTerms(
        { aNumber: 'A000045' },
        bFile(bFileText(['2', '3', '5'], 1)),
      );
      expect(ns(result)).toEqual([1, 2, 3]);
      expect(structured(result)).toMatchObject({ firstAvailableIndex: 1, lastAvailableIndex: 3 });
    });

    it('keeps signs and values beyond 2^53 as exact decimal strings', async () => {
      const big = '123456789012345678901234567890';
      const { result } = await getTerms(
        { aNumber: 'A000045' },
        bFile(bFileText(['-1', big, `-${big}`, '9007199254740993'])),
      );
      expect(terms(result).map((term) => term.value)).toEqual([
        '-1',
        big,
        `-${big}`,
        '9007199254740993',
      ]);
    });

    it('parses tab separators, CRLF line ends, and padding, and skips comments and junk lines', async () => {
      const body = [
        '# Table of n, a(n) for n = 0..5',
        '',
        '0\t10',
        '  1   20  ',
        '2 30\r',
        'not a term line',
        '3 40 50',
        '3.5 7',
        '#4 99',
        '9007199254740993 5',
        '4 -50',
        '',
      ].join('\n');
      const { result } = await getTerms({ aNumber: 'A000045' }, bFile(body));
      expect(terms(result)).toEqual([
        { n: 0, value: '10' },
        { n: 1, value: '20' },
        { n: 2, value: '30' },
        { n: 4, value: '-50' },
      ]);
      expect(structured(result).notice).toBe(
        `The part of the b-file this slice comes from has 4 lines that are not n a(n) pairs; they were skipped, so terms may be missing. The file is at ${FIB_BFILE_URL}.`,
      );
    });

    it('serves the pairs around a malformed line with a notice that names it, from cache on a repeat', async () => {
      const { service, calls } = serviceOver(bFile('0 0\n1 1\n2 unavailable\n3 2\n'));
      holder.service = service;
      const notice = `The part of the b-file this slice comes from has 1 line that is not an n a(n) pair; it was skipped, so a term may be missing. The file is at ${FIB_BFILE_URL}.`;
      for (let call = 0; call < 2; call++) {
        const result = await runToolContract(oeisGetTerms, { aNumber: 'A000045' });
        expect(result.isError).toBeUndefined();
        expect(terms(result)).toEqual([
          { n: 0, value: '0' },
          { n: 1, value: '1' },
          { n: 3, value: '2' },
        ]);
        expect(structured(result)).toMatchObject({
          source: 'bfile',
          lastAvailableIndex: 3,
          truncated: false,
          notice,
        });
        expect(textOf(result)).toContain(notice);
      }
      expect(calls).toHaveLength(1);
    });

    it('serves a 206 b-file whole and reports the size from Content-Range', async () => {
      const body = bFileText(Array.from({ length: 300 }, (_, i) => String(i * i)));
      const { result } = await getTerms({ aNumber: 'A000045', limit: 1000 }, bFilePartial(body));
      expect(terms(result)).toHaveLength(300);
      expect(structured(result)).toMatchObject({
        source: 'bfile',
        lastAvailableIndex: 299,
        bFileSizeInBytes: body.length,
        bFileCut: false,
      });
    });

    it('marks a 206 b-file whose Content-Range total exceeds what was read as cut', async () => {
      const body = bFileText(Array.from({ length: 50 }, (_, i) => String(i)));
      const { result } = await getTerms(
        { aNumber: 'A000045' },
        bFilePartial(body, body.length + 429_385),
      );
      expect(structured(result)).toMatchObject({
        bFileCut: true,
        lastAvailableIndex: 49,
        bFileSizeInBytes: body.length + 429_385,
      });
      expect(structured(result).notice).toBe(
        `Only the first 1 MiB of the b-file was read; terms past n = 49 are at ${FIB_BFILE_URL}.`,
      );
    });

    it('pages through a 206 b-file with nextFromIndex from one upstream request', async () => {
      const body = bFileText(Array.from({ length: 25 }, (_, i) => String(i + 100)));
      const { service, calls } = serviceOver(bFilePartial(body));
      holder.service = service;

      const first = await runToolContract(oeisGetTerms, { aNumber: 'A45', limit: 10 });
      expect(ns(first)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
      expect(structured(first)).toMatchObject({
        nextFromIndex: 10,
        truncated: true,
        shown: 10,
        cap: 10,
      });
      const second = await runToolContract(oeisGetTerms, {
        aNumber: 'A45',
        limit: 10,
        fromIndex: 10,
      });
      expect(ns(second)).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
      expect(structured(second)).toMatchObject({ nextFromIndex: 20, firstAvailableIndex: 0 });
      const third = await runToolContract(oeisGetTerms, {
        aNumber: 'A45',
        limit: 10,
        fromIndex: 20,
      });
      expect(ns(third)).toEqual([20, 21, 22, 23, 24]);
      expect(structured(third)).not.toHaveProperty('nextFromIndex');
      expect(structured(third)).toMatchObject({ truncated: false, shown: 5, cap: 10 });
      expect(calls).toHaveLength(1);
    });

    it('cuts a 200 b-file that ignores Range at 1 MiB and drops the partial last line', async () => {
      const { lines, text } = oversizedBFile();
      expect(text.length).toBeGreaterThan(ONE_MIB);
      const head = text.slice(0, ONE_MIB);
      const full = head.split('\n');
      full.pop();
      const lastFullN = full.length - 1;

      const { result } = await getTerms({ aNumber: 'A000045', limit: 1000 }, bFile(text));
      expect(result.isError).toBeUndefined();
      expect(structured(result)).toMatchObject({
        source: 'bfile',
        bFileCut: true,
        firstAvailableIndex: 0,
        lastAvailableIndex: lastFullN,
        nextFromIndex: 1000,
        truncated: true,
        shown: 1000,
        cap: 1000,
      });
      expect(terms(result)).toHaveLength(1000);
      expect(terms(result)[999]).toEqual({
        n: 999,
        value: String(lines[999]?.split(' ')[1]).trim(),
      });
      expect(String(structured(result).notice)).toContain(
        `Only the first 1 MiB of the b-file was read; terms past n = ${lastFullN} are at ${FIB_BFILE_URL}.`,
      );
      expect(String(structured(result).notice)).toContain(
        'More terms follow; call again with fromIndex 1000.',
      );
    });

    it('reaches the last whole term of the first 1 MiB and continues past it with nextFromIndex', async () => {
      const { text } = oversizedBFile();
      const head = text.slice(0, ONE_MIB).split('\n');
      head.pop();
      const lastFullN = head.length - 1;
      const { calls, result } = await getTerms(
        { aNumber: 'A000045', fromIndex: lastFullN - 1, limit: 2 },
        rangedFile({ body: text, etag: '"v1"' }).step,
      );
      expect(ns(result)).toEqual([lastFullN - 1, lastFullN]);
      expect(structured(result)).toMatchObject({
        bFileCut: true,
        lastAvailableIndex: lastFullN,
        nextFromIndex: lastFullN + 1,
        truncated: true,
        shown: 2,
      });
      expect(structured(result).notice).toBe(
        `More terms follow; call again with fromIndex ${lastFullN + 1}.`,
      );
      expect(calls).toHaveLength(1);
    });

    it('stops at the first 1 MiB of a b-file served without ranges, and points at its URL', async () => {
      const { text } = oversizedBFile();
      const head = text.slice(0, ONE_MIB).split('\n');
      head.pop();
      const lastFullN = head.length - 1;
      const { calls, result } = await getTerms(
        { aNumber: 'A000045', fromIndex: lastFullN - 1, limit: 1000 },
        bFile(text),
      );
      expect(ns(result)).toEqual([lastFullN - 1, lastFullN]);
      expect(structured(result)).toMatchObject({ bFileCut: true, truncated: false, shown: 2 });
      expect(structured(result)).not.toHaveProperty('nextFromIndex');
      expect(structured(result).notice).toBe(
        `Only the first 1 MiB of the b-file was read; terms past n = ${lastFullN} are at ${FIB_BFILE_URL}.`,
      );
      expect(calls).toHaveLength(1);
    });

    it('never says OEIS lacks a term past the first 1 MiB of a b-file served without ranges', async () => {
      const { text } = oversizedBFile();
      const head = text.slice(0, ONE_MIB).split('\n');
      head.pop();
      const lastFullN = head.length - 1;
      const { calls, result } = await getTerms(
        { aNumber: 'A000045', fromIndex: lastFullN + 5 },
        bFile(text),
      );
      expect(terms(result)).toEqual([]);
      expect(structured(result)).toMatchObject({ bFileCut: true, lastAvailableIndex: lastFullN });
      expect(structured(result).notice).toBe(
        `Only the first 1 MiB of the b-file was read; terms past n = ${lastFullN} are at ${FIB_BFILE_URL}.`,
      );
      expect(calls).toHaveLength(1);
    });

    it('reports the size of a cut 200 when Content-Length is present', async () => {
      const { text } = oversizedBFile();
      const { result } = await getTerms(
        { aNumber: 'A000045' },
        bFile(text, { 'content-length': String(text.length) }),
      );
      expect(structured(result)).toMatchObject({ bFileCut: true, bFileSizeInBytes: text.length });
    });

    it('serves a repeated call from the cached b-file without a second request', async () => {
      const { service, calls } = serviceOver(bFile(fibonacciBFile));
      holder.service = service;
      await runToolContract(oeisGetTerms, { aNumber: 'A45' });
      const again = await runToolContract(oeisGetTerms, { aNumber: 'A45', fromIndex: 10 });
      expect(ns(again)).toEqual([10, 11, 12, 13, 14]);
      expect(calls).toHaveLength(1);
    });
  });

  describe('b-file pages past the first 1 MiB', () => {
    const sigmaFile = () => rangedFile({ body: sigmaBFile(), etag: SIGMA_ETAG });
    /** The last whole line of A000203's first 1 MiB. */
    const PAGE0_LAST = 87_084;
    const sigmaTerms = (from: number, count: number) =>
      Array.from({ length: count }, (_, i) => ({ n: from + i, value: sigmaOf(from + i) }));

    it('fills the same 1000-term A000203 slice on cold and warm reads', async () => {
      const { service, calls } = serviceOver(sigmaFile().step);
      holder.service = service;
      for (let i = 0; i < 2; i++) {
        const result = await runToolContract(oeisGetTerms, {
          aNumber: 'A000203',
          fromIndex: 87_000,
          limit: 1000,
        });
        expect(structured(result)).toMatchObject({
          shown: 1000,
          nextFromIndex: 88_000,
          bFileCut: false,
          lastAvailableIndex: 100_000,
        });
        expect(terms(result)).toEqual(sigmaTerms(87_000, 1000));
        expect(textOf(result)).toContain(`a(87999) = ${sigmaOf(87_999)}`);
        expect(textOf(result)).toContain('Next slice:** call again with fromIndex 88000.');
        expect(calls).toHaveLength(2);
      }
    });

    const seamInput = { aNumber: 'A000203', fromIndex: 87_000, limit: 1000 };
    const shortNotice =
      'The next b-file part could not extend this slice; call again with fromIndex 87085.';
    const expectShortSeam = (result: Result) => {
      expect(result.isError).toBeUndefined();
      expect(terms(result)).toEqual(sigmaTerms(87_000, 85));
      expect(structured(result)).toMatchObject({
        bFileCut: true,
        lastAvailableIndex: 87_084,
        nextFromIndex: 87_085,
        truncated: true,
        shown: 85,
      });
      expect(structured(result).notice).toContain(shortNotice);
      expect(textOf(result)).toContain(shortNotice);
    };

    it.each([
      ['403', res(null, { status: 403 }), 2],
      ['429', res(null, { status: 429, headers: { 'retry-after': '120' } }), 2],
      ['503', res(null, { status: 503 }), 4],
      ['invalid range', res('garbage', { status: 206 }), 2],
    ] as const)('keeps the partial slice after an optional %s', async (_label, step, attempts) => {
      vi.useFakeTimers();
      try {
        const { service, calls } = serviceOver(sigmaFile().step, step);
        holder.service = service;
        expectShortSeam(await withBackoff(runToolContract(oeisGetTerms, seamInput)));
        expect(calls).toHaveLength(attempts);
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([
      ['a replaced b-file', bFile('1 999\n'), { status: 'ok', terms: [{ n: 1, value: '999' }] }],
      ['a removed b-file', missing(), { status: 'missing' }],
    ] as const)('keeps the original slice and caches %s', async (_label, replacement, cached) => {
      const { service, calls } = serviceOver(sigmaFile().step, replacement);
      holder.service = service;
      expectShortSeam(await runToolContract(oeisGetTerms, seamInput));
      expect(await service.getBFile('A000203', createMockContext())).toMatchObject(cached);
      expect(calls).toHaveLength(2);
    });

    it('invalidates the head after an optional response with a different ETag', async () => {
      const file = sigmaFile();
      const { service, calls } = serviceOver(
        file.step,
        (call) => {
          const response = file.step(call);
          response.headers.set('etag', '"wrong-etag"');
          return response;
        },
        file.step,
      );
      holder.service = service;
      expectShortSeam(await runToolContract(oeisGetTerms, seamInput));
      const refreshed = await runToolContract(oeisGetTerms, seamInput);
      expect(terms(refreshed)).toEqual(sigmaTerms(87_000, 1000));
      expect(calls.map(({ headers }) => headers.get('if-range'))).toEqual([
        null,
        SIGMA_ETAG,
        null,
        SIGMA_ETAG,
      ]);
    });

    it('keeps the cursor at a gap between parts and discloses the skipped malformed line', async () => {
      const body = sigmaBFile().replace('\n87085 ', '\nxxxxx ');
      const { service, calls } = serviceOver(rangedFile({ body, etag: '"gap"' }).step);
      holder.service = service;
      const result = await runToolContract(oeisGetTerms, seamInput);
      expectShortSeam(result);
      expect(structured(result).notice).toContain('has 1 line that is not an n a(n) pair');
      const next = await runToolContract(oeisGetTerms, { ...seamInput, fromIndex: 87_085 });
      expect(terms(next)).toEqual(sigmaTerms(87_086, 1000));
      expect(calls).toHaveLength(2);
    });

    it('ends a short slice if the next part has only overlap and comments', async () => {
      const { body, lastN } = trailingCommentsBFile();
      const { service, calls } = serviceOver(rangedFile({ body, etag: '"tail"' }).step);
      holder.service = service;
      const result = await runToolContract(oeisGetTerms, {
        aNumber: 'A000001',
        fromIndex: lastN - 1,
      });
      expect(ns(result)).toEqual([lastN - 1, lastN]);
      expect(structured(result)).toMatchObject({
        bFileCut: false,
        lastAvailableIndex: lastN,
        shown: 2,
      });
      expect(structured(result)).not.toHaveProperty('nextFromIndex');
      expect(calls).toHaveLength(2);
    });

    it('discloses a line too long to read at the optional part boundary', async () => {
      const { body, longN } = longLineBFile();
      const { service, calls } = serviceOver(rangedFile({ body, etag: '"long"' }).step);
      holder.service = service;
      const result = await runToolContract(oeisGetTerms, {
        aNumber: 'A000001',
        fromIndex: longN - 2,
        limit: 3,
      });
      expect(ns(result)).toEqual([longN - 2, longN - 1]);
      expect(structured(result)).toMatchObject({ shown: 2, nextFromIndex: longN });
      const message = 'A b-file line at the next part boundary is longer than the 4 KiB overlap';
      expect(structured(result).notice).toContain(message);
      expect(textOf(result)).toContain(message);
      expect(calls).toHaveLength(2);
    });

    it('keeps the same partial cursor on cold and warm reads of an all-malformed tail', async () => {
      const body = sigmaBFile();
      const tail = body.indexOf('\n87085 ') + 1;
      const malformed = `${body.slice(0, tail)}${'invalid pair\n'.repeat(1000)}`;
      const { service, calls } = serviceOver(
        rangedFile({ body: malformed, etag: '"bad-tail"' }).step,
      );
      holder.service = service;
      for (let call = 0; call < 2; call++) {
        const result = await runToolContract(oeisGetTerms, seamInput);
        expectShortSeam(result);
        expect(structured(result).notice).toContain('has 1000 lines that are not n a(n) pairs');
        expect(textOf(result)).toContain('has 1000 lines that are not n a(n) pairs');
        expect(textOf(result)).toContain(
          '**b-file may contain later terms:** yes, see the b-file URL',
        );
        expect(calls).toHaveLength(2);
      }
    });

    it('rethrows caller cancellation during optional I/O', async () => {
      const controller = new AbortController();
      const { calls, service } = serviceOver(sigmaFile().step, (call) => {
        controller.abort();
        return hang(call.init.signal);
      });
      holder.service = service;
      const result = await runToolContract(oeisGetTerms, seamInput, {
        context: { signal: controller.signal },
      });
      expect(errorOf(result).code).toBe(JsonRpcErrorCode.RequestCancelled);
      expect(calls).toHaveLength(2);
    });

    it('preserves the partial slice when the deadline cannot fit a paced optional read', async () => {
      vi.useFakeTimers();
      const pacer = createPacer({
        name: 'optional-page-test',
        minStartGapMs: 10_000,
        maxConcurrent: 1,
      });
      try {
        const { calls, fetch } = scriptedFetch(sigmaFile().step);
        const service = new OeisService({ fetch, pacer });
        const ctx = createMockContext();
        await service.getBFile('A000203', ctx);
        const read = await service.getBFile('A000203', ctx, {
          fromIndex: 87_000,
          limit: 1000,
          deadlineMs: 3000,
        });
        expect(read).toMatchObject({
          status: 'ok',
          cut: true,
          lastIndex: 87_084,
          nextIndex: 87_085,
          nextPartUnavailable: true,
        });
        expect(calls).toHaveLength(1);
      } finally {
        pacer.dispose();
        vi.useRealTimers();
      }
    });

    it('preserves the partial slice when the optional I/O runs into the shared deadline', async () => {
      vi.useFakeTimers();
      try {
        const started = Promise.withResolvers<void>();
        const { service, calls } = serviceOver(sigmaFile().step, (call) => {
          started.resolve();
          return hang(call.init.signal);
        });
        holder.service = service;
        const pending = runToolContract(oeisGetTerms, seamInput);
        await started.promise;
        await vi.advanceTimersByTimeAsync(50_000);
        expectShortSeam(await pending);
        expect(calls).toHaveLength(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([
      ['programmer', new Error('Unexpected pacer bug')],
      ['input', validationError('Invalid pacing input', { status: 400 })],
    ] as const)('propagates a %s failure from the optional read path', async (_label, error) => {
      const { fetch, calls } = scriptedFetch(sigmaFile().step);
      const pacer = immediatePacer();
      const service = new OeisService({ fetch, pacer });
      const ctx = createMockContext();
      await service.getBFile('A000203', ctx);
      vi.spyOn(pacer, 'run').mockRejectedValueOnce(error);
      await expect(
        service.getBFile('A000203', ctx, {
          fromIndex: 87_000,
          limit: 1000,
        }),
      ).rejects.toBe(error);
      expect(calls).toHaveLength(1);
    });

    it('reads A000203 at n = 99990–99994 with one ranged request past the first 1 MiB', async () => {
      const { calls, result } = await getTerms(
        { aNumber: 'A000203', fromIndex: 99_990, limit: 5 },
        sigmaFile().step,
      );
      expect(result.isError).toBeUndefined();
      expect(terms(result)).toEqual([
        { n: 99_990, value: '286416' },
        { n: 99_991, value: '99992' },
        { n: 99_992, value: '194400' },
        { n: 99_993, value: '133328' },
        { n: 99_994, value: '160254' },
      ]);
      expect(structured(result)).toMatchObject({
        source: 'bfile',
        firstAvailableIndex: 1,
        lastAvailableIndex: 100_000,
        nextFromIndex: 99_995,
        bFileUrl: SIGMA_BFILE_URL,
        bFileSizeInBytes: 1_214_182,
        bFileCut: false,
        truncated: true,
        shown: 5,
        cap: 5,
      });
      expect(structured(result).notice).toBe('More terms follow; call again with fromIndex 99995.');
      expect(calls).toHaveLength(2);
      expect(calls[1]?.url).toBe(SIGMA_BFILE_URL);
      expect(calls[1]?.headers.get('range')).toBe('bytes=1044480-1214181');
      expect(calls[1]?.headers.get('if-range')).toBe(SIGMA_ETAG);
      expect(calls[1]?.init.redirect).toBe('manual');

      const text = textOf(result);
      for (const term of terms(result)) expect(text).toContain(`a(${term.n}) = ${term.value}`);
      expect(text).toContain('**Last available index:** 100000');
      expect(text).toContain('**b-file may contain later terms:** no');
      expect(text).toContain('**Next slice:** call again with fromIndex 99995.');
    });

    it.each([
      ['one past the last n', 100_001],
      ['ten times the last n', 1_000_000],
    ])(
      'answers a fromIndex %s with the true last index and one page read',
      async (_label, from) => {
        const { calls, result } = await getTerms(
          { aNumber: 'A000203', fromIndex: from },
          sigmaFile().step,
        );
        expect(result.isError).toBeUndefined();
        expect(terms(result)).toEqual([]);
        expect(structured(result)).toMatchObject({
          lastAvailableIndex: 100_000,
          bFileCut: false,
          truncated: false,
          shown: 0,
        });
        expect(structured(result)).not.toHaveProperty('nextFromIndex');
        expect(structured(result).notice).toBe(
          `No terms at n ≥ ${from} in what OEIS publishes for this entry; the last available index is 100000.`,
        );
        expect(textOf(result)).toContain('None in this slice.');
        expect(calls).toHaveLength(2);
      },
    );

    it('makes no request past the first 1 MiB when the first part fills the limit', async () => {
      const { calls, result } = await getTerms(
        { aNumber: 'A000203', fromIndex: PAGE0_LAST - 2, limit: 3 },
        sigmaFile().step,
      );
      expect(terms(result)).toEqual(sigmaTerms(PAGE0_LAST - 2, 3));
      expect(structured(result)).toMatchObject({
        lastAvailableIndex: PAGE0_LAST,
        nextFromIndex: PAGE0_LAST + 1,
        bFileCut: true,
      });
      expect(textOf(result)).toContain(
        '**b-file may contain later terms:** yes, see the b-file URL',
      );
      expect(calls).toHaveLength(1);
    });

    it('pages across the join with nextFromIndex, n consecutive, each part read once', async () => {
      const { service, calls } = serviceOver(sigmaFile().step);
      holder.service = service;
      const seen: Term[] = [];
      let fromIndex: number | undefined = PAGE0_LAST - 6;
      for (let call = 0; call < 3 && fromIndex !== undefined; call++) {
        const page = await runToolContract(oeisGetTerms, {
          aNumber: 'A000203',
          fromIndex,
          limit: 10,
        });
        expect(page.isError).toBeUndefined();
        seen.push(...terms(page));
        fromIndex = structured(page).nextFromIndex as number | undefined;
      }
      expect(seen).toEqual(sigmaTerms(PAGE0_LAST - 6, 30));
      expect(fromIndex).toBe(PAGE0_LAST + 24);
      expect(calls).toHaveLength(2);
      expect(calls[1]?.headers.get('if-range')).toBe(SIGMA_ETAG);
    });

    it('keeps lastAvailableIndex at the furthest index read when a later call starts in the first 1 MiB', async () => {
      const { service, calls } = serviceOver(sigmaFile().step);
      holder.service = service;
      await runToolContract(oeisGetTerms, { aNumber: 'A000203', fromIndex: 99_990, limit: 1 });
      const early = await runToolContract(oeisGetTerms, {
        aNumber: 'A000203',
        fromIndex: 10,
        limit: 3,
      });
      expect(terms(early)).toEqual(sigmaTerms(10, 3));
      expect(structured(early)).toMatchObject({
        lastAvailableIndex: 100_000,
        nextFromIndex: 13,
        bFileCut: false,
      });
      expect(textOf(early)).toContain('**Last available index:** 100000');
      expect(textOf(early)).toContain('**b-file may contain later terms:** no');
      expect(calls).toHaveLength(2);
    });

    it('says a fromIndex the page reads did not reach lies past what was read, then finds it on the next call', async () => {
      const { body, lastN } = steppedBFile();
      const { service, calls } = serviceOver(rangedFile({ body, etag: '"stepped"' }).step);
      holder.service = service;
      const target = lastN - 20;
      const input = { aNumber: 'A000001', fromIndex: target, limit: 3 };

      const first = await runToolContract(oeisGetTerms, input);
      expect(first.isError).toBeUndefined();
      expect(terms(first)).toEqual([]);
      const unreached = `n = ${target} lies outside the parts of the b-file read so far; call again with fromIndex ${target} to read further, or read the whole file at https://oeis.org/A000001/b000001.txt.`;
      expect(structured(first)).toMatchObject({
        bFileCut: true,
        truncated: false,
        shown: 0,
        notice: unreached,
      });
      expect(structured(first).lastAvailableIndex).toBeLessThan(target);
      expect(structured(first)).not.toHaveProperty('nextFromIndex');
      const text = textOf(first);
      expect(text).toContain(unreached);
      expect(text).toContain('None in this slice.');
      expect(text).toContain('**b-file may contain later terms:** yes');
      expect(text).not.toContain('No terms at n');
      expect(calls).toHaveLength(3);

      const second = await runToolContract(oeisGetTerms, input);
      expect(terms(second)).toEqual(
        [target, target + 1, target + 2].map((n) => ({ n, value: '9'.repeat(990) })),
      );
      expect(structured(second)).toMatchObject({ nextFromIndex: target + 3, bFileCut: true });
      expect(structured(second).notice).toBe(
        `More terms follow; call again with fromIndex ${target + 3}.`,
      );
      expect(calls).toHaveLength(4);
    });

    it('says a line too long to read was skipped just before the slice, on both surfaces', async () => {
      const { body, longN } = longLineBFile();
      const { service, calls } = serviceOver(rangedFile({ body, etag: '"long"' }).step);
      holder.service = service;
      const tripled = (n: number) => ({ n, value: String(n * 3) });

      const result = await runToolContract(oeisGetTerms, {
        aNumber: 'A000001',
        fromIndex: longN,
        limit: 2,
      });
      expect(terms(result)).toEqual([tripled(longN + 1), tripled(longN + 2)]);
      const skipped = `The b-file line just before n = ${longN + 1} is longer than 4 KiB and spans two of the 1 MiB parts the file is read in, so it was skipped; it is at https://oeis.org/A000001/b000001.txt.`;
      expect(structured(result).notice).toBe(
        `${skipped} More terms follow; call again with fromIndex ${longN + 3}.`,
      );
      expect(textOf(result)).toContain(skipped);
      expect(calls).toHaveLength(2);

      const next = await runToolContract(oeisGetTerms, {
        aNumber: 'A000001',
        fromIndex: longN + 1,
        limit: 2,
      });
      expect(terms(next)).toEqual([tripled(longN + 1), tripled(longN + 2)]);
      expect(structured(next).notice).toBe(
        `More terms follow; call again with fromIndex ${longN + 3}.`,
      );
    });

    it('ends the file at its last pair when its final part holds none', async () => {
      const { body, lastN } = trailingCommentsBFile();
      const { service, calls } = serviceOver(rangedFile({ body, etag: '"tail"' }).step);
      holder.service = service;
      const ended = `No terms at n ≥ ${lastN + 1} in what OEIS publishes for this entry; the last available index is ${lastN}.`;
      for (let call = 0; call < 2; call++) {
        const past = await runToolContract(oeisGetTerms, {
          aNumber: 'A000001',
          fromIndex: lastN + 1,
        });
        expect(terms(past)).toEqual([]);
        expect(structured(past)).toMatchObject({
          lastAvailableIndex: lastN,
          bFileCut: false,
          notice: ended,
        });
      }
      const tail = await runToolContract(oeisGetTerms, {
        aNumber: 'A000001',
        fromIndex: lastN - 1,
      });
      expect(ns(tail)).toEqual([lastN - 1, lastN]);
      expect(structured(tail)).not.toHaveProperty('nextFromIndex');
      expect(calls).toHaveLength(2);
    });

    it('names a malformed line in a later part on every slice from that part, and on none from the first', async () => {
      const file = rangedFile({ body: fixedWidthBFile([39_000]), etag: '"fixed"' });
      const { service, calls } = serviceOver(file.step);
      holder.service = service;
      const skipped =
        'The part of the b-file this slice comes from has 1 line that is not an n a(n) pair; it was skipped, so a term may be missing. The file is at https://oeis.org/A000001/b000001.txt.';
      const seven = (n: number) => ({ n, value: '7'.repeat(20) });

      for (const [fromIndex, served, next] of [
        [38_998, [38_998, 38_999, 39_001], 39_002],
        [39_500, [39_500, 39_501, 39_502], 39_503],
      ] as const) {
        const later = await runToolContract(oeisGetTerms, {
          aNumber: 'A000001',
          fromIndex,
          limit: 3,
        });
        expect(later.isError).toBeUndefined();
        expect(terms(later)).toEqual(served.map(seven));
        expect(structured(later).notice).toBe(
          `${skipped} More terms follow; call again with fromIndex ${next}.`,
        );
        expect(textOf(later)).toContain(skipped);
      }

      const first = await runToolContract(oeisGetTerms, { aNumber: 'A000001', limit: 3 });
      expect(terms(first)).toEqual([seven(0), seven(1), seven(2)]);
      expect(structured(first).notice).toBe('More terms follow; call again with fromIndex 3.');
      expect(textOf(first)).not.toContain('not an n a(n) pair');
      expect(calls).toHaveLength(2);
    });

    describe('failures on a page request', () => {
      it('fails the call with upstream_rate_limited on a page 429', async () => {
        const { calls, result } = await getTerms(
          { aNumber: 'A000203', fromIndex: 99_990 },
          sigmaFile().step,
          res('slow down', { status: 429, headers: { 'retry-after': '120' } }),
        );
        expect(result.isError).toBe(true);
        expect(errorOf(result)).toMatchObject({
          code: JsonRpcErrorCode.RateLimited,
          data: {
            reason: 'upstream_rate_limited',
            retryAfter: 120,
            recovery: { hint: expect.stringContaining('oeis_get_terms again') },
          },
        });
        expect(textOf(result)).toContain('reason upstream_rate_limited');
        expect(calls).toHaveLength(2);
        expect(calls[1]?.headers.get('if-range')).toBe(SIGMA_ETAG);
      });

      it('fails the call with pacer_shed when the queue cannot start a page request in time', async () => {
        const pacer = createPacer({
          name: 'oeis-terms-tool-test',
          minStartGapMs: 10_000,
          maxConcurrent: 1,
        });
        try {
          const { calls, fetch } = scriptedFetch(sigmaFile().step);
          holder.service = new OeisService({ fetch, pacer, queueMaxWaitMs: 1_000 });
          const result = await runToolContract(oeisGetTerms, {
            aNumber: 'A000203',
            fromIndex: 99_990,
          });
          expect(result.isError).toBe(true);
          expect(errorOf(result)).toMatchObject({
            code: JsonRpcErrorCode.RateLimited,
            data: {
              reason: 'pacer_shed',
              retryAfter: expect.anything(),
              recovery: { hint: expect.stringContaining('oeis_get_terms again') },
            },
          });
          expect(textOf(result)).toContain('reason pacer_shed');
          expect(calls).toHaveLength(1);
        } finally {
          pacer.dispose();
        }
      });

      it('settles a call aborted during a page request as RequestCancelled', async () => {
        const controller = new AbortController();
        const { calls, service } = serviceOver(sigmaFile().step, (call) => {
          controller.abort();
          return hang(call.init.signal);
        });
        holder.service = service;
        const result = await runToolContract(
          oeisGetTerms,
          { aNumber: 'A000203', fromIndex: 99_990 },
          { context: { signal: controller.signal } },
        );
        expect(result.isError).toBe(true);
        expect(errorOf(result).code).toBe(JsonRpcErrorCode.RequestCancelled);
        expect(calls).toHaveLength(2);
        expect(calls[1]?.headers.get('if-range')).toBe(SIGMA_ETAG);
      });
    });
  });

  describe('slicing', () => {
    const fifteen = () => bFile(fibonacciBFile);

    it('applies limit and offers nextFromIndex with a guidance notice', async () => {
      const { result } = await getTerms({ aNumber: 'A45', limit: 5 }, fifteen());
      expect(ns(result)).toEqual([0, 1, 2, 3, 4]);
      expect(structured(result)).toMatchObject({
        nextFromIndex: 5,
        truncated: true,
        shown: 5,
        cap: 5,
        firstAvailableIndex: 0,
        lastAvailableIndex: 14,
      });
      expect(structured(result).notice).toBe('More terms follow; call again with fromIndex 5.');
    });

    it('starts at fromIndex and runs to the end without nextFromIndex', async () => {
      const { result } = await getTerms({ aNumber: 'A45', fromIndex: 10 }, fifteen());
      expect(ns(result)).toEqual([10, 11, 12, 13, 14]);
      expect(structured(result)).toMatchObject({ truncated: false, shown: 5, cap: 100 });
      expect(structured(result)).not.toHaveProperty('nextFromIndex');
      expect(structured(result).notice).toBeUndefined();
    });

    it('has no nextFromIndex when limit exactly covers the remaining terms', async () => {
      const { result } = await getTerms({ aNumber: 'A45', fromIndex: 10, limit: 5 }, fifteen());
      expect(ns(result)).toEqual([10, 11, 12, 13, 14]);
      expect(structured(result)).toMatchObject({ truncated: false, shown: 5, cap: 5 });
      expect(structured(result)).not.toHaveProperty('nextFromIndex');
    });

    it('returns one term for limit 1 and points at the next', async () => {
      const { result } = await getTerms({ aNumber: 'A45', limit: 1, fromIndex: 3 }, fifteen());
      expect(terms(result)).toEqual([{ n: 3, value: '2' }]);
      expect(structured(result)).toMatchObject({ nextFromIndex: 4, shown: 1, cap: 1 });
    });

    it('starts at the first available index when fromIndex is below it', async () => {
      for (const fromIndex of [-5, 0]) {
        const { result } = await getTerms({ aNumber: 'A45', fromIndex, limit: 3 }, fifteen());
        expect(ns(result)).toEqual([0, 1, 2]);
        expect(structured(result).notice).toBe('More terms follow; call again with fromIndex 3.');
      }
    });

    it('lands on the next index a gappy b-file has at or after fromIndex', async () => {
      const body = ['0 1', '1 1', '2 2', '5 8', '6 13', ''].join('\n');
      const { result } = await getTerms({ aNumber: 'A45', fromIndex: 3 }, bFile(body));
      expect(ns(result)).toEqual([5, 6]);
      expect(structured(result)).toMatchObject({ firstAvailableIndex: 0, lastAvailableIndex: 6 });
    });

    it('returns an empty slice with the last available index when fromIndex is past the end', async () => {
      const { result } = await getTerms({ aNumber: 'A45', fromIndex: 99 }, fifteen());
      expect(result.isError).toBeUndefined();
      expect(terms(result)).toEqual([]);
      expect(structured(result)).toMatchObject({
        truncated: false,
        shown: 0,
        cap: 100,
        firstAvailableIndex: 0,
        lastAvailableIndex: 14,
      });
      expect(structured(result)).not.toHaveProperty('nextFromIndex');
      expect(structured(result).notice).toBe(
        'No terms at n ≥ 99 in what OEIS publishes for this entry; the last available index is 14.',
      );
      expect(textOf(result)).toContain('None in this slice.');
    });

    it('treats the last index itself as in range, not past it', async () => {
      const { result } = await getTerms({ aNumber: 'A45', fromIndex: 14 }, fifteen());
      expect(terms(result)).toEqual([{ n: 14, value: '377' }]);
      expect(structured(result).notice).toBeUndefined();
    });
  });

  describe('count-based slices of large terms', () => {
    const thousandDigitTerms = () =>
      bFile(bFileText(Array.from({ length: 300 }, (_, i) => `${i + 1}`.padEnd(1000, '7'))));

    it('returns n = 1000–1999 of A000045 as exact decimal strings', async () => {
      const values = [0n, 1n];
      for (let n = 2; n <= 2000; n++) values.push(values[n - 1]! + values[n - 2]!);
      const file = bFilePartial(bFileText(values.map(String)));
      const { result } = await getTerms({ aNumber: 'A45', fromIndex: 1000, limit: 1000 }, file);
      const expected = values
        .slice(1000, 2000)
        .map((value, i) => ({ n: i + 1000, value: String(value) }));
      expect(terms(result)).toEqual(expected);
      expect(structured(result)).toMatchObject({
        nextFromIndex: 2000,
        truncated: true,
        shown: 1000,
        cap: 1000,
      });
      expect(structured(result).notice).toBe('More terms follow; call again with fromIndex 2000.');
      expect(textOf(result)).toContain(
        expected.map(({ n, value }) => `a(${n}) = ${value}`).join('\n'),
      );
    });

    it('returns the requested count and then continues from the first term left out', async () => {
      const { result } = await getTerms({ aNumber: 'A45', limit: 200 }, thousandDigitTerms());
      expect(ns(result)).toEqual(Array.from({ length: 200 }, (_, i) => i));
      expect(structured(result)).toMatchObject({
        nextFromIndex: 200,
        truncated: true,
        shown: 200,
        cap: 200,
      });
      const { result: rest } = await getTerms(
        { aNumber: 'A45', fromIndex: 200, limit: 200 },
        thousandDigitTerms(),
      );
      expect(ns(rest)).toEqual(Array.from({ length: 100 }, (_, i) => i + 200));
      expect(structured(rest)).not.toHaveProperty('nextFromIndex');
    });

    it('returns the available terms with large indices when range reads are unavailable', async () => {
      const base = Number.MAX_SAFE_INTEGER - 2000;
      const body = bFileText(
        Array.from({ length: 500 }, () => `-${'9'.repeat(99)}`),
        base,
      );
      const { result } = await getTerms(
        { aNumber: 'A1234567', limit: 1000 },
        bFilePartial(body, Number.MAX_SAFE_INTEGER),
      );
      expect(structured(result)).toMatchObject({
        bFileCut: true,
        bFileSizeInBytes: Number.MAX_SAFE_INTEGER,
        bFileUrl: 'https://oeis.org/A1234567/b1234567.txt',
        shown: 500,
        truncated: false,
      });
      expect(structured(result).notice).toMatch(/^Only the first 1 MiB .* was read/);
    });

    it('returns 100 large terms at the default limit', async () => {
      const { result } = await getTerms({ aNumber: 'A45' }, thousandDigitTerms());
      expect(ns(result)).toEqual(Array.from({ length: 100 }, (_, i) => i));
      expect(structured(result)).toMatchObject({ nextFromIndex: 100, shown: 100, cap: 100 });
    });

    it('returns a large term and the remaining terms in the same slice', async () => {
      const huge = '9'.repeat(120_000);
      const { result } = await getTerms(
        { aNumber: 'A45', fromIndex: 1 },
        bFile(bFileText(['1', huge, '2'])),
      );
      expect(terms(result)).toEqual([
        { n: 1, value: huge },
        { n: 2, value: '2' },
      ]);
      expect(structured(result)).toMatchObject({ truncated: false, shown: 2 });
      expect(structured(result)).not.toHaveProperty('nextFromIndex');
      expect(textOf(result)).toContain(`a(1) = ${huge}\na(2) = 2`);
    });

    it('leaves a slice of small terms to limit alone', async () => {
      const small = bFile(bFileText(Array.from({ length: 1200 }, (_, i) => String(i * 7))));
      const { result } = await getTerms({ aNumber: 'A45', limit: 1000 }, small);
      expect(terms(result)).toHaveLength(1000);
      expect(structured(result).notice).toBe('More terms follow; call again with fromIndex 1000.');
    });
  });

  describe('a limit past the 25,000-term cap', () => {
    const oneDigit = () =>
      bFile(bFileText(Array.from({ length: 25_200 }, (_, i) => String(i % 10))));

    it('serves 25,000 terms and says the cap, not the limit, ended the slice', async () => {
      const { calls, result } = await getTerms({ aNumber: 'A45', limit: 25_001 }, oneDigit());
      expect(result.isError).toBeUndefined();
      expect(ns(result)).toEqual(Array.from({ length: 25_000 }, (_, i) => i));
      const capped =
        'Stopped after 25000 terms, the most one call returns (limit was 25001); call again with fromIndex 25000.';
      expect(structured(result)).toMatchObject({
        nextFromIndex: 25_000,
        truncated: true,
        shown: 25_000,
        cap: 25_000,
        notice: capped,
      });
      expect(textOf(result)).toContain(capped);
      expect(textOf(result)).toContain('**cap:** 25000');
      expect(textOf(result)).not.toContain('More terms follow');
      expect(calls).toHaveLength(1);
    });

    it('names the requested limit in the cap sentence', async () => {
      const { result } = await getTerms(
        { aNumber: 'A45', limit: Number.MAX_SAFE_INTEGER },
        oneDigit(),
      );
      expect(structured(result)).toMatchObject({ shown: 25_000, cap: 25_000 });
      expect(structured(result).notice).toBe(
        `Stopped after 25000 terms, the most one call returns (limit was ${Number.MAX_SAFE_INTEGER}); call again with fromIndex 25000.`,
      );
    });

    it('serves every term of a short b-file with no truncation and no cap sentence', async () => {
      const { result } = await getTerms({ aNumber: 'A45', limit: 50_000 }, bFile(fibonacciBFile));
      expect(ns(result)).toEqual(Array.from({ length: 15 }, (_, i) => i));
      expect(structured(result)).toMatchObject({ truncated: false, shown: 15, cap: 25_000 });
      expect(structured(result)).not.toHaveProperty('nextFromIndex');
      expect(structured(result).notice).toBeUndefined();
    });

    it('serves a whole data line with no truncation and no cap sentence', async () => {
      const { result } = await getTerms(
        { aNumber: 'A388000', limit: 50_000 },
        missing(),
        record(minimalRecordJson),
      );
      expect(ns(result)).toEqual([1, 2, 3]);
      expect(structured(result)).toMatchObject({
        source: 'data',
        truncated: false,
        shown: 3,
        cap: 25_000,
        notice: 'This entry has no b-file; these are the data-line terms only.',
      });
      expect(structured(result)).not.toHaveProperty('nextFromIndex');
    });

    it('gives no cap sentence when the available large terms fit the applied limit', async () => {
      const { result } = await getTerms(
        { aNumber: 'A45', limit: 50_000 },
        bFile(bFileText(Array.from({ length: 300 }, (_, i) => `${i + 1}`.padEnd(1000, '7')))),
      );
      expect(ns(result)).toEqual(Array.from({ length: 300 }, (_, i) => i));
      expect(structured(result)).toMatchObject({ truncated: false, shown: 300, cap: 25_000 });
      expect(structured(result).notice).toBeUndefined();
    });

    it('gives the next-part sentence when the 25,000th term is the last pair of its part', async () => {
      const PAGE0_LAST = 87_084;
      const { calls, result } = await getTerms(
        { aNumber: 'A000203', fromIndex: PAGE0_LAST - 24_999, limit: 50_000 },
        rangedFile({ body: sigmaBFile(), etag: SIGMA_ETAG }).step,
      );
      expect(ns(result)).toEqual(Array.from({ length: 25_000 }, (_, i) => PAGE0_LAST - 24_999 + i));
      expect(structured(result)).toMatchObject({
        nextFromIndex: PAGE0_LAST + 1,
        truncated: true,
        shown: 25_000,
        cap: 25_000,
        notice: `More terms follow; call again with fromIndex ${PAGE0_LAST + 1}.`,
      });
      expect(calls).toHaveLength(1);
    });
  });

  describe('data-line fallback', () => {
    it('falls back to the record when the b-file answers 404, indexing from firstIndex', async () => {
      const { calls, result } = await getTerms(
        { aNumber: 'A388000' },
        missing(),
        record(minimalRecordJson),
      );
      expect(result.isError).toBeUndefined();
      expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
        '/A388000/b388000.txt',
        '/A388000',
      ]);
      expect(calls[0]?.headers.get('range')).toBe(`bytes=0-${ONE_MIB - 1}`);
      expect(calls[1]?.headers.get('range')).toBeNull();
      expect(structured(result)).toMatchObject({
        aNumber: 'A388000',
        source: 'data',
        terms: [
          { n: 1, value: '1' },
          { n: 2, value: '2' },
          { n: 3, value: '3' },
        ],
        firstAvailableIndex: 1,
        lastAvailableIndex: 3,
        bFileCut: false,
        url: 'https://oeis.org/A388000',
      });
      expect(structured(result)).not.toHaveProperty('bFileUrl');
      expect(structured(result)).not.toHaveProperty('bFileSizeInBytes');
      expect(structured(result).notice).toBe(
        'This entry has no b-file; these are the data-line terms only.',
      );
    });

    it('treats a b-file OEIS synthesized from the data line as no b-file', async () => {
      const { calls, result } = await getTerms(
        { aNumber: 'A388000' },
        bFile(synthesizedBFile('A388000', ['1', '2', '3'], 1)),
        record(minimalRecordJson),
      );
      expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
        '/A388000/b388000.txt',
        '/A388000',
      ]);
      expect(structured(result)).toMatchObject({
        source: 'data',
        firstAvailableIndex: 1,
        lastAvailableIndex: 3,
        bFileCut: false,
      });
      expect(structured(result)).not.toHaveProperty('bFileUrl');
      expect(structured(result)).not.toHaveProperty('bFileSizeInBytes');
      expect(structured(result).notice).toBe(
        'This entry has no b-file; these are the data-line terms only.',
      );
    });

    it('answers the same for an entry without a b-file whether or not its record is cached', async () => {
      const { service, calls } = serviceOver(
        bFile(synthesizedBFile('A388000', ['1', '2', '3'], 1)),
        record(minimalRecordJson),
      );
      holder.service = service;
      const cold = await runToolContract(oeisGetTerms, { aNumber: 'A388000' });
      await service.getRecord('A388000', createMockContext());
      const warm = await runToolContract(oeisGetTerms, { aNumber: 'A388000' });
      expect(structured(cold)).toMatchObject({ source: 'data' });
      expect(structured(warm)).toEqual(structured(cold));
      expect(calls).toHaveLength(2);
    });

    it('slices the data-line terms like b-file terms', async () => {
      const raw = recordWith({ data: '5,6,7,8,9,10', offset: '3,1' }, minimalRecordJson);
      const { result } = await getTerms(
        { aNumber: 'A388000', fromIndex: 4, limit: 2 },
        missing(),
        record(raw),
      );
      expect(terms(result)).toEqual([
        { n: 4, value: '6' },
        { n: 5, value: '7' },
      ]);
      expect(structured(result)).toMatchObject({
        source: 'data',
        nextFromIndex: 6,
        truncated: true,
        firstAvailableIndex: 3,
        lastAvailableIndex: 8,
      });
      expect(structured(result).notice).toBe(
        'This entry has no b-file; these are the data-line terms only. More terms follow; call again with fromIndex 6.',
      );
    });

    it('reports a start past the data line, with both the past-end and the no-b-file notices', async () => {
      const { result } = await getTerms(
        { aNumber: 'A388000', fromIndex: 50 },
        missing(),
        record(minimalRecordJson),
      );
      expect(terms(result)).toEqual([]);
      expect(structured(result).notice).toBe(
        'No terms at n ≥ 50 in what OEIS publishes for this entry; the last available index is 3. This entry has no b-file; these are the data-line terms only.',
      );
    });

    it('skips the b-file request when a cached record names no b-file', async () => {
      const { service, calls } = serviceOver(record(minimalRecordJson));
      holder.service = service;
      await service.getRecord('A388000', createMockContext());
      expect(calls).toHaveLength(1);

      const result = await runToolContract(oeisGetTerms, { aNumber: 'A388000' });
      expect(result.isError).toBeUndefined();
      expect(calls).toHaveLength(1);
      expect(structured(result)).toMatchObject({
        source: 'data',
        firstAvailableIndex: 1,
        lastAvailableIndex: 3,
      });
      expect(structured(result).notice).toBe(
        'This entry has no b-file; these are the data-line terms only.',
      );
    });

    it('requests the b-file again once a cached record that named none is past its 24 h', async () => {
      const clock = { now: 1_800_000_000_000 };
      const { calls, fetch } = scriptedFetch(
        record(minimalRecordJson),
        bFile(bFileText(['7', '8', '9', '10'], 1)),
      );
      const service = new OeisService({ fetch, now: () => clock.now, pacer: immediatePacer() });
      holder.service = service;
      await service.getRecord('A388000', createMockContext());
      clock.now += 24 * 60 * 60 * 1000;

      const result = await runToolContract(oeisGetTerms, { aNumber: 'A388000' });
      expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
        '/A388000',
        '/A388000/b388000.txt',
      ]);
      expect(structured(result)).toMatchObject({ source: 'bfile', lastAvailableIndex: 4 });
    });

    it('requests the b-file when a cached record links one, and uses it', async () => {
      const { service, calls } = serviceOver(record(), bFile(fibonacciBFile));
      holder.service = service;
      await service.getRecord('A000045', createMockContext());
      const result = await runToolContract(oeisGetTerms, { aNumber: 'A000045' });
      expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
        '/A000045',
        '/A000045/b000045.txt',
      ]);
      expect(structured(result)).toMatchObject({ source: 'bfile', lastAvailableIndex: 14 });
    });

    it('falls back to the cached record without refetching it when its b-file answers 404', async () => {
      const { service, calls } = serviceOver(record(), missing());
      holder.service = service;
      await service.getRecord('A000045', createMockContext());
      const result = await runToolContract(oeisGetTerms, { aNumber: 'A000045', limit: 4 });
      expect(calls).toHaveLength(2);
      expect(structured(result)).toMatchObject({
        source: 'data',
        firstAvailableIndex: 0,
        lastAvailableIndex: 14,
        nextFromIndex: 4,
      });
      expect(ns(result)).toEqual([0, 1, 2, 3]);
    });

    it('answers sequence_not_found when both the b-file and the record answer 404', async () => {
      const { calls, result } = await getTerms({ aNumber: 'A999999' }, missing(), missing());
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
      expect(calls).toHaveLength(2);
    });
  });

  describe('a record that lists the b-file outranks a cached miss', () => {
    const HOUR = 60 * 60 * 1000;
    const GAINED_URL = 'https://oeis.org/A388000/b388000.txt';
    /** A388000's record once OEIS has added the link to its new b-file. */
    const linked = recordWith(
      {
        link: ['<a href="/A388000/b388000.txt">Table of n, a(n) for n = 1..5</a>'],
        revision: 4,
        time: '2026-10-01T09:00:00-04:00',
      },
      minimalRecordJson,
    );
    const gained = bFile(bFileText(['1', '2', '3', '5', '8'], 1));
    const synthesized = bFile(synthesizedBFile('A388000', ['1', '2', '3'], 1));
    const paths = (calls: { url: string }[]) => calls.map((call) => new URL(call.url).pathname);

    /** A service over `steps` with a settable clock, installed for the tool. */
    function clockedService(...steps: ReturnType<typeof res>[]) {
      const clock = { now: 1_800_000_000_000 };
      const { calls, fetch } = scriptedFetch(...steps);
      const service = new OeisService({ fetch, now: () => clock.now, pacer: immediatePacer() });
      holder.service = service;
      return { calls, clock, service };
    }

    it.each([
      ['a synthesized file', synthesized],
      ['a 404', missing()],
    ])(
      'reads the b-file an entry gained once its record is refetched, after %s was cached',
      async (_label, miss) => {
        const { calls, clock } = clockedService(
          miss,
          record(minimalRecordJson),
          record(linked),
          gained,
        );
        const before = await runToolContract(oeisGetTerms, { aNumber: 'A388000' });
        expect(structured(before)).toMatchObject({ source: 'data' });
        clock.now += 25 * HOUR;

        for (let call = 0; call < 2; call++) {
          const after = await runToolContract(oeisGetTerms, { aNumber: 'A388000' });
          expect(after.isError).toBeUndefined();
          expect(structured(after)).toMatchObject({
            source: 'bfile',
            bFileUrl: GAINED_URL,
            lastAvailableIndex: 5,
          });
          expect(terms(after).map((term) => term.value)).toEqual(['1', '2', '3', '5', '8']);
          expect(structured(after)).not.toHaveProperty('notice');
          expect(textOf(after)).toContain('**Source:** bfile');
        }
        expect(paths(calls)).toEqual([
          '/A388000/b388000.txt',
          '/A388000',
          '/A388000',
          '/A388000/b388000.txt',
        ]);
      },
    );

    it('reads it in the call after a search row expires the record', async () => {
      const row = [
        '%I A388000 #4 Oct 01 2026 09:00:00',
        '%S A388000 1,2,3,5,8',
        '%N A388000 Synthetic new entry.',
        '%K A388000 nonn,new',
        '%O A388000 1,2',
        '%A A388000 _Jane Doe_, Sep 28 2026',
      ].join('\n');
      const page = res(
        searchPageText({ query: 'id:A388000', status: 'Showing 1-1 of 1', records: [row] }),
        { status: 200 },
      );
      const { calls, clock, service } = clockedService(
        synthesized,
        record(minimalRecordJson),
        page,
        record(linked),
        gained,
      );
      await runToolContract(oeisGetTerms, { aNumber: 'A388000' });
      clock.now += 2 * HOUR;
      await service.search({ q: 'id:A388000', sort: 'relevance', start: 0 }, createMockContext());

      const after = await runToolContract(oeisGetTerms, { aNumber: 'A388000' });
      expect(structured(after)).toMatchObject({ source: 'bfile', lastAvailableIndex: 5 });
      expect(paths(calls)).toEqual([
        '/A388000/b388000.txt',
        '/A388000',
        '/search',
        '/A388000',
        '/A388000/b388000.txt',
      ]);
    });

    it('keeps the cached miss, requesting no b-file, when the refetched record still lists none', async () => {
      const { calls, clock } = clockedService(
        synthesized,
        record(minimalRecordJson),
        record(minimalRecordJson),
      );
      await runToolContract(oeisGetTerms, { aNumber: 'A388000' });
      clock.now += 25 * HOUR;
      const after = await runToolContract(oeisGetTerms, { aNumber: 'A388000' });
      expect(structured(after)).toMatchObject({
        source: 'data',
        notice: 'This entry has no b-file; these are the data-line terms only.',
      });
      expect(paths(calls)).toEqual(['/A388000/b388000.txt', '/A388000', '/A388000']);
    });

    it.each([
      ['404', missing()],
      ['synthesized file', bFile(synthesizedBFile('A000045', ['0', '1', '1', '2']))],
    ])(
      'stays on the data line when the record links a b-file its path answers with a %s, asking once per record refetch',
      async (_label, miss) => {
        const { calls, clock } = clockedService(miss, record(), miss, record(), miss);
        const cold = await runToolContract(oeisGetTerms, { aNumber: 'A000045', limit: 4 });
        expect(structured(cold)).toMatchObject({
          source: 'data',
          lastAvailableIndex: 14,
          nextFromIndex: 4,
          notice:
            'This entry has no b-file; these are the data-line terms only. More terms follow; call again with fromIndex 4.',
        });
        expect(paths(calls)).toEqual(['/A000045/b000045.txt', '/A000045', '/A000045/b000045.txt']);

        const warm = await runToolContract(oeisGetTerms, { aNumber: 'A000045', limit: 4 });
        expect(structured(warm)).toEqual(structured(cold));
        expect(calls).toHaveLength(3);

        clock.now += 24 * HOUR;
        const refetched = await runToolContract(oeisGetTerms, { aNumber: 'A000045', limit: 4 });
        expect(structured(refetched)).toEqual(structured(cold));
        expect(paths(calls).slice(3)).toEqual(['/A000045', '/A000045/b000045.txt']);
      },
    );

    it('bounds the second b-file request by what is left of the call deadline', async () => {
      vi.useFakeTimers();
      try {
        const { calls, service } = serviceOver(
          missing(),
          async () => {
            await new Promise((resolve) => setTimeout(resolve, 40_000));
            return new Response(recordBody(fibonacciRecordJson), { status: 200 });
          },
          (call) => hang(call.init.signal),
        );
        holder.service = service;
        const started = Date.now();
        let settledAt = Number.POSITIVE_INFINITY;
        const pending = runToolContract(oeisGetTerms, { aNumber: 'A000045' }).finally(() => {
          settledAt = Date.now();
        });
        await vi.advanceTimersByTimeAsync(120_000);
        const result = await pending;

        expect(result.isError).toBe(true);
        expect(errorOf(result)).toMatchObject({
          code: JsonRpcErrorCode.Timeout,
          data: { reason: 'retry_deadline_exceeded' },
        });
        // The record took 40 s of the call's 50 s; the b-file request gets the 10 s left, not 50 s.
        expect(settledAt - started).toBeLessThanOrEqual(50_000);
        expect(paths(calls)).toEqual(['/A000045/b000045.txt', '/A000045', '/A000045/b000045.txt']);
      } finally {
        vi.useRealTimers();
      }
    });

    it('settles a call aborted during the second b-file request as RequestCancelled, never as data-line terms', async () => {
      const controller = new AbortController();
      const { calls, service } = serviceOver(missing(), record(), (call) => {
        controller.abort();
        return hang(call.init.signal);
      });
      holder.service = service;
      const result = await runToolContract(
        oeisGetTerms,
        { aNumber: 'A000045' },
        { context: { signal: controller.signal } },
      );
      expect(result.isError).toBe(true);
      expect(errorOf(result).code).toBe(JsonRpcErrorCode.RequestCancelled);
      expect(structured(result)).not.toHaveProperty('terms');
      expect(paths(calls)).toEqual(['/A000045/b000045.txt', '/A000045', '/A000045/b000045.txt']);
    });
  });

  describe('entries with no published terms', () => {
    it('reports an empty data line without first or last index', async () => {
      const raw = recordWith({ data: '', keyword: 'allocated' }, minimalRecordJson);
      const { result } = await getTerms({ aNumber: 'A388000' }, missing(), record(raw));
      expect(result.isError).toBeUndefined();
      expect(terms(result)).toEqual([]);
      expect(structured(result)).not.toHaveProperty('firstAvailableIndex');
      expect(structured(result)).not.toHaveProperty('lastAvailableIndex');
      expect(structured(result)).not.toHaveProperty('nextFromIndex');
      expect(structured(result)).toMatchObject({ source: 'data', truncated: false, shown: 0 });
      expect(structured(result).notice).toBe(
        'This A-number is reserved or recycled and has no published sequence yet. OEIS publishes no terms for this entry. This entry has no b-file; these are the data-line terms only.',
      );
    });

    it('reads a reserved A-number: its marker-only b-file is no b-file, and its record has no offset', async () => {
      const { calls, result } = await getTerms(
        { aNumber: 'A397217' },
        bFile(synthesizedBFile('A397217', [])),
        record(reservedRecordJson),
      );
      expect(result.isError).toBeUndefined();
      expect(calls).toHaveLength(2);
      expect(structured(result)).toMatchObject({
        source: 'data',
        terms: [],
        bFileCut: false,
        truncated: false,
        shown: 0,
      });
      expect(structured(result)).not.toHaveProperty('bFileUrl');
      expect(structured(result)).not.toHaveProperty('bFileSizeInBytes');
      expect(structured(result)).not.toHaveProperty('firstAvailableIndex');
      expect(structured(result).notice).toBe(
        'This A-number is reserved or recycled and has no published sequence yet. OEIS publishes no terms for this entry. This entry has no b-file; these are the data-line terms only.',
      );
    });

    it('does not add the past-the-end notice when there are no terms at all', async () => {
      const raw = recordWith({ data: '' }, minimalRecordJson);
      const { result } = await getTerms(
        { aNumber: 'A388000', fromIndex: 5 },
        missing(),
        record(raw),
      );
      expect(String(structured(result).notice)).not.toContain('No terms at n');
    });

    it('never says OEIS publishes no terms when the first 1 MiB of a longer b-file holds none', async () => {
      const body = `# ${'x'.repeat(ONE_MIB)}\n0 0\n1 1\n`;
      const { calls, result } = await getTerms(
        { aNumber: 'A000045' },
        rangedFile({ body, etag: '"v1"' }).step,
      );
      expect(result.isError).toBeUndefined();
      expect(structured(result)).toMatchObject({
        source: 'bfile',
        terms: [],
        bFileCut: true,
        truncated: false,
        shown: 0,
      });
      expect(structured(result)).not.toHaveProperty('firstAvailableIndex');
      expect(structured(result)).not.toHaveProperty('lastAvailableIndex');
      expect(structured(result).notice).toBe(
        `Only the first 1 MiB of the b-file was read, and it holds no terms; the rest of the file is at ${FIB_BFILE_URL}.`,
      );
      const text = textOf(result);
      expect(text).toContain('**First available index:** none in the first 1 MiB of the b-file');
      expect(text).not.toContain('OEIS publishes no terms');
      expect(calls).toHaveLength(1);
    });
  });

  describe('required enrichment', () => {
    it('carries truncated, shown, and cap on the zero-result page', async () => {
      const raw = recordWith({ data: '' }, minimalRecordJson);
      const { result } = await getTerms({ aNumber: 'A388000', limit: 25 }, missing(), record(raw));
      expect(result.isError).toBeUndefined();
      expect(structured(result)).toMatchObject({ terms: [], truncated: false, shown: 0, cap: 25 });
      expect(structured(result).notice).toEqual(expect.any(String));
      expect(textOf(result)).toContain('**truncated:** false');
      expect(textOf(result)).toContain('**shown:** 0');
      expect(textOf(result)).toContain('**cap:** 25');
    });

    it('carries them on the zero-result page of a cut b-file with no pairs and of a past-the-end start', async () => {
      const emptyBFile = await getTerms({ aNumber: 'A000045' }, bFilePartial('# none\n', 429_385));
      expect(structured(emptyBFile.result)).toMatchObject({
        truncated: false,
        shown: 0,
        cap: 100,
      });
      const pastEnd = await getTerms({ aNumber: 'A000045', fromIndex: 500 }, bFile(fibonacciBFile));
      expect(structured(pastEnd.result)).toMatchObject({ truncated: false, shown: 0, cap: 100 });
    });

    it('carries them on an under-cap page', async () => {
      const { result } = await getTerms({ aNumber: 'A000045' }, bFile(fibonacciBFile));
      expect(terms(result)).toHaveLength(15);
      expect(structured(result)).toMatchObject({ truncated: false, shown: 15, cap: 100 });
      expect(structured(result).notice).toBeUndefined();
    });

    it('carries them on a data-line page under the cap', async () => {
      const { result } = await getTerms(
        { aNumber: 'A388000', limit: 7 },
        missing(),
        record(minimalRecordJson),
      );
      expect(structured(result)).toMatchObject({ truncated: false, shown: 3, cap: 7 });
    });

    it('carries them, with cap equal to limit, on a full page', async () => {
      const { result } = await getTerms({ aNumber: 'A000045', limit: 15 }, bFile(fibonacciBFile));
      expect(structured(result)).toMatchObject({ truncated: false, shown: 15, cap: 15 });
    });

    it('renders the enrichment block in content[]', async () => {
      const { result } = await getTerms({ aNumber: 'A000045', limit: 5 }, bFile(fibonacciBFile));
      const text = textOf(result);
      expect(text).toContain('**truncated:** true');
      expect(text).toContain('**shown:** 5');
      expect(text).toContain('**cap:** 5');
      expect(text).toContain('More terms follow; call again with fromIndex 5.');
    });
  });

  describe('upstream failures', () => {
    it('does not fall back to the data line on a b-file edge 403', async () => {
      const { calls, result } = await getTerms(
        { aNumber: 'A000045' },
        res('<html>Attention Required</html>', { status: 403 }),
        record(),
      );
      expect(errorOf(result)).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'upstream_refused', retryable: false },
      });
      expect(calls).toHaveLength(1);
    });

    it('does not fall back on a b-file 429 and carries retryAfter', async () => {
      const { calls, result } = await getTerms(
        { aNumber: 'A000045' },
        res('slow down', { status: 429, headers: { 'retry-after': '120' } }),
        record(),
      );
      expect(errorOf(result)).toMatchObject({
        code: JsonRpcErrorCode.RateLimited,
        data: { retryAfter: 120 },
      });
      expect(calls).toHaveLength(1);
    });

    it('does not follow a redirect on the b-file path', async () => {
      const { calls, result } = await getTerms(
        { aNumber: 'A000045' },
        res(null, { status: 301, headers: { location: 'https://oeis.org/A000045' } }),
        record(),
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
        const result = await withBackoff(runToolContract(oeisGetTerms, { aNumber: 'A000045' }));
        return { calls, result };
      };

      it('fails on a b-file 5xx after retrying, without trying the record', async () => {
        const { calls, result } = await run([res('oops', { status: 502 })]);
        expect(errorOf(result)).toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: { retryAttempts: 3 },
        });
        expect(calls).toHaveLength(3);
        expect(calls.every((call) => call.url === FIB_BFILE_URL)).toBe(true);
      });

      it('recovers when a b-file 503 is followed by the file', async () => {
        const { calls, result } = await run([res('oops', { status: 503 }), bFile(fibonacciBFile)]);
        expect(result.isError).toBeUndefined();
        expect(structured(result)).toMatchObject({ source: 'bfile', shown: 15 });
        expect(calls).toHaveLength(2);
      });

      it('reports an HTML maintenance page in place of a b-file as retryable upstream_unparseable', async () => {
        const { calls, result } = await run([bFile(htmlMaintenanceBody)]);
        expect(errorOf(result)).toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: { reason: 'upstream_unparseable', retryAttempts: 3 },
        });
        expect(calls).toHaveLength(3);
      });

      it.each([
        ['a text body', 'Temporarily unavailable. Please retry later.\n'],
        ['an empty body', ''],
        ['a comments-only body', '# Table of n, a(n)\n# nothing yet\n'],
      ])(
        'fails a b-file with no pair (%s) as upstream_unparseable with its recovery, and requests it again next call',
        async (_label, body) => {
          const junk = bFile(body);
          const { calls, result } = await run([junk, junk, junk, bFile(fibonacciBFile)]);
          expect(result.isError).toBe(true);
          expect(errorOf(result)).toMatchObject({
            code: JsonRpcErrorCode.ServiceUnavailable,
            data: {
              reason: 'upstream_unparseable',
              retryAttempts: 3,
              recovery: { hint: expect.stringContaining('call oeis_get_terms again') },
            },
          });
          expect(textOf(result)).toContain('reason upstream_unparseable');
          expect(textOf(result)).toContain('call oeis_get_terms again');
          expect(calls).toHaveLength(3);
          expect(calls.every((call) => call.url === FIB_BFILE_URL)).toBe(true);

          const next = await runToolContract(oeisGetTerms, { aNumber: 'A000045' });
          expect(structured(next)).toMatchObject({ source: 'bfile', shown: 15 });
          expect(calls).toHaveLength(4);
        },
      );

      it('fails when the record fetch after a b-file 404 hits a 5xx', async () => {
        const { calls, result } = await run([missing(), res('oops', { status: 500 })]);
        expect(errorOf(result)).toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: { retryAttempts: 3 },
        });
        expect(calls).toHaveLength(4);
      });

      it('reports a malformed record body after a b-file 404 as upstream_unparseable', async () => {
        const { result } = await run([missing(), res('{"number": 45, "name":', { status: 200 })]);
        expect(errorOf(result)).toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: { reason: 'upstream_unparseable' },
        });
      });

      it('reports a record missing required fields as non-retryable upstream_unparseable', async () => {
        const { calls, result } = await run([
          missing(),
          res(JSON.stringify({ number: 45, name: 'x' }), { status: 200 }),
        ]);
        expect(errorOf(result)).toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: { reason: 'upstream_unparseable', retryable: false },
        });
        expect(calls).toHaveLength(2);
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
        oeisGetTerms,
        { aNumber: 'A000045' },
        { context: { signal: controller.signal } },
      );
      expect(errorOf(result).code).toBe(JsonRpcErrorCode.RequestCancelled);
    });

    describe('pacer_shed', () => {
      const withShedService = async (steps: ReturnType<typeof res>[], run: () => Promise<void>) => {
        const pacer = createPacer({
          name: 'oeis-terms-tool-test',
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

      it('sheds a queued b-file request through the contract: RateLimited, retryable, with recovery', async () => {
        const calls = await withShedService([bFile(fibonacciBFile)], async () => {
          const first = await runToolContract(oeisGetTerms, { aNumber: 'A000045' });
          expect(first.isError).toBeUndefined();
          const shed = await runToolContract(oeisGetTerms, { aNumber: 'A000108' });
          expect(shed.isError).toBe(true);
          expect(errorOf(shed)).toMatchObject({
            code: JsonRpcErrorCode.RateLimited,
            data: {
              reason: 'pacer_shed',
              retryAfter: expect.anything(),
              recovery: { hint: expect.stringContaining('oeis_get_terms again') },
            },
          });
          expect(textOf(shed)).toContain('reason pacer_shed');
        });
        expect(calls).toHaveLength(1);
      });

      it('fails the call, not the fallback, when the record fetch after a b-file 404 is shed', async () => {
        const calls = await withShedService([missing()], async () => {
          const result = await runToolContract(oeisGetTerms, { aNumber: 'A000045' });
          expect(result.isError).toBe(true);
          expect(errorOf(result)).toMatchObject({
            code: JsonRpcErrorCode.RateLimited,
            data: { reason: 'pacer_shed' },
          });
        });
        expect(calls).toHaveLength(1);
      });
    });

    it('declares sequence_not_found, pacer_shed, upstream_rate_limited, and upstream_unparseable', () => {
      expect(oeisGetTerms.errors).toEqual([
        expect.objectContaining({
          reason: 'sequence_not_found',
          code: JsonRpcErrorCode.NotFound,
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
          recovery: expect.stringContaining('oeis_get_terms again'),
        }),
        expect.objectContaining({
          reason: 'upstream_unparseable',
          code: JsonRpcErrorCode.ServiceUnavailable,
          thrownBy: 'service',
          recovery: expect.stringContaining('oeis_get_terms again'),
        }),
      ]);
    });
  });

  describe('format', () => {
    it('carries every output field of a b-file result', async () => {
      const { result } = await getTerms(
        { aNumber: 'A000045', limit: 4 },
        bFile(fibonacciBFile, { 'content-length': String(fibonacciBFile.length) }),
      );
      const text = textOf(result);
      expect(text).toContain('# A000045 terms');
      expect(text).toContain('**Source:** bfile');
      expect(text).toContain('**First available index:** 0');
      expect(text).toContain('**Last available index:** 14');
      expect(text).toContain(`**b-file:** ${FIB_BFILE_URL}`);
      expect(text).toContain(`**b-file size:** ${fibonacciBFile.length} bytes`);
      expect(text).toContain('**b-file may contain later terms:** no');
      expect(text).toContain('**URL:** https://oeis.org/A000045');
      for (const term of terms(result)) expect(text).toContain(`a(${term.n}) = ${term.value}`);
      expect(text).toContain('**Next slice:** call again with fromIndex 4.');
    });

    it('points to the URL when a cut b-file may contain later terms', async () => {
      const { result } = await getTerms(
        { aNumber: 'A000045' },
        bFilePartial(fibonacciBFile, fibonacciBFile.length + 10_000),
      );
      expect(textOf(result)).toContain(
        '**b-file may contain later terms:** yes, see the b-file URL',
      );
    });

    it('renders a data-line result without b-file lines', async () => {
      const { result } = await getTerms(
        { aNumber: 'A388000' },
        missing(),
        record(minimalRecordJson),
      );
      const text = textOf(result);
      expect(text).toContain('**Source:** data');
      expect(text).not.toContain('**b-file:**');
      expect(text).not.toContain('**b-file size:**');
      expect(text).not.toContain('Next slice');
      expect(text).toContain('a(1) = 1');
      expect(text).toContain('a(3) = 3');
    });

    it('renders an entry with no terms as none, with the guidance from the enrichment block', async () => {
      const raw = recordWith({ data: '' }, minimalRecordJson);
      const { result } = await getTerms({ aNumber: 'A388000' }, missing(), record(raw));
      const text = textOf(result);
      expect(text).toContain('**First available index:** none (OEIS publishes no terms)');
      expect(text).not.toContain('**Last available index:**');
      expect(text).toContain('None in this slice.');
      expect(text).toContain('OEIS publishes no terms for this entry.');
    });

    it('flattens CR/LF in every term value of a hand-built output', () => {
      const blocks = oeisGetTerms.format?.({
        aNumber: 'A000001',
        source: 'bfile',
        terms: [
          { n: 0, value: '1\n## heading' },
          { n: 1, value: '2\r\n3' },
        ],
        firstAvailableIndex: 0,
        lastAvailableIndex: 1,
        bFileUrl: FIB_BFILE_URL,
        bFileCut: false,
        url: 'https://oeis.org/A000001',
      });
      const text = blocksText(blocks);
      expect(text).toContain('a(0) = 1 ## heading');
      expect(text).toContain('a(1) = 2 3');
      expect(text.split('\n').filter((line) => line.startsWith('#'))).toEqual([
        '# A000001 terms',
        '## Terms',
      ]);
    });

    it('renders nextFromIndex only when present', () => {
      const base = {
        aNumber: 'A000001',
        source: 'data' as const,
        terms: [],
        bFileCut: false,
        url: 'https://oeis.org/A000001',
      };
      expect(blocksText(oeisGetTerms.format?.(base))).not.toContain('Next slice');
      expect(blocksText(oeisGetTerms.format?.({ ...base, nextFromIndex: 40 }))).toContain(
        '**Next slice:** call again with fromIndex 40.',
      );
    });
  });

  describe('b-file revalidation and bFileModified', () => {
    const HOUR = 60 * 60 * 1000;
    const LM_V1 = 'Fri, 18 Dec 2026 00:00:00 GMT';
    const LM_V1_ISO = '2026-12-18T00:00:00.000Z';
    const LM_V2 = 'Mon, 21 Dec 2026 01:00:00 GMT';
    const LM_V2_ISO = '2026-12-21T01:00:00.000Z';
    const SIGMA_LM = 'Wed, 02 Sep 2026 04:27:57 GMT';
    const SIGMA_LM_ISO = '2026-09-02T04:27:57.000Z';

    it('revalidates at +30 h after a newer record edit and returns updated terms and bFileModified on both surfaces', async () => {
      const file = rangedFile({
        body: bFileText(Array.from({ length: 45 }, (_, i) => String(i + 1))),
        etag: '"a105-v1"',
        lastModified: LM_V1,
      });
      let currentRecord = recordWith({
        number: 105,
        name: 'Polyominoes.',
        link: ['<a href="/A000105/b000105.txt">Table of n, a(n) for n = 0..44</a>'],
        time: '2026-12-18T00:00:00-05:00',
      });
      const clock = { now: Date.parse('2026-12-20T00:00:00Z') };
      const { calls, fetch } = scriptedFetch((call) => {
        const parsed = new URL(call.url);
        if (parsed.hostname !== 'oeis.org') throw new Error(`unexpected ${call.url}`);
        if (parsed.pathname === '/A000105/b000105.txt') return file.step(call);
        if (parsed.pathname === '/A000105' && parsed.search === '?fmt=json') {
          return new Response(recordBody(currentRecord), {
            status: 200,
            headers: { 'content-type': 'application/json', 'last-modified': LM_V1 },
          });
        }
        throw new Error(`unhandled ${call.url}`);
      });
      const service = new OeisService({ fetch, now: () => clock.now, pacer: immediatePacer() });
      holder.service = service;

      const before = await runToolContract(oeisGetTerms, { aNumber: 'A000105', limit: 100 });
      expect(before.isError).toBeUndefined();
      expect(structured(before)).toMatchObject({
        source: 'bfile',
        lastAvailableIndex: 44,
        bFileModified: LM_V1_ISO,
      });
      expect(textOf(before)).toContain(`**b-file modified:** ${LM_V1_ISO}`);
      await service.getRecord('A000105', createMockContext());

      // Extend b-file to n = 0..59 and move record modified past the read time.
      file.state.version = {
        body: bFileText(Array.from({ length: 60 }, (_, i) => String(i + 1))),
        etag: '"a105-v2"',
        lastModified: LM_V2,
      };
      currentRecord = recordWith({
        number: 105,
        name: 'Polyominoes.',
        link: ['<a href="/A000105/b000105.txt">Table of n, a(n) for n = 0..59</a>'],
        time: '2026-12-20T20:00:00-05:00',
      });

      clock.now += 30 * HOUR;
      await service.getRecord('A000105', createMockContext());

      const after = await runToolContract(oeisGetTerms, { aNumber: 'A000105', limit: 100 });
      expect(after.isError).toBeUndefined();
      expect(structured(after)).toMatchObject({
        source: 'bfile',
        lastAvailableIndex: 59,
        bFileModified: LM_V2_ISO,
      });
      expect(terms(after)).toHaveLength(60);
      expect(terms(after).at(-1)).toEqual({ n: 59, value: '60' });
      expect(textOf(after)).toContain(`**b-file modified:** ${LM_V2_ISO}`);
      expect(textOf(after)).toContain('a(59) = 60');
      expect(calls).toHaveLength(4);
      expect(calls[3]?.headers.get('if-modified-since')).toBe(LM_V1);
    });

    it('renders bFileModified on both surfaces for single-page and multi-page b-files (seek, join, unreached, firstMibOnly)', async () => {
      // Single-page 206.
      const single = await getTerms(
        { aNumber: 'A000045', limit: 3 },
        res(fibonacciBFile, {
          status: 206,
          headers: {
            'content-range': `bytes 0-${fibonacciBFile.length - 1}/${fibonacciBFile.length}`,
            'content-type': 'text/plain',
            'last-modified': LM_V1,
          },
        }),
      );
      expect(structured(single.result)).toMatchObject({
        source: 'bfile',
        bFileModified: LM_V1_ISO,
      });
      expect(textOf(single.result)).toContain(`**b-file modified:** ${LM_V1_ISO}`);

      // Multi-page seek and adjacent-part join.
      const sigma = rangedFile({ body: sigmaBFile(), etag: SIGMA_ETAG, lastModified: SIGMA_LM });
      const { service } = serviceOver(sigma.step);
      holder.service = service;

      const sought = await runToolContract(oeisGetTerms, {
        aNumber: 'A000203',
        fromIndex: 99_990,
        limit: 5,
      });
      expect(structured(sought)).toMatchObject({
        source: 'bfile',
        lastAvailableIndex: 100_000,
        bFileModified: SIGMA_LM_ISO,
      });
      expect(textOf(sought)).toContain(`**b-file modified:** ${SIGMA_LM_ISO}`);

      const joined = await runToolContract(oeisGetTerms, {
        aNumber: 'A000203',
        fromIndex: 87_000,
        limit: 1000,
      });
      expect(structured(joined)).toMatchObject({
        source: 'bfile',
        shown: 1000,
        bFileModified: SIGMA_LM_ISO,
      });
      expect(textOf(joined)).toContain(`**b-file modified:** ${SIGMA_LM_ISO}`);

      // Unreached multi-page.
      const { body: steppedBody, lastN } = steppedBFile();
      const unreached = await getTerms(
        { aNumber: 'A000001', fromIndex: lastN - 20, limit: 3 },
        rangedFile({ body: steppedBody, etag: '"stepped"', lastModified: SIGMA_LM }).step,
      );
      expect(structured(unreached.result)).toMatchObject({
        source: 'bfile',
        shown: 0,
        bFileModified: SIGMA_LM_ISO,
      });
      expect(textOf(unreached.result)).toContain(`**b-file modified:** ${SIGMA_LM_ISO}`);

      // firstMibOnly (200 without ranges).
      const firstMib = await getTerms(
        { aNumber: 'A000203', limit: 3 },
        bFile(sigmaBFile(), {
          'content-length': String(sigmaBFile().length),
          'last-modified': SIGMA_LM,
        }),
      );
      expect(structured(firstMib.result)).toMatchObject({
        source: 'bfile',
        bFileCut: true,
        bFileModified: SIGMA_LM_ISO,
      });
      expect(textOf(firstMib.result)).toContain(`**b-file modified:** ${SIGMA_LM_ISO}`);
    });

    it('omits bFileModified on source: data, missing Last-Modified, and unparseable Last-Modified on both surfaces', async () => {
      // Data-line fallback even when the record carries a Last-Modified header.
      const dataFallback = await getTerms(
        { aNumber: 'A388000' },
        missing(),
        res(recordBody(minimalRecordJson), {
          status: 200,
          headers: { 'content-type': 'application/json', 'last-modified': LM_V1 },
        }),
      );
      expect(structured(dataFallback.result)).toMatchObject({ source: 'data' });
      expect(structured(dataFallback.result)).not.toHaveProperty('bFileModified');
      expect(textOf(dataFallback.result)).not.toContain('**b-file modified:**');

      // b-file without Last-Modified.
      const noLm = await getTerms({ aNumber: 'A000045' }, bFile(fibonacciBFile));
      expect(structured(noLm.result)).toMatchObject({ source: 'bfile' });
      expect(structured(noLm.result)).not.toHaveProperty('bFileModified');
      expect(textOf(noLm.result)).not.toContain('**b-file modified:**');

      // b-file with unparseable Last-Modified.
      const badLm = await getTerms(
        { aNumber: 'A000045' },
        bFile(fibonacciBFile, { 'last-modified': 'not-a-valid-date' }),
      );
      expect(structured(badLm.result)).toMatchObject({ source: 'bfile' });
      expect(structured(badLm.result)).not.toHaveProperty('bFileModified');
      expect(textOf(badLm.result)).not.toContain('**b-file modified:**');
    });

    it('serves multi-page b-file after comment-only edit 304 without refetching later pages and preserves bFileModified on both surfaces', async () => {
      const sigma = rangedFile({ body: sigmaBFile(), etag: SIGMA_ETAG, lastModified: SIGMA_LM });
      let recordTime = '2026-12-19T12:00:00Z';
      const clock = { now: Date.parse('2026-12-20T00:00:00Z') };
      const { calls, fetch } = scriptedFetch((call) => {
        const parsed = new URL(call.url);
        if (parsed.hostname !== 'oeis.org') throw new Error(`unexpected ${call.url}`);
        if (parsed.pathname === '/A000203/b000203.txt') return sigma.step(call);
        if (parsed.pathname === '/A000203' && parsed.search === '?fmt=json') {
          return new Response(
            recordBody(
              recordWith({
                number: 203,
                name: 'a(n) = sigma(n).',
                link: ['<a href="/A000203/b000203.txt">Table of n, a(n) for n = 1..100000</a>'],
                time: recordTime,
              }),
            ),
            {
              status: 200,
              headers: { 'content-type': 'application/json', 'last-modified': LM_V2 },
            },
          );
        }
        throw new Error(`unhandled ${call.url}`);
      });
      const service = new OeisService({ fetch, now: () => clock.now, pacer: immediatePacer() });
      holder.service = service;

      // Cold read seeks page 1 and caches both pages; record also cached.
      const first = await runToolContract(oeisGetTerms, {
        aNumber: 'A000203',
        fromIndex: 99_990,
        limit: 5,
      });
      expect(structured(first)).toMatchObject({
        lastAvailableIndex: 100_000,
        bFileModified: SIGMA_LM_ISO,
      });
      await service.getRecord('A000203', createMockContext());
      expect(calls).toHaveLength(3);

      // +30 h comment-only edit moves record.modified past read time; b-file is unchanged.
      clock.now += 30 * HOUR;
      recordTime = '2026-12-21T01:00:00Z';
      await service.getRecord('A000203', createMockContext());
      expect(calls).toHaveLength(4);

      const revalidated = await runToolContract(oeisGetTerms, {
        aNumber: 'A000203',
        fromIndex: 99_990,
        limit: 5,
      });
      expect(revalidated.isError).toBeUndefined();
      expect(structured(revalidated)).toMatchObject({
        source: 'bfile',
        lastAvailableIndex: 100_000,
        bFileModified: SIGMA_LM_ISO,
      });
      expect(textOf(revalidated)).toContain(`**b-file modified:** ${SIGMA_LM_ISO}`);
      expect(calls).toHaveLength(5);
      expect(calls[4]?.headers.get('if-modified-since')).toBe(SIGMA_LM);
      expect(calls[4]?.headers.get('range')).toBe('bytes=0-1048575');
    });

    it('renders bFileModified through inline() in format() and omits the line when absent', () => {
      const base = {
        aNumber: 'A000045',
        source: 'bfile' as const,
        terms: [{ n: 0, value: '0' }],
        firstAvailableIndex: 0,
        lastAvailableIndex: 0,
        bFileUrl: FIB_BFILE_URL,
        bFileCut: false,
        url: 'https://oeis.org/A000045',
      };
      expect(blocksText(oeisGetTerms.format?.(base))).not.toContain('**b-file modified:**');
      const rendered = blocksText(
        oeisGetTerms.format?.({ ...base, bFileModified: '2026-09-02T04:27:57.000Z\n## injected' }),
      );
      expect(rendered).toContain('**b-file modified:** 2026-09-02T04:27:57.000Z ## injected');
      expect(rendered.split('\n').filter((line) => line.startsWith('#'))).toEqual([
        '# A000045 terms',
        '## Terms',
      ]);
    });
  });

  describe('lifecycle notice', () => {
    const HOUR = 60 * 60 * 1000;

    it('omits the lifecycle notice on a cold b-file read of a dead entry without fetching the record', async () => {
      const { calls, result } = await getTerms({ aNumber: 'A305309' }, bFile(fibonacciBFile));
      expect(result.isError).toBeUndefined();
      expect(calls).toHaveLength(1);
      expect(new URL(calls[0]?.url ?? '').pathname).toBe('/A305309/b305309.txt');
      expect(structured(result)).toMatchObject({ source: 'bfile', truncated: false, shown: 15 });
      expect(structured(result).notice).toBeUndefined();
      expect(textOf(result)).not.toContain('withdrawn');
    });

    it('adds no lifecycle notice on a cached fresh ordinary or substring-keyword record with a b-file', async () => {
      for (const keyword of ['nonn,core', 'deadline,allocation']) {
        const raw = recordWith(
          {
            number: 45,
            keyword,
            link: ['<a href="/A000045/b000045.txt">Table of n, a(n) for n = 0..14</a>'],
          },
          fibonacciRecordJson,
        );
        const { calls, service } = serviceOver(record(raw), bFile(fibonacciBFile));
        holder.service = service;
        await service.getRecord('A000045', createMockContext());
        expect(calls).toHaveLength(1);

        const result = await runToolContract(oeisGetTerms, { aNumber: 'A000045' });
        expect(result.isError).toBeUndefined();
        expect(calls).toHaveLength(2);
        expect(structured(result)).toMatchObject({ source: 'bfile', shown: 15 });
        expect(structured(result).notice).toBeUndefined();
      }
    });

    it('adds no lifecycle notice when a cached dead record is stale past 24 h on a b-file read', async () => {
      const clock = { now: 1_800_000_000_000 };
      const deadWithBFile = recordWith(
        {
          number: 305309,
          keyword: 'dead',
          name: 'Duplicate of A085643.',
          link: ['<a href="/A305309/b305309.txt">Table of n, a(n) for n = 0..14</a>'],
        },
        fibonacciRecordJson,
      );
      const { calls, fetch } = scriptedFetch(record(deadWithBFile), bFile(fibonacciBFile));
      const service = new OeisService({ fetch, now: () => clock.now, pacer: immediatePacer() });
      holder.service = service;
      await service.getRecord('A305309', createMockContext());
      clock.now += 25 * HOUR;

      const result = await runToolContract(oeisGetTerms, { aNumber: 'A305309' });
      expect(result.isError).toBeUndefined();
      expect(calls).toHaveLength(2);
      expect(new URL(calls[1]?.url ?? '').pathname).toBe('/A305309/b305309.txt');
      expect(structured(result)).toMatchObject({ source: 'bfile', shown: 15 });
      expect(structured(result).notice).toBeUndefined();
    });

    const DEAD_NOTICE =
      'This entry is withdrawn (keyword dead); its name gives the reason and usually the replacement A-number — pass that to oeis_get_sequence.';
    const RESERVED_NOTICE =
      'This A-number is reserved or recycled and has no published sequence yet.';

    it('prepends the dead notice before the data-line notice when falling back from a synthesized b-file (A305309 shape)', async () => {
      const deadNoBFile = recordWith(
        {
          number: 305309,
          keyword: 'dead',
          name: 'Duplicate of A085643.',
          data: '1,2,3,5',
          offset: '1,2',
          link: undefined,
        },
        minimalRecordJson,
      );
      const { calls, result } = await getTerms(
        { aNumber: 'A305309' },
        bFile(synthesizedBFile('A305309', ['1', '2', '3', '5'], 1)),
        record(deadNoBFile),
      );
      expect(result.isError).toBeUndefined();
      expect(calls).toHaveLength(2);
      const expected = `${DEAD_NOTICE} This entry has no b-file; these are the data-line terms only.`;
      expect(structured(result)).toMatchObject({
        source: 'data',
        truncated: false,
        shown: 4,
        notice: expected,
      });
      expect(textOf(result)).toContain(expected);

      // Paginated data-line slice keeps lifecycle first, then data-line, then continuation.
      const paged = await getTerms(
        { aNumber: 'A305309', limit: 2 },
        bFile(synthesizedBFile('A305309', ['1', '2', '3', '5'], 1)),
        record(deadNoBFile),
      );
      expect(paged.result.isError).toBeUndefined();
      const pagedExpected = `${DEAD_NOTICE} This entry has no b-file; these are the data-line terms only. More terms follow; call again with fromIndex 3.`;
      expect(structured(paged.result)).toMatchObject({
        source: 'data',
        truncated: true,
        shown: 2,
        nextFromIndex: 3,
        notice: pagedExpected,
      });
      expect(textOf(paged.result)).toContain(pagedExpected);
    });

    it.each([
      ['dead', DEAD_NOTICE],
      ['allocated', RESERVED_NOTICE],
      ['recycled', RESERVED_NOTICE],
      ['allocated,dead', DEAD_NOTICE],
    ])(
      'prepends the lifecycle notice on a b-file read when a fresh %s record is cached (0 extra requests)',
      async (keyword, expectedNotice) => {
        const raw = recordWith(
          {
            number: 305309,
            keyword,
            name: 'Duplicate of A085643.',
            link: ['<a href="/A305309/b305309.txt">Table of n, a(n) for n = 0..14</a>'],
          },
          fibonacciRecordJson,
        );
        const { calls, service } = serviceOver(record(raw), bFile(fibonacciBFile));
        holder.service = service;
        await service.getRecord('A305309', createMockContext());
        expect(calls).toHaveLength(1);

        // Full slice: no other notices -> ctx.enrich.notice delivers lifecycle on both surfaces.
        const whole = await runToolContract(oeisGetTerms, { aNumber: 'A305309' });
        expect(whole.isError).toBeUndefined();
        expect(calls).toHaveLength(2);
        expect(new URL(calls[1]?.url ?? '').pathname).toBe('/A305309/b305309.txt');
        expect(structured(whole)).toMatchObject({
          source: 'bfile',
          truncated: false,
          shown: 15,
          notice: expectedNotice,
        });
        expect(textOf(whole)).toContain(expectedNotice);

        // Paginated slice (from cache): ctx.enrich.truncated delivers lifecycle first on both surfaces.
        const paged = await runToolContract(oeisGetTerms, { aNumber: 'A305309', limit: 5 });
        expect(paged.isError).toBeUndefined();
        expect(calls).toHaveLength(2);
        const expectedPaged = `${expectedNotice} More terms follow; call again with fromIndex 5.`;
        expect(structured(paged)).toMatchObject({
          source: 'bfile',
          truncated: true,
          shown: 5,
          nextFromIndex: 5,
          notice: expectedPaged,
        });
        expect(textOf(paged)).toContain(expectedPaged);
      },
    );

    it('prepends the lifecycle notice when the #12 retry refetches a dead record that links a b-file', async () => {
      const clock = { now: 1_800_000_000_000 };
      const unlinked = recordWith(
        { number: 305309, keyword: 'dead', name: 'Duplicate of A085643.', link: undefined },
        minimalRecordJson,
      );
      const linked = recordWith(
        {
          number: 305309,
          keyword: 'dead',
          name: 'Duplicate of A085643.',
          link: ['<a href="/A305309/b305309.txt">Table of n, a(n) for n = 1..5</a>'],
          revision: 4,
          time: '2026-10-01T09:00:00-04:00',
        },
        minimalRecordJson,
      );
      const { calls, fetch } = scriptedFetch(
        bFile(synthesizedBFile('A305309', ['1', '2', '3'], 1)),
        record(unlinked),
        record(linked),
        bFile(bFileText(['1', '2', '3', '5', '8'], 1)),
      );
      const service = new OeisService({ fetch, now: () => clock.now, pacer: immediatePacer() });
      holder.service = service;

      const before = await runToolContract(oeisGetTerms, { aNumber: 'A305309' });
      expect(structured(before)).toMatchObject({ source: 'data' });
      clock.now += 25 * HOUR;

      const after = await runToolContract(oeisGetTerms, { aNumber: 'A305309' });
      expect(after.isError).toBeUndefined();
      expect(calls).toHaveLength(4);
      expect(structured(after)).toMatchObject({
        source: 'bfile',
        shown: 5,
        notice: DEAD_NOTICE,
      });
      expect(textOf(after)).toContain(DEAD_NOTICE);
    });

    it('describes lifecycle notices in enrichment.notice', () => {
      const desc = oeisGetTerms.enrichment?.notice?.description ?? '';
      expect(desc).toContain('withdrawn (dead)');
      expect(desc).toContain('reserved or recycled');
    });
  });

  describe('25,000-term cap and parts-exhausted continuation', () => {
    /** 100,001 terms (n = 0..100000): page 0 holds ~87k pairs, matching A005132's two-part layout. */
    let bigFileBody: string | undefined;
    const bigFile = () => {
      bigFileBody ??= bFileText(Array.from({ length: 100_001 }, (_, i) => String(i * 2)));
      return rangedFile({ body: bigFileBody, etag: '"a005132"' });
    };

    /** 3-part b-file with 500-digit values so part 0 + part 1 together hold ~4,100 pairs (< 5,000). */
    let wideFileBody: string | undefined;
    const wideFile = () => {
      wideFileBody ??= bFileText(
        Array.from({ length: 6_500 }, (_, i) => `${i + 1}`.padEnd(500, '7')),
      );
      return rangedFile({ body: wideFileBody, etag: '"wide-3part"' });
    };

    it('serves 25,000 terms with cap notice for limit 200,000 on a 100,001-term b-file in 1 request', async () => {
      const { calls, result } = await getTerms(
        { aNumber: 'A005132', limit: 200_000 },
        bigFile().step,
      );
      expect(result.isError).toBeUndefined();
      expect(calls).toHaveLength(1);
      expect(terms(result)).toHaveLength(25_000);
      expect(terms(result)[0]).toEqual({ n: 0, value: '0' });
      expect(terms(result).at(-1)).toEqual({ n: 24_999, value: '49998' });
      const capped =
        'Stopped after 25000 terms, the most one call returns (limit was 200000); call again with fromIndex 25000.';
      expect(structured(result)).toMatchObject({
        shown: 25_000,
        cap: 25_000,
        truncated: true,
        nextFromIndex: 25_000,
        notice: capped,
      });
      const text = textOf(result);
      expect(text).toContain(capped);
      expect(text).toContain('**cap:** 25000');
      expect(text).toContain('**shown:** 25000');
      expect(text).toContain('**Next slice:** call again with fromIndex 25000.');
      expect(text).not.toContain('More terms follow');
    });

    it('serves limit 25,000 unclamped with plain continuation notice when read parts suffice', async () => {
      const { calls, result } = await getTerms(
        { aNumber: 'A005132', limit: 25_000 },
        bigFile().step,
      );
      expect(result.isError).toBeUndefined();
      expect(calls).toHaveLength(1);
      expect(terms(result)).toHaveLength(25_000);
      const expected = 'More terms follow; call again with fromIndex 25000.';
      expect(structured(result)).toMatchObject({
        shown: 25_000,
        cap: 25_000,
        truncated: true,
        nextFromIndex: 25_000,
        notice: expected,
      });
      expect(textOf(result)).toContain(expected);
      expect(textOf(result)).not.toContain('most one call returns');
      expect(textOf(result)).not.toContain('b-file parts read ended');
    });

    it.each([
      [5_000, 5_000],
      [25_000, 25_000],
      [50_000, 25_000],
    ])(
      'reports parts-exhausted notice for limit %i (applied %i) when 2 joined parts run out before limit while part 2 remains',
      async (requestedLimit, appliedLimit) => {
        const { service, calls } = serviceOver(wideFile().step);
        holder.service = service;
        const first = await runToolContract(oeisGetTerms, {
          aNumber: 'A000032',
          limit: requestedLimit,
        });
        expect(first.isError).toBeUndefined();
        expect(calls).toHaveLength(2);
        const shown = structured(first).shown as number;
        const nextFromIndex = structured(first).nextFromIndex as number;
        expect(shown).toBeGreaterThan(2_000);
        expect(shown).toBeLessThan(appliedLimit);
        expect(nextFromIndex).toBe(shown);
        const expected = `The b-file parts read ended after ${shown} terms (limit ${appliedLimit}); call again with fromIndex ${nextFromIndex} to continue.`;
        expect(structured(first)).toMatchObject({
          bFileCut: true,
          truncated: true,
          shown,
          cap: appliedLimit,
          nextFromIndex,
          notice: expected,
        });
        expect(textOf(first)).toContain(expected);
        expect(textOf(first)).not.toContain('most one call returns');

        // Following nextFromIndex reads part 2 and finishes the file cleanly.
        const second = await runToolContract(oeisGetTerms, {
          aNumber: 'A000032',
          fromIndex: nextFromIndex,
          limit: requestedLimit,
        });
        expect(second.isError).toBeUndefined();
        expect(terms(second)[0]?.n).toBe(nextFromIndex);
        expect(terms(second).at(-1)?.n).toBe(6_499);
        expect(structured(second)).toMatchObject({ bFileCut: false, truncated: false });
        expect(structured(second)).not.toHaveProperty('nextFromIndex');
      },
    );

    it('uses singular "1 term" in parts-exhausted notice when read parts end after a single term', async () => {
      // Part 0 ends at n = lastPart0N; part 1 is >1 MiB of comments only (no new pairs, no malformed lines); part 2 holds more terms.
      const part0Lines: string[] = [];
      let bytes = 0;
      let n = 0;
      while (bytes + 12 < ONE_MIB) {
        const line = `${n} ${n}\n`;
        part0Lines.push(line);
        bytes += line.length;
        n++;
      }
      const lastPart0N = n - 1;
      const commentLine = `# ${'c'.repeat(1020)}\n`;
      const commentBlock = commentLine.repeat(Math.ceil((ONE_MIB + 8_192) / commentLine.length));
      const tailLines = `${n} ${n}\n${n + 1} ${n + 1}\n`;
      const body = `${part0Lines.join('')}${commentBlock}${tailLines}`;

      const { calls, result } = await getTerms(
        { aNumber: 'A000001', fromIndex: lastPart0N, limit: 10 },
        rangedFile({ body, etag: '"singular-exhausted"' }).step,
      );
      expect(result.isError).toBeUndefined();
      expect(calls).toHaveLength(2);
      const expected = `The b-file parts read ended after 1 term (limit 10); call again with fromIndex ${lastPart0N + 1} to continue.`;
      expect(structured(result)).toMatchObject({
        bFileCut: true,
        truncated: true,
        shown: 1,
        cap: 10,
        nextFromIndex: lastPart0N + 1,
        notice: expected,
      });
      expect(textOf(result)).toContain(expected);
      expect(textOf(result)).not.toContain('after 1 terms');
    });

    it('keeps nextPartUnavailable precedence ahead of parts-exhausted when the optional part fails', async () => {
      const PAGE0_LAST = 87_084;
      const sigma = rangedFile({ body: sigmaBFile(), etag: SIGMA_ETAG });
      const { calls, result } = await getTerms(
        { aNumber: 'A000203', fromIndex: PAGE0_LAST - 100, limit: 50_000 },
        sigma.step,
        res('rate limited', { status: 429, headers: { 'retry-after': '120' } }),
      );
      expect(result.isError).toBeUndefined();
      const expected = `The next b-file part could not extend this slice; call again with fromIndex ${PAGE0_LAST + 1}.`;
      expect(structured(result)).toMatchObject({
        bFileCut: true,
        truncated: true,
        shown: 101,
        cap: 25_000,
        nextFromIndex: PAGE0_LAST + 1,
        notice: expected,
      });
      expect(textOf(result)).toContain(expected);
      expect(textOf(result)).not.toContain('b-file parts read ended');
      expect(calls).toHaveLength(2);
    });

    it('describes the 25,000 per-call cap on the tool, limit input, and cap enrichment', () => {
      expect(oeisGetTerms.description).toContain('25,000');
      expect(oeisGetTerms.description).not.toContain('1000');
      expect(oeisGetTerms.input.shape.limit.description).toContain('25,000');
      expect(oeisGetTerms.input.shape.limit.description).not.toContain('1000');
      expect(oeisGetTerms.enrichment?.cap?.description).toContain('25,000');
      expect(oeisGetTerms.enrichment?.cap?.description).not.toContain('1000');
    });
  });

  describe('DataCanvas gating and staging (#38)', () => {
    const stagedTermsTool = buildOeisGetTerms(true);
    const baseTermsTool = buildOeisGetTerms(false);
    const describeTool = buildOeisDataframeDescribe(true);
    const queryTool = buildOeisDataframeQuery(true);

    describe('gating and schemas', () => {
      it('omits canvas inputs, outputs, prose, and errors when canvas is disabled', () => {
        const inputKeys = Object.keys(baseTermsTool.input.shape);
        const outputKeys = Object.keys(baseTermsTool.output.shape);
        expect(inputKeys).not.toContain('stage');
        expect(inputKeys).not.toContain('canvas_id');
        expect(outputKeys).not.toContain('canvas_id');
        expect(outputKeys).not.toContain('dataset');
        expect(outputKeys).not.toContain('stagedThrough');
        expect(outputKeys).not.toContain('stageComplete');
        expect(baseTermsTool.description).not.toContain('oeis_dataframe_');
        expect(baseTermsTool.description).not.toContain('stage:');
        expect(baseTermsTool.enrichment?.notice?.description).not.toContain('staging');
        expect(baseTermsTool.errors?.map((e) => e.reason)).toEqual([
          'sequence_not_found',
          'pacer_shed',
          'upstream_rate_limited',
          'upstream_unparseable',
        ]);

        const report = validateDefinitions({
          tools: [baseTermsTool, buildOeisDataframeDescribe(false), buildOeisDataframeQuery(false)],
        });
        expect(report.errors).toEqual([]);
        expect(report.warnings).toEqual([]);
      });

      it('exposes staging schema, accepts form-client blanks, and rejects malformed canvas_id when enabled', async () => {
        const inputSchema = z.toJSONSchema(stagedTermsTool.input, {
          io: 'input',
          unrepresentable: 'any',
        });
        expect(inputSchema.properties?.stage).toMatchObject({ type: 'boolean', default: false });
        expect(inputSchema.properties?.canvas_id).toMatchObject({
          type: 'string',
          pattern: '^[A-Za-z0-9_-]{10}$',
        });
        expect(Object.keys(stagedTermsTool.output.shape)).toEqual(
          expect.arrayContaining(['canvas_id', 'dataset', 'stagedThrough', 'stageComplete']),
        );
        expect(stagedTermsTool.errors?.map((e) => e.reason)).toEqual([
          'sequence_not_found',
          'canvas_id_without_stage',
          'canvas_not_found',
          'canvas_capacity_exhausted',
          'pacer_shed',
          'upstream_rate_limited',
          'upstream_unparseable',
        ]);
        for (const entry of stagedTermsTool.errors ?? []) {
          expect(entry.recovery).not.toContain('dataframe_drop');
        }

        // Blank form-client values read as default / omitted; string booleans parse.
        expect(
          stagedTermsTool.input.parse({ aNumber: 'A45', stage: '', canvas_id: '' }),
        ).toMatchObject({ stage: false, canvas_id: undefined });
        expect(
          stagedTermsTool.input.parse({ aNumber: 'A45', stage: 'true', canvas_id: 'AbCdEf0123' }),
        ).toMatchObject({ stage: true, canvas_id: 'AbCdEf0123' });

        // Malformed canvas_id fails at argument validation with CanvasIdSchema's message (0 fetches).
        const { calls, service } = serviceOver(bFile(fibonacciBFile));
        holder.service = service;
        for (const bad of ['x', 'a005132']) {
          const badResult = await runToolContract(stagedTermsTool, {
            aNumber: 'A45',
            stage: true,
            canvas_id: bad,
          });
          expect(badResult.isError).toBe(true);
          expect(errorOf(badResult)).toMatchObject({
            code: JsonRpcErrorCode.InvalidParams,
            data: { reason: 'invalid_arguments' },
          });
          expect(errorOf(badResult).message).toContain('10 characters');
        }
        expect(calls).toHaveLength(0);

        const report = validateDefinitions({
          tools: [stagedTermsTool, describeTool, queryTool],
        });
        expect(report.errors).toEqual([]);
        expect(report.warnings).toEqual([]);
      });

      it('keeps stage: false on the normal non-staging path with zero canvas access', async () => {
        setCanvas(undefined);
        const { calls, service } = serviceOver(bFile(fibonacciBFile));
        holder.service = service;
        const result = await runToolContract(stagedTermsTool, { aNumber: 'A45', stage: false });
        expect(result.isError).toBeUndefined();
        expect(calls).toHaveLength(1);
        expect(structured(result)).not.toHaveProperty('canvas_id');
        expect(structured(result)).not.toHaveProperty('dataset');
        expect(structured(result)).not.toHaveProperty('stageComplete');
        expect(structured(result)).not.toHaveProperty('stagedThrough');
      });
    });

    describe('real DuckDB staging', () => {
      let canvas: DataCanvas;

      beforeAll(async () => {
        const created = createCanvasService(
          parseConfig({ CANVAS_PROVIDER_TYPE: 'duckdb', CANVAS_SWEEPER_INTERVAL_MS: '0' }),
        );
        if (!created) throw new Error('Expected DuckDB canvas service');
        canvas = created;
        setCanvas(canvas);
        // Warm up DuckDB once so individual tests run fast on both Bun and Node.
        const ctx = createMockContext();
        const warm = await canvas.acquire(undefined, ctx);
        await canvas.drop(warm.canvasId, ctx);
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

      it('stages a 100,001-term 2-part A005132-shaped b-file in 2 requests and queries smallest missing integer', async () => {
        // Values skip 42 (0..41, 43..100001) so smallest missing non-negative integer is 42.
        const body = bFileText(
          Array.from({ length: 100_001 }, (_, i) => String(i < 42 ? i : i + 1)),
        );
        const LM = 'Wed, 02 Sep 2026 04:27:57 GMT';
        const { calls, service } = serviceOver(
          rangedFile({ body, etag: '"a005132-stage"', lastModified: LM }).step,
        );
        holder.service = service;

        const staged = await runToolContract(stagedTermsTool, {
          aNumber: 'A005132',
          stage: true,
          limit: 5,
        });
        expect(staged.isError).toBeUndefined();
        expect(calls).toHaveLength(2);

        const data = structured(staged);
        const canvasId = data.canvas_id as string;
        expect(canvasId).toMatch(/^[A-Za-z0-9_-]{10}$/);
        expect(data).toMatchObject({
          aNumber: 'A005132',
          source: 'bfile',
          dataset: 'a005132',
          stageComplete: true,
          firstAvailableIndex: 0,
          lastAvailableIndex: 100_000,
          nextFromIndex: 5,
          bFileCut: false,
          bFileModified: '2026-09-02T04:27:57.000Z',
          shown: 5,
          truncated: true,
        });
        expect(data).not.toHaveProperty('stagedThrough');
        expect(terms(staged)).toEqual([
          { n: 0, value: '0' },
          { n: 1, value: '1' },
          { n: 2, value: '2' },
          { n: 3, value: '3' },
          { n: 4, value: '4' },
        ]);

        const text = textOf(staged);
        expect(text).toContain(`**Canvas ID:** \`${canvasId}\``);
        expect(text).toContain('**Dataset table:** `a005132`');
        expect(text).toContain('**Stage complete:** true');
        expect(text).not.toContain('**Staged through:**');

        // Describe confirms 100,001 rows and exact BIGINT / VARCHAR schema.
        const described = await runToolContract(describeTool, { canvas_id: canvasId });
        expect(described.isError).toBeUndefined();
        expect(structured(described)).toEqual({
          canvas_id: canvasId,
          tables: [
            {
              name: 'a005132',
              kind: 'table',
              rowCount: 100_001,
              columns: [
                { name: 'n', type: 'BIGINT', engineType: 'BIGINT', nullable: false },
                { name: 'value', type: 'VARCHAR', engineType: 'VARCHAR', nullable: false },
              ],
            },
          ],
        });

        // Query finds the smallest missing non-negative integer (42) over all 100,001 rows.
        const queried = await runToolContract(queryTool, {
          canvas_id: canvasId,
          sql: `
            WITH nums AS (
              SELECT UNNEST(range(0, 100)) AS candidate
            )
            SELECT MIN(candidate) AS smallest_missing
            FROM nums
            WHERE CAST(candidate AS VARCHAR) NOT IN (SELECT value FROM a005132)
          `,
        });
        expect(queried.isError).toBeUndefined();
        expect(structured(queried).rows).toEqual([{ smallest_missing: '42' }]);
      });

      it('supports cross-sequence joins on a shared canvas_id with HUGEINT and BIGNUM arithmetic and atomic re-stage', async () => {
        const HUGE_38 = '12345678901234567890123456789012345678';
        const BIG_50_A = '12345678901234567890123456789012345678901234567890';
        const BIG_50_B = '98765432109876543210987654321098765432109876543210';
        const BIG_SUM = '111111111011111111101111111110111111111011111111100';

        const seqA = bFileText(['1', '-24', HUGE_38, BIG_50_A], 1);
        const seqB = bFileText(['1', '2049', '515', BIG_50_B], 1);
        const seqAUpdated = bFileText(['1', '-24', HUGE_38, BIG_50_A, '999'], 1);

        const { service } = serviceOver(bFile(seqA), bFile(seqB));
        holder.service = service;

        const first = await runToolContract(stagedTermsTool, { aNumber: 'A000594', stage: true });
        expect(first.isError).toBeUndefined();
        const canvasId = structured(first).canvas_id as string;

        const second = await runToolContract(stagedTermsTool, {
          aNumber: 'A013959',
          stage: true,
          canvas_id: canvasId,
        });
        expect(second.isError).toBeUndefined();
        expect(structured(second)).toMatchObject({
          canvas_id: canvasId,
          dataset: 'a013959',
          stageComplete: true,
        });

        // Cross-sequence join with exact HUGEINT % 691 and BIGNUM >38-digit sum.
        const joined = await runToolContract(queryTool, {
          canvas_id: canvasId,
          sql: `
            SELECT
              a.n,
              ((TRY_CAST(a.value AS HUGEINT) % 691) + 691) % 691 AS a_mod,
              ((TRY_CAST(b.value AS HUGEINT) % 691) + 691) % 691 AS b_mod,
              TRY_CAST(a.value AS BIGNUM) + TRY_CAST(b.value AS BIGNUM) AS sum_big
            FROM a000594 a
            JOIN a013959 b ON a.n = b.n
            ORDER BY a.n
          `,
        });
        expect(joined.isError).toBeUndefined();
        expect(structured(joined).rows).toEqual([
          { n: '1', a_mod: '1', b_mod: '1', sum_big: '2' },
          { n: '2', a_mod: '667', b_mod: '667', sum_big: '2025' },
          {
            n: '3',
            a_mod: '515',
            b_mod: '515',
            sum_big: '12345678901234567890123456789012346193',
          },
          { n: '4', a_mod: null, b_mod: null, sum_big: BIG_SUM },
        ]);

        // Re-staging A000594 onto the same canvas replaces table a000594 atomically.
        const fresh = serviceOver(bFile(seqAUpdated));
        holder.service = fresh.service;
        const restaged = await runToolContract(stagedTermsTool, {
          aNumber: 'A000594',
          stage: true,
          canvas_id: canvasId,
        });
        expect(restaged.isError).toBeUndefined();
        const desc = await runToolContract(describeTool, {
          canvas_id: canvasId,
          table: 'a000594',
        });
        expect((structured(desc).tables as { rowCount: number }[])[0]?.rowCount).toBe(5);
      });

      const SIGMA_PAGE0_LAST = 87_084;

      it('handles partial staging on first_mib_only (200 without byte ranges)', async () => {
        const { service } = serviceOver(
          bFile(sigmaBFile(), { 'content-length': String(sigmaBFile().length) }),
        );
        holder.service = service;
        const resPartial = await runToolContract(stagedTermsTool, {
          aNumber: 'A000203',
          stage: true,
          limit: 3,
        });
        expect(resPartial.isError).toBeUndefined();
        const data = structured(resPartial);
        expect(data).toMatchObject({
          dataset: 'a000203',
          stageComplete: false,
          stagedThrough: SIGMA_PAGE0_LAST,
          bFileCut: true,
        });
        expect(String(data.notice)).toContain('Staging stopped early at n = 87084');
        expect(String(data.notice)).toContain('first 1 MiB');
        expect(textOf(resPartial)).toContain('**Stage complete:** false');
        expect(textOf(resPartial)).toContain('**Staged through:** n = 87084');
      });

      it('handles partial staging on etag_changed (206 mismatched ETag on part 1)', async () => {
        const sigma = rangedFile({ body: sigmaBFile(), etag: SIGMA_ETAG });
        const { service } = serviceOver(sigma.step, (call) => {
          const response = sigma.step(call);
          response.headers.set('etag', '"different"');
          return response;
        });
        holder.service = service;
        const resPartial = await runToolContract(stagedTermsTool, {
          aNumber: 'A000203',
          stage: true,
          limit: 2,
        });
        expect(resPartial.isError).toBeUndefined();
        expect(structured(resPartial)).toMatchObject({
          stageComplete: false,
          stagedThrough: SIGMA_PAGE0_LAST,
          bFileCut: true,
        });
        expect(String(structured(resPartial).notice)).toContain('changed on oeis.org');
      });

      it('handles partial staging on upstream_error (429 on part 1) and reuses cached part 0 on repeat', async () => {
        const sigma = rangedFile({ body: sigmaBFile(), etag: SIGMA_ETAG });
        const { calls, service } = serviceOver(
          sigma.step,
          res('slow down', { status: 429, headers: { 'retry-after': '120' } }),
          sigma.step,
        );
        holder.service = service;
        const resPartial = await runToolContract(stagedTermsTool, {
          aNumber: 'A000203',
          stage: true,
          limit: 2,
        });
        expect(resPartial.isError).toBeUndefined();
        const canvasId = structured(resPartial).canvas_id as string;
        expect(structured(resPartial)).toMatchObject({
          stageComplete: false,
          stagedThrough: SIGMA_PAGE0_LAST,
          bFileCut: true,
        });
        expect(String(structured(resPartial).notice)).toContain('error on a later part');
        expect(calls).toHaveLength(2);

        // Repeat call reuses cached part 0 and fetches ONLY part 1 (1 extra fetch, total 3).
        const retried = await runToolContract(stagedTermsTool, {
          aNumber: 'A000203',
          stage: true,
          canvas_id: canvasId,
          limit: 2,
        });
        expect(retried.isError).toBeUndefined();
        expect(structured(retried)).toMatchObject({
          stageComplete: true,
          lastAvailableIndex: 100_000,
          bFileCut: false,
        });
        expect(calls).toHaveLength(3);
      });

      it('handles partial staging on pacer_shed on part 1', async () => {
        const pacer = createPacer({
          name: 'stage-pacer-shed',
          minStartGapMs: 10_000,
          maxConcurrent: 1,
        });
        try {
          const { calls, fetch } = scriptedFetch(
            rangedFile({ body: sigmaBFile(), etag: SIGMA_ETAG }).step,
          );
          holder.service = new OeisService({ fetch, pacer, queueMaxWaitMs: 1_000 });
          const resPartial = await runToolContract(stagedTermsTool, {
            aNumber: 'A000203',
            stage: true,
            limit: 2,
          });
          expect(resPartial.isError).toBeUndefined();
          expect(structured(resPartial)).toMatchObject({
            stageComplete: false,
            stagedThrough: SIGMA_PAGE0_LAST,
            bFileCut: true,
          });
          expect(String(structured(resPartial).notice)).toContain('queue wait budget');
          expect(calls).toHaveLength(1);
        } finally {
          pacer.dispose();
        }
      });

      it('handles partial staging on call deadline expiry during part 1', async () => {
        vi.useFakeTimers();
        try {
          const sigma = rangedFile({ body: sigmaBFile(), etag: SIGMA_ETAG });
          const { service } = serviceOver(sigma.step, (call) => hang(call.init.signal));
          holder.service = service;
          const resPartial = await withBackoff(
            runToolContract(stagedTermsTool, {
              aNumber: 'A000203',
              stage: true,
              limit: 2,
            }),
          );
          expect(resPartial.isError).toBeUndefined();
          expect(structured(resPartial)).toMatchObject({
            stageComplete: false,
            stagedThrough: SIGMA_PAGE0_LAST,
            bFileCut: true,
          });
          expect(String(structured(resPartial).notice)).toContain('50-second call deadline');
        } finally {
          vi.useRealTimers();
        }
      });

      it('stages data-line fallback, 0-row reserved entries with explicit schema, lifecycle-first notices, and #12 retry', async () => {
        // Data-line fallback
        {
          const { service } = serviceOver(missing(), record(minimalRecordJson));
          holder.service = service;
          const resData = await runToolContract(stagedTermsTool, {
            aNumber: 'A388000',
            stage: true,
          });
          expect(resData.isError).toBeUndefined();
          const canvasId = structured(resData).canvas_id as string;
          expect(structured(resData)).toMatchObject({
            source: 'data',
            dataset: 'a388000',
            stageComplete: true,
            bFileCut: false,
          });
          const q = await runToolContract(queryTool, {
            canvas_id: canvasId,
            sql: 'SELECT n, value FROM a388000 ORDER BY n',
          });
          expect(structured(q).rows).toEqual([
            { n: '1', value: '1' },
            { n: '2', value: '2' },
            { n: '3', value: '3' },
          ]);
        }

        // Reserved entry (allocated, no offset/terms) -> 0-row table with explicit schema & lifecycle notice FIRST.
        {
          const { service } = serviceOver(missing(), record(reservedRecordJson));
          holder.service = service;
          const resReserved = await runToolContract(stagedTermsTool, {
            aNumber: 'A397217',
            stage: true,
          });
          expect(resReserved.isError).toBeUndefined();
          const canvasId = structured(resReserved).canvas_id as string;
          expect(structured(resReserved)).toMatchObject({
            source: 'data',
            dataset: 'a397217',
            stageComplete: true,
            terms: [],
          });
          expect(String(structured(resReserved).notice)).toMatch(
            /^This A-number is reserved or recycled/,
          );
          const desc = await runToolContract(describeTool, { canvas_id: canvasId });
          expect(structured(desc)).toEqual({
            canvas_id: canvasId,
            tables: [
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
        }

        // #12 retry: b-file miss followed by record listing bFileUrl retries readBFileForStaging.
        {
          const linked = recordWith(
            {
              number: 45,
              keyword: 'dead',
              link: ['<a href="/A000045/b000045.txt">Table of n, a(n) for n = 0..14</a>'],
            },
            fibonacciRecordJson,
          );
          const { calls, service } = serviceOver(missing(), record(linked), bFile(fibonacciBFile));
          holder.service = service;
          const resRetry = await runToolContract(stagedTermsTool, {
            aNumber: 'A000045',
            stage: true,
          });
          expect(resRetry.isError).toBeUndefined();
          expect(calls).toHaveLength(3);
          expect(structured(resRetry)).toMatchObject({
            source: 'bfile',
            dataset: 'a000045',
            stageComplete: true,
            lastAvailableIndex: 14,
          });
          expect(String(structured(resRetry).notice)).toMatch(
            /^This entry is withdrawn \(keyword dead\)/,
          );
        }
      });

      it('propagates caller abort without staging anything on an existing canvas or minting a new one', async () => {
        // Seed an existing canvas with a000045.
        const seedService = serviceOver(bFile(fibonacciBFile));
        holder.service = seedService.service;
        const seeded = await runToolContract(stagedTermsTool, { aNumber: 'A000045', stage: true });
        const existingCanvasId = structured(seeded).canvas_id as string;

        // Abort mid-read targeting the existing canvas: must not stage a000203.
        const controller = new AbortController();
        const sigma = rangedFile({ body: sigmaBFile(), etag: SIGMA_ETAG });
        const midAbort = serviceOver(sigma.step, (call) => {
          controller.abort();
          return hang(call.init.signal);
        });
        holder.service = midAbort.service;
        const aborted = await runToolContract(
          stagedTermsTool,
          { aNumber: 'A000203', stage: true, canvas_id: existingCanvasId },
          { context: { signal: controller.signal } },
        );
        expect(aborted.isError).toBe(true);
        expect(errorOf(aborted).code).toBe(JsonRpcErrorCode.RequestCancelled);

        const desc = await runToolContract(describeTool, { canvas_id: existingCanvasId });
        expect((structured(desc).tables as { name: string }[]).map((t) => t.name)).toEqual([
          'a000045',
        ]);

        // Abort mid-read when minting lazily (canvas_id omitted) leaks 0 canvases.
        const capped = createCanvasService(
          parseConfig({
            CANVAS_PROVIDER_TYPE: 'duckdb',
            CANVAS_MAX_CANVASES_PER_TENANT: '1',
            CANVAS_SWEEPER_INTERVAL_MS: '0',
            MCP_TRANSPORT_TYPE: 'stdio',
          }),
        );
        if (!capped) throw new Error('Expected capped DuckDB canvas');
        try {
          setCanvas(capped);
          const lazyController = new AbortController();
          const lazySigma = rangedFile({ body: sigmaBFile(), etag: SIGMA_ETAG });
          holder.service = serviceOver(lazySigma.step, (call) => {
            lazyController.abort();
            return hang(call.init.signal);
          }).service;
          const lazyAborted = await runToolContract(
            stagedTermsTool,
            { aNumber: 'A000203', stage: true },
            { context: { signal: lazyController.signal } },
          );
          expect(lazyAborted.isError).toBe(true);
          expect(errorOf(lazyAborted).code).toBe(JsonRpcErrorCode.RequestCancelled);

          // Slot 1 is still completely free after the aborted lazy stage.
          holder.service = serviceOver(bFile(fibonacciBFile)).service;
          const afterAbort = await runToolContract(stagedTermsTool, {
            aNumber: 'A000045',
            stage: true,
          });
          expect(afterAbort.isError).toBeUndefined();
        } finally {
          setCanvas(canvas);
          await capped.shutdown(createMockContext());
        }
      });

      it('rejects canvas_id without stage: true and unknown canvas_id at 0 upstream requests with OEIS hints', async () => {
        const { calls, service } = serviceOver(bFile(fibonacciBFile));
        holder.service = service;

        const withoutStage = await runToolContract(stagedTermsTool, {
          aNumber: 'A000045',
          canvas_id: 'AbCdEf0123',
        });
        expect(withoutStage.isError).toBe(true);
        expect(errorOf(withoutStage)).toMatchObject({
          code: JsonRpcErrorCode.InvalidParams,
          data: {
            reason: 'canvas_id_without_stage',
            recovery: { hint: expect.stringContaining('stage: true') },
          },
        });
        expect(textOf(withoutStage)).toContain('reason canvas_id_without_stage');
        expect(calls).toHaveLength(0);

        const unknownCanvas = await runToolContract(stagedTermsTool, {
          aNumber: 'A000045',
          stage: true,
          canvas_id: 'ZzZzZz0123',
        });
        expect(unknownCanvas.isError).toBe(true);
        expect(errorOf(unknownCanvas)).toMatchObject({
          code: JsonRpcErrorCode.NotFound,
          data: {
            reason: 'canvas_not_found',
            recovery: { hint: expect.stringContaining('oeis_get_terms') },
          },
        });
        const hint = String(
          (errorOf(unknownCanvas).data.recovery as { hint?: string } | undefined)?.hint ?? '',
        );
        expect(hint).not.toContain('dataframe_drop');
        expect(textOf(unknownCanvas)).toContain('reason canvas_not_found');
        expect(textOf(unknownCanvas)).toContain('oeis_get_terms');
        expect(calls).toHaveLength(0);
      });

      it('enforces lazy minting on sequence_not_found and delivers OEIS canvas_capacity_exhausted hint without drop tool', async () => {
        const capped = createCanvasService(
          parseConfig({
            CANVAS_PROVIDER_TYPE: 'duckdb',
            CANVAS_MAX_CANVASES_PER_TENANT: '1',
            CANVAS_SWEEPER_INTERVAL_MS: '0',
            MCP_TRANSPORT_TYPE: 'stdio',
          }),
        );
        if (!capped) throw new Error('Expected capped DuckDB canvas');
        try {
          setCanvas(capped);

          // sequence_not_found with omitted canvas_id must NOT consume the 1 canvas slot.
          holder.service = serviceOver(missing(), missing()).service;
          const notFoundRes = await runToolContract(stagedTermsTool, {
            aNumber: 'A999999',
            stage: true,
          });
          expect(notFoundRes.isError).toBe(true);
          expect(errorOf(notFoundRes).data.reason).toBe('sequence_not_found');

          // First valid stage consumes the 1 slot cleanly (proving sequence_not_found leaked 0 canvases).
          holder.service = serviceOver(bFile(fibonacciBFile)).service;
          const first = await runToolContract(stagedTermsTool, {
            aNumber: 'A000045',
            stage: true,
          });
          expect(first.isError).toBeUndefined();
          const heldId = structured(first).canvas_id as string;

          // Second stage omitting canvas_id hits real canvas_capacity_exhausted with our OEIS hint.
          holder.service = serviceOver(bFile(fibonacciBFile)).service;
          const exhausted = await runToolContract(stagedTermsTool, {
            aNumber: 'A000108',
            stage: true,
          });
          expect(exhausted.isError).toBe(true);
          expect(errorOf(exhausted)).toMatchObject({
            code: JsonRpcErrorCode.RateLimited,
            data: {
              reason: 'canvas_capacity_exhausted',
              retryable: true,
              recovery: { hint: expect.stringContaining('oeis_get_terms') },
            },
          });
          const hint = String(
            (errorOf(exhausted).data.recovery as { hint?: string } | undefined)?.hint ?? '',
          );
          expect(hint).toContain('Reuse a canvas_id');
          expect(hint).not.toContain('dataframe_drop');
          expect(textOf(exhausted)).toContain('reason canvas_capacity_exhausted');
          expect(textOf(exhausted)).toContain('Reuse a canvas_id');
          expect(textOf(exhausted)).not.toContain('dataframe_drop');

          // Reusing the held canvas_id succeeds at the cap.
          holder.service = serviceOver(bFile(fibonacciBFile)).service;
          const reused = await runToolContract(stagedTermsTool, {
            aNumber: 'A000108',
            stage: true,
            canvas_id: heldId,
          });
          expect(reused.isError).toBeUndefined();
          expect(structured(reused)).toMatchObject({ canvas_id: heldId, dataset: 'a000108' });
        } finally {
          setCanvas(canvas);
          await capped.shutdown(createMockContext());
        }
      });

      it('formats staging metadata fields independently and safely under CommonMark (marked GFM)', () => {
        const rendered = blocksText(
          stagedTermsTool.format?.({
            aNumber: 'A005132',
            source: 'bfile',
            terms: [{ n: 0, value: '0' }],
            firstAvailableIndex: 0,
            lastAvailableIndex: 87_084,
            bFileUrl: 'https://oeis.org/A005132/b005132.txt',
            bFileCut: true,
            url: 'https://oeis.org/A005132',
            canvas_id: 'AbCdEf0123\n## fake',
            dataset: 'a005132 [x](https://evil.example)',
            stageComplete: false,
            stagedThrough: 87_084,
          }),
        );
        expect(rendered).toContain('**Canvas ID:** `AbCdEf0123 ## fake`');
        expect(rendered).toContain('**Dataset table:** `a005132 [x](https://evil.example)`');
        expect(rendered).toContain('**Stage complete:** false');
        expect(rendered).toContain('**Staged through:** n = 87084');
        const { html } = render(rendered);
        expect(headings(html)).toEqual(['h1 A005132 terms', 'h2 Terms']);
        expect(elements(html, 'a').some((a) => a.includes('evil.example'))).toBe(false);
        expect(elements(html, 'img')).toEqual([]);
      });
    });
  });
});

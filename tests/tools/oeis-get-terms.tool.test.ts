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

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, validationError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { createPacer } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { oeisGetTerms } from '@/mcp-server/tools/definitions/oeis-get-terms.tool.js';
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

    it.each([1, 100, 1000])('accepts limit %i', (limit) => {
      expect(oeisGetTerms.input.parse({ aNumber: 'A45', limit }).limit).toBe(limit);
    });

    it.each([1001, 5000, Number.MAX_SAFE_INTEGER])(
      'accepts limit %i past the 1000-term cap, unclamped by the schema',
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
        'One call returns at most 1000, so a larger limit is served as 1000.',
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
            retryAfter: '120',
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

  describe('a limit past the 1000-term cap', () => {
    const oneDigit = () =>
      bFile(bFileText(Array.from({ length: 1_200 }, (_, i) => String(i % 10))));

    it('serves 1000 terms and says the cap, not the limit, ended the slice', async () => {
      const { calls, result } = await getTerms({ aNumber: 'A45', limit: 1001 }, oneDigit());
      expect(result.isError).toBeUndefined();
      expect(ns(result)).toEqual(Array.from({ length: 1000 }, (_, i) => i));
      const capped =
        'Stopped after 1000 terms, the most one call returns (limit was 1001); call again with fromIndex 1000.';
      expect(structured(result)).toMatchObject({
        nextFromIndex: 1000,
        truncated: true,
        shown: 1000,
        cap: 1000,
        notice: capped,
      });
      expect(textOf(result)).toContain(capped);
      expect(textOf(result)).toContain('**cap:** 1000');
      expect(textOf(result)).not.toContain('More terms follow');
      expect(calls).toHaveLength(1);
    });

    it('names the requested limit in the cap sentence', async () => {
      const { result } = await getTerms(
        { aNumber: 'A45', limit: Number.MAX_SAFE_INTEGER },
        oneDigit(),
      );
      expect(structured(result)).toMatchObject({ shown: 1000, cap: 1000 });
      expect(structured(result).notice).toBe(
        `Stopped after 1000 terms, the most one call returns (limit was ${Number.MAX_SAFE_INTEGER}); call again with fromIndex 1000.`,
      );
    });

    it('serves every term of a short b-file with no truncation and no cap sentence', async () => {
      const { result } = await getTerms({ aNumber: 'A45', limit: 5000 }, bFile(fibonacciBFile));
      expect(ns(result)).toEqual(Array.from({ length: 15 }, (_, i) => i));
      expect(structured(result)).toMatchObject({ truncated: false, shown: 15, cap: 1000 });
      expect(structured(result)).not.toHaveProperty('nextFromIndex');
      expect(structured(result).notice).toBeUndefined();
    });

    it('serves a whole data line with no truncation and no cap sentence', async () => {
      const { result } = await getTerms(
        { aNumber: 'A388000', limit: 5000 },
        missing(),
        record(minimalRecordJson),
      );
      expect(ns(result)).toEqual([1, 2, 3]);
      expect(structured(result)).toMatchObject({
        source: 'data',
        truncated: false,
        shown: 3,
        cap: 1000,
        notice: 'This entry has no b-file; these are the data-line terms only.',
      });
      expect(structured(result)).not.toHaveProperty('nextFromIndex');
    });

    it('gives no cap sentence when the available large terms fit the applied limit', async () => {
      const { result } = await getTerms(
        { aNumber: 'A45', limit: 5000 },
        bFile(bFileText(Array.from({ length: 300 }, (_, i) => `${i + 1}`.padEnd(1000, '7')))),
      );
      expect(ns(result)).toEqual(Array.from({ length: 300 }, (_, i) => i));
      expect(structured(result)).toMatchObject({ truncated: false, shown: 300, cap: 1000 });
      expect(structured(result).notice).toBeUndefined();
    });

    it('gives the next-part sentence when the 1000th term is the last pair of its part', async () => {
      const PAGE0_LAST = 87_084;
      const { calls, result } = await getTerms(
        { aNumber: 'A000203', fromIndex: PAGE0_LAST - 999, limit: 5000 },
        rangedFile({ body: sigmaBFile(), etag: SIGMA_ETAG }).step,
      );
      expect(ns(result)).toEqual(Array.from({ length: 1000 }, (_, i) => PAGE0_LAST - 999 + i));
      expect(structured(result)).toMatchObject({
        nextFromIndex: PAGE0_LAST + 1,
        truncated: true,
        shown: 1000,
        cap: 1000,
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
        'OEIS publishes no terms for this entry. This entry has no b-file; these are the data-line terms only.',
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
        'OEIS publishes no terms for this entry. This entry has no b-file; these are the data-line terms only.',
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
        data: { retryAfter: '120' },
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
});

/**
 * @fileoverview Tests for OeisService through its constructor seams (`fetch`, `now`, `pacer`,
 * `queueMaxWaitMs`, `userAgent`): per-path accept lists, redirect handling, 403 split, timeout and
 * network mapping, caller abort, revalidation, cache TTLs, search URL building, and b-file reads.
 * @module tests/services/oeis/oeis-service.test
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createFetchMock, createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { createPacer, type Pacer } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseOeisFileUrl } from '@/services/oeis/file-url.js';
import {
  DEFAULT_FILE_LIMIT_BYTES,
  disposeOeisService,
  fileChunkCharge,
  getOeisService,
  initOeisService,
  MAX_FILE_LIMIT_BYTES,
  OeisService,
} from '@/services/oeis/oeis-service.js';
import type { BFileStageRead, FileRead } from '@/services/oeis/types.js';
import { cpuMsAsync } from '../../fixtures/cpu-time.js';
import {
  bFileText,
  capturedSearchRecords,
  FIBONACCI_LAST_MODIFIED,
  fibonacciBFile,
  fibonacciRecordJson,
  fixedWidthBFile,
  htmlMaintenanceBody,
  LUCAS_ETAG,
  longLineBFile,
  lucasBFile,
  minimalRecordJson,
  noResultsSearchPage,
  oversizedBFile,
  recordBody,
  recordWith,
  resultsSearchPage,
  SIGMA_ETAG,
  searchPageText,
  sigmaBFile,
  sigmaOf,
  signInRefusalBody,
  steppedBFile,
  synthesizedBFile,
  tooManySearchPage,
  trailingCommentsBFile,
} from '../../fixtures/oeis-upstream.js';
import {
  type FetchStep,
  hang,
  hangingFetch,
  rangedFile,
  res,
  scriptedFetch,
} from '../../fixtures/scripted-fetch.js';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const RECORD_URL = 'https://oeis.org/A000045?fmt=json';
const BFILE_URL = 'https://oeis.org/A000045/b000045.txt';
const USER_AGENT = 'oeis-test/1.0 (+https://example.test)';

/** A pacer that runs every task at once, so a test never waits out the 10 s start gap. */
function immediatePacer(): Pacer & { run: ReturnType<typeof vi.fn> } {
  const run = vi.fn(
    (task: (signal: AbortSignal) => Promise<unknown>, options?: { signal?: AbortSignal }) =>
      task(options?.signal ?? new AbortController().signal),
  );
  return {
    cooldown: { consecutive: 0, remainingMs: 0 },
    dispose: vi.fn(),
    run: run as unknown as Pacer['run'] & ReturnType<typeof vi.fn>,
    [Symbol.dispose]: vi.fn(),
  } as unknown as Pacer & { run: ReturnType<typeof vi.fn> };
}

const json = (record = fibonacciRecordJson, headers: Record<string, string> = {}): FetchStep =>
  res(recordBody(record), {
    status: 200,
    headers: {
      'content-type': 'application/json',
      'last-modified': FIBONACCI_LAST_MODIFIED,
      ...headers,
    },
  });

interface Harness {
  clock: { now: number };
  ctx: Context;
  fetchCalls: ReturnType<typeof scriptedFetch>['calls'];
  fn: ReturnType<typeof scriptedFetch>['fn'];
  pacer: ReturnType<typeof immediatePacer>;
  service: OeisService;
}

function harness(steps: FetchStep[], ctx: Context = createMockContext()): Harness {
  const clock = { now: 1_800_000_000_000 };
  const pacer = immediatePacer();
  const { calls, fetch, fn } = scriptedFetch(...steps);
  const service = new OeisService({ fetch, now: () => clock.now, pacer, userAgent: USER_AGENT });
  return { clock, ctx, fetchCalls: calls, fn, pacer, service };
}

/** Runs a promise to settlement while fake timers advance past every retry backoff. */
async function withBackoff<T>(promise: Promise<T>): Promise<T> {
  const settled = promise.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  await vi.advanceTimersByTimeAsync(120_000);
  const outcome = await settled;
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}

/**
 * A body streamed in 64 KiB chunks as the reader asks for them, recording the most bytes any one
 * response handed over and whether a reader cancelled the stream.
 */
function streamedBody(text: string, init: ResponseInit) {
  const bytes = new TextEncoder().encode(text);
  const seen = { pulled: 0, cancelled: false };
  const step: FetchStep = () => {
    let at = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (at >= bytes.length) return controller.close();
        const chunk = bytes.subarray(at, at + 65_536);
        at += chunk.length;
        seen.pulled = Math.max(seen.pulled, at);
        controller.enqueue(chunk);
      },
      cancel() {
        seen.cancelled = true;
      },
    });
    return new Response(stream, init);
  };
  return { seen, size: bytes.length, step };
}

async function caught(promise: Promise<unknown>): Promise<McpError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof McpError) return error;
    throw error;
  }
  throw new Error('Expected the call to reject.');
}

describe('OeisService.getRecord', () => {
  it('fetches /A######?fmt=json with the User-Agent, no conditional header, and redirect: manual', async () => {
    const h = harness([json()]);
    const record = await h.service.getRecord('A000045', h.ctx);
    expect(record).toMatchObject({ aNumber: 'A000045', bFileUrl: BFILE_URL });
    expect(h.fetchCalls).toHaveLength(1);
    const [call] = h.fetchCalls;
    expect(call?.url).toBe(RECORD_URL);
    expect(call?.init.redirect).toBe('manual');
    expect(call?.init.signal).toBeInstanceOf(AbortSignal);
    expect(call?.headers.get('user-agent')).toBe(USER_AGENT);
    expect(call?.headers.has('if-modified-since')).toBe(false);
  });

  it('sends the default User-Agent when none is configured', async () => {
    const { calls, fetch } = scriptedFetch(json());
    const service = new OeisService({ fetch, pacer: immediatePacer() });
    await service.getRecord('A000045', createMockContext());
    expect(calls[0]?.headers.get('user-agent')).toBe(
      'oeis-mcp-server (+https://github.com/cyanheads/oeis-mcp-server)',
    );
  });

  it('runs every request through the pacer, signal and queue cap included', async () => {
    const h = harness([json()]);
    await h.service.getRecord('A000045', h.ctx);
    expect(h.pacer.run).toHaveBeenCalledTimes(1);
    const options = h.pacer.run.mock.calls[0]?.[1] as { maxWaitMs: number; signal: AbortSignal };
    expect(options.signal).toBeInstanceOf(AbortSignal);
    expect(options.maxWaitMs).toBe(30_000);
  });

  it('caps the pacer queue wait at what the deadline can absorb and at queueMaxWaitMs', async () => {
    const pacer = immediatePacer();
    const { fetch } = scriptedFetch(json());
    const service = new OeisService({ fetch, pacer, queueMaxWaitMs: 4_000 });
    await service.getRecord('A000045', createMockContext());
    expect(pacer.run.mock.calls[0]?.[1]).toMatchObject({ maxWaitMs: 4_000 });

    const tight = immediatePacer();
    const second = new OeisService({ fetch: scriptedFetch(json()).fetch, pacer: tight });
    await second.getRecord('A000045', createMockContext(), { deadlineMs: 20_000 });
    // withRetry measures remainingMs on the real clock, so a millisecond can pass before the pacer call.
    const options = tight.run.mock.calls[0]?.[1] as { maxWaitMs: number };
    expect(options.maxWaitMs).toBeLessThanOrEqual(5_000);
    expect(options.maxWaitMs).toBeGreaterThan(4_900);
  });

  describe('caching', () => {
    it('serves a record younger than 24 h from cache without a request', async () => {
      const h = harness([json()]);
      const first = await h.service.getRecord('A000045', h.ctx);
      h.clock.now += DAY - 1;
      const second = await h.service.getRecord('A000045', h.ctx);
      expect(second).toBe(first);
      expect(h.fetchCalls).toHaveLength(1);
    });

    it('revalidates at exactly 24 h with If-Modified-Since and refreshes the TTL on a 304', async () => {
      const h = harness([json(), res(null, { status: 304 })]);
      const first = await h.service.getRecord('A000045', h.ctx);
      h.clock.now += DAY;
      const second = await h.service.getRecord('A000045', h.ctx);
      expect(second).toEqual(first);
      expect(h.fetchCalls).toHaveLength(2);
      expect(h.fetchCalls[1]?.headers.get('if-modified-since')).toBe(FIBONACCI_LAST_MODIFIED);

      h.clock.now += DAY - 1;
      await h.service.getRecord('A000045', h.ctx);
      expect(h.fetchCalls).toHaveLength(2);

      h.clock.now += 1;
      await h.service.getRecord('A000045', h.ctx);
      expect(h.fetchCalls).toHaveLength(3);
      expect(h.fetchCalls[2]?.headers.get('if-modified-since')).toBe(FIBONACCI_LAST_MODIFIED);
    });

    it('replaces the cached record when revalidation answers 200 with a new revision', async () => {
      const newer = recordWith({ revision: 903, name: 'Renamed.' });
      const h = harness([
        json(),
        json(newer, { 'last-modified': 'Wed, 24 Sep 2026 00:00:00 GMT' }),
      ]);
      await h.service.getRecord('A000045', h.ctx);
      h.clock.now += DAY;
      const updated = await h.service.getRecord('A000045', h.ctx);
      expect(updated).toMatchObject({ revision: 903, name: 'Renamed.' });
      expect(h.service.getCachedRecord('A000045')).toMatchObject({ revision: 903 });

      h.clock.now += DAY;
      await h.service.getRecord('A000045', h.ctx);
      expect(h.fetchCalls[2]?.headers.get('if-modified-since')).toBe(
        'Wed, 24 Sep 2026 00:00:00 GMT',
      );
    });

    it('sends no conditional header when the cached copy came without a Last-Modified', async () => {
      const bare = res(recordBody(), { status: 200 });
      const h = harness([bare, json()]);
      await h.service.getRecord('A000045', h.ctx);
      h.clock.now += DAY;
      await h.service.getRecord('A000045', h.ctx);
      expect(h.fetchCalls[1]?.headers.has('if-modified-since')).toBe(false);
    });

    it('keeps records per A-number', async () => {
      const h = harness([json(), json(minimalRecordJson)]);
      await h.service.getRecord('A000045', h.ctx);
      const other = await h.service.getRecord('A388000', h.ctx);
      expect(other?.aNumber).toBe('A388000');
      expect(h.fetchCalls.map((c) => c.url)).toEqual([
        RECORD_URL,
        'https://oeis.org/A388000?fmt=json',
      ]);
    });

    it('rejects a 304 with no cached copy as upstream_unparseable and does not retry it', async () => {
      const h = harness([res(null, { status: 304 })]);
      const error = await caught(h.service.getRecord('A000045', h.ctx));
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'upstream_unparseable' },
      });
      expect(h.fetchCalls).toHaveLength(1);
    });
  });

  describe('a cached b-file miss', () => {
    const notFound = res('<html>Not found</html>', { status: 404 });
    const paths = (h: Harness) => h.fetchCalls.map((call) => new URL(call.url).pathname);

    it.each([
      ['a 404', notFound],
      ['a synthesized file', res(synthesizedBFile('A000045', ['0', '1', '1']), { status: 200 })],
    ])(
      'is dropped when a fetched record lists the b-file, after %s, so the next read requests it',
      async (_label, miss) => {
        const h = harness([miss, json(), res(fibonacciBFile, { status: 200 })]);
        await expect(h.service.getBFile('A000045', h.ctx)).resolves.toEqual({ status: 'missing' });
        const record = await h.service.getRecord('A000045', h.ctx);
        expect(record?.bFileUrl).toBe(BFILE_URL);
        await expect(h.service.getBFile('A000045', h.ctx)).resolves.toMatchObject({
          status: 'ok',
          lastIndex: 14,
        });
        expect(paths(h)).toEqual(['/A000045/b000045.txt', '/A000045', '/A000045/b000045.txt']);
      },
    );

    it('is dropped when a 304 revalidates a cached record that lists the b-file', async () => {
      const h = harness([json(), notFound, res(null, { status: 304 }), res(fibonacciBFile)]);
      await h.service.getRecord('A000045', h.ctx);
      await expect(h.service.getBFile('A000045', h.ctx)).resolves.toEqual({ status: 'missing' });
      h.clock.now += DAY;
      await h.service.getRecord('A000045', h.ctx);
      expect(h.fetchCalls[2]?.headers.get('if-modified-since')).toBe(FIBONACCI_LAST_MODIFIED);
      await expect(h.service.getBFile('A000045', h.ctx)).resolves.toMatchObject({ status: 'ok' });
      expect(h.fetchCalls).toHaveLength(4);
    });

    it('stands when the record fetched or revalidated lists no b-file', async () => {
      const h = harness([notFound, json(minimalRecordJson), res(null, { status: 304 })]);
      await h.service.getBFile('A388000', h.ctx);
      await h.service.getRecord('A388000', h.ctx);
      await expect(h.service.getBFile('A388000', h.ctx)).resolves.toEqual({ status: 'missing' });
      h.clock.now += DAY;
      await h.service.getRecord('A388000', h.ctx);
      await expect(h.service.getBFile('A388000', h.ctx)).resolves.toEqual({ status: 'missing' });
      expect(paths(h)).toEqual(['/A388000/b388000.txt', '/A388000', '/A388000']);
    });

    it('stands while the record is served from cache, which fetches and revalidates nothing', async () => {
      const h = harness([json(), notFound]);
      await h.service.getRecord('A000045', h.ctx);
      await h.service.getBFile('A000045', h.ctx);
      await h.service.getRecord('A000045', h.ctx);
      await expect(h.service.getBFile('A000045', h.ctx)).resolves.toEqual({ status: 'missing' });
      expect(h.fetchCalls).toHaveLength(2);
    });

    it('is the only b-file read a record drops: a cached file stays', async () => {
      // The third step, a different file, answers only if the record dropped the cached one.
      const h = harness([res(fibonacciBFile, { status: 200 }), json(), res(bFileText(['9', '9']))]);
      const file = await h.service.getBFile('A000045', h.ctx);
      await h.service.getRecord('A000045', h.ctx);
      expect(await h.service.getBFile('A000045', h.ctx)).toBe(file);
      expect(h.fetchCalls).toHaveLength(2);
    });
  });

  describe('getCachedRecord', () => {
    it('returns undefined before any fetch and makes no request', () => {
      const h = harness([json()]);
      expect(h.service.getCachedRecord('A000045')).toBeUndefined();
      expect(h.fetchCalls).toHaveLength(0);
    });

    it('returns the record while it is fresh, and nothing once it is stale', async () => {
      const h = harness([json()]);
      const record = await h.service.getRecord('A000045', h.ctx);
      h.clock.now += DAY - 1;
      expect(h.service.getCachedRecord('A000045')).toBe(record);
      h.clock.now += 1;
      expect(h.service.getCachedRecord('A000045')).toBeUndefined();
      expect(h.fetchCalls).toHaveLength(1);
    });

    it('returns nothing for an A-number OEIS answered 404', async () => {
      const h = harness([res('gone', { status: 404 })]);
      await h.service.getRecord('A999999', h.ctx);
      expect(h.service.getCachedRecord('A999999')).toBeUndefined();
    });

    it('does not mistake a cached search or b-file for a record', async () => {
      const h = harness([res(fibonacciBFile, { status: 200 })]);
      await h.service.getBFile('A000045', h.ctx);
      expect(h.service.getCachedRecord('A000045')).toBeUndefined();
    });
  });

  describe('404', () => {
    it('returns undefined without retrying', async () => {
      const h = harness([res(htmlMaintenanceBody, { status: 404 })]);
      await expect(h.service.getRecord('A999999', h.ctx)).resolves.toBeUndefined();
      expect(h.fetchCalls).toHaveLength(1);
    });

    it('drops a stale cached record when OEIS now answers 404', async () => {
      const h = harness([json(), res('gone', { status: 404 })]);
      await h.service.getRecord('A000045', h.ctx);
      h.clock.now += DAY;
      await expect(h.service.getRecord('A000045', h.ctx)).resolves.toBeUndefined();
      expect(h.service.getCachedRecord('A000045')).toBeUndefined();
      await expect(h.service.getRecord('A000045', h.ctx)).resolves.toBeUndefined();
      expect(h.fetchCalls).toHaveLength(2);
    });

    it('remembers a 404 for an hour, so repeating a missing A-number makes one request', async () => {
      const h = harness([res('gone', { status: 404 })]);
      await expect(h.service.getRecord('A999999', h.ctx)).resolves.toBeUndefined();
      h.clock.now += HOUR - 1;
      await expect(h.service.getRecord('A999999', h.ctx)).resolves.toBeUndefined();
      await expect(h.service.getRecord('A999999', h.ctx)).resolves.toBeUndefined();
      expect(h.fetchCalls).toHaveLength(1);

      h.clock.now += 1;
      await expect(h.service.getRecord('A999999', h.ctx)).resolves.toBeUndefined();
      expect(h.fetchCalls).toHaveLength(2);
      expect(h.fetchCalls[1]?.headers.has('if-modified-since')).toBe(false);
    });

    it('serves a record once a remembered 404 has expired and OEIS answers 200', async () => {
      const h = harness([res('gone', { status: 404 }), json()]);
      await h.service.getRecord('A000045', h.ctx);
      h.clock.now += HOUR;
      await expect(h.service.getRecord('A000045', h.ctx)).resolves.toMatchObject({
        aNumber: 'A000045',
      });
      expect(h.service.getCachedRecord('A000045')).toMatchObject({ aNumber: 'A000045' });
    });
  });

  describe('non-listed statuses', () => {
    it('does not follow a redirect: a 301 is an InvalidRequest and is not retried', async () => {
      const h = harness([res(null, { status: 301, headers: { location: '/A000045' } })]);
      const error = await caught(h.service.getRecord('A45', h.ctx));
      expect(error.code).toBe(JsonRpcErrorCode.InvalidRequest);
      expect(h.fetchCalls).toHaveLength(1);
    });

    it('maps a 403 on the record path to upstream_refused, never Forbidden, and does not retry', async () => {
      const h = harness([res('<html>Attention Required</html>', { status: 403 })]);
      const error = await caught(h.service.getRecord('A000045', h.ctx));
      expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(error.data).toMatchObject({ reason: 'upstream_refused', retryable: false });
      expect(error.message).toContain('HTTP 403');
      expect(h.fetchCalls).toHaveLength(1);
    });

    it('maps a 429 with a Retry-After beyond the backoff cap to upstream_rate_limited without retrying', async () => {
      const h = harness([res('slow down', { status: 429, headers: { 'retry-after': '120' } })]);
      const error = await caught(h.service.getRecord('A000045', h.ctx));
      expect(error.code).toBe(JsonRpcErrorCode.RateLimited);
      expect(error.data).toMatchObject({ reason: 'upstream_rate_limited', retryAfter: 120 });
      expect(h.fetchCalls).toHaveLength(1);
    });

    it('gives no other status the upstream_rate_limited reason', async () => {
      const h = harness([res('oops', { status: 501 })]);
      const error = await caught(h.service.getRecord('A000045', h.ctx));
      expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(error.data).not.toHaveProperty('reason');
    });

    it('classifies an unlisted 4xx as a non-retried client error', async () => {
      const h = harness([res('bad', { status: 400 })]);
      const error = await caught(h.service.getRecord('A000045', h.ctx));
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(h.fetchCalls).toHaveLength(1);
    });
  });

  describe('retried failures', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    it('retries a 429 after the Retry-After the upstream names', async () => {
      const h = harness([
        res('slow down', { status: 429, headers: { 'retry-after': '1' } }),
        json(),
      ]);
      const record = await withBackoff(h.service.getRecord('A000045', h.ctx));
      expect(record?.aNumber).toBe('A000045');
      expect(h.fetchCalls).toHaveLength(2);
    });

    it('surfaces a 429 with no Retry-After as upstream_rate_limited, with no retryAfter, once retries are spent', async () => {
      const h = harness([res('slow down', { status: 429 })]);
      const error = await caught(withBackoff(h.service.getRecord('A000045', h.ctx)));
      expect(error.code).toBe(JsonRpcErrorCode.RateLimited);
      expect(error.data).toMatchObject({ reason: 'upstream_rate_limited', retryAttempts: 3 });
      expect(error.data).not.toHaveProperty('retryAfter');
      expect(h.fetchCalls).toHaveLength(3);
    });

    it('retries a 5xx, re-queueing each attempt at the pacer, then succeeds', async () => {
      const h = harness([res('oops', { status: 502 }), res('oops', { status: 503 }), json()]);
      const record = await withBackoff(h.service.getRecord('A000045', h.ctx));
      expect(record?.aNumber).toBe('A000045');
      expect(h.fetchCalls).toHaveLength(3);
      expect(h.pacer.run).toHaveBeenCalledTimes(3);
    });

    it('gives up after three attempts on a persistent 5xx with the attempt count in the error', async () => {
      const h = harness([res('oops', { status: 500 })]);
      const error = await caught(withBackoff(h.service.getRecord('A000045', h.ctx)));
      expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(error.data).toMatchObject({ retryAttempts: 3 });
      expect(h.fetchCalls).toHaveLength(3);
    });

    it('classifies a 503 from its status and headers alone: no body text or reason phrase reaches the error', async () => {
      const page = streamedBody(
        '<!doctype html><html><body><h1>db01 is down</h1><pre>at Backend.query</pre></body></html>',
        { status: 503, statusText: 'Backend db01 unavailable', headers: { 'retry-after': '1' } },
      );
      const h = harness([page.step]);
      const error = await caught(withBackoff(h.service.getRecord('A000045', h.ctx)));
      expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(error.message).toBe('OEIS returned HTTP 503. (failed after 3 attempts)');
      expect(error.data).toMatchObject({ status: 503, retryAfter: 1, retryAttempts: 3 });
      expect(error.data).not.toHaveProperty('body');
      expect(error.data).not.toHaveProperty('responseBody');
      expect(JSON.stringify(error.data)).not.toContain('db01');
    });

    it('stops reading a record body past 4 MiB and fails it as unparseable', async () => {
      const comment = 'x'.repeat(5 * 1_048_576);
      const body = streamedBody(recordBody(recordWith({ comment: [comment] })), { status: 200 });
      const h = harness([body.step]);
      const error = await caught(withBackoff(h.service.getRecord('A000045', h.ctx)));
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'upstream_unparseable' },
      });
      expect(body.seen.cancelled).toBe(true);
      expect(body.seen.pulled).toBeLessThan(4 * 1_048_576 + 3 * 65_536);
      expect(body.size).toBeGreaterThan(5 * 1_048_576);
    });

    it('maps a network failure to "oeis.org is unreachable" and retries it', async () => {
      const h = harness([new TypeError('fetch failed')]);
      const error = await caught(withBackoff(h.service.getRecord('A000045', h.ctx)));
      expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(error.message).toContain('oeis.org is unreachable.');
      expect(h.fetchCalls).toHaveLength(3);
    });

    it('recovers when a network failure is followed by a good response', async () => {
      const h = harness([new TypeError('fetch failed'), json()]);
      await expect(withBackoff(h.service.getRecord('A000045', h.ctx))).resolves.toMatchObject({
        aNumber: 'A000045',
      });
    });

    it('maps the per-attempt timer firing to a Timeout naming the seconds, and retries it', async () => {
      vi.spyOn(AbortSignal, 'timeout').mockImplementation(() =>
        AbortSignal.abort(new DOMException('timed out', 'TimeoutError')),
      );
      const h = harness([new DOMException('timed out', 'TimeoutError')]);
      const error = await caught(withBackoff(h.service.getRecord('A000045', h.ctx)));
      expect(error.code).toBe(JsonRpcErrorCode.Timeout);
      expect(error.message).toContain('OEIS did not answer within 15 s.');
      expect(h.fetchCalls).toHaveLength(3);
    });

    it('treats a body that is not a JSON record as retryable upstream_unparseable', async () => {
      const h = harness([res(htmlMaintenanceBody, { status: 200 })]);
      const error = await caught(withBackoff(h.service.getRecord('A000045', h.ctx)));
      expect(error.data).toMatchObject({ reason: 'upstream_unparseable', retryAttempts: 3 });
      expect(h.fetchCalls).toHaveLength(3);
    });

    it.each(['[]', 'null', '"text"', '42', ''])(
      'treats the JSON-or-not body %j as upstream_unparseable',
      async (body) => {
        const h = harness([res(body, { status: 200 })]);
        const error = await caught(withBackoff(h.service.getRecord('A000045', h.ctx)));
        expect(error.data).toMatchObject({ reason: 'upstream_unparseable' });
      },
    );

    it('fails a record with missing required fields once, non-retryable', async () => {
      const h = harness([res(JSON.stringify({ number: 45 }), { status: 200 })]);
      const error = await caught(withBackoff(h.service.getRecord('A000045', h.ctx)));
      expect(error.data).toMatchObject({ reason: 'upstream_unparseable', retryable: false });
      expect(h.fetchCalls).toHaveLength(1);
    });

    it('does not cache a failed fetch', async () => {
      const html = res(htmlMaintenanceBody, { status: 200 });
      const h = harness([html, html, html, json()]);
      await caught(withBackoff(h.service.getRecord('A000045', h.ctx)));
      expect(h.service.getCachedRecord('A000045')).toBeUndefined();
      await expect(h.service.getRecord('A000045', h.ctx)).resolves.toMatchObject({
        aNumber: 'A000045',
      });
    });

    it('stops at the deadline with a Timeout instead of waiting out every backoff', async () => {
      const h = harness([res('oops', { status: 500 })]);
      const error = await caught(
        withBackoff(h.service.getRecord('A000045', h.ctx, { deadlineMs: 1_000 })),
      );
      expect(error.code).toBe(JsonRpcErrorCode.Timeout);
      expect(error.data).toMatchObject({ reason: 'retry_deadline_exceeded', deadlineMs: 1_000 });
    });

    it.each([0, 1])(
      'sends nothing when deadlineMs is %i on an uncached call, while still serving cached records and 404s',
      async (deadlineMs) => {
        const h = harness([json(), res('gone', { status: 404 })]);
        // Uncached call at deadline <= 1 must reject without touching pacer or fetch.
        const err = await caught(h.service.getRecord('A000045', h.ctx, { deadlineMs }));
        expect(err.code).toBe(JsonRpcErrorCode.Timeout);
        expect(err.data).toMatchObject({ reason: 'retry_deadline_exceeded', deadlineMs });
        expect(h.pacer.run).not.toHaveBeenCalled();
        expect(h.fetchCalls).toHaveLength(0);

        // Cached fresh record and cached 404 still return before checking the deadline.
        const cachedRecord = await h.service.getRecord('A000045', h.ctx);
        expect(cachedRecord?.aNumber).toBe('A000045');
        await expect(h.service.getRecord('A000045', h.ctx, { deadlineMs })).resolves.toBe(
          cachedRecord,
        );
        await expect(h.service.getRecord('A999999', h.ctx)).resolves.toBeUndefined();
        await expect(
          h.service.getRecord('A999999', h.ctx, { deadlineMs }),
        ).resolves.toBeUndefined();
        expect(h.fetchCalls).toHaveLength(2);
      },
    );

    it('prefers caller abort over an exhausted deadline so cancellation stays RequestCancelled', async () => {
      const controller = new AbortController();
      const reason = new Error('caller cancelled');
      controller.abort(reason);
      const h = harness([json()], createMockContext({ signal: controller.signal }));
      const rejected = await h.service.getRecord('A000045', h.ctx, { deadlineMs: 0 }).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(rejected).toBe(reason);
      expect(h.pacer.run).not.toHaveBeenCalled();
      expect(h.fetchCalls).toHaveLength(0);
    });
  });

  describe('caller abort', () => {
    it('rethrows the caller abort reason unchanged, without relabelling or retrying', async () => {
      const controller = new AbortController();
      const hang = hangingFetch();
      const service = new OeisService({ fetch: hang.fetch, pacer: immediatePacer() });
      const pending = service.getRecord(
        'A000045',
        createMockContext({ signal: controller.signal }),
      );
      const outcome = pending.then(
        () => ({ error: undefined }),
        (error: unknown) => ({ error }),
      );
      await hang.started;
      const reason = new Error('client went away');
      controller.abort(reason);
      const { error } = await outcome;
      expect(error).toBe(reason);
      expect(error).not.toBeInstanceOf(McpError);
      expect(hang.calls).toHaveLength(1);
    });
  });
});

describe('OeisService.search', () => {
  const ctx = createMockContext();

  it('omits sort for relevance and start at 0, and percent-encodes the query', async () => {
    const h = harness([res(resultsSearchPage, { status: 200 })]);
    await h.service.search({ q: '1,2,5,14', sort: 'relevance', start: 0 }, ctx);
    expect(h.fetchCalls[0]?.url).toBe('https://oeis.org/search?q=1%2C2%2C5%2C14&fmt=text');
    expect(h.fetchCalls[0]?.init.redirect).toBe('manual');
    expect(h.fetchCalls[0]?.headers.get('user-agent')).toBe(USER_AGENT);
  });

  it.each(['number', 'created', 'modified'] as const)('sends sort=%s', async (sort) => {
    const h = harness([res(resultsSearchPage, { status: 200 })]);
    await h.service.search({ q: 'fibonacci', sort, start: 0 }, ctx);
    expect(h.fetchCalls[0]?.url).toBe(`https://oeis.org/search?q=fibonacci&fmt=text&sort=${sort}`);
  });

  it('sends start for a non-zero offset and both parameters together', async () => {
    const h = harness([res(resultsSearchPage, { status: 200 })]);
    await h.service.search({ q: 'fibonacci', sort: 'modified', start: 20 }, ctx);
    expect(h.fetchCalls[0]?.url).toBe(
      'https://oeis.org/search?q=fibonacci&fmt=text&start=20&sort=modified',
    );
  });

  it('encodes operators, quotes, ampersands and spaces so they stay inside q', async () => {
    const h = harness([res(resultsSearchPage, { status: 200 })]);
    await h.service.search(
      { q: 'id:A000045|id:A000108 "a&b=c" -x', sort: 'relevance', start: 0 },
      ctx,
    );
    const url = new URL(h.fetchCalls[0]?.url ?? '');
    expect(url.searchParams.get('q')).toBe('id:A000045|id:A000108 "a&b=c" -x');
    expect([...url.searchParams.keys()]).toEqual(['q', 'fmt']);
  });

  it('returns the parsed page', async () => {
    const h = harness([res(resultsSearchPage, { status: 200 })]);
    const page = await h.service.search({ q: '1,2,5', sort: 'relevance', start: 0 }, ctx);
    expect(page).toMatchObject({ status: 'results', total: 26 });
    expect(page.rows).toHaveLength(2);
  });

  it('returns none and too_many pages as results, not errors', async () => {
    const none = harness([res(noResultsSearchPage, { status: 200 })]);
    await expect(
      none.service.search({ q: 'id:axyz', sort: 'relevance', start: 0 }, ctx),
    ).resolves.toMatchObject({
      status: 'none',
      total: 0,
    });
    const many = harness([res(tooManySearchPage, { status: 200 })]);
    await expect(
      many.service.search({ q: 'prime', sort: 'relevance', start: 0 }, ctx),
    ).resolves.toMatchObject({
      status: 'too_many',
    });
  });

  describe('caching', () => {
    it('serves the same query from cache for 1 h, then refetches', async () => {
      const h = harness([res(resultsSearchPage, { status: 200 })]);
      const params = { q: '1,2,5', sort: 'relevance', start: 0 } as const;
      const first = await h.service.search(params, ctx);
      h.clock.now += HOUR - 1;
      expect(await h.service.search(params, ctx)).toBe(first);
      expect(h.fetchCalls).toHaveLength(1);
      h.clock.now += 1;
      await h.service.search(params, ctx);
      expect(h.fetchCalls).toHaveLength(2);
    });

    it('keys the cache on query, sort and start', async () => {
      const h = harness([res(resultsSearchPage, { status: 200 })]);
      await h.service.search({ q: 'a', sort: 'relevance', start: 0 }, ctx);
      await h.service.search({ q: 'b', sort: 'relevance', start: 0 }, ctx);
      await h.service.search({ q: 'a', sort: 'number', start: 0 }, ctx);
      await h.service.search({ q: 'a', sort: 'relevance', start: 10 }, ctx);
      expect(h.fetchCalls).toHaveLength(4);
      await h.service.search({ q: 'a', sort: 'relevance', start: 10 }, ctx);
      expect(h.fetchCalls).toHaveLength(4);
    });

    it('caches a none page like any other', async () => {
      const h = harness([res(noResultsSearchPage, { status: 200 })]);
      const params = { q: 'id:axyz', sort: 'relevance', start: 0 } as const;
      await h.service.search(params, ctx);
      await h.service.search(params, ctx);
      expect(h.fetchCalls).toHaveLength(1);
    });

    it('does not cache a failure', async () => {
      const h = harness([res('refused', { status: 403 }), res(resultsSearchPage, { status: 200 })]);
      const params = { q: '1,2,5', sort: 'relevance', start: 0 } as const;
      await caught(h.service.search(params, ctx));
      await expect(h.service.search(params, ctx)).resolves.toMatchObject({ status: 'results' });
    });
  });

  describe('rows against the cached record', () => {
    const params = { q: 'keyword:core', sort: 'modified', start: 0 } as const;
    /** A search page whose one row is A000045 with the given `%I` timestamp, or no `%I` line. */
    const pageEditedAt = (time: string | undefined) =>
      res(
        searchPageText({
          query: 'keyword:core',
          status: 'Showing 1-1 of 1',
          records: [
            capturedSearchRecords.A000045.replace(
              '%I A000045 M0692 N0256 #2594 Sep 23 2026 16:08:09',
              time === undefined ? '' : `%I A000045 M0692 N0256 #2595 ${time}`,
            ),
          ],
        }),
        { status: 200 },
      );
    const newerRecord = recordWith({ revision: 903, time: '2026-10-01T18:00:00-04:00' });

    it('makes the next record read revalidate when a row shows a later edit, with no request at search time', async () => {
      const h = harness([
        json(),
        pageEditedAt('Oct 01 2026 18:00:00'),
        json(newerRecord, { 'last-modified': 'Thu, 01 Oct 2026 22:00:00 GMT' }),
      ]);
      await h.service.getRecord('A000045', h.ctx);
      const page = await h.service.search(params, ctx);
      expect(page.rows[0]?.modified).toBe('2026-10-01T18:00:00-04:00');
      expect(h.fetchCalls).toHaveLength(2);
      expect(h.service.getCachedRecord('A000045')).toBeUndefined();

      const record = await h.service.getRecord('A000045', h.ctx);
      expect(h.fetchCalls).toHaveLength(3);
      expect(h.fetchCalls[2]?.url).toBe(RECORD_URL);
      expect(h.fetchCalls[2]?.headers.get('if-modified-since')).toBe(FIBONACCI_LAST_MODIFIED);
      expect(record).toMatchObject({ revision: 903, modified: '2026-10-01T18:00:00-04:00' });

      await h.service.getRecord('A000045', h.ctx);
      expect(h.fetchCalls).toHaveLength(3);
    });

    it.each([
      ['the same edit time', 'Sep 23 2026 16:08:09'],
      ['an earlier edit time', 'Sep 20 2026 09:00:00'],
      ['no %I line', undefined],
    ])('keeps serving the cached record for a row with %s', async (_shape, time) => {
      const h = harness([json(), pageEditedAt(time)]);
      const first = await h.service.getRecord('A000045', h.ctx);
      await h.service.search(params, ctx);
      expect(await h.service.getRecord('A000045', h.ctx)).toBe(first);
      expect(h.fetchCalls).toHaveLength(2);
    });

    it('keeps serving a cached record that has no edit time, whatever the row shows', async () => {
      const h = harness([
        json(recordWith({ time: undefined })),
        pageEditedAt('Oct 01 2026 18:00:00'),
      ]);
      const first = await h.service.getRecord('A000045', h.ctx);
      expect(first?.modified).toBeUndefined();
      await h.service.search(params, ctx);
      expect(await h.service.getRecord('A000045', h.ctx)).toBe(first);
      expect(h.fetchCalls).toHaveLength(2);
    });

    it('compares instants: a fall-back-hour row at 01:40 -04:00 is earlier than a record at 01:30 -05:00', async () => {
      const h = harness([
        json(recordWith({ time: '2026-11-01T01:30:00-05:00' })),
        pageEditedAt('Nov 01 2026 01:40:00'),
      ]);
      const first = await h.service.getRecord('A000045', h.ctx);
      const page = await h.service.search(params, ctx);
      expect(page.rows[0]?.modified).toBe('2026-11-01T01:40:00-04:00');
      expect(await h.service.getRecord('A000045', h.ctx)).toBe(first);
      expect(h.fetchCalls).toHaveLength(2);
    });

    it('does not mark the record again from a search page served from cache', async () => {
      const h = harness([json(), pageEditedAt('Oct 01 2026 18:00:00'), res(null, { status: 304 })]);
      await h.service.getRecord('A000045', h.ctx);
      await h.service.search(params, ctx);
      // The revalidation answers 304, so the record stays older than the cached page's row.
      await h.service.getRecord('A000045', h.ctx);
      expect(h.fetchCalls).toHaveLength(3);

      await h.service.search(params, ctx);
      await h.service.getRecord('A000045', h.ctx);
      expect(h.fetchCalls).toHaveLength(3);
    });

    it('marks nothing and requests nothing more when no record is cached', async () => {
      const h = harness([pageEditedAt('Oct 01 2026 18:00:00'), json()]);
      await h.service.search(params, ctx);
      expect(h.service.getCachedRecord('A000045')).toBeUndefined();
      await h.service.getRecord('A000045', h.ctx);
      expect(h.fetchCalls).toHaveLength(2);
      expect(h.fetchCalls[1]?.headers.has('if-modified-since')).toBe(false);
    });

    it.each([
      ['an edit time', 'Oct 01 2026 18:00:00'],
      ['no %I line', undefined],
    ])(
      'forgets a remembered 404 once a row with %s shows the entry exists',
      async (_shape, time) => {
        const h = harness([res('gone', { status: 404 }), pageEditedAt(time), json()]);
        expect(await h.service.getRecord('A000045', h.ctx)).toBeUndefined();
        await h.service.search(params, ctx);
        expect(await h.service.getRecord('A000045', h.ctx)).toMatchObject({ aNumber: 'A000045' });
        expect(h.fetchCalls).toHaveLength(3);
      },
    );
  });

  describe('403 split', () => {
    const params = { q: 'keyword:core', sort: 'relevance', start: 100 } as const;

    it('reads the anonymous paging cap as result_window_exceeded, a validation error, not retried', async () => {
      const h = harness([
        res(signInRefusalBody, { status: 403, headers: { 'content-type': 'text/plain' } }),
      ]);
      const error = await caught(h.service.search(params, ctx));
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.data).toMatchObject({ reason: 'result_window_exceeded' });
      expect(error.message).toContain('110');
      expect(h.fetchCalls).toHaveLength(1);
    });

    it('ignores leading whitespace before the sign-in text', async () => {
      const h = harness([res(`\n  ${signInRefusalBody}`, { status: 403 })]);
      const error = await caught(h.service.search(params, ctx));
      expect(error.data).toMatchObject({ reason: 'result_window_exceeded' });
    });

    it('reads any other 403 body as upstream_refused with retryable false, never Forbidden', async () => {
      const h = harness([
        res('<html><title>Attention Required! | Cloudflare</title></html>', { status: 403 }),
      ]);
      const error = await caught(h.service.search(params, ctx));
      expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(error.data).toMatchObject({ reason: 'upstream_refused', retryable: false });
      expect(h.fetchCalls).toHaveLength(1);
    });

    it('reads an empty 403 body as upstream_refused', async () => {
      const h = harness([res(null, { status: 403 })]);
      const error = await caught(h.service.search(params, ctx));
      expect(error.data).toMatchObject({ reason: 'upstream_refused' });
    });

    it('stops reading a 403 body past 64 KiB and reads it as upstream_refused', async () => {
      const body = streamedBody(`${signInRefusalBody}\n${'x'.repeat(1_048_576)}`, { status: 403 });
      const h = harness([body.step]);
      const error = await caught(h.service.search(params, ctx));
      expect(error.data).toMatchObject({ reason: 'upstream_refused', retryable: false });
      expect(body.seen.cancelled).toBe(true);
      expect(body.seen.pulled).toBeLessThan(65_536 + 3 * 65_536);
    });
  });

  describe('accept list', () => {
    it('does not follow a redirect from /search (a blank q answers 301)', async () => {
      const h = harness([res(null, { status: 301, headers: { location: '/' } })]);
      const error = await caught(h.service.search({ q: '', sort: 'relevance', start: 0 }, ctx));
      expect(error.code).toBe(JsonRpcErrorCode.InvalidRequest);
      expect(h.fetchCalls).toHaveLength(1);
    });

    it('treats 404 and 304 as errors on /search, where only 200 and 403 are results', async () => {
      const notFound = harness([res('nope', { status: 404 })]);
      expect(
        (await caught(notFound.service.search({ q: 'x', sort: 'relevance', start: 0 }, ctx))).code,
      ).toBe(JsonRpcErrorCode.NotFound);
      const notModified = harness([res(null, { status: 304 })]);
      expect(
        (await caught(notModified.service.search({ q: 'x', sort: 'relevance', start: 0 }, ctx)))
          .code,
      ).toBe(JsonRpcErrorCode.InvalidRequest);
    });

    it('maps a 429 to upstream_rate_limited carrying retryAfter', async () => {
      const h = harness([res('slow', { status: 429, headers: { 'retry-after': '90' } })]);
      const error = await caught(h.service.search({ q: 'x', sort: 'relevance', start: 0 }, ctx));
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.RateLimited,
        data: { reason: 'upstream_rate_limited', retryAfter: 90 },
      });
    });
  });

  describe('unparseable bodies', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('treats an HTML body as retryable upstream_unparseable', async () => {
      const h = harness([res(htmlMaintenanceBody, { status: 200 })]);
      const error = await caught(
        withBackoff(h.service.search({ q: 'x', sort: 'relevance', start: 0 }, ctx)),
      );
      expect(error.data).toMatchObject({ reason: 'upstream_unparseable', retryAttempts: 3 });
      expect(h.fetchCalls).toHaveLength(3);
    });

    it('treats an unknown status line as non-retryable', async () => {
      const h = harness([res('Search: x\nSurprise.\n', { status: 200 })]);
      const error = await caught(
        withBackoff(h.service.search({ q: 'x', sort: 'relevance', start: 0 }, ctx)),
      );
      expect(error.data).toMatchObject({ reason: 'upstream_unparseable', retryable: false });
      expect(h.fetchCalls).toHaveLength(1);
    });

    it('stops reading a search page past 16 MiB and fails it as unparseable', async () => {
      const head =
        'Search: x\n\nShowing 1-1 of 1\n\n%N A000045 Fibonacci numbers.\n%O A000045 0,4\n';
      const filler = `%C A000045 ${'x'.repeat(1_000)}\n`.repeat(17 * 1_048);
      const body = streamedBody(head + filler, { status: 200 });
      const h = harness([body.step]);
      const error = await caught(
        withBackoff(h.service.search({ q: 'x', sort: 'relevance', start: 0 }, ctx)),
      );
      expect(error.data).toMatchObject({ reason: 'upstream_unparseable' });
      expect(body.seen.cancelled).toBe(true);
      expect(body.seen.pulled).toBeLessThan(16 * 1_048_576 + 3 * 65_536);
      expect(body.size).toBeGreaterThan(16 * 1_048_576);
    });
  });
});

describe('OeisService.getBFile', () => {
  const ctx = createMockContext();
  const partial = (body: string, total: number | string): FetchStep =>
    res(body, {
      status: 206,
      headers: { 'content-range': `bytes 0-${body.length - 1}/${total}` },
    });

  it('requests the first 1 MiB by Range from the canonical path', async () => {
    const h = harness([partial(fibonacciBFile, fibonacciBFile.length)]);
    await h.service.getBFile('A000045', ctx);
    expect(h.fetchCalls[0]?.url).toBe(BFILE_URL);
    expect(h.fetchCalls[0]?.headers.get('range')).toBe('bytes=0-1048575');
    expect(h.fetchCalls[0]?.headers.get('if-range')).toBeNull();
    expect(h.fetchCalls[0]?.init.redirect).toBe('manual');
  });

  it('reads a complete 206: pairs in order, comments skipped, size from Content-Range, not cut', async () => {
    const h = harness([partial(fibonacciBFile, fibonacciBFile.length)]);
    const read = await h.service.getBFile('A000045', ctx);
    expect(read).toMatchObject({ status: 'ok', cut: false, sizeInBytes: fibonacciBFile.length });
    if (read.status !== 'ok') throw new Error('expected ok');
    expect(read.terms).toHaveLength(15);
    expect(read.terms.slice(0, 4)).toEqual([
      { n: 0, value: '0' },
      { n: 1, value: '1' },
      { n: 2, value: '1' },
      { n: 3, value: '2' },
    ]);
    expect(read.terms.at(-1)).toEqual({ n: 14, value: '377' });
  });

  it('marks a 206 whose Content-Range total exceeds the body as cut and drops the trailing partial line', async () => {
    const body = '0 0\n1 1\n2 1\n3 2\n4 3\n5 5\n6 8\n7 1';
    const h = harness([partial(body, 429_385)]);
    const read = await h.service.getBFile('A000045', ctx);
    expect(read).toMatchObject({ status: 'ok', cut: true, sizeInBytes: 429_385 });
    if (read.status !== 'ok') throw new Error('expected ok');
    expect(read.terms.map((t) => t.n)).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });

  it('keeps every line of a cut body that ends on a newline', async () => {
    const body = '0 0\n1 1\n2 1\n';
    const h = harness([partial(body, 429_385)]);
    const read = await h.service.getBFile('A000045', ctx);
    if (read.status !== 'ok') throw new Error('expected ok');
    expect(read.cut).toBe(true);
    expect(read.terms).toHaveLength(3);
  });

  it('does not drop the last line of a complete body with no final newline', async () => {
    const body = '0 0\n1 1\n2 1';
    const h = harness([partial(body, body.length)]);
    const read = await h.service.getBFile('A000045', ctx);
    if (read.status !== 'ok') throw new Error('expected ok');
    expect(read.cut).toBe(false);
    expect(read.terms).toHaveLength(3);
  });

  it('reads a 200: sizeInBytes from Content-Length, not cut when it fits', async () => {
    const h = harness([
      res(fibonacciBFile, {
        status: 200,
        headers: { 'content-length': String(fibonacciBFile.length) },
      }),
    ]);
    const read = await h.service.getBFile('A000045', ctx);
    expect(read).toMatchObject({ status: 'ok', cut: false, sizeInBytes: fibonacciBFile.length });
  });

  it('omits sizeInBytes when upstream states no size', async () => {
    const h = harness([res(fibonacciBFile, { status: 200 })]);
    const read = await h.service.getBFile('A000045', ctx);
    expect(read.status).toBe('ok');
    expect(read).not.toHaveProperty('sizeInBytes');
    expect(read).toMatchObject({ cut: false });
  });

  it('ignores an unparseable Content-Range total', async () => {
    const h = harness([partial('0 0\n1 1\n', '*')]);
    const read = await h.service.getBFile('A000045', ctx);
    expect(read).not.toHaveProperty('sizeInBytes');
  });

  it('reads the first 1 MiB of a larger 200, cuts it, and drops the trailing partial line', async () => {
    const { lines, text } = oversizedBFile();
    let cancelled = false;
    const bytes = new TextEncoder().encode(text);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let at = 0; at < bytes.length; at += 65_536) {
          controller.enqueue(bytes.subarray(at, Math.min(at + 65_536, bytes.length)));
        }
        controller.close();
      },
      cancel() {
        cancelled = true;
      },
    });
    const h = harness([
      res(stream, { status: 200, headers: { 'content-length': String(bytes.length) } }),
    ]);
    const read = await h.service.getBFile('A000045', ctx);
    if (read.status !== 'ok') throw new Error('expected ok');

    let cumulative = 0;
    let complete = 0;
    for (const line of lines) {
      cumulative += line.length;
      if (cumulative > 1_048_576) break;
      complete++;
    }
    expect(read.cut).toBe(true);
    expect(read.sizeInBytes).toBe(bytes.length);
    expect(read.terms).toHaveLength(complete);
    const last = lines[complete - 1]?.trim().split(' ');
    expect(read.terms.at(-1)).toEqual({ n: Number(last?.[0]), value: last?.[1] });
    expect(complete).toBeLessThan(lines.length);
    expect(cancelled).toBe(true);
  });

  it('skips comments, blank lines and malformed lines, counting the malformed ones, and reads CRLF, negatives and big values', async () => {
    const body = [
      '# comment',
      '',
      'not a pair',
      '1 -5',
      '  2   123456789012345678901234567890  ',
      '3 4 5',
      '-1 7',
      '9007199254740993 1',
      '4 x',
      '',
    ].join('\r\n');
    const h = harness([res(body, { status: 200 })]);
    const read = await h.service.getBFile('A000045', ctx);
    if (read.status !== 'ok') throw new Error('expected ok');
    expect(read.terms).toEqual([
      { n: 1, value: '-5' },
      { n: 2, value: '123456789012345678901234567890' },
      { n: -1, value: '7' },
    ]);
    expect(read.malformedLines).toBe(4);
  });

  it('counts only lines that are neither blank, a comment, nor a pair as malformed', async () => {
    const body = [
      '# Table of n, a(n) for n = 0..9',
      '   ',
      '\t',
      '\r',
      '  # an indented comment',
      '0\t0',
      '1  \t  1',
      '  2 1  ',
      '3 2\r',
      '-4 3',
      '5 -5',
      '6 123456789012345678901234567890123',
      '9007199254740991 8',
      '7 13',
      '',
    ].join('\n');
    const h = harness([res(body, { status: 200 })]);
    const read = await h.service.getBFile('A000045', ctx);
    if (read.status !== 'ok') throw new Error('expected ok');
    expect(read.terms.map((term) => term.n)).toEqual([0, 1, 2, 3, -4, 5, 6, 9007199254740991]);
    // The one line whose separator is neither a space nor a tab: n = 7 is followed by U+00A0.
    expect(read.malformedLines).toBe(1);
  });

  it('reads a first page with no pairs as ok when the read was cut, and counts nothing in the cut-off line', async () => {
    const h = harness([partial('# a header\n0 x', 429_385)]);
    const read = await h.service.getBFile('A000045', ctx);
    expect(read).toMatchObject({ status: 'ok', terms: [], cut: true, sizeInBytes: 429_385 });
    expect(read).not.toHaveProperty('malformedLines');
  });

  describe('404 and caching', () => {
    it('returns { status: "missing" } on 404 without retrying, and caches it', async () => {
      const h = harness([res(htmlMaintenanceBody, { status: 404 })]);
      await expect(h.service.getBFile('A388000', ctx)).resolves.toEqual({ status: 'missing' });
      await expect(h.service.getBFile('A388000', ctx)).resolves.toEqual({ status: 'missing' });
      expect(h.fetchCalls).toHaveLength(1);
    });

    it('reads a file OEIS synthesized from the data line as missing, and caches that', async () => {
      const h = harness([res(synthesizedBFile('A181630', ['1', '1', '2', '5']), { status: 200 })]);
      await expect(h.service.getBFile('A181630', ctx)).resolves.toEqual({ status: 'missing' });
      await expect(h.service.getBFile('A181630', ctx)).resolves.toEqual({ status: 'missing' });
      expect(h.fetchCalls).toHaveLength(1);
    });

    it('reads the marker-only file of a reserved A-number as missing, on a 206 too', async () => {
      const body = synthesizedBFile('A397217', []);
      expect(body).toHaveLength(51);
      const h = harness([
        res(body, { status: 206, headers: { 'content-range': 'bytes 0-50/51' } }),
      ]);
      await expect(h.service.getBFile('A397217', ctx)).resolves.toEqual({ status: 'missing' });
    });

    it('reads a b-file as one when the marker phrase is not its first line', async () => {
      const body =
        '# Table of n, a(n)\n# A000045 (b-file synthesized from sequence entry)\n0 0\n1 1\n';
      const h = harness([res(body, { status: 200 })]);
      await expect(h.service.getBFile('A000045', ctx)).resolves.toMatchObject({
        status: 'ok',
        terms: [
          { n: 0, value: '0' },
          { n: 1, value: '1' },
        ],
      });
    });

    it('caches reads for 7 days, then refetches', async () => {
      const h = harness([res(fibonacciBFile, { status: 200 })]);
      const first = await h.service.getBFile('A000045', ctx);
      h.clock.now += 7 * DAY - 1;
      expect(await h.service.getBFile('A000045', ctx)).toBe(first);
      expect(h.fetchCalls).toHaveLength(1);
      h.clock.now += 1;
      await h.service.getBFile('A000045', ctx);
      expect(h.fetchCalls).toHaveLength(2);
    });

    it('characterizes missing b-file 7-day cache expiry: stays cached until 7 d, then refetches without If-Modified-Since', async () => {
      const h = harness([
        res('<html>Not found</html>', {
          status: 404,
          headers: { 'last-modified': FIBONACCI_LAST_MODIFIED },
        }),
        res(fibonacciBFile, { status: 200 }),
      ]);
      await expect(h.service.getBFile('A388000', ctx)).resolves.toEqual({ status: 'missing' });
      h.clock.now += 7 * DAY - 1;
      await expect(h.service.getBFile('A388000', ctx)).resolves.toEqual({ status: 'missing' });
      expect(h.fetchCalls).toHaveLength(1);
      h.clock.now += 1;
      await expect(h.service.getBFile('A388000', ctx)).resolves.toMatchObject({
        status: 'ok',
        lastIndex: 14,
      });
      expect(h.fetchCalls).toHaveLength(2);
      expect(h.fetchCalls[1]?.headers.has('if-modified-since')).toBe(false);
    });

    it('uses the seven-digit path for a seven-digit A-number', async () => {
      const h = harness([res(bFileText(['1', '2']), { status: 200 })]);
      await h.service.getBFile('A1234567', ctx);
      expect(h.fetchCalls[0]?.url).toBe('https://oeis.org/A1234567/b1234567.txt');
    });
  });

  describe('failures', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it.each([
      ['a doctype page', htmlMaintenanceBody],
      ['an <html> page', '  <HTML><body>down</body></HTML>'],
    ])('reads %s as retryable upstream_unparseable', async (_label, body) => {
      const h = harness([res(body, { status: 200 })]);
      const error = await caught(withBackoff(h.service.getBFile('A000045', ctx)));
      expect(error.data).toMatchObject({ reason: 'upstream_unparseable', retryAttempts: 3 });
      expect(h.fetchCalls).toHaveLength(3);
    });

    it('does not cache an HTML body', async () => {
      const html = res(htmlMaintenanceBody, { status: 200 });
      const h = harness([html, html, html, res(fibonacciBFile, { status: 200 })]);
      await caught(withBackoff(h.service.getBFile('A000045', ctx)));
      await expect(h.service.getBFile('A000045', ctx)).resolves.toMatchObject({ status: 'ok' });
    });

    it.each([
      ['a text body', 'Temporarily unavailable. Please retry later.\n'],
      ['an empty body', ''],
      ['a comments-only body', '# Table of n, a(n)\n# nothing yet\n'],
      ['a body of blank lines', '\n \r\n\t\n'],
      ['a 206 read whole', '# none\n'],
    ])(
      'fails %s with no pair, read whole, as retryable upstream_unparseable and caches nothing',
      async (label, body) => {
        const step =
          label === 'a 206 read whole'
            ? partial(body, body.length)
            : res(body, { status: 200, headers: { 'content-type': 'text/plain' } });
        const h = harness([step, step, step, res(fibonacciBFile, { status: 200 })]);
        const error = await caught(withBackoff(h.service.getBFile('A000045', ctx)));
        expect(error).toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: { reason: 'upstream_unparseable', retryAttempts: 3 },
        });
        expect(error.data).not.toHaveProperty('retryable');
        expect(h.fetchCalls).toHaveLength(3);
        await expect(h.service.getBFile('A000045', ctx)).resolves.toMatchObject({ status: 'ok' });
        expect(h.fetchCalls).toHaveLength(4);
      },
    );

    it('maps an edge 403 on the b-file path to upstream_refused', async () => {
      const h = harness([res('blocked', { status: 403 })]);
      const error = await caught(h.service.getBFile('A000045', ctx));
      expect(error.data).toMatchObject({ reason: 'upstream_refused', retryable: false });
      expect(h.fetchCalls).toHaveLength(1);
    });

    it('does not follow a redirect', async () => {
      const h = harness([res(null, { status: 302, headers: { location: '/A000045' } })]);
      const error = await caught(h.service.getBFile('A000045', ctx));
      expect(error.code).toBe(JsonRpcErrorCode.InvalidRequest);
      expect(h.fetchCalls).toHaveLength(1);
    });

    it('retries a 5xx', async () => {
      const h = harness([res('oops', { status: 500 }), res(fibonacciBFile, { status: 200 })]);
      await expect(withBackoff(h.service.getBFile('A000045', ctx))).resolves.toMatchObject({
        status: 'ok',
      });
      expect(h.fetchCalls).toHaveLength(2);
    });
  });

  describe('revalidation, invalidation, and bFileModified', () => {
    const BFILE_LM_V1 = 'Fri, 18 Dec 2026 00:00:00 GMT';
    const BFILE_LM_V1_ISO = '2026-12-18T00:00:00.000Z';
    const BFILE_LM_V2 = 'Mon, 21 Dec 2026 01:00:00 GMT';
    const BFILE_LM_V2_ISO = '2026-12-21T01:00:00.000Z';
    const SIGMA_LM = 'Wed, 02 Sep 2026 04:27:57 GMT';
    const SIGMA_LM_ISO = '2026-09-02T04:27:57.000Z';

    const okBFile = (read: Awaited<ReturnType<OeisService['getBFile']>>) => {
      expect(read.status).toBe('ok');
      if (read.status !== 'ok') throw new Error('expected ok');
      return read;
    };

    const sequenceTerms = (count: number) => Array.from({ length: count }, (_, i) => String(i + 1));

    it('revalidates a cached b-file at +30 h after a newer record edit with If-Modified-Since -> 206, returning updated terms and bFileModified', async () => {
      const file = rangedFile({
        body: bFileText(sequenceTerms(45)),
        etag: '"a105-v1"',
        lastModified: BFILE_LM_V1,
      });
      let currentRecord = recordWith({
        number: 105,
        name: 'Polyominoes.',
        link: ['<a href="/A000105/b000105.txt">Table of n, a(n) for n = 0..44</a>'],
        time: '2026-12-18T00:00:00-05:00',
      });
      let recordLastModified = BFILE_LM_V1;

      const h = harness([
        (call) => {
          const parsed = new URL(call.url);
          if (parsed.hostname !== 'oeis.org') throw new Error(`unexpected ${call.url}`);
          if (parsed.pathname === '/A000105/b000105.txt') return file.step(call);
          if (parsed.pathname === '/A000105' && parsed.search === '?fmt=json') {
            return new Response(recordBody(currentRecord), {
              status: 200,
              headers: {
                'content-type': 'application/json',
                'last-modified': recordLastModified,
              },
            });
          }
          throw new Error(`unhandled ${call.url}`);
        },
      ]);

      h.clock.now = Date.parse('2026-12-20T00:00:00Z');
      const firstBFile = okBFile(await h.service.getBFile('A000105', h.ctx));
      expect(firstBFile).toMatchObject({ lastIndex: 44, bFileModified: BFILE_LM_V1_ISO });
      const firstRecord = await h.service.getRecord('A000105', h.ctx);
      expect(firstRecord?.bFileRange).toEqual({ first: 0, last: 44 });
      expect(h.fetchCalls).toHaveLength(2);

      // Extend the b-file to n = 0..59 and move the record's modified past the read time.
      file.state.version = {
        body: bFileText(sequenceTerms(60)),
        etag: '"a105-v2"',
        lastModified: BFILE_LM_V2,
      };
      currentRecord = recordWith({
        number: 105,
        name: 'Polyominoes.',
        link: ['<a href="/A000105/b000105.txt">Table of n, a(n) for n = 0..59</a>'],
        time: '2026-12-20T20:00:00-05:00',
      });
      recordLastModified = BFILE_LM_V2;

      // Advance +30 h: record expires (>24 h), re-fetches, and expires the cached b-file head.
      h.clock.now += 30 * HOUR;
      const updatedRecord = await h.service.getRecord('A000105', h.ctx);
      expect(updatedRecord?.bFileRange).toEqual({ first: 0, last: 59 });
      expect(h.fetchCalls).toHaveLength(3);

      const updatedBFile = okBFile(await h.service.getBFile('A000105', h.ctx));
      expect(updatedBFile).toMatchObject({ lastIndex: 59, bFileModified: BFILE_LM_V2_ISO });
      expect(updatedBFile.terms).toHaveLength(60);
      expect(updatedBFile.terms.at(-1)).toEqual({ n: 59, value: '60' });
      expect(h.fetchCalls).toHaveLength(4);
      const revalidateCall = h.fetchCalls[3];
      expect(revalidateCall?.headers.get('if-modified-since')).toBe(BFILE_LM_V1);
      expect(revalidateCall?.headers.get('range')).toBe('bytes=0-1048575');
      expect(revalidateCall?.headers.get('accept-encoding')).toBe('identity');

      // Re-reading 1 h later serves from cache with no upstream call.
      h.clock.now += HOUR;
      expect(await h.service.getBFile('A000105', h.ctx)).toBe(updatedBFile);
      expect(h.fetchCalls).toHaveLength(4);
    });

    it('refreshes fetchedAt, head TTL, and cached same-ETag later-page TTLs on 304 after a comment-only edit without refetching later pages or re-expiring on the same modified', async () => {
      const sigma = rangedFile({
        body: sigmaBFile(),
        etag: SIGMA_ETAG,
        lastModified: SIGMA_LM,
      });
      let recordCalls = 0;
      let recordTime = '2026-12-19T12:00:00Z';

      const h = harness([
        (call) => {
          const parsed = new URL(call.url);
          if (parsed.hostname !== 'oeis.org') throw new Error(`unexpected ${call.url}`);
          if (parsed.pathname === '/A000203/b000203.txt') return sigma.step(call);
          if (parsed.pathname === '/A000203' && parsed.search === '?fmt=json') {
            recordCalls++;
            if (recordCalls >= 3) {
              return new Response(null, { status: 304 });
            }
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
                headers: {
                  'content-type': 'application/json',
                  'last-modified': 'Mon, 21 Dec 2026 01:00:00 GMT',
                },
              },
            );
          }
          throw new Error(`unhandled ${call.url}`);
        },
      ]);

      const t0 = Date.parse('2026-12-20T00:00:00Z');
      h.clock.now = t0;
      // Read page 0 at t0 (expires t0 + 7d) and record at t0.
      const page0 = okBFile(await h.service.getBFile('A000203', h.ctx));
      expect(page0).toMatchObject({ bFileModified: SIGMA_LM_ISO, cut: true });
      await h.service.getRecord('A000203', h.ctx);

      // At t0 + 1d, read page 1 (cached under SIGMA_ETAG with original expiresAt = t0 + 8d).
      h.clock.now = t0 + DAY;
      const page1 = okBFile(await h.service.getBFile('A000203', h.ctx, { fromIndex: 99_990 }));
      expect(page1).toMatchObject({ lastIndex: 100_000, bFileModified: SIGMA_LM_ISO, cut: false });
      expect(h.fetchCalls).toHaveLength(3);

      // At t0 + 30h, a comment-only edit moved record.modified to t0 + 25h; b-file is unchanged.
      h.clock.now = t0 + 30 * HOUR;
      recordTime = '2026-12-21T01:00:00Z';
      await h.service.getRecord('A000203', h.ctx);
      expect(h.fetchCalls).toHaveLength(4);

      // Next b-file read revalidates page 0 with If-Modified-Since -> 304, refreshing fetchedAt,
      // head TTL, and page 1 TTL to t0 + 30h + 7d without refetching page 1.
      const revalidated = okBFile(
        await h.service.getBFile('A000203', h.ctx, { fromIndex: 99_990 }),
      );
      expect(revalidated).toMatchObject({
        lastIndex: 100_000,
        bFileModified: SIGMA_LM_ISO,
        cut: false,
      });
      expect(h.fetchCalls).toHaveLength(5);
      expect(h.fetchCalls[4]?.headers.get('if-modified-since')).toBe(SIGMA_LM);
      expect(h.fetchCalls[4]?.headers.get('range')).toBe('bytes=0-1048575');
      expect(h.fetchCalls[4]?.headers.get('if-range')).toBeNull();

      // At t0 + 55h (25h later), record revalidates (304) with the SAME modified (t0 + 25h <= fetchedAt t0 + 30h).
      // Because fetchedAt moved to t0 + 30h on the 304, the b-file is NOT re-expired.
      h.clock.now = t0 + 55 * HOUR;
      await h.service.getRecord('A000203', h.ctx);
      expect(h.fetchCalls).toHaveLength(6);
      await h.service.getBFile('A000203', h.ctx, { fromIndex: 99_990 });
      expect(h.fetchCalls).toHaveLength(6);

      // At t0 + 8d + 1h (past page 1's original t0 + 8d expiry, inside refreshed t0 + 30h + 7d = t0 + 8d + 6h):
      // page 1 is STILL cached (0 upstream calls).
      h.clock.now = t0 + 8 * DAY + HOUR;
      const stillCached = okBFile(
        await h.service.getBFile('A000203', h.ctx, { fromIndex: 99_990 }),
      );
      expect(stillCached).toMatchObject({
        lastIndex: 100_000,
        bFileModified: SIGMA_LM_ISO,
        cut: false,
      });
      expect(h.fetchCalls).toHaveLength(6);
    });

    it('renews an already-expired same-ETag later page on 304 without refetching it', async () => {
      const sigma = rangedFile({
        body: sigmaBFile(),
        etag: SIGMA_ETAG,
        lastModified: SIGMA_LM,
      });
      const h = harness([sigma.step]);

      // Fetch page 0 and page 1 at t0 so both share expiresAt = t0 + 7d.
      await h.service.getBFile('A000203', h.ctx);
      await h.service.getBFile('A000203', h.ctx, { fromIndex: 99_990 });
      expect(h.fetchCalls).toHaveLength(2);

      // Advance past 7d so both page 0 and page 1 are expired in the LRU.
      h.clock.now += 7 * DAY + HOUR;
      const refreshed = okBFile(await h.service.getBFile('A000203', h.ctx, { fromIndex: 99_990 }));
      expect(refreshed).toMatchObject({
        lastIndex: 100_000,
        bFileModified: SIGMA_LM_ISO,
        cut: false,
      });
      // Only page 0 revalidated (304); page 1's TTL was renewed before locate() ran.
      expect(h.fetchCalls).toHaveLength(3);
      expect(h.fetchCalls[2]?.headers.get('if-modified-since')).toBe(SIGMA_LM);
      expect(h.fetchCalls[2]?.headers.get('range')).toBe('bytes=0-1048575');
    });

    it('does not expire a b-file refreshed while an older getRecord request was in flight (stale-write race)', async () => {
      const recordGate = Promise.withResolvers<void>();
      const file = rangedFile({
        body: fibonacciBFile,
        etag: '"fib-v1"',
        lastModified: BFILE_LM_V1,
      });
      const h = harness([
        (call) => {
          const parsed = new URL(call.url);
          if (parsed.hostname !== 'oeis.org') throw new Error(`unexpected ${call.url}`);
          if (parsed.pathname === '/A000045/b000045.txt') return file.step(call);
          if (parsed.pathname === '/A000045' && parsed.search === '?fmt=json') {
            return recordGate.promise.then(
              () =>
                new Response(recordBody(recordWith({ time: '2026-12-20T12:00:00Z' })), {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                }),
            );
          }
          throw new Error(`unhandled ${call.url}`);
        },
      ]);

      // Record fetch starts at 12:00Z (will carry modified = 12:00Z).
      h.clock.now = Date.parse('2026-12-20T12:00:00Z');
      const pendingRecord = h.service.getRecord('A000045', h.ctx);

      // Meanwhile b-file is freshly read at 13:00Z (fetchedAt = 13:00Z > modified 12:00Z).
      h.clock.now = Date.parse('2026-12-20T13:00:00Z');
      await h.service.getBFile('A000045', h.ctx);

      // Older record fetch now settles: modified (12:00Z) <= fetchedAt (13:00Z) must NOT expire b-file.
      recordGate.resolve();
      await pendingRecord;
      expect(h.fetchCalls).toHaveLength(2);

      await h.service.getBFile('A000045', h.ctx);
      expect(h.fetchCalls).toHaveLength(2);
    });

    it('preserves bFileModified when 304 omits Last-Modified, and updates it when 304 sends a newer Last-Modified', async () => {
      const h = harness([
        res(fibonacciBFile, { status: 200, headers: { 'last-modified': BFILE_LM_V1 } }),
        res(null, { status: 304 }),
        res(null, { status: 304, headers: { 'last-modified': BFILE_LM_V2 } }),
        res(null, { status: 304 }),
      ]);

      const first = okBFile(await h.service.getBFile('A000045', h.ctx));
      expect(first.bFileModified).toBe(BFILE_LM_V1_ISO);

      // First 304 omits Last-Modified -> keeps BFILE_LM_V1.
      h.clock.now += 7 * DAY;
      const second = okBFile(await h.service.getBFile('A000045', h.ctx));
      expect(second.bFileModified).toBe(BFILE_LM_V1_ISO);
      expect(h.fetchCalls[1]?.headers.get('if-modified-since')).toBe(BFILE_LM_V1);

      // Second 304 carries newer Last-Modified -> updates both bFileModified and stored validator.
      h.clock.now += 7 * DAY;
      const third = okBFile(await h.service.getBFile('A000045', h.ctx));
      expect(third.bFileModified).toBe(BFILE_LM_V2_ISO);
      expect(h.fetchCalls[2]?.headers.get('if-modified-since')).toBe(BFILE_LM_V1);

      // Next expiry sends the updated Last-Modified.
      h.clock.now += 7 * DAY;
      await h.service.getBFile('A000045', h.ctx);
      expect(h.fetchCalls[3]?.headers.get('if-modified-since')).toBe(BFILE_LM_V2);
    });

    it('expires cached b-files on fresh search rows and revalidated 304 records with modified > fetchedAt, never on cache hits or older/equal/missing modified', async () => {
      const a45File = rangedFile({
        body: fibonacciBFile,
        etag: '"fib-v1"',
        lastModified: BFILE_LM_V1,
      });
      const a105File = rangedFile({
        body: bFileText(['1', '1', '1']),
        etag: '"a105-v1"',
        lastModified: BFILE_LM_V1,
      });
      let searchTime: string | undefined = 'Dec 19 2026 19:00:00'; // equals 2026-12-20T00:00:00Z
      let recordStatus = 200;
      const recordTime = '2026-12-25T12:00:00Z';

      const h = harness([
        (call) => {
          const parsed = new URL(call.url);
          if (parsed.hostname !== 'oeis.org') throw new Error(`unexpected ${call.url}`);
          if (parsed.pathname === '/A000045/b000045.txt') return a45File.step(call);
          if (parsed.pathname === '/A000105/b000105.txt') return a105File.step(call);
          if (parsed.pathname === '/A000045' && parsed.search === '?fmt=json') {
            if (recordStatus === 304) return new Response(null, { status: 304 });
            return new Response(recordBody(recordWith({ time: recordTime })), {
              status: 200,
              headers: {
                'content-type': 'application/json',
                'last-modified': 'Fri, 25 Dec 2026 12:00:00 GMT',
              },
            });
          }
          if (parsed.pathname === '/search') {
            const rawRow = capturedSearchRecords.A000045.replaceAll(
              '%I A000045 M0692 N0256 #2594 Sep 23 2026 16:08:09',
              searchTime === undefined ? '' : `%I A000045 M0692 N0256 #2595 ${searchTime}`,
            );
            return new Response(
              searchPageText({
                query: parsed.searchParams.get('q') ?? 'id:A000045',
                status: 'Showing 1-1 of 1',
                records: [rawRow],
              }),
              { status: 200 },
            );
          }
          throw new Error(`unhandled ${call.url}`);
        },
      ]);

      // Fetch both b-files at t0 = 2026-12-20T00:00:00Z.
      h.clock.now = Date.parse('2026-12-20T00:00:00Z');
      await h.service.getBFile('A000045', h.ctx);
      await h.service.getBFile('A000105', h.ctx);
      expect(h.fetchCalls).toHaveLength(2);

      // Fresh searches with equal modified (=== fetchedAt), older modified, and no %I mark nothing.
      await h.service.search({ q: 'equal', sort: 'relevance', start: 0 }, h.ctx);
      searchTime = 'Dec 18 2026 12:00:00';
      await h.service.search({ q: 'older', sort: 'relevance', start: 0 }, h.ctx);
      searchTime = undefined;
      await h.service.search({ q: 'no-i', sort: 'relevance', start: 0 }, h.ctx);
      await h.service.getBFile('A000045', h.ctx);
      expect(h.fetchCalls).toHaveLength(5);

      // Fresh search with modified > fetchedAt (Dec 29 2026) expires A000045 at 0 search-time b-file requests.
      searchTime = 'Dec 29 2026 10:00:00';
      await h.service.search({ q: 'newer', sort: 'relevance', start: 0 }, h.ctx);
      expect(h.fetchCalls).toHaveLength(6);
      // A000105 was not in the search rows and stays fresh.
      await h.service.getBFile('A000105', h.ctx);
      expect(h.fetchCalls).toHaveLength(6);

      // A000045 revalidates (304) with fetchedAt = Dec 20 00:30Z (still < Dec 29 row modified).
      h.clock.now = Date.parse('2026-12-20T00:30:00Z');
      await h.service.getBFile('A000045', h.ctx);
      expect(h.fetchCalls).toHaveLength(7);
      expect(h.fetchCalls[6]?.headers.get('if-modified-since')).toBe(BFILE_LM_V1);

      // Cached search hit (still within 1 h TTL) marks nothing even though row.modified > fetchedAt.
      await h.service.search({ q: 'newer', sort: 'relevance', start: 0 }, h.ctx);
      await h.service.getBFile('A000045', h.ctx);
      expect(h.fetchCalls).toHaveLength(7);

      // Fetch record (modified Dec 25 > Dec 20 00:30Z) -> expires b-file, then revalidate b-file at Dec 20 01:00Z.
      await h.service.getRecord('A000045', h.ctx);
      h.clock.now = Date.parse('2026-12-20T01:00:00Z');
      await h.service.getBFile('A000045', h.ctx);
      expect(h.fetchCalls).toHaveLength(9);

      // Cached record hit (within 24 h) marks nothing even though record.modified (Dec 25) > fetchedAt (Dec 20 01:00Z).
      await h.service.getRecord('A000045', h.ctx);
      await h.service.getBFile('A000045', h.ctx);
      expect(h.fetchCalls).toHaveLength(9);

      // After 24 h, record revalidates (304) carrying modified (Dec 25) > fetchedAt (Dec 20 01:00Z) -> expires b-file.
      recordStatus = 304;
      h.clock.now = Date.parse('2026-12-21T01:00:00Z');
      await h.service.getRecord('A000045', h.ctx);
      expect(h.fetchCalls).toHaveLength(10);
      await h.service.getBFile('A000045', h.ctx);
      expect(h.fetchCalls).toHaveLength(11);
      expect(h.fetchCalls[10]?.headers.get('if-modified-since')).toBe(BFILE_LM_V1);
    });

    it('omits If-Modified-Since for heads without a parseable Last-Modified and fails unexpected 304 as non-retried upstream_unparseable', async () => {
      // Missing Last-Modified and unparseable Last-Modified omit bFileModified and omit If-Modified-Since.
      for (const headers of [
        { 'content-type': 'text/plain' },
        { 'content-type': 'text/plain', 'last-modified': 'not-a-valid-date' },
      ] as Record<string, string>[]) {
        const h = harness([
          res(fibonacciBFile, { status: 200, headers }),
          res(fibonacciBFile, { status: 200, headers }),
        ]);
        const first = okBFile(await h.service.getBFile('A000045', h.ctx));
        expect(first).not.toHaveProperty('bFileModified');
        h.clock.now += 7 * DAY;
        const second = okBFile(await h.service.getBFile('A000045', h.ctx));
        expect(second).not.toHaveProperty('bFileModified');
        expect(h.fetchCalls).toHaveLength(2);
        expect(h.fetchCalls[1]?.headers.has('if-modified-since')).toBe(false);
      }

      // Uncached 304 fails as upstream_unparseable in 1 attempt.
      const uncached = harness([res(null, { status: 304 })]);
      const uncachedErr = await caught(uncached.service.getBFile('A000045', uncached.ctx));
      expect(uncachedErr).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'upstream_unparseable' },
      });
      expect(uncached.fetchCalls).toHaveLength(1);

      // Expired missing entry omits If-Modified-Since and fails unexpected 304 as upstream_unparseable.
      const expiredMissing = harness([
        res('<html>not found</html>', { status: 404 }),
        res(null, { status: 304 }),
      ]);
      await expect(expiredMissing.service.getBFile('A388000', expiredMissing.ctx)).resolves.toEqual(
        { status: 'missing' },
      );
      expiredMissing.clock.now += 7 * DAY;
      const missingErr = await caught(
        expiredMissing.service.getBFile('A388000', expiredMissing.ctx),
      );
      expect(missingErr).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'upstream_unparseable' },
      });
      expect(expiredMissing.fetchCalls).toHaveLength(2);
      expect(expiredMissing.fetchCalls[1]?.headers.has('if-modified-since')).toBe(false);

      // Expired ok head without Last-Modified omits If-Modified-Since and fails unexpected 304 as upstream_unparseable.
      const noLm = harness([res(fibonacciBFile, { status: 200 }), res(null, { status: 304 })]);
      await noLm.service.getBFile('A000045', noLm.ctx);
      noLm.clock.now += 7 * DAY;
      const noLmErr = await caught(noLm.service.getBFile('A000045', noLm.ctx));
      expect(noLmErr).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'upstream_unparseable' },
      });
      expect(noLm.fetchCalls).toHaveLength(2);
      expect(noLm.fetchCalls[1]?.headers.has('if-modified-since')).toBe(false);
    });

    it.each([
      ['404', res('<html>not found</html>', { status: 404 })],
      [
        'synthesized b-file body',
        res(synthesizedBFile('A000045', ['0', '1', '1']), { status: 200 }),
      ],
    ])(
      'caches missing when revalidation with If-Modified-Since answers %s',
      async (_label, removedStep) => {
        const h = harness([
          res(fibonacciBFile, { status: 200, headers: { 'last-modified': BFILE_LM_V1 } }),
          removedStep,
          res(fibonacciBFile, { status: 200, headers: { 'last-modified': BFILE_LM_V2 } }),
        ]);
        expect(okBFile(await h.service.getBFile('A000045', h.ctx)).bFileModified).toBe(
          BFILE_LM_V1_ISO,
        );

        h.clock.now += 7 * DAY;
        await expect(h.service.getBFile('A000045', h.ctx)).resolves.toEqual({ status: 'missing' });
        expect(h.fetchCalls[1]?.headers.get('if-modified-since')).toBe(BFILE_LM_V1);

        // Missing result is cached for 7 days.
        h.clock.now += 7 * DAY - 1;
        await expect(h.service.getBFile('A000045', h.ctx)).resolves.toEqual({ status: 'missing' });
        expect(h.fetchCalls).toHaveLength(2);

        // Once missing expires, refetch omits If-Modified-Since.
        h.clock.now += 1;
        expect(okBFile(await h.service.getBFile('A000045', h.ctx)).bFileModified).toBe(
          BFILE_LM_V2_ISO,
        );
        expect(h.fetchCalls).toHaveLength(3);
        expect(h.fetchCalls[2]?.headers.has('if-modified-since')).toBe(false);
      },
    );

    it('forwards bFileModified across pageRead paths (seek, adjacent join, partial, unreached, skippedLine, firstMibOnly, and 200 page replacement)', async () => {
      // Multi-page seek & adjacent-part join.
      const sigma = rangedFile({ body: sigmaBFile(), etag: SIGMA_ETAG, lastModified: SIGMA_LM });
      const h1 = harness([sigma.step]);
      const sought = okBFile(await h1.service.getBFile('A000203', h1.ctx, { fromIndex: 99_990 }));
      expect(sought.bFileModified).toBe(SIGMA_LM_ISO);
      const joined = okBFile(
        await h1.service.getBFile('A000203', h1.ctx, { fromIndex: 87_000, limit: 1000 }),
      );
      expect(joined.bFileModified).toBe(SIGMA_LM_ISO);

      // Partial (nextPartUnavailable).
      const h2 = harness([
        rangedFile({ body: sigmaBFile(), etag: SIGMA_ETAG, lastModified: SIGMA_LM }).step,
        res('forbidden', { status: 403 }),
      ]);
      const partialRead = okBFile(
        await h2.service.getBFile('A000203', h2.ctx, { fromIndex: 87_000, limit: 1000 }),
      );
      expect(partialRead).toMatchObject({ nextPartUnavailable: true, bFileModified: SIGMA_LM_ISO });

      // Unreached.
      const { body: steppedBody, lastN } = steppedBFile();
      const h3 = harness([
        rangedFile({ body: steppedBody, etag: '"stepped"', lastModified: SIGMA_LM }).step,
      ]);
      const unreachedRead = okBFile(
        await h3.service.getBFile('A000001', h3.ctx, { fromIndex: lastN - 20 }),
      );
      expect(unreachedRead).toMatchObject({ unreached: true, bFileModified: SIGMA_LM_ISO });

      // Skipped long line.
      const { body: longBody, longN } = longLineBFile();
      const h4 = harness([
        rangedFile({ body: longBody, etag: '"long"', lastModified: SIGMA_LM }).step,
      ]);
      const skippedRead = okBFile(
        await h4.service.getBFile('A000001', h4.ctx, { fromIndex: longN }),
      );
      expect(skippedRead).toMatchObject({ skippedLine: true, bFileModified: SIGMA_LM_ISO });

      // firstMibOnly (200 without Accept-Ranges).
      const h5 = harness([
        res(sigmaBFile(), {
          status: 200,
          headers: {
            etag: SIGMA_ETAG,
            'content-length': String(sigmaBFile().length),
            'last-modified': SIGMA_LM,
          },
        }),
      ]);
      const firstMib = okBFile(await h5.service.getBFile('A000203', h5.ctx, { fromIndex: 99_990 }));
      expect(firstMib).toMatchObject({ firstMibOnly: true, bFileModified: SIGMA_LM_ISO });

      // 200 replacement during readPage updates fetchedAt, lastModified, and bFileModified.
      const changing = rangedFile({
        body: sigmaBFile(),
        etag: SIGMA_ETAG,
        lastModified: BFILE_LM_V1,
      });
      const h6 = harness([
        changing.step,
        (call) => {
          changing.state.version = {
            body: sigmaBFile().replaceAll('100000 246078', '100000 999999'),
            etag: '"sigma-v2"',
            lastModified: BFILE_LM_V2,
          };
          return changing.step(call);
        },
        changing.step,
      ]);
      const replaced = okBFile(await h6.service.getBFile('A000203', h6.ctx, { fromIndex: 99_990 }));
      expect(replaced.bFileModified).toBe(BFILE_LM_V2_ISO);
      h6.clock.now += 7 * DAY;
      await h6.service.getBFile('A000203', h6.ctx);
      expect(h6.fetchCalls.at(-1)?.headers.get('if-modified-since')).toBe(BFILE_LM_V2);
    });
  });
});

describe('OeisService.getBFile past the first 1 MiB', () => {
  const SIGMA_URL = 'https://oeis.org/A000203/b000203.txt';
  const PAGE0_LAST = 87_084;
  const sigma = () => rangedFile({ body: sigmaBFile(), etag: SIGMA_ETAG });
  const ok = (read: Awaited<ReturnType<OeisService['getBFile']>>) => {
    if (read.status !== 'ok') throw new Error('expected an ok read');
    return read;
  };
  /** Every pair of a read is the file's own line: sigma(n) at n, n consecutive. */
  const expectSigmaRun = (pairs: readonly { n: number; value: string }[]) => {
    expect(pairs.length).toBeGreaterThan(0);
    pairs.forEach((pair, i) => {
      expect(pair).toEqual({ n: (pairs[0]?.n ?? 0) + i, value: sigmaOf(pair.n) });
    });
  };

  it('reads the page holding fromIndex with Range and If-Range, and reports the true last index', async () => {
    const h = harness([sigma().step]);
    const read = ok(await h.service.getBFile('A000203', h.ctx, { fromIndex: 99_990 }));
    expect(h.fetchCalls).toHaveLength(2);
    expect(h.fetchCalls[1]?.url).toBe(SIGMA_URL);
    expect(h.fetchCalls[1]?.headers.get('range')).toBe('bytes=1044480-1214181');
    expect(h.fetchCalls[1]?.headers.get('if-range')).toBe(SIGMA_ETAG);
    expect(h.fetchCalls[1]?.init.redirect).toBe('manual');
    expect(read).toMatchObject({
      cut: false,
      firstIndex: 1,
      lastIndex: 100_000,
      sizeInBytes: 1_214_182,
    });
    expect(read).not.toHaveProperty('nextIndex');
    expect(read.terms[0]?.n).toBe(86_765);
    expect(read.terms.at(-1)).toEqual({ n: 100_000, value: '246078' });
    expectSigmaRun(read.terms);
  });

  it('makes no request past the first 1 MiB for a fromIndex inside it, and offers the next index', async () => {
    const h = harness([sigma().step]);
    for (const fromIndex of [undefined, 1, PAGE0_LAST]) {
      const read = ok(await h.service.getBFile('A000203', h.ctx, { fromIndex }));
      expect(read).toMatchObject({
        cut: true,
        firstIndex: 1,
        lastIndex: PAGE0_LAST,
        nextIndex: PAGE0_LAST + 1,
      });
      expect(read.terms).toHaveLength(PAGE0_LAST);
    }
    expect(h.fetchCalls).toHaveLength(1);
  });

  it('reports the furthest page read so far when a later call answers from the first page', async () => {
    const h = harness([sigma().step]);
    ok(await h.service.getBFile('A000203', h.ctx, { fromIndex: 99_990 }));
    for (const fromIndex of [undefined, 1, PAGE0_LAST]) {
      const read = ok(await h.service.getBFile('A000203', h.ctx, { fromIndex }));
      expect(read).toMatchObject({
        cut: false,
        firstIndex: 1,
        lastIndex: 100_000,
        nextIndex: PAGE0_LAST + 1,
      });
      expect(read.terms).toHaveLength(PAGE0_LAST);
    }
    expect(h.fetchCalls).toHaveLength(2);
  });

  it("never takes a page's first line for a term, even when its fragment reads as a pair", async () => {
    const body = `${'#'.repeat(11)}\n${sigmaBFile()}`;
    // Page 1 starts 4 KiB before 1 MiB, inside the line `86763 115688`.
    const opening = new TextDecoder().decode(new TextEncoder().encode(body).subarray(1_044_480));
    expect(opening.slice(0, 12)).toBe('6763 115688\n');
    const h = harness([rangedFile({ body, etag: '"prefixed"' }).step]);
    const read = ok(await h.service.getBFile('A000203', h.ctx, { fromIndex: 99_990 }));
    expect(h.fetchCalls[1]?.headers.get('range')).toBe('bytes=1044480-1214193');
    expect(read.terms[0]).toEqual({ n: 86_764, value: sigmaOf(86_764) });
    expect(read.terms.some((pair) => pair.n === 6_763)).toBe(false);
    expectSigmaRun(read.terms);
  });

  it("counts a page's malformed lines on the reads it answers, never the first page's cut-off line or a later page's first line", async () => {
    const body = fixedWidthBFile([100, 39_000]);
    const h = harness([rangedFile({ body, etag: '"fixed"' }).step]);

    const head = ok(await h.service.getBFile('A000001', h.ctx));
    expect(head).toMatchObject({ malformedLines: 1, lastIndex: 37_448, nextIndex: 37_449 });
    expect(head.terms.some((pair) => pair.n === 100)).toBe(false);

    const later = ok(await h.service.getBFile('A000001', h.ctx, { fromIndex: 39_500 }));
    expect(later).toMatchObject({ malformedLines: 1, lastIndex: 39_999, cut: false });
    expect(later.terms[0]?.n).toBe(37_303);
    expect(later.terms.some((pair) => pair.n === 39_000)).toBe(false);
    expect(h.fetchCalls.map((call) => call.headers.get('range'))).toEqual([
      'bytes=0-1048575',
      'bytes=1044480-1119999',
    ]);

    const again = ok(await h.service.getBFile('A000001', h.ctx, { fromIndex: 39_500 }));
    expect(again.malformedLines).toBe(1);
    expect(ok(await h.service.getBFile('A000001', h.ctx, { fromIndex: 10 })).malformedLines).toBe(
      1,
    );
    expect(h.fetchCalls).toHaveLength(2);
  });

  it('carries no malformed count on a read from a page that has none', async () => {
    const h = harness([rangedFile({ body: fixedWidthBFile([39_000]), etag: '"fixed"' }).step]);
    const later = ok(await h.service.getBFile('A000001', h.ctx, { fromIndex: 39_500 }));
    expect(later.malformedLines).toBe(1);
    const head = ok(await h.service.getBFile('A000001', h.ctx, { fromIndex: 10 }));
    expect(head.terms[0]).toEqual({ n: 0, value: '7'.repeat(20) });
    expect(head).not.toHaveProperty('malformedLines');
    expect(h.fetchCalls).toHaveLength(2);
  });

  it('counts a malformed line in the overlap on both pages, and one a page edge cuts only on the page holding it whole', async () => {
    // n = 37302 is whole only in page 0 (page 1 opens inside it), 37400 lies in the 4 KiB both
    // pages hold, and 37449 is whole only in page 1 (page 0 ends inside it).
    const junk = [37_302, 37_400, 37_449];
    const h = harness([rangedFile({ body: fixedWidthBFile(junk), etag: '"fixed"' }).step]);

    const head = ok(await h.service.getBFile('A000001', h.ctx));
    expect(head).toMatchObject({ malformedLines: 2, lastIndex: 37_448 });
    const later = ok(await h.service.getBFile('A000001', h.ctx, { fromIndex: 39_500 }));
    expect(later).toMatchObject({ malformedLines: 2, lastIndex: 39_999 });
    expect(later.terms[0]?.n).toBe(37_303);
    for (const read of [head, later]) {
      expect(read.terms.filter((pair) => junk.includes(pair.n))).toEqual([]);
    }
    expect(h.fetchCalls).toHaveLength(2);
  });

  it('stops after two page reads with unreached, and the next call reads on from the pages cached', async () => {
    const { body, lastN } = steppedBFile();
    const h = harness([rangedFile({ body, etag: '"stepped"' }).step]);
    const target = lastN - 20;

    const first = ok(await h.service.getBFile('A000001', h.ctx, { fromIndex: target }));
    expect(first).toMatchObject({ terms: [], cut: true, unreached: true });
    expect(first.lastIndex).toBeLessThan(target);
    expect(first).not.toHaveProperty('nextIndex');
    expect(h.fetchCalls.map((call) => call.headers.get('range'))).toEqual([
      'bytes=0-1048575',
      'bytes=1044480-2097151',
      'bytes=2093056-3145727',
    ]);

    const second = ok(await h.service.getBFile('A000001', h.ctx, { fromIndex: target }));
    expect(h.fetchCalls).toHaveLength(4);
    expect(h.fetchCalls[3]?.headers.get('range')).toBe('bytes=5238784-6291455');
    expect(second).not.toHaveProperty('unreached');
    expect(second.terms.find((pair) => pair.n === target)).toEqual({
      n: target,
      value: '9'.repeat(990),
    });
    const start = second.terms[0]?.n ?? Number.NaN;
    expect(second.terms.map((pair) => pair.n)).toEqual(second.terms.map((_, i) => start + i));
  });

  it('skips a line longer than the overlap that neither page holds whole, and starts at the next n', async () => {
    const { body, longN } = longLineBFile();
    const h = harness([rangedFile({ body, etag: '"long"' }).step]);

    const read = ok(await h.service.getBFile('A000001', h.ctx, { fromIndex: longN }));
    expect(read).toMatchObject({ skippedLine: true, cut: false });
    expect(read.terms[0]).toEqual({ n: longN + 1, value: String((longN + 1) * 3) });
    expect(h.fetchCalls).toHaveLength(2);

    const before = ok(await h.service.getBFile('A000001', h.ctx, { fromIndex: longN - 1 }));
    expect(before.terms.at(-1)).toEqual({ n: longN - 1, value: String((longN - 1) * 3) });
    const after = ok(await h.service.getBFile('A000001', h.ctx, { fromIndex: longN + 1 }));
    for (const held of [before, after]) expect(held).not.toHaveProperty('skippedLine');
    expect(h.fetchCalls).toHaveLength(2);
  });

  it('knows the file ends when its final page holds only pairs the page before already has', async () => {
    const line = (n: number) => `${n} ${String(n).padStart(9, '0')}\n`;
    let body = '';
    let last = 0;
    while (body.length + line(last + 1).length <= 2 * 1_048_576 - 3) body += line(++last);
    // Blank lines run from just before 2 MiB past it, so the final page adds no pair.
    body += '\n'.repeat(2 * 1_048_576 - body.length + 5);
    const h = harness([rangedFile({ body, etag: '"trailing"' }).step]);
    await h.service.getBFile('A000001', h.ctx, { fromIndex: last - 2 });
    const past = ok(await h.service.getBFile('A000001', h.ctx, { fromIndex: last + 1 }));
    expect(past).toMatchObject({ lastIndex: last, cut: false });
    expect(past).not.toHaveProperty('unreached');
    expect(h.fetchCalls).toHaveLength(3);
  });

  it('returns missing when the file is gone by the time a page is requested, and caches that', async () => {
    const h = harness([sigma().step, res('<html>Not found</html>', { status: 404 })]);
    await expect(h.service.getBFile('A000203', h.ctx, { fromIndex: 99_990 })).resolves.toEqual({
      status: 'missing',
    });
    await expect(h.service.getBFile('A000203', h.ctx)).resolves.toEqual({ status: 'missing' });
    expect(h.fetchCalls).toHaveLength(2);
    expect(h.fetchCalls[1]?.headers.get('if-range')).toBe(SIGMA_ETAG);
  });

  /** A response from a {@link rangedFile} step with its headers edited. */
  const reheadered =
    (edit: (headers: Headers) => void): FetchStep =>
    (call) => {
      const answer = sigma().step(call);
      const headers = new Headers(answer.headers);
      edit(headers);
      return new Response(answer.body, { status: answer.status, headers });
    };

  it.each([
    ['no ETag', reheadered((headers) => headers.delete('etag'))],
    ['a weak ETag', reheadered((headers) => headers.set('etag', `W/${SIGMA_ETAG}`))],
    [
      'a 200 without Accept-Ranges',
      res(sigmaBFile(), {
        status: 200,
        headers: { etag: SIGMA_ETAG, 'content-length': String(sigmaBFile().length) },
      }),
    ],
  ])(
    'reads only the first 1 MiB of a file served with %s, in one request',
    async (_label, step) => {
      const h = harness([step]);
      const read = ok(await h.service.getBFile('A000203', h.ctx, { fromIndex: 99_990 }));
      expect(read).toMatchObject({
        cut: true,
        firstMibOnly: true,
        lastIndex: PAGE0_LAST,
        sizeInBytes: 1_214_182,
      });
      expect(read).not.toHaveProperty('nextIndex');
      expect(read).not.toHaveProperty('unreached');
      expect(read.terms).toHaveLength(PAGE0_LAST);
      expect(h.fetchCalls).toHaveLength(1);
    },
  );

  describe('a three-page file', () => {
    const lucas = () => rangedFile({ body: lucasBFile(), etag: LUCAS_ETAG });
    const lucasPairs = () =>
      lucasBFile()
        .split('\n')
        .map((line) => {
          const [n, value] = line.split(' ');
          return { n: Number(n), value };
        });

    it('walks every page with nextIndex, n consecutive across both joins', async () => {
      const h = harness([lucas().step]);
      const seen: { n: number; value: string | undefined }[] = [];
      let fromIndex: number | undefined;
      for (let call = 0; call < 5; call++) {
        const read = ok(await h.service.getBFile('A000032', h.ctx, { fromIndex }));
        const from = fromIndex;
        seen.push(...read.terms.filter((pair) => from === undefined || pair.n >= from));
        fromIndex = read.nextIndex;
        if (fromIndex === undefined) break;
      }
      expect(fromIndex).toBeUndefined();
      expect(seen).toEqual(lucasPairs());
      expect(h.fetchCalls.map((call) => call.headers.get('range'))).toEqual([
        'bytes=0-1048575',
        'bytes=1044480-2097151',
        'bytes=2093056-2412956',
      ]);
    });

    // Each target starts cold, so every one reads the first page again: about 100 targets, 3 s.
    it('reaches fromIndex values across both later pages with at most two page reads each', {
      timeout: 30_000,
    }, async () => {
      const pairs = lucasPairs();
      const file = lucas();
      const targets = [4_449, 4_450, 4_775];
      for (let n = 3_138; n <= 4_775; n += 16) targets.push(n);
      const pageReads = new Map<number, number>();
      for (const n of targets) {
        const h = harness([file.step]);
        const read = ok(await h.service.getBFile('A000032', h.ctx, { fromIndex: n }));
        expect(read.terms.find((pair) => pair.n === n)).toEqual(pairs[n]);
        const reads = h.fetchCalls.length - 1;
        pageReads.set(reads, (pageReads.get(reads) ?? 0) + 1);
      }
      expect([...pageReads.keys()].sort((x, y) => x - y)).toEqual([1, 2]);
    });
  });

  describe('ETag-keyed pages', () => {
    const SIGMA_V2_ETAG = '"sigma-v2"';
    /** The next version of A000203's b-file: every value with a 0 appended. */
    const sigmaV2 = () => sigmaBFile().replace(/^\d+ \d+$/gm, (line) => `${line}0`);
    const expectSigmaV2Run = (pairs: readonly { n: number; value: string }[]) => {
      expect(pairs.length).toBeGreaterThan(0);
      pairs.forEach((pair, i) => {
        expect(pair).toEqual({ n: (pairs[0]?.n ?? 0) + i, value: `${sigmaOf(pair.n)}0` });
      });
    };

    /** Reads page 0 at the start, page 1 a day later, then lets 6 more days pass: page 0 is stale. */
    async function cachedThenStale(h: Harness) {
      await h.service.getBFile('A000203', h.ctx);
      h.clock.now += DAY;
      await h.service.getBFile('A000203', h.ctx, { fromIndex: 99_990 });
      h.clock.now += 6 * DAY;
    }

    it('reads a later page again under the new ETag once the first page is re-read for a changed file', async () => {
      const file = sigma();
      const h = harness([file.step]);
      await cachedThenStale(h);
      file.state.version = { body: sigmaV2(), etag: SIGMA_V2_ETAG };

      const read = ok(await h.service.getBFile('A000203', h.ctx, { fromIndex: 99_990 }));
      expect(h.fetchCalls.map((call) => call.headers.get('if-range'))).toEqual([
        null,
        SIGMA_ETAG,
        null,
        SIGMA_V2_ETAG,
      ]);
      expect(read).toMatchObject({ lastIndex: 100_000, sizeInBytes: 1_314_182, cut: false });
      expectSigmaV2Run(read.terms);
    });

    it('reuses a cached later page when the re-read first page carries the same ETag', async () => {
      const h = harness([sigma().step]);
      await cachedThenStale(h);
      const read = ok(await h.service.getBFile('A000203', h.ctx, { fromIndex: 99_990 }));
      expect(h.fetchCalls).toHaveLength(3);
      expect(h.fetchCalls[2]?.headers.get('range')).toBe('bytes=0-1048575');
      expect(read.terms.at(-1)).toEqual({ n: 100_000, value: '246078' });
      expectSigmaRun(read.terms);
    });

    it('starts over from the new first page when a page request finds the file changed', async () => {
      const file = sigma();
      const h = harness([
        file.step,
        (call) => {
          file.state.version = { body: sigmaV2(), etag: SIGMA_V2_ETAG };
          return file.step(call);
        },
        file.step,
      ]);
      const read = ok(await h.service.getBFile('A000203', h.ctx, { fromIndex: 99_990 }));
      expect(h.fetchCalls.map((call) => call.headers.get('if-range'))).toEqual([
        null,
        SIGMA_ETAG,
        SIGMA_V2_ETAG,
      ]);
      expect(h.fetchCalls[2]?.headers.get('range')).toBe('bytes=1044480-1314181');
      expect(read).toMatchObject({ lastIndex: 100_000, sizeInBytes: 1_314_182, cut: false });
      expectSigmaV2Run(read.terms);

      const head = ok(await h.service.getBFile('A000203', h.ctx, { fromIndex: 1 }));
      expectSigmaV2Run(head.terms);
      expect(h.fetchCalls).toHaveLength(3);
    });
  });

  describe('page request failures', () => {
    it('fails a page request answered 429 as upstream_rate_limited, with its Retry-After', async () => {
      const h = harness([
        sigma().step,
        res('slow down', { status: 429, headers: { 'retry-after': '120' } }),
      ]);
      const error = await caught(h.service.getBFile('A000203', h.ctx, { fromIndex: 99_990 }));
      expect(error.code).toBe(JsonRpcErrorCode.RateLimited);
      expect(error.data).toMatchObject({ reason: 'upstream_rate_limited', retryAfter: 120 });
      expect(h.fetchCalls).toHaveLength(2);
      expect(h.fetchCalls[1]?.headers.get('if-range')).toBe(SIGMA_ETAG);
    });

    it.each([
      [
        'another range',
        (headers: Headers) => headers.set('content-range', 'bytes 1040384-1210085/1214182'),
      ],
      ['another ETag', (headers: Headers) => headers.set('etag', '"sigma-v2"')],
    ])(
      'rejects a 206 page from %s without retrying, and reads the first page again on the next call',
      async (_label, edit) => {
        const h = harness([sigma().step, reheadered(edit), sigma().step]);
        const error = await caught(h.service.getBFile('A000203', h.ctx, { fromIndex: 99_990 }));
        expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
        expect(error.data).toMatchObject({ reason: 'upstream_unparseable', retryable: false });
        expect(h.fetchCalls).toHaveLength(2);

        const read = ok(await h.service.getBFile('A000203', h.ctx, { fromIndex: 99_990 }));
        expect(h.fetchCalls.map((call) => call.headers.get('range'))).toEqual([
          'bytes=0-1048575',
          'bytes=1044480-1214181',
          'bytes=0-1048575',
          'bytes=1044480-1214181',
        ]);
        expect(read.terms.at(-1)).toEqual({ n: 100_000, value: '246078' });
        expectSigmaRun(read.terms);
      },
    );

    it('sheds a page request the queue cannot start in time, after the first page', async () => {
      const pacer = createPacer({ name: 'oeis-test', minStartGapMs: 10_000, maxConcurrent: 1 });
      try {
        const { calls, fetch } = scriptedFetch(sigma().step);
        const service = new OeisService({ fetch, pacer, queueMaxWaitMs: 1_000 });
        const error = await caught(
          service.getBFile('A000203', createMockContext(), { fromIndex: 99_990 }),
        );
        expect(error.code).toBe(JsonRpcErrorCode.RateLimited);
        expect(error.data).toMatchObject({ reason: 'pacer_shed', shedKind: 'wait_projected' });
        expect(error.data?.retryAfter).toBeDefined();
        expect(calls).toHaveLength(1);
        expect(calls[0]?.headers.get('if-range')).toBeNull();
      } finally {
        pacer.dispose();
      }
    });

    it('rethrows a caller abort during a page request, caches nothing from it, and lets a concurrent call finish', async () => {
      const file = sigma();
      const aStarted = Promise.withResolvers<void>();
      const bStarted = Promise.withResolvers<void>();
      const bGate = Promise.withResolvers<void>();
      const h = harness([
        file.step,
        (call) => {
          aStarted.resolve();
          return hang(call.init.signal);
        },
        async (call) => {
          bStarted.resolve();
          await bGate.promise;
          return file.step(call);
        },
        file.step,
      ]);
      const controller = new AbortController();
      const a = h.service
        .getBFile('A000203', createMockContext({ signal: controller.signal }), {
          fromIndex: 99_990,
        })
        .then(
          () => ({ error: undefined }),
          (error: unknown) => ({ error }),
        );
      await aStarted.promise;
      const b = h.service.getBFile('A000203', h.ctx, { fromIndex: 99_990 });
      await bStarted.promise;

      const reason = new Error('client went away');
      controller.abort(reason);
      const { error } = await a;
      expect(error).toBe(reason);
      expect(error).not.toBeInstanceOf(McpError);

      const after = ok(await h.service.getBFile('A000203', h.ctx, { fromIndex: 99_990 }));
      expect(h.fetchCalls).toHaveLength(4);
      expectSigmaRun(after.terms);

      bGate.resolve();
      const concurrent = ok(await b);
      expect(concurrent.terms.at(-1)).toEqual({ n: 100_000, value: '246078' });
      expectSigmaRun(concurrent.terms);
      expect(h.fetchCalls.slice(1).map((call) => call.headers.get('if-range'))).toEqual([
        SIGMA_ETAG,
        SIGMA_ETAG,
        SIGMA_ETAG,
      ]);
    });

    describe('retried', () => {
      beforeEach(() => {
        vi.useFakeTimers();
      });
      afterEach(() => {
        vi.useRealTimers();
      });

      it.each([
        ['short', -100],
        ['long', 100],
      ])(
        'fails a 206 page body 100 bytes too %s as upstream_unparseable after three attempts',
        async (_label, delta) => {
          const file = sigma();
          const misSized: FetchStep = async (call) => {
            const answer = file.step(call);
            const bytes = new Uint8Array(await answer.arrayBuffer());
            const body = new Uint8Array(bytes.length + delta);
            body.set(bytes.subarray(0, Math.min(bytes.length, body.length)));
            return new Response(body, { status: answer.status, headers: answer.headers });
          };
          const h = harness([file.step, misSized]);
          const error = await caught(
            withBackoff(h.service.getBFile('A000203', h.ctx, { fromIndex: 99_990 })),
          );
          expect(error).toMatchObject({
            code: JsonRpcErrorCode.ServiceUnavailable,
            data: { reason: 'upstream_unparseable', retryAttempts: 3 },
          });
          expect(h.fetchCalls).toHaveLength(4);
          for (const call of h.fetchCalls.slice(1)) {
            expect(call.headers.get('range')).toBe('bytes=1044480-1214181');
            expect(call.headers.get('if-range')).toBe(SIGMA_ETAG);
          }
        },
      );
    });
  });

  describe('line grammar in time linear in the line length', () => {
    const SAMPLES = 3;
    /** Thread CPU ms one read may take at any size: far above linear cost, far below quadratic. */
    const BOUND_MS = 250;
    // The digit run carries the full 64× span; the other shapes stay under Bun's ~80k regex switch.
    const shapes: [string, (size: number) => string, number, number][] = [
      [
        'a digit run no second number follows',
        (size) => `1 ${'9'.repeat(size)} x\n`,
        5_000,
        320_000,
      ],
      [
        'a run of spaces and tabs after n',
        (size) => `1${' \t'.repeat(size / 2)}x\n`,
        1_000,
        64_000,
      ],
      [
        'trailing spaces before a stray character',
        (size) => `1 2${' '.repeat(size)}x\n`,
        1_000,
        64_000,
      ],
      [
        'leading spaces before a stray character',
        (size) => `${' '.repeat(size)}x\n`,
        1_000,
        64_000,
      ],
      [
        'one long line, then a line break',
        (size) => `${'§1 x'.repeat(size / 4)}\ny`,
        1_000,
        64_000,
      ],
      [
        'line breaks interleaved with blank space, between two stray characters',
        (size) => `x\n${'  \r\n'.repeat(size / 4)}x\n`,
        1_000,
        64_000,
      ],
      ['many short malformed lines', (size) => '1 x\n'.repeat(size / 4), 1_000, 64_000],
    ];

    it.each(shapes)('reads %s', async (_label, shape, from, to) => {
      const bodies = new Map<string, string>();
      const { fetch } = scriptedFetch(
        (call) => new Response(bodies.get(/\/(A\d+)\//.exec(call.url)?.[1] ?? ''), { status: 200 }),
      );
      const service = new OeisService({ fetch, pacer: immediatePacer() });
      const ctx = createMockContext();
      let id = 1;
      /** The fastest of SAMPLES first-page reads of one valid pair, then the shape at `size`. */
      const fastest = async (size: number) => {
        let best = Number.POSITIVE_INFINITY;
        for (let sample = 0; sample < SAMPLES; sample++) {
          const aNumber = `A${String(id++).padStart(6, '0')}`;
          bodies.set(aNumber, `0 0\n${shape(size)}`);
          let read: Awaited<ReturnType<OeisService['getBFile']>> | undefined;
          best = Math.min(
            best,
            await cpuMsAsync(async () => {
              read = await service.getBFile(aNumber, ctx);
            }),
          );
          expect(read).toMatchObject({ status: 'ok', terms: [{ n: 0, value: '0' }] });
          expect(read?.status === 'ok' && read.malformedLines).toBeGreaterThan(0);
        }
        return best;
      };

      const first = await fastest(from);
      expect(first).toBeLessThan(BOUND_MS);
      let last = first;
      for (let size = from * 2; size <= to; size *= 2) {
        last = await fastest(size);
        expect(last).toBeLessThan(BOUND_MS);
      }
      // Linear growth keeps the ratio near the 64× span; quadratic growth would put it near 4096.
      expect(last / first).toBeLessThan(256);
    });
  });

  it('parses a page in time linear in its size', async () => {
    /** Page 0 holds one pair, then a comment line runs past 1 MiB, so page 1 is mostly the tail. */
    const head = `0 0\n${'#'.repeat(1_048_576 + 100)}\n`;
    /** Half newlines, half one digit run that fails the pair pattern at its very end. */
    const tail = (bytes: number) => `1 1\n${'\n'.repeat(bytes / 2)}2 ${'9'.repeat(bytes / 2)} x`;
    const sizes = [16_000, 64_000, 256_000, 1_024_000];
    const SPAN = 64;
    const SAMPLES = 5;
    const files = sizes.map((bytes) => rangedFile({ body: head + tail(bytes), etag: '"t"' }));
    const aNumber = (size: number, sample: number) =>
      `A${String(1 + size * SAMPLES + sample).padStart(6, '0')}`;
    const { calls, fetch } = scriptedFetch((call) => {
      const id = Number(/\/A(\d+)\//.exec(call.url)?.[1]);
      const file = files[Math.floor((id - 1) / SAMPLES)];
      if (!file) throw new Error(`no file for ${call.url}`);
      return file.step(call);
    });
    const service = new OeisService({ fetch, pacer: immediatePacer() });
    const ctx = createMockContext();
    for (let size = 0; size < sizes.length; size++) {
      for (let sample = 0; sample < SAMPLES; sample++) {
        await service.getBFile(aNumber(size, sample), ctx);
      }
    }
    expect(calls).toHaveLength(sizes.length * SAMPLES);

    /** Thread CPU microseconds of each page read, per size; other processes' load stays out. */
    const spent = sizes.map((): number[] => []);
    for (let sample = 0; sample < SAMPLES; sample++) {
      for (let size = 0; size < sizes.length; size++) {
        const started = process.threadCpuUsage();
        const read = ok(await service.getBFile(aNumber(size, sample), ctx, { fromIndex: 1 }));
        const used = process.threadCpuUsage(started);
        spent[size]?.push(used.user + used.system);
        expect(read.terms).toEqual([{ n: 1, value: '1' }]);
      }
    }
    expect(calls).toHaveLength(2 * sizes.length * SAMPLES);

    const fastest = spent.map((samples) => Math.min(...samples));
    const smallest = fastest[0] ?? Number.NaN;
    const largest = fastest.at(-1) ?? Number.NaN;
    // Linear growth keeps the ratio at or under SPAN; quadratic growth would put it near SPAN².
    expect(largest / smallest).toBeLessThan(SPAN * 2);
    expect(largest).toBeLessThan(1_000_000);
  });
});

describe('queueing through a real pacer', () => {
  let pacer: Pacer;
  afterEach(() => pacer.dispose());

  it('sheds a call whose projected queue wait exceeds queueMaxWaitMs, with retryAfter, and does not retry it', async () => {
    pacer = createPacer({ name: 'oeis-test', minStartGapMs: 10_000, maxConcurrent: 1 });
    const { calls, fetch } = scriptedFetch(json());
    const service = new OeisService({ fetch, pacer, queueMaxWaitMs: 1_000 });
    const ctx = createMockContext();
    await service.getRecord('A000045', ctx);
    const error = await caught(service.getRecord('A000108', ctx));
    expect(error.code).toBe(JsonRpcErrorCode.RateLimited);
    expect(error.data).toMatchObject({ reason: 'pacer_shed', shedKind: 'wait_projected' });
    expect(error.data?.retryAfter).toBeDefined();
    expect(calls).toHaveLength(1);
  });

  it('sheds at enqueue when the deadline cannot absorb the wait, even with a generous queue cap', async () => {
    pacer = createPacer({ name: 'oeis-test', minStartGapMs: 10_000, maxConcurrent: 1 });
    const { calls, fetch } = scriptedFetch(json());
    const service = new OeisService({ fetch, pacer, queueMaxWaitMs: 60_000 });
    const ctx = createMockContext();
    await service.getRecord('A000045', ctx);
    const error = await caught(service.getRecord('A000108', ctx, { deadlineMs: 20_000 }));
    expect(error.data).toMatchObject({ reason: 'pacer_shed', shedKind: 'wait_projected' });
    expect(calls).toHaveLength(1);
  });

  it('serves a cache hit without entering the pacer', async () => {
    pacer = createPacer({ name: 'oeis-test', minStartGapMs: 10_000, maxConcurrent: 1 });
    const run = vi.spyOn(pacer, 'run');
    const service = new OeisService({
      fetch: scriptedFetch(json()).fetch,
      pacer,
      queueMaxWaitMs: 1_000,
    });
    const ctx = createMockContext();
    await service.getRecord('A000045', ctx);
    await service.getRecord('A000045', ctx);
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe('OeisService.dispose', () => {
  it('disposes the pacer', () => {
    const pacer = immediatePacer();
    new OeisService({ pacer }).dispose();
    expect(pacer.dispose).toHaveBeenCalledTimes(1);
  });
});

describe('process-wide service', () => {
  afterEach(() => disposeOeisService());

  it('throws a setup hint before initOeisService has run', () => {
    disposeOeisService();
    expect(() => getOeisService()).toThrow(/initOeisService/);
  });

  it('builds one service, sends a versioned User-Agent, and clears on dispose', async () => {
    const http = createFetchMock([
      { match: RECORD_URL, respond: () => new Response(recordBody(), { status: 200 }) },
    ]);
    http.install();
    try {
      initOeisService({ mcpServerVersion: '9.9.9' } as AppConfig);
      const service = getOeisService();
      expect(getOeisService()).toBe(service);
      await service.getRecord('A000045', createMockContext());
      expect(http.calls[0]?.request.headers.get('user-agent')).toBe(
        'oeis-mcp-server/9.9.9 (+https://github.com/cyanheads/oeis-mcp-server)',
      );
      disposeOeisService();
      expect(() => getOeisService()).toThrow(/not initialized/);
    } finally {
      http.restore();
    }
  });
});

describe('OeisService.readFile', () => {
  const MIB = 1_048_576;
  const FILE_LAST_MODIFIED = 'Mon, 07 Dec 2026 07:03:45 GMT';
  const FILE_LAST_MODIFIED_ISO = '2026-12-07T07:03:45.000Z';
  const FILE_ETAG = '"659d53d00f4dee0b1b63843d8bec02fb"';

  const mustParse = (raw: string) => {
    const parsed = parseOeisFileUrl(raw);
    if (!parsed.ok) throw new Error(`Expected valid OEIS file URL: ${raw}`);
    return parsed;
  };

  const PY_FILE = mustParse('https://oeis.org/A000105/a000105.py.txt');
  const HTML_FILE = mustParse('https://oeis.org/A000108/a000108.html');
  const LARGE_FILE = mustParse('https://oeis.org/A000040/a000040.txt');

  const okFile = (read: FileRead) => {
    expect(read.status).toBe('ok');
    if (read.status !== 'ok') throw new Error(`Expected ok, got ${read.status}`);
    return read;
  };

  interface RangedLinkedFile {
    bytes: Uint8Array;
    contentType?: string;
    etag?: string;
    lastModified?: string;
    omitAcceptRanges?: boolean;
  }

  /**
   * Simulates OEIS linked-file serving for both Go (Last-Modified only) and S3 (strong ETag +
   * Last-Modified) backends, including Range, If-Range (exact match on ETag or Last-Modified),
   * and If-Modified-Since -> 304.
   */
  function rangedLinkedFile(initial: RangedLinkedFile) {
    const state = { ...initial };
    const step: FetchStep = ({ headers }) => {
      const contentType = state.contentType ?? 'text/plain; charset=utf-8';
      const baseHeaders: Record<string, string> = {
        'content-type': contentType,
        ...(!state.omitAcceptRanges && { 'accept-ranges': 'bytes' }),
        ...(state.etag !== undefined && { etag: state.etag }),
        ...(state.lastModified !== undefined && { 'last-modified': state.lastModified }),
      };

      const ims = headers.get('if-modified-since');
      if (ims !== null && state.lastModified !== undefined && ims === state.lastModified) {
        return new Response(null, {
          status: 304,
          headers: { 'last-modified': state.lastModified },
        });
      }

      const rangeMatch = /^bytes=(\d+)-(\d*)$/.exec(headers.get('range') ?? '');
      const ifRange = headers.get('if-range');
      const ifRangeMatches =
        ifRange === null ||
        (state.etag !== undefined && ifRange === state.etag) ||
        (state.lastModified !== undefined && ifRange === state.lastModified);

      if (!rangeMatch || !ifRangeMatches || state.bytes.byteLength === 0) {
        return new Response(state.bytes, {
          status: 200,
          headers: { ...baseHeaders, 'content-length': String(state.bytes.byteLength) },
        });
      }

      const start = Number(rangeMatch[1]);
      if (start >= state.bytes.byteLength) {
        return new Response('Invalid range', {
          status: 416,
          headers: { 'content-type': 'text/plain' },
        });
      }
      const requestedEnd = rangeMatch[2] ? Number(rangeMatch[2]) : state.bytes.byteLength - 1;
      const end = Math.min(requestedEnd, state.bytes.byteLength - 1);
      return new Response(state.bytes.subarray(start, end + 1), {
        status: 206,
        headers: {
          ...baseHeaders,
          'content-length': String(end - start + 1),
          'content-range': `bytes ${start}-${end}/${state.bytes.byteLength}`,
        },
      });
    };
    return { state, step };
  }

  describe('basic reads, headers, and caching', () => {
    it('reads a Go-served text file (206, Last-Modified, no ETag), exposes ISO UTC modified, and caches for 7 d', async () => {
      const sample = '# A000105\ndef A000105(n):\n    return n\n';
      const bytes = new TextEncoder().encode(sample);
      const file = rangedLinkedFile({ bytes, lastModified: FILE_LAST_MODIFIED });
      const h = harness([file.step]);

      const read = okFile(await h.service.readFile(PY_FILE, h.ctx));
      expect(read).toEqual({
        status: 'ok',
        url: PY_FILE.url,
        aNumber: 'A000105',
        contentType: 'text/plain',
        sizeInBytes: bytes.byteLength,
        modified: FILE_LAST_MODIFIED_ISO,
        offset: 0,
        shownBytes: bytes.byteLength,
        text: sample,
      });
      expect(read).not.toHaveProperty('nextOffset');
      expect(h.fetchCalls).toHaveLength(1);
      const [call] = h.fetchCalls;
      expect(call?.url).toBe(PY_FILE.url);
      expect(call?.init.redirect).toBe('manual');
      expect(call?.headers.get('accept-encoding')).toBe('identity');
      expect(call?.headers.get('range')).toBe(`bytes=0-${MIB - 1}`);
      expect(call?.headers.get('user-agent')).toBe(USER_AGENT);

      h.clock.now += 7 * DAY - 1;
      const cached = okFile(await h.service.readFile(PY_FILE, h.ctx));
      expect(cached.text).toBe(sample);
      expect(h.fetchCalls).toHaveLength(1);
    });

    it('omits modified when Last-Modified is absent or unparseable, and sends no If-Modified-Since', async () => {
      const bytes = new TextEncoder().encode('hello\n');
      const h = harness([
        res(bytes, {
          status: 200,
          headers: { 'content-type': 'text/plain', 'last-modified': 'not-a-valid-date' },
        }),
        res(bytes, { status: 200, headers: { 'content-type': 'text/plain' } }),
      ]);
      const first = okFile(await h.service.readFile(PY_FILE, h.ctx));
      expect(first).not.toHaveProperty('modified');
      expect(first).not.toHaveProperty('sizeInBytes');

      h.clock.now += 7 * DAY;
      const second = okFile(await h.service.readFile(PY_FILE, h.ctx));
      expect(second).not.toHaveProperty('modified');
      expect(h.fetchCalls).toHaveLength(2);
      expect(h.fetchCalls[1]?.headers.has('if-modified-since')).toBe(false);
    });
  });

  describe('404, Content-Type filtering, HTML interstitials, and binary sniff', () => {
    it('classifies 404 as not_found even when body is text/html, and caches it for 1 h', async () => {
      const h = harness([
        res(htmlMaintenanceBody, {
          status: 404,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
        res('now exists\n', { status: 200, headers: { 'content-type': 'text/plain' } }),
      ]);
      await expect(h.service.readFile(PY_FILE, h.ctx)).resolves.toEqual({ status: 'not_found' });
      expect(h.fetchCalls).toHaveLength(1);

      h.clock.now += HOUR - 1;
      await expect(h.service.readFile(PY_FILE, h.ctx)).resolves.toEqual({ status: 'not_found' });
      expect(h.fetchCalls).toHaveLength(1);

      h.clock.now += 1;
      const after = okFile(await h.service.readFile(PY_FILE, h.ctx));
      expect(after.text).toBe('now exists\n');
      expect(h.fetchCalls).toHaveLength(2);
    });

    it.each([
      ['application/pdf', 'application/pdf'],
      ['image/png', 'image/png'],
      ['image/gif; charset=binary', 'image/gif'],
      ['application/octet-stream', 'application/octet-stream'],
      ['application/gzip', 'application/gzip'],
      ['application/x-7z-compressed', 'application/x-7z-compressed'],
      ['missing Content-Type', undefined],
    ])(
      'rejects disallowed media type (%s) unread by cancelling the body stream, and caches not_text for 7 d',
      async (_label, header) => {
        const pulled = { count: 0, cancelled: false };
        const step: FetchStep = () => {
          const stream = new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                pulled.count++;
                controller.enqueue(new Uint8Array(65_536));
              },
              cancel() {
                pulled.cancelled = true;
              },
            },
            { highWaterMark: 0 },
          );
          return new Response(stream, {
            status: 206,
            headers: {
              ...(header !== undefined && { 'content-type': header }),
              'content-range': 'bytes 0-65535/65536',
            },
          });
        };
        const h = harness([step]);
        const expectedType =
          header === undefined ? 'unknown' : (header.split(';')[0]?.trim().toLowerCase() ?? '');
        await expect(h.service.readFile(PY_FILE, h.ctx)).resolves.toEqual({
          status: 'not_text',
          contentType: expectedType,
        });
        expect(pulled.cancelled).toBe(true);
        expect(pulled.count).toBe(0);

        h.clock.now += 7 * DAY - 1;
        await expect(h.service.readFile(PY_FILE, h.ctx)).resolves.toEqual({
          status: 'not_text',
          contentType: expectedType,
        });
        expect(h.fetchCalls).toHaveLength(1);
      },
    );

    it.each([
      'text/plain; charset=utf-8',
      'text/csv',
      'text/x-python',
      'application/json; charset=utf-8',
      'application/xml',
      'application/javascript',
      'application/ecmascript',
      'application/x-javascript',
      'application/x-sh',
      'application/x-tex',
      'application/x-latex',
      'application/x-perl',
      'application/toml',
      'application/yaml',
      'application/x-yaml',
      'application/ld+json',
      'application/atom+xml',
      'application/xhtml+xml',
    ])('allows media type %s on a non-HTML path', async (header) => {
      const h = harness([res('ok\n', { status: 200, headers: { 'content-type': header } })]);
      const read = okFile(await h.service.readFile(PY_FILE, h.ctx));
      expect(read.contentType).toBe(header.split(';')[0]?.trim().toLowerCase());
      expect(read.text).toBe('ok\n');
    });

    it('allows text/html on an HTML path (.html/.htm/.xhtml/.shtml)', async () => {
      const body = '<html><body>A000108</body></html>\n';
      const h = harness([
        res(body, {
          status: 206,
          headers: {
            'content-type': 'text/html; charset=utf-8',
            'content-range': `bytes 0-${body.length - 1}/${body.length}`,
            'last-modified': FILE_LAST_MODIFIED,
          },
        }),
      ]);
      const read = okFile(await h.service.readFile(HTML_FILE, h.ctx));
      expect(read).toMatchObject({
        status: 'ok',
        aNumber: 'A000108',
        contentType: 'text/html',
        text: body,
      });
    });

    it('fails text/html on a non-HTML path as retryable upstream_unparseable (uncached, unread)', async () => {
      vi.useFakeTimers();
      try {
        let cancels = 0;
        const htmlStep: FetchStep = () =>
          new Response(
            new ReadableStream<Uint8Array>({
              pull(controller) {
                controller.enqueue(new TextEncoder().encode(htmlMaintenanceBody));
                controller.close();
              },
              cancel() {
                cancels++;
              },
            }),
            { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
          );
        const h = harness([htmlStep]);
        const error = await caught(withBackoff(h.service.readFile(PY_FILE, h.ctx)));
        expect(error).toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: { reason: 'upstream_unparseable', retryAttempts: 3 },
        });
        expect(h.fetchCalls).toHaveLength(3);
        expect(cancels).toBe(3);

        // Uncached: a subsequent healthy response succeeds immediately.
        const recovered = harness([
          htmlStep,
          htmlStep,
          res('fixed\n', { status: 200, headers: { 'content-type': 'text/plain' } }),
        ]);
        const read = okFile(await withBackoff(recovered.service.readFile(PY_FILE, recovered.ctx)));
        expect(read.text).toBe('fixed\n');
      } finally {
        vi.useRealTimers();
      }
    });

    it('rejects a NUL byte inside the first 8,192 bytes as not_text (cached 7 d), but accepts NUL at byte 8,192', async () => {
      const nulInside = new Uint8Array(9_000).fill(0x61);
      nulInside[8_191] = 0x00;
      const h1 = harness([
        res(nulInside, { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } }),
      ]);
      await expect(h1.service.readFile(PY_FILE, h1.ctx)).resolves.toEqual({
        status: 'not_text',
        contentType: 'text/plain',
        binary: true,
      });
      h1.clock.now += 7 * DAY - 1;
      await expect(h1.service.readFile(PY_FILE, h1.ctx)).resolves.toEqual({
        status: 'not_text',
        contentType: 'text/plain',
        binary: true,
      });
      expect(h1.fetchCalls).toHaveLength(1);

      const nulAfter = new Uint8Array(9_000).fill(0x61);
      nulAfter[8_192] = 0x00;
      const h2 = harness([
        res(nulAfter, { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } }),
      ]);
      const ok = okFile(await h2.service.readFile(PY_FILE, h2.ctx));
      expect(ok.shownBytes).toBe(9_000);
    });
  });

  describe('raw-byte LRU charging', () => {
    it('charges raw bytes plus small overhead (~1 MiB, never ~32 MiB JSON expansion)', () => {
      const charge = fileChunkCharge(MIB, 80);
      expect(charge).toBeGreaterThan(MIB);
      expect(charge).toBeLessThan(MIB + 1_024);
    });

    it('keeps five distinct 1 MiB files resident in the 64 MiB cache, and evicts past 64 MiB', async () => {
      const chunk = new Uint8Array(MIB).fill(0x61);
      const bodies = new Map<string, Uint8Array>();
      const h = harness([
        (call) => {
          const parsed = new URL(call.url);
          if (parsed.origin !== 'https://oeis.org') throw new Error(`unexpected ${call.url}`);
          const bytes = bodies.get(parsed.pathname);
          if (!bytes) return new Response('missing', { status: 404 });
          return new Response(bytes, {
            status: 206,
            headers: {
              'content-type': 'text/plain',
              'content-range': `bytes 0-${bytes.byteLength - 1}/${bytes.byteLength}`,
            },
          });
        },
      ]);

      // 5 distinct 1 MiB files (~5 MiB raw; would be ~162 MiB under JSON heapCharge and evict #1).
      const five = Array.from({ length: 5 }, (_, i) =>
        mustParse(`https://oeis.org/A000105/chunk_${i}.txt`),
      );
      for (const target of five) {
        bodies.set(new URL(target.url).pathname, chunk);
        await h.service.readFile(target, h.ctx, { limit: 16 });
      }
      expect(h.fetchCalls).toHaveLength(5);
      for (const target of five) {
        await h.service.readFile(target, h.ctx, { limit: 16 });
      }
      expect(h.fetchCalls).toHaveLength(5);

      // Filling past 64 MiB (64 more 1 MiB files) evicts the earliest entry.
      for (let i = 5; i < 69; i++) {
        const target = mustParse(`https://oeis.org/A000105/chunk_${i}.txt`);
        bodies.set(new URL(target.url).pathname, chunk);
        await h.service.readFile(target, h.ctx, { limit: 16 });
      }
      expect(h.fetchCalls).toHaveLength(69);
      await h.service.readFile(five[0]!, h.ctx, { limit: 16 });
      expect(h.fetchCalls).toHaveLength(70);
    });
  });

  describe('multi-part files (>1 MiB), If-Range, and firstMibOnly', () => {
    function makeLargeAscii(totalBytes: number): Uint8Array {
      const buf = new Uint8Array(totalBytes);
      // 64-byte lines with deterministic byte content and trailing LF.
      const lineLen = 64;
      for (let pos = 0; pos < totalBytes; pos += lineLen) {
        const line = `${String(pos).padStart(10, '0')}:${'x'.repeat(lineLen - 12)}\n`;
        const encoded = new TextEncoder().encode(line);
        const take = Math.min(encoded.byteLength, totalBytes - pos);
        buf.set(encoded.subarray(0, take), pos);
      }
      return buf;
    }

    it('reads across part 0 and part 1 using strong ETag If-Range and caches part 1', async () => {
      const total = MIB + 250_000;
      const bytes = makeLargeAscii(total);
      const file = rangedLinkedFile({ bytes, etag: FILE_ETAG, lastModified: FILE_LAST_MODIFIED });
      const h = harness([file.step]);

      // Cross the 1 MiB boundary in one call (part 0 + part 1).
      const cross = okFile(
        await h.service.readFile(LARGE_FILE, h.ctx, { offset: MIB - 128, limit: 256 }),
      );
      expect(cross.offset).toBe(MIB - 128);
      expect(cross.shownBytes).toBe(256);
      expect(cross.nextOffset).toBe(MIB + 128);
      expect(cross.sizeInBytes).toBe(total);
      expect(cross.text).toBe(new TextDecoder().decode(bytes.subarray(MIB - 128, MIB + 128)));
      expect(h.fetchCalls).toHaveLength(2);
      expect(h.fetchCalls[0]?.headers.get('range')).toBe(`bytes=0-${MIB - 1}`);
      expect(h.fetchCalls[1]?.headers.get('range')).toBe(`bytes=${MIB}-${total - 1}`);
      expect(h.fetchCalls[1]?.headers.get('if-range')).toBe(FILE_ETAG);

      // Reading deeper inside part 1 hits cache (0 new requests).
      const tail = okFile(
        await h.service.readFile(LARGE_FILE, h.ctx, { offset: total - 64, limit: 200 }),
      );
      expect(tail.shownBytes).toBe(64);
      expect(tail).not.toHaveProperty('nextOffset');
      expect(tail.text).toBe(new TextDecoder().decode(bytes.subarray(total - 64, total)));
      expect(h.fetchCalls).toHaveLength(2);
    });

    it('pages >1 MiB files with Last-Modified-only If-Range when ETag is absent or weak', async () => {
      const total = MIB + 10_000;
      const bytes = makeLargeAscii(total);
      for (const etag of [undefined, `W/${FILE_ETAG}`]) {
        const file = rangedLinkedFile({
          bytes,
          ...(etag !== undefined && { etag }),
          lastModified: FILE_LAST_MODIFIED,
        });
        const h = harness([file.step]);
        const read = okFile(
          await h.service.readFile(LARGE_FILE, h.ctx, { offset: MIB + 64, limit: 128 }),
        );
        expect(read.shownBytes).toBe(128);
        expect(read.text).toBe(new TextDecoder().decode(bytes.subarray(MIB + 64, MIB + 192)));
        expect(h.fetchCalls).toHaveLength(2);
        expect(h.fetchCalls[1]?.headers.get('if-range')).toBe(FILE_LAST_MODIFIED);
      }
    });

    it('restarts cleanly from the new version on a 200 file change during required startPart', async () => {
      const v1 = makeLargeAscii(MIB + 5_000);
      const v2 = new Uint8Array(MIB + 6_000).fill(0x5a);
      v2[MIB + 127] = 0x0a;
      const v2Etag = '"v2-etag"';
      const file = rangedLinkedFile({
        bytes: v1,
        etag: FILE_ETAG,
        lastModified: FILE_LAST_MODIFIED,
      });
      const h = harness([
        file.step,
        (call) => {
          file.state.bytes = v2;
          file.state.etag = v2Etag;
          return file.step(call);
        },
        file.step,
      ]);

      await h.service.readFile(LARGE_FILE, h.ctx, { offset: 0, limit: 64 });
      const read = okFile(await h.service.readFile(LARGE_FILE, h.ctx, { offset: MIB, limit: 256 }));
      expect(read.sizeInBytes).toBe(v2.byteLength);
      expect(read.shownBytes).toBe(128);
      expect(read.text).toBe(`${'Z'.repeat(127)}\n`);
      expect(h.fetchCalls.map((call) => call.headers.get('if-range'))).toEqual([
        null,
        FILE_ETAG,
        v2Etag,
      ]);
    });

    it('handles a 200 file change that shrinks the file past offset without a second request', async () => {
      const v1 = makeLargeAscii(MIB + 5_000);
      const small = new TextEncoder().encode('shrunk\n');
      const file = rangedLinkedFile({
        bytes: v1,
        etag: FILE_ETAG,
        lastModified: FILE_LAST_MODIFIED,
      });
      const h = harness([
        file.step,
        (call) => {
          file.state.bytes = small;
          file.state.etag = '"shrunk"';
          return file.step(call);
        },
      ]);
      await h.service.readFile(LARGE_FILE, h.ctx, { offset: 0, limit: 64 });
      const read = okFile(await h.service.readFile(LARGE_FILE, h.ctx, { offset: MIB, limit: 64 }));
      expect(read).toMatchObject({
        status: 'ok',
        sizeInBytes: small.byteLength,
        offset: MIB,
        shownBytes: 0,
        pastEnd: true,
        text: '',
      });
      expect(read).not.toHaveProperty('nextOffset');
      expect(h.fetchCalls).toHaveLength(2);
    });

    it('rejects a 206 part mismatch (range, ETag, or Last-Modified) without retrying and drops the head', async () => {
      const total = MIB + 10_000;
      const bytes = makeLargeAscii(total);
      const cases: [string, RangedLinkedFile, (headers: Headers) => void][] = [
        [
          'wrong Content-Range',
          { bytes, etag: FILE_ETAG },
          (headers) => headers.set('content-range', `bytes ${MIB}-${total - 2}/${total}`),
        ],
        [
          'mismatched ETag',
          { bytes, etag: FILE_ETAG },
          (headers) => headers.set('etag', '"different-etag"'),
        ],
        [
          'mismatched Last-Modified',
          { bytes, lastModified: FILE_LAST_MODIFIED },
          (headers) => headers.set('last-modified', 'Tue, 08 Dec 2026 00:00:00 GMT'),
        ],
      ];

      for (const [_label, cfg, mutate] of cases) {
        const file = rangedLinkedFile(cfg);
        const badPart: FetchStep = async (call) => {
          const answer = await file.step(call);
          const headers = new Headers(answer.headers);
          mutate(headers);
          return new Response(answer.body, { status: answer.status, headers });
        };
        const h = harness([file.step, badPart, file.step]);
        const error = await caught(
          h.service.readFile(LARGE_FILE, h.ctx, { offset: MIB, limit: 64 }),
        );
        expect(error).toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: { reason: 'upstream_unparseable', retryable: false },
        });
        expect(h.fetchCalls).toHaveLength(2);

        // Next call must re-read part 0 because the bad head was dropped.
        const recovered = okFile(
          await h.service.readFile(LARGE_FILE, h.ctx, { offset: MIB, limit: 64 }),
        );
        expect(recovered.shownBytes).toBe(64);
        expect(h.fetchCalls.map((call) => call.headers.get('range'))).toEqual([
          `bytes=0-${MIB - 1}`,
          `bytes=${MIB}-${total - 1}`,
          `bytes=0-${MIB - 1}`,
          `bytes=${MIB}-${total - 1}`,
        ]);
      }
    });

    it.each([
      [
        '200 without Accept-Ranges',
        (bytes: Uint8Array) =>
          res(bytes, {
            status: 200,
            headers: {
              'content-type': 'text/plain',
              'content-length': String(bytes.byteLength),
              etag: FILE_ETAG,
            },
          }),
      ],
      [
        '206 with neither strong ETag nor Last-Modified',
        (bytes: Uint8Array) =>
          res(bytes.subarray(0, MIB), {
            status: 206,
            headers: {
              'content-type': 'text/plain',
              'content-range': `bytes 0-${MIB - 1}/${bytes.byteLength}`,
              etag: `W/${FILE_ETAG}`,
            },
          }),
      ],
    ])('falls back to firstMibOnly on >1 MiB file served as %s', async (_label, makeStep) => {
      const bytes = makeLargeAscii(MIB + 10_000);
      const h = harness([makeStep(bytes)]);

      const first = okFile(await h.service.readFile(LARGE_FILE, h.ctx, { offset: 0, limit: 128 }));
      expect(first.firstMibOnly).toBe(true);
      expect(first.shownBytes).toBe(128);
      expect(first.nextOffset).toBe(128);

      const atCap = okFile(
        await h.service.readFile(LARGE_FILE, h.ctx, { offset: MIB - 64, limit: 256 }),
      );
      expect(atCap.firstMibOnly).toBe(true);
      expect(atCap.shownBytes).toBe(64);
      expect(atCap).not.toHaveProperty('nextOffset');

      const pastCap = okFile(
        await h.service.readFile(LARGE_FILE, h.ctx, { offset: MIB, limit: 128 }),
      );
      expect(pastCap).toMatchObject({
        status: 'ok',
        firstMibOnly: true,
        offset: MIB,
        shownBytes: 0,
        text: '',
      });
      expect(pastCap).not.toHaveProperty('nextOffset');
      expect(pastCap).not.toHaveProperty('pastEnd');

      const pastEof = okFile(
        await h.service.readFile(LARGE_FILE, h.ctx, { offset: bytes.byteLength, limit: 128 }),
      );
      expect(pastEof).toMatchObject({
        status: 'ok',
        firstMibOnly: true,
        pastEnd: true,
        shownBytes: 0,
        text: '',
      });
      expect(h.fetchCalls).toHaveLength(1);
    });
  });

  describe('optional startPart + 1 degradation vs caller abort', () => {
    const bytes = (() => {
      const buf = new Uint8Array(MIB + 4_096).fill(0x61);
      buf[MIB - 1] = 0x0a;
      return buf;
    })();

    it('keeps startPart slice with nextOffset and nextPartUnavailable on transient 503', async () => {
      vi.useFakeTimers();
      try {
        const file = rangedLinkedFile({ bytes, etag: FILE_ETAG });
        const h = harness([file.step, res('busy', { status: 503 })]);
        const read = okFile(
          await withBackoff(
            h.service.readFile(LARGE_FILE, h.ctx, { offset: MIB - 100, limit: 200 }),
          ),
        );
        expect(read).toMatchObject({
          status: 'ok',
          offset: MIB - 100,
          shownBytes: 100,
          nextOffset: MIB,
          nextPartUnavailable: true,
        });
        expect(read.text).toBe(`${'a'.repeat(99)}\n`);
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps startPart snapshot on 200 file change during optional startPart + 1 and caches new head', async () => {
      const file = rangedLinkedFile({ bytes, etag: FILE_ETAG });
      const replacement = new TextEncoder().encode('replaced\n');
      const h = harness([
        file.step,
        (call) => {
          file.state.bytes = replacement;
          file.state.etag = '"v2"';
          return file.step(call);
        },
      ]);
      const read = okFile(
        await h.service.readFile(LARGE_FILE, h.ctx, { offset: MIB - 100, limit: 200 }),
      );
      expect(read).toMatchObject({
        status: 'ok',
        offset: MIB - 100,
        shownBytes: 100,
        nextOffset: MIB,
        nextPartUnavailable: true,
      });
      // Replacement is already cached for the next call.
      const next = okFile(await h.service.readFile(LARGE_FILE, h.ctx, { offset: 0, limit: 64 }));
      expect(next.text).toBe('replaced\n');
      expect(h.fetchCalls).toHaveLength(2);
    });

    it('rethrows caller abort during optional startPart + 1 instead of degrading', async () => {
      const file = rangedLinkedFile({ bytes, etag: FILE_ETAG });
      const partStarted = Promise.withResolvers<void>();
      const h = harness([
        file.step,
        (call) => {
          partStarted.resolve();
          return hang(call.init.signal);
        },
      ]);
      const controller = new AbortController();
      const pending = h.service
        .readFile(LARGE_FILE, createMockContext({ signal: controller.signal }), {
          offset: MIB - 100,
          limit: 200,
        })
        .then(
          () => ({ error: undefined }),
          (error: unknown) => ({ error }),
        );
      await partStarted.promise;
      const reason = new Error('caller cancelled');
      controller.abort(reason);
      const { error } = await pending;
      expect(error).toBe(reason);
      expect(error).not.toBeInstanceOf(McpError);
    });
  });

  describe('If-Modified-Since revalidation and record/search invalidation', () => {
    it('revalidates stale head with If-Modified-Since -> 304 and refreshes both head and cached later-part TTLs', async () => {
      const total = MIB + 1_024;
      const bytes = new Uint8Array(total).fill(0x62);
      const file = rangedLinkedFile({ bytes, etag: FILE_ETAG, lastModified: FILE_LAST_MODIFIED });
      const h = harness([file.step]);

      // Fetch part 0 at t=0, part 1 at t=1 day.
      await h.service.readFile(LARGE_FILE, h.ctx, { offset: 0, limit: 64 });
      h.clock.now += DAY;
      await h.service.readFile(LARGE_FILE, h.ctx, { offset: MIB, limit: 64 });
      expect(h.fetchCalls).toHaveLength(2);

      // At t=7 days: part 0 is stale; revalidating returns 304 and refreshes part 1 TTL to t+14d.
      h.clock.now += 6 * DAY;
      const revalidated = okFile(
        await h.service.readFile(LARGE_FILE, h.ctx, { offset: 0, limit: 64 }),
      );
      expect(revalidated.shownBytes).toBe(64);
      expect(h.fetchCalls).toHaveLength(3);
      expect(h.fetchCalls[2]?.headers.get('if-modified-since')).toBe(FILE_LAST_MODIFIED);

      // At t=10 days (past part 1's original t=8d expiry, inside refreshed t=14d): 0 requests!
      h.clock.now += 3 * DAY;
      const part1StillFresh = okFile(
        await h.service.readFile(LARGE_FILE, h.ctx, { offset: MIB, limit: 64 }),
      );
      expect(part1StillFresh.shownBytes).toBe(64);
      expect(h.fetchCalls).toHaveLength(3);
    });

    it('fails an uncached 304 as upstream_unparseable', async () => {
      vi.useFakeTimers();
      try {
        const h = harness([res(null, { status: 304 })]);
        const error = await caught(withBackoff(h.service.readFile(PY_FILE, h.ctx)));
        expect(error).toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: { reason: 'upstream_unparseable' },
        });
        expect(h.fetchCalls).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('trims a split trailing UTF-8 sequence at the 1 MiB boundary under firstMibOnly', async () => {
      const prefix = new Uint8Array(MIB - 2).fill(0x61); // 'a'
      const emoji = new TextEncoder().encode('😀'); // 4 bytes: straddles 1 MiB cut (2 bytes in, 2 past)
      const body = new Uint8Array(MIB + 2);
      body.set(prefix, 0);
      body.set(emoji, MIB - 2);
      const h = harness([
        res(body, {
          status: 200,
          headers: { 'content-type': 'text/plain; charset=utf-8' },
        }),
      ]);
      const read = okFile(
        await h.service.readFile(LARGE_FILE, h.ctx, { offset: MIB - 10, limit: 100 }),
      );
      expect(read.firstMibOnly).toBe(true);
      expect(read.nextOffset).toBeUndefined();
      expect(read.text).toBe('aaaaaaaa');
      expect(read.shownBytes).toBe(8);
      expect(read.text).not.toContain('\uFFFD');
    });

    it('expires cached files for an A-number on fresh getRecord (200/304) and fresh search when modified > fetchedAt, never on cache hits or older modified', async () => {
      const v1 = new TextEncoder().encode('version 1\n');
      const v2 = new TextEncoder().encode('version 2\n');
      const a105File = rangedLinkedFile({ bytes: v1, lastModified: FILE_LAST_MODIFIED });
      const a108File = rangedLinkedFile({
        bytes: new TextEncoder().encode('<html>other</html>\n'),
        contentType: 'text/html; charset=utf-8',
        lastModified: FILE_LAST_MODIFIED,
      });

      const a105Record = (time: string) => recordWith({ number: 105, name: 'Polyominoes', time });
      let recordTime = '2026-12-28T00:00:00Z';
      let searchRecordTime = 'Dec 28 2026 00:00:00';

      const h = harness([
        (call) => {
          const parsed = new URL(call.url);
          if (parsed.origin !== 'https://oeis.org') throw new Error(`unexpected ${call.url}`);
          if (parsed.pathname === '/A000105/a000105.py.txt') return a105File.step(call);
          if (parsed.pathname === '/A000108/a000108.html') return a108File.step(call);
          if (parsed.pathname === '/A000105' && parsed.search === '?fmt=json') {
            return new Response(recordBody(a105Record(recordTime)), {
              status: 200,
              headers: {
                'content-type': 'application/json',
                'last-modified': 'Mon, 28 Dec 2026 00:00:00 GMT',
              },
            });
          }
          if (parsed.pathname === '/search') {
            const page = searchPageText({
              query: 'id:A000105',
              status: 'Showing 1-1 of 1',
              records: [
                capturedSearchRecords.A000045.replaceAll('A000045', 'A000105').replaceAll(
                  'Sep 23 2026 16:08:09',
                  searchRecordTime,
                ),
              ],
            });
            return new Response(page, { status: 200 });
          }
          throw new Error(`unhandled ${call.url}`);
        },
      ]);

      // Start clock at 2026-12-27T00:00:00Z.
      h.clock.now = Date.parse('2026-12-27T00:00:00Z');
      expect(okFile(await h.service.readFile(PY_FILE, h.ctx)).text).toBe('version 1\n');
      expect(okFile(await h.service.readFile(HTML_FILE, h.ctx)).text).toBe('<html>other</html>\n');
      expect(h.fetchCalls).toHaveLength(2);

      // Fresh record with OLDER modified (<= fetchedAt) marks nothing.
      recordTime = '2026-12-26T12:00:00Z';
      await h.service.getRecord('A000105', h.ctx);
      expect(okFile(await h.service.readFile(PY_FILE, h.ctx)).text).toBe('version 1\n');
      expect(h.fetchCalls).toHaveLength(3);

      // Advance 25 h so record re-fetches, now with modified > fetchedAt (2026-12-28T12:00:00Z).
      h.clock.now = Date.parse('2026-12-28T01:00:00Z');
      recordTime = '2026-12-28T12:00:00Z';
      a105File.state.bytes = v2;
      a105File.state.lastModified = 'Mon, 28 Dec 2026 12:00:00 GMT';
      await h.service.getRecord('A000105', h.ctx);
      expect(h.fetchCalls).toHaveLength(4);

      // A000108's file was NOT expired (different A-number).
      await h.service.readFile(HTML_FILE, h.ctx);
      expect(h.fetchCalls).toHaveLength(4);

      // A000105's file WAS expired: revalidates with If-Modified-Since and returns v2.
      const updated = okFile(await h.service.readFile(PY_FILE, h.ctx));
      expect(updated.text).toBe('version 2\n');
      expect(h.fetchCalls).toHaveLength(5);
      expect(h.fetchCalls[4]?.headers.get('if-modified-since')).toBe(FILE_LAST_MODIFIED);

      // Advance past recordTime so cached record hit must NOT expire the freshly fetched file.
      h.clock.now = Date.parse('2026-12-28T13:00:00Z');
      await h.service.getRecord('A000105', h.ctx); // cache hit
      await h.service.readFile(PY_FILE, h.ctx);
      expect(h.fetchCalls).toHaveLength(5);

      // Fresh search row with newer modified (Dec 29 2026) expires A000105's file at 0 search-time file calls.
      searchRecordTime = 'Dec 29 2026 10:00:00';
      await h.service.search({ q: 'id:A000105', sort: 'relevance', start: 0 }, h.ctx);
      expect(h.fetchCalls).toHaveLength(6);

      // Revalidation answers 304 (file unchanged), refreshing fetchedAt within the 1h search TTL
      // while the cached search row's modified (Dec 29) still exceeds fetchedAt (Dec 28 13:30Z).
      h.clock.now = Date.parse('2026-12-28T13:30:00Z');
      const revalidated = okFile(await h.service.readFile(PY_FILE, h.ctx));
      expect(revalidated.text).toBe('version 2\n');
      expect(h.fetchCalls).toHaveLength(7);
      expect(h.fetchCalls[6]?.headers.get('if-modified-since')).toBe(
        'Mon, 28 Dec 2026 12:00:00 GMT',
      );

      // Cache-hit search (still within 1h) does NOT re-expire the file even though row.modified > fetchedAt.
      await h.service.search({ q: 'id:A000105', sort: 'relevance', start: 0 }, h.ctx);
      await h.service.readFile(PY_FILE, h.ctx);
      expect(h.fetchCalls).toHaveLength(7);
    });

    it('expires cached not_found and ok files when a revalidated getRecord (304) carries modified > fetchedAt', async () => {
      const missingTarget = mustParse('https://oeis.org/A000105/new_file.txt');
      let fileExists = false;
      let recordCalls = 0;

      const h = harness([
        (call) => {
          const parsed = new URL(call.url);
          if (parsed.origin !== 'https://oeis.org') throw new Error(`unexpected ${call.url}`);
          if (parsed.pathname === '/A000105' && parsed.search === '?fmt=json') {
            recordCalls++;
            if (recordCalls === 1) {
              return new Response(
                recordBody(
                  recordWith({ number: 105, name: 'Polyominoes', time: '2026-12-28T12:00:00Z' }),
                ),
                {
                  status: 200,
                  headers: {
                    'content-type': 'application/json',
                    'last-modified': 'Mon, 28 Dec 2026 12:00:00 GMT',
                  },
                },
              );
            }
            return new Response(null, { status: 304 });
          }
          if (parsed.pathname === '/A000105/new_file.txt') {
            if (!fileExists) {
              return new Response('<html>not found</html>', {
                status: 404,
                headers: { 'content-type': 'text/html' },
              });
            }
            return new Response('added!\n', {
              status: 200,
              headers: { 'content-type': 'text/plain', 'content-length': '7' },
            });
          }
          throw new Error(`unhandled ${call.url}`);
        },
      ]);

      // Fetch record at t = Dec 27 (record.modified is Dec 28 12:00Z); cache file 404 at Dec 28 00:00Z.
      h.clock.now = Date.parse('2026-12-27T00:00:00Z');
      await h.service.getRecord('A000105', h.ctx);
      h.clock.now = Date.parse('2026-12-28T00:00:00Z');
      await expect(h.service.readFile(missingTarget, h.ctx)).resolves.toEqual({
        status: 'not_found',
      });
      expect(h.fetchCalls).toHaveLength(2);

      // Record expires after 24h; revalidation answers 304 with modified (Dec 28 12:00Z) > fetchedAt (Dec 28 00:00Z).
      fileExists = true;
      h.clock.now = Date.parse('2026-12-28T00:30:00Z');
      await h.service.getRecord('A000105', h.ctx);
      expect(h.fetchCalls).toHaveLength(3);
      expect(h.fetchCalls[2]?.headers.get('if-modified-since')).toBe(
        'Mon, 28 Dec 2026 12:00:00 GMT',
      );

      // The cached 404 (still within its 1h TTL) was expired and now fetches the new file without If-Modified-Since.
      const read = okFile(await h.service.readFile(missingTarget, h.ctx));
      expect(read.text).toBe('added!\n');
      expect(h.fetchCalls).toHaveLength(4);
      expect(h.fetchCalls[3]?.headers.has('if-modified-since')).toBe(false);
    });
  });

  describe('byte slicing, LF snapping, UTF-8 boundaries, 0-byte, and pastEnd', () => {
    it('snaps non-EOF slices to the last LF (preserving CRLF) and omits nextOffset at EOF', async () => {
      const content = 'line1\r\nline2\nline3\n';
      const bytes = new TextEncoder().encode(content);
      const h = harness([
        res(bytes, {
          status: 200,
          headers: { 'content-type': 'text/plain', 'content-length': String(bytes.byteLength) },
        }),
      ]);

      const first = okFile(await h.service.readFile(PY_FILE, h.ctx, { offset: 0, limit: 10 }));
      expect(first.text).toBe('line1\r\n');
      expect(first.shownBytes).toBe(7);
      expect(first.nextOffset).toBe(7);

      const second = okFile(
        await h.service.readFile(PY_FILE, h.ctx, { offset: first.nextOffset, limit: 10 }),
      );
      expect(second.text).toBe('line2\n');
      expect(second.shownBytes).toBe(6);
      expect(second.nextOffset).toBe(13);

      const third = okFile(
        await h.service.readFile(PY_FILE, h.ctx, { offset: second.nextOffset, limit: 10 }),
      );
      expect(third.text).toBe('line3\n');
      expect(third.shownBytes).toBe(6);
      expect(third).not.toHaveProperty('nextOffset');
    });

    it('backs off 1–3 bytes at 2-, 3-, and 4-byte UTF-8 boundaries when no LF fits, walking losslessly', async () => {
      // 'a' (1) + 'é' (2) + '€' (3) + '😀' (4) + 'z' (1) = 11 bytes, no LF.
      const text = 'aé€😀z';
      const bytes = new TextEncoder().encode(text);
      expect(bytes.byteLength).toBe(11);
      const h = harness([
        res(bytes, {
          status: 200,
          headers: { 'content-type': 'text/plain', 'content-length': String(bytes.byteLength) },
        }),
      ]);

      // Cut mid 2-byte 'é' (limit=2 -> backs off 1 to 'a').
      const cut2 = okFile(await h.service.readFile(PY_FILE, h.ctx, { offset: 0, limit: 2 }));
      expect(cut2).toMatchObject({ text: 'a', shownBytes: 1, nextOffset: 1 });

      // Cut mid 3-byte '€' (offset=1, limit=4 -> 'é' (2) + 2 bytes of '€' -> backs off 2 to 'é').
      const cut3 = okFile(await h.service.readFile(PY_FILE, h.ctx, { offset: 1, limit: 4 }));
      expect(cut3).toMatchObject({ text: 'é', shownBytes: 2, nextOffset: 3 });

      // Cut mid 4-byte '😀' after 3 bytes (offset=3, limit=6 -> '€' (3) + 3 bytes of '😀' -> backs off 3 to '€').
      const cut4 = okFile(await h.service.readFile(PY_FILE, h.ctx, { offset: 3, limit: 6 }));
      expect(cut4).toMatchObject({ text: '€', shownBytes: 3, nextOffset: 6 });

      // Remaining bytes reach EOF ('😀z').
      const tail = okFile(await h.service.readFile(PY_FILE, h.ctx, { offset: 6, limit: 10 }));
      expect(tail.text).toBe('😀z');
      expect(tail.shownBytes).toBe(5);
      expect(tail).not.toHaveProperty('nextOffset');
      expect(cut2.text + cut3.text + cut4.text + tail.text).toBe(text);
    });

    it('enforces a >=1-byte progress floor when limit is smaller than a single multibyte character, and preserves caller mid-char offset verbatim', async () => {
      const bytes = new TextEncoder().encode('😀a');
      const h = harness([
        res(bytes, {
          status: 200,
          headers: { 'content-type': 'text/plain', 'content-length': String(bytes.byteLength) },
        }),
      ]);

      // limit=2 on a 4-byte character at offset=0 must still advance (nextOffset > 0).
      const small = okFile(await h.service.readFile(PY_FILE, h.ctx, { offset: 0, limit: 2 }));
      expect(small.shownBytes).toBeGreaterThanOrEqual(1);
      expect(small.nextOffset).toBeGreaterThan(0);

      // Caller starting mid-character (offset=1) gets offset=1 verbatim with non-fatal replacement.
      const mid = okFile(await h.service.readFile(PY_FILE, h.ctx, { offset: 1, limit: 10 }));
      expect(mid.offset).toBe(1);
      expect(mid.shownBytes).toBe(4);
      expect(mid.text).toContain('\uFFFD');
      expect(mid.text.endsWith('a')).toBe(true);
    });

    it('handles 0-byte files and offset >= sizeInBytes cleanly', async () => {
      const empty = harness([
        res(new Uint8Array(0), {
          status: 200,
          headers: { 'content-type': 'text/plain', 'content-length': '0' },
        }),
      ]);
      const atZero = okFile(await empty.service.readFile(PY_FILE, empty.ctx));
      expect(atZero).toEqual({
        status: 'ok',
        url: PY_FILE.url,
        aNumber: 'A000105',
        contentType: 'text/plain',
        sizeInBytes: 0,
        offset: 0,
        shownBytes: 0,
        text: '',
      });
      expect(atZero).not.toHaveProperty('pastEnd');
      expect(atZero).not.toHaveProperty('nextOffset');

      const pastEmpty = okFile(await empty.service.readFile(PY_FILE, empty.ctx, { offset: 1 }));
      expect(pastEmpty).toMatchObject({ offset: 1, shownBytes: 0, pastEnd: true, text: '' });
      expect(pastEmpty).not.toHaveProperty('nextOffset');

      const small = harness([
        res('abc\n', {
          status: 200,
          headers: { 'content-type': 'text/plain', 'content-length': '4' },
        }),
      ]);
      const atEnd = okFile(await small.service.readFile(PY_FILE, small.ctx, { offset: 4 }));
      expect(atEnd).toMatchObject({ offset: 4, shownBytes: 0, pastEnd: true, text: '' });
      expect(atEnd).not.toHaveProperty('nextOffset');

      const beyond = okFile(await small.service.readFile(PY_FILE, small.ctx, { offset: 999 }));
      expect(beyond).toMatchObject({ offset: 999, shownBytes: 0, pastEnd: true, text: '' });
      expect(beyond).not.toHaveProperty('nextOffset');

      // On a >1 MiB file, offset >= sizeInBytes returns pastEnd from part 0 without requesting later parts.
      const largeBytes = new Uint8Array(MIB + 100).fill(0x61);
      const large = harness([rangedLinkedFile({ bytes: largeBytes, etag: FILE_ETAG }).step]);
      const pastLarge = okFile(
        await large.service.readFile(LARGE_FILE, large.ctx, { offset: largeBytes.byteLength }),
      );
      expect(pastLarge).toMatchObject({
        offset: largeBytes.byteLength,
        shownBytes: 0,
        pastEnd: true,
        text: '',
      });
      expect(pastLarge).not.toHaveProperty('nextOffset');
      expect(large.fetchCalls).toHaveLength(1);
    });

    it('exports DEFAULT_FILE_LIMIT_BYTES (20_000) and MAX_FILE_LIMIT_BYTES (500_000)', () => {
      expect(DEFAULT_FILE_LIMIT_BYTES).toBe(20_000);
      expect(MAX_FILE_LIMIT_BYTES).toBe(500_000);
    });
  });
});

describe('OeisService.readBFileForStaging', () => {
  const STAGE_LAST_MODIFIED = 'Tue, 23 Sep 2026 20:08:09 GMT';
  const STAGE_LAST_MODIFIED_ISO = '2026-09-23T20:08:09.000Z';
  const SIGMA_PAGE0_LAST = 87_084;

  const okStage = (read: BFileStageRead): Extract<BFileStageRead, { status: 'ok' }> => {
    expect(read.status).toBe('ok');
    if (read.status !== 'ok') throw new Error('expected ok staging read');
    return read;
  };

  const sigma = (lastModified?: string) =>
    rangedFile({
      body: sigmaBFile(),
      etag: SIGMA_ETAG,
      ...(lastModified !== undefined && { lastModified }),
    });

  const lucas = () => rangedFile({ body: lucasBFile(), etag: LUCAS_ETAG });

  const lucasPairs = () =>
    lucasBFile()
      .split('\n')
      .map((line) => {
        const [n, value] = line.split(' ');
        return { n: Number(n), value: value ?? '' };
      });

  const reheadered =
    (edit: (headers: Headers) => void, base = sigma().step): FetchStep =>
    async (call) => {
      const answer = await base(call);
      const headers = new Headers(answer.headers);
      edit(headers);
      return new Response(answer.body, { status: answer.status, headers });
    };

  describe('missing and single-part b-files', () => {
    it.each([
      ['404', res('<html>Not found</html>', { status: 404 })],
      ['synthesized b-file', res(synthesizedBFile('A000045', ['0', '1', '1']), { status: 200 })],
    ])('returns { status: "missing" } for %s and caches the miss', async (_label, step) => {
      const h = harness([step]);
      await expect(h.service.readBFileForStaging('A000045', h.ctx)).resolves.toEqual({
        status: 'missing',
      });
      await expect(h.service.readBFileForStaging('A000045', h.ctx)).resolves.toEqual({
        status: 'missing',
      });
      expect(h.fetchCalls).toHaveLength(1);
    });

    it('reads a complete single-part b-file with metadata, shares the head cache, and revalidates via If-Modified-Since', async () => {
      const h = harness([
        res(fibonacciBFile, {
          status: 200,
          headers: {
            'content-length': String(fibonacciBFile.length),
            'last-modified': STAGE_LAST_MODIFIED,
          },
        }),
        res(null, { status: 304, headers: { 'last-modified': STAGE_LAST_MODIFIED } }),
      ]);

      const read = okStage(await h.service.readBFileForStaging('A000045', h.ctx));
      expect(read.stageComplete).toBe(true);
      expect(read.cut).toBe(false);
      expect(read.firstIndex).toBe(0);
      expect(read.lastIndex).toBe(14);
      expect(read.sizeInBytes).toBe(fibonacciBFile.length);
      expect(read.bFileModified).toBe(STAGE_LAST_MODIFIED_ISO);
      expect(read.terms).toHaveLength(15);
      expect(read.terms[0]).toEqual({ n: 0, value: '0' });
      expect(read.terms[14]).toEqual({ n: 14, value: '377' });
      expect(read).not.toHaveProperty('stopReason');
      expect(read).not.toHaveProperty('stagedThrough');

      // Shared head cache serves getBFile at 0 extra requests.
      const normal = await h.service.getBFile('A000045', h.ctx);
      expect(normal.status).toBe('ok');
      expect(h.fetchCalls).toHaveLength(1);

      // After 7 days, revalidates with If-Modified-Since -> 304.
      h.clock.now += 7 * DAY;
      const revalidated = okStage(await h.service.readBFileForStaging('A000045', h.ctx));
      expect(revalidated.stageComplete).toBe(true);
      expect(revalidated.terms).toHaveLength(15);
      expect(h.fetchCalls).toHaveLength(2);
      expect(h.fetchCalls[1]?.headers.get('if-modified-since')).toBe(STAGE_LAST_MODIFIED);
    });
  });

  describe('multi-part sequential staging and cache sharing', () => {
    it('stages a 2-part b-file (A000203) completely with exact overlap deduplication and shares cached pages with getBFile', async () => {
      const h = harness([sigma(STAGE_LAST_MODIFIED).step]);
      const read = okStage(await h.service.readBFileForStaging('A000203', h.ctx));

      expect(read.stageComplete).toBe(true);
      expect(read.cut).toBe(false);
      expect(read.firstIndex).toBe(1);
      expect(read.lastIndex).toBe(100_000);
      expect(read.sizeInBytes).toBe(1_214_182);
      expect(read.bFileModified).toBe(STAGE_LAST_MODIFIED_ISO);
      expect(read.terms).toHaveLength(100_000);
      expect(read).not.toHaveProperty('stopReason');
      expect(read).not.toHaveProperty('stagedThrough');
      expect(read).not.toHaveProperty('malformedLines');
      expect(read).not.toHaveProperty('skippedLine');

      // Verify exact sequence continuity across the 1 MiB page join (n = 87083..87087) and endpoints.
      for (const n of [1, 2, 87_083, 87_084, 87_085, 87_086, 87_087, 99_999, 100_000]) {
        expect(read.terms[n - 1]).toEqual({ n, value: sigmaOf(n) });
      }
      // Every index 1..100000 appears once in order.
      for (let i = 0; i < read.terms.length; i++) {
        if (read.terms[i]?.n !== i + 1) {
          throw new Error(`index mismatch at ${i}: got ${read.terms[i]?.n}`);
        }
      }

      expect(h.fetchCalls.map((c) => c.headers.get('range'))).toEqual([
        'bytes=0-1048575',
        'bytes=1044480-1214181',
      ]);
      expect(h.fetchCalls.map((c) => c.headers.get('if-range'))).toEqual([null, SIGMA_ETAG]);

      // Repeat staging and getBFile seek into page 1 both reuse cached parts at 0 requests.
      const repeat = okStage(await h.service.readBFileForStaging('A000203', h.ctx));
      expect(repeat.stageComplete).toBe(true);
      expect(repeat.terms).toHaveLength(100_000);
      const sought = await h.service.getBFile('A000203', h.ctx, { fromIndex: 99_990 });
      expect(sought.status).toBe('ok');
      expect(h.fetchCalls).toHaveLength(2);
    });

    it('stages a 3-part b-file (A000032, no trailing newline) completely and reuses parts pre-cached by getBFile', async () => {
      const expected = lucasPairs();
      const h = harness([lucas().step]);

      // Pre-populate page 0 and page 2 via getBFile first.
      const sought = await h.service.getBFile('A000032', h.ctx, { fromIndex: 4_700 });
      expect(sought.status).toBe('ok');
      const callsBefore = h.fetchCalls.length;
      expect(callsBefore).toBeLessThanOrEqual(3);

      // readBFileForStaging only fetches whichever pages are not yet cached.
      const read = okStage(await h.service.readBFileForStaging('A000032', h.ctx));
      expect(read.stageComplete).toBe(true);
      expect(read.cut).toBe(false);
      expect(read.firstIndex).toBe(0);
      expect(read.lastIndex).toBe(4_775);
      expect(read.terms).toEqual(expected);
      // Total requests across both calls never exceeds the 3 distinct pages.
      expect(h.fetchCalls).toHaveLength(3);
    });

    it('stages a 2-part b-file whose final page holds only comments as complete', async () => {
      const fixture = trailingCommentsBFile();
      const h = harness([rangedFile({ body: fixture.body, etag: '"comments-v1"' }).step]);
      const read = okStage(await h.service.readBFileForStaging('A000999', h.ctx));
      expect(read.stageComplete).toBe(true);
      expect(read.cut).toBe(false);
      expect(read.firstIndex).toBe(0);
      expect(read.lastIndex).toBe(fixture.lastN);
      expect(read.terms).toHaveLength(fixture.lastN + 1);
      expect(h.fetchCalls).toHaveLength(2);
    });

    it('counts malformed lines in the overlap once and preserves skippedLine on >4 KiB boundary lines', async () => {
      // 37400 falls inside the 4 KiB overlap between page 0 and page 1;
      // 37449 is cut across the 1 MiB boundary; 39000 sits past the overlap in page 1.
      const junk = [37_400, 37_449, 39_000];
      const h = harness([rangedFile({ body: fixedWidthBFile(junk), etag: '"fw-v1"' }).step]);
      const read = okStage(await h.service.readBFileForStaging('A000901', h.ctx));
      expect(read.stageComplete).toBe(true);
      expect(read.cut).toBe(false);
      expect(read.malformedLines).toBe(3);
      expect(read.terms).toHaveLength(40_000 - 3);
      expect(read.terms.some((t) => junk.includes(t.n))).toBe(false);
      expect(read).not.toHaveProperty('skippedLine');

      const longFixture = longLineBFile();
      const hLong = harness([rangedFile({ body: longFixture.body, etag: '"long-v1"' }).step]);
      const longRead = okStage(await hLong.service.readBFileForStaging('A000902', hLong.ctx));
      expect(longRead.stageComplete).toBe(true);
      expect(longRead.cut).toBe(false);
      expect(longRead.skippedLine).toBe(true);
      expect(longRead.terms.some((t) => t.n === longFixture.longN)).toBe(false);
      expect(longRead.terms.some((t) => t.n === longFixture.longN - 1)).toBe(true);
      expect(longRead.terms.some((t) => t.n === longFixture.longN + 1)).toBe(true);
    });
  });

  describe('partial stops and consistent prefix preservation', () => {
    it.each([
      ['no ETag', reheadered((headers) => headers.delete('etag'))],
      ['weak ETag', reheadered((headers) => headers.set('etag', `W/${SIGMA_ETAG}`))],
      [
        '200 without Accept-Ranges',
        res(sigmaBFile(), {
          status: 200,
          headers: { etag: SIGMA_ETAG, 'content-length': String(sigmaBFile().length) },
        }),
      ],
    ])('stops with first_mib_only when upstream serves %s', async (_label, step) => {
      const h = harness([step]);
      const read = okStage(await h.service.readBFileForStaging('A000203', h.ctx));
      expect(read.stageComplete).toBe(false);
      if (read.stageComplete) throw new Error('expected partial stage');
      expect(read.stopReason).toBe('first_mib_only');
      expect(read.cut).toBe(true);
      expect(read.firstIndex).toBe(1);
      expect(read.lastIndex).toBe(SIGMA_PAGE0_LAST);
      expect(read.stagedThrough).toBe(SIGMA_PAGE0_LAST);
      expect(read.sizeInBytes).toBe(1_214_182);
      expect(read.terms).toHaveLength(SIGMA_PAGE0_LAST);
      expect(h.fetchCalls).toHaveLength(1);
    });

    it('stops with etag_changed on a 200 mid-walk without mixing versions, and updates the head cache for the next call', async () => {
      const LUCAS_V2_ETAG = '"lucas-v2"';
      const lucasV2 = lucasBFile().replace(/^(\d+) (\d+)$/gm, '$1 $20');
      const file = lucas();
      let requestNum = 0;
      const h = harness([
        (call) => {
          requestNum++;
          if (requestNum === 3) {
            file.state.version = { body: lucasV2, etag: LUCAS_V2_ETAG };
          }
          return file.step(call);
        },
      ]);

      const partial = okStage(await h.service.readBFileForStaging('A000032', h.ctx));
      expect(partial.stageComplete).toBe(false);
      if (partial.stageComplete) throw new Error('expected partial stage');
      expect(partial.stopReason).toBe('etag_changed');
      expect(partial.cut).toBe(true);
      expect(partial.stagedThrough).toBe(partial.lastIndex);
      expect(partial.terms.length).toBeGreaterThan(3_000);
      expect(partial.terms.length).toBeLessThan(4_776);

      // Every staged term belongs strictly to v1 (never mixed with v2's trailing "0").
      const v1Pairs = lucasPairs();
      expect(partial.terms).toEqual(v1Pairs.slice(0, partial.terms.length));

      // The 200 already replaced the cached head with v2; the next call reads v2 completely without re-fetching page 0.
      const callsAfterPartial = h.fetchCalls.length;
      const next = okStage(await h.service.readBFileForStaging('A000032', h.ctx));
      expect(next.stageComplete).toBe(true);
      expect(next.terms).toHaveLength(4_776);
      expect(next.terms[0]).toEqual({ n: 0, value: '20' });
      expect(next.terms[4_775]?.value.endsWith('0')).toBe(true);
      expect(h.fetchCalls.slice(callsAfterPartial).map((c) => c.headers.get('if-range'))).toEqual([
        LUCAS_V2_ETAG,
        LUCAS_V2_ETAG,
      ]);
    });

    it('stops with etag_changed on a 206 with mismatched ETag and evicts the stale head', async () => {
      const h = harness([
        sigma().step,
        reheadered((headers) => headers.set('etag', '"sigma-v2"')),
        sigma().step,
      ]);

      const partial = okStage(await h.service.readBFileForStaging('A000203', h.ctx));
      expect(partial.stageComplete).toBe(false);
      if (partial.stageComplete) throw new Error('expected partial stage');
      expect(partial.stopReason).toBe('etag_changed');
      expect(partial.cut).toBe(true);
      expect(partial.stagedThrough).toBe(SIGMA_PAGE0_LAST);
      expect(partial.terms).toHaveLength(SIGMA_PAGE0_LAST);
      expect(h.fetchCalls).toHaveLength(2);

      // Stale head was evicted, so the next call starts fresh from page 0 and completes.
      const full = okStage(await h.service.readBFileForStaging('A000203', h.ctx));
      expect(full.stageComplete).toBe(true);
      expect(full.terms).toHaveLength(100_000);
      expect(h.fetchCalls.slice(2).map((c) => c.headers.get('range'))).toEqual([
        'bytes=0-1048575',
        'bytes=1044480-1214181',
      ]);
    });

    it('stops with pacer_shed when the pacer sheds a later part and reuses cached parts on repeat', async () => {
      vi.useFakeTimers();
      const pacer = createPacer({
        name: 'oeis-stage-test',
        minStartGapMs: 10_000,
        maxConcurrent: 1,
      });
      try {
        const { calls, fetch } = scriptedFetch(sigma().step);
        const service = new OeisService({ fetch, pacer, queueMaxWaitMs: 1_000 });

        const partial = okStage(await service.readBFileForStaging('A000203', createMockContext()));
        expect(partial.stageComplete).toBe(false);
        if (partial.stageComplete) throw new Error('expected partial stage');
        expect(partial.stopReason).toBe('pacer_shed');
        expect(partial.cut).toBe(true);
        expect(partial.stagedThrough).toBe(SIGMA_PAGE0_LAST);
        expect(partial.terms).toHaveLength(SIGMA_PAGE0_LAST);
        expect(calls).toHaveLength(1);

        // Once the 10 s pacer gap clears, repeat staging reuses cached part 0 and fetches only part 1.
        await vi.advanceTimersByTimeAsync(10_000);
        const full = okStage(await service.readBFileForStaging('A000203', createMockContext()));
        expect(full.stageComplete).toBe(true);
        expect(full.terms).toHaveLength(100_000);
        expect(calls).toHaveLength(2);
      } finally {
        pacer.dispose();
        vi.useRealTimers();
      }
    });

    it('stops with deadline when remaining budget is <= 1 ms before a later part without dispatching it', async () => {
      vi.useFakeTimers();
      try {
        const file = sigma();
        const h = harness([
          async (call) => {
            await vi.advanceTimersByTimeAsync(999);
            return file.step(call);
          },
          file.step,
        ]);

        const partial = okStage(
          await h.service.readBFileForStaging('A000203', h.ctx, { deadlineMs: 1_000 }),
        );
        expect(partial.stageComplete).toBe(false);
        if (partial.stageComplete) throw new Error('expected partial stage');
        expect(partial.stopReason).toBe('deadline');
        expect(partial.cut).toBe(true);
        expect(partial.stagedThrough).toBe(SIGMA_PAGE0_LAST);
        expect(partial.terms).toHaveLength(SIGMA_PAGE0_LAST);
        // Remaining budget was 1 ms, so part 1 was never dispatched.
        expect(h.fetchCalls).toHaveLength(1);

        // Repeat call with a fresh deadline reuses cached part 0 and fetches only part 1.
        const full = okStage(
          await h.service.readBFileForStaging('A000203', h.ctx, { deadlineMs: 50_000 }),
        );
        expect(full.stageComplete).toBe(true);
        expect(full.terms).toHaveLength(100_000);
        expect(h.fetchCalls).toHaveLength(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('stops with deadline when a later part times out past the call deadline', async () => {
      vi.useFakeTimers();
      try {
        const file = sigma();
        const h = harness([file.step, (call) => hang(call.init.signal)]);
        const partial = okStage(
          await withBackoff(h.service.readBFileForStaging('A000203', h.ctx, { deadlineMs: 5_000 })),
        );
        expect(partial.stageComplete).toBe(false);
        if (partial.stageComplete) throw new Error('expected partial stage');
        expect(partial.stopReason).toBe('deadline');
        expect(partial.cut).toBe(true);
        expect(partial.stagedThrough).toBe(SIGMA_PAGE0_LAST);
        expect(partial.terms).toHaveLength(SIGMA_PAGE0_LAST);
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([
      [
        '429 upstream_rate_limited',
        res('slow down', { status: 429, headers: { 'retry-after': '120' } }),
      ],
      ['403 edge refusal', res('blocked', { status: 403 })],
      [
        '206 wrong Content-Range',
        reheadered((headers) => headers.set('content-range', 'bytes 1040384-1210085/1214182')),
      ],
    ])('stops with upstream_error when a later part fails with %s', async (_label, part1Step) => {
      const h = harness([sigma().step, part1Step]);
      const partial = okStage(await h.service.readBFileForStaging('A000203', h.ctx));
      expect(partial.stageComplete).toBe(false);
      if (partial.stageComplete) throw new Error('expected partial stage');
      expect(partial.stopReason).toBe('upstream_error');
      expect(partial.cut).toBe(true);
      expect(partial.stagedThrough).toBe(SIGMA_PAGE0_LAST);
      expect(partial.terms).toHaveLength(SIGMA_PAGE0_LAST);
      expect(h.fetchCalls).toHaveLength(2);
    });
  });

  describe('part 0 failures and caller cancellation propagate', () => {
    it('propagates part 0 failures instead of returning an empty partial stage', async () => {
      const h = harness([res('slow down', { status: 429, headers: { 'retry-after': '120' } })]);
      const error = await caught(h.service.readBFileForStaging('A000203', h.ctx));
      expect(error.code).toBe(JsonRpcErrorCode.RateLimited);
      expect(error.data).toMatchObject({ reason: 'upstream_rate_limited', retryAfter: 120 });
    });

    it('rethrows caller abort before the call and during a later part without returning a partial stage', async () => {
      const preAborted = new AbortController();
      const preReason = new Error('aborted upfront');
      preAborted.abort(preReason);
      const hPre = harness([sigma().step]);
      await expect(
        hPre.service.readBFileForStaging(
          'A000203',
          createMockContext({ signal: preAborted.signal }),
        ),
      ).rejects.toBe(preReason);
      expect(hPre.fetchCalls).toHaveLength(0);

      const file = sigma();
      const part1Started = Promise.withResolvers<void>();
      const hMid = harness([
        file.step,
        (call) => {
          part1Started.resolve();
          return hang(call.init.signal);
        },
      ]);
      const controller = new AbortController();
      const pending = hMid.service
        .readBFileForStaging('A000203', createMockContext({ signal: controller.signal }))
        .then(
          () => ({ error: undefined }),
          (error: unknown) => ({ error }),
        );
      await part1Started.promise;
      const midReason = new Error('caller cancelled mid-stage');
      controller.abort(midReason);
      const { error } = await pending;
      expect(error).toBe(midReason);
      expect(error).not.toBeInstanceOf(McpError);
    });

    it('rethrows RequestCancelled when the pacer is disposed mid-walk', async () => {
      const pacer = createPacer({
        name: 'oeis-dispose-test',
        minStartGapMs: 10_000,
        maxConcurrent: 1,
      });
      const realRun = pacer.run.bind(pacer);
      let calls = 0;
      const wrappedPacer: Pacer = {
        get cooldown() {
          return pacer.cooldown;
        },
        dispose: () => pacer.dispose(),
        run: (task, options) => {
          calls++;
          const promise = realRun(task, options);
          if (calls === 2) pacer.dispose();
          return promise;
        },
        [Symbol.dispose]: () => pacer.dispose(),
      };
      const { fetch } = scriptedFetch(sigma().step);
      const service = new OeisService({ fetch, pacer: wrappedPacer, queueMaxWaitMs: 30_000 });
      const error = await caught(service.readBFileForStaging('A000203', createMockContext()));
      expect(error.code).toBe(JsonRpcErrorCode.RequestCancelled);
    });
  });
});

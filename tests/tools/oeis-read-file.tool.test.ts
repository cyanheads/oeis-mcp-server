/**
 * @fileoverview Tests for oeis_read_file through the tool contract over a real OeisService with a
 * scripted fetch: input schema and JSON Schema advertising, blankAsUnset form-client handling,
 * pre-fetch URL validation and userinfo redaction, b-file routing to oeis_get_terms, media-type
 * and NUL-byte filtering, HTML interstitial rejection vs linked .html allowance, byte-offset
 * slicing with newline and UTF-8 boundary snapping, limit > 500_000 clamping, 0-byte and past-EOF
 * boundaries, >1 MiB multi-part continuation, firstMibOnly and nextPartUnavailable degradation,
 * every declared errors[] reason on the wire, caller cancellation, and format() CommonMark parity
 * and injection safety.
 * @module tests/tools/oeis-read-file.tool.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { createPacer } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { oeisReadFile } from '@/mcp-server/tools/definitions/oeis-read-file.tool.js';
import {
  DEFAULT_FILE_LIMIT_BYTES,
  MAX_FILE_LIMIT_BYTES,
  OeisService,
} from '@/services/oeis/oeis-service.js';
import { codeTexts, elements, headings, render } from '../fixtures/rendered-markdown.js';
import {
  type FetchCall,
  type FetchStep,
  hang,
  res,
  scriptedFetch,
} from '../fixtures/scripted-fetch.js';
import { blocksText, serviceOver, withBackoff } from '../fixtures/tool-service.js';

const holder = vi.hoisted(() => ({ service: undefined as unknown }));
vi.mock('@/services/oeis/oeis-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/oeis/oeis-service.js')>()),
  getOeisService: () => holder.service,
}));

type Result = Awaited<ReturnType<typeof runToolContract>>;

const ONE_MIB = 1_048_576;
const PY_URL = 'https://oeis.org/A000105/a000105.py.txt';
const HTML_URL = 'https://oeis.org/A000108/a000108.html';
const BIG_URL = 'https://oeis.org/A000040/a000040.txt';
const SAMPLE_LAST_MODIFIED = 'Mon, 07 Dec 2026 07:03:45 GMT';
const SAMPLE_MODIFIED_ISO = '2026-12-07T07:03:45.000Z';

const SAMPLE_PY = [
  '# A000105: number of free polyominoes with n cells.',
  'def A000105(n):',
  '    return n',
  '',
].join('\n');

const SAMPLE_HTML = [
  '<html>',
  '<head><title>a108.html</title></head>',
  '<body>',
  '<h2>Catalan Numbers</h2>',
  '<p>The Catalan numbers <strong>C<sub>n</sub></strong>.</p>',
  '<img src="a000108.gif" alt="Catalan pictures">',
  '</body>',
  '</html>',
  '',
].join('\n');

const encoder = new TextEncoder();

function textPartial(
  body: string | Uint8Array,
  options: {
    contentType?: string;
    etag?: string;
    lastModified?: string;
    total?: number;
  } = {},
): FetchStep {
  const bytes = typeof body === 'string' ? encoder.encode(body) : body;
  const total = options.total ?? bytes.byteLength;
  const headers: Record<string, string> = {
    'accept-ranges': 'bytes',
    'content-type': options.contentType ?? 'text/plain; charset=utf-8',
    ...(bytes.byteLength > 0 && {
      'content-range': `bytes 0-${bytes.byteLength - 1}/${total}`,
    }),
    ...(options.etag && { etag: options.etag }),
    ...(options.lastModified && { 'last-modified': options.lastModified }),
  };
  return () =>
    new Response(bytes, {
      status: bytes.byteLength > 0 ? 206 : 200,
      headers: bytes.byteLength > 0 ? headers : { ...headers, 'content-length': '0' },
    });
}

function rangedLinkedFile(options: {
  body: string | Uint8Array;
  contentType?: string;
  etag?: string;
  expectedPath?: string;
  lastModified?: string;
}): FetchStep {
  const bytes = typeof options.body === 'string' ? encoder.encode(options.body) : options.body;
  const contentType = options.contentType ?? 'text/plain; charset=utf-8';
  const validator = options.etag ?? options.lastModified;

  return (call: FetchCall): Response => {
    const parsed = new URL(call.url);
    if (parsed.hostname !== 'oeis.org') {
      return new Response('unexpected host', { status: 400 });
    }
    if (options.expectedPath && parsed.pathname !== options.expectedPath) {
      return new Response('<html>Not found</html>', {
        status: 404,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    }
    const common: Record<string, string> = {
      'accept-ranges': 'bytes',
      'content-type': contentType,
      ...(options.etag && { etag: options.etag }),
      ...(options.lastModified && { 'last-modified': options.lastModified }),
    };
    const range = /^bytes=(\d+)-(\d*)$/.exec(call.headers.get('range') ?? '');
    const ifRange = call.headers.get('if-range');
    if (!range || (ifRange !== null && ifRange !== validator)) {
      return new Response(bytes, {
        status: 200,
        headers: { ...common, 'content-length': String(bytes.byteLength) },
      });
    }
    const start = Number(range[1]);
    if (start >= bytes.byteLength) {
      return new Response('Invalid range', { status: 416 });
    }
    const end = Math.min(range[2] ? Number(range[2]) : bytes.byteLength - 1, bytes.byteLength - 1);
    return new Response(bytes.subarray(start, end + 1), {
      status: 206,
      headers: { ...common, 'content-range': `bytes ${start}-${end}/${bytes.byteLength}` },
    });
  };
}

async function readFileTool(
  input: Record<string, unknown>,
  ...steps: FetchStep[]
): Promise<{ calls: FetchCall[]; result: Result }> {
  const { calls, service } = serviceOver(...steps);
  holder.service = service;
  return { calls, result: await runToolContract(oeisReadFile, input as never) };
}

const structured = (result: Result) => result.structuredContent as Record<string, unknown>;
const textOf = (result: Result) =>
  result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
const errorOf = (result: Result) =>
  structured(result).error as { code: number; data: Record<string, unknown>; message: string };

afterEach(() => {
  holder.service = undefined;
});

describe('oeis_read_file', () => {
  describe('input schema and advertising', () => {
    it('advertises default 0 on offset, default 20000 without max on limit, and no uri format on url', () => {
      const schema = z.toJSONSchema(oeisReadFile.input, { io: 'input', unrepresentable: 'any' });
      const props = schema.properties as Record<string, Record<string, unknown>>;

      expect(props.url).toMatchObject({ type: 'string', minLength: 1 });
      expect(props.url).not.toHaveProperty('format');

      expect(props.offset).toMatchObject({
        type: 'integer',
        minimum: 0,
        maximum: Number.MAX_SAFE_INTEGER,
        default: 0,
      });

      expect(props.limit).toMatchObject({
        type: 'integer',
        minimum: 1,
        maximum: Number.MAX_SAFE_INTEGER,
        default: DEFAULT_FILE_LIMIT_BYTES,
      });
    });

    it('defaults offset to 0 and limit to 20000 and handles blankAsUnset form values', () => {
      expect(oeisReadFile.input.parse({ url: PY_URL })).toEqual({
        url: PY_URL,
        offset: 0,
        limit: DEFAULT_FILE_LIMIT_BYTES,
      });
      for (const blank of ['', '   ', '\t']) {
        expect(
          oeisReadFile.input.parse({ url: `  ${PY_URL}  `, offset: blank, limit: blank }),
        ).toEqual({
          url: PY_URL,
          offset: 0,
          limit: DEFAULT_FILE_LIMIT_BYTES,
        });
      }
    });

    it('accepts canonical integer string offset/limit and null optionals through runToolContract', async () => {
      const { result } = await readFileTool(
        { url: PY_URL, offset: '200', limit: ' 500 ' },
        textPartial(SAMPLE_PY),
      );
      expect(result.isError).toBeUndefined();
      expect(structured(result)).toMatchObject({ offset: 200, cap: 500 });

      const withNulls = await readFileTool(
        { url: PY_URL, offset: null, limit: null },
        textPartial(SAMPLE_PY),
      );
      expect(withNulls.result.isError).toBeUndefined();
      expect(structured(withNulls.result)).toMatchObject({
        offset: 0,
        cap: DEFAULT_FILE_LIMIT_BYTES,
      });
    });

    it.each([
      ['blank url', { url: '   ' }],
      ['negative offset', { url: PY_URL, offset: -1 }],
      ['fractional offset', { url: PY_URL, offset: 1.5 }],
      ['zero limit', { url: PY_URL, limit: 0 }],
      ['negative limit', { url: PY_URL, limit: -10 }],
      ['non-canonical limit string', { url: PY_URL, limit: '05' }],
      ['non-numeric offset string', { url: PY_URL, offset: 'start' }],
    ])('rejects %s with invalid_arguments and makes zero requests', async (_label, input) => {
      const { calls, result } = await readFileTool(input, textPartial(SAMPLE_PY));
      expect(result.isError).toBe(true);
      expect(errorOf(result)).toMatchObject({
        code: JsonRpcErrorCode.InvalidParams,
        data: { reason: 'invalid_arguments' },
      });
      expect(calls).toHaveLength(0);
    });

    it('accepts limit above 500000 at schema level so the handler clamps with a notice', () => {
      expect(oeisReadFile.input.parse({ url: PY_URL, limit: 600_000 }).limit).toBe(600_000);
    });
  });

  describe('URL validation and unsupported_url contract', () => {
    it('canonicalizes http:, www.oeis.org, and lowercase a###### while preserving filename case', async () => {
      const { calls, result } = await readFileTool(
        { url: '  http://www.oeis.org/a000105/A000105_Notes.TXT  ' },
        rangedLinkedFile({
          body: 'Notes\n',
          expectedPath: '/A000105/A000105_Notes.TXT',
          lastModified: SAMPLE_LAST_MODIFIED,
        }),
      );
      expect(result.isError).toBeUndefined();
      expect(calls).toHaveLength(1);
      expect(calls[0]?.url).toBe('https://oeis.org/A000105/A000105_Notes.TXT');
      expect(structured(result)).toMatchObject({
        url: 'https://oeis.org/A000105/A000105_Notes.TXT',
        aNumber: 'A000105',
        text: 'Notes\n',
      });
    });

    it.each([
      ['off-origin host', 'https://example.com/A000105/a000105.py.txt'],
      ['non-default port', 'https://oeis.org:8443/A000105/a000105.py.txt'],
      ['query string', 'https://oeis.org/A000105/a000105.py.txt?raw=1'],
      ['fragment', 'https://oeis.org/A000105/a000105.py.txt#L1'],
      ['backslash', 'https://oeis.org/A000105\\a000105.py.txt'],
      ['nested path', 'https://oeis.org/A000105/sub/file.txt'],
      ['empty filename', 'https://oeis.org/A000105/'],
      ['dot segment', 'https://oeis.org/A000105/..'],
      ['percent-encoded slash', 'https://oeis.org/A000105/a%2fb.txt'],
      ['percent-encoded dot', 'https://oeis.org/A000105/%2e%2e'],
      ['percent-encoded NUL', 'https://oeis.org/A000105/a%00b.txt'],
      ['non-A-number path', 'https://oeis.org/hints.html'],
      ['bare word', 'not-a-url'],
    ])('rejects %s pre-fetch with unsupported_url and declared recovery', async (_label, url) => {
      const { calls, result } = await readFileTool({ url }, textPartial(SAMPLE_PY));
      expect(result.isError).toBe(true);
      expect(calls).toHaveLength(0);
      expect(errorOf(result)).toMatchObject({
        code: JsonRpcErrorCode.InvalidParams,
        data: {
          reason: 'unsupported_url',
          url,
          recovery: { hint: expect.stringContaining('oeis_get_sequence') },
        },
      });
      const text = textOf(result);
      expect(text).toContain('reason unsupported_url');
      expect(text).toContain('Recovery:');
      expect(text).toContain('oeis_get_sequence');
    });

    it('rejects b-file URLs pre-fetch with unsupported_url pointing to oeis_get_terms and aNumber', async () => {
      for (const url of [
        'https://oeis.org/A000105/b000105.txt',
        'http://www.oeis.org/a000105/B000105.TXT',
      ]) {
        const { calls, result } = await readFileTool({ url }, textPartial(SAMPLE_PY));
        expect(result.isError).toBe(true);
        expect(calls).toHaveLength(0);
        expect(errorOf(result)).toMatchObject({
          code: JsonRpcErrorCode.InvalidParams,
          data: {
            reason: 'unsupported_url',
            aNumber: 'A000105',
            url,
            recovery: {
              hint: expect.stringMatching(/oeis_get_terms.*A000105/),
            },
          },
        });
        const text = textOf(result);
        expect(text).toContain('oeis_get_terms');
        expect(text).toContain('A000105');
        expect(text).toContain('reason unsupported_url');
        expect(text).toContain('Recovery:');
      }
    });

    it('redacts userinfo credentials on both structuredContent and content[]', async () => {
      for (const secretUrl of [
        'https://aliceSecret:hunter2Pass@oeis.org/A000105/a000105.py.txt',
        'https://aliceSecret:pass?q#frag@oeis.org/A000105/a000105.py.txt',
      ]) {
        const { calls, result } = await readFileTool({ url: secretUrl }, textPartial(SAMPLE_PY));
        expect(result.isError).toBe(true);
        expect(calls).toHaveLength(0);
        const serialized = JSON.stringify(result);
        expect(serialized).not.toContain('aliceSecret');
        expect(serialized).not.toContain('hunter2Pass');
        expect(serialized).not.toContain('pass?q#frag');
        expect(errorOf(result)).toMatchObject({
          code: JsonRpcErrorCode.InvalidParams,
          data: {
            reason: 'unsupported_url',
            url: expect.stringContaining('REDACTED@'),
          },
        });
        expect(textOf(result)).toContain('REDACTED@');
        expect(textOf(result)).not.toContain('aliceSecret');
      }
    });
  });

  describe('reading, filtering, and error contracts', () => {
    it('reads a small linked text file and renders both surfaces completely', async () => {
      const bytes = encoder.encode(SAMPLE_PY);
      const { calls, result } = await readFileTool(
        { url: PY_URL },
        textPartial(bytes, { lastModified: SAMPLE_LAST_MODIFIED }),
      );
      expect(result.isError).toBeUndefined();
      expect(calls).toHaveLength(1);
      expect(calls[0]?.init.redirect).toBe('manual');
      expect(calls[0]?.headers.get('range')).toBe(`bytes=0-${ONE_MIB - 1}`);

      expect(structured(result)).toEqual({
        url: PY_URL,
        aNumber: 'A000105',
        text: SAMPLE_PY,
        contentType: 'text/plain',
        sizeInBytes: bytes.byteLength,
        modified: SAMPLE_MODIFIED_ISO,
        offset: 0,
        truncated: false,
        shown: bytes.byteLength,
        cap: DEFAULT_FILE_LIMIT_BYTES,
      });

      const text = textOf(result);
      expect(text).toContain(`# A000105: \`${PY_URL}\``);
      expect(text).toContain('**Content type:** text/plain');
      expect(text).toContain(`**Size:** ${bytes.byteLength} bytes`);
      expect(text).toContain(`**Modified:** ${SAMPLE_MODIFIED_ISO}`);
      expect(text).toContain('**Offset:** 0');
      expect(text).not.toContain('**Next offset:**');
      expect(text).toContain('def A000105(n):');
      expect(text).toContain('**truncated:** false');
      expect(text).toContain(`**shown:** ${bytes.byteLength}`);
      expect(text).toContain(`**cap:** ${DEFAULT_FILE_LIMIT_BYTES}`);
    });

    it('omits absent optional upstream fields (sparse 200 without Content-Length or Last-Modified)', async () => {
      const { result } = await readFileTool(
        { url: PY_URL },
        res('plain text\n', { status: 200, headers: { 'content-type': 'text/plain' } }),
      );
      expect(result.isError).toBeUndefined();
      const out = structured(result);
      expect(out).not.toHaveProperty('sizeInBytes');
      expect(out).not.toHaveProperty('modified');
      expect(out).not.toHaveProperty('nextOffset');
      expect(out).toMatchObject({
        url: PY_URL,
        aNumber: 'A000105',
        text: 'plain text\n',
        contentType: 'text/plain',
        offset: 0,
        truncated: false,
        shown: 11,
      });
      const text = textOf(result);
      expect(text).not.toContain('**Size:**');
      expect(text).not.toContain('**Modified:**');
    });

    it('allows text/html on linked .html paths and fences HTML tags verbatim', async () => {
      const bytes = encoder.encode(SAMPLE_HTML);
      const { result } = await readFileTool(
        { url: HTML_URL },
        textPartial(bytes, {
          contentType: 'text/html; charset=utf-8',
          lastModified: 'Thu, 08 Feb 2018 07:52:00 GMT',
        }),
      );
      expect(result.isError).toBeUndefined();
      expect(structured(result)).toMatchObject({
        url: HTML_URL,
        aNumber: 'A000108',
        contentType: 'text/html',
        sizeInBytes: bytes.byteLength,
        modified: '2018-02-08T07:52:00.000Z',
        text: SAMPLE_HTML,
        truncated: false,
        shown: bytes.byteLength,
      });
      const { html } = render(textOf(result));
      expect(elements(html, 'img')).toEqual([]);
      expect(elements(html, 'a')).toEqual([]);
      expect(codeTexts(html)).toContain(`${SAMPLE_HTML}\n`);
    });

    it('maps 404 (even with text/html body) to file_not_found and caches the miss', async () => {
      const { calls, service } = serviceOver(
        res('<html>404 Not Found</html>', {
          status: 404,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
      );
      holder.service = service;

      for (let i = 0; i < 2; i++) {
        const result = await runToolContract(oeisReadFile, { url: PY_URL });
        expect(result.isError).toBe(true);
        expect(errorOf(result)).toMatchObject({
          code: JsonRpcErrorCode.NotFound,
          data: {
            reason: 'file_not_found',
            url: PY_URL,
            aNumber: 'A000105',
            recovery: { hint: expect.stringContaining('oeis_get_sequence') },
          },
        });
        const text = textOf(result);
        expect(text).toContain('reason file_not_found');
        expect(text).toContain('Recovery:');
        expect(text).toContain('case-sensitive');
      }
      expect(calls).toHaveLength(1);
    });

    it('rejects disallowed MIME types unread with not_text naming url and contentType', async () => {
      let bodyRead = false;
      let bodyCancelled = false;
      const pdfUrl = 'https://oeis.org/A000105/a000105_2.pdf';
      const streamStep: FetchStep = () => {
        const stream = new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              bodyRead = true;
              controller.enqueue(encoder.encode('%PDF-1.7'));
              controller.close();
            },
            cancel() {
              bodyCancelled = true;
            },
          },
          { highWaterMark: 0 },
        );
        return new Response(stream, {
          status: 206,
          headers: {
            'content-type': 'application/pdf',
            'content-range': 'bytes 0-7/8',
          },
        });
      };

      const { calls, result } = await readFileTool({ url: pdfUrl }, streamStep);
      expect(result.isError).toBe(true);
      expect(calls).toHaveLength(1);
      expect(bodyRead).toBe(false);
      expect(bodyCancelled).toBe(true);
      expect(errorOf(result)).toMatchObject({
        code: JsonRpcErrorCode.InvalidParams,
        data: {
          reason: 'not_text',
          url: pdfUrl,
          contentType: 'application/pdf',
          recovery: { hint: expect.stringContaining('oeis_get_sequence') },
        },
      });
      expect(errorOf(result).message).toContain(pdfUrl);
      expect(errorOf(result).message).toContain('application/pdf');
      expect(errorOf(result).message).toContain('unsupported media type');
      const text = textOf(result);
      expect(text).toContain('reason not_text');
      expect(text).toContain('application/pdf');
    });

    it('rejects text-like MIME with NUL bytes in the first 8 KiB as not_text with binary message', async () => {
      const binary = new Uint8Array([0x23, 0x20, 0x00, 0x41, 0x0a]);
      const { result } = await readFileTool(
        { url: PY_URL },
        textPartial(binary, { contentType: 'text/plain; charset=utf-8' }),
      );
      expect(result.isError).toBe(true);
      expect(errorOf(result)).toMatchObject({
        code: JsonRpcErrorCode.InvalidParams,
        data: {
          reason: 'not_text',
          url: PY_URL,
          contentType: 'text/plain',
          recovery: { hint: expect.stringContaining('oeis_get_sequence') },
        },
      });
      expect(errorOf(result).message).toContain(PY_URL);
      expect(errorOf(result).message).toContain('text/plain');
      expect(errorOf(result).message).toContain('binary NUL bytes');
      expect(textOf(result)).toContain('binary NUL bytes');
      expect(textOf(result)).toContain('reason not_text');
    });

    it('maps text/html on a non-HTML path to retryable upstream_unparseable and does not cache it', async () => {
      vi.useFakeTimers();
      try {
        const htmlStep = res('<html><body>Maintenance</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
        const { calls, service } = serviceOver(
          htmlStep,
          htmlStep,
          htmlStep,
          textPartial(SAMPLE_PY),
        );
        holder.service = service;

        const failed = await withBackoff(runToolContract(oeisReadFile, { url: PY_URL }));
        expect(failed.isError).toBe(true);
        expect(errorOf(failed)).toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: {
            reason: 'upstream_unparseable',
            retryable: true,
            retryAttempts: 3,
            recovery: {
              hint: expect.stringMatching(/oeis_read_file.*oeis_get_sequence/),
            },
          },
        });
        const text = textOf(failed);
        expect(text).toContain('reason upstream_unparseable');
        expect(text).toContain('retryable');
        expect(text).toContain('oeis_read_file');
        expect(text).toContain('oeis_get_sequence');
        expect(calls).toHaveLength(3);

        const recovered = await runToolContract(oeisReadFile, { url: PY_URL });
        expect(recovered.isError).toBeUndefined();
        expect(structured(recovered).text).toBe(SAMPLE_PY);
        expect(calls).toHaveLength(4);
      } finally {
        vi.useRealTimers();
      }
    });

    it('maps 429 to retryable upstream_rate_limited with retryAfter and recovery naming oeis_read_file', async () => {
      const { calls, result } = await readFileTool(
        { url: PY_URL },
        res('Too Many Requests', { status: 429, headers: { 'retry-after': '120' } }),
      );
      expect(result.isError).toBe(true);
      expect(calls).toHaveLength(1);
      expect(errorOf(result)).toMatchObject({
        code: JsonRpcErrorCode.RateLimited,
        data: {
          reason: 'upstream_rate_limited',
          retryable: true,
          retryAfter: 120,
          recovery: {
            hint: expect.stringMatching(/retryAfter seconds.*oeis_read_file again/),
          },
        },
      });
      const text = textOf(result);
      expect(text).toContain('reason upstream_rate_limited');
      expect(text).toContain('retry after 120 s');
      expect(text).toContain('oeis_read_file again');
    });

    it('maps pacer shedding to retryable pacer_shed with retryAfter and recovery naming oeis_read_file', async () => {
      const pacer = createPacer({
        name: 'oeis-read-file-tool-test',
        minStartGapMs: 10_000,
        maxConcurrent: 1,
      });
      try {
        const { calls, fetch } = scriptedFetch(textPartial(SAMPLE_PY));
        holder.service = new OeisService({ fetch, pacer, queueMaxWaitMs: 1_000 });

        const first = await runToolContract(oeisReadFile, { url: PY_URL });
        expect(first.isError).toBeUndefined();

        const shed = await runToolContract(oeisReadFile, { url: HTML_URL });
        expect(shed.isError).toBe(true);
        expect(errorOf(shed)).toMatchObject({
          code: JsonRpcErrorCode.RateLimited,
          data: {
            reason: 'pacer_shed',
            retryable: true,
            retryAfter: expect.any(Number),
            recovery: {
              hint: expect.stringMatching(/retryAfter seconds.*oeis_read_file again/),
            },
          },
        });
        const text = textOf(shed);
        expect(text).toContain('reason pacer_shed');
        expect(text).toContain('oeis_read_file again');
        expect(calls).toHaveLength(1);
      } finally {
        pacer.dispose();
      }
    });

    it('rethrows caller cancellation as RequestCancelled (both primary fetch and optional part)', async () => {
      const controller = new AbortController();
      const { service } = serviceOver((call) => {
        controller.abort();
        return hang(call.init.signal);
      });
      holder.service = service;

      const primary = await runToolContract(
        oeisReadFile,
        { url: PY_URL },
        { context: { signal: controller.signal } },
      );
      expect(primary.isError).toBe(true);
      expect(errorOf(primary).code).toBe(JsonRpcErrorCode.RequestCancelled);

      // Caller abort while fetching optional startPart + 1 must also propagate, never degrade.
      const bigBody = `${'line0123456789\n'.repeat(Math.ceil((ONE_MIB + 50_000) / 15))}`;
      const ranged = rangedLinkedFile({ body: bigBody, etag: '"v1"' });
      const controller2 = new AbortController();
      const { calls: calls2, service: service2 } = serviceOver(ranged, (call) => {
        controller2.abort();
        return hang(call.init.signal);
      });
      holder.service = service2;

      const optionalAbort = await runToolContract(
        oeisReadFile,
        { url: BIG_URL, offset: ONE_MIB - 1024, limit: 10_000 },
        { context: { signal: controller2.signal } },
      );
      expect(optionalAbort.isError).toBe(true);
      expect(errorOf(optionalAbort).code).toBe(JsonRpcErrorCode.RequestCancelled);
      expect(calls2).toHaveLength(2);
    });

    it('declares all six domain error reasons inline', () => {
      expect(oeisReadFile.errors).toEqual([
        expect.objectContaining({
          reason: 'unsupported_url',
          code: JsonRpcErrorCode.InvalidParams,
        }),
        expect.objectContaining({
          reason: 'file_not_found',
          code: JsonRpcErrorCode.NotFound,
        }),
        expect.objectContaining({
          reason: 'not_text',
          code: JsonRpcErrorCode.InvalidParams,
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
        }),
        expect.objectContaining({
          reason: 'upstream_unparseable',
          code: JsonRpcErrorCode.ServiceUnavailable,
          retryable: true,
          thrownBy: 'service',
        }),
      ]);
    });
  });

  describe('boundaries, clamping, multi-part continuation, and degradation', () => {
    it('handles a 0-byte file with empty text and an explicit notice (with or without Content-Length)', async () => {
      for (const step of [
        textPartial(new Uint8Array(0)),
        res('', { status: 200, headers: { 'content-type': 'text/plain' } }),
      ]) {
        const { result } = await readFileTool({ url: PY_URL }, step);
        expect(result.isError).toBeUndefined();
        expect(structured(result)).toMatchObject({
          text: '',
          offset: 0,
          truncated: false,
          shown: 0,
          cap: DEFAULT_FILE_LIMIT_BYTES,
          notice: 'This file is empty (0 bytes).',
        });
        expect(structured(result)).not.toHaveProperty('nextOffset');
        const text = textOf(result);
        expect(text).toContain('Empty.');
        expect(text).toContain('This file is empty (0 bytes).');
      }
    });

    it('handles offset at or past EOF with empty text, truncated: false, and a notice', async () => {
      const bytes = encoder.encode(SAMPLE_PY);
      for (const offset of [bytes.byteLength, bytes.byteLength + 100]) {
        const { result } = await readFileTool({ url: PY_URL, offset }, textPartial(bytes));
        expect(result.isError).toBeUndefined();
        expect(structured(result)).toMatchObject({
          text: '',
          offset,
          sizeInBytes: bytes.byteLength,
          truncated: false,
          shown: 0,
          notice: `Offset ${offset} is at or past the end of this ${bytes.byteLength}-byte file, so text is empty.`,
        });
        expect(structured(result)).not.toHaveProperty('nextOffset');
        expect(textOf(result)).toContain('Empty.');
        expect(textOf(result)).toContain(`Offset ${offset} is at or past the end`);
      }
    });

    it('clamps limit > 500000 with a notice on both small files and >500 KB files', async () => {
      const smallBytes = encoder.encode(SAMPLE_PY);
      const small = await readFileTool({ url: PY_URL, limit: 600_000 }, textPartial(smallBytes));
      expect(small.result.isError).toBeUndefined();
      expect(structured(small.result)).toMatchObject({
        text: SAMPLE_PY,
        truncated: false,
        shown: smallBytes.byteLength,
        cap: MAX_FILE_LIMIT_BYTES,
        notice: `Requested limit (600000 bytes) exceeds the ${MAX_FILE_LIMIT_BYTES}-byte per-call cap and was clamped to ${MAX_FILE_LIMIT_BYTES} bytes.`,
      });
      expect(structured(small.result)).not.toHaveProperty('nextOffset');

      const largeLine = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcde\n'; // 64 B
      const largeBody = largeLine.repeat(9_000); // 576,000 B (> 500 KB, < 1 MiB)
      const { calls, service } = serviceOver(rangedLinkedFile({ body: largeBody, etag: '"big"' }));
      holder.service = service;

      const first = await runToolContract(oeisReadFile, { url: BIG_URL, limit: 600_000 });
      expect(first.isError).toBeUndefined();
      const firstOut = structured(first);
      expect(firstOut).toMatchObject({
        truncated: true,
        cap: MAX_FILE_LIMIT_BYTES,
        sizeInBytes: largeBody.length,
      });
      expect(Number(firstOut.shown)).toBeLessThanOrEqual(MAX_FILE_LIMIT_BYTES);
      expect(firstOut.nextOffset).toBe(firstOut.shown);
      expect(String(firstOut.notice)).toContain('clamped to 500000 bytes');
      expect(String(firstOut.notice)).toContain(`offset ${String(firstOut.nextOffset)}`);

      const second = await runToolContract(oeisReadFile, {
        url: BIG_URL,
        offset: Number(firstOut.nextOffset),
        limit: 600_000,
      });
      expect(second.isError).toBeUndefined();
      expect(structured(second)).toMatchObject({ truncated: false, cap: MAX_FILE_LIMIT_BYTES });
      expect(structured(second)).not.toHaveProperty('nextOffset');
      expect(`${String(firstOut.text)}${String(structured(second).text)}`).toBe(largeBody);
      expect(calls).toHaveLength(1);
    });

    it('snaps slices to newline and UTF-8 character boundaries and reassembles cleanly', async () => {
      // Multi-byte UTF-8 line with no newline inside the 10-byte window: "∑" = 3 B, "🚀" = 4 B.
      const body = '∑∑🚀αβγ\nsecond line\n';
      const { service } = serviceOver(textPartial(body));
      holder.service = service;

      let offset: number | undefined = 0;
      let assembled = '';
      let iterations = 0;
      while (offset !== undefined && iterations < 10) {
        const resSlice = await runToolContract(oeisReadFile, {
          url: PY_URL,
          offset,
          limit: 8,
        });
        expect(resSlice.isError).toBeUndefined();
        const out = structured(resSlice);
        const chunk = String(out.text);
        expect(chunk).not.toContain('\uFFFD');
        assembled += chunk;
        const next = out.nextOffset as number | undefined;
        if (next !== undefined) expect(next).toBeGreaterThan(offset);
        offset = next;
        iterations++;
      }
      expect(assembled).toBe(body);
    });

    it('walks a >1 MiB file across the 1 MiB seam using nextOffset and If-Range', async () => {
      const row = '0123456789abcdef0123456789abcdef\n'; // 33 B
      const body = row.repeat(Math.ceil((ONE_MIB + 60_000) / row.length));
      const totalBytes = encoder.encode(body).byteLength;
      const { calls, service } = serviceOver(
        rangedLinkedFile({
          body,
          etag: '"a000040-v1"',
          lastModified: SAMPLE_LAST_MODIFIED,
          expectedPath: '/A000040/a000040.txt',
        }),
      );
      holder.service = service;

      // Start just before 1 MiB and cross into part 1 in one call.
      const seamOffset = ONE_MIB - 66;
      const seam = await runToolContract(oeisReadFile, {
        url: BIG_URL,
        offset: seamOffset,
        limit: 20_000,
      });
      expect(seam.isError).toBeUndefined();
      const seamOut = structured(seam);
      expect(seamOut).toMatchObject({
        url: BIG_URL,
        aNumber: 'A000040',
        offset: seamOffset,
        sizeInBytes: totalBytes,
        modified: SAMPLE_MODIFIED_ISO,
        truncated: true,
        cap: 20_000,
      });
      expect(Number(seamOut.nextOffset)).toBeGreaterThan(ONE_MIB);
      expect(calls).toHaveLength(2);
      expect(calls[1]?.headers.get('if-range')).toBe('"a000040-v1"');
      expect(textOf(seam)).toContain(
        `**Next offset:** call oeis_read_file again with offset ${String(seamOut.nextOffset)}.`,
      );

      // Continue to EOF from cached part 1 (zero extra upstream calls!).
      const tail = await runToolContract(oeisReadFile, {
        url: BIG_URL,
        offset: Number(seamOut.nextOffset),
        limit: 100_000,
      });
      expect(tail.isError).toBeUndefined();
      expect(structured(tail)).toMatchObject({ truncated: false });
      expect(structured(tail)).not.toHaveProperty('nextOffset');
      expect(`${String(seamOut.text)}${String(structured(tail).text)}`).toBe(
        body.slice(seamOffset),
      );
      expect(calls).toHaveLength(2);
    });

    it('discloses firstMibOnly accurately within 1 MiB, at 1 MiB, past 1 MiB, and past known EOF', async () => {
      const body = `${'abcdefghijklmno\n'.repeat(Math.ceil((ONE_MIB + 100_000) / 16))}`;
      const total = encoder.encode(body).byteLength;
      // 200 without Accept-Ranges or ETag/Last-Modified triggers firstMibOnly.
      const { calls, service } = serviceOver(
        res(body, {
          status: 200,
          headers: {
            'content-type': 'text/plain; charset=utf-8',
            'content-length': String(total),
          },
        }),
      );
      holder.service = service;

      // 1. Inside first 1 MiB: nextOffset set, truncated: true, notice explains 1 MiB cap + nextOffset.
      const inside = await runToolContract(oeisReadFile, { url: BIG_URL, offset: 0, limit: 1024 });
      expect(inside.isError).toBeUndefined();
      expect(structured(inside)).toMatchObject({
        truncated: true,
        shown: 1024,
        nextOffset: 1024,
      });
      expect(String(structured(inside).notice)).toContain('first 1 MiB');
      expect(String(structured(inside).notice)).toContain('offset 1024');
      expect(String(structured(inside).notice)).toContain(BIG_URL);
      expect(elements(render(textOf(inside)).html, 'a')).toEqual([]);

      // 2. Reaching 1 MiB boundary: no nextOffset, shown > 0, truncated: true.
      const atCap = await runToolContract(oeisReadFile, {
        url: BIG_URL,
        offset: ONE_MIB - 256,
        limit: 1024,
      });
      expect(atCap.isError).toBeUndefined();
      expect(structured(atCap)).toMatchObject({
        truncated: true,
        shown: 256,
      });
      expect(structured(atCap)).not.toHaveProperty('nextOffset');
      expect(String(structured(atCap).notice)).toContain('bytes past 1 MiB');

      // 3. Past 1 MiB but before known EOF: text empty, shown 0, truncated: true (unread bytes exist!).
      const pastCap = await runToolContract(oeisReadFile, {
        url: BIG_URL,
        offset: ONE_MIB + 100,
        limit: 1024,
      });
      expect(pastCap.isError).toBeUndefined();
      expect(structured(pastCap)).toMatchObject({
        text: '',
        shown: 0,
        truncated: true,
      });
      expect(structured(pastCap)).not.toHaveProperty('nextOffset');
      expect(String(structured(pastCap).notice)).toContain(
        `Offset ${ONE_MIB + 100} lies past the first 1 MiB`,
      );

      // 4. Past known sizeInBytes (EOF): text empty, shown 0, truncated: false, past-end notice.
      const pastEof = await runToolContract(oeisReadFile, {
        url: BIG_URL,
        offset: total + 10,
        limit: 1024,
      });
      expect(pastEof.isError).toBeUndefined();
      expect(structured(pastEof)).toMatchObject({
        text: '',
        shown: 0,
        truncated: false,
      });
      expect(String(structured(pastEof).notice)).toContain('at or past the end');
      expect(calls).toHaveLength(1);
    });

    it('degrades cleanly on nextPartUnavailable with part 0 slice, nextOffset, and notice', async () => {
      vi.useFakeTimers();
      try {
        const body = `${'0123456789abcde\n'.repeat(Math.ceil((ONE_MIB + 50_000) / 16))}`;
        const ranged = rangedLinkedFile({ body, etag: '"v1"' });
        const { calls, service } = serviceOver(ranged, res('Service Unavailable', { status: 503 }));
        holder.service = service;

        const seamOffset = ONE_MIB - 64;
        const result = await withBackoff(
          runToolContract(oeisReadFile, { url: BIG_URL, offset: seamOffset, limit: 20_000 }),
        );
        expect(result.isError).toBeUndefined();
        const out = structured(result);
        expect(out).toMatchObject({
          offset: seamOffset,
          shown: 64,
          nextOffset: ONE_MIB,
          truncated: true,
          cap: 20_000,
        });
        expect(String(out.notice)).toContain('adjacent 1 MiB part was temporarily unavailable');
        expect(String(out.notice)).toContain(`offset ${ONE_MIB}`);
        expect(textOf(result)).toContain('adjacent 1 MiB part was temporarily unavailable');
        expect(calls).toHaveLength(4); // 1 head + 3 retries on optional part 1
      } finally {
        vi.useRealTimers();
      }
    });

    it('preserves non-retryable upstream_unparseable when part 1 returns mismatched Content-Range', async () => {
      const body = `${'0123456789abcde\n'.repeat(Math.ceil((ONE_MIB + 50_000) / 16))}`;
      const ranged = rangedLinkedFile({ body, etag: '"v1"' });
      const badPart = res('wrong range', {
        status: 206,
        headers: {
          'content-type': 'text/plain',
          'content-range': 'bytes 0-10/999',
          etag: '"v1"',
        },
      });
      const { calls, service } = serviceOver(ranged, badPart);
      holder.service = service;

      // Request strictly in part 1 (required read, not optional) to hit non-retryable range mismatch.
      const result = await runToolContract(oeisReadFile, {
        url: BIG_URL,
        offset: ONE_MIB + 16,
        limit: 100,
      });
      expect(result.isError).toBe(true);
      expect(errorOf(result)).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: {
          reason: 'upstream_unparseable',
          retryable: false,
          recovery: { hint: expect.stringContaining('oeis_read_file') },
        },
      });
      expect(calls).toHaveLength(2);
    });
  });

  describe('format() CommonMark parity and contributor-injection safety', () => {
    it('renders contributor markup, backtick runs, HTML tags, and fake headings inert inside fence()', async () => {
      const hostile = [
        '# Fake H1 Heading',
        '[evil](https://evil.example)',
        '![img](https://evil.example/p.png)',
        '<script>alert(1)</script><img src=x>',
        '```',
        '````',
        '> fake blockquote',
        '[ref]: https://evil.example',
        'n! = 1*2*3*4 ~~struck~~ _under_ \\*kept\\*',
      ].join('\n');

      const { result } = await readFileTool({ url: PY_URL }, textPartial(hostile));
      expect(result.isError).toBeUndefined();
      expect(structured(result).text).toBe(hostile);

      const { html, text } = render(textOf(result));
      expect(text).toContain(hostile);
      expect(codeTexts(html)).toContain(`${hostile}\n`);
      expect(html).not.toMatch(/(?:href|src)="[^"]*evil\.example/);
      for (const tag of ['a', 'img', 'script', 'em', 'del', 'blockquote']) {
        expect(elements(html, tag), tag).toEqual([]);
      }
      expect(headings(html)).toEqual([`h1 A000105: ${PY_URL}`, 'h2 Content']);
    });

    it('flattens and escapes crafted metadata/URL strings passed to format() directly', () => {
      const blocks = oeisReadFile.format?.({
        url: 'https://oeis.org/A000105/a`b\n## injected [x](https://evil.example)',
        aNumber: 'A000105\n## bad',
        text: '```ts\nconsole.log(1)\n```',
        contentType: 'text/plain\n<img src=x>',
        sizeInBytes: 24,
        modified: '2026-12-07T07:03:45.000Z\n[link](javascript:alert(1)) <script>x</script>',
        offset: 0,
        nextOffset: 24,
      });
      const rendered = blocksText(blocks);
      const { html } = render(rendered);
      expect(headings(html)).toEqual([
        'h1 A000105 ## bad: https://oeis.org/A000105/a`b ## injected [x](https://evil.example)',
        'h2 Content',
      ]);
      expect(elements(html, 'a')).toEqual([]);
      expect(elements(html, 'img')).toEqual([]);
      expect(elements(html, 'script')).toEqual([]);
      expect(codeTexts(html)).toContain('```ts\nconsole.log(1)\n```\n');
    });
  });
});

/**
 * @fileoverview OEIS upstream client: one process-wide pacer (one request start per 10 s), a
 * deadline-bounded retry boundary around fetch + parse, per-path accept-list fetch boundaries, and
 * a byte-budgeted LRU cache. Serves records (`/A######?fmt=json`), searches (`/search?fmt=text`),
 * b-files (`/A######/b######.txt`), and linked text files (`/A######/<file>`).
 * @module services/oeis/oeis-service
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import {
  JsonRpcErrorCode,
  McpError,
  serviceUnavailable,
  timeout,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import {
  createPacer,
  defaultIsTransient,
  httpErrorFromResponse,
  isRecord,
  type Pacer,
  withRetry,
} from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import type { ParsedOeisFileUrl } from './file-url.js';
import { parseSearchText } from './internal-format.js';
import { heapCharge, LruCache } from './lru-cache.js';
import { normalizeRecord } from './normalize-record.js';
import type {
  BFileOptions,
  BFileRead,
  BFileStageOptions,
  BFileStageRead,
  BFileStageStopReason,
  BFileTerm,
  FileRead,
  ReadFileOptions,
  SearchPage,
  SearchParams,
  SequenceRecord,
  SequenceSummary,
  UpstreamCallOptions,
} from './types.js';

type BFileOk = Extract<BFileRead, { status: 'ok' }>;

const ORIGIN = 'https://oeis.org';
/** One tool call's total budget across attempts, backoffs, and queue wait. */
export const DEFAULT_DEADLINE_MS = 50_000;
const PER_ATTEMPT_MS = 15_000;
const DEFAULT_QUEUE_MAX_WAIT_MS = 30_000;
/** A b-file is read in pages of this size: bytes 0 to this − 1, then one ranged page at a time. */
const BFILE_PAGE_BYTES = 1_048_576;
/**
 * How far each page past the first starts before the previous page ends, so a line the previous
 * page cut off is whole in the next. OEIS asks for terms of at most about 1,000 digits; the longest
 * line measured across five large b-files was 1,004 bytes.
 */
const BFILE_OVERLAP_BYTES = 4_096;
/** Page reads one call may make to seek past the first page. */
const BFILE_MAX_PAGE_READS = 2;
/**
 * Sent on every b-file request. A `200` answering a stale `If-Range` otherwise comes compressed, with
 * no `Content-Length`, no `Accept-Ranges`, and a weak ETag, so the file's new first page could not
 * be paged.
 */
const UNENCODED = { 'Accept-Encoding': 'identity' } as const;
const LINE_FEED = 0x0a;
/** Ceiling on a record body; A000108, among the largest entries, is 134 KB as served. */
const RECORD_MAX_BYTES = 4 * 1_048_576;
/** Ceiling on a search page; the heaviest measured page (`keyword:core`) was 517 KB. */
const SEARCH_MAX_BYTES = 16 * 1_048_576;
/** Ceiling on a `/search` 403 body; the sign-in refusal is one short line. */
const REFUSAL_MAX_BYTES = 65_536;
const CACHE_MAX_BYTES = 64 * 1024 * 1024;
const RECORD_TTL_MS = 24 * 60 * 60 * 1000;
/** How long a `404` for an A-number is remembered. */
const MISSING_TTL_MS = 60 * 60 * 1000;
const SEARCH_TTL_MS = 60 * 60 * 1000;
const BFILE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Default UTF-8 byte limit for {@link OeisService.readFile}. */
export const DEFAULT_FILE_LIMIT_BYTES = 20_000;
/** Maximum UTF-8 byte limit honored by {@link OeisService.readFile}. */
export const MAX_FILE_LIMIT_BYTES = 500_000;
const FILE_PART_BYTES = 1_048_576;
const FILE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const BINARY_SNIFF_BYTES = 8_192;
const FILE_ENTRY_OVERHEAD_BYTES = 256;
const FILE_MAX_VERSION_RETRIES = 2;
const CONTENT_RANGE = /^bytes (\d+)-(\d+)\/(\d+|\*)$/;
const MIME_TOKEN = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/;
const ALLOWED_APPLICATION_TYPES = new Set([
  'application/json',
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
]);
/** A b-file pair line (oeis.org/SubmitB.html): `n a(n)`, separated by spaces or tabs. */
const BFILE_LINE = /^\s*(-?\d+)[ \t]+(-?\d+)\s*$/;
/**
 * First line of the file OEIS serves at the b-file path of an entry that has none, built from the
 * data line: `# A181630 (b-file synthesized from sequence entry)`.
 */
const SYNTHESIZED_BFILE = /^#\s*A\d{6,7}\s+\(b-file synthesized from sequence entry\)/;
const HTML_START = /^\s*<(!doctype\s+html|html[\s>])/i;
const DEFAULT_USER_AGENT = 'oeis-mcp-server (+https://github.com/cyanheads/oeis-mcp-server)';
const UTF8_DECODER = new TextDecoder();

/** A b-file's first page as cached when the file exists. */
interface BFileOkHead {
  /** Clock instant (`this.now()`) when this head was fetched or last revalidated (`304`). */
  fetchedAt: number;
  /**
   * Raw `Last-Modified` header from the `200`/`206` (or `304`) response, echoed as
   * `If-Modified-Since` when revalidating a stale head.
   */
  lastModified?: string;
  /**
   * Present when later pages can be read: the strong ETag each page request is pinned to with
   * `If-Range`, the file size, and the offset just past the first page's last whole line.
   */
  paging?: { endByte: number; etag: string; size: number };
  read: BFileOk;
  status: 'ok';
}

/** A b-file's first page as cached: the read it answers with, and what reading later pages takes. */
type BFileHead =
  | BFileOkHead
  | {
      paging?: undefined;
      read: { status: 'missing' };
      status: 'missing';
    };

/** One page of a b-file: its whole lines and where they sit in the file. */
interface BFilePage {
  /** Offset just past the last whole line. */
  endByte: number;
  /**
   * True when the line the page's start cuts runs past the previous page's end, so neither page
   * holds it whole.
   */
  headLost: boolean;
  /** Whole lines that are neither blank, a `#` comment, nor a pair; absent when none. */
  malformedLines?: number;
  /** Malformed lines strictly past the 4 KiB overlap with the previous page; absent when none. */
  ownMalformedLines?: number;
  /** Index in `terms` where lines strictly past the 4 KiB overlap with the previous page start. */
  ownStartIndex: number;
  /** Offset of the first whole line. */
  startByte: number;
  terms: BFileTerm[];
}

/** The pairs of some whole b-file lines and how many of them were malformed. */
interface ParsedLines {
  malformedLines: number;
  terms: BFileTerm[];
}

/** Paging metadata for a linked file larger than 1 MiB. */
interface FilePaging {
  size: number;
  validator: string;
  validatorKind: 'etag' | 'last_modified';
}

/** A linked file's cached head (part 0 bytes, or a cached `not_found`/`not_text` outcome). */
type FileHead =
  | {
      aNumber: string;
      bytes: Uint8Array;
      contentType: string;
      cut: boolean;
      fetchedAt: number;
      firstMibOnly: boolean;
      lastModified?: string;
      modified?: string;
      paging?: FilePaging;
      sizeInBytes?: number;
      status: 'ok';
      url: string;
    }
  | {
      aNumber: string;
      fetchedAt: number;
      status: 'not_found';
      url: string;
    }
  | {
      aNumber: string;
      binary?: true;
      contentType: string;
      fetchedAt: number;
      status: 'not_text';
      url: string;
    };

type CachedValue =
  | { kind: 'record'; record: SequenceRecord; lastModified?: string }
  | { kind: 'missing' }
  | { kind: 'search'; page: SearchPage }
  | { kind: 'bfile'; head: BFileHead }
  | { kind: 'bfile_page'; aNumber: string; etag: string; page: BFilePage }
  | { kind: 'file'; head: FileHead }
  | { kind: 'file_part'; bytes: Uint8Array; url: string; validator: string };

/** Cached under a record key while OEIS answers `404` for the A-number. */
const MISSING: CachedValue = { kind: 'missing' };

type RecordOutcome =
  | { kind: 'ok'; record: SequenceRecord; lastModified?: string }
  | { kind: 'not_modified' }
  | { kind: 'missing' };

type BFileHeadOutcome =
  { kind: 'head'; head: BFileHead } | { kind: 'not_modified'; lastModified?: string };

type FileHeadOutcome = { kind: 'head'; head: FileHead } | { kind: 'not_modified' };

/** Constructor options — the injectable seams for tests. */
export interface OeisServiceOptions {
  /** Fetch implementation. Default: `globalThis.fetch`. */
  fetch?: typeof globalThis.fetch;
  /** Clock for cache expiry, epoch milliseconds. Default: `Date.now`. */
  now?: () => number;
  /** Pacer every oeis.org request runs through (a zero-gap pacer in unit tests). */
  pacer: Pacer;
  /** Longest a call waits in the pacer queue. Default 30 s. */
  queueMaxWaitMs?: number;
  /** `User-Agent` sent on every request. */
  userAgent?: string;
}

/** The canonical b-file URL of an A-number: `https://oeis.org/A######/b######.txt`. */
export function bFileUrl(aNumber: string): string {
  return `${ORIGIN}/${aNumber}/b${aNumber.slice(1)}.txt`;
}

/**
 * Byte charge for a cached raw `Uint8Array` chunk plus its string metadata. Charges raw bytes
 * directly instead of `heapCharge(JSON.stringify(bytes))`, which expands 1 MiB to ~32.4 MiB.
 */
export function fileChunkCharge(byteLength: number, metadataChars = 0): number {
  return byteLength + 2 * metadataChars + FILE_ENTRY_OVERHEAD_BYTES;
}

/** Discards an unread body so the connection is released. */
async function discard(res: Response): Promise<void> {
  await res.body?.cancel();
}

/** Reads a response body up to `max` bytes, cancelling the stream past the cap. */
async function readCapped(
  res: Response,
  max: number,
): Promise<{ bytes: Uint8Array; overflowed: boolean }> {
  if (!res.body) return { bytes: new Uint8Array(0), overflowed: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let overflowed = false;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
    if (size > max) {
      overflowed = true;
      await reader.cancel();
      break;
    }
  }
  const bytes = new Uint8Array(Math.min(size, max));
  let offset = 0;
  for (const chunk of chunks) {
    const take = Math.min(chunk.byteLength, bytes.length - offset);
    bytes.set(chunk.subarray(0, take), offset);
    offset += take;
    if (offset >= bytes.length) break;
  }
  return { bytes, overflowed };
}

/**
 * Reads a text body of at most `max` bytes. A longer body reads as empty, so each caller sends it
 * down its unreadable-body path: not a JSON record, no `Search:` line, not the sign-in text.
 */
async function readText(res: Response, max: number): Promise<string> {
  const { bytes, overflowed } = await readCapped(res, max);
  return overflowed ? '' : UTF8_DECODER.decode(bytes);
}

/**
 * Classifies a status outside a path's accept-list from the status code and headers alone: `429`
 * → RateLimited with `retryAfter`, `5xx` → ServiceUnavailable, `3xx` → InvalidRequest. The body is
 * discarded unread and the reason phrase dropped, so the message and data are server-written apart
 * from the `Retry-After` value.
 */
async function unexpectedStatus(res: Response): Promise<McpError> {
  await discard(res);
  const { code, data } = await httpErrorFromResponse(res, {
    service: 'OEIS',
    captureBody: false,
    ...(res.status === 429 && { data: { reason: 'upstream_rate_limited' } }),
  });
  const { statusText: _reasonPhrase, ...rest } = data ?? {};
  return new UnexpectedOeisStatus(code, `OEIS returned HTTP ${res.status}.`, rest);
}

/** An upstream HTTP failure, including statuses that map to a caller-input error code. */
class UnexpectedOeisStatus extends McpError {}

/** A `206` b-file range response whose ETag did not match page 0's pinned version. */
class MismatchedBFileEtag extends McpError {}

/** True when a failure on an optional/secondary part read may degrade rather than abort the call. */
function isOptionalPartFailure(err: unknown): err is McpError {
  return (
    err instanceof McpError &&
    (err.code === JsonRpcErrorCode.Timeout ||
      err.code === JsonRpcErrorCode.RateLimited ||
      err.code === JsonRpcErrorCode.ServiceUnavailable ||
      err instanceof UnexpectedOeisStatus)
  );
}

/** Classifies a later-part error into a partial-staging stop reason, or `undefined` to rethrow. */
function classifyStageStop(err: unknown): BFileStageStopReason | undefined {
  if (!(err instanceof McpError)) return;
  if (err instanceof MismatchedBFileEtag) return 'etag_changed';
  if (err.code === JsonRpcErrorCode.Timeout) return 'deadline';
  if (err.code === JsonRpcErrorCode.RateLimited) {
    return err.data?.reason === 'pacer_shed' ? 'pacer_shed' : 'upstream_error';
  }
  if (err.code === JsonRpcErrorCode.ServiceUnavailable || err instanceof UnexpectedOeisStatus) {
    return 'upstream_error';
  }
  return;
}

function headerInt(value: string | null): number | undefined {
  if (value === null) return;
  const n = Number(value.trim());
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

function parseHttpDateIso(value: string | undefined): string | undefined {
  if (!value) return;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

function strongEtag(res: Response): string | undefined {
  const raw = res.headers.get('etag')?.trim();
  return raw && !raw.startsWith('W/') && !raw.startsWith('w/') ? raw : undefined;
}

function parseContentRange(
  header: string | null,
): { end: number; start: number; total?: number } | undefined {
  if (!header) return;
  const match = CONTENT_RANGE.exec(header.trim());
  if (!match) return;
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) return;
  const rawTotal = match[3];
  if (rawTotal === '*') return { start, end };
  const total = Number(rawTotal);
  if (!Number.isSafeInteger(total) || total <= end) return;
  return { start, end, total };
}

function normalizeMediaType(header: string | null): string | undefined {
  if (!header) return;
  const semi = header.indexOf(';');
  const raw = (semi === -1 ? header : header.slice(0, semi)).trim().toLowerCase();
  return MIME_TOKEN.test(raw) ? raw : undefined;
}

function classifyFileMediaType(
  mime: string | undefined,
  isHtmlPath: boolean,
):
  | { contentType: string; kind: 'allow' }
  | { kind: 'html_interstitial' }
  | { contentType: string; kind: 'not_text' } {
  if (!mime) return { kind: 'not_text', contentType: 'unknown' };
  if (mime === 'text/html') {
    return isHtmlPath ? { kind: 'allow', contentType: mime } : { kind: 'html_interstitial' };
  }
  if (mime.startsWith('text/')) return { kind: 'allow', contentType: mime };
  if (ALLOWED_APPLICATION_TYPES.has(mime)) return { kind: 'allow', contentType: mime };
  if (
    mime.startsWith('application/') &&
    ((mime.endsWith('+json') && mime.length > 'application/+json'.length) ||
      (mime.endsWith('+xml') && mime.length > 'application/+xml'.length))
  ) {
    return { kind: 'allow', contentType: mime };
  }
  return { kind: 'not_text', contentType: mime };
}

function hasLeadingNullByte(bytes: Uint8Array): boolean {
  const end = Math.min(bytes.byteLength, BINARY_SNIFF_BYTES);
  for (let i = 0; i < end; i++) {
    if (bytes[i] === 0) return true;
  }
  return false;
}

function utf8SeqLength(lead: number): number {
  if (lead < 0x80) return 1;
  if (lead >= 0xc2 && lead <= 0xdf) return 2;
  if (lead >= 0xe0 && lead <= 0xef) return 3;
  if (lead >= 0xf0 && lead <= 0xf4) return 4;
  return 1;
}

/**
 * Computes the end length of a non-EOF byte window (`bytes.byteLength >= 1`). Prefers snapping
 * right after the last `\n` (`0x0A`); when no `\n` fits, backs off at most 3 bytes to avoid
 * splitting a trailing multi-byte UTF-8 character while keeping at least 1 byte so `nextOffset`
 * always advances past `offset`.
 */
function snapUtf8Boundary(bytes: Uint8Array): number {
  const len = bytes.byteLength;
  let idx = len - 1;
  while (idx >= 0 && len - 1 - idx < 3 && ((bytes[idx] ?? 0) & 0xc0) === 0x80) {
    idx--;
  }
  if (idx < 0) return len;
  const needed = utf8SeqLength(bytes[idx] ?? 0);
  const trailing = len - idx;
  if (trailing < needed && idx > 0) return idx;
  return len;
}

function snapSliceLength(bytes: Uint8Array): number {
  const lastLf = bytes.lastIndexOf(LINE_FEED);
  if (lastLf !== -1) return lastLf + 1;
  return snapUtf8Boundary(bytes);
}

function fileHeadKey(url: string): string {
  return `file:${url}`;
}

function filePartKey(url: string, partIndex: number, validator: string): string {
  return `file_part:${JSON.stringify([url, partIndex, validator])}`;
}

function fileHeadCharge(head: FileHead): number {
  const baseChars = head.url.length + head.aNumber.length;
  if (head.status === 'not_found') return fileChunkCharge(0, baseChars);
  if (head.status === 'not_text') {
    return fileChunkCharge(0, baseChars + head.contentType.length);
  }
  const metaChars =
    baseChars +
    head.contentType.length +
    (head.lastModified?.length ?? 0) +
    (head.modified?.length ?? 0) +
    (head.paging?.validator.length ?? 0);
  return fileChunkCharge(head.bytes.byteLength, metaChars);
}

function filePartCharge(url: string, validator: string, byteLength: number): number {
  return fileChunkCharge(byteLength, url.length + validator.length);
}

/**
 * Reads a linked file's part 0 from a `200`, `206`, or `404`. Checks `404` first (before
 * `Content-Type`, since OEIS 404 bodies are `text/html`), filters disallowed media types unread,
 * rejects `text/html` on non-HTML paths as retryable `upstream_unparseable`, sniffs the first
 * 8 KiB for NUL bytes, and pins later 1 MiB parts with `strongEtag ?? lastModified`.
 */
async function readFileHead(
  res: Response,
  parsedUrl: ParsedOeisFileUrl,
  fetchedAt: number,
): Promise<FileHead> {
  if (res.status === 404) {
    await discard(res);
    return {
      status: 'not_found',
      aNumber: parsedUrl.aNumber,
      url: parsedUrl.url,
      fetchedAt,
    };
  }
  const media = classifyFileMediaType(
    normalizeMediaType(res.headers.get('content-type')),
    parsedUrl.isHtmlPath,
  );
  if (media.kind === 'html_interstitial') {
    await discard(res);
    throw serviceUnavailable(
      'OEIS returned an HTML page in place of a linked text file, likely a maintenance page.',
      { reason: 'upstream_unparseable' },
    );
  }
  if (media.kind === 'not_text') {
    await discard(res);
    return {
      status: 'not_text',
      aNumber: parsedUrl.aNumber,
      url: parsedUrl.url,
      contentType: media.contentType,
      fetchedAt,
    };
  }

  const range =
    res.status === 206 ? parseContentRange(res.headers.get('content-range')) : undefined;
  if (
    res.status === 206 &&
    (range?.start !== 0 ||
      range.end >= FILE_PART_BYTES ||
      (range.total !== undefined && range.end !== Math.min(FILE_PART_BYTES, range.total) - 1))
  ) {
    await discard(res);
    throw serviceUnavailable(
      'OEIS answered a file range request with an unexpected Content-Range header.',
      { reason: 'upstream_unparseable' },
    );
  }

  const { bytes, overflowed } = await readCapped(res, FILE_PART_BYTES);
  const sizeInBytes =
    res.status === 206 ? range?.total : headerInt(res.headers.get('content-length'));
  if (
    (res.status === 206 &&
      range &&
      (overflowed || bytes.byteLength !== range.end - range.start + 1)) ||
    (res.status === 200 &&
      !overflowed &&
      sizeInBytes !== undefined &&
      bytes.byteLength !== sizeInBytes)
  ) {
    throw serviceUnavailable('OEIS answered a file request with a body of the wrong length.', {
      reason: 'upstream_unparseable',
    });
  }

  if (hasLeadingNullByte(bytes)) {
    return {
      status: 'not_text',
      aNumber: parsedUrl.aNumber,
      url: parsedUrl.url,
      contentType: media.contentType,
      binary: true,
      fetchedAt,
    };
  }

  const cut =
    overflowed ||
    (sizeInBytes !== undefined && sizeInBytes > bytes.byteLength) ||
    (res.status === 206 && sizeInBytes === undefined && bytes.byteLength === FILE_PART_BYTES);
  const rawLastModified = res.headers.get('last-modified')?.trim() || undefined;
  const modified = parseHttpDateIso(rawLastModified);
  const lastModified = modified !== undefined ? rawLastModified : undefined;
  const etag = strongEtag(res);
  const ranged =
    res.status === 206 || res.headers.get('accept-ranges')?.trim().toLowerCase() === 'bytes';
  const paging: FilePaging | undefined =
    cut && ranged && sizeInBytes !== undefined
      ? etag
        ? { size: sizeInBytes, validator: etag, validatorKind: 'etag' }
        : lastModified
          ? { size: sizeInBytes, validator: lastModified, validatorKind: 'last_modified' }
          : undefined
      : undefined;

  return {
    status: 'ok',
    aNumber: parsedUrl.aNumber,
    url: parsedUrl.url,
    contentType: media.contentType,
    bytes,
    cut,
    firstMibOnly: cut && !paging,
    fetchedAt,
    ...(sizeInBytes !== undefined && { sizeInBytes }),
    ...(modified !== undefined && { modified }),
    ...(lastModified !== undefined && { lastModified }),
    ...(paging !== undefined && { paging }),
  };
}

function parseRecordBody(text: string): SequenceRecord {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  if (!isRecord(body)) {
    throw serviceUnavailable(
      'OEIS returned a sequence page that is not a JSON record, likely a maintenance page.',
      { reason: 'upstream_unparseable' },
    );
  }
  return normalizeRecord(body);
}

/**
 * The `n a(n)` pairs of whole b-file lines, in order. A line is blank (whitespace only), a comment
 * (`#` its first non-blank character), or a pair with `n` a safe integer; any other line is skipped
 * and counted as malformed.
 */
function parsePairs(text: string): ParsedLines {
  const terms: BFileTerm[] = [];
  let malformedLines = 0;
  for (const line of text.split('\n')) {
    const match = BFILE_LINE.exec(line);
    const n = Number(match?.[1]);
    if (match && Number.isSafeInteger(n)) {
      terms.push({ n, value: match[2] ?? '' });
      continue;
    }
    const content = line.trim();
    if (content !== '' && !content.startsWith('#')) malformedLines++;
  }
  // Each value is a slice of `text`, and a cached slice keeps the whole decoded page alive.
  return { malformedLines, terms: JSON.parse(JSON.stringify(terms)) as BFileTerm[] };
}

/**
 * Pairs of a b-file's first page; a `cut` read drops its trailing partial line. A page read whole
 * that holds no pair is not a b-file: an empty body, comments only, or an error text served as one.
 */
function parseBFile(text: string, cut: boolean): ParsedLines {
  if (HTML_START.test(text)) {
    throw serviceUnavailable(
      'OEIS returned an HTML page in place of a b-file, likely a maintenance page.',
      {
        reason: 'upstream_unparseable',
      },
    );
  }
  const parsed = parsePairs(cut ? text.slice(0, text.lastIndexOf('\n') + 1) : text);
  if (!cut && parsed.terms.length === 0) {
    throw serviceUnavailable(
      'OEIS returned a b-file with no "n a(n)" line, likely an error or maintenance page.',
      { reason: 'upstream_unparseable' },
    );
  }
  return parsed;
}

/**
 * Reads a b-file's first page from a `200`, `206`, or `404`. A `200` is read from the stream up to
 * 1 MiB and then cancelled, so the cap holds either way. Later pages can be read when the file is
 * larger, its size is stated, it carries a strong ETag, and upstream serves byte ranges.
 */
async function readHead(res: Response, fetchedAt: number): Promise<BFileHead> {
  if (res.status === 404) {
    await discard(res);
    return { status: 'missing', read: { status: 'missing' } };
  }
  const { bytes, overflowed } = await readCapped(res, BFILE_PAGE_BYTES);
  const text = UTF8_DECODER.decode(bytes);
  if (SYNTHESIZED_BFILE.test(text)) return { status: 'missing', read: { status: 'missing' } };
  const sizeInBytes =
    res.status === 206
      ? headerInt(res.headers.get('content-range')?.split('/')[1] ?? null)
      : headerInt(res.headers.get('content-length'));
  const cut = overflowed || (sizeInBytes !== undefined && sizeInBytes > bytes.length);
  const { malformedLines, terms } = parseBFile(text, cut);
  const first = terms[0];
  const last = terms.at(-1);
  const rawLastModified = res.headers.get('last-modified')?.trim() || undefined;
  const bFileModified = parseHttpDateIso(rawLastModified);
  const lastModified = bFileModified !== undefined ? rawLastModified : undefined;
  const etag = res.headers.get('etag');
  const ranged =
    res.status === 206 || res.headers.get('accept-ranges')?.trim().toLowerCase() === 'bytes';
  const paging =
    cut && ranged && sizeInBytes !== undefined && etag !== null && !etag.startsWith('W/')
      ? { endByte: bytes.lastIndexOf(LINE_FEED) + 1, etag, size: sizeInBytes }
      : undefined;
  return {
    status: 'ok',
    fetchedAt,
    ...(lastModified !== undefined && { lastModified }),
    read: {
      status: 'ok',
      terms,
      ...(first && { firstIndex: first.n }),
      ...(last && { lastIndex: last.n }),
      ...(sizeInBytes !== undefined && { sizeInBytes }),
      ...(bFileModified !== undefined && { bFileModified }),
      cut,
      ...(cut && !paging && { firstMibOnly: true }),
      ...(malformedLines > 0 && { malformedLines }),
    },
    ...(paging && { paging }),
  };
}

/**
 * The whole lines of a page read from byte `start`. Its first line is always dropped: a range can
 * open mid-line, and the overlap makes that line whole in the previous page. A trailing partial line
 * is dropped too, unless the page ends the file. Lines ending before `BFILE_OVERLAP_BYTES` were
 * already whole in the previous page; `ownStartIndex` and `ownMalformedLines` mark the boundary so
 * sequential staging appends each line and counts each malformed line once.
 */
function parsePage(bytes: Uint8Array, start: number, final: boolean): BFilePage {
  const firstBreak = bytes.indexOf(LINE_FEED);
  const from = firstBreak === -1 ? bytes.length : firstBreak + 1;
  const to = Math.max(from, final ? bytes.length : bytes.lastIndexOf(LINE_FEED) + 1);
  const lastOverlapBreak = bytes.subarray(0, BFILE_OVERLAP_BYTES).lastIndexOf(LINE_FEED);
  const ownFrom = Math.max(from, lastOverlapBreak + 1);
  const overlap =
    ownFrom > from
      ? parsePairs(UTF8_DECODER.decode(bytes.subarray(from, ownFrom)))
      : { malformedLines: 0, terms: [] };
  const own = parsePairs(UTF8_DECODER.decode(bytes.subarray(ownFrom, to)));
  const malformedLines = overlap.malformedLines + own.malformedLines;
  const terms = overlap.terms.length ? overlap.terms.concat(own.terms) : own.terms;
  return {
    endByte: start + to,
    headLost: firstBreak === -1 || firstBreak >= BFILE_OVERLAP_BYTES,
    ownStartIndex: overlap.terms.length,
    ...(own.malformedLines > 0 && { ownMalformedLines: own.malformedLines }),
    startByte: start + from,
    terms,
    ...(malformedLines > 0 && { malformedLines }),
  };
}

/** Cache key of page `index` (≥ 1) of the version of a b-file with this ETag. */
function pageKey(aNumber: string, index: number, etag: string): string {
  return `bfile:${aNumber}:${index}:${etag}`;
}

/**
 * Where index `n` falls among the known pages: the page holding it, or the nearest pages known to
 * end before it (`below`) and to start after it (`above`, `lastPage + 1` when none does).
 */
function placeAmong(
  pages: ReadonlyMap<number, BFilePage>,
  n: number,
  lastPage: number,
): { holder: number } | { above: number; below: number } {
  let below = -1;
  let above = lastPage + 1;
  for (const [index, page] of pages) {
    const first = page.terms[0];
    const last = page.terms.at(-1);
    if (!first || !last) continue;
    if (first.n <= n && n <= last.n) return { holder: index };
    if (last.n < n) below = Math.max(below, index);
    else above = Math.min(above, index);
  }
  return { above, below };
}

/**
 * The page where the line for index `n` is expected to end (a page holds the lines that end in its
 * own bytes), extrapolated from the end of `page` nearer to `n` at the bytes per index of the tenth
 * of its pairs on that end.
 */
function expectedPage(page: BFilePage, n: number): number {
  const { terms } = page;
  const first = terms[0];
  const last = terms.at(-1);
  if (!first || !last) return 0;
  const forward = n > last.n;
  const k = Math.max(1, Math.floor(terms.length / 10));
  const run = forward ? terms.slice(-k) : terms.slice(0, k);
  let bytes = 0;
  for (const term of run) bytes += String(term.n).length + term.value.length + 2;
  // The run ends at `last` going forward and starts at `first` going back.
  const span = forward ? last.n - (run[0] ?? last).n : (run.at(-1) ?? first).n - first.n;
  const perIndex = bytes / (span + 1);
  const lineEnd = forward
    ? page.endByte + (n - last.n) * perIndex
    : page.startByte - (first.n - n - 1) * perIndex;
  return Math.floor((lineEnd - 1) / BFILE_PAGE_BYTES);
}

/** The unread page strictly between `below` and `above` nearest to `estimate`, if any. */
function pickPage(
  estimate: number,
  below: number,
  above: number,
  pages: ReadonlyMap<number, BFilePage>,
): number | undefined {
  const target = Math.min(above - 1, Math.max(below + 1, estimate));
  for (let step = 0; target - step > below || target + step < above; step++) {
    if (target + step < above && !pages.has(target + step)) return target + step;
    if (target - step > below && !pages.has(target - step)) return target - step;
  }
  return;
}

/** Reads the shared `/search` 403 body: the anonymous paging cap, or an edge refusal. */
async function searchRefusal(res: Response): Promise<McpError> {
  const body = (await readText(res, REFUSAL_MAX_BYTES)).trimStart();
  if (body.startsWith('Sign in to see search results')) {
    return validationError(
      'OEIS shows anonymous users only the first 110 results of a query; narrow the query instead of paging deeper.',
      { reason: 'result_window_exceeded' },
    );
  }
  return edgeRefusal();
}

function edgeRefusal(): McpError {
  return serviceUnavailable('oeis.org refused the request at its edge (HTTP 403).', {
    reason: 'upstream_refused',
    retryable: false,
  });
}

/** Client for oeis.org. Every upstream request is paced, retried within a deadline, and cached. */
export class OeisService {
  private readonly cache = new LruCache<CachedValue>(CACHE_MAX_BYTES);
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly now: () => number;
  private readonly pacer: Pacer;
  private readonly queueMaxWaitMs: number;
  private readonly userAgent: string;

  constructor(options: OeisServiceOptions) {
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.now = options.now ?? Date.now;
    this.pacer = options.pacer;
    this.queueMaxWaitMs = options.queueMaxWaitMs ?? DEFAULT_QUEUE_MAX_WAIT_MS;
    this.userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
  }

  /**
   * The cached record for an A-number while it is fresh (under 24 h old and not expired by a newer
   * search row), without any upstream request.
   * A peek: it leaves the entry's place in the LRU order alone.
   */
  getCachedRecord(aNumber: string): SequenceRecord | undefined {
    const cached = this.cache.peek(`record:${aNumber}`);
    return cached?.value.kind === 'record' && cached.expiresAt > this.now()
      ? cached.value.record
      : undefined;
  }

  /**
   * Fetches and normalizes one record. A cached record is served as-is for 24 h, or until a fresh
   * search row shows a later edit (see `search`); after that it is revalidated with
   * `If-Modified-Since` (a `304` refreshes it without a body). A `404` is remembered for 1 h, or
   * until a fresh search row lists the entry, so a repeated missing A-number makes no further
   * request. A record fetched or revalidated with a `bFileUrl` drops the A-number's cached b-file
   * miss, and one whose `modified` instant is strictly newer than a cached `ok` b-file's
   * `fetchedAt` expires that b-file head for `If-Modified-Since` revalidation on its next read.
   *
   * @returns The record, or `undefined` when OEIS answers `404` for the A-number.
   */
  async getRecord(
    aNumber: string,
    ctx: Context,
    options: UpstreamCallOptions = {},
  ): Promise<SequenceRecord | undefined> {
    const key = `record:${aNumber}`;
    const cached = this.cache.get(key);
    if (cached && cached.expiresAt > this.now()) {
      if (cached.value.kind === 'missing') {
        ctx.log.debug('OEIS record 404 cache hit', { aNumber });
        return;
      }
      if (cached.value.kind === 'record') {
        ctx.log.debug('OEIS record cache hit', { aNumber });
        return cached.value.record;
      }
    }
    const entry = cached?.value.kind === 'record' ? cached.value : undefined;

    const outcome = await this.call<RecordOutcome>(
      'getRecord',
      `${ORIGIN}/${aNumber}?fmt=json`,
      [200, 304, 404],
      entry?.lastModified ? { 'If-Modified-Since': entry.lastModified } : {},
      async (res) => {
        if (res.status === 404) {
          await discard(res);
          return { kind: 'missing' };
        }
        if (res.status === 304) {
          await discard(res);
          return { kind: 'not_modified' };
        }
        const lastModified = res.headers.get('last-modified') ?? undefined;
        return {
          kind: 'ok',
          record: parseRecordBody(await readText(res, RECORD_MAX_BYTES)),
          ...(lastModified && { lastModified }),
        };
      },
      ctx,
      options.deadlineMs,
    );

    if (outcome.kind === 'missing') {
      this.cache.set(key, MISSING, heapCharge(MISSING), this.now() + MISSING_TTL_MS);
      return;
    }
    const fresh = outcome.kind === 'ok' ? outcome : entry;
    if (!fresh) {
      throw serviceUnavailable('OEIS answered 304 Not Modified to a request with no cached copy.', {
        reason: 'upstream_unparseable',
      });
    }
    // A record that lists the b-file outranks a cached miss (never a cached file).
    const bFile = fresh.record.bFileUrl ? this.cache.peek(`bfile:${aNumber}`) : undefined;
    if (bFile?.value.kind === 'bfile' && bFile.value.head.read.status === 'missing') {
      this.cache.delete(`bfile:${aNumber}`);
    }
    this.expireOutdatedFiles(aNumber, fresh.record.modified);
    this.expireOutdatedBFile(aNumber, fresh.record.modified);
    this.cache.set(
      key,
      {
        kind: 'record',
        record: fresh.record,
        ...(fresh.lastModified && { lastModified: fresh.lastModified }),
      },
      heapCharge(fresh.record),
      this.now() + RECORD_TTL_MS,
    );
    return fresh.record;
  }

  /**
   * Runs one `/search?fmt=text` query and parses the page. Pages are cached for 1 h. A freshly
   * fetched page also expires each cached record or `404` its rows prove outdated (see
   * `expireOutdatedRecords`).
   */
  async search(
    params: SearchParams,
    ctx: Context,
    options: UpstreamCallOptions = {},
  ): Promise<SearchPage> {
    const key = `search:${JSON.stringify([params.q, params.sort, params.start])}`;
    const cached = this.cache.get(key);
    if (cached && cached.value.kind === 'search' && cached.expiresAt > this.now()) {
      ctx.log.debug('OEIS search cache hit', { q: params.q, start: params.start });
      return cached.value.page;
    }

    const query = [
      `q=${encodeURIComponent(params.q)}`,
      'fmt=text',
      ...(params.start > 0 ? [`start=${params.start}`] : []),
      ...(params.sort !== 'relevance' ? [`sort=${params.sort}`] : []),
    ].join('&');
    const page = await this.call(
      'search',
      `${ORIGIN}/search?${query}`,
      [200, 403],
      {},
      async (res) => {
        if (res.status === 403) throw await searchRefusal(res);
        return parseSearchText(await readText(res, SEARCH_MAX_BYTES));
      },
      ctx,
      options.deadlineMs,
    );
    this.cache.set(key, { kind: 'search', page }, heapCharge(page), this.now() + SEARCH_TTL_MS);
    this.expireOutdatedRecords(page.rows);
    return page;
  }

  /**
   * Expires what a page's rows prove outdated, so the next read asks OEIS again: a remembered
   * `404` for an entry a row lists, a record a row shows a later edit for, and cached `ok`
   * b-file / linked-file heads whose `fetchedAt` precedes the row's `modified` instant (each later
   * read revalidates with `If-Modified-Since`). Makes no request, and leaves an entry alone when
   * the edit time is absent or unreadable.
   */
  private expireOutdatedRecords(rows: readonly SequenceSummary[]): void {
    for (const { aNumber, modified } of rows) {
      this.expireOutdatedFiles(aNumber, modified);
      this.expireOutdatedBFile(aNumber, modified);
      const cached = this.cache.peek(`record:${aNumber}`);
      if (!cached) continue;
      const { value } = cached;
      const outdated =
        value.kind === 'missing' ||
        (value.kind === 'record' &&
          modified !== undefined &&
          value.record.modified !== undefined &&
          Date.parse(modified) > Date.parse(value.record.modified));
      if (outdated) cached.expiresAt = this.now();
    }
  }

  /**
   * Expires a cached `ok` b-file head for `aNumber` (`expiresAt = now`, retaining it in the LRU for
   * `If-Modified-Since` revalidation) when a freshly fetched/revalidated record or freshly fetched
   * search row reports a valid `modified` timestamp strictly newer than the head's `fetchedAt`.
   * Cache hits must never call this; `missing` b-file heads keep their own `bFileUrl` rule.
   */
  private expireOutdatedBFile(aNumber: string, modified: string | undefined): void {
    if (modified === undefined) return;
    const modifiedMs = Date.parse(modified);
    if (!Number.isFinite(modifiedMs)) return;
    const cached = this.cache.peek(`bfile:${aNumber}`);
    if (
      cached?.value.kind === 'bfile' &&
      cached.value.head.status === 'ok' &&
      modifiedMs > cached.value.head.fetchedAt
    ) {
      cached.expiresAt = this.now();
    }
  }

  /**
   * Expires cached linked file heads for `aNumber` when a freshly fetched/revalidated record or
   * freshly fetched search row reports a valid `modified` timestamp strictly newer than each head's
   * `fetchedAt`. Cache hits must never call this.
   */
  private expireOutdatedFiles(aNumber: string, modified: string | undefined): void {
    if (modified === undefined) return;
    const modifiedMs = Date.parse(modified);
    if (!Number.isFinite(modifiedMs)) return;
    const now = this.now();
    for (const [, entry] of this.cache.entries()) {
      if (entry.value.kind !== 'file') continue;
      const { head } = entry.value;
      if (head.aNumber === aNumber && modifiedMs > head.fetchedAt) {
        entry.expiresAt = now;
      }
    }
  }

  /**
   * Reads a slice of one contributor-linked text file under `https://oeis.org/A######/<file>`.
   * Reads part 0 first (revalidating stale `ok` heads with `If-Modified-Since`), then at most two
   * 1 MiB parts (`startPart`, optional `startPart + 1`) pinned with `If-Range` (`strong ETag ??
   * Last-Modified`), sharing one call deadline. Raw `Uint8Array` chunks are cached in the LRU by
   * raw byte length.
   */
  async readFile(
    parsedUrl: ParsedOeisFileUrl,
    ctx: Context,
    options: ReadFileOptions = {},
  ): Promise<FileRead> {
    ctx.signal.throwIfAborted();
    const startedAt = Date.now();
    const deadlineMs = options.deadlineMs ?? DEFAULT_DEADLINE_MS;
    const remainingMs = () => Math.max(0, deadlineMs - (Date.now() - startedAt));
    const offset = Math.max(0, Math.trunc(options.offset ?? 0));
    const limit = Math.min(
      MAX_FILE_LIMIT_BYTES,
      Math.max(1, Math.trunc(options.limit ?? DEFAULT_FILE_LIMIT_BYTES)),
    );

    const head = await this.getFileHead(parsedUrl, ctx, remainingMs());
    return this.sliceFile(parsedUrl, head, offset, limit, ctx, remainingMs);
  }

  private cacheFileHead(head: FileHead): void {
    const ttl = head.status === 'not_found' ? MISSING_TTL_MS : FILE_TTL_MS;
    this.cache.set(
      fileHeadKey(head.url),
      { kind: 'file', head },
      fileHeadCharge(head),
      head.fetchedAt + ttl,
    );
  }

  private refreshFilePartTtls(url: string, validator: string, expiresAt: number): void {
    for (const [, entry] of this.cache.entries()) {
      if (
        entry.value.kind === 'file_part' &&
        entry.value.url === url &&
        entry.value.validator === validator
      ) {
        entry.expiresAt = expiresAt;
      }
    }
  }

  private async getFileHead(
    parsedUrl: ParsedOeisFileUrl,
    ctx: Context,
    deadlineMs: number,
  ): Promise<FileHead> {
    const key = fileHeadKey(parsedUrl.url);
    const cached = this.cache.get(key);
    if (cached?.value.kind === 'file' && cached.expiresAt > this.now()) {
      ctx.log.debug('OEIS linked file cache hit', { url: parsedUrl.url });
      return cached.value.head;
    }
    const staleOk =
      cached?.value.kind === 'file' && cached.value.head.status === 'ok'
        ? cached.value.head
        : undefined;

    const outcome = await this.call<FileHeadOutcome>(
      'readFile',
      parsedUrl.url,
      [200, 206, 304, 404],
      {
        ...UNENCODED,
        Range: `bytes=0-${FILE_PART_BYTES - 1}`,
        ...(staleOk?.lastModified && { 'If-Modified-Since': staleOk.lastModified }),
      },
      async (res) => {
        if (res.status === 304) {
          await discard(res);
          return { kind: 'not_modified' };
        }
        return { kind: 'head', head: await readFileHead(res, parsedUrl, this.now()) };
      },
      ctx,
      deadlineMs,
    );

    if (outcome.kind === 'not_modified') {
      if (!staleOk?.lastModified) {
        throw serviceUnavailable(
          'OEIS answered 304 Not Modified to a request with no cached copy.',
          {
            reason: 'upstream_unparseable',
          },
        );
      }
      const refreshedAt = this.now();
      const refreshed: FileHead = { ...staleOk, fetchedAt: refreshedAt };
      this.cacheFileHead(refreshed);
      if (refreshed.paging) {
        this.refreshFilePartTtls(
          refreshed.url,
          refreshed.paging.validator,
          refreshedAt + FILE_TTL_MS,
        );
      }
      return refreshed;
    }

    this.cacheFileHead(outcome.head);
    return outcome.head;
  }

  private async sliceFile(
    parsedUrl: ParsedOeisFileUrl,
    initialHead: FileHead,
    offset: number,
    limit: number,
    ctx: Context,
    remainingMs: () => number,
  ): Promise<FileRead> {
    let head = initialHead;
    let versionRetries = 0;

    while (true) {
      if (head.status === 'not_found') return { status: 'not_found' };
      if (head.status === 'not_text') {
        return {
          status: 'not_text',
          contentType: head.contentType,
          ...(head.binary && { binary: true }),
        };
      }

      const base = {
        status: 'ok' as const,
        url: head.url,
        aNumber: head.aNumber,
        contentType: head.contentType,
        ...(head.sizeInBytes !== undefined && { sizeInBytes: head.sizeInBytes }),
        ...(head.modified !== undefined && { modified: head.modified }),
        ...(head.firstMibOnly && { firstMibOnly: true as const }),
        offset,
      };

      const knownTotal = head.sizeInBytes ?? (!head.cut ? head.bytes.byteLength : undefined);
      if (knownTotal !== undefined && offset >= knownTotal) {
        return {
          ...base,
          text: '',
          shownBytes: 0,
          ...(offset > 0 && { pastEnd: true as const }),
        };
      }

      const finishSlice = (
        windowBytes: Uint8Array,
        reachedEnd: boolean,
        extra?: { arbitraryCut?: boolean; nextPartUnavailable?: true },
      ): FileRead => {
        const sliceLen = reachedEnd
          ? extra?.arbitraryCut
            ? snapUtf8Boundary(windowBytes)
            : windowBytes.byteLength
          : snapSliceLength(windowBytes);
        return {
          ...base,
          text: UTF8_DECODER.decode(windowBytes.subarray(0, sliceLen)),
          shownBytes: sliceLen,
          ...(!reachedEnd && { nextOffset: offset + sliceLen }),
          ...(extra?.nextPartUnavailable && { nextPartUnavailable: true as const }),
        };
      };

      const { paging } = head;
      if (!paging) {
        if (offset >= head.bytes.byteLength) {
          return { ...base, text: '', shownBytes: 0 };
        }
        const end = Math.min(offset + limit, head.bytes.byteLength);
        return finishSlice(head.bytes.subarray(offset, end), end >= head.bytes.byteLength, {
          arbitraryCut: head.cut,
        });
      }

      const startPart = Math.floor(offset / FILE_PART_BYTES);
      const startPartOffset = offset - startPart * FILE_PART_BYTES;
      const wantEnd = Math.min(offset + limit, paging.size);
      const endPart = Math.floor((wantEnd - 1) / FILE_PART_BYTES);

      let partA: Uint8Array;
      if (startPart === 0) {
        partA = head.bytes;
      } else {
        const cachedPart = this.cache.get(filePartKey(head.url, startPart, paging.validator));
        if (cachedPart?.value.kind === 'file_part' && cachedPart.expiresAt > this.now()) {
          ctx.log.debug('OEIS linked file part cache hit', { url: head.url, part: startPart });
          partA = cachedPart.value.bytes;
        } else {
          const fetched = await this.readFilePart(parsedUrl, paging, startPart, ctx, remainingMs());
          if ('changed' in fetched) {
            if (versionRetries >= FILE_MAX_VERSION_RETRIES) {
              throw serviceUnavailable(
                'OEIS linked file changed repeatedly while reading a byte range.',
                { reason: 'upstream_unparseable', retryable: false },
              );
            }
            versionRetries++;
            head = fetched.changed;
            continue;
          }
          partA = fetched.bytes;
        }
      }

      if (endPart === startPart) {
        return finishSlice(
          partA.subarray(startPartOffset, startPartOffset + (wantEnd - offset)),
          wantEnd >= paging.size,
        );
      }

      const firstChunk = partA.subarray(startPartOffset);
      let partB: Uint8Array | undefined;
      const cachedNext = this.cache.get(filePartKey(head.url, endPart, paging.validator));
      if (cachedNext?.value.kind === 'file_part' && cachedNext.expiresAt > this.now()) {
        ctx.log.debug('OEIS linked file part cache hit', { url: head.url, part: endPart });
        partB = cachedNext.value.bytes;
      } else {
        const deadline = remainingMs();
        if (deadline > 1) {
          try {
            const fetchedNext = await this.readFilePart(parsedUrl, paging, endPart, ctx, deadline);
            ctx.signal.throwIfAborted();
            if ('bytes' in fetchedNext) {
              partB = fetchedNext.bytes;
            }
            // A `{ changed }` replacement is already cached for the next call; keep this snapshot.
          } catch (err) {
            ctx.signal.throwIfAborted();
            if (!isOptionalPartFailure(err)) throw err;
            ctx.log.debug('OEIS optional linked file part unavailable', {
              url: head.url,
              part: endPart,
              code: err.code,
            });
          }
        }
      }

      if (partB) {
        const needFromB = wantEnd - endPart * FILE_PART_BYTES;
        const combined = new Uint8Array(firstChunk.byteLength + needFromB);
        combined.set(firstChunk, 0);
        combined.set(partB.subarray(0, needFromB), firstChunk.byteLength);
        return finishSlice(combined, wantEnd >= paging.size);
      }

      return finishSlice(firstChunk, false, { nextPartUnavailable: true });
    }
  }

  private async readFilePart(
    parsedUrl: ParsedOeisFileUrl,
    paging: FilePaging,
    partIndex: number,
    ctx: Context,
    deadlineMs: number,
  ): Promise<{ bytes: Uint8Array } | { changed: FileHead }> {
    const start = partIndex * FILE_PART_BYTES;
    const end = Math.min((partIndex + 1) * FILE_PART_BYTES, paging.size) - 1;
    const expectedLength = end - start + 1;
    const outcome = await this.call<{ bytes: Uint8Array } | { changed: FileHead }>(
      'readFilePart',
      parsedUrl.url,
      [200, 206, 404],
      { ...UNENCODED, Range: `bytes=${start}-${end}`, 'If-Range': paging.validator },
      async (res) => {
        if (res.status !== 206) {
          return { changed: await readFileHead(res, parsedUrl, this.now()) };
        }
        const mimeHeader = res.headers.get('content-type');
        if (mimeHeader !== null) {
          const media = classifyFileMediaType(normalizeMediaType(mimeHeader), parsedUrl.isHtmlPath);
          if (media.kind === 'html_interstitial') {
            await discard(res);
            throw serviceUnavailable(
              'OEIS returned an HTML page in place of a linked text file, likely a maintenance page.',
              { reason: 'upstream_unparseable' },
            );
          }
        }
        const rangeMatches =
          res.headers.get('content-range')?.trim() === `bytes ${start}-${end}/${paging.size}`;
        const respValidator =
          paging.validatorKind === 'etag'
            ? (res.headers.get('etag')?.trim() ?? null)
            : (res.headers.get('last-modified')?.trim() ?? null);
        if (!rangeMatches || (respValidator !== null && respValidator !== paging.validator)) {
          await discard(res);
          const cached = this.cache.peek(fileHeadKey(parsedUrl.url))?.value;
          if (
            cached?.kind === 'file' &&
            cached.head.status === 'ok' &&
            cached.head.paging === paging
          ) {
            this.cache.delete(fileHeadKey(parsedUrl.url));
          }
          throw serviceUnavailable(
            'OEIS answered a file range request from another range or version of the file.',
            { reason: 'upstream_unparseable', retryable: false },
          );
        }
        const { bytes, overflowed } = await readCapped(res, expectedLength);
        if (overflowed || bytes.byteLength !== expectedLength) {
          throw serviceUnavailable(
            'OEIS answered a file range request with a body of the wrong length.',
            { reason: 'upstream_unparseable' },
          );
        }
        return { bytes };
      },
      ctx,
      deadlineMs,
    );
    ctx.signal.throwIfAborted();
    if ('changed' in outcome) {
      this.cacheFileHead(outcome.changed);
      return outcome;
    }
    this.cache.set(
      filePartKey(parsedUrl.url, partIndex, paging.validator),
      { kind: 'file_part', bytes: outcome.bytes, url: parsedUrl.url, validator: paging.validator },
      filePartCharge(parsedUrl.url, paging.validator, outcome.bytes.byteLength),
      this.now() + FILE_TTL_MS,
    );
    return outcome;
  }

  /**
   * Reads an entry's b-file from its canonical path. The first page, bytes 0 to 1 MiB − 1, is read on
   * every call. The service seeks to `fromIndex` and may read one adjacent page to fill a short
   * slice. Pages are cached for 7 days (or until a freshly fetched/revalidated record or search row
   * shows a newer `modified` instant): the first under the A-number, a later one under its index
   * and the first page's ETag. Stale `ok` heads carrying a `Last-Modified` validator revalidate
   * with `If-Modified-Since` (a `304` refreshes `fetchedAt`, the head TTL, and cached same-ETag
   * later-page TTLs). A miss is cached as long, unless `getRecord` drops it on a record that lists
   * the b-file.
   *
   * @returns `{ status: 'missing' }` when the entry has no b-file: OEIS answers `404`, or `200` with
   *   a file it synthesized from the data line.
   * @throws {McpError} `ServiceUnavailable` with `reason: 'upstream_unparseable'`, retried and never
   *   cached, when the first page is HTML, or is read whole and holds no pair.
   */
  async getBFile(aNumber: string, ctx: Context, options: BFileOptions = {}): Promise<BFileRead> {
    ctx.signal.throwIfAborted();
    const startedAt = Date.now();
    const deadlineMs = options.deadlineMs ?? DEFAULT_DEADLINE_MS;
    const remainingMs = () => Math.max(0, deadlineMs - (Date.now() - startedAt));

    const head = await this.getBFileHead(aNumber, ctx, remainingMs());
    return this.locate(aNumber, head, options, ctx, remainingMs);
  }

  /**
   * Reads an entry's b-file sequentially from page 0 across cached and paced 1 MiB parts within
   * one call deadline for DataCanvas staging. Deduplicates the 4 KiB overlap between adjacent
   * parts and pins every later part to page 0's strong ETag. If a later part cannot be read
   * (`first_mib_only`, `etag_changed`, `pacer_shed`, `deadline`, or `upstream_error`), returns the
   * consistent prefix read so far with `stageComplete: false` and `stagedThrough`. Failures on
   * part 0 and caller cancellation always propagate.
   */
  async readBFileForStaging(
    aNumber: string,
    ctx: Context,
    options: BFileStageOptions = {},
  ): Promise<BFileStageRead> {
    ctx.signal.throwIfAborted();
    const startedAt = Date.now();
    const deadlineMs = options.deadlineMs ?? DEFAULT_DEADLINE_MS;
    const remainingMs = () => Math.max(0, deadlineMs - (Date.now() - startedAt));

    const head = await this.getBFileHead(aNumber, ctx, remainingMs());
    if (head.status === 'missing') return { status: 'missing' };

    const { paging, read } = head;
    const baseMeta = {
      ...(read.bFileModified !== undefined && { bFileModified: read.bFileModified }),
      ...(read.sizeInBytes !== undefined && { sizeInBytes: read.sizeInBytes }),
    };

    if (!paging) {
      const common = {
        status: 'ok' as const,
        terms: [...read.terms],
        ...(read.firstIndex !== undefined && { firstIndex: read.firstIndex }),
        ...(read.lastIndex !== undefined && { lastIndex: read.lastIndex }),
        ...(read.malformedLines && { malformedLines: read.malformedLines }),
        ...baseMeta,
      };
      return read.cut
        ? {
            ...common,
            stageComplete: false,
            stopReason: 'first_mib_only',
            cut: true,
            ...(read.lastIndex !== undefined && { stagedThrough: read.lastIndex }),
          }
        : { ...common, stageComplete: true, cut: false };
    }

    const lastPage = Math.floor((paging.size - 1) / BFILE_PAGE_BYTES);
    const terms: BFileTerm[] = [...read.terms];
    let malformedLines = read.malformedLines ?? 0;
    let skippedLine = false;
    let stopReason: BFileStageStopReason | undefined;

    for (let index = 1; index <= lastPage; index++) {
      ctx.signal.throwIfAborted();

      const key = pageKey(aNumber, index, paging.etag);
      const cached = this.cache.get(key);
      let page: BFilePage;
      if (cached?.value.kind === 'bfile_page' && cached.expiresAt > this.now()) {
        ctx.log.debug('OEIS b-file stage part cache hit', { aNumber, index });
        page = cached.value.page;
      } else {
        const left = remainingMs();
        if (left <= 1) {
          stopReason = 'deadline';
          break;
        }
        let fetched: BFilePage | BFileHead;
        try {
          fetched = await this.readPage(aNumber, paging, index, ctx, left);
        } catch (err) {
          ctx.signal.throwIfAborted();
          const reason = classifyStageStop(err);
          if (!reason) throw err;
          ctx.log.debug('OEIS b-file staging stopped early', {
            aNumber,
            index,
            stopReason: reason,
            code: err instanceof McpError ? err.code : undefined,
          });
          stopReason = reason;
          break;
        }
        ctx.signal.throwIfAborted();
        if ('read' in fetched) {
          // Upstream answered 200 or 404 (If-Range mismatch): readPage cached the new head.
          // Stop here so staged rows never mix two versions of the b-file.
          stopReason = 'etag_changed';
          break;
        }
        page = fetched;
      }

      for (let i = page.ownStartIndex; i < page.terms.length; i++) {
        const term = page.terms[i];
        if (term) terms.push(term);
      }
      if (page.ownMalformedLines) malformedLines += page.ownMalformedLines;
      if (page.headLost) skippedLine = true;
    }

    const firstIndex = terms[0]?.n;
    const lastIndex = terms.at(-1)?.n;
    const common = {
      status: 'ok' as const,
      terms,
      ...(firstIndex !== undefined && { firstIndex }),
      ...(lastIndex !== undefined && { lastIndex }),
      ...(malformedLines > 0 && { malformedLines }),
      ...(skippedLine && { skippedLine: true as const }),
      sizeInBytes: paging.size,
      ...(read.bFileModified !== undefined && { bFileModified: read.bFileModified }),
    };

    if (stopReason !== undefined) {
      return {
        ...common,
        stageComplete: false,
        stopReason,
        cut: true,
        ...(lastIndex !== undefined && { stagedThrough: lastIndex }),
      };
    }

    return {
      ...common,
      stageComplete: true,
      cut: false,
    };
  }

  private async getBFileHead(
    aNumber: string,
    ctx: Context,
    deadlineMs: number,
  ): Promise<BFileHead> {
    const cached = this.cache.get(`bfile:${aNumber}`);
    if (cached?.value.kind === 'bfile' && cached.expiresAt > this.now()) {
      ctx.log.debug('OEIS b-file cache hit', { aNumber });
      return cached.value.head;
    }
    const staleOk =
      cached?.value.kind === 'bfile' && cached.value.head.status === 'ok'
        ? cached.value.head
        : undefined;
    const ifModifiedSince = staleOk?.lastModified;
    const outcome = await this.call<BFileHeadOutcome>(
      'getBFile',
      bFileUrl(aNumber),
      [200, 206, 304, 404],
      {
        ...UNENCODED,
        Range: `bytes=0-${BFILE_PAGE_BYTES - 1}`,
        ...(ifModifiedSince && { 'If-Modified-Since': ifModifiedSince }),
      },
      async (res) => {
        if (res.status === 304) {
          await discard(res);
          const rawLastModified = res.headers.get('last-modified')?.trim() || undefined;
          return {
            kind: 'not_modified',
            ...(rawLastModified !== undefined && { lastModified: rawLastModified }),
          };
        }
        return { kind: 'head', head: await readHead(res, this.now()) };
      },
      ctx,
      deadlineMs,
    );
    if (outcome.kind === 'not_modified') {
      if (!staleOk || !ifModifiedSince) {
        throw serviceUnavailable(
          'OEIS answered 304 Not Modified to a request with no cached copy.',
          { reason: 'upstream_unparseable' },
        );
      }
      const refreshedAt = this.now();
      const responseBFileModified = parseHttpDateIso(outcome.lastModified);
      const takeResponseLm =
        responseBFileModified !== undefined &&
        (staleOk.read.bFileModified === undefined ||
          Date.parse(responseBFileModified) >= Date.parse(staleOk.read.bFileModified));
      const nextLastModified = takeResponseLm ? outcome.lastModified : staleOk.lastModified;
      const bFileModified = takeResponseLm ? responseBFileModified : staleOk.read.bFileModified;
      const head: BFileOkHead = {
        ...staleOk,
        fetchedAt: refreshedAt,
        ...(nextLastModified !== undefined && { lastModified: nextLastModified }),
        read: {
          ...staleOk.read,
          ...(bFileModified !== undefined && { bFileModified }),
        },
      };
      this.cacheHead(aNumber, head);
      if (head.paging) {
        this.refreshBFilePageTtls(aNumber, head.paging.etag, refreshedAt + BFILE_TTL_MS);
      }
      return head;
    }
    this.cacheHead(aNumber, outcome.head);
    return outcome.head;
  }

  /** Releases the pacer: clears its timer and rejects queued waiters. */
  dispose(): void {
    this.pacer.dispose();
  }

  private cacheHead(aNumber: string, head: BFileHead): void {
    const expiresAt = (head.status === 'ok' ? head.fetchedAt : this.now()) + BFILE_TTL_MS;
    this.cache.set(`bfile:${aNumber}`, { kind: 'bfile', head }, heapCharge(head), expiresAt);
  }

  private refreshBFilePageTtls(aNumber: string, etag: string, expiresAt: number): void {
    for (const [, entry] of this.cache.entries()) {
      if (
        entry.value.kind === 'bfile_page' &&
        entry.value.aNumber === aNumber &&
        entry.value.etag === etag
      ) {
        entry.expiresAt = expiresAt;
      }
    }
  }

  /**
   * Answers `fromIndex` (the first page when it is unset) from the page of a b-file that holds it. A
   * `200` to a page request means the file changed: its first page replaced the cached one, and the
   * search restarts from it with the reads left, so one answer never mixes two versions of a file.
   */
  private async locate(
    aNumber: string,
    head: BFileHead,
    options: BFileOptions,
    ctx: Context,
    remainingMs: () => number,
  ): Promise<BFileRead> {
    const budget = { reads: 0 };
    let current = head;
    while (true) {
      const step = await this.searchPages(aNumber, current, options, budget, ctx, remainingMs);
      if ('answer' in step) return step.answer;
      current = step.changed;
    }
  }

  /**
   * Finds the page holding `fromIndex` among the pages known for this version of the file (the
   * first page and any cached ones), reading more until one holds it, the file is known to end
   * before it, or the call's page reads are spent. Each read is picked by extrapolating bytes per
   * index from the page just read (at first, the furthest known page below `fromIndex`), kept
   * strictly between the nearest pages known to end before and to start after it. When `fromIndex`
   * falls between two pages with no unread page between them (a gap in the file's indices, a
   * skipped long line, or pages holding no pairs), the answer starts at the later page's first pair,
   * or reports the file's end when no later page holds one. An unset `fromIndex`, or one inside the
   * first page, is answered from the first page; `lastIndex` and `cut` still describe every page
   * known.
   */
  private async searchPages(
    aNumber: string,
    head: BFileHead,
    { fromIndex, limit }: BFileOptions,
    budget: { reads: number },
    ctx: Context,
    remainingMs: () => number,
  ): Promise<{ answer: BFileRead } | { changed: BFileHead }> {
    const { read, paging } = head;
    if (read.status !== 'ok' || !paging) return { answer: read };
    const lastPage = Math.floor((paging.size - 1) / BFILE_PAGE_BYTES);
    const pages = new Map<number, BFilePage>([
      [
        0,
        {
          endByte: paging.endByte,
          headLost: false,
          ...(read.malformedLines && {
            malformedLines: read.malformedLines,
            ownMalformedLines: read.malformedLines,
          }),
          ownStartIndex: 0,
          startByte: 0,
          terms: read.terms,
        },
      ],
    ]);
    for (let index = 1; index <= lastPage; index++) {
      const cached = this.cache.peek(pageKey(aNumber, index, paging.etag));
      if (cached?.value.kind === 'bfile_page' && cached.expiresAt > this.now()) {
        pages.set(index, cached.value.page);
      }
    }
    const answer = async (served?: number, skippedLine = false) => {
      const first = this.pageRead(aNumber, read, paging, pages, served, skippedLine);
      const tail = first.terms.at(-1);
      if (limit === undefined || served === undefined || served >= lastPage || !tail) {
        return { answer: first };
      }
      const begin = fromIndex === undefined ? 0 : first.terms.findIndex(({ n }) => n >= fromIndex);
      if (begin < 0 || first.terms.length - begin >= limit) return { answer: first };

      const index = served + 1;
      const nextIndex = tail.n + 1;
      const partial = (nextPart?: BFilePage) => ({
        answer: {
          ...first,
          // A cached final part can contain malformed lines after the last known pair.
          cut: first.cut || first.lastIndex === tail.n,
          nextIndex,
          nextPartUnavailable: true,
          ...(nextPart?.malformedLines && { nextPartMalformedLines: nextPart.malformedLines }),
          ...(nextPart?.headLost && { nextPartSkippedLine: true }),
        } satisfies BFileOk,
      });
      let next: BFilePage | BFileHead | undefined = pages.get(index);
      if (next) {
        this.cache.get(pageKey(aNumber, index, paging.etag));
      } else {
        const deadlineMs = remainingMs();
        if (deadlineMs === 0) return partial();
        try {
          next = await this.readPage(aNumber, paging, index, ctx, deadlineMs);
        } catch (err) {
          ctx.signal.throwIfAborted();
          if (!isOptionalPartFailure(err)) throw err;
          ctx.log.debug('OEIS optional b-file part unavailable', {
            aNumber,
            index,
            code: err.code,
          });
          return partial();
        }
      }
      ctx.signal.throwIfAborted();
      // A replacement is already cached for the next call. Keep this call's original snapshot.
      if ('read' in next) return partial();
      const added = next.terms.filter(({ n }) => n >= nextIndex);
      const nextPartMalformedLines = next.malformedLines;
      if (next.headLost || (added.length ? added[0]?.n !== nextIndex : nextPartMalformedLines)) {
        return partial(next);
      }
      pages.set(index, next);
      const terms = added.length ? first.terms.concat(added) : first.terms;
      return {
        answer: {
          ...this.pageRead(aNumber, read, paging, pages, served, skippedLine, terms),
          ...(nextPartMalformedLines && { nextPartMalformedLines }),
        },
      };
    };
    if (read.lastIndex === undefined || fromIndex === undefined || fromIndex <= read.lastIndex) {
      return answer(0);
    }

    let justRead: BFilePage | undefined;
    while (true) {
      const place = placeAmong(pages, fromIndex, lastPage);
      if ('holder' in place) return answer(place.holder);
      const { above, below } = place;
      let unread = false;
      for (let index = below + 1; index < above && !unread; index++) unread = !pages.has(index);
      // Every page between holds no pairs: the file ends, or its indices skip, before fromIndex.
      if (!unread) {
        return above > lastPage
          ? answer(below)
          : answer(above, pages.get(above)?.headLost === true);
      }
      const source = justRead?.terms.length ? justRead : pages.get(below);
      const pick =
        source && budget.reads < BFILE_MAX_PAGE_READS
          ? pickPage(expectedPage(source, fromIndex), below, above, pages)
          : undefined;
      if (pick === undefined) return answer();
      budget.reads++;
      const page = await this.readPage(aNumber, paging, pick, ctx, remainingMs());
      if ('read' in page) return { changed: page };
      pages.set(pick, page);
      justRead = page;
    }
  }

  /**
   * The read answering from known page `served`, or with no pairs when `fromIndex` was not reached.
   * `lastIndex` is the highest n of any known page, and `cut` holds while a page after the last one
   * holding pairs is unread, so a final page whose pairs all lie in the overlap, or that holds none,
   * still ends the file.
   */
  private pageRead(
    aNumber: string,
    first: BFileOk,
    paging: NonNullable<BFileHead['paging']>,
    pages: ReadonlyMap<number, BFilePage>,
    served: number | undefined,
    skippedLine: boolean,
    joinedTerms?: BFileTerm[],
  ): BFileOk {
    let lastIndex: number | undefined;
    let reachedPage = -1;
    for (const [index, page] of pages) {
      const n = page.terms.at(-1)?.n;
      if (n === undefined) continue;
      lastIndex = Math.max(lastIndex ?? n, n);
      reachedPage = Math.max(reachedPage, index);
    }
    const lastPage = Math.floor((paging.size - 1) / BFILE_PAGE_BYTES);
    let cut = false;
    for (let index = reachedPage + 1; index <= lastPage && !cut; index++) cut = !pages.has(index);
    const page = served === undefined ? undefined : pages.get(served);
    // Mark the served page recently used; the pages were gathered with peek.
    if (served !== undefined && served > 0) this.cache.get(pageKey(aNumber, served, paging.etag));
    const terms = joinedTerms ?? page?.terms ?? [];
    const last = terms.at(-1);
    return {
      status: 'ok',
      terms,
      ...(first.firstIndex !== undefined && { firstIndex: first.firstIndex }),
      ...(lastIndex !== undefined && { lastIndex }),
      ...(last && (cut || last.n !== lastIndex) && { nextIndex: last.n + 1 }),
      sizeInBytes: paging.size,
      ...(first.bFileModified !== undefined && { bFileModified: first.bFileModified }),
      cut,
      ...(skippedLine && { skippedLine: true }),
      ...(page?.malformedLines && { malformedLines: page.malformedLines }),
      ...(page === undefined && { unreached: true }),
    };
  }

  /**
   * Reads page `index` (≥ 1) of a b-file by byte range, from 4 KiB before the page's own first byte
   * to its last, clipped to the file, and pinned to the first page's ETag with `If-Range`. A `206`
   * is the page, cached for 7 days under its index and that ETag. A `200` (the ETag no longer
   * matches: the file changed) or a `404` (it was removed) is read as the file's new first page,
   * which replaces the cached one.
   */
  private async readPage(
    aNumber: string,
    paging: NonNullable<BFileHead['paging']>,
    index: number,
    ctx: Context,
    deadlineMs: number,
  ): Promise<BFilePage | BFileHead> {
    const start = index * BFILE_PAGE_BYTES - BFILE_OVERLAP_BYTES;
    const end = Math.min((index + 1) * BFILE_PAGE_BYTES, paging.size) - 1;
    const outcome = await this.call<Uint8Array | BFileHead>(
      'getBFilePage',
      bFileUrl(aNumber),
      [200, 206, 404],
      { ...UNENCODED, Range: `bytes=${start}-${end}`, 'If-Range': paging.etag },
      async (res) => {
        if (res.status !== 206) return readHead(res, this.now());
        const etag = res.headers.get('etag');
        const etagChanged = etag !== null && etag !== paging.etag;
        if (
          etagChanged ||
          res.headers.get('content-range')?.trim() !== `bytes ${start}-${end}/${paging.size}`
        ) {
          // Not this page of the version page 0 came from: read page 0 again on the next call.
          await discard(res);
          const cached = this.cache.peek(`bfile:${aNumber}`)?.value;
          if (cached?.kind === 'bfile' && cached.head.paging === paging) {
            this.cache.delete(`bfile:${aNumber}`);
          }
          const message =
            'OEIS answered a b-file range request from another range or version of the file.';
          const data = { reason: 'upstream_unparseable', retryable: false };
          if (etagChanged) {
            throw new MismatchedBFileEtag(JsonRpcErrorCode.ServiceUnavailable, message, data);
          }
          throw serviceUnavailable(message, data);
        }
        const length = end - start + 1;
        const { bytes, overflowed } = await readCapped(res, length);
        if (overflowed || bytes.length !== length) {
          throw serviceUnavailable(
            'OEIS answered a b-file range request with a body of the wrong length.',
            { reason: 'upstream_unparseable' },
          );
        }
        return bytes;
      },
      ctx,
      deadlineMs,
    );
    ctx.signal.throwIfAborted();
    if ('read' in outcome) {
      this.cacheHead(aNumber, outcome);
      return outcome;
    }
    const page = parsePage(outcome, start, end === paging.size - 1);
    this.cache.set(
      pageKey(aNumber, index, paging.etag),
      { kind: 'bfile_page', aNumber, etag: paging.etag, page },
      heapCharge(page),
      this.now() + BFILE_TTL_MS,
    );
    return page;
  }

  /**
   * The retry boundary: each attempt re-queues at the pacer, and queue time, backoff, and every
   * attempt share one deadline. A queue wait the deadline cannot absorb sheds at enqueue. Checks
   * caller cancellation first and refuses to dispatch when the remaining deadline is ≤ 1 ms.
   */
  private call<T>(
    operation: string,
    url: string,
    accept: readonly number[],
    headers: Record<string, string>,
    read: (res: Response) => Promise<T>,
    ctx: Context,
    deadlineMs = DEFAULT_DEADLINE_MS,
  ): Promise<T> {
    if (ctx.signal.aborted) return Promise.reject(ctx.signal.reason);
    if (deadlineMs <= 1) {
      return Promise.reject(
        timeout(`OeisService.${operation} exceeded its ${deadlineMs}ms retry deadline.`, {
          reason: 'retry_deadline_exceeded',
          deadlineMs,
          elapsedMs: 0,
          retryAttempts: 0,
        }),
      );
    }
    return withRetry(
      ({ signal, remainingMs }) => {
        const perAttemptMs = Math.min(PER_ATTEMPT_MS, remainingMs);
        return this.pacer.run(
          (taskSignal) => this.attempt(url, accept, headers, perAttemptMs, taskSignal, read),
          {
            signal,
            maxWaitMs: Math.max(0, Math.min(this.queueMaxWaitMs, remainingMs - PER_ATTEMPT_MS)),
          },
        );
      },
      {
        operation: `OeisService.${operation}`,
        context: ctx,
        signal: ctx.signal,
        deadlineMs,
        // The attempt boundary classifies transport failures; an untyped throw is unexpected.
        isTransient: (error) => error instanceof McpError && defaultIsTransient(error),
        maxRetries: 2,
        baseDelayMs: 2_000,
        maxDelayMs: 30_000,
      },
    );
  }

  /**
   * One fetch + read against an accept-list: a listed status is a result for `read`, an
   * unlisted `403` is an edge refusal, and anything else is classified from its status and
   * headers — a `429` with `reason: 'upstream_rate_limited'` beside the `retryAfter` it carries.
   * Raw fetch failures are classified here so none surfaces as `InternalError`.
   */
  private async attempt<T>(
    url: string,
    accept: readonly number[],
    headers: Record<string, string>,
    perAttemptMs: number,
    signal: AbortSignal,
    read: (res: Response) => Promise<T>,
  ): Promise<T> {
    const timer = AbortSignal.timeout(perAttemptMs);
    try {
      const res = await this.fetchImpl(url, {
        headers: { 'User-Agent': this.userAgent, ...headers },
        redirect: 'manual',
        signal: AbortSignal.any([signal, timer]),
      });
      if (!accept.includes(res.status)) {
        if (res.status === 403) {
          await discard(res);
          throw edgeRefusal();
        }
        throw await unexpectedStatus(res);
      }
      return await read(res);
    } catch (err) {
      if (signal.aborted || err instanceof McpError) throw err;
      if (timer.aborted) {
        throw timeout(
          `OEIS did not answer within ${Math.ceil(perAttemptMs / 1000)} s.`,
          undefined,
          {
            cause: err,
          },
        );
      }
      throw serviceUnavailable('oeis.org is unreachable.', undefined, { cause: err });
    }
  }
}

let _service: OeisService | undefined;

/** Builds the process-wide service and its pacer. Call from `createApp({ setup })`. */
export function initOeisService(config: AppConfig): void {
  _service = new OeisService({
    pacer: createPacer({
      name: 'oeis',
      minStartGapMs: 10_000,
      maxConcurrent: 1,
      cooldown: { baseMs: 30_000, maxMs: 300_000 },
    }),
    queueMaxWaitMs: getServerConfig().queueMaxWaitMs,
    userAgent: `oeis-mcp-server/${config.mcpServerVersion} (+https://github.com/cyanheads/oeis-mcp-server)`,
  });
}

/** The process-wide service. Throws when `initOeisService()` has not run. */
export function getOeisService(): OeisService {
  if (!_service) throw new Error('OeisService not initialized — call initOeisService() in setup()');
  return _service;
}

/** Disposes the service's pacer. Call from `createApp({ teardown })`. */
export function disposeOeisService(): void {
  _service?.dispose();
  _service = undefined;
}

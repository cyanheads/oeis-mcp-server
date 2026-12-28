/**
 * @fileoverview Allowlist, canonicalization, and userinfo masking for contributor-linked file URLs
 * under `https://oeis.org/A######/<file>`. Runs pre-fetch so non-OEIS hosts, credentials, ports,
 * traversal segments, encoded delimiters, and entry b-files are rejected before entering the pacer.
 * @module services/oeis/file-url
 */

const CANONICAL_ORIGIN = 'https://oeis.org';
const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);
const ALLOWED_HOSTS = new Set(['oeis.org', 'www.oeis.org']);
const HTML_EXTENSIONS = new Set(['.html', '.htm', '.xhtml', '.shtml']);
const ANUMBER_SEGMENT = /^[Aa](\d{6,7})$/;
const SCHEME_WITH_SLASHES = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;
const HTTP_NO_SLASHES = /^https?:/i;
const REDACTION_MARKER = 'REDACTED@';

/** Canonicalized, allowlisted OEIS linked file URL ready for {@link OeisService.readFile}. */
export interface ParsedOeisFileUrl {
  /** Canonical 6- or 7-digit A-number from the URL path (e.g. `A000105`). */
  aNumber: string;
  /** Exact filename path segment on the canonical URL (case preserved). */
  filename: string;
  /** True strictly for `.html`, `.htm`, `.xhtml`, and `.shtml` (case-insensitive). */
  isHtmlPath: boolean;
  /** Canonical fetch URL (`https://oeis.org/A######/<file>`). */
  url: string;
}

/** Result of validating a caller-supplied OEIS file URL. */
export type ParseOeisFileUrlResult =
  | ({ ok: true } & ParsedOeisFileUrl)
  | { aNumber: string; kind: 'bfile'; maskedUrl: string; ok: false }
  | { detail: string; kind: 'invalid'; maskedUrl: string; ok: false };

function hasAsciiControl(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function hexValue(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x41 && code <= 0x46) return code - 0x37;
  if (code >= 0x61 && code <= 0x66) return code - 0x57;
  return -1;
}

/**
 * Checks percent escapes in linear time: rejects encoded `.` (`%2e`), `/` (`%2f`), `\` (`%5c`),
 * NUL (`%00`), and ASCII control bytes (`%00`–`%1f`, `%7f`). When `rejectInvalidEscapes` is true
 * (pre-decode), malformed `%` escapes are rejected too.
 */
function hasForbiddenPercent(value: string, rejectInvalidEscapes: boolean): boolean {
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) !== 0x25) continue;
    if (i + 2 >= value.length) {
      if (rejectInvalidEscapes) return true;
      continue;
    }
    const hi = hexValue(value.charCodeAt(i + 1));
    const lo = hexValue(value.charCodeAt(i + 2));
    if (hi === -1 || lo === -1) {
      if (rejectInvalidEscapes) return true;
      continue;
    }
    const byte = (hi << 4) | lo;
    if (byte <= 0x1f || byte === 0x7f || byte === 0x2e || byte === 0x2f || byte === 0x5c) {
      return true;
    }
    i += 2;
  }
  return false;
}

function isHtmlExtension(decodedFilename: string): boolean {
  const dot = decodedFilename.lastIndexOf('.');
  if (dot === -1) return false;
  return HTML_EXTENSIONS.has(decodedFilename.slice(dot).toLowerCase());
}

/**
 * Masks any credential/userinfo portion of a URL before it is echoed in an error message or error
 * data. Masks from the start of the authority through the last `@` in the whole string, and when
 * `?` or `#` precedes that `@`, masks everything after it too so passwords containing `/`, `?`,
 * `#`, `\`, or `@` never leak.
 */
export function maskUrlUserinfo(raw: string): string {
  const trimmed = raw.trim();
  const lastAt = trimmed.lastIndexOf('@');
  if (lastAt === -1) return trimmed;

  // Keep only a safe scheme prefix before the authority so an unschemed `user:pass@host` never
  // keeps `user:` as a fake scheme.
  let authStart = 0;
  const schemeWithSlashes = SCHEME_WITH_SLASHES.exec(trimmed);
  if (schemeWithSlashes && schemeWithSlashes[0].length <= lastAt) {
    authStart = schemeWithSlashes[0].length;
  } else if (trimmed.startsWith('//') && 2 <= lastAt) {
    authStart = 2;
  } else {
    const httpNoSlashes = HTTP_NO_SLASHES.exec(trimmed);
    if (httpNoSlashes && httpNoSlashes[0].length <= lastAt) {
      authStart = httpNoSlashes[0].length;
    }
  }

  const prefix = trimmed.slice(0, authStart);
  const qIndex = trimmed.indexOf('?', authStart);
  const hIndex = trimmed.indexOf('#', authStart);
  if ((qIndex !== -1 && qIndex < lastAt) || (hIndex !== -1 && hIndex < lastAt)) {
    return `${prefix}${REDACTION_MARKER}REDACTED`;
  }
  return `${prefix}${REDACTION_MARKER}${trimmed.slice(lastAt + 1)}`;
}

/**
 * Validates the raw filename segment pre- and post-decode in linear time. Returns the decoded
 * filename when valid, or `undefined` when forbidden or malformed.
 */
function validateFilename(rawFilename: string): string | undefined {
  if (rawFilename === '' || rawFilename === '.' || rawFilename === '..') return;
  if (hasForbiddenPercent(rawFilename, true)) return;
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawFilename);
  } catch {
    return;
  }
  if (decoded === '' || decoded === '.' || decoded === '..') return;
  if (
    hasAsciiControl(decoded) ||
    decoded.includes('/') ||
    decoded.includes('\\') ||
    hasForbiddenPercent(decoded, false)
  ) {
    return;
  }
  return decoded;
}

/**
 * Derives a safe rejection reason strictly from `maskedUrl`, so characters inside a masked
 * password (`/`, `?`, `#`, `\`, control chars) never leak through the error detail.
 */
function describeInvalidMaskedUrl(maskedUrl: string): string {
  if (maskedUrl === '') return 'URL must not be empty.';
  if (hasAsciiControl(maskedUrl)) return 'URL must not contain control characters.';
  if (maskedUrl.includes(REDACTION_MARKER)) return 'URL must not include credentials (userinfo).';
  if (maskedUrl.includes('\\')) return 'URL must not contain backslashes.';
  if (maskedUrl.includes('?') || maskedUrl.includes('#')) {
    return 'URL must not include a query string or fragment.';
  }

  const parsed = URL.parse(maskedUrl);
  if (!parsed) return 'URL is not a valid http(s)://oeis.org/A######/<file> URL.';
  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) return 'URL must use http: or https:.';

  const schemeWithSlashes = SCHEME_WITH_SLASHES.exec(maskedUrl);
  if (!schemeWithSlashes) return 'URL must use http:// or https://.';
  const authStart = schemeWithSlashes[0].length;
  if (maskedUrl.charCodeAt(authStart) === 0x2f) {
    return 'URL must be a valid http(s)://oeis.org/A######/<file> URL.';
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return 'URL must not include credentials (userinfo).';
  }
  if (!ALLOWED_HOSTS.has(parsed.hostname)) {
    return 'URL host must be oeis.org or www.oeis.org.';
  }
  if (parsed.port !== '') return 'URL must not specify a non-default port.';

  const pathStart = maskedUrl.indexOf('/', authStart);
  if (pathStart === -1) return 'URL path must be /A######/<file>.';
  const rawPath = maskedUrl.slice(pathStart);
  const segments = rawPath.slice(1).split('/');
  if (segments.some((segment) => segment === '.' || segment === '..')) {
    return 'URL path must not contain dot segments ("." or "..").';
  }
  if (segments.length !== 2) {
    return 'URL path must be a single-level /A######/<file> path.';
  }
  const [rawANum = '', rawFile = ''] = segments;
  if (!ANUMBER_SEGMENT.test(rawANum)) {
    return 'URL path must begin with a 6- or 7-digit OEIS A-number (/A######/<file>).';
  }
  if (rawFile === '') return 'URL path must include a filename under /A######/<file>.';
  if (validateFilename(rawFile) === undefined) {
    return 'URL filename contains a forbidden or invalid percent-encoded sequence.';
  }
  return 'URL is not a supported OEIS linked file URL.';
}

/**
 * Validates and canonicalizes a caller-supplied OEIS linked file URL without making any network
 * request. Accepts `http:`/`https:`, `oeis.org`/`www.oeis.org`, and single-level `/A######/<file>`,
 * normalizing to `https://oeis.org/A######/<file>` while preserving filename case.
 *
 * Rejects non-OEIS hosts, credentials, non-default ports, queries, fragments, backslashes,
 * empty/nested/dot paths, control or encoded delimiter bytes (pre- and post-decode), and the
 * entry's own b-file `b######.txt` (returning `kind: 'bfile'` so callers can route to
 * `oeis_get_terms`).
 */
export function parseOeisFileUrl(raw: string): ParseOeisFileUrlResult {
  const trimmed = raw.trim();
  const rejectInvalid = (): ParseOeisFileUrlResult => {
    const maskedUrl = maskUrlUserinfo(trimmed);
    return {
      ok: false,
      kind: 'invalid',
      detail: describeInvalidMaskedUrl(maskedUrl),
      maskedUrl,
    };
  };

  if (
    trimmed === '' ||
    hasAsciiControl(trimmed) ||
    trimmed.includes('\\') ||
    trimmed.includes('?') ||
    trimmed.includes('#')
  ) {
    return rejectInvalid();
  }

  const schemeWithSlashes = SCHEME_WITH_SLASHES.exec(trimmed);
  if (!schemeWithSlashes) return rejectInvalid();
  const authStart = schemeWithSlashes[0].length;
  if (trimmed.charCodeAt(authStart) === 0x2f) return rejectInvalid();

  const pathStart = trimmed.indexOf('/', authStart);
  if (pathStart === -1) return rejectInvalid();
  // Reject any `@` inside the authority (including empty userinfo `https://@oeis.org/...`).
  const rawAuthority = trimmed.slice(authStart, pathStart);
  if (rawAuthority.includes('@')) return rejectInvalid();

  const parsed = URL.parse(trimmed);
  if (!parsed) return rejectInvalid();
  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) return rejectInvalid();
  if (parsed.username !== '' || parsed.password !== '') return rejectInvalid();
  if (!ALLOWED_HOSTS.has(parsed.hostname)) return rejectInvalid();
  if (parsed.port !== '') return rejectInvalid();

  const rawPath = trimmed.slice(pathStart);
  const rawSegments = rawPath.slice(1).split('/');
  if (rawSegments.length !== 2) return rejectInvalid();
  const [rawANum = '', rawFile = ''] = rawSegments;
  const aMatch = ANUMBER_SEGMENT.exec(rawANum);
  if (!aMatch) return rejectInvalid();
  const digits = aMatch[1] ?? '';
  const aNumber = `A${digits}`;

  const decodedFile = validateFilename(rawFile);
  if (decodedFile === undefined) return rejectInvalid();

  // Confirm WHATWG URL normalization kept the exact two-segment path structure.
  const parsedSegments = parsed.pathname.slice(1).split('/');
  if (parsedSegments.length !== 2) return rejectInvalid();
  const canonicalFilename = parsedSegments[1] ?? '';
  if (canonicalFilename === '' || canonicalFilename === '.' || canonicalFilename === '..') {
    return rejectInvalid();
  }

  if (decodedFile.toLowerCase() === `b${digits}.txt`) {
    return {
      ok: false,
      kind: 'bfile',
      aNumber,
      maskedUrl: maskUrlUserinfo(trimmed),
    };
  }

  return {
    ok: true,
    url: `${CANONICAL_ORIGIN}/${aNumber}/${canonicalFilename}`,
    aNumber,
    filename: canonicalFilename,
    isHtmlPath: isHtmlExtension(decodedFile),
  };
}

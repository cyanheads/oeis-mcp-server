/**
 * @fileoverview Validates a raw `/A######?fmt=json` record and normalizes it into a
 * {@link SequenceRecord}: terms as strings, programs grouped into blocks, links decoded.
 * @module services/oeis/normalize-record
 */

import { z } from '@cyanheads/mcp-ts-core';
import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import type { BFileRange, SequenceLink, SequenceProgram, SequenceRecord } from './types.js';

const OEIS_ORIGIN = 'https://oeis.org';
const lines = z.array(z.string()).optional();

const RawRecordSchema = z.object({
  number: z.number().int().nonnegative(),
  id: z.string().optional(),
  data: z.string(),
  name: z.string(),
  comment: lines,
  reference: lines,
  link: lines,
  formula: lines,
  example: lines,
  maple: lines,
  mathematica: lines,
  program: lines,
  xref: lines,
  ext: lines,
  keyword: z.string(),
  offset: z.string().optional(),
  author: z.string().optional(),
  references: z.number().int(),
  revision: z.number().int(),
  time: z.string().optional(),
  created: z.string().optional(),
});

/**
 * A `program` line that opens a new block: any capitalized tag or known lowercase tag
 * (`nauty`, `bc`, `sh`, `plantri`, `clingo`, `zsh`) followed by whitespace or EOL (consuming at
 * most one whitespace character so extra indentation stays in `code`), a known multi-char tag
 * (`Magma`, `PARI`, `SageMath`, `GW-BASIC`, `ARIBAS`, `Maxima`, `Python`, `GAP`, `C#`, `Haskell`)
 * followed by any character, or `(R)` followed by an R statement starter.
 */
const PROGRAM_TAG =
  /^\((?:([A-Z][A-Za-z0-9+#/._ -]{0,24}|nauty|bc|sh|plantri|clingo|zsh)\)(?:\s|$)|(Magma|PARI|SageMath|GW-BASIC|ARIBAS|Maxima|Python|GAP|C#|Haskell)\)|(R)\)(?=[A-Za-z0-9_#[({'"]))/;
/**
 * The double-quoted `href` of an anchor tag. The attribute scan stops at the next `<` or `>`, so
 * the scans of successive unclosed tags never overlap.
 */
const HREF = /<a\s[^<>]*?href\s*=\s*"([^"]*)"/gi;
const ENTITY = /&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi;
const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

/** Keywords of a reserved or recycled A-number, which OEIS publishes without an offset. */
const RESERVED_KEYWORDS = new Set(['allocated', 'recycled']);

/** True when the keyword flags mark a reserved or recycled A-number. */
export function isReservedEntry(keywords: readonly string[]): boolean {
  return keywords.some((keyword) => RESERVED_KEYWORDS.has(keyword));
}

/** Formats an OEIS sequence number as its zero-padded A-number (`45` → `A000045`). */
export function toANumber(n: number): string {
  return `A${String(n).padStart(6, '0')}`;
}

function decodeEntities(text: string): string {
  return text.replace(ENTITY, (match, entity: string) => {
    const lower = entity.toLowerCase();
    if (!lower.startsWith('#')) return NAMED_ENTITIES[lower] ?? match;
    const code = lower.startsWith('#x')
      ? Number.parseInt(lower.slice(2), 16)
      : Number.parseInt(lower.slice(1), 10);
    return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
  });
}

/** Splits a comma-separated upstream list (terms, keywords), trimming and dropping empty items. */
export function splitList(value: string): string[] {
  return value
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
}

function toPrograms(maple: string[], mathematica: string[], program: string[]): SequenceProgram[] {
  const blocks: SequenceProgram[] = [];
  if (maple.length) blocks.push({ language: 'Maple', code: maple.join('\n') });
  if (mathematica.length) blocks.push({ language: 'Mathematica', code: mathematica.join('\n') });

  const tagged: { language?: string; lines: string[] }[] = [];
  for (const line of program) {
    const tag = PROGRAM_TAG.exec(line);
    if (tag) {
      const language = tag[1] ?? tag[2] ?? tag[3] ?? '';
      const rest = line.slice(tag[0].length);
      tagged.push({ language, lines: rest.trim() ? [rest] : [] });
      continue;
    }
    const current = tagged.at(-1);
    if (current) current.lines.push(line);
    else tagged.push({ lines: [line] });
  }
  for (const block of tagged) {
    blocks.push({
      ...(block.language !== undefined && { language: block.language }),
      code: block.lines.join('\n'),
    });
  }
  return blocks;
}

/** Schemes a link URL may carry; any other href (`javascript:`, `data:`, `mailto:`, …) is dropped. */
const WEB_PROTOCOLS = new Set(['http:', 'https:']);

/**
 * An `href` attribute in any HTML quoting, with the whitespace before it; the value lands in
 * whichever group matched. A match starts only at the beginning of a whitespace run, so a long run
 * is scanned once rather than once per position.
 */
const HREF_ATTRIBUTE = /(?<!\s)\s*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>][^\s>]*))/gi;

/** The absolute URL an href resolves to against oeis.org, when its scheme is `http:` or `https:`. */
function toWebUrl(href: string): string | undefined {
  const decoded = decodeEntities(href).trim();
  const url = decoded ? URL.parse(decoded, OEIS_ORIGIN) : null;
  return url && WEB_PROTOCOLS.has(url.protocol) ? url.href : undefined;
}

/**
 * Removes every `href` attribute whose value is not an `http:`/`https:` URL from contributor-written
 * text and leaves the rest as written: `<a href="javascript:…">A000032</a>` becomes
 * `<a>A000032</a>`, which nothing can follow.
 */
export function stripNonWebHrefs(text: string): string {
  return text.replace(
    HREF_ATTRIBUTE,
    (attribute, double?: string, single?: string, bare?: string) =>
      toWebUrl(double ?? single ?? bare ?? '') === undefined ? '' : attribute,
  );
}

/** Removes each `<…>` span, from a `<` to the first `>` after it, in one pass over the text. */
function stripTags(text: string): string {
  let out = '';
  let from = 0;
  for (let open = text.indexOf('<'); open !== -1; open = text.indexOf('<', from)) {
    const close = text.indexOf('>', open + 1);
    if (close === -1) break;
    out += text.slice(from, open);
    from = close + 1;
  }
  return out + text.slice(from);
}

const WHITESPACE = /\s/;
/**
 * Contributor-labeled index range inside an entry's own b-file link text, e.g. `n = 0..2000`,
 * `n=0..10152.`, or `n = -1..10000`.
 */
const BFILE_RANGE = /\bn\s*=\s*(-?\d+)\s*\.\.\s*(-?\d+)/;
/**
 * Preceding tokens that identify a non-index range (rows, columns, diagonals, antidiagonals,
 * triangles, layers — with optional `n`, numeric range, or `for` — or 2D `T(n,k)`/`A(n,k)` with
 * optional `,` or `for`) rather than the b-file's linear term indices. Checked on whitespace-
 * normalized trailing tokens before the range so matching stays linear.
 */
const BFILE_RANGE_NON_INDEX_PREFIX =
  /(?:\b(?:rows?|columns?|(?:anti-?)?diagonals?|triangles?|layers?)(?: (?:n|-?\d{1,16}(?: ?\.\. ?| ?- ?| to )-?\d{1,16}))?(?: for)?|\b[TA]\( ?n ?, ?k ?\)(?:,(?: for)?| for)?)$/i;
/**
 * Trailing syntax that turns an apparent integer upper bound into a formatted number or expression
 * (`10,000`, `10_000`, `10.5`, `1e4`, `10^4`, `2^16-1`, `2*10^4`, `100+50`, `100/2`), while
 * keeping sentence punctuation (`n=0..10152.`) and author dashes (`n = 0..1000 - Author`).
 */
const BFILE_RANGE_TRAILING_MODIFIER = /^(?:\d|[.,_]\d|[eE][+-]?\d|\s*[\^*+/]|\s*-\s*\d)/;

/**
 * Reads at most `maxTokens` whitespace-separated tokens immediately preceding `end` in a single
 * backward scan, collapsing any whitespace run to a single space.
 */
function trailingContext(text: string, end: number, maxTokens: number): string {
  const tokens: string[] = [];
  let i = end;
  while (i > 0 && tokens.length < maxTokens) {
    while (i > 0 && WHITESPACE.test(text[i - 1] ?? '')) i--;
    if (i === 0) break;
    const tokenEnd = i;
    while (i > 0 && !WHITESPACE.test(text[i - 1] ?? '')) i--;
    tokens.push(text.slice(i, tokenEnd));
  }
  return tokens.reverse().join(' ');
}

/** Decodes one link line: its text with tags stripped, and the absolute web URL of each href. */
export function toLink(line: string): SequenceLink {
  const urls: string[] = [];
  for (const match of line.matchAll(HREF)) {
    const url = toWebUrl(match[1] ?? '');
    if (url) urls.push(url);
  }
  return { text: stripNonWebHrefs(decodeEntities(stripTags(line))).trim(), urls };
}

function parseBFileRange(text: string, minTermCount = 0): BFileRange | undefined {
  const match = BFILE_RANGE.exec(text);
  if (!match) return;
  if (BFILE_RANGE_NON_INDEX_PREFIX.test(trailingContext(text, match.index, 7))) return;
  if (BFILE_RANGE_TRAILING_MODIFIER.test(text.slice(match.index + match[0].length))) return;
  const first = Number(match[1]);
  const last = Number(match[2]);
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first > last) return;
  if (minTermCount > 0 && last - first < minTermCount - 1) return;
  return { first, last };
}

/**
 * Finds the entry's own canonical b-file URL and contributor-labeled range from decoded link lines.
 * Only links pointing at `/A######/b######.txt` on `oeis.org` / `www.oeis.org` match; when several
 * lines do, the first yielding a valid `n = first..last` range supplies `bFileRange`. Ranges
 * shorter than `minTermCount` (the entry's data-line term count) are omitted.
 */
export function findBFile(
  aNumber: string,
  links: readonly SequenceLink[],
  minTermCount = 0,
): { bFileRange?: BFileRange; bFileUrl?: string } {
  const path = `/${aNumber}/b${aNumber.slice(1)}.txt`;
  let matched = false;
  let bFileRange: BFileRange | undefined;
  for (const link of links) {
    const isOwnBFile = link.urls.some((url) => {
      const { hostname, pathname } = new URL(url);
      return (hostname === 'oeis.org' || hostname === 'www.oeis.org') && pathname === path;
    });
    if (!isOwnBFile) continue;
    matched = true;
    bFileRange ??= parseBFileRange(link.text, minTermCount);
    if (bFileRange) break;
  }
  if (!matched) return {};
  return {
    bFileUrl: `${OEIS_ORIGIN}${path}`,
    ...(bFileRange && { bFileRange }),
  };
}

/** The non-retryable "format changed" failure, naming the fields that did not validate. */
function unrecognizedRecord(fields: readonly string[]): never {
  throw serviceUnavailable(
    `OEIS returned a sequence record in an unrecognized format (fields: ${fields.join(', ')}).`,
    { reason: 'upstream_unparseable', retryable: false },
  );
}

/** The index n of the first term: the first integer of the offset `"i,p"`. */
function firstIndexOf(aNumber: string, offset: string): number {
  const firstIndex = Number.parseInt(offset.split(',')[0] ?? '', 10);
  if (!Number.isFinite(firstIndex)) {
    throw serviceUnavailable(`OEIS returned ${aNumber} with an unreadable offset.`, {
      reason: 'upstream_unparseable',
      retryable: false,
    });
  }
  return firstIndex;
}

/**
 * Normalizes a parsed `/A######?fmt=json` body. A reserved or recycled A-number (keyword
 * `allocated` or `recycled`) has no `offset`, so its record carries neither `offset` nor
 * `firstIndex`.
 *
 * @throws {McpError} `ServiceUnavailable` with `reason: 'upstream_unparseable'` and
 *   `retryable: false` when the object lacks a field every OEIS record carries (or an ordinary
 *   record lacks its offset) — the record format changed, and asking again returns the same body.
 */
export function normalizeRecord(body: Record<string, unknown>): SequenceRecord {
  const parsed = RawRecordSchema.safeParse(body);
  if (!parsed.success) {
    unrecognizedRecord([...new Set(parsed.error.issues.map((i) => i.path.join('.') || '(root)'))]);
  }
  const raw = parsed.data;
  const aNumber = toANumber(raw.number);
  const keywords = splitList(raw.keyword);
  if (raw.offset === undefined && !isReservedEntry(keywords)) unrecognizedRecord(['offset']);
  const terms = splitList(raw.data);
  const links = (raw.link ?? []).map(toLink);
  const text = (values: string[] | undefined) => (values ?? []).map(stripNonWebHrefs);
  const author = raw.author && stripNonWebHrefs(raw.author).trim();
  const legacyIds = raw.id?.split(/\s+/).filter(Boolean) ?? [];
  const bFile = findBFile(aNumber, links, terms.length);

  return {
    aNumber,
    name: stripNonWebHrefs(raw.name),
    terms,
    ...(raw.offset !== undefined && {
      offset: raw.offset,
      firstIndex: firstIndexOf(aNumber, raw.offset),
    }),
    keywords,
    ...(author && { author }),
    ...(legacyIds.length > 0 && { legacyIds }),
    referenceCount: raw.references,
    revision: raw.revision,
    ...(raw.created && { created: raw.created }),
    ...(raw.time && { modified: raw.time }),
    url: `${OEIS_ORIGIN}/${aNumber}`,
    ...bFile,
    comments: text(raw.comment),
    formulas: text(raw.formula),
    examples: text(raw.example),
    programs: toPrograms(text(raw.maple), text(raw.mathematica), text(raw.program)),
    references: text(raw.reference),
    links,
    crossReferences: text(raw.xref),
    extensions: text(raw.ext),
  };
}

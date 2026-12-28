/**
 * @fileoverview Domain types for the OEIS service: normalized records, search pages, and b-file reads.
 * @module services/oeis/types
 */

/** Contributor-labeled index range parsed from an entry's own b-file link text (`n = first..last`). */
export interface BFileRange {
  first: number;
  last: number;
}

/** One summary row parsed from a `/search?fmt=text` page. */
export interface SequenceSummary {
  /** Zero-padded A-number, e.g. `A000108`. */
  aNumber: string;
  /** Author line from `%A`, as the record's `author`; absent on a reserved or recycled A-number. */
  author?: string;
  /** Contributor-labeled index range from the entry's own `%H` b-file link text, when present. */
  bFileRange?: BFileRange;
  /** Absolute b-file URL when a `%H` line points at `/A######/b######.txt`. */
  bFileUrl?: string;
  /** First integer of `offset`: the index n of the first term. Absent with `offset`. */
  firstIndex?: number;
  /** Keyword flags from `%K`. */
  keywords: string[];
  /** Legacy book ids from `%I`, e.g. `["M0692", "N0256"]`; absent when it names none or is unreadable. */
  legacyIds?: string[];
  /**
   * Last edit from `%I`, read as America/New_York time and written ISO 8601 with offset, as the
   * record's `modified`; absent when `%I` is missing or unreadable.
   */
  modified?: string;
  /** Sequence name from `%N`. */
  name: string;
  /** Offset line from `%O`, e.g. `"0,3"`; absent on a reserved or recycled A-number. */
  offset?: string;
  /** Data-line terms (`%S`+`%T`+`%U`), signed values kept, as decimal strings. */
  terms: string[];
  /** Canonical sequence page URL. */
  url: string;
}

/** Sort orders `/search` honors. `relevance` sends no `sort` parameter. */
export type SearchSort = 'relevance' | 'number' | 'created' | 'modified';

/** Outcome a `/search?fmt=text` status line reports. */
export type SearchStatus = 'results' | 'none' | 'too_many';

/** A parsed `/search?fmt=text` page. */
export interface SearchPage {
  /** The query as OEIS parsed it (the `Search:` line, lowercased upstream). */
  effectiveQuery: string;
  /** Summary rows on this page, in upstream (relevance or requested sort) order. */
  rows: SequenceSummary[];
  /**
   * Zero-based offset of the first row OEIS served (`Showing a-b`: a − 1); present on a `results`
   * page. Below the requested start when that start was past the last result, since OEIS then
   * serves the last page.
   */
  start?: number;
  /** Which status line the page carried. */
  status: SearchStatus;
  /** Total matches upstream reported; 0 for `none`, absent for `too_many`. */
  total?: number;
}

/** Parameters for {@link SearchPage} retrieval. */
export interface SearchParams {
  /** OEIS query string, sent as-is. */
  q: string;
  /** Result order. */
  sort: SearchSort;
  /** Zero-based result offset, a multiple of 10 from 0 to 100. */
  start: number;
}

/** One program block from the `maple`, `mathematica`, or `program` fields. */
export interface SequenceProgram {
  /** Program text, one upstream line per text line, the `(Lang) ` tag removed. */
  code: string;
  /** Language label (`Maple`, `Mathematica`, or the `(Lang)` tag); absent when the lines carry none. */
  language?: string;
}

/** One `link` line, decoded. */
export interface SequenceLink {
  /** The line with HTML tags stripped and entities decoded. */
  text: string;
  /** Absolute URL of every `<a href>` on the line. */
  urls: string[];
}

/** The eight selectable record sections, one array each. */
export interface SequenceSections {
  comments: string[];
  crossReferences: string[];
  examples: string[];
  extensions: string[];
  formulas: string[];
  links: SequenceLink[];
  programs: SequenceProgram[];
  references: string[];
}

/** Section names, in the order a full record presents them. */
export const SECTION_NAMES = [
  'comments',
  'formulas',
  'examples',
  'programs',
  'references',
  'links',
  'crossReferences',
  'extensions',
] as const satisfies readonly (keyof SequenceSections)[];

/** A selectable section name. */
export type SectionName = (typeof SECTION_NAMES)[number];

/** Core (non-section) fields of a normalized record. */
export interface SequenceCore {
  aNumber: string;
  author?: string;
  /** Contributor-labeled index range from the entry's own `link` b-file line, when present. */
  bFileRange?: BFileRange;
  /** Absolute b-file URL when a `link` line points at `/A######/b######.txt`. */
  bFileUrl?: string;
  created?: string;
  /** First integer of `offset`: the index n of the first term. Absent with `offset`. */
  firstIndex?: number;
  keywords: string[];
  legacyIds?: string[];
  modified?: string;
  name: string;
  /** Offset `"i,p"`; absent on a reserved or recycled A-number, which OEIS publishes without one. */
  offset?: string;
  /** Entries mentioning this A-number, the entry itself included. */
  referenceCount: number;
  revision: number;
  terms: string[];
  url: string;
}

/** A normalized `/A######?fmt=json` record. */
export type SequenceRecord = SequenceCore & SequenceSections;

/** One `n a(n)` pair from a b-file. */
export interface BFileTerm {
  n: number;
  value: string;
}

/**
 * Result of reading a b-file. A file is read in pages of up to 1 MiB: the first page (bytes 0 to
 * 1 MiB − 1), up to two pages to seek to `fromIndex`, and one adjacent page to fill a short slice.
 */
export type BFileRead =
  | {
      /**
       * File modification time in ISO 8601 UTC (`YYYY-MM-DDTHH:mm:ss.sssZ`), parsed from the
       * b-file response's `Last-Modified` header; absent when missing or unparseable.
       */
      bFileModified?: string;
      /** True while the file goes on past `lastIndex`. */
      cut: boolean;
      /** n of the file's first pair; absent when its first page holds none. */
      firstIndex?: number;
      /**
       * Set on a file larger than 1 MiB that cannot be read past its first page: upstream answered
       * without byte ranges or a strong ETag to pin later pages to one version of the file.
       */
      firstMibOnly?: true;
      /** Highest n among the pages of this version of the file read so far, this call's or cached. */
      lastIndex?: number;
      /**
       * Whole lines of the page `terms` come from that are neither blank, a `#` comment, nor an
       * `n a(n)` pair; they were skipped. Absent when there are none.
       */
      malformedLines?: number;
      /** Malformed lines in the adjacent part consulted to fill the slice. */
      nextPartMalformedLines?: number;
      /** A line could not be read whole across the next part's 4 KiB overlap. */
      nextPartSkippedLine?: true;
      /** The optional adjacent read could not supply a safe continuation. */
      nextPartUnavailable?: true;
      /** The n to ask for next when the file goes on past the last pair of `terms`. */
      nextIndex?: number;
      /** Total file size when upstream stated it (`Content-Range` total or `Content-Length`). */
      sizeInBytes?: number;
      /**
       * Set when a line just before `terms[0]` is longer than the 4 KiB overlap between pages, so
       * neither page holds it whole and it was skipped.
       */
      skippedLine?: true;
      status: 'ok';
      /**
       * Pairs of the page holding `fromIndex` (the first page when it is unset), optionally
       * followed by pairs from the adjacent part in the same version, in file order;
       * blank lines, `#` comments, and malformed lines skipped. Empty when `unreached`.
       */
      terms: BFileTerm[];
      /**
       * Set when the page reads one call may make did not reach `fromIndex`; the pages read are
       * cached, so a later call starts closer.
       */
      unreached?: true;
    }
  /** The entry has no b-file: a `404`, or a file OEIS synthesized from the data line. */
  | { status: 'missing' };

/** Per-call options shared by the service's upstream methods. */
export interface UpstreamCallOptions {
  /** Total wall-clock budget for this call's attempts, backoffs, and queue wait. Default 50 s. */
  deadlineMs?: number;
}

/** Options for {@link BFileRead} retrieval. */
export interface BFileOptions extends UpstreamCallOptions {
  /** The n the caller starts from; a file larger than 1 MiB is read at the page that holds it. */
  fromIndex?: number | undefined;
  /** Fill up to this many terms starting at fromIndex, if the adjacent part can be joined. */
  limit?: number;
}

/** Why {@link OeisService.readBFileForStaging} stopped before the end of the b-file. */
export type BFileStageStopReason =
  'deadline' | 'etag_changed' | 'first_mib_only' | 'pacer_shed' | 'upstream_error';

/** Common fields shared by complete and partial b-file staging reads. */
interface BFileStageOkBase {
  /**
   * File modification time in ISO 8601 UTC (`YYYY-MM-DDTHH:mm:ss.sssZ`), parsed from the
   * b-file response's `Last-Modified` header; absent when missing or unparseable.
   */
  bFileModified?: string;
  /** n of the first staged pair; absent when no pairs were parsed. */
  firstIndex?: number;
  /** n of the last staged pair; absent when no pairs were parsed. */
  lastIndex?: number;
  /**
   * Whole lines across the read parts that are neither blank, a `#` comment, nor an `n a(n)`
   * pair (overlap counted once); they were skipped. Absent when there are none.
   */
  malformedLines?: number;
  /** Total file size when upstream stated it (`Content-Range` total or `Content-Length`). */
  sizeInBytes?: number;
  /**
   * Set when any read part had a boundary line longer than the 4 KiB overlap between pages, so
   * neither adjacent page held it whole and it was skipped.
   */
  skippedLine?: true;
  status: 'ok';
  /** Every parsed `n a(n)` pair across the read parts, deduplicated in file order. */
  terms: BFileTerm[];
}

/**
 * Result of sequentially reading a b-file from page 0 for DataCanvas staging. When
 * `stageComplete` is `true`, `terms` holds every parsed pair in the file; when `false`, `terms`
 * holds the consistent prefix read from page 0's version before `stopReason` halted the walk,
 * with `stagedThrough` naming the last staged index (absent when 0 pairs were parsed).
 */
export type BFileStageRead =
  | (BFileStageOkBase & {
      cut: false;
      stageComplete: true;
    })
  | (BFileStageOkBase & {
      cut: true;
      stageComplete: false;
      /** Last index `n` included in the partial staged prefix; absent when 0 pairs were parsed. */
      stagedThrough?: number;
      /** Why the sequential read stopped before reaching the end of the file. */
      stopReason: BFileStageStopReason;
    })
  /** The entry has no b-file: a `404`, or a file OEIS synthesized from the data line. */
  | { status: 'missing' };

/** Options for {@link OeisService.readBFileForStaging}. */
export type BFileStageOptions = UpstreamCallOptions;

/**
 * Result of reading one contributor-linked text file under `https://oeis.org/A######/<file>`.
 */
export type FileRead =
  | {
      /** Canonical 6- or 7-digit A-number from the URL path. */
      aNumber: string;
      /** Normalized MIME type with parameters stripped (e.g. `text/plain`, `text/html`). */
      contentType: string;
      /**
       * Set on a file larger than 1 MiB that cannot be read past its first 1 MiB: upstream
       * answered without byte ranges or without a strong ETag / Last-Modified validator.
       */
      firstMibOnly?: true;
      /**
       * File modification time in ISO 8601 UTC (`YYYY-MM-DDTHH:mm:ss.sssZ`), parsed from the
       * response's `Last-Modified` header; absent when missing or unparseable.
       */
      modified?: string;
      /**
       * UTF-8 byte offset to pass next when more of the file remains after this slice; absent at
       * EOF or when `firstMibOnly` prevented reading past the first 1 MiB.
       */
      nextOffset?: number;
      /**
       * Set when the slice wanted bytes from `startPart + 1`, but that optional second part failed
       * transiently, ran out of deadline, or changed version; `text` holds the clean slice from
       * `startPart` and `nextOffset` resumes from it.
       */
      nextPartUnavailable?: true;
      /** Caller-requested zero-based UTF-8 byte offset. */
      offset: number;
      /**
       * Set when `offset > 0` and `offset` lies at or past the known end of the file (including
       * 0-byte files). `text` is `""` and `shownBytes` is `0`.
       */
      pastEnd?: true;
      /** Length of the returned slice in UTF-8 bytes (`0` when `text` is empty). */
      shownBytes: number;
      /** Total file size in bytes when upstream stated it (`Content-Range` total or `Content-Length`). */
      sizeInBytes?: number;
      status: 'ok';
      /** Decoded UTF-8 text of the returned byte slice. */
      text: string;
      /** Canonical fetch URL (`https://oeis.org/A######/<file>`). */
      url: string;
    }
  /** Upstream answered `404` for the linked file URL. */
  | { status: 'not_found' }
  /**
   * Upstream served a disallowed media type (discarded unread) or the first 8 KiB of part 0
   * contained a NUL byte (`binary: true`).
   */
  | {
      /** Set when the MIME type was allowlisted, but part 0 contained a NUL byte in its first 8 KiB. */
      binary?: true;
      /** Normalized MIME type with parameters stripped, or `"unknown"` when absent. */
      contentType: string;
      status: 'not_text';
    };

/** Options for {@link FileRead} retrieval. */
export interface ReadFileOptions extends UpstreamCallOptions {
  /** UTF-8 byte limit for the returned slice (≥ 1; capped at 500,000). Default 20,000. */
  limit?: number | undefined;
  /** Zero-based UTF-8 byte offset to start reading from (≥ 0). Default 0. */
  offset?: number | undefined;
}

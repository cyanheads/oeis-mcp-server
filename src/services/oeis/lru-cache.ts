/**
 * @fileoverview Byte-budgeted LRU cache with per-entry expiry, for the process-wide OEIS cache.
 * @module services/oeis/lru-cache
 */

/**
 * The bytes a cached value is charged against the budget: 3 per UTF-16 code unit of its JSON form.
 * A parsed record or b-file read holds up to about that much heap per unit of its JSON once string
 * and object headers are counted, so the budget bounds the heap the cache holds.
 */
export function heapCharge(value: unknown): number {
  return 3 * JSON.stringify(value).length;
}

/** One cached value with its expiry instant and accounted size. */
export interface CacheEntry<V> {
  /** Bytes charged against the budget. */
  bytes: number;
  /** Epoch milliseconds after which the entry is stale. */
  expiresAt: number;
  value: V;
}

/**
 * Least-recently-used cache bounded by total charged bytes. Expiry is advisory: a stale entry
 * stays readable until evicted, so a caller can revalidate it (e.g. `If-Modified-Since`).
 */
export class LruCache<V> {
  private readonly map = new Map<string, CacheEntry<V>>();
  private readonly maxBytes: number;
  private totalBytes = 0;

  constructor(maxBytes: number) {
    this.maxBytes = maxBytes;
  }

  /** Returns the entry (fresh or stale) and marks it most recently used. */
  get(key: string): CacheEntry<V> | undefined {
    const entry = this.map.get(key);
    if (entry) {
      this.map.delete(key);
      this.map.set(key, entry);
    }
    return entry;
  }

  /** Returns the entry (fresh or stale) without marking it used. */
  peek(key: string): CacheEntry<V> | undefined {
    return this.map.get(key);
  }

  /** Iterates cached `[key, entry]` pairs in LRU order without changing recency. */
  entries(): IterableIterator<[string, CacheEntry<V>]> {
    return this.map.entries();
  }

  /** Stores a value, evicting least-recently-used entries until the budget holds. */
  set(key: string, value: V, bytes: number, expiresAt: number): void {
    this.delete(key);
    if (bytes > this.maxBytes) return;
    this.map.set(key, { value, bytes, expiresAt });
    this.totalBytes += bytes;
    for (const [oldKey, oldEntry] of this.map) {
      if (this.totalBytes <= this.maxBytes) break;
      this.map.delete(oldKey);
      this.totalBytes -= oldEntry.bytes;
    }
  }

  delete(key: string): void {
    const entry = this.map.get(key);
    if (!entry) return;
    this.map.delete(key);
    this.totalBytes -= entry.bytes;
  }
}

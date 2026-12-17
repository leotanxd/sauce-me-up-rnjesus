/** Byte-bounded LRU for generated image variants, with a short-lived
 * negative cache for upstream failures. Map insertion order doubles as
 * recency order: reads and writes re-insert at the tail. */

export interface CachedVariant {
  body: Buffer;
  expiresAt: number;
}

interface NegativeEntry {
  expiresAt: number;
}

export class ImageVariantCache {
  readonly #maxBytes: number;
  readonly #maxEntryBytes: number;
  readonly #ttlMs: number;
  readonly #negativeTtlMs: number;
  readonly #now: () => number;
  readonly #entries = new Map<string, CachedVariant>();
  readonly #negative = new Map<string, NegativeEntry>();
  #bytes = 0;

  constructor(options: {
    maxBytes: number;
    maxEntryBytes?: number;
    ttlMs?: number;
    negativeTtlMs?: number;
    now?: () => number;
  }) {
    this.#maxBytes = Math.max(0, options.maxBytes);
    this.#maxEntryBytes = options.maxEntryBytes ?? 512 * 1024;
    this.#ttlMs = options.ttlMs ?? 24 * 60 * 60 * 1000;
    this.#negativeTtlMs = options.negativeTtlMs ?? 60 * 1000;
    this.#now = options.now ?? Date.now;
  }

  get size(): number {
    return this.#entries.size;
  }

  get bytes(): number {
    return this.#bytes;
  }

  get(key: string): Buffer | null {
    const entry = this.#entries.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= this.#now()) {
      this.#delete(key, entry);
      return null;
    }
    // Refresh recency.
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    return entry.body;
  }

  /** Store a variant. Returns false (served uncached) when the entry
   * exceeds the per-entry cap or the whole cache budget. */
  set(key: string, body: Buffer): boolean {
    if (body.length > this.#maxEntryBytes || body.length > this.#maxBytes) {
      return false;
    }
    const existing = this.#entries.get(key);
    if (existing) this.#delete(key, existing);
    this.#negative.delete(key);
    this.#entries.set(key, { body, expiresAt: this.#now() + this.#ttlMs });
    this.#bytes += body.length;
    // Evict least-recently-used (head of the map) until within budget.
    // The just-inserted entry is at the tail and fits on its own, so
    // this loop always terminates before reaching it.
    while (this.#bytes > this.#maxBytes) {
      const oldest = this.#entries.entries().next();
      if (oldest.done) break;
      const [oldKey, oldEntry] = oldest.value;
      this.#delete(oldKey, oldEntry);
    }
    return true;
  }

  /** Milliseconds left on a negative entry, or 0 when absent/expired. */
  negativeRetryAfterMs(key: string): number {
    const entry = this.#negative.get(key);
    if (!entry) return 0;
    const remaining = entry.expiresAt - this.#now();
    if (remaining <= 0) {
      this.#negative.delete(key);
      return 0;
    }
    return remaining;
  }

  setNegative(key: string): void {
    // Bound the negative map too; failures are cheap to re-derive.
    if (this.#negative.size >= 1024) {
      const oldest = this.#negative.keys().next();
      if (!oldest.done) this.#negative.delete(oldest.value);
    }
    this.#negative.delete(key);
    this.#negative.set(key, { expiresAt: this.#now() + this.#negativeTtlMs });
  }

  clear(): void {
    this.#entries.clear();
    this.#negative.clear();
    this.#bytes = 0;
  }

  #delete(key: string, entry: CachedVariant): void {
    this.#entries.delete(key);
    this.#bytes -= entry.body.length;
  }
}

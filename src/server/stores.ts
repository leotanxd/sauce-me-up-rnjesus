/** In-process state stores. Node's single-threaded execution makes
 * synchronous check-and-reserve atomic provided callers do not await
 * between the check and the reservation. */

import type {
  FeedFilters,
  FeedItem,
  FeedMode,
  FeedSource,
  PopularWindow,
} from "../shared/api-types.js";
import type { GalleryDetail } from "./upstream/models.js";

export type Clock = () => number; // monotonic seconds
export const monotonicSeconds: Clock = () => performance.now() / 1000;

export class RecentServedStore {
  readonly #maxlen: number;
  #ids: number[] = [];
  #set = new Set<number>();
  /** Parallel bounded title-dedupe key window (feed quality),
   * same cap as IDs. Null keys are never stored. */
  #keys: string[] = [];
  #keySet = new Set<string>();

  constructor(maxlen = 300) {
    this.#maxlen = maxlen;
  }

  has(galleryId: number): boolean {
    return this.#set.has(galleryId);
  }

  /** Atomic check-and-reserve. Returns false if already present. */
  tryReserve(galleryId: number): boolean {
    if (this.#set.has(galleryId)) return false;
    this.remember(galleryId);
    return true;
  }

  remember(galleryId: number): void {
    if (this.#set.has(galleryId)) return;
    if (this.#ids.length >= this.#maxlen) {
      const oldest = this.#ids.shift();
      if (oldest !== undefined) this.#set.delete(oldest);
    }
    this.#ids.push(galleryId);
    this.#set.add(galleryId);
  }

  forget(galleryId: number): void {
    this.#set.delete(galleryId);
    const index = this.#ids.indexOf(galleryId);
    if (index >= 0) this.#ids.splice(index, 1);
  }

  get size(): number {
    return this.#set.size;
  }

  hasKey(key: string | null): boolean {
    return key !== null && this.#keySet.has(key);
  }

  /** Atomic check-and-reserve for a title key. Null (untitled /
   * generic short title) always succeeds and stores nothing. */
  tryReserveKey(key: string | null): boolean {
    if (key === null) return true;
    if (this.#keySet.has(key)) return false;
    this.rememberKey(key);
    return true;
  }

  rememberKey(key: string | null): void {
    if (key === null || this.#keySet.has(key)) return;
    if (this.#keys.length >= this.#maxlen) {
      const oldest = this.#keys.shift();
      if (oldest !== undefined) this.#keySet.delete(oldest);
    }
    this.#keys.push(key);
    this.#keySet.add(key);
  }

  forgetKey(key: string | null): void {
    if (key === null) return;
    this.#keySet.delete(key);
    const index = this.#keys.indexOf(key);
    if (index >= 0) this.#keys.splice(index, 1);
  }

  /** Atomic ID + title-key reserve: both or neither, so a
   * rejected duplicate never burns its ID (or vice versa). */
  tryReserveWithKey(galleryId: number, key: string | null): boolean {
    if (this.#set.has(galleryId)) return false;
    if (key !== null && this.#keySet.has(key)) return false;
    this.remember(galleryId);
    this.rememberKey(key);
    return true;
  }

  forgetWithKey(galleryId: number, key: string | null): void {
    this.forget(galleryId);
    this.forgetKey(key);
  }

  get keySize(): number {
    return this.#keySet.size;
  }
}

interface DetailEntry {
  storedAt: number;
  detail: GalleryDetail;
}

export class DetailCache {
  readonly #ttlSeconds: number;
  readonly #maxEntries: number;
  readonly #clock: Clock;
  #entries = new Map<number, DetailEntry>();

  constructor(
    ttlSeconds = 300,
    maxEntries = 128,
    clock: Clock = monotonicSeconds,
  ) {
    this.#ttlSeconds = ttlSeconds;
    this.#maxEntries = maxEntries;
    this.#clock = clock;
  }

  get(galleryId: number): GalleryDetail | null {
    const hit = this.#entries.get(galleryId);
    if (hit && this.#clock() - hit.storedAt < this.#ttlSeconds) {
      return hit.detail;
    }
    return null;
  }

  put(galleryId: number, detail: GalleryDetail): void {
    if (!this.#entries.has(galleryId)) {
      while (this.#entries.size > 0 && this.#entries.size >= this.#maxEntries) {
        let oldestId: number | null = null;
        let oldestAt = Infinity;
        for (const [id, entry] of this.#entries) {
          if (entry.storedAt < oldestAt) {
            oldestAt = entry.storedAt;
            oldestId = id;
          }
        }
        if (oldestId === null) break;
        this.#entries.delete(oldestId);
      }
    }
    // Map insertion order is not the eviction key (storedAt is), but
    // delete+set also refreshes iteration order on re-put.
    this.#entries.delete(galleryId);
    this.#entries.set(galleryId, { storedAt: this.#clock(), detail });
  }
}

/** Feed session store (core slice 2). Sessions are anonymous,
 * in-memory and disposable: Render sleep wipes them and the client
 * recreates seeded with its persisted seen list. Only the SHA-256
 * of the bearer token is stored (as the map key). Expiry/eviction
 * is lazy (checked on create + access) — no timers. */

export interface QueuedFeedCard {
  seq: number;
  item: FeedItem;
}

export interface FeedRefillError {
  status: number;
  retryAfterSeconds: number;
  at: number; // monotonic seconds
}

export interface SimilarPlanBatch {
  items: FeedItem[];
  errors: number;
  /** True when the plan's universe (tiers / ranked list) is drained. */
  exhausted?: boolean;
}

/** Per-session more-like-this candidate plan (tier state for
 * nhentai, ranked-list cursor for hanime). */
export interface SimilarPlan {
  nextBatch(n: number): Promise<SimilarPlanBatch>;
}

export interface FeedSession {
  idHash: string;
  source: FeedSource;
  mode: FeedMode;
  /** Feed quality channel identity (absent = legacy channel). */
  popularWindow?: PopularWindow;
  filters?: FeedFilters;
  similarTo?: { id: number };
  similarPlan?: SimilarPlan | null;
  /** Finite candidate universe (filtered pool / similar plan):
   * exhaustion comes from the source, not zero-new chunks. */
  finiteSource?: boolean;
  createdAt: number;
  lastAccessAt: number;
  expiresAt: number; // sliding idle deadline
  absoluteExpiresAt: number;
  nextSeq: number;
  queue: QueuedFeedCard[]; // ready window, ascending seq
  delivered: QueuedFeedCard[]; // ring for idempotent re-read
  seen: Set<number>; // every ID ever enqueued (+ excludeIds seed)
  seenKeys: Set<string>; // title dedupe keys ever enqueued (+ seed key)
  refill: Promise<void> | null; // single-flight background refill
  refillError: FeedRefillError | null;
  exhausted: boolean;
  zeroNewChunks: number;
}

export interface FeedSessionStoreOptions {
  maxSessions?: number;
  idleTtlSeconds?: number;
  absoluteTtlSeconds?: number;
  clock?: Clock;
  onEvict?: () => void;
  onExpire?: () => void;
}

export class FeedSessionStore {
  readonly #maxSessions: number;
  readonly #idleTtlSeconds: number;
  readonly #absoluteTtlSeconds: number;
  readonly #clock: Clock;
  readonly #onEvict: () => void;
  readonly #onExpire: () => void;
  /** Insertion order = LRU order (touch re-inserts). */
  #sessions = new Map<string, FeedSession>();

  constructor(options: FeedSessionStoreOptions = {}) {
    this.#maxSessions = Math.max(1, options.maxSessions ?? 256);
    this.#idleTtlSeconds = options.idleTtlSeconds ?? 1800;
    this.#absoluteTtlSeconds = options.absoluteTtlSeconds ?? 21_600;
    this.#clock = options.clock ?? monotonicSeconds;
    this.#onEvict = options.onEvict ?? (() => {});
    this.#onExpire = options.onExpire ?? (() => {});
  }

  get size(): number {
    return this.#sessions.size;
  }

  get idleTtlSeconds(): number {
    return this.#idleTtlSeconds;
  }

  get absoluteTtlSeconds(): number {
    return this.#absoluteTtlSeconds;
  }

  now(): number {
    return this.#clock();
  }

  /** Insert a session, sweeping expired ones and LRU-evicting the
   * oldest live sessions beyond the cap. */
  add(session: FeedSession): void {
    this.sweep();
    this.#sessions.delete(session.idHash);
    this.#sessions.set(session.idHash, session);
    while (this.#sessions.size > this.#maxSessions) {
      const oldest = this.#sessions.keys().next().value as string;
      if (oldest === session.idHash) break;
      this.#sessions.delete(oldest);
      this.#onEvict();
    }
  }

  /** Lookup with lazy expiry; a live hit slides the idle deadline
   * (never past the absolute cap) and refreshes LRU position. */
  get(idHash: string): FeedSession | null {
    const session = this.#sessions.get(idHash);
    if (!session) return null;
    if (this.#isExpired(session)) {
      this.#sessions.delete(idHash);
      this.#onExpire();
      return null;
    }
    const now = this.#clock();
    session.lastAccessAt = now;
    session.expiresAt = Math.min(
      now + this.#idleTtlSeconds,
      session.absoluteExpiresAt,
    );
    this.#sessions.delete(idHash);
    this.#sessions.set(idHash, session);
    return session;
  }

  delete(idHash: string): boolean {
    return this.#sessions.delete(idHash);
  }

  sweep(): void {
    for (const [idHash, session] of this.#sessions) {
      if (this.#isExpired(session)) {
        this.#sessions.delete(idHash);
        this.#onExpire();
      }
    }
  }

  #isExpired(session: FeedSession): boolean {
    const now = this.#clock();
    return now >= session.expiresAt || now >= session.absoluteExpiresAt;
  }
}

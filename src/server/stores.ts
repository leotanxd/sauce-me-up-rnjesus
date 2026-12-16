/** In-process state stores. Node's single-threaded execution makes
 * synchronous check-and-reserve atomic provided callers do not await
 * between the check and the reservation. */

import type { GalleryDetail } from "./upstream/models.js";

export type Clock = () => number; // monotonic seconds
export const monotonicSeconds: Clock = () => performance.now() / 1000;

export class RecentServedStore {
  readonly #maxlen: number;
  #ids: number[] = [];
  #set = new Set<number>();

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

/** Hanime.tv catalogue source (catalogue-only, Leo's choice
 * 2026-12-16): randomized poster cards, tap opens hanime.tv.
 * No in-app playback, no signature replication, no stream proxy.
 *
 * The guest index dump (research-hanime-api.md) returns the whole
 * catalogue in one CDN-cached response; we cache it ~1h and
 * shuffle locally, so upstream load is near zero. This picker owns
 * a SEPARATE JsonHttpClient (own cooldown + token bucket), its own
 * no-repeat store and cache — hanime failures can never consume
 * nhentai budget, trip its cooldown, or block its feed. */

import type {
  FeedFilters,
  FeedMode,
  HanimeItem,
  PopularWindow,
} from "../../shared/api-types.js";
import { dedupeKeyForTitle } from "../../shared/title-key.js";
import { HttpError } from "../http/errors.js";
import { mintVariantUrls, registerImageHosts } from "../img/index.js";
import { consoleLogger, type Logger } from "../http/request-context.js";
import type { Metrics } from "../metrics.js";
import {
  monotonicSeconds,
  RecentServedStore,
  type Clock,
  type SimilarPlan,
} from "../stores.js";
import { UpstreamBlocked } from "./errors.js";
import type { JsonHttpClient } from "./http-client.js";

export interface HanimePickerOptions {
  http: JsonHttpClient;
  indexUrl: string;
  cacheTtlSeconds?: number;
  recentMax?: number;
  enabled?: boolean;
  upstream502Text?: string;
  metrics?: Metrics | null;
  logger?: Logger;
  clock?: Clock;
  random?: () => number;
  /** FEED_QUALITY_ENABLED=0: title dedupe off, new params rejected
   * upstream of here; legacy behaviour restored. */
  feedQualityEnabled?: boolean;
}

export interface HanimeBatchOptions {
  window?: PopularWindow;
  filters?: FeedFilters;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function intOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.trunc(value)
    : null;
}

/** Parse one index entry; null for entries we cannot render. */
export function parseHanimeEntry(raw: unknown): HanimeItem | null {
  if (!isRecord(raw)) return null;
  const slug = str(raw.slug);
  const title = str(raw.name) ?? str(raw.title);
  const id = intOrNull(raw.id);
  if (!slug || !title || id === null) return null;
  if (!/^[a-z0-9][a-z0-9-]*$/i.test(slug)) return null;
  const posterUrl = str(raw.poster_url) ?? str(raw.posterUrl);
  const coverUrl = str(raw.cover_url) ?? str(raw.coverUrl);
  if (!posterUrl && !coverUrl) return null;
  const tags = Array.isArray(raw.tags)
    ? raw.tags.filter((tag): tag is string => typeof tag === "string")
    : [];
  return {
    kind: "hanime",
    source: "hanime",
    id,
    slug,
    title,
    url: `https://hanime.tv/videos/hentai/${slug}`,
    posterUrl,
    coverUrl,
    brand: str(raw.brand),
    tags,
    views: intOrNull(raw.views),
    likes: intOrNull(raw.likes),
  };
}

/** Parse the index dump: `{data: [...]}` or a bare array. */
export function parseHanimeIndex(payload: unknown): HanimeItem[] {
  const list = Array.isArray(payload)
    ? payload
    : isRecord(payload) && Array.isArray(payload.data)
      ? payload.data
      : [];
  const items: HanimeItem[] = [];
  const seen = new Set<number>();
  for (const entry of list) {
    const item = parseHanimeEntry(entry);
    if (!item || seen.has(item.id)) continue;
    seen.add(item.id);
    items.push(withVariants(item));
  }
  return items;
}

function withVariants(item: HanimeItem): HanimeItem {
  const source = item.posterUrl ?? item.coverUrl;
  if (source) registerImageHosts([source]);
  return { ...item, ...mintVariantUrls(source) };
}

export class HanimePicker {
  readonly #http: JsonHttpClient;
  readonly #indexUrl: string;
  readonly #cacheTtlSeconds: number;
  readonly #enabled: boolean;
  readonly #upstream502Text: string;
  readonly #metrics: Metrics | null;
  readonly #logger: Logger;
  readonly #clock: Clock;
  readonly #random: () => number;
  readonly #recent: RecentServedStore;
  readonly #feedQualityEnabled: boolean;

  #catalogue: HanimeItem[] | null = null;
  #catalogueAt = 0;
  #inFlight: Promise<HanimeItem[]> | null = null;
  /** Shuffled deck for random draws; reshuffled when drained. */
  #deck: HanimeItem[] = [];
  /** Views-sorted list + cursor for popular draws. */
  #popular: HanimeItem[] = [];
  #popularCursor = 0;

  constructor(options: HanimePickerOptions) {
    this.#http = options.http;
    this.#indexUrl = options.indexUrl;
    this.#cacheTtlSeconds = options.cacheTtlSeconds ?? 3600;
    this.#enabled = options.enabled ?? true;
    this.#upstream502Text =
      options.upstream502Text ?? "Upstream request failed. Please retry.";
    this.#metrics = options.metrics ?? null;
    this.#logger = options.logger ?? consoleLogger;
    this.#clock = options.clock ?? monotonicSeconds;
    this.#random = options.random ?? Math.random;
    this.#recent = new RecentServedStore(options.recentMax ?? 1000);
    this.#feedQualityEnabled = options.feedQualityEnabled ?? true;
  }

  async #loadCatalogue(): Promise<HanimeItem[]> {
    if (!this.#enabled) {
      throw new HttpError(503, "Hanime source is disabled.", {
        "Retry-After": "3600",
      });
    }
    const fresh =
      this.#catalogue !== null &&
      this.#clock() - this.#catalogueAt < this.#cacheTtlSeconds;
    if (fresh) return this.#catalogue!;
    if (this.#inFlight) return this.#inFlight;
    this.#inFlight = (async () => {
      try {
        const payload = await this.#http.getJson(this.#indexUrl);
        const items = parseHanimeIndex(payload);
        if (items.length === 0) {
          throw new Error("Hanime index returned no usable entries.");
        }
        this.#catalogue = items;
        this.#catalogueAt = this.#clock();
        this.#deck = [];
        this.#popular = [...items].sort(
          (a, b) => (b.views ?? 0) - (a.views ?? 0),
        );
        this.#popularCursor = 0;
        this.#metrics?.hanimeIndexLoaded(items.length);
        return items;
      } catch (error) {
        // Stale-on-error: an expired catalogue beats an error card.
        if (this.#catalogue !== null) {
          this.#logger.warn(
            `Hanime index refresh failed; serving stale catalogue: ${error instanceof Error ? error.message : String(error)}`,
          );
          return this.#catalogue;
        }
        if (error instanceof UpstreamBlocked) {
          throw new HttpError(503, error.message, {
            "Retry-After": String(Math.max(1, Math.ceil(error.retryAfter))),
          });
        }
        if (error instanceof HttpError) throw error;
        this.#logger.warn(
          `Hanime index fetch failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        throw new HttpError(502, this.#upstream502Text);
      } finally {
        this.#inFlight = null;
      }
    })();
    return this.#inFlight;
  }

  #reshuffle(catalogue: HanimeItem[]): void {
    this.#deck = [...catalogue];
    for (let i = this.#deck.length - 1; i > 0; i -= 1) {
      const j = Math.floor(this.#random() * (i + 1));
      [this.#deck[i], this.#deck[j]] = [this.#deck[j], this.#deck[i]];
    }
  }

  #keyFor(item: HanimeItem): string | null {
    return this.#feedQualityEnabled
      ? dedupeKeyForTitle(item.title, item.brand)
      : null;
  }

  #reserve(item: HanimeItem): boolean {
    return this.#recent.tryReserveWithKey(item.id, this.#keyFor(item));
  }

  #forceReserve(item: HanimeItem): void {
    this.#recent.forgetWithKey(item.id, this.#keyFor(item));
    this.#reserve(item);
  }

  /** Draw one item honouring the no-repeat window (+ title key).
   * Synchronous after catalogue load, so reserve-at-draw is atomic. */
  #draw(catalogue: HanimeItem[], mode: FeedMode): HanimeItem {
    if (mode === "popular") {
      for (let scanned = 0; scanned < this.#popular.length; scanned += 1) {
        const item =
          this.#popular[this.#popularCursor % this.#popular.length];
        this.#popularCursor += 1;
        if (this.#reserve(item)) return item;
      }
      // Whole catalogue inside the no-repeat window: serve the
      // most-viewed anyway rather than erroring.
      const top = this.#popular[0];
      this.#forceReserve(top);
      return top;
    }
    for (;;) {
      if (this.#deck.length === 0) this.#reshuffle(catalogue);
      const item = this.#deck.pop()!;
      if (this.#reserve(item)) return item;
      // Deck drained into the no-repeat window (small catalogue):
      // if everything left is recent, accept a repeat.
      if (
        this.#deck.every(
          (entry) =>
            this.#recent.has(entry.id) ||
            this.#recent.hasKey(this.#keyFor(entry)),
        )
      ) {
        this.#forceReserve(item);
        return item;
      }
    }
  }

  /** Local honest filter: tags include/exclude (case-insensitive,
   * exact tag strings) + brand. Language/pages/artist/etc are
   * rejected at validation for hanime, never silently ignored. */
  #matchesFilters(item: HanimeItem, filters: FeedFilters): boolean {
    const tags = new Set(item.tags.map((tag) => tag.toLowerCase()));
    for (const tag of filters.includeTags ?? []) {
      if (!tags.has(tag)) return false;
    }
    for (const tag of filters.excludeTags ?? []) {
      if (tags.has(tag)) return false;
    }
    if (filters.brand) {
      if (!item.brand || item.brand.toLowerCase() !== filters.brand) {
        return false;
      }
    }
    return true;
  }

  #assertWindow(window: PopularWindow | undefined): void {
    if (window !== undefined && window !== "all") {
      throw new HttpError(422, [
        {
          type: "value_error",
          loc: ["body", "popularWindow"],
          msg: "Hanime only supports the 'all' popular window",
          input: window,
        },
      ]);
    }
  }

  async nextSingle(
    mode: FeedMode,
    window?: PopularWindow,
  ): Promise<HanimeItem> {
    this.#assertWindow(window);
    const catalogue = await this.#loadCatalogue();
    const item = this.#draw(catalogue, mode);
    this.#metrics?.hanimePickServed();
    return withVariants(item);
  }

  async batch(
    n: number,
    mode: FeedMode,
    options: HanimeBatchOptions = {},
  ): Promise<{ items: HanimeItem[]; errors: number; exhausted?: boolean }> {
    this.#assertWindow(options.window);
    const catalogue = await this.#loadCatalogue();
    const filters = options.filters;
    const filtering = Boolean(
      filters &&
        (filters.includeTags?.length ||
          filters.excludeTags?.length ||
          filters.brand),
    );
    if (filtering && filters) {
      // Finite filtered universe: walk candidates in channel order
      // (views for popular, shuffled for random), reserving as we
      // go; drained = exhausted, honestly.
      const candidates = catalogue.filter((item) =>
        this.#matchesFilters(item, filters),
      );
      if (mode === "popular") {
        candidates.sort((a, b) => (b.views ?? 0) - (a.views ?? 0));
      } else {
        for (let i = candidates.length - 1; i > 0; i -= 1) {
          const j = Math.floor(this.#random() * (i + 1));
          [candidates[i], candidates[j]] = [candidates[j], candidates[i]];
        }
      }
      const items: HanimeItem[] = [];
      let scannedAll = true;
      for (const item of candidates) {
        if (items.length >= n) {
          scannedAll = false;
          break;
        }
        if (this.#reserve(item)) items.push(withVariants(item));
      }
      this.#metrics?.hanimePickServed(items.length);
      return { items, errors: 0, exhausted: scannedAll };
    }
    const items: HanimeItem[] = [];
    const seen = new Set<number>();
    // Bounded draws: duplicates only occur when the catalogue is
    // smaller than the batch + no-repeat window.
    for (let attempt = 0; attempt < n * 4 && items.length < n; attempt += 1) {
      const item = this.#draw(catalogue, mode);
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      items.push(withVariants(item));
    }
    this.#metrics?.hanimePickServed(items.length);
    return { items, errors: 0 };
  }

  /** More-like-this, local and free: rank the catalogue by
   * shared-tag count + same-brand bonus, tie-break views. Seed
   * 404s honestly; zero-signal items are not "similar". */
  async createSimilarPlan(
    seedId: number,
    filters?: FeedFilters,
  ): Promise<{ seedKey: string | null; plan: SimilarPlan }> {
    const catalogue = await this.#loadCatalogue();
    const seed = catalogue.find((item) => item.id === seedId);
    if (!seed) throw new HttpError(404, "Seed video not found.");
    const seedTags = new Set(seed.tags.map((tag) => tag.toLowerCase()));
    const ranked = catalogue
      .filter((item) => item.id !== seedId)
      .filter((item) => !filters || this.#matchesFilters(item, filters))
      .map((item) => {
        const shared = item.tags.filter((tag) =>
          seedTags.has(tag.toLowerCase()),
        ).length;
        const sameBrand =
          seed.brand !== null &&
          item.brand !== null &&
          seed.brand.toLowerCase() === item.brand.toLowerCase();
        return { item, score: shared + (sameBrand ? 2 : 0) };
      })
      .filter((entry) => entry.score > 0)
      .sort(
        (a, b) =>
          b.score - a.score || (b.item.views ?? 0) - (a.item.views ?? 0),
      )
      .map((entry) => entry.item);
    let cursor = 0;
    const plan: SimilarPlan = {
      nextBatch: async (n: number) => {
        const items: HanimeItem[] = [];
        while (cursor < ranked.length && items.length < n) {
          const item = ranked[cursor];
          cursor += 1;
          if (this.#reserve(item)) items.push(withVariants(item));
        }
        this.#metrics?.hanimePickServed(items.length);
        return { items, errors: 0, exhausted: cursor >= ranked.length };
      },
    };
    return { seedKey: this.#keyFor(seed), plan };
  }

  /** Drop cached catalogue/deck (stub control + tests). */
  clearCache(): void {
    this.#catalogue = null;
    this.#catalogueAt = 0;
    this.#deck = [];
    this.#popular = [];
    this.#popularCursor = 0;
  }

  async close(): Promise<void> {
    await this.#http.close();
  }
}

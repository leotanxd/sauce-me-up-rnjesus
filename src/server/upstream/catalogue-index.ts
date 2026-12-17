/** Sampled nhentai catalogue index (core slice 1).
 *
 * A full catalogue snapshot is quota-impossible (6k-10k search
 * pages at 15 tokens/min), so we sample: ~2,500 random entries
 * (100 uniform random pages) + 250 popular entries (pages 1-10 of
 * popular-week, rank order kept). Cards are served from index
 * metadata (title/thumb/cover already in the search payload) with
 * detail fetched lazily at reveal/page-browse time, which is what
 * actually moves the quota ceiling: buffer refills cost zero
 * upstream. The sampler spends only spare budget (see sampleOnce)
 * and SearchPool remains the fallback whenever the index is cold,
 * small, exhausted into the no-repeat window, or disabled via
 * CATALOGUE_INDEX_ENABLED=0 (pure legacy behaviour).
 */

import type { FeedMode } from "../../shared/api-types.js";
import { consoleLogger, type Logger } from "../http/request-context.js";
import type { Metrics } from "../metrics.js";
import { monotonicSeconds, type Clock } from "../stores.js";
import type { JsonHttpClient } from "./http-client.js";
import {
  gallerySummaryFromSearchItem,
  type GallerySummary,
} from "./models.js";
import { buildSearchUrl } from "./pools.js";

export interface IndexEntry extends GallerySummary {
  mediaId: string | null;
  fetchedAt: number; // monotonic seconds
  source: FeedMode;
  /** Rank within popular-week (popular index only). */
  rank?: number;
}

export type CatalogueHttp = Pick<
  JsonHttpClient,
  "getJson" | "budgetLevel" | "cooldownRemaining" | "lastBudgetWaitAt"
>;

export interface CatalogueIndexOptions {
  enabled?: boolean;
  randomTarget?: number;
  popularTarget?: number;
  randomTtlSeconds?: number;
  popularTtlSeconds?: number;
  samplerMaxPerMinute?: number;
  samplerMinBucketLevel?: number;
  minEntries?: number;
  metrics?: Metrics | null;
  clock?: Clock;
  random?: () => number;
  logger?: Logger;
  /** Delay scheduler for the sampler loop (tests inject a fake). */
  scheduleDelay?: (task: () => void, delayMs: number) => () => void;
  /** IDs currently reserved in the no-repeat window are evicted
   * last when the index is above target. */
  isReserved?: (id: number) => boolean;
}

interface ModeIndex {
  entries: Map<number, IndexEntry>;
  deck: number[];
  cursor: number;
  numPages: number | null;
  nextPopularPage: number;
  sampledPages: Set<number>;
}

function newModeIndex(): ModeIndex {
  return {
    entries: new Map(),
    deck: [],
    cursor: 0,
    numPages: null,
    nextPopularPage: 1,
    sampledPages: new Set(),
  };
}

const PAGE_SIZE = 25;

export class CatalogueIndex {
  readonly #http: CatalogueHttp;
  readonly #enabled: boolean;
  readonly #targets: Record<FeedMode, number>;
  readonly #ttls: Record<FeedMode, number>;
  readonly #samplerMaxPerMinute: number;
  readonly #samplerMinBucketLevel: number;
  readonly #minEntries: number;
  readonly #metrics: Metrics | null;
  readonly #clock: Clock;
  readonly #random: () => number;
  readonly #logger: Logger;
  readonly #scheduleDelay: (task: () => void, delayMs: number) => () => void;
  readonly #isReserved: (id: number) => boolean;
  readonly #indexes: Record<FeedMode, ModeIndex> = {
    random: newModeIndex(),
    popular: newModeIndex(),
  };
  #sampleTimestamps: number[] = [];
  #sampling: Promise<boolean> | null = null;
  #cancelScheduled: (() => void) | null = null;
  #closed = false;
  #loggedNumPages = false;

  constructor(http: CatalogueHttp, options: CatalogueIndexOptions = {}) {
    this.#http = http;
    this.#enabled = options.enabled ?? true;
    this.#targets = {
      random: options.randomTarget ?? 2500,
      popular: options.popularTarget ?? 250,
    };
    this.#ttls = {
      random: options.randomTtlSeconds ?? 86_400,
      popular: options.popularTtlSeconds ?? 3600,
    };
    this.#samplerMaxPerMinute = options.samplerMaxPerMinute ?? 2;
    this.#samplerMinBucketLevel = options.samplerMinBucketLevel ?? 3;
    this.#minEntries = options.minEntries ?? 100;
    this.#metrics = options.metrics ?? null;
    this.#clock = options.clock ?? monotonicSeconds;
    this.#random = options.random ?? Math.random;
    this.#logger = options.logger ?? consoleLogger;
    this.#scheduleDelay =
      options.scheduleDelay ??
      ((task, delayMs) => {
        const timer = setTimeout(task, delayMs);
        timer.unref();
        return () => clearTimeout(timer);
      });
    this.#isReserved = options.isReserved ?? (() => false);
  }

  get enabled(): boolean {
    return this.#enabled;
  }

  size(mode: FeedMode): number {
    return this.#indexes[mode].entries.size;
  }

  numPages(mode: FeedMode): number | null {
    return this.#indexes[mode].numPages;
  }

  has(mode: FeedMode, id: number): boolean {
    return this.#indexes[mode].entries.has(id);
  }

  /** Boot seed: page 1 per mode only (learn num_pages, seed 25+25)
   * — same cost as the legacy warm-up. Throws on failure like the
   * pool warm-up did; the caller logs and continues. */
  async warmUp(deadline: number | null = null): Promise<void> {
    if (!this.#enabled) return;
    let firstError: unknown = null;
    for (const mode of ["random", "popular"] as const) {
      try {
        await this.#fetchAndIngest(mode, 1, deadline);
      } catch (error) {
        if (firstError === null) firstError = error;
      }
    }
    this.scheduleSampler();
    if (firstError !== null) throw firstError;
  }

  /** Merge search summaries into an index (dedupe by id, refresh
   * fetchedAt). Popular entries also join the random index. */
  ingest(
    mode: FeedMode,
    summaries: GallerySummary[],
    options: { numPages?: number | null; page?: number } = {},
  ): void {
    const index = this.#indexes[mode];
    if (options.numPages != null && options.numPages > 0) {
      index.numPages = options.numPages;
      if (!this.#loggedNumPages) {
        this.#loggedNumPages = true;
        this.#logger.info(
          `Catalogue index: english num_pages=${options.numPages} (sampled index, targets random=${this.#targets.random} popular=${this.#targets.popular}).`,
        );
      }
    }
    if (options.page !== undefined) index.sampledPages.add(options.page);
    const now = this.#clock();
    summaries.forEach((summary, position) => {
      const rank =
        mode === "popular"
          ? ((options.page ?? 1) - 1) * PAGE_SIZE + position
          : undefined;
      this.#upsert(mode, summary, now, rank);
      if (mode === "popular") this.#upsert("random", summary, now, undefined);
    });
    this.#evictAboveTarget(mode);
    if (mode === "popular") this.#evictAboveTarget("random");
    this.#metrics?.catalogueSize(mode, index.entries.size);
    if (mode === "popular") {
      this.#metrics?.catalogueSize("random", this.#indexes.random.entries.size);
    }
  }

  #upsert(
    mode: FeedMode,
    summary: GallerySummary,
    now: number,
    rank: number | undefined,
  ): void {
    const index = this.#indexes[mode];
    const existing = index.entries.get(summary.id);
    index.entries.set(summary.id, {
      id: summary.id,
      englishTitle: summary.englishTitle ?? existing?.englishTitle ?? null,
      thumbnailPath: summary.thumbnailPath ?? existing?.thumbnailPath ?? null,
      coverPath: summary.coverPath ?? existing?.coverPath ?? null,
      mediaId: summary.mediaId ?? existing?.mediaId ?? null,
      fetchedAt: now,
      source: mode,
      ...(rank !== undefined ? { rank } : existing?.rank !== undefined && mode === "popular" ? { rank: existing.rank } : {}),
    });
  }

  #evictAboveTarget(mode: FeedMode): void {
    const index = this.#indexes[mode];
    const target = this.#targets[mode];
    while (index.entries.size > target) {
      let victim: IndexEntry | null = null;
      for (const entry of index.entries.values()) {
        if (this.#isReserved(entry.id)) continue;
        if (victim === null || entry.fetchedAt < victim.fetchedAt) {
          victim = entry;
        }
      }
      // Everything reserved: evict oldest anyway (bound is hard).
      if (victim === null) {
        for (const entry of index.entries.values()) {
          if (victim === null || entry.fetchedAt < victim.fetchedAt) {
            victim = entry;
          }
        }
      }
      if (victim === null) break;
      index.entries.delete(victim.id);
    }
  }

  /** Drop an entry everywhere (detail 404 / non-English on the
   * lazy detail fetch). */
  evict(id: number): void {
    for (const mode of ["random", "popular"] as const) {
      this.#indexes[mode].entries.delete(id);
    }
    this.#metrics?.catalogueEvictedNotFound();
  }

  #isFresh(mode: FeedMode, entry: IndexEntry): boolean {
    return this.#clock() - entry.fetchedAt < this.#ttls[mode];
  }

  /** Synchronous draw. `accept` is the caller's atomic
   * check-and-reserve (no-repeat window / session seen set): it is
   * called at most once per candidate and must reserve on true.
   * Returns null when the index cannot serve (disabled, below the
   * minimum size, or every candidate rejected) — the caller falls
   * back to the legacy SearchPool path. Fresh entries are served
   * first; stale entries only when no fresh candidate is accepted
   * (stale-on-error posture while the sampler refreshes). */
  draw(mode: FeedMode, accept: (id: number) => boolean): IndexEntry | null {
    if (!this.#enabled) return null;
    const index = this.#indexes[mode];
    if (index.entries.size < this.#minEntries) {
      this.scheduleSampler();
      return null;
    }
    const entry =
      mode === "popular"
        ? this.#drawPopular(index, accept)
        : this.#drawRandom(index, accept);
    if (entry !== null) this.#metrics?.catalogueServed(mode);
    this.scheduleSampler();
    return entry;
  }

  #drawRandom(
    index: ModeIndex,
    accept: (id: number) => boolean,
  ): IndexEntry | null {
    for (const freshOnly of [true, false]) {
      if (index.deck.length === 0) this.#reshuffle(index);
      const skipped: number[] = [];
      const scanLimit = index.deck.length;
      let found: IndexEntry | null = null;
      for (let scanned = 0; scanned < scanLimit; scanned += 1) {
        const id = index.deck.pop()!;
        const entry = index.entries.get(id);
        if (!entry) continue; // evicted since the deck was built
        if (freshOnly && !this.#isFresh("random", entry)) {
          skipped.push(id);
          continue;
        }
        if (!accept(id)) {
          skipped.push(id);
          continue;
        }
        found = entry;
        break;
      }
      // Rejected/stale candidates stay available for other draws.
      index.deck.unshift(...skipped);
      if (found) return found;
      if (index.deck.length === 0) return null;
    }
    return null;
  }

  #drawPopular(
    index: ModeIndex,
    accept: (id: number) => boolean,
  ): IndexEntry | null {
    const ranked = [...index.entries.values()].sort(
      (a, b) =>
        (a.rank ?? Infinity) - (b.rank ?? Infinity) ||
        a.fetchedAt - b.fetchedAt,
    );
    if (ranked.length === 0) return null;
    for (const freshOnly of [true, false]) {
      for (let scanned = 0; scanned < ranked.length; scanned += 1) {
        const entry = ranked[index.cursor % ranked.length];
        index.cursor = (index.cursor + 1) % ranked.length;
        if (freshOnly && !this.#isFresh("popular", entry)) continue;
        if (!accept(entry.id)) continue;
        return entry;
      }
    }
    return null;
  }

  #reshuffle(index: ModeIndex): void {
    index.deck = [...index.entries.keys()];
    for (let i = index.deck.length - 1; i > 0; i -= 1) {
      const j = Math.floor(this.#random() * (i + 1));
      [index.deck[i], index.deck[j]] = [index.deck[j], index.deck[i]];
    }
  }

  needsSampling(mode: FeedMode): boolean {
    if (!this.#enabled) return false;
    const index = this.#indexes[mode];
    if (index.entries.size < this.#targets[mode]) return true;
    let oldest = Infinity;
    for (const entry of index.entries.values()) {
      oldest = Math.min(oldest, entry.fetchedAt);
    }
    return this.#clock() - oldest >= this.#ttls[mode];
  }

  /** Kick the background sampler loop if there is anything to
   * sample. Cheap and idempotent; the loop itself is gated by
   * sampleOnce's spare-budget rules. */
  scheduleSampler(): void {
    if (!this.#enabled || this.#closed || this.#cancelScheduled) return;
    if (!this.needsSampling("random") && !this.needsSampling("popular")) {
      return;
    }
    const intervalMs =
      this.#samplerMaxPerMinute > 0
        ? Math.ceil(60_000 / this.#samplerMaxPerMinute)
        : 30_000;
    this.#cancelScheduled = this.#scheduleDelay(() => {
      this.#cancelScheduled = null;
      void this.sampleOnce().then(() => this.scheduleSampler());
    }, intervalMs);
  }

  /** One opportunistic sample. Spends a search token only when ALL
   * spare-budget rules hold: no cooldown, bucket level at/above
   * the floor, no pick waited on budget in the last 60s, and the
   * sampler's own rate cap (default 2/min) has room. Never throws;
   * failures are logged/metric-counted, stale entries keep
   * serving. Returns true when a page was fetched. */
  sampleOnce(): Promise<boolean> {
    if (this.#sampling) return this.#sampling;
    this.#sampling = this.#sampleOnce().finally(() => {
      this.#sampling = null;
    });
    return this.#sampling;
  }

  async #sampleOnce(): Promise<boolean> {
    if (!this.#enabled || this.#closed) return false;
    const mode = this.#pickSampleMode();
    if (mode === null) return false;
    if (this.#http.cooldownRemaining() > 0) return false;
    if (this.#http.budgetLevel() < this.#samplerMinBucketLevel) return false;
    if (this.#clock() - this.#http.lastBudgetWaitAt() < 60) return false;
    if (!this.#rateWindowHasRoom()) return false;

    const index = this.#indexes[mode];
    let page: number;
    if (mode === "popular") {
      const maxPage = Math.max(1, Math.ceil(this.#targets.popular / PAGE_SIZE));
      page = index.nextPopularPage;
      index.nextPopularPage = page >= maxPage ? 1 : page + 1;
    } else if (index.numPages === null) {
      page = 1;
    } else {
      page = this.#randomPage(index);
    }

    try {
      const count = await this.#fetchAndIngest(mode, page, null, true);
      if (count === 0 && mode === "random" && (index.numPages ?? 1) > 1) {
        // Shrinking catalogue / empty random page: retry once on a
        // different page, still inside the sampler rate cap.
        this.#metrics?.catalogueEmptyPage();
        if (this.#rateWindowHasRoom()) {
          let retry = this.#randomPage(index);
          if (retry === page) retry = page === 1 ? 2 : page - 1;
          await this.#fetchAndIngest(mode, retry, null, true);
        }
      }
      return true;
    } catch (error) {
      this.#logger.warn(
        `Catalogue sampler (${mode} page ${page}) failed; serving stale index: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }

  #pickSampleMode(): FeedMode | null {
    const randomNeeds = this.needsSampling("random");
    const popularNeeds = this.needsSampling("popular");
    if (!randomNeeds && !popularNeeds) return null;
    // Popular head first (small target, churns hourly), then the
    // random sample; once both are at target, refresh whichever
    // is stale.
    if (popularNeeds && this.size("popular") < this.#targets.popular) {
      return "popular";
    }
    if (randomNeeds && this.size("random") < this.#targets.random) {
      return "random";
    }
    return popularNeeds ? "popular" : "random";
  }

  #randomPage(index: ModeIndex): number {
    const numPages = Math.max(1, index.numPages ?? 1);
    // Bias away from already-sampled pages when we can.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const page = 1 + Math.floor(this.#random() * numPages);
      if (!index.sampledPages.has(page)) return page;
    }
    return 1 + Math.floor(this.#random() * numPages);
  }

  #rateWindowHasRoom(): boolean {
    const now = this.#clock();
    this.#sampleTimestamps = this.#sampleTimestamps.filter(
      (at) => now - at < 60,
    );
    return this.#sampleTimestamps.length < this.#samplerMaxPerMinute;
  }

  async #fetchAndIngest(
    mode: FeedMode,
    page: number,
    deadline: number | null,
    sampled = false,
  ): Promise<number> {
    if (sampled) {
      this.#sampleTimestamps.push(this.#clock());
      this.#metrics?.catalogueSamplerCall(mode);
    }
    const data = await this.#http.getJson(buildSearchUrl(page, mode), deadline);
    if (typeof data !== "object" || data === null || Array.isArray(data)) {
      throw new TypeError("Upstream search response was not an object.");
    }
    const record = data as Record<string, unknown>;
    const learned = record.num_pages;
    const result = Array.isArray(record.result) ? record.result : [];
    const summaries = result
      .map((item) => gallerySummaryFromSearchItem(item))
      .filter((item): item is GallerySummary => item !== null);
    this.ingest(mode, summaries, {
      numPages:
        typeof learned === "number" && Number.isInteger(learned) && learned > 0
          ? learned
          : null,
      page,
    });
    return summaries.length;
  }

  close(): void {
    this.#closed = true;
    this.#cancelScheduled?.();
    this.#cancelScheduled = null;
  }
}

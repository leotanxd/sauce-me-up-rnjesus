/** Sampled nhentai catalogue index (core slice 1).
 *
 * A full catalogue snapshot is quota-impossible (6k-10k search
 * pages at 15 tokens/min), so we sample: ~2,500 random entries
 * (100 uniform random pages) + 250 popular entries (pages 1-10 of
 * popular-week, rank order kept). Cards are served from index
 * metadata (title/thumb/cover already in the search payload) with
 * detail fetched lazily at reveal/page-browse time, which is what
 * actually moves the quota ceiling: buffer refills cost zero
 * upstream. The sampler spends spare budget once warm, but gets
 * priority while a channel is cold (below the cold target — see
 * sampleOnce): with minEntries at the warm-up seed size the index
 * serves from boot, and the cold sampler fills the deck before
 * the no-repeat window can exhaust it into the legacy path.
 * and SearchPool remains the fallback whenever the index is cold,
 * small, exhausted into the no-repeat window, or disabled via
 * CATALOGUE_INDEX_ENABLED=0 (pure legacy behaviour).
 */

import type { FeedMode, PopularWindow } from "../../shared/api-types.js";
import { titleKeys } from "../../shared/title-key.js";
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
  /** Popular window this entry was sampled from (popular only). */
  window?: PopularWindow;
  /** Rank within its popular window (popular index only). */
  rank?: number;
  /** Precomputed title dedupe keys (feed quality). */
  coreKey: string | null;
  groupKey: string | null;
  dedupeKey: string | null;
}

/** Index channels: random plus one popular chart per window. */
export type CatalogueChannel = "random" | `popular:${PopularWindow}`;

export function catalogueChannel(
  mode: FeedMode,
  window: PopularWindow = "week",
): CatalogueChannel {
  return mode === "popular" ? `popular:${window}` : "random";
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
  /** Per-window overrides; defaults today 125/15m, week =
   * popularTarget/popularTtlSeconds, month 250/6h, all 250/24h. */
  popularWindowTargets?: Partial<Record<PopularWindow, number>>;
  popularWindowTtlSeconds?: Partial<Record<PopularWindow, number>>;
  samplerMaxPerMinute?: number;
  samplerMinBucketLevel?: number;
  /** Cold-phase sampler rate cap (default 6/min) and the entry
   * count below which a channel counts as cold (default 250,
   * capped at the channel target). */
  samplerColdMaxPerMinute?: number;
  samplerColdTargetEntries?: number;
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
  channel: CatalogueChannel;
  mode: FeedMode;
  window: PopularWindow;
  entries: Map<number, IndexEntry>;
  deck: number[];
  cursor: number;
  numPages: number | null;
  nextPopularPage: number;
  sampledPages: Set<number>;
  /** Last time a draw demanded this channel (sampler priority).
   * Null = cold: never sampled until first use (week/random are
   * the legacy always-sampled channels). */
  lastDemandAt: number | null;
}

function newModeIndex(channel: CatalogueChannel): ModeIndex {
  const popular = channel.startsWith("popular:");
  return {
    channel,
    mode: popular ? "popular" : "random",
    window: popular
      ? (channel.slice("popular:".length) as PopularWindow)
      : "week",
    entries: new Map(),
    deck: [],
    cursor: 0,
    numPages: null,
    nextPopularPage: 1,
    sampledPages: new Set(),
    lastDemandAt: null,
  };
}

const PAGE_SIZE = 25;

export class CatalogueIndex {
  readonly #http: CatalogueHttp;
  readonly #enabled: boolean;
  readonly #targets: Record<CatalogueChannel, number>;
  readonly #ttls: Record<CatalogueChannel, number>;
  readonly #samplerMaxPerMinute: number;
  readonly #samplerMinBucketLevel: number;
  readonly #samplerColdMaxPerMinute: number;
  readonly #samplerColdTargetEntries: number;
  readonly #minEntries: number;
  readonly #metrics: Metrics | null;
  readonly #clock: Clock;
  readonly #random: () => number;
  readonly #logger: Logger;
  readonly #scheduleDelay: (task: () => void, delayMs: number) => () => void;
  readonly #isReserved: (id: number) => boolean;
  readonly #indexes: Record<CatalogueChannel, ModeIndex> = {
    random: newModeIndex("random"),
    "popular:today": newModeIndex("popular:today"),
    "popular:week": newModeIndex("popular:week"),
    "popular:month": newModeIndex("popular:month"),
    "popular:all": newModeIndex("popular:all"),
  };
  #sampleTimestamps: number[] = [];
  #sampling: Promise<boolean> | null = null;
  #cancelScheduled: (() => void) | null = null;
  #closed = false;
  #loggedNumPages = false;

  constructor(http: CatalogueHttp, options: CatalogueIndexOptions = {}) {
    this.#http = http;
    this.#enabled = options.enabled ?? true;
    const windowTargets: Record<PopularWindow, number> = {
      today: 125,
      week: options.popularTarget ?? 250,
      month: 250,
      all: 250,
      ...options.popularWindowTargets,
    };
    const windowTtls: Record<PopularWindow, number> = {
      today: 900,
      week: options.popularTtlSeconds ?? 3600,
      month: 21_600,
      all: 86_400,
      ...options.popularWindowTtlSeconds,
    };
    this.#targets = {
      random: options.randomTarget ?? 2500,
      "popular:today": windowTargets.today,
      "popular:week": windowTargets.week,
      "popular:month": windowTargets.month,
      "popular:all": windowTargets.all,
    };
    this.#ttls = {
      random: options.randomTtlSeconds ?? 86_400,
      "popular:today": windowTtls.today,
      "popular:week": windowTtls.week,
      "popular:month": windowTtls.month,
      "popular:all": windowTtls.all,
    };
    this.#samplerMaxPerMinute = options.samplerMaxPerMinute ?? 2;
    this.#samplerMinBucketLevel = options.samplerMinBucketLevel ?? 3;
    this.#samplerColdMaxPerMinute = options.samplerColdMaxPerMinute ?? 6;
    this.#samplerColdTargetEntries = options.samplerColdTargetEntries ?? 250;
    // Default matches the boot warm-up seed (25 popular / ~50
    // random): a higher floor means the index never serves from
    // boot and every card pays a legacy detail token.
    this.#minEntries = options.minEntries ?? 25;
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

  size(mode: FeedMode, window: PopularWindow = "week"): number {
    return this.#indexes[catalogueChannel(mode, window)].entries.size;
  }

  numPages(mode: FeedMode, window: PopularWindow = "week"): number | null {
    return this.#indexes[catalogueChannel(mode, window)].numPages;
  }

  has(mode: FeedMode, id: number, window: PopularWindow = "week"): boolean {
    return this.#indexes[catalogueChannel(mode, window)].entries.has(id);
  }

  /** Record demand for a channel so the sampler prioritizes it
   * (cold popular windows seed on first use, spare budget only). */
  noteDemand(mode: FeedMode, window: PopularWindow = "week"): void {
    this.#indexes[catalogueChannel(mode, window)].lastDemandAt = this.#clock();
    this.scheduleSampler();
  }

  /** Boot seed: page 1 per mode only (learn num_pages, seed 25+25)
   * — same cost as the legacy warm-up. Throws on failure like the
   * pool warm-up did; the caller logs and continues. */
  async warmUp(deadline: number | null = null): Promise<void> {
    if (!this.#enabled) return;
    let firstError: unknown = null;
    for (const mode of ["random", "popular"] as const) {
      try {
        await this.#fetchAndIngest(catalogueChannel(mode), 1, deadline);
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
    options: {
      numPages?: number | null;
      page?: number;
      window?: PopularWindow;
    } = {},
  ): void {
    const channel = catalogueChannel(mode, options.window ?? "week");
    const index = this.#indexes[channel];
    if (options.numPages != null && options.numPages > 0) {
      index.numPages = options.numPages;
      if (!this.#loggedNumPages) {
        this.#loggedNumPages = true;
        this.#logger.info(
          `Catalogue index: english num_pages=${options.numPages} (sampled index, targets random=${this.#targets.random} popular=${this.#targets["popular:week"]}).`,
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
      this.#upsert(channel, summary, now, rank);
      if (mode === "popular") this.#upsert("random", summary, now, undefined);
    });
    this.#evictAboveTarget(channel);
    if (mode === "popular") this.#evictAboveTarget("random");
    this.#metrics?.catalogueSize(this.#label(index), index.entries.size);
    if (mode === "popular") {
      this.#metrics?.catalogueSize("random", this.#indexes.random.entries.size);
    }
  }

  /** Metrics label: legacy channels keep their names, other
   * windows get catalogue.*.popular.<window>. */
  #label(index: ModeIndex): string {
    return index.mode === "popular" && index.window !== "week"
      ? `popular.${index.window}`
      : index.mode;
  }

  #upsert(
    channel: CatalogueChannel,
    summary: GallerySummary,
    now: number,
    rank: number | undefined,
  ): void {
    const index = this.#indexes[channel];
    const existing = index.entries.get(summary.id);
    const englishTitle =
      summary.englishTitle ?? existing?.englishTitle ?? null;
    const keys = titleKeys(englishTitle);
    index.entries.set(summary.id, {
      id: summary.id,
      englishTitle,
      thumbnailPath: summary.thumbnailPath ?? existing?.thumbnailPath ?? null,
      coverPath: summary.coverPath ?? existing?.coverPath ?? null,
      mediaId: summary.mediaId ?? existing?.mediaId ?? null,
      fetchedAt: now,
      source: index.mode,
      ...(index.mode === "popular" ? { window: index.window } : {}),
      coreKey: keys.coreKey,
      groupKey: keys.groupKey,
      dedupeKey: keys.dedupeKey,
      ...(rank !== undefined ? { rank } : existing?.rank !== undefined && index.mode === "popular" ? { rank: existing.rank } : {}),
    });
  }

  #evictAboveTarget(channel: CatalogueChannel): void {
    const index = this.#indexes[channel];
    const target = this.#targets[channel];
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
    for (const index of Object.values(this.#indexes)) {
      index.entries.delete(id);
    }
    this.#metrics?.catalogueEvictedNotFound();
  }

  #isFresh(index: ModeIndex, entry: IndexEntry): boolean {
    return this.#clock() - entry.fetchedAt < this.#ttls[index.channel];
  }

  /** Synchronous draw. `accept` is the caller's atomic
   * check-and-reserve (no-repeat window / session seen set): it is
   * called at most once per candidate and must reserve on true.
   * Returns null when the index cannot serve (disabled, below the
   * minimum size, or every candidate rejected) — the caller falls
   * back to the legacy SearchPool path. Fresh entries are served
   * first; stale entries only when no fresh candidate is accepted
   * (stale-on-error posture while the sampler refreshes). */
  draw(
    mode: FeedMode,
    accept: (entry: IndexEntry) => boolean,
    window: PopularWindow = "week",
  ): IndexEntry | null {
    if (!this.#enabled) return null;
    const index = this.#indexes[catalogueChannel(mode, window)];
    index.lastDemandAt = this.#clock();
    const minEntries = Math.min(
      this.#minEntries,
      Math.max(1, this.#targets[index.channel]),
    );
    if (index.entries.size < minEntries) {
      this.scheduleSampler();
      return null;
    }
    const entry =
      mode === "popular"
        ? this.#drawPopular(index, accept)
        : this.#drawRandom(index, accept);
    if (entry !== null) this.#metrics?.catalogueServed(this.#label(index));
    this.scheduleSampler();
    return entry;
  }

  #drawRandom(
    index: ModeIndex,
    accept: (entry: IndexEntry) => boolean,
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
        if (freshOnly && !this.#isFresh(index, entry)) {
          skipped.push(id);
          continue;
        }
        if (!accept(entry)) {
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
    accept: (entry: IndexEntry) => boolean,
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
        if (freshOnly && !this.#isFresh(index, entry)) continue;
        if (!accept(entry)) continue;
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

  needsSampling(mode: FeedMode, window: PopularWindow = "week"): boolean {
    if (!this.#enabled) return false;
    return this.#channelNeedsSampling(
      this.#indexes[catalogueChannel(mode, window)],
    );
  }

  #channelNeedsSampling(index: ModeIndex): boolean {
    if (index.entries.size < this.#targets[index.channel]) return true;
    let oldest = Infinity;
    for (const entry of index.entries.values()) {
      oldest = Math.min(oldest, entry.fetchedAt);
    }
    return this.#clock() - oldest >= this.#ttls[index.channel];
  }

  /** Cold = below the cold target (capped at the channel
   * target): the deck is small enough that the no-repeat window
   * could exhaust it into the legacy path, so the sampler gets
   * priority (see #sampleOnce). */
  #isCold(index: ModeIndex): boolean {
    return (
      index.entries.size <
      Math.min(this.#targets[index.channel], this.#samplerColdTargetEntries)
    );
  }

  /** Channels the sampler may spend on: legacy random/week always,
   * other windows only once demanded (seed on first use). */
  #sampleableChannels(): ModeIndex[] {
    return Object.values(this.#indexes).filter(
      (index) =>
        index.channel === "random" ||
        index.channel === "popular:week" ||
        index.lastDemandAt !== null,
    );
  }

  /** Kick the background sampler loop if there is anything to
   * sample. Cheap and idempotent; the loop itself is gated by
   * sampleOnce's spare-budget rules. */
  scheduleSampler(): void {
    if (!this.#enabled || this.#closed || this.#cancelScheduled) return;
    if (
      !this.#sampleableChannels().some((index) =>
        this.#channelNeedsSampling(index),
      )
    ) {
      return;
    }
    const cold = this.#sampleableChannels().some(
      (index) => this.#channelNeedsSampling(index) && this.#isCold(index),
    );
    const rate = cold
      ? Math.max(this.#samplerMaxPerMinute, this.#samplerColdMaxPerMinute)
      : this.#samplerMaxPerMinute;
    const intervalMs = rate > 0 ? Math.ceil(60_000 / rate) : 30_000;
    this.#cancelScheduled = this.#scheduleDelay(() => {
      this.#cancelScheduled = null;
      void this.sampleOnce().then(() => this.scheduleSampler());
    }, intervalMs);
  }

  /** One opportunistic sample. Warm channels spend a search token
   * only when ALL spare-budget rules hold: no cooldown, bucket
   * level at/above the floor, no pick waited on budget in the
   * last 60s, and the sampler's own rate cap (default 2/min) has
   * room. Cold channels (below the cold target) get priority —
   * exempt from the 60s pick-wait gate, a lower bucket floor
   * (still leaving a token for picks), and a higher rate cap
   * (default 6/min, well inside the 15/min global bucket) — so a
   * freshly booted index fills instead of starving behind the
   * very legacy picks its absence causes. Cooldown always
   * applies. Never throws; failures are logged/metric-counted,
   * stale entries keep serving. Returns true when a page was
   * fetched. */
  sampleOnce(): Promise<boolean> {
    if (this.#sampling) return this.#sampling;
    this.#sampling = this.#sampleOnce().finally(() => {
      this.#sampling = null;
    });
    return this.#sampling;
  }

  async #sampleOnce(): Promise<boolean> {
    if (!this.#enabled || this.#closed) return false;
    const index = this.#pickSampleChannel();
    if (index === null) return false;
    const mode = index.mode;
    const cold = this.#isCold(index);
    if (this.#http.cooldownRemaining() > 0) return false;
    const bucketFloor = cold
      ? Math.min(this.#samplerMinBucketLevel, 2)
      : this.#samplerMinBucketLevel;
    if (this.#http.budgetLevel() < bucketFloor) return false;
    if (!cold && this.#clock() - this.#http.lastBudgetWaitAt() < 60) {
      return false;
    }
    const rateCap = cold
      ? Math.max(this.#samplerMaxPerMinute, this.#samplerColdMaxPerMinute)
      : this.#samplerMaxPerMinute;
    if (!this.#rateWindowHasRoom(rateCap)) return false;

    let page: number;
    if (mode === "popular") {
      const maxPage = Math.max(
        1,
        Math.ceil(this.#targets[index.channel] / PAGE_SIZE),
      );
      page = index.nextPopularPage;
      index.nextPopularPage = page >= maxPage ? 1 : page + 1;
    } else if (index.numPages === null) {
      page = 1;
    } else {
      page = this.#randomPage(index);
    }

    try {
      const count = await this.#fetchAndIngest(index.channel, page, null, true);
      if (count === 0 && mode === "random" && (index.numPages ?? 1) > 1) {
        // Shrinking catalogue / empty random page: retry once on a
        // different page, still inside the sampler rate cap.
        this.#metrics?.catalogueEmptyPage();
        if (this.#rateWindowHasRoom(rateCap)) {
          let retry = this.#randomPage(index);
          if (retry === page) retry = page === 1 ? 2 : page - 1;
          await this.#fetchAndIngest(index.channel, retry, null, true);
        }
      }
      return true;
    } catch (error) {
      this.#logger.warn(
        `Catalogue sampler (${index.channel} page ${page}) failed; serving stale index: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }

  #pickSampleChannel(): ModeIndex | null {
    const needing = this.#sampleableChannels().filter((index) =>
      this.#channelNeedsSampling(index),
    );
    if (needing.length === 0) return null;
    // Demand priority (spare budget only — the gates in
    // #sampleOnce still apply): windows actually being served
    // first, most recently demanded first; then the legacy order
    // (popular-week head, then random); below-target before
    // stale-refresh within each class.
    const legacyOrder = (index: ModeIndex): number =>
      index.channel === "popular:week" ? 0 : index.channel === "random" ? 1 : 2;
    needing.sort((a, b) => {
      const aCold = this.#isCold(a) ? 0 : 1;
      const bCold = this.#isCold(b) ? 0 : 1;
      if (aCold !== bCold) return aCold - bCold;
      const aDemanded = a.lastDemandAt !== null ? 0 : 1;
      const bDemanded = b.lastDemandAt !== null ? 0 : 1;
      if (aDemanded !== bDemanded) return aDemanded - bDemanded;
      const aBelow = a.entries.size < this.#targets[a.channel] ? 0 : 1;
      const bBelow = b.entries.size < this.#targets[b.channel] ? 0 : 1;
      if (aBelow !== bBelow) return aBelow - bBelow;
      const demandDelta = (b.lastDemandAt ?? 0) - (a.lastDemandAt ?? 0);
      if (demandDelta !== 0) return demandDelta;
      return legacyOrder(a) - legacyOrder(b);
    });
    return needing[0];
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

  #rateWindowHasRoom(rateCap: number): boolean {
    const now = this.#clock();
    this.#sampleTimestamps = this.#sampleTimestamps.filter(
      (at) => now - at < 60,
    );
    return this.#sampleTimestamps.length < rateCap;
  }

  async #fetchAndIngest(
    channel: CatalogueChannel,
    page: number,
    deadline: number | null,
    sampled = false,
  ): Promise<number> {
    const index = this.#indexes[channel];
    if (sampled) {
      this.#sampleTimestamps.push(this.#clock());
      this.#metrics?.catalogueSamplerCall(this.#label(index));
    }
    const data = await this.#http.getJson(
      buildSearchUrl(page, index.mode, { window: index.window }),
      deadline,
    );
    if (typeof data !== "object" || data === null || Array.isArray(data)) {
      throw new TypeError("Upstream search response was not an object.");
    }
    const record = data as Record<string, unknown>;
    const learned = record.num_pages;
    const result = Array.isArray(record.result) ? record.result : [];
    const summaries = result
      .map((item) => gallerySummaryFromSearchItem(item))
      .filter((item): item is GallerySummary => item !== null);
    this.ingest(index.mode, summaries, {
      numPages:
        typeof learned === "number" && Number.isInteger(learned) && learned > 0
          ? learned
          : null,
      page,
      window: index.window,
    });
    return summaries.length;
  }

  close(): void {
    this.#closed = true;
    this.#cancelScheduled?.();
    this.#cancelScheduled = null;
  }
}

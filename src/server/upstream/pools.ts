/** Search-result pools, keyed by (mode, window, filterHash).
 *
 * Legacy channels (default english query, random or popular-week)
 * behave exactly as before: random-page sampling, repeats allowed
 * (the no-repeat window dedupes). Custom-query channels (filtered
 * feeds, similarity tiers) are finite universes: pages are fetched
 * without repetition, candidates are deduped within the pool, and
 * a drained pool reports SearchPoolExhaustedError honestly instead
 * of refilling forever. Custom pools are LRU-bounded (16). */

import type { FeedMode, PopularWindow } from "../../shared/api-types.js";
import type { Metrics } from "../metrics.js";
import { monotonicSeconds, type Clock } from "../stores.js";
import { consoleLogger, type Logger } from "../http/request-context.js";
import type { JsonHttpClient } from "./http-client.js";
import {
  gallerySummaryFromSearchItem,
  type GallerySummary,
} from "./models.js";

export type { FeedMode };
export const SEARCH_URL = "https://nhentai.net/api/v2/search";
export const DEFAULT_LOW_WATER_MARK = 10;
export const MAX_FILTERED_POOLS = 16;
export const DEFAULT_SEARCH_QUERY = "language:english";

export class SearchPoolExhaustedError extends Error {
  constructor(message = "No galleries matched the search.") {
    super(message);
    this.name = "SearchPoolExhaustedError";
  }
}

export function popularWindowSort(window: PopularWindow): string {
  switch (window) {
    case "today":
      return "popular-today";
    case "month":
      return "popular-month";
    case "all":
      return "popular";
    case "week":
    default:
      return "popular-week";
  }
}

export function feedModeSort(
  mode: FeedMode,
  window: PopularWindow = "week",
): string | null {
  return mode === "popular" ? popularWindowSort(window) : null;
}

export interface SearchUrlOptions {
  window?: PopularWindow;
  query?: string;
}

export function buildSearchUrl(
  page = 1,
  mode: FeedMode = "random",
  options: SearchUrlOptions = {},
): string {
  const params = new URLSearchParams({
    query: options.query ?? DEFAULT_SEARCH_QUERY,
    page: String(page),
  });
  const sort = feedModeSort(mode, options.window ?? "week");
  if (sort !== null) params.set("sort", sort);
  return `${SEARCH_URL}?${params.toString()}`;
}

export interface PoolDrawOptions {
  window?: PopularWindow;
  /** Custom search query (filtered / similarity). Absent or the
   * default english query = legacy channel behaviour. */
  query?: string;
}

interface ModeState {
  key: string;
  mode: FeedMode;
  window: PopularWindow;
  query: string;
  custom: boolean;
  pool: GallerySummary[];
  numPages: number | null;
  refilling: boolean;
  waiters: Set<() => void>;
  /** Finite-universe bookkeeping (custom queries only). */
  fetchedPages: Set<number>;
  seenIds: Set<number>;
  exhausted: boolean;
}

function poolKey(mode: FeedMode, window: PopularWindow, query: string): string {
  return `${mode}|${window}|${query}`;
}

export interface SearchPoolOptions {
  lowWaterMark?: number;
  metrics?: Metrics | null;
  clock?: Clock;
  random?: () => number;
  logger?: Logger;
  scheduleBackground?: (task: () => Promise<void>) => void;
  maxFilteredPools?: number;
}

export class SearchPool {
  readonly #http: Pick<JsonHttpClient, "getJson">;
  readonly #lowWaterMark: number;
  readonly #metrics: Metrics | null;
  readonly #clock: Clock;
  readonly #random: () => number;
  readonly #logger: Logger;
  readonly #scheduleBackground: (task: () => Promise<void>) => void;
  readonly #maxFilteredPools: number;
  /** Insertion order = LRU order (touch re-inserts). */
  readonly #states = new Map<string, ModeState>();

  constructor(
    http: Pick<JsonHttpClient, "getJson">,
    options: SearchPoolOptions = {},
  ) {
    this.#http = http;
    this.#lowWaterMark = options.lowWaterMark ?? DEFAULT_LOW_WATER_MARK;
    this.#metrics = options.metrics ?? null;
    this.#clock = options.clock ?? monotonicSeconds;
    this.#random = options.random ?? Math.random;
    this.#logger = options.logger ?? consoleLogger;
    this.#scheduleBackground =
      options.scheduleBackground ??
      ((task) => {
        void task();
      });
    this.#maxFilteredPools = options.maxFilteredPools ?? MAX_FILTERED_POOLS;
  }

  /** Pool keys currently held (tests / diagnostics). */
  poolKeys(): string[] {
    return [...this.#states.keys()];
  }

  #stateFor(mode: FeedMode, options: PoolDrawOptions): ModeState {
    const window = mode === "popular" ? (options.window ?? "week") : "week";
    const query = options.query ?? DEFAULT_SEARCH_QUERY;
    const key = poolKey(mode, window, query);
    const existing = this.#states.get(key);
    if (existing) {
      this.#states.delete(key);
      this.#states.set(key, existing);
      return existing;
    }
    const state: ModeState = {
      key,
      mode,
      window,
      query,
      custom: query !== DEFAULT_SEARCH_QUERY,
      pool: [],
      numPages: null,
      refilling: false,
      waiters: new Set(),
      fetchedPages: new Set(),
      seenIds: new Set(),
      exhausted: false,
    };
    this.#states.set(key, state);
    if (state.custom) this.#evictFilteredPools(state);
    return state;
  }

  #evictFilteredPools(keep: ModeState): void {
    let custom = [...this.#states.values()].filter((s) => s.custom);
    while (custom.length > this.#maxFilteredPools) {
      const victim = custom.find((s) => s !== keep && !s.refilling);
      if (!victim) return; // all busy: exceed temporarily, never break a refill
      this.#states.delete(victim.key);
      custom = custom.filter((s) => s !== victim);
    }
  }

  #metricsLabel(state: ModeState): string {
    return state.mode === "popular" && state.window !== "week"
      ? `popular.${state.window}`
      : state.mode;
  }

  #randomInt(min: number, max: number): number {
    return min + Math.floor(this.#random() * (max - min + 1));
  }

  #shuffle<T>(items: T[]): void {
    for (let i = items.length - 1; i > 0; i -= 1) {
      const j = Math.floor(this.#random() * (i + 1));
      [items[i], items[j]] = [items[j], items[i]];
    }
  }

  #notify(state: ModeState): void {
    const waiters = [...state.waiters];
    state.waiters.clear();
    for (const wake of waiters) wake();
  }

  async #wait(state: ModeState, deadline: number | null): Promise<void> {
    if (deadline !== null && deadline - this.#clock() <= 0) {
      throw new Error("Upstream request deadline exceeded.");
    }
    await new Promise<void>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const wake = () => {
        if (timer) clearTimeout(timer);
        resolve();
      };
      state.waiters.add(wake);
      if (deadline !== null) {
        const remainingMs = Math.max(0, (deadline - this.#clock()) * 1000);
        timer = setTimeout(() => {
          state.waiters.delete(wake);
          reject(new Error("Upstream request deadline exceeded."));
        }, remainingMs);
      }
    });
  }

  #url(state: ModeState, page: number): string {
    return buildSearchUrl(page, state.mode, {
      window: state.window,
      query: state.query,
    });
  }

  async #fetchRandomPage(
    state: ModeState,
    numPages: number,
    deadline: number | null,
  ): Promise<unknown[]> {
    const page = this.#randomInt(1, numPages);
    let data = await this.#http.getJson(this.#url(state, page), deadline);
    let results = this.#resultList(data);
    if (results.length > 0) return results;
    if (numPages > 1) {
      let retry = this.#randomInt(1, numPages - 1);
      if (retry >= page) retry += 1;
      data = await this.#http.getJson(this.#url(state, retry), deadline);
      results = this.#resultList(data);
      if (results.length > 0) return results;
    }
    data = await this.#http.getJson(this.#url(state, 1), deadline);
    return this.#resultList(data, true);
  }

  #resultList(data: unknown, allowMissing = false): unknown[] {
    if (typeof data !== "object" || data === null || Array.isArray(data)) {
      throw new TypeError("Upstream search response was not an object.");
    }
    const result = (data as Record<string, unknown>).result;
    if (Array.isArray(result)) return result;
    return allowMissing || result === undefined ? [] : [];
  }

  #learnNumPages(state: ModeState, data: unknown): void {
    if (state.numPages !== null) return;
    const learned = (data as Record<string, unknown>).num_pages;
    state.numPages =
      typeof learned === "number" && Number.isInteger(learned) && learned >= 0
        ? learned
        : 1;
  }

  /** Fetch one page of summaries. Custom queries walk unfetched
   * pages only and throw SearchPoolExhaustedError when the whole
   * universe has been fetched (or is empty). */
  async #fetchPage(
    state: ModeState,
    deadline: number | null,
  ): Promise<GallerySummary[]> {
    let results: unknown[];
    if (state.custom) {
      results = await this.#fetchCustomPage(state, deadline);
    } else if (state.numPages === null) {
      const data = await this.#http.getJson(this.#url(state, 1), deadline);
      if (typeof data !== "object" || data === null || Array.isArray(data)) {
        throw new TypeError("Upstream search response was not an object.");
      }
      this.#learnNumPages(state, data);
      if (state.numPages === 0) state.numPages = 1;
      const numPages = state.numPages ?? 1;
      results =
        numPages > 1
          ? await this.#fetchRandomPage(state, numPages, deadline)
          : this.#resultList(data, true);
    } else {
      results = await this.#fetchRandomPage(state, state.numPages, deadline);
    }

    if (results.length === 0) {
      if (state.custom) {
        if (this.#customDrained(state)) {
          state.exhausted = true;
          throw new SearchPoolExhaustedError();
        }
        return []; // empty page in a shrinking universe: fetch another
      }
      throw new Error("No English-language galleries were returned by the API.");
    }
    let pool = results
      .map((item) => gallerySummaryFromSearchItem(item))
      .filter((item): item is GallerySummary => item !== null);
    if (state.custom) {
      pool = pool.filter((item) => {
        if (state.seenIds.has(item.id)) return false;
        state.seenIds.add(item.id);
        return true;
      });
      if (pool.length === 0) {
        // Whole page already drawn from this pool: either more
        // pages remain (caller retries via next loop) or drained.
        if (this.#customDrained(state)) {
          state.exhausted = true;
          throw new SearchPoolExhaustedError();
        }
        return [];
      }
    }
    if (pool.length === 0) {
      throw new Error("No English-language galleries were returned by the API.");
    }
    this.#shuffle(pool);
    this.#metrics?.poolRefill(this.#metricsLabel(state));
    return pool;
  }

  #customDrained(state: ModeState): boolean {
    return (
      state.numPages !== null &&
      state.fetchedPages.size >= state.numPages
    );
  }

  async #fetchCustomPage(
    state: ModeState,
    deadline: number | null,
  ): Promise<unknown[]> {
    if (state.numPages === null) {
      const data = await this.#http.getJson(this.#url(state, 1), deadline);
      if (typeof data !== "object" || data === null || Array.isArray(data)) {
        throw new TypeError("Upstream search response was not an object.");
      }
      this.#learnNumPages(state, data);
      if (state.numPages === 0) {
        state.fetchedPages.add(1);
        state.exhausted = true;
        throw new SearchPoolExhaustedError();
      }
      const learnedPages = state.numPages ?? 0;
      if (state.mode === "random" && learnedPages > 1) {
        // Random channel: page 1 only taught us num_pages; serve a
        // random page first (page 1 stays in the unfetched set).
        const page = this.#randomInt(1, learnedPages);
        if (page !== 1) {
          state.fetchedPages.add(page);
          const randomData = await this.#http.getJson(
            this.#url(state, page),
            deadline,
          );
          return this.#resultList(randomData, true);
        }
      }
      state.fetchedPages.add(1);
      return this.#resultList(data, true);
    }
    if (this.#customDrained(state)) {
      state.exhausted = true;
      throw new SearchPoolExhaustedError();
    }
    // Random unfetched page (shuffle feel without repeats).
    let page = this.#randomInt(1, state.numPages);
    for (let attempt = 0; attempt < 8 && state.fetchedPages.has(page); attempt += 1) {
      page = this.#randomInt(1, state.numPages);
    }
    if (state.fetchedPages.has(page)) {
      for (let candidate = 1; candidate <= state.numPages; candidate += 1) {
        if (!state.fetchedPages.has(candidate)) {
          page = candidate;
          break;
        }
      }
    }
    state.fetchedPages.add(page);
    const data = await this.#http.getJson(this.#url(state, page), deadline);
    return this.#resultList(data, true);
  }

  async #backgroundRefill(state: ModeState): Promise<void> {
    let page: GallerySummary[] | null = null;
    try {
      page = await this.#fetchPage(state, null);
      this.#metrics?.poolBackgroundRefill(this.#metricsLabel(state));
    } catch (error) {
      if (!(error instanceof SearchPoolExhaustedError)) {
        this.#logger.warn(
          `Background refill of the ${state.mode} search pool failed; it will refill on demand instead.`,
        );
      }
    } finally {
      if (page && page.length > 0) {
        state.pool.push(...page);
        this.#shuffle(state.pool);
      }
      state.refilling = false;
      this.#notify(state);
    }
  }

  async next(
    mode: FeedMode = "random",
    deadline: number | null = null,
    options: PoolDrawOptions = {},
  ): Promise<GallerySummary> {
    const state = this.#stateFor(mode, options);
    let startBackground = false;
    let item: GallerySummary;

    for (;;) {
      const pooled = state.pool.pop();
      if (pooled) {
        item = pooled;
        if (
          this.#lowWaterMark > 0 &&
          state.pool.length < this.#lowWaterMark &&
          !state.refilling &&
          !state.exhausted &&
          !(state.custom && this.#customDrained(state))
        ) {
          state.refilling = true;
          startBackground = true;
        }
        break;
      }
      if (state.custom && state.exhausted) {
        throw new SearchPoolExhaustedError();
      }
      if (state.refilling) {
        await this.#wait(state, deadline);
        continue;
      }
      state.refilling = true;
      try {
        const page = await this.#fetchPage(state, deadline);
        state.pool.push(...page);
      } finally {
        state.refilling = false;
        this.#notify(state);
      }
      // Custom page of pure duplicates: loop to fetch the next
      // page (or surface exhaustion) instead of returning nothing.
    }

    if (startBackground) {
      try {
        this.#scheduleBackground(() => this.#backgroundRefill(state));
      } catch {
        this.#logger.warn(
          `Could not start the background refill for the ${state.mode} search pool; it will refill on demand instead.`,
        );
        state.refilling = false;
        this.#notify(state);
      }
    }
    return item;
  }
}

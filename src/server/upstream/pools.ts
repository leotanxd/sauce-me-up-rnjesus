/** Search-result pools, one per feed mode. */

import type { FeedMode } from "../../shared/api-types.js";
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

export function feedModeSort(mode: FeedMode): string | null {
  return mode === "popular" ? "popular-week" : null;
}

export function buildSearchUrl(page = 1, mode: FeedMode = "random"): string {
  const params = new URLSearchParams({
    query: "language:english",
    page: String(page),
  });
  const sort = feedModeSort(mode);
  if (sort !== null) params.set("sort", sort);
  return `${SEARCH_URL}?${params.toString()}`;
}

interface ModeState {
  pool: GallerySummary[];
  numPages: number | null;
  refilling: boolean;
  waiters: Set<() => void>;
}

function newModeState(): ModeState {
  return { pool: [], numPages: null, refilling: false, waiters: new Set() };
}

export interface SearchPoolOptions {
  lowWaterMark?: number;
  metrics?: Metrics | null;
  clock?: Clock;
  random?: () => number;
  logger?: Logger;
  scheduleBackground?: (task: () => Promise<void>) => void;
}

export class SearchPool {
  readonly #http: Pick<JsonHttpClient, "getJson">;
  readonly #lowWaterMark: number;
  readonly #metrics: Metrics | null;
  readonly #clock: Clock;
  readonly #random: () => number;
  readonly #logger: Logger;
  readonly #scheduleBackground: (task: () => Promise<void>) => void;
  readonly #states: Record<FeedMode, ModeState> = {
    random: newModeState(),
    popular: newModeState(),
  };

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

  async #fetchRandomPage(
    mode: FeedMode,
    numPages: number,
    deadline: number | null,
  ): Promise<unknown[]> {
    const page = this.#randomInt(1, numPages);
    let data = await this.#http.getJson(buildSearchUrl(page, mode), deadline);
    let results = this.#resultList(data);
    if (results.length > 0) return results;
    if (numPages > 1) {
      let retry = this.#randomInt(1, numPages - 1);
      if (retry >= page) retry += 1;
      data = await this.#http.getJson(buildSearchUrl(retry, mode), deadline);
      results = this.#resultList(data);
      if (results.length > 0) return results;
    }
    data = await this.#http.getJson(buildSearchUrl(1, mode), deadline);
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

  async #fetchPage(
    mode: FeedMode,
    deadline: number | null,
  ): Promise<GallerySummary[]> {
    const state = this.#states[mode];
    let results: unknown[];
    if (state.numPages === null) {
      const data = await this.#http.getJson(buildSearchUrl(1, mode), deadline);
      if (typeof data !== "object" || data === null || Array.isArray(data)) {
        throw new TypeError("Upstream search response was not an object.");
      }
      const learned = (data as Record<string, unknown>).num_pages;
      if (state.numPages === null) {
        state.numPages =
          typeof learned === "number" &&
          Number.isInteger(learned) &&
          learned > 0
            ? learned
            : 1;
      }
      results =
        state.numPages > 1
          ? await this.#fetchRandomPage(mode, state.numPages, deadline)
          : this.#resultList(data, true);
    } else {
      results = await this.#fetchRandomPage(mode, state.numPages, deadline);
    }

    if (results.length === 0) {
      throw new Error("No English-language galleries were returned by the API.");
    }
    const pool = results
      .map((item) => gallerySummaryFromSearchItem(item))
      .filter((item): item is GallerySummary => item !== null);
    if (pool.length === 0) {
      throw new Error("No English-language galleries were returned by the API.");
    }
    this.#shuffle(pool);
    this.#metrics?.poolRefill(mode);
    return pool;
  }

  async #backgroundRefill(mode: FeedMode): Promise<void> {
    const state = this.#states[mode];
    let page: GallerySummary[] | null = null;
    try {
      page = await this.#fetchPage(mode, null);
      this.#metrics?.poolBackgroundRefill(mode);
    } catch {
      this.#logger.warn(
        `Background refill of the ${mode} search pool failed; it will refill on demand instead.`,
      );
    } finally {
      if (page) {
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
  ): Promise<GallerySummary> {
    const state = this.#states[mode];
    let startBackground = false;
    let item: GallerySummary;

    for (;;) {
      const pooled = state.pool.pop();
      if (pooled) {
        item = pooled;
        if (
          this.#lowWaterMark > 0 &&
          state.pool.length < this.#lowWaterMark &&
          !state.refilling
        ) {
          state.refilling = true;
          startBackground = true;
        }
        break;
      }
      if (state.refilling) {
        await this.#wait(state, deadline);
        continue;
      }
      state.refilling = true;
      try {
        const page = await this.#fetchPage(mode, deadline);
        state.pool.push(...page);
      } finally {
        state.refilling = false;
        this.#notify(state);
      }
    }

    if (startBackground) {
      try {
        this.#scheduleBackground(() => this.#backgroundRefill(mode));
      } catch {
        this.#logger.warn(
          `Could not start the background refill for the ${mode} search pool; it will refill on demand instead.`,
        );
        state.refilling = false;
        this.#notify(state);
      }
    }
    return item;
  }
}

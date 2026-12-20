/** In-process, low-cardinality metrics registry. */

import type { DurationSummary, MetricsOut } from "../shared/api-types.js";
import { monotonicSeconds, type Clock } from "./stores.js";
import { TRANSIENT_KINDS, type TransientKind } from "./upstream/errors.js";
import { cdnHostMetrics } from "./upstream/cdn.js";

export const ENDPOINT_CLASSES = ["search", "detail", "cdn", "other"] as const;
export const STATUS_CLASSES = ["2xx", "3xx", "4xx", "5xx", "network_error"] as const;
export const POOL_MODES = ["random", "popular"] as const;
export const FALLBACK_CLASSES = ["blocked", ...TRANSIENT_KINDS] as const;
export const DURATION_BOUNDS = [1, 5, 10, 20, 45] as const;

interface MutableDuration {
  count: number;
  sum: number;
  max: number;
  buckets: Record<string, number>;
}

function bucketKeys(): string[] {
  return [...DURATION_BOUNDS.map((bound) => `le_${bound}s`), "over"];
}

function newDuration(): MutableDuration {
  return {
    count: 0,
    sum: 0,
    max: 0,
    buckets: Object.fromEntries(bucketKeys().map((key) => [key, 0])),
  };
}

function recordDuration(state: MutableDuration, seconds: number): void {
  state.count += 1;
  state.sum += seconds;
  state.max = Math.max(state.max, seconds);
  for (const bound of DURATION_BOUNDS) {
    if (seconds <= bound) {
      state.buckets[`le_${bound}s`] += 1;
      return;
    }
  }
  state.buckets.over += 1;
}

function round(value: number, places: number): number {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

function durationSnapshot(state: MutableDuration): DurationSummary {
  return {
    count: state.count,
    sum: round(state.sum, 6),
    max: round(state.max, 6),
    buckets: { ...state.buckets },
  };
}

function initialCounters(): Record<string, number> {
  const counters: Record<string, number> = {};
  for (const endpoint of ENDPOINT_CLASSES) {
    for (const status of STATUS_CLASSES) {
      counters[`upstream.calls.${endpoint}.${status}`] = 0;
    }
  }
  counters["upstream.retries"] = 0;
  counters["upstream.rate_limited"] = 0;
  counters["upstream.cooldown_activations"] = 0;
  counters["upstream.budget_exhausted"] = 0;
  counters["detail_cache.hits"] = 0;
  counters["detail_cache.misses"] = 0;
  for (const mode of POOL_MODES) {
    counters[`pool.refills.${mode}`] = 0;
    counters[`pool.background_refills.${mode}`] = 0;
  }
  for (const window of ["today", "month", "all"] as const) {
    counters[`pool.refills.popular.${window}`] = 0;
    counters[`pool.background_refills.popular.${window}`] = 0;
  }
  counters["picks.served"] = 0;
  counters["picks.rerolled"] = 0;
  counters["picks.fallback"] = 0;
  for (const failureClass of FALLBACK_CLASSES) {
    counters[`picks.fallback.${failureClass}`] = 0;
  }
  counters["picks.error"] = 0;
  counters["picks.admission.accepted"] = 0;
  counters["picks.admission.rejected"] = 0;
  counters["hanime.index_loads"] = 0;
  counters["hanime.catalogue_size"] = 0;
  counters["hanime.picks.served"] = 0;
  counters["hentaihaven.catalogue_loads"] = 0;
  counters["hentaihaven.catalogue_size"] = 0;
  counters["hentaihaven.picks.served"] = 0;
  counters["hentaihaven.challenge_blocks"] = 0;
  for (const mode of POOL_MODES) {
    counters[`catalogue.size.${mode}`] = 0;
    counters[`catalogue.sampler_calls.${mode}`] = 0;
    counters[`catalogue.served.${mode}`] = 0;
    counters[`catalogue.fallback.${mode}`] = 0;
  }
  for (const window of ["today", "month", "all"] as const) {
    counters[`catalogue.size.popular.${window}`] = 0;
    counters[`catalogue.sampler_calls.popular.${window}`] = 0;
    counters[`catalogue.served.popular.${window}`] = 0;
    counters[`catalogue.fallback.popular.${window}`] = 0;
  }
  counters["catalogue.evicted_not_found"] = 0;
  counters["catalogue.empty_pages"] = 0;
  counters["feed.sessions.created"] = 0;
  counters["feed.sessions.evicted"] = 0;
  counters["feed.sessions.expired"] = 0;
  counters["feed.pages.served"] = 0;
  counters["feed.refill.errors"] = 0;
  return counters;
}

export class Metrics {
  readonly #clock: Clock;
  readonly #startedAt: number;
  #counters = initialCounters();
  #batchDuration = newDuration();
  #pickDuration = newDuration();

  constructor(clock: Clock = monotonicSeconds) {
    this.#clock = clock;
    this.#startedAt = clock();
  }

  #incr(name: string): void {
    this.#counters[name] = (this.#counters[name] ?? 0) + 1;
  }

  upstreamCall(endpointClass: string, statusClass: string): void {
    this.#incr(`upstream.calls.${endpointClass}.${statusClass}`);
  }

  upstreamRetry(): void {
    this.#incr("upstream.retries");
  }

  upstreamRateLimited(): void {
    this.#incr("upstream.rate_limited");
  }

  cooldownActivated(): void {
    this.#incr("upstream.cooldown_activations");
  }

  budgetExhausted(): void {
    this.#incr("upstream.budget_exhausted");
  }

  detailCacheHit(): void {
    this.#incr("detail_cache.hits");
  }

  detailCacheMiss(): void {
    this.#incr("detail_cache.misses");
  }

  poolRefill(mode: string): void {
    this.#incr(`pool.refills.${mode}`);
  }

  poolBackgroundRefill(mode: string): void {
    this.#incr(`pool.background_refills.${mode}`);
  }

  pickServed(): void {
    this.#incr("picks.served");
  }

  pickRerolled(): void {
    this.#incr("picks.rerolled");
  }

  pickFallback(failureClass: "blocked" | TransientKind | string): void {
    this.#incr("picks.fallback");
    if ((FALLBACK_CLASSES as readonly string[]).includes(failureClass)) {
      this.#incr(`picks.fallback.${failureClass}`);
    }
  }

  pickError(): void {
    this.#incr("picks.error");
  }

  pickAdmissionAccepted(): void {
    this.#incr("picks.admission.accepted");
  }

  pickAdmissionRejected(): void {
    this.#incr("picks.admission.rejected");
  }

  hanimeIndexLoaded(size: number): void {
    this.#incr("hanime.index_loads");
    this.#counters["hanime.catalogue_size"] = size;
  }

  hanimePickServed(count = 1): void {
    this.#counters["hanime.picks.served"] =
      (this.#counters["hanime.picks.served"] ?? 0) + count;
  }

  hentaihavenCatalogueLoaded(size: number): void {
    this.#incr("hentaihaven.catalogue_loads");
    this.#counters["hentaihaven.catalogue_size"] = size;
  }

  hentaihavenPickServed(count = 1): void {
    this.#counters["hentaihaven.picks.served"] =
      (this.#counters["hentaihaven.picks.served"] ?? 0) + count;
  }

  hentaihavenChallengeBlocked(): void {
    this.#incr("hentaihaven.challenge_blocks");
  }

  catalogueSize(mode: string, size: number): void {
    this.#counters[`catalogue.size.${mode}`] = size;
  }

  catalogueSamplerCall(mode: string): void {
    this.#incr(`catalogue.sampler_calls.${mode}`);
  }

  catalogueServed(mode: string): void {
    this.#incr(`catalogue.served.${mode}`);
  }

  catalogueFallback(mode: string): void {
    this.#incr(`catalogue.fallback.${mode}`);
  }

  catalogueEvictedNotFound(): void {
    this.#incr("catalogue.evicted_not_found");
  }

  catalogueEmptyPage(): void {
    this.#incr("catalogue.empty_pages");
  }

  feedSessionCreated(): void {
    this.#incr("feed.sessions.created");
  }

  feedSessionEvicted(): void {
    this.#incr("feed.sessions.evicted");
  }

  feedSessionExpired(): void {
    this.#incr("feed.sessions.expired");
  }

  feedPageServed(): void {
    this.#incr("feed.pages.served");
  }

  feedRefillError(): void {
    this.#incr("feed.refill.errors");
  }

  observeBatchDuration(seconds: number): void {
    recordDuration(this.#batchDuration, seconds);
  }

  observePickDuration(seconds: number): void {
    recordDuration(this.#pickDuration, seconds);
  }

  snapshot(): MetricsOut {
    const counters = { ...this.#counters };
    for (const host of cdnHostMetrics()) {
      counters[`cdn.host.${host.hostIndex}.samples`] = host.samples;
      counters[`cdn.host.${host.hostIndex}.ewmaLatencyMs`] =
        host.ewmaLatencyMs;
      counters[`cdn.host.${host.hostIndex}.errorRate`] = host.errorRate;
    }
    return {
      uptimeSeconds: round(this.#clock() - this.#startedAt, 3),
      counters,
      batchDurationSeconds: durationSnapshot(this.#batchDuration),
      pickDurationSeconds: durationSnapshot(this.#pickDuration),
    };
  }
}

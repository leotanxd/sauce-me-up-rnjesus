/** Builds absolute image URLs from API-provided CDN configuration.
 *
 * Host selection is pure SHA-256 hash of the media path by default
 * (even spread, cache-friendly). Phase-1 measured selection biases
 * that hash with per-host EWMA latency/error recorded from the image
 * proxy's own upstream fetches (src/server/img) — the Render->CDN
 * path the proxy actually pays. Weighted rendezvous hashing keeps a
 * given path on a stable host while weights move slowly, so cache
 * affinity mostly survives and load cannot herd onto one host
 * (weights are floored). Biasing only starts once EVERY candidate
 * host has enough samples; until then (and whenever
 * CDN_MEASURED_ENABLED=0, or every host is erroring) selection is
 * exactly the historical pure hash. */

import { createHash } from "node:crypto";
import { monotonicSeconds, type Clock } from "../stores.js";
import { UpstreamTransientError } from "./errors.js";
import type { JsonHttpClient } from "./http-client.js";

export const CDN_URL = "https://nhentai.net/api/v2/cdn";
export const DEFAULT_CDN_CONFIG_TTL_SECONDS = 3600;
export const REFRESH_BACKOFF_SECONDS = 60;

type CdnConfig = Record<string, unknown>;

function isRecord(value: unknown): value is CdnConfig {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ---- measured host selection (phase 1) ----

/** Samples per host before its EWMA may bias selection. */
export const CDN_MEASURED_MIN_SAMPLES = 5;
/** EWMA smoothing: slow-moving weights, no herding on noise. */
export const CDN_EWMA_ALPHA = 0.1;
/** Weight floor: even a slow/erroring host keeps a trickle of
 * paths, so it keeps producing samples and can recover. */
export const CDN_WEIGHT_FLOOR = 0.05;
/** Bound on tracked hosts (metrics/memory cardinality). */
export const CDN_MAX_TRACKED_HOSTS = 64;

export interface CdnHostStats {
  samples: number;
  ewmaLatencyMs: number;
  /** EWMA of 0 (ok) / 1 (error), so roughly the recent error rate. */
  ewmaError: number;
}

export type CdnStatsMap = Map<string, CdnHostStats>;

/** Process-wide registry fed by the image proxy fetch path. The
 * MediaUrlBuilder and the img handler are wired separately (app.ts),
 * so this module-level registry is the bridge between them. */
const hostStats: CdnStatsMap = new Map();

/** Registry key for a server base URL or full media URL: hostname
 * only (low cardinality, no paths ever recorded). Null when the
 * value does not parse as a URL with a hostname. */
export function cdnHostKey(serverOrUrl: string): string | null {
  try {
    const host = new URL(serverOrUrl).hostname.toLowerCase();
    return host || null;
  } catch {
    return null;
  }
}

/** Record one upstream fetch sample for a CDN host. Called by the
 * image proxy for every hop it fetches; safe to call with any URL
 * (unparseable values are ignored, the registry is capped). */
export function recordCdnSample(
  serverOrUrl: string,
  latencyMs: number,
  ok: boolean,
  stats: CdnStatsMap = hostStats,
): void {
  const key = cdnHostKey(serverOrUrl);
  if (!key || !Number.isFinite(latencyMs) || latencyMs < 0) return;
  const clamped = Math.min(latencyMs, 60_000);
  const existing = stats.get(key);
  if (!existing) {
    if (stats.size >= CDN_MAX_TRACKED_HOSTS) {
      // Evict the least-sampled host to stay bounded.
      let evictKey: string | null = null;
      let evictSamples = Infinity;
      for (const [candidate, value] of stats) {
        if (value.samples < evictSamples) {
          evictSamples = value.samples;
          evictKey = candidate;
        }
      }
      if (evictKey !== null) stats.delete(evictKey);
    }
    stats.set(key, {
      samples: 1,
      ewmaLatencyMs: clamped,
      ewmaError: ok ? 0 : 1,
    });
    return;
  }
  existing.samples += 1;
  existing.ewmaLatencyMs +=
    CDN_EWMA_ALPHA * (clamped - existing.ewmaLatencyMs);
  existing.ewmaError += CDN_EWMA_ALPHA * ((ok ? 0 : 1) - existing.ewmaError);
}

/** Test/ops seam: forget all recorded host samples. */
export function resetCdnStats(stats: CdnStatsMap = hostStats): void {
  stats.clear();
}

export function cdnStatsSnapshot(
  stats: CdnStatsMap = hostStats,
): CdnStatsMap {
  return new Map(
    [...stats].map(([key, value]) => [key, { ...value }]),
  );
}

/** Low-cardinality metrics view: hosts are labelled by index only
 * (sorted-host order), never by URL/path. Wired into /api/metrics
 * counters by Metrics.snapshot(). */
export function cdnHostMetrics(
  stats: CdnStatsMap = hostStats,
): Array<{
  hostIndex: number;
  samples: number;
  ewmaLatencyMs: number;
  errorRate: number;
}> {
  return [...stats.keys()].sort().map((key, hostIndex) => {
    const value = stats.get(key)!;
    return {
      hostIndex,
      samples: value.samples,
      ewmaLatencyMs: Math.round(value.ewmaLatencyMs * 10) / 10,
      errorRate: Math.round(value.ewmaError * 1000) / 1000,
    };
  });
}

/** Selection weight for one host: fast + reliable -> ~1, slow or
 * erroring -> floored, never zero. */
export function cdnHostWeight(stats: CdnHostStats): number {
  const latencyWeight = Math.min(1, 50 / Math.max(stats.ewmaLatencyMs, 1));
  const errorWeight = Math.max(CDN_WEIGHT_FLOOR, 1 - stats.ewmaError);
  return Math.max(CDN_WEIGHT_FLOOR, latencyWeight * errorWeight);
}

export interface PickServerOptions {
  /** Override the process-wide registry (tests). */
  stats?: CdnStatsMap;
  /** Override CDN_MEASURED_ENABLED (tests / explicit wiring). */
  measuredEnabled?: boolean;
}

function measuredEnabled(override?: boolean): boolean {
  if (override !== undefined) return override;
  return process.env.CDN_MEASURED_ENABLED !== "0";
}

function validServers(servers: unknown[]): string[] {
  return servers.filter(
    (server): server is string => typeof server === "string" && !!server,
  );
}

export function pickServer(
  servers: unknown[],
  relativeMediaPath: string,
  options: PickServerOptions = {},
): string {
  const digest = createHash("sha256").update(relativeMediaPath, "utf8").digest();
  const index = Number(digest.readBigUInt64BE(0) % BigInt(servers.length));
  const hashed = servers[index];
  if (typeof hashed !== "string" || !hashed) {
    throw new Error("The API returned an invalid CDN server.");
  }

  // Weighted rendezvous hashing, only when every candidate host is
  // measured well enough to compare fairly. Any gap (no samples,
  // a fresh host in the config, kill switch, all hosts erroring)
  // falls back to the pure hash above, byte-identical to before.
  const candidates = validServers(servers);
  if (
    candidates.length < 2 ||
    candidates.length !== servers.length ||
    !measuredEnabled(options.measuredEnabled)
  ) {
    return hashed;
  }
  const stats = options.stats ?? hostStats;
  const measured: Array<{ server: string; weight: number; error: number }> =
    [];
  for (const server of candidates) {
    const key = cdnHostKey(server);
    const host = key ? stats.get(key) : undefined;
    if (!host || host.samples < CDN_MEASURED_MIN_SAMPLES) return hashed;
    measured.push({
      server,
      weight: cdnHostWeight(host),
      error: host.ewmaError,
    });
  }
  if (measured.every((entry) => entry.error > 0.9)) return hashed;

  // Rendezvous score: -ln(u) / weight, u from hash(path + server);
  // lowest score wins. Equal weights still spread by path; heavier
  // (faster) hosts win proportionally more paths, deterministically.
  let best: string | null = null;
  let bestScore = Infinity;
  for (const entry of measured) {
    const uDigest = createHash("sha256")
      .update(`${relativeMediaPath}\n${entry.server}`, "utf8")
      .digest();
    const u =
      (Number(uDigest.readBigUInt64BE(0) >> 11n) + 1) / (2 ** 53 + 1);
    const score = -Math.log(u) / entry.weight;
    if (score < bestScore) {
      bestScore = score;
      best = entry.server;
    }
  }
  return best ?? hashed;
}

function hasUsableServers(config: CdnConfig): boolean {
  return ["image_servers", "thumb_servers"].some((key) => {
    const value = config[key];
    return Array.isArray(value) && value.length > 0;
  });
}

interface Flight {
  promise: Promise<CdnConfig>;
  resolve: (config: CdnConfig) => void;
  reject: (error: unknown) => void;
}

function createFlight(): Flight {
  let resolve!: (config: CdnConfig) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<CdnConfig>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  // The owner does not await its own flight; this handler prevents an
  // unhandled rejection when there are no waiters. Waiters still see
  // the rejection through the original promise.
  promise.catch(() => {});
  return { promise, resolve, reject };
}

export interface MediaUrlBuilderOptions {
  configTtlSeconds?: number;
  clock?: Clock;
  cdnUrl?: string;
  /** Measured host selection; default on unless
   * CDN_MEASURED_ENABLED=0. */
  measuredEnabled?: boolean;
  /** Override the process-wide host-stats registry (tests). */
  cdnStats?: CdnStatsMap;
}

export class MediaUrlBuilder {
  readonly #http: Pick<JsonHttpClient, "getJson">;
  readonly #ttl: number;
  readonly #clock: Clock;
  readonly #cdnUrl: string;
  readonly #measuredEnabled: boolean | undefined;
  readonly #cdnStats: CdnStatsMap | undefined;
  #cdnData: CdnConfig | null = null;
  #fetchedAt = 0;
  #lastFailedAttemptAt = 0;
  #refreshFlight: Flight | null = null;

  constructor(
    http: Pick<JsonHttpClient, "getJson">,
    options: MediaUrlBuilderOptions = {},
  ) {
    this.#http = http;
    this.#ttl = options.configTtlSeconds ?? DEFAULT_CDN_CONFIG_TTL_SECONDS;
    this.#clock = options.clock ?? monotonicSeconds;
    this.#cdnUrl = options.cdnUrl ?? CDN_URL;
    this.#measuredEnabled = options.measuredEnabled;
    this.#cdnStats = options.cdnStats;
  }

  async #config(deadline: number | null): Promise<CdnConfig> {
    if (
      this.#cdnData !== null &&
      this.#clock() - this.#fetchedAt < this.#ttl
    ) {
      return this.#cdnData;
    }
    if (
      this.#cdnData !== null &&
      this.#lastFailedAttemptAt > 0 &&
      this.#clock() - this.#lastFailedAttemptAt < REFRESH_BACKOFF_SECONDS
    ) {
      return this.#cdnData;
    }
    if (this.#refreshFlight) {
      return this.#awaitRefresh(this.#refreshFlight, deadline);
    }
    const flight = createFlight();
    this.#refreshFlight = flight;
    return this.#refresh(flight, deadline);
  }

  async #refresh(flight: Flight, deadline: number | null): Promise<CdnConfig> {
    try {
      const raw = await this.#http.getJson(this.#cdnUrl, deadline);
      if (!isRecord(raw) || !hasUsableServers(raw)) {
        throw new Error("The API did not provide an available CDN server.");
      }
      this.#cdnData = raw;
      this.#fetchedAt = this.#clock();
      this.#lastFailedAttemptAt = 0;
      flight.resolve(raw);
      return raw;
    } catch (error) {
      flight.reject(error);
      this.#lastFailedAttemptAt = this.#clock();
      if (this.#cdnData !== null) return this.#cdnData;
      throw error;
    } finally {
      if (this.#refreshFlight === flight) this.#refreshFlight = null;
    }
  }

  async #awaitRefresh(
    flight: Flight,
    deadline: number | null,
  ): Promise<CdnConfig> {
    try {
      if (deadline === null) return await flight.promise;
      const remainingMs = Math.max(0, (deadline - this.#clock()) * 1000);
      let timer: NodeJS.Timeout | undefined;
      try {
        return await Promise.race([
          flight.promise,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(
              () => reject(new Error("__cdn_wait_deadline__")),
              remainingMs,
            );
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    } catch (error) {
      if (error instanceof Error && error.message === "__cdn_wait_deadline__") {
        if (this.#cdnData !== null) return this.#cdnData;
        throw new UpstreamTransientError(
          "Timed out waiting for the in-flight CDN config fetch.",
          "deadline",
        );
      }
      if (this.#cdnData !== null) return this.#cdnData;
      throw error;
    }
  }

  async fetchConfig(deadline: number | null = null): Promise<void> {
    await this.#config(deadline);
  }

  async urlFor(
    relativeMediaPath: string,
    deadline: number | null = null,
  ): Promise<string> {
    if (!relativeMediaPath) {
      throw new Error("The API did not provide a media path.");
    }
    const cdnData = await this.#config(deadline);
    const filename = relativeMediaPath.split("/").at(-1) ?? "";
    const stem = filename.split(".")[0] ?? "";
    const isThumbnail =
      filename.includes("thumb") ||
      (stem.endsWith("t") && /^\d+$/.test(stem.slice(0, -1)));
    const candidates = isThumbnail
      ? [cdnData.thumb_servers, cdnData.image_servers]
      : [cdnData.image_servers, cdnData.thumb_servers];
    const servers = candidates.find(
      (candidate): candidate is unknown[] =>
        Array.isArray(candidate) && candidate.length > 0,
    );
    if (!servers) {
      throw new Error("The API did not provide an available CDN server.");
    }
    const server = pickServer(servers, relativeMediaPath, {
      measuredEnabled: this.#measuredEnabled,
      stats: this.#cdnStats,
    });
    return `${server.replace(/\/+$/, "")}/${relativeMediaPath.replace(/^\/+/, "")}`;
  }
}

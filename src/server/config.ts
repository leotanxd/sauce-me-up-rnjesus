/** Backend configuration: the one home for the API's tunables. */

export interface Settings {
  recentMax: number;
  pickBudgetSeconds: number;
  batchBudgetSeconds: number;
  batchConcurrency: number;
  maxConcurrentBatches: number;
  maxConcurrentPicks: number;
  detailTtlSeconds: number;
  detailCacheMax: number;
  upstreamCooldownDefaultSeconds: number;
  upstreamForbiddenCooldownSeconds: number;
  globalBudgetRatePerMinute: number | null;
  globalBudgetBurst: number;
  poolLowWaterMark: number;
  cdnConfigTtlSeconds: number;
  healthFreshSeconds: number;
  metricsEnabled: boolean;
  warmUpDeadlineSeconds: number;
  corsOrigins: readonly string[];
  upstream502Text: string;
  /** Hanime catalogue source (testing): kill switch, index URL,
   * cache TTL, and its OWN upstream budget — fully isolated from
   * the nhentai budget/cooldown. */
  hanimeEnabled: boolean;
  hanimeIndexUrl: string;
  hanimeCacheTtlSeconds: number;
  hanimeBudgetRatePerMinute: number | null;
  hanimeBudgetBurst: number;
  /** HentaiHaven catalogue source: kill switch
   * (HENTAIHAVEN_ENABLED=0), base URL, aggressive cache TTL,
   * listing pages per refresh, and its OWN low-rate budget. */
  hentaihavenEnabled: boolean;
  hentaihavenBaseUrl: string;
  hentaihavenCacheTtlSeconds: number;
  hentaihavenListingPages: number;
  hentaihavenBudgetRatePerMinute: number | null;
  hentaihavenBudgetBurst: number;
  /** Sampled nhentai catalogue index (slice 1): kill switch
   * (CATALOGUE_INDEX_ENABLED=0 = pure legacy behaviour), sampled
   * targets/TTLs, and the spare-budget sampler limits. */
  catalogueIndexEnabled: boolean;
  catalogueRandomTarget: number;
  cataloguePopularTarget: number;
  catalogueRandomTtlSeconds: number;
  cataloguePopularTtlSeconds: number;
  catalogueSamplerMaxPerMinute: number;
  catalogueSamplerMinBucketLevel: number;
  /** Cold-phase sampler priority: while a channel is below
   * catalogueSamplerColdTargetEntries the sampler may spend up to
   * this many tokens/min and is exempt from the 60s
   * pick-waited-on-budget gate (cooldown + bucket floor still
   * apply), so a freshly booted index actually fills instead of
   * starving behind the spare-budget rules. */
  catalogueSamplerColdMaxPerMinute: number;
  catalogueSamplerColdTargetEntries: number;
  /** Below this many entries the index is not served from; the
   * legacy SearchPool path covers the gap. Must stay at/below the
   * boot warm-up seed (25 popular, ~50 random) or the index never
   * serves from boot and every card pays a legacy detail token. */
  catalogueMinEntries: number;
  /** Feed sessions (slice 2): kill switch
   * (FEED_SESSIONS_ENABLED=0 = create returns 503, client falls
   * back to legacy routes) and queue/session bounds. */
  feedSessionsEnabled: boolean;
  feedReadyWindow: number;
  /** Cards filled synchronously on create before responding
   * (deliver at most one fewer inline, keeping >=1 queued);
   * the rest of feedReadyWindow fills in the background. Keeps
   * create latency off the full-window fill on slow sources. */
  feedCreateInitialWindow: number;
  feedLowWaterMark: number;
  feedRefillChunk: number;
  feedDeliveredRingSize: number;
  feedSeenCap: number;
  feedIdleTtlSeconds: number;
  feedAbsoluteTtlSeconds: number;
  feedMaxSessions: number;
  feedMaxConcurrentCreates: number;
  feedBodyMaxBytes: number;
  /** Feed quality (filters / popular windows / more-like-this /
   * title dedupe): kill switch FEED_QUALITY_ENABLED=0 rejects the
   * new params (503) and restores pure legacy behaviour. */
  feedQualityEnabled: boolean;
  /** Unique-visitor counting: kill switch
   * VISITOR_COUNTING_ENABLED=0 (hashes only, daily-rotating). */
  visitorCountingEnabled: boolean;
}

export const DEFAULT_SETTINGS: Readonly<Settings> = Object.freeze({
  recentMax: 1000,
  pickBudgetSeconds: 20,
  batchBudgetSeconds: 25,
  batchConcurrency: 4,
  maxConcurrentBatches: 3,
  maxConcurrentPicks: 4,
  detailTtlSeconds: 300,
  detailCacheMax: 128,
  upstreamCooldownDefaultSeconds: 30,
  upstreamForbiddenCooldownSeconds: 60,
  globalBudgetRatePerMinute: 15,
  globalBudgetBurst: 5,
  poolLowWaterMark: 10,
  cdnConfigTtlSeconds: 3600,
  healthFreshSeconds: 900,
  metricsEnabled: true,
  warmUpDeadlineSeconds: 10,
  corsOrigins: ["http://localhost:5173", "http://127.0.0.1:5173"],
  upstream502Text: "Upstream request failed. Please retry.",
  hanimeEnabled: true,
  hanimeIndexUrl: "https://guest.freeanimehentai.net/api/v11/search_hvs",
  hanimeCacheTtlSeconds: 3600,
  hanimeBudgetRatePerMinute: 20,
  hanimeBudgetBurst: 5,
  hentaihavenEnabled: true,
  hentaihavenBaseUrl: "https://hentaihaven.xxx",
  hentaihavenCacheTtlSeconds: 21_600,
  hentaihavenListingPages: 8,
  hentaihavenBudgetRatePerMinute: 12,
  hentaihavenBudgetBurst: 8,
  catalogueIndexEnabled: true,
  catalogueRandomTarget: 2500,
  cataloguePopularTarget: 250,
  catalogueRandomTtlSeconds: 86_400,
  cataloguePopularTtlSeconds: 3600,
  catalogueSamplerMaxPerMinute: 2,
  catalogueSamplerMinBucketLevel: 3,
  catalogueSamplerColdMaxPerMinute: 6,
  catalogueSamplerColdTargetEntries: 250,
  catalogueMinEntries: 25,
  feedSessionsEnabled: true,
  feedReadyWindow: 12,
  feedCreateInitialWindow: 5,
  feedLowWaterMark: 8,
  feedRefillChunk: 5,
  feedDeliveredRingSize: 100,
  feedSeenCap: 5000,
  feedIdleTtlSeconds: 1800,
  feedAbsoluteTtlSeconds: 21_600,
  feedMaxSessions: 256,
  feedMaxConcurrentCreates: 4,
  feedBodyMaxBytes: 16_384,
  feedQualityEnabled: true,
  visitorCountingEnabled: true,
});

export function createSettings(overrides: Partial<Settings> = {}): Settings {
  // Kill switches are env-driven (main.ts stays untouched); an
  // explicit override always wins over the environment.
  const env: Partial<Settings> = {};
  if (process.env.CATALOGUE_INDEX_ENABLED !== undefined) {
    env.catalogueIndexEnabled = process.env.CATALOGUE_INDEX_ENABLED !== "0";
  }
  if (process.env.FEED_SESSIONS_ENABLED !== undefined) {
    env.feedSessionsEnabled = process.env.FEED_SESSIONS_ENABLED !== "0";
  }
  if (process.env.FEED_QUALITY_ENABLED !== undefined) {
    env.feedQualityEnabled = process.env.FEED_QUALITY_ENABLED !== "0";
  }
  if (process.env.HENTAIHAVEN_ENABLED !== undefined) {
    env.hentaihavenEnabled = process.env.HENTAIHAVEN_ENABLED !== "0";
  }
  if (process.env.HANIME_ENABLED !== undefined) {
    env.hanimeEnabled = process.env.HANIME_ENABLED !== "0";
  }
  if (process.env.VISITOR_COUNTING_ENABLED !== undefined) {
    env.visitorCountingEnabled =
      process.env.VISITOR_COUNTING_ENABLED !== "0";
  }
  return { ...DEFAULT_SETTINGS, ...env, ...overrides };
}

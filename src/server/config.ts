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
});

export function createSettings(overrides: Partial<Settings> = {}): Settings {
  return { ...DEFAULT_SETTINGS, ...overrides };
}

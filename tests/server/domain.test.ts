import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS } from "../../src/server/config.js";
import { cacheControlFor } from "../../src/server/http/cache-headers.js";
import { usableRequestId } from "../../src/server/http/request-context.js";
import { matchRoute } from "../../src/server/http/router.js";
import { Metrics } from "../../src/server/metrics.js";
import { buildHealth } from "../../src/server/routes/meta.js";
import { DetailCache, RecentServedStore } from "../../src/server/stores.js";
import {
  GalleryDetail,
  gallerySummaryFromSearchItem,
} from "../../src/server/upstream/models.js";
import { buildSearchUrl } from "../../src/server/upstream/pools.js";
import { FakeClock, detail } from "./helpers.js";

describe("settings parity defaults", () => {
  it("keeps the Python reliability rulings", () => {
    expect(DEFAULT_SETTINGS).toMatchObject({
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
    });
  });
});

describe("stores", () => {
  it("recent store is bounded FIFO and tryReserve is atomic", () => {
    const store = new RecentServedStore(2);
    expect(store.tryReserve(1)).toBe(true);
    expect(store.tryReserve(1)).toBe(false);
    expect(store.tryReserve(2)).toBe(true);
    expect(store.tryReserve(3)).toBe(true);
    expect(store.has(1)).toBe(false);
    expect(store.size).toBe(2);
    store.forget(3);
    expect(store.has(3)).toBe(false);
  });

  it("detail cache expires and evicts oldest stored entry", () => {
    const clock = new FakeClock();
    const cache = new DetailCache(10, 2, clock.clock);
    cache.put(1, detail(1));
    clock.advance(1);
    cache.put(2, detail(2));
    expect(cache.get(1)?.id).toBe(1); // get does not refresh eviction order
    clock.advance(1);
    cache.put(3, detail(3));
    expect(cache.get(1)).toBeNull();
    expect(cache.get(2)?.id).toBe(2);
    clock.advance(10);
    expect(cache.get(2)).toBeNull();
  });
});

describe("metrics and health", () => {
  it("snapshot has fixed low-cardinality counters and duration buckets", () => {
    const clock = new FakeClock();
    const metrics = new Metrics(clock.clock);
    metrics.upstreamCall("search", "2xx");
    metrics.pickFallback("blocked");
    metrics.observePickDuration(0.5);
    metrics.observeBatchDuration(50);
    clock.advance(1.2345);
    const snapshot = metrics.snapshot();
    expect(snapshot.uptimeSeconds).toBe(1.235);
    expect(snapshot.counters["upstream.calls.search.2xx"]).toBe(1);
    expect(snapshot.counters["picks.fallback.blocked"]).toBe(1);
    expect(snapshot.pickDurationSeconds.buckets.le_1s).toBe(1);
    expect(snapshot.batchDurationSeconds.buckets.over).toBe(1);
    expect(Object.keys(snapshot.counters).some((key) => /\d{3,}/.test(key))).toBe(false);
  });

  it("health reports unknown/ok/stale and cooldown only when active", () => {
    expect(buildHealth(null, 900, 1000)).toEqual({
      status: "ok",
      upstream: { lastSuccessAt: null, upstreamStatus: "unknown" },
    });
    expect(buildHealth(1000, 900, 1500).upstream.upstreamStatus).toBe("ok");
    expect(buildHealth(1000, 900, 2000).upstream.upstreamStatus).toBe("stale");
    expect(buildHealth(1000, 900, 1000, 1060).upstream.cooldownUntil).toMatch(/Z$/);
    expect(buildHealth(1000, 900, 1000).upstream).not.toHaveProperty("cooldownUntil");
  });
});

describe("upstream models", () => {
  it("parses copied Python search/detail fixtures", () => {
    const search = JSON.parse(readFileSync("tests/fixtures/search_page.json", "utf8"));
    const summaries = search.result.map(gallerySummaryFromSearchItem);
    expect(summaries.map((item: { id: number }) => item.id)).toEqual([101, 102, 103]);
    expect(summaries[2].englishTitle).toBeNull();

    const rawDetail = JSON.parse(readFileSync("tests/fixtures/gallery_detail.json", "utf8"));
    const parsed = GalleryDetail.fromDetail(rawDetail, 101);
    expect(parsed.isEnglish).toBe(true);
    expect(parsed.pageCount).toBeGreaterThan(0);
    expect(parsed.firstMediaPath()).toBe(parsed.pagePaths[0]);
  });

  it("sorts pages, puts numberless last, and handles media objects", () => {
    const parsed = GalleryDetail.fromDetail(
      {
        title: { pretty: "Pretty" },
        pages: [
          { number: 2, path: "g/2.jpg" },
          { url: "g/numberless.jpg" },
          { number: 1, path: "g/1.jpg" },
          { number: 3 },
        ],
        tags: [{ type: "language", name: "japanese" }],
      },
      7,
    );
    expect(parsed.pagePaths).toEqual(["g/1.jpg", "g/2.jpg", "g/numberless.jpg"]);
    expect(parsed.isEnglish).toBe(false);
    expect(parsed.displayTitle()).toBe("Pretty");
  });

  it("title and first-media priority match Python", () => {
    const parsed = GalleryDetail.empty(9);
    expect(parsed.displayTitle({ id: 9, englishTitle: "Search", thumbnailPath: "t", coverPath: "c" })).toBe("Search");
    expect(parsed.firstMediaPath({ id: 9, englishTitle: null, thumbnailPath: "t", coverPath: "c" })).toBe("t");
    expect(GalleryDetail.empty(9).pageCount).toBeNull();
    expect(GalleryDetail.empty(9).isEnglish).toBeNull();
  });
});

describe("routing/cache/request-id helpers", () => {
  it("matches API before static and builds search URLs", () => {
    expect(matchRoute("GET", "/api/sauce/123/pages")).toEqual({ kind: "pages", galleryId: "123" });
    expect(matchRoute("POST", "/api/health")).toEqual({ kind: "api-not-found" });
    expect(matchRoute("GET", "/nope")).toEqual({ kind: "static" });
    expect(buildSearchUrl(2, "random")).toContain("query=language%3Aenglish&page=2");
    expect(buildSearchUrl(2, "popular")).toContain("sort=popular-week");
  });

  it("cache policy stamps only non-API 200 responses", () => {
    expect(cacheControlFor("/assets/app.js", 200)).toContain("immutable");
    expect(cacheControlFor("/", 200)).toBe("no-cache");
    expect(cacheControlFor("/api/health", 200)).toBeNull();
    expect(cacheControlFor("/assets/app.js", 206)).toBeNull();
  });

  it("request IDs must be 1-128 printable ASCII", () => {
    expect(usableRequestId("abc-123")).toBe(true);
    expect(usableRequestId("")).toBe(false);
    expect(usableRequestId("x".repeat(129))).toBe(false);
    expect(usableRequestId("bad\nid")).toBe(false);
  });
});

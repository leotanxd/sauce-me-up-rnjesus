import { describe, expect, it } from "vitest";
import {
  CDN_MEASURED_MIN_SAMPLES,
  CDN_WEIGHT_FLOOR,
  MediaUrlBuilder,
  cdnHostKey,
  cdnHostMetrics,
  cdnHostWeight,
  pickServer,
  recordCdnSample,
  resetCdnStats,
  type CdnStatsMap,
} from "../../src/server/upstream/cdn.js";
import { FakeClock, deferred, flush } from "./helpers.js";

const IMAGE_SERVERS = [
  "https://img0.example",
  "https://img1.example",
  "https://img2.example",
  "https://img3.example",
];
const THUMB_SERVERS = [
  "https://thumb0.example",
  "https://thumb1.example",
  "https://thumb2.example",
  "https://thumb3.example",
];

function config(image = IMAGE_SERVERS, thumb = THUMB_SERVERS) {
  return { image_servers: image, thumb_servers: thumb };
}

describe("CDN host selection", () => {
  it("same path same host across 100 calls with exact expected host", () => {
    // SHA-256 first-8-bytes big-endian modulo server count, as Python.
    expect(pickServer(IMAGE_SERVERS, "galleries/9101/1.jpg")).toBe(
      "https://img2.example",
    );
    expect(pickServer(THUMB_SERVERS, "galleries/9101/thumb.jpg")).toBe(
      "https://thumb3.example",
    );
    const first = pickServer(IMAGE_SERVERS, "galleries/2798745/3.jpg");
    expect(first).toBe("https://img3.example");
    for (let i = 0; i < 100; i += 1) {
      expect(pickServer(IMAGE_SERVERS, "galleries/2798745/3.jpg")).toBe(first);
    }
  });

  it("thumbnail paths use thumb servers; fallback order when a list is unusable", async () => {
    const builder = new MediaUrlBuilder({
      async getJson() {
        return config();
      },
    });
    await expect(builder.urlFor("galleries/9101/thumb.jpg")).resolves.toBe(
      "https://thumb3.example/galleries/9101/thumb.jpg",
    );
    await expect(builder.urlFor("galleries/9101/1.jpg")).resolves.toBe(
      "https://img2.example/galleries/9101/1.jpg",
    );

    const noThumbs = new MediaUrlBuilder({
      async getJson() {
        return config(IMAGE_SERVERS, []);
      },
    });
    await expect(noThumbs.urlFor("galleries/9101/thumb.jpg")).resolves.toContain(
      "img",
    );
    const noImages = new MediaUrlBuilder({
      async getJson() {
        return config([], THUMB_SERVERS);
      },
    });
    await expect(noImages.urlFor("galleries/9101/1.jpg")).resolves.toContain(
      "thumb",
    );
  });
});

describe("CDN config caching and refresh", () => {
  it("config fetched once within TTL under concurrent load", async () => {
    const gate = deferred<unknown>();
    let calls = 0;
    const builder = new MediaUrlBuilder({
      async getJson() {
        calls += 1;
        return gate.promise;
      },
    });
    const urls = Array.from({ length: 10 }, () =>
      builder.urlFor("galleries/9101/1.jpg"),
    );
    await flush();
    expect(calls).toBe(1);
    gate.resolve(config());
    await Promise.all(urls);
    await builder.urlFor("galleries/9101/2.jpg");
    expect(calls).toBe(1);
  });

  it("config refreshes after TTL and host stays stable when list unchanged", async () => {
    const clock = new FakeClock();
    let calls = 0;
    const builder = new MediaUrlBuilder(
      {
        async getJson() {
          calls += 1;
          return config();
        },
      },
      { configTtlSeconds: 100, clock: clock.clock },
    );
    const before = await builder.urlFor("galleries/9101/1.jpg");
    clock.advance(101);
    const after = await builder.urlFor("galleries/9101/1.jpg");
    expect(calls).toBe(2);
    expect(after).toBe(before);
  });

  it("failed refresh serves the stale config; first fetch failure propagates", async () => {
    const clock = new FakeClock();
    let fail = false;
    const builder = new MediaUrlBuilder(
      {
        async getJson() {
          if (fail) throw new Error("cdn down");
          return config();
        },
      },
      { configTtlSeconds: 10, clock: clock.clock },
    );
    await builder.urlFor("galleries/9101/1.jpg");
    clock.advance(11);
    fail = true;
    await expect(builder.urlFor("galleries/9101/1.jpg")).resolves.toContain(
      "img2",
    );

    const fresh = new MediaUrlBuilder({
      async getJson() {
        throw new Error("cdn down");
      },
    });
    await expect(fresh.urlFor("galleries/9101/1.jpg")).rejects.toThrow(
      "cdn down",
    );
  });

  it("failed refresh is backed off: no retry before 60s, retry after", async () => {
    const clock = new FakeClock();
    let calls = 0;
    let fail = false;
    const builder = new MediaUrlBuilder(
      {
        async getJson() {
          calls += 1;
          if (fail) throw new Error("cdn down");
          return config();
        },
      },
      { configTtlSeconds: 10, clock: clock.clock },
    );
    await builder.urlFor("galleries/9101/1.jpg");
    clock.advance(11);
    fail = true;
    await builder.urlFor("galleries/9101/1.jpg");
    expect(calls).toBe(2);
    clock.advance(30);
    await builder.urlFor("galleries/9101/1.jpg");
    expect(calls).toBe(2); // still backing off
    clock.advance(31);
    await builder.urlFor("galleries/9101/1.jpg");
    expect(calls).toBe(3); // backoff elapsed: retry attempted
  });

  it("config with no usable servers is not cached as fresh", async () => {
    let calls = 0;
    const builder = new MediaUrlBuilder({
      async getJson() {
        calls += 1;
        return calls === 1 ? config([], []) : config();
      },
    });
    await expect(builder.urlFor("galleries/9101/1.jpg")).rejects.toThrow(
      /available CDN server/,
    );
    await expect(builder.urlFor("galleries/9101/1.jpg")).resolves.toContain(
      "img2",
    );
    expect(calls).toBe(2);
  });

  it("unusable refresh serves stale and backs off", async () => {
    const clock = new FakeClock();
    let calls = 0;
    const builder = new MediaUrlBuilder(
      {
        async getJson() {
          calls += 1;
          return calls === 1 ? config() : config([], []);
        },
      },
      { configTtlSeconds: 10, clock: clock.clock },
    );
    await builder.urlFor("galleries/9101/1.jpg");
    clock.advance(11);
    await expect(builder.urlFor("galleries/9101/1.jpg")).resolves.toContain(
      "img2",
    );
    expect(calls).toBe(2);
    clock.advance(30);
    await builder.urlFor("galleries/9101/1.jpg");
    expect(calls).toBe(2); // backed off, stale served
  });

  it("concurrent refresh is single-flight", async () => {
    const clock = new FakeClock();
    const gate = deferred<unknown>();
    let calls = 0;
    const builder = new MediaUrlBuilder(
      {
        async getJson() {
          calls += 1;
          return calls === 1 ? config() : gate.promise;
        },
      },
      { configTtlSeconds: 10, clock: clock.clock },
    );
    await builder.urlFor("galleries/9101/1.jpg");
    clock.advance(11);
    const urls = Array.from({ length: 5 }, () =>
      builder.urlFor("galleries/9101/1.jpg"),
    );
    await flush();
    expect(calls).toBe(2);
    gate.resolve(config());
    await Promise.all(urls);
    expect(calls).toBe(2);
  });

  it("waiter past its deadline serves stale instead of parking", async () => {
    const clock = new FakeClock();
    const gate = deferred<unknown>();
    let calls = 0;
    const builder = new MediaUrlBuilder(
      {
        async getJson() {
          calls += 1;
          return calls === 1 ? config() : gate.promise;
        },
      },
      { configTtlSeconds: 10, clock: clock.clock },
    );
    await builder.urlFor("galleries/9101/1.jpg");
    clock.advance(11);
    const owner = builder.urlFor("galleries/9101/1.jpg");
    await flush();
    // Waiter deadline (50ms of real timer) expires while the owner
    // refresh is still in flight: stale config is served.
    await expect(
      builder.urlFor("galleries/9101/1.jpg", clock.now + 0.05),
    ).resolves.toContain("img2");
    gate.resolve(config());
    await expect(owner).resolves.toContain("img2");
  });

  it("waiter with no stale config gets a transient deadline error", async () => {
    const clock = new FakeClock();
    const gate = deferred<unknown>();
    const builder = new MediaUrlBuilder(
      {
        async getJson() {
          return gate.promise;
        },
      },
      { clock: clock.clock },
    );
    const owner = builder.urlFor("galleries/9101/1.jpg");
    await flush();
    await expect(
      builder.urlFor("galleries/9101/1.jpg", clock.now + 0.05),
    ).rejects.toMatchObject({ kind: "deadline" });
    gate.resolve(config());
    await expect(owner).resolves.toContain("img2");
  });
});

describe("measured CDN host selection (phase 1)", () => {
  function statsWith(
    entries: Record<string, { latency: number; ok?: boolean; n?: number }>,
  ): CdnStatsMap {
    const stats: CdnStatsMap = new Map();
    for (const [host, { latency, ok = true, n = CDN_MEASURED_MIN_SAMPLES }] of Object.entries(entries)) {
      for (let i = 0; i < n; i += 1) {
        recordCdnSample(`https://${host}/galleries/1/thumb.jpg`, latency, ok, stats);
      }
    }
    return stats;
  }

  it("EWMA tracks latency and error with alpha smoothing", () => {
    const stats: CdnStatsMap = new Map();
    recordCdnSample("https://img0.example/a.jpg", 100, true, stats);
    expect(stats.get("img0.example")).toMatchObject({
      samples: 1,
      ewmaLatencyMs: 100,
      ewmaError: 0,
    });
    recordCdnSample("https://img0.example/b.jpg", 200, false, stats);
    const after = stats.get("img0.example")!;
    expect(after.samples).toBe(2);
    expect(after.ewmaLatencyMs).toBeCloseTo(110); // 100 + 0.1*(200-100)
    expect(after.ewmaError).toBeCloseTo(0.1);
    // Unparseable / invalid samples are ignored.
    recordCdnSample("not a url", 10, true, stats);
    recordCdnSample("https://img1.example/x.jpg", Number.NaN, true, stats);
    expect(stats.size).toBe(1);
    expect(cdnHostKey("https://IMG0.Example/x")).toBe("img0.example");
    expect(cdnHostKey("nope")).toBeNull();
  });

  it("weights favour fast/reliable hosts and floor slow/erroring ones", () => {
    const fast = cdnHostWeight({ samples: 10, ewmaLatencyMs: 20, ewmaError: 0 });
    const slow = cdnHostWeight({ samples: 10, ewmaLatencyMs: 500, ewmaError: 0 });
    const broken = cdnHostWeight({ samples: 10, ewmaLatencyMs: 20, ewmaError: 1 });
    expect(fast).toBe(1);
    expect(slow).toBeLessThan(fast);
    expect(slow).toBeGreaterThanOrEqual(CDN_WEIGHT_FLOOR);
    expect(broken).toBeGreaterThanOrEqual(CDN_WEIGHT_FLOOR);
    expect(broken).toBeLessThan(fast);
  });

  it("no samples / partial samples / kill switch = exact pure hash", () => {
    const path = "galleries/9101/1.jpg";
    const pure = pickServer(IMAGE_SERVERS, path, { measuredEnabled: false });
    expect(pure).toBe("https://img2.example");
    // Empty registry.
    expect(pickServer(IMAGE_SERVERS, path, { stats: new Map() })).toBe(pure);
    // Only some hosts measured: not comparable yet, pure hash.
    const partial = statsWith({ "img0.example": { latency: 5 } });
    expect(pickServer(IMAGE_SERVERS, path, { stats: partial })).toBe(pure);
    // All measured but below the minimum sample count.
    const thin = statsWith({
      "img0.example": { latency: 5, n: 2 },
      "img1.example": { latency: 5, n: 2 },
      "img2.example": { latency: 5, n: 2 },
      "img3.example": { latency: 5, n: 2 },
    });
    expect(pickServer(IMAGE_SERVERS, path, { stats: thin })).toBe(pure);
    // Kill switch beats a fully measured registry.
    const full = statsWith({
      "img0.example": { latency: 5 },
      "img1.example": { latency: 900 },
      "img2.example": { latency: 900 },
      "img3.example": { latency: 900 },
    });
    expect(
      pickServer(IMAGE_SERVERS, path, { stats: full, measuredEnabled: false }),
    ).toBe(pure);
  });

  it("CDN_MEASURED_ENABLED=0 env kill switch restores pure hash", () => {
    const stats = statsWith({
      "img0.example": { latency: 5 },
      "img1.example": { latency: 900 },
      "img2.example": { latency: 900 },
      "img3.example": { latency: 900 },
    });
    const previous = process.env.CDN_MEASURED_ENABLED;
    process.env.CDN_MEASURED_ENABLED = "0";
    try {
      for (let i = 0; i < 50; i += 1) {
        const path = `galleries/${1000 + i}/1.jpg`;
        expect(pickServer(IMAGE_SERVERS, path, { stats })).toBe(
          pickServer(IMAGE_SERVERS, path, { measuredEnabled: false }),
        );
      }
    } finally {
      if (previous === undefined) delete process.env.CDN_MEASURED_ENABLED;
      else process.env.CDN_MEASURED_ENABLED = previous;
    }
  });

  it("weighted rendezvous: deterministic per path, biased to the fast host, floored spread", () => {
    const stats = statsWith({
      "img0.example": { latency: 10 },
      "img1.example": { latency: 800 },
      "img2.example": { latency: 800 },
      "img3.example": { latency: 800 },
    });
    const counts = new Map<string, number>();
    for (let i = 0; i < 400; i += 1) {
      const path = `galleries/${2000 + i}/thumb.jpg`;
      const first = pickServer(IMAGE_SERVERS, path, { stats });
      // Same path + same weights = same host (cache affinity).
      expect(pickServer(IMAGE_SERVERS, path, { stats })).toBe(first);
      counts.set(first, (counts.get(first) ?? 0) + 1);
    }
    // Fast host wins the large majority but slow hosts keep a
    // floored trickle (they keep producing samples / can recover).
    expect(counts.get("https://img0.example")!).toBeGreaterThan(280);
    for (const slow of IMAGE_SERVERS.slice(1)) {
      expect(counts.get(slow) ?? 0).toBeGreaterThan(0);
      expect(counts.get(slow) ?? 0).toBeLessThan(60);
    }
  });

  it("all hosts erroring falls back to pure hash", () => {
    const stats = statsWith({
      "img0.example": { latency: 10, ok: false, n: 50 },
      "img1.example": { latency: 10, ok: false, n: 50 },
      "img2.example": { latency: 10, ok: false, n: 50 },
      "img3.example": { latency: 10, ok: false, n: 50 },
    });
    for (let i = 0; i < 50; i += 1) {
      const path = `galleries/${3000 + i}/1.jpg`;
      expect(pickServer(IMAGE_SERVERS, path, { stats })).toBe(
        pickServer(IMAGE_SERVERS, path, { measuredEnabled: false }),
      );
    }
  });

  it("builder honours measured selection; metrics labels are index-only", async () => {
    const stats = statsWith({
      "thumb0.example": { latency: 10 },
      "thumb1.example": { latency: 800 },
      "thumb2.example": { latency: 800 },
      "thumb3.example": { latency: 800 },
    });
    const builder = new MediaUrlBuilder(
      {
        async getJson() {
          return config();
        },
      },
      { cdnStats: stats },
    );
    let fast = 0;
    for (let i = 0; i < 100; i += 1) {
      const url = await builder.urlFor(`galleries/${4000 + i}/thumb.jpg`);
      if (url.startsWith("https://thumb0.example/")) fast += 1;
    }
    expect(fast).toBeGreaterThan(70);

    const metrics = cdnHostMetrics(stats);
    expect(metrics).toHaveLength(4);
    expect(metrics[0]).toMatchObject({ hostIndex: 0, samples: CDN_MEASURED_MIN_SAMPLES });
    expect(JSON.stringify(metrics)).not.toContain("example");
  });

  it("global registry reset restores pure-hash behaviour", () => {
    resetCdnStats();
    for (const host of ["img0", "img1", "img2", "img3"]) {
      for (let i = 0; i < CDN_MEASURED_MIN_SAMPLES; i += 1) {
        recordCdnSample(`https://${host}.example/x.jpg`, host === "img0" ? 5 : 900, true);
      }
    }
    resetCdnStats();
    expect(pickServer(IMAGE_SERVERS, "galleries/9101/1.jpg")).toBe(
      "https://img2.example",
    );
  });
});

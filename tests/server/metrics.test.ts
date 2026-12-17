import { afterEach, describe, expect, it } from "vitest";
import { createApp, type SauceApp } from "../../src/server/app.js";
import { silentLogger } from "../../src/server/http/request-context.js";
import { Metrics } from "../../src/server/metrics.js";
import { NhentaiClient } from "../../src/server/upstream/client.js";
import {
  UpstreamBlocked,
  UpstreamTransientError,
} from "../../src/server/upstream/errors.js";
import { FakeClient, FakeClock, deferred, flush, makePicker, summary } from "./helpers.js";

let app: SauceApp | null = null;
let base = "";

async function start(client: FakeClient, options: Record<string, unknown> = {}) {
  app = createApp({
    client,
    frontendDist: null,
    warmUp: false,
    logger: silentLogger,
    ...options,
  });
  await new Promise<void>((resolve) => app!.server.listen(0, "127.0.0.1", resolve));
  const address = app.server.address();
  if (!address || typeof address === "string") throw new Error("no address");
  base = `http://127.0.0.1:${address.port}`;
  return app;
}

afterEach(async () => {
  await app?.close();
  app = null;
});

describe("Metrics registry", () => {
  it("snapshot shape is stable from boot", () => {
    const clock = new FakeClock();
    const metrics = new Metrics(clock.clock);
    const snapshot = metrics.snapshot();
    expect(Object.keys(snapshot)).toEqual([
      "uptimeSeconds",
      "counters",
      "batchDurationSeconds",
      "pickDurationSeconds",
    ]);
    expect(snapshot.uptimeSeconds).toBe(0);
    expect(Object.values(snapshot.counters).every((v) => v === 0)).toBe(true);
    expect(snapshot.counters["picks.fallback.blocked"]).toBe(0);
    expect(snapshot.counters["pool.background_refills.popular"]).toBe(0);
    expect(snapshot.batchDurationSeconds).toEqual({
      count: 0,
      sum: 0,
      max: 0,
      buckets: { le_1s: 0, le_5s: 0, le_10s: 0, le_20s: 0, le_45s: 0, over: 0 },
    });
  });

  it("batch and pick duration buckets and summaries", () => {
    const metrics = new Metrics(new FakeClock().clock);
    for (const seconds of [0.5, 1, 3, 7, 15, 30, 90]) {
      metrics.observeBatchDuration(seconds);
      metrics.observePickDuration(seconds);
    }
    for (const summary of [
      metrics.snapshot().batchDurationSeconds,
      metrics.snapshot().pickDurationSeconds,
    ]) {
      expect(summary.count).toBe(7);
      expect(summary.max).toBe(90);
      expect(summary.buckets).toEqual({
        le_1s: 2,
        le_5s: 1,
        le_10s: 1,
        le_20s: 1,
        le_45s: 1,
        over: 1,
      });
    }
  });

  it("pick admission and duration are counted", async () => {
    const client = new FakeClient();
    client.queue = [summary(1)];
    const { picker, metrics } = makePicker(client);
    await picker.nextSingle();
    const snapshot = metrics.snapshot();
    expect(snapshot.counters["picks.admission.accepted"]).toBe(1);
    expect(snapshot.counters["picks.admission.rejected"]).toBe(0);
    expect(snapshot.pickDurationSeconds.count).toBe(1);

    const gate = deferred<ReturnType<typeof summary>>();
    client.getRandomEnglishGallery = () => gate.promise;
    const capped = makePicker(client, { maxConcurrentPicks: 1 });
    const first = capped.picker.nextSingle();
    await expect(capped.picker.nextSingle()).rejects.toMatchObject({
      statusCode: 503,
    });
    expect(capped.metrics.snapshot().counters["picks.admission.rejected"]).toBe(1);
    gate.resolve(summary(2));
    await first;
  });

  it("scripted session moves exactly the expected counters", async () => {
    const client = new FakeClient();
    client.queue = [summary(1), summary(1), summary(2), summary(3)];
    client.details.set(2, new UpstreamTransientError("slow", "transport"));
    client.details.set(3, new UpstreamBlocked(10));
    const { picker, metrics } = makePicker(client);
    const before = metrics.snapshot().counters;
    await picker.next(); // serves 1
    await picker.next(); // duplicate 1 re-rolled, 2 fallback transport
    await picker.next(); // 3 fallback blocked
    const after = metrics.snapshot().counters;
    const diff: Record<string, number> = {};
    for (const key of Object.keys(after)) {
      if (after[key] !== before[key]) diff[key] = after[key] - before[key];
    }
    expect(diff).toEqual({
      "detail_cache.misses": 3,
      "picks.served": 1,
      "picks.fallback": 2,
      "picks.fallback.transport": 1,
      "picks.fallback.blocked": 1,
    });
  });

  it("pick outcomes reroll fallback and error are counted", async () => {
    const client = new FakeClient();
    client.queue = [summary(1), summary(2), new UpstreamBlocked(5)];
    const { picker, metrics } = makePicker(client);
    const { detail } = await import("./helpers.js");
    client.details.set(1, detail(1, ["japanese"]));
    await picker.next(); // reroll 1, serve 2
    await expect(picker.next()).rejects.toMatchObject({ statusCode: 503 });
    const counters = metrics.snapshot().counters;
    expect(counters["picks.rerolled"]).toBe(1);
    expect(counters["picks.served"]).toBe(1);
    expect(counters["picks.error"]).toBe(1);
  });

  it("every transient kind has a fallback counter", async () => {
    const metrics = new Metrics(new FakeClock().clock);
    for (const kind of ["blocked", "deadline", "transport", "http_5xx"] as const) {
      metrics.pickFallback(kind);
    }
    const counters = metrics.snapshot().counters;
    expect(counters["picks.fallback"]).toBe(4);
    for (const kind of ["blocked", "deadline", "transport", "http_5xx"]) {
      expect(counters[`picks.fallback.${kind}`]).toBe(1);
    }
  });

  it("pool refills counted per mode", () => {
    const metrics = new Metrics(new FakeClock().clock);
    metrics.poolRefill("random");
    metrics.poolRefill("popular");
    metrics.poolBackgroundRefill("popular");
    const counters = metrics.snapshot().counters;
    expect(counters["pool.refills.random"]).toBe(1);
    expect(counters["pool.refills.popular"]).toBe(1);
    expect(counters["pool.background_refills.random"]).toBe(0);
    expect(counters["pool.background_refills.popular"]).toBe(1);
  });
});

describe("health and metrics routes", () => {
  it("health answers while a batch is in flight (non-blocking handler)", async () => {
    const client = new FakeClient();
    const gate = deferred<ReturnType<typeof summary>>();
    client.getRandomEnglishGallery = () => gate.promise;
    await start(client);
    const batch = fetch(`${base}/api/sauce/batch?n=1`);
    await flush();
    const health = await fetch(`${base}/api/health`);
    expect(health.status).toBe(200);
    gate.resolve(summary(1));
    await expect(batch.then((r) => r.status)).resolves.toBe(200);
  });

  it("metrics route absent without a provider and when settings disable it", async () => {
    await start(new FakeClient(), { metrics: null });
    expect((await fetch(`${base}/api/metrics`)).status).toBe(404);
    await app?.close();
    app = null;
    await start(new FakeClient(), { settings: { metricsEnabled: false } });
    expect((await fetch(`${base}/api/metrics`)).status).toBe(404);
  });

  it("warm-up primes pools and CDN config", async () => {
    const modes: string[] = [];
    let cdnFetched = false;
    const client = new NhentaiClient({
      http: {} as never,
      pool: {
        async next(mode: string) {
          modes.push(mode);
          return summary(1);
        },
      } as never,
      media: {
        async fetchConfig() {
          cdnFetched = true;
        },
      } as never,
    });
    await client.warmUp(123);
    expect(modes).toEqual(["random", "popular"]);
    expect(cdnFetched).toBe(true);
  });

  it("create app returns immediately with a dead upstream", async () => {
    const client = new FakeClient();
    client.warmUp = () => new Promise<void>(() => {});
    const started = Date.now();
    await start(client, { warmUp: true });
    expect(Date.now() - started).toBeLessThan(1000);
    const health = await fetch(`${base}/api/health`);
    expect(health.status).toBe(200);
  });
});

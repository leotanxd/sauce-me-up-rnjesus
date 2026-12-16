import { afterEach, describe, expect, it } from "vitest";
import { createApp, type SauceApp } from "../../src/server/app.js";
import { silentLogger } from "../../src/server/http/request-context.js";
import { FakeClient, deferred, flush, summary } from "./helpers.js";

let app: SauceApp | null = null;
let base = "";

async function start(client = new FakeClient(), options: Record<string, unknown> = {}) {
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
  return { app, client };
}

afterEach(async () => {
  await app?.close();
  app = null;
});

describe("API routes", () => {
  it("health shape and upstream status transitions", async () => {
    const client = new FakeClient();
    await start(client);
    await expect(fetch(`${base}/api/health`).then((r) => r.json())).resolves.toEqual({
      status: "ok",
      upstream: { lastSuccessAt: null, upstreamStatus: "unknown" },
    });

    client.lastSuccess = Date.now() / 1000;
    const ok = (await fetch(`${base}/api/health`).then((r) => r.json())) as {
      upstream: Record<string, unknown>;
    };
    expect(ok.upstream.upstreamStatus).toBe("ok");
    expect(ok.upstream).not.toHaveProperty("cooldownUntil");

    client.lastSuccess = Date.now() / 1000 - 100_000;
    const stale = (await fetch(`${base}/api/health`).then((r) => r.json())) as {
      upstream: Record<string, unknown>;
    };
    expect(stale.upstream.upstreamStatus).toBe("stale");

    client.cooldown = Date.now() / 1000 + 60;
    const cooling = (await fetch(`${base}/api/health`).then((r) => r.json())) as {
      upstream: Record<string, unknown>;
    };
    expect(cooling.upstream.cooldownUntil).toMatch(/Z$/);
  });

  it("next wire keys are exactly the contract", async () => {
    const client = new FakeClient();
    client.queue = [summary(101)];
    await start(client);
    const body = (await fetch(`${base}/api/sauce/next`).then((r) => r.json())) as Record<
      string,
      unknown
    >;
    // thumbnailUrl is the additive optimization field (slice 3).
    expect(Object.keys(body)).toEqual([
      "id",
      "title",
      "url",
      "firstImageUrl",
      "thumbnailUrl",
      "pageCount",
    ]);
    expect(body.thumbnailUrl).toContain("thumb");
  });

  it("batch passes mode through and default n is five", async () => {
    const client = new FakeClient();
    client.queue = Array.from({ length: 10 }, (_u, i) => summary(i + 1));
    await start(client);
    const body = (await fetch(`${base}/api/sauce/batch?mode=popular`).then((r) =>
      r.json(),
    )) as { items: unknown[]; errors: number };
    expect(body.items).toHaveLength(5);
    expect(body.errors).toBe(0);
    expect(client.modes.every((mode) => mode === "popular")).toBe(true);
  });

  it("invalid query params are 422 with FastAPI-style detail", async () => {
    await start();
    for (const path of [
      "/api/sauce/batch?mode=banana",
      "/api/sauce/batch?n=0",
      "/api/sauce/batch?n=11",
      "/api/sauce/next?mode=nope",
    ]) {
      const res = await fetch(`${base}${path}`);
      expect(res.status, path).toBe(422);
      const body = (await res.json()) as { detail: Array<Record<string, unknown>> };
      expect(Array.isArray(body.detail)).toBe(true);
      expect(body.detail[0]).toHaveProperty("type");
      expect(body.detail[0]).toHaveProperty("loc");
    }
  });

  it("unknown api path is json 404", async () => {
    await start();
    const res = await fetch(`${base}/api/nope`, { method: "POST" });
    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toEqual({ detail: "Not found." });
  });

  it("picker 502 surfaces", async () => {
    const client = new FakeClient();
    client.queue = [new Error("a"), new Error("b")];
    await start(client);
    const res = await fetch(`${base}/api/sauce/next`);
    expect(res.status).toBe(502);
    await expect(res.json()).resolves.toHaveProperty("detail");
  });

  it("next route goes through nextSingle admission", async () => {
    const client = new FakeClient();
    client.queue = [summary(1)];
    const { app: started } = await start(client);
    await fetch(`${base}/api/sauce/next`);
    expect(
      started.metrics?.snapshot().counters["picks.admission.accepted"],
    ).toBe(1);
    expect(started.metrics?.snapshot().pickDurationSeconds.count).toBe(1);
  });

  it("next route 503 from the pick cap surfaces with Retry-After exposed cross-origin", async () => {
    const client = new FakeClient();
    const gate = deferred<ReturnType<typeof summary>>();
    let calls = 0;
    client.getRandomEnglishGallery = () => {
      calls += 1;
      return calls === 1 ? gate.promise : Promise.resolve(summary(2));
    };
    await start(client, { settings: { maxConcurrentPicks: 1 } });
    const first = fetch(`${base}/api/sauce/next`);
    await flush();
    const rejected = await fetch(`${base}/api/sauce/next`, {
      headers: { Origin: "http://localhost:5173" },
    });
    expect(rejected.status).toBe(503);
    expect(rejected.headers.get("retry-after")).toBe("3");
    expect(rejected.headers.get("access-control-expose-headers")).toBe(
      "Retry-After",
    );
    await expect(rejected.json()).resolves.toEqual({
      detail: "The service is busy. Please retry shortly.",
    });
    gate.resolve(summary(1));
    await expect(first.then((r) => r.status)).resolves.toBe(200);
  });

  it("pages rejects out-of-bounds ids without calling the picker", async () => {
    const client = new FakeClient();
    let detailCalls = 0;
    const original = client.getGalleryDetails.bind(client);
    client.getGalleryDetails = async (id) => {
      detailCalls += 1;
      return original(id);
    };
    await start(client);
    for (const path of [
      "/api/sauce/0/pages",
      "/api/sauce/-5/pages",
      "/api/sauce/100000001/pages",
      "/api/sauce/abc/pages",
    ]) {
      expect((await fetch(`${base}${path}`)).status, path).toBe(422);
    }
    expect(detailCalls).toBe(0);
  });

  it("pages accepts an in-bounds id and calls the picker", async () => {
    const client = new FakeClient();
    await start(client);
    const res = await fetch(`${base}/api/sauce/101/pages`);
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ id: 101, count: 2 });
  });

  it("create app constructs without network", async () => {
    // Real upstream client construction must not fetch anything;
    // warm-up is disabled here and health answers locally.
    app = createApp({ frontendDist: null, warmUp: false, logger: silentLogger });
    await new Promise<void>((resolve) => app!.server.listen(0, "127.0.0.1", resolve));
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("no address");
    base = `http://127.0.0.1:${address.port}`;
    const health = await fetch(`${base}/api/health`);
    expect(health.status).toBe(200);
  });
});

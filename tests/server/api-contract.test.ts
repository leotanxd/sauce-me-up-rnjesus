import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApp, type SauceApp } from "../../src/server/app.js";
import { openGallery } from "../../src/server/cli.js";
import { silentLogger } from "../../src/server/http/request-context.js";
import { FakeClient, summary } from "./helpers.js";

let app: SauceApp | null = null;
let base = "";

async function start(client = new FakeClient(), frontendDist: string | null = null) {
  app = createApp({ client, frontendDist, warmUp: false, logger: silentLogger });
  await new Promise<void>((resolve) => app!.server.listen(0, "127.0.0.1", resolve));
  const address = app.server.address();
  if (!address || typeof address === "string") throw new Error("no address");
  base = `http://127.0.0.1:${address.port}`;
  return { app, client, base };
}

afterEach(async () => {
  await app?.close();
  app = null;
});

describe("HTTP API contract", () => {
  it("health/metrics/next/batch/pages success shapes", async () => {
    const client = new FakeClient();
    client.queue = [summary(101), summary(102), summary(103)];
    await start(client);

    const health = await fetch(`${base}/api/health`);
    expect(health.status).toBe(200);
    expect(health.headers.get("content-type")).toBe("application/json");
    expect(health.headers.get("x-request-id")).toMatch(/^[0-9a-f]{32}$/);
    await expect(health.json()).resolves.toEqual({
      status: "ok",
      upstream: { lastSuccessAt: null, upstreamStatus: "unknown" },
    });

    const metrics = await fetch(`${base}/api/metrics`);
    const metricsBody = (await metrics.json()) as Record<string, unknown>;
    expect(Object.keys(metricsBody)).toEqual([
      "uptimeSeconds",
      "counters",
      "batchDurationSeconds",
      "pickDurationSeconds",
    ]);

    const next = await fetch(`${base}/api/sauce/next?mode=popular`);
    expect(next.status).toBe(200);
    await expect(next.json()).resolves.toMatchObject({ id: 101, pageCount: 2 });
    expect(client.modes).toEqual(["popular"]);

    const batch = await fetch(`${base}/api/sauce/batch?n=2`);
    await expect(batch.json()).resolves.toMatchObject({ errors: 0 });
    const pages = await fetch(`${base}/api/sauce/101/pages`);
    await expect(pages.json()).resolves.toMatchObject({ id: 101, count: 2 });
  });

  it("422 validation, API 404, method handling, request ID propagation", async () => {
    await start();
    const invalid = await fetch(`${base}/api/sauce/next?mode=nope`, {
      headers: { "X-Request-ID": "leo-test-123" },
    });
    expect(invalid.status).toBe(422);
    expect(invalid.headers.get("x-request-id")).toBe("leo-test-123");
    await expect(invalid.json()).resolves.toMatchObject({
      detail: [{ type: "enum", loc: ["query", "mode"] }],
    });

    expect((await fetch(`${base}/api/sauce/batch?n=0`)).status).toBe(422);
    expect((await fetch(`${base}/api/sauce/abc/pages`)).status).toBe(422);
    const missing = await fetch(`${base}/api/nope`, { method: "POST" });
    expect(missing.status).toBe(404);
    await expect(missing.json()).resolves.toEqual({ detail: "Not found." });
    expect((await fetch(`${base}/api/health`, { method: "POST" })).status).toBe(404);
    const head = await fetch(`${base}/api/health`, { method: "HEAD" });
    expect(head.status).toBe(404);
    expect(await head.text()).toBe("");
  });

  it("CORS actual and preflight behaviour", async () => {
    await start();
    const actual = await fetch(`${base}/api/health`, {
      headers: { Origin: "http://localhost:5173" },
    });
    expect(actual.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
    expect(actual.headers.get("access-control-expose-headers")).toBe("Retry-After");

    const preflight = await fetch(`${base}/api/health`, {
      method: "OPTIONS",
      headers: {
        Origin: "http://localhost:5173",
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "x-test",
      },
    });
    expect(preflight.status).toBe(200);
    expect(await preflight.text()).toBe("OK");
    expect(preflight.headers.get("access-control-allow-methods")).toBe(
      "GET, POST, DELETE",
    );
    // Feed sessions need POST (create) + DELETE cross-origin too.
    for (const method of ["POST", "DELETE"]) {
      const feedPreflight = await fetch(`${base}/api/feed`, {
        method: "OPTIONS",
        headers: {
          Origin: "http://localhost:5173",
          "Access-Control-Request-Method": method,
        },
      });
      expect(feedPreflight.status, method).toBe(200);
    }
    expect(preflight.headers.get("access-control-allow-headers")).toBe("x-test");

    const disallowed = await fetch(`${base}/api/health`, {
      method: "OPTIONS",
      headers: {
        Origin: "https://evil.example",
        "Access-Control-Request-Method": "GET",
      },
    });
    expect(disallowed.status).toBe(400);
    expect(await disallowed.text()).toBe("Disallowed CORS origin");
  });
});

describe("static contract", () => {
  it("serves index/assets, range, conditional, traversal, unknown 404", async () => {
    const dist = mkdtempSync(path.join(tmpdir(), "sauce-dist-"));
    mkdirSync(path.join(dist, "assets"));
    writeFileSync(path.join(dist, "index.html"), "<h1>Sauce</h1>");
    writeFileSync(path.join(dist, "assets", "app-abc.js"), "x".repeat(1000));
    writeFileSync(path.join(dist, "loading-girl-v1.mp4"), Buffer.alloc(1000, 7));
    await start(new FakeClient(), dist);

    const index = await fetch(`${base}/`);
    expect(index.status).toBe(200);
    expect(index.headers.get("cache-control")).toBe("no-cache");
    expect(await index.text()).toContain("Sauce");

    const asset = await fetch(`${base}/assets/app-abc.js`);
    expect(asset.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    const etag = asset.headers.get("etag");
    expect(etag).toBeTruthy();
    const conditional = await fetch(`${base}/assets/app-abc.js`, {
      headers: { "If-None-Match": etag! },
    });
    expect(conditional.status).toBe(304);

    const range = await fetch(`${base}/loading-girl-v1.mp4`, {
      headers: { Range: "bytes=0-99" },
    });
    expect(range.status).toBe(206);
    expect(range.headers.get("content-range")).toBe("bytes 0-99/1000");
    expect((await range.arrayBuffer()).byteLength).toBe(100);
    expect(range.headers.get("cache-control")).toBeNull();

    const badRange = await fetch(`${base}/loading-girl-v1.mp4`, {
      headers: { Range: "bytes=9999-" },
    });
    expect(badRange.status).toBe(416);
    expect(badRange.headers.get("content-range")).toBe("bytes */1000");

    const unknown = await fetch(`${base}/nope`);
    expect(unknown.status).toBe(404);
    await expect(unknown.json()).resolves.toEqual({ detail: "Not Found" });
    expect((await fetch(`${base}/../package.json`)).status).toBe(404);
    const post = await fetch(`${base}/nope`, { method: "POST" });
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET, HEAD");
  });
});

describe("CLI", () => {
  it("prints and opens with injected opener only", async () => {
    const client = new FakeClient();
    client.queue = [summary(101)];
    const lines: string[] = [];
    const opened: string[] = [];
    await openGallery(
      client,
      { open: (url) => { opened.push(url); } },
      (line) => lines.push(line),
    );
    expect(lines).toEqual([
      "Here is your random English sauce:",
      "Gallery ID: 101",
      "Title: Gallery 101",
      "https://nhentai.net/g/101/",
    ]);
    expect(opened).toEqual(["https://nhentai.net/g/101/"]);
  });
});

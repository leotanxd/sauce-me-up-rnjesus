import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApp, type SauceApp } from "../../src/server/app.js";
import {
  cacheControlFor,
  IMMUTABLE_CACHE,
  REVALIDATE_CACHE,
} from "../../src/server/http/cache-headers.js";
import {
  getRequestId,
  runWithRequestId,
  silentLogger,
  usableRequestId,
} from "../../src/server/http/request-context.js";
import { FakeClient } from "./helpers.js";

let app: SauceApp | null = null;
let base = "";

async function start() {
  const dist = mkdtempSync(path.join(tmpdir(), "sauce-mw-"));
  mkdirSync(path.join(dist, "assets"));
  writeFileSync(path.join(dist, "index.html"), "<h1>x</h1>");
  writeFileSync(path.join(dist, "assets", "app.js"), "x".repeat(100));
  app = createApp({
    client: new FakeClient(),
    frontendDist: dist,
    warmUp: false,
    logger: silentLogger,
  });
  await new Promise<void>((resolve) => app!.server.listen(0, "127.0.0.1", resolve));
  const address = app.server.address();
  if (!address || typeof address === "string") throw new Error("no address");
  base = `http://127.0.0.1:${address.port}`;
}

afterEach(async () => {
  await app?.close();
  app = null;
});

describe("cache headers middleware policy", () => {
  it("assets get immutable cache control", async () => {
    await start();
    const res = await fetch(`${base}/assets/app.js`);
    expect(res.headers.get("cache-control")).toBe(IMMUTABLE_CACHE);
    expect(cacheControlFor("/assets/app.js", 200)).toBe(IMMUTABLE_CACHE);
  });

  it("spa shell revalidates", async () => {
    await start();
    const res = await fetch(`${base}/`);
    expect(res.headers.get("cache-control")).toBe(REVALIDATE_CACHE);
  });

  it("api paths are never stamped", async () => {
    await start();
    const res = await fetch(`${base}/api/health`);
    expect(res.headers.get("cache-control")).toBeNull();
    expect(cacheControlFor("/api/health", 200)).toBeNull();
  });

  it("non-200 gets no cache header", async () => {
    await start();
    const range = await fetch(`${base}/assets/app.js`, {
      headers: { Range: "bytes=0-9" },
    });
    expect(range.status).toBe(206);
    expect(range.headers.get("cache-control")).toBeNull();
    const missing = await fetch(`${base}/nope`);
    expect(missing.headers.get("cache-control")).toBeNull();
    expect(cacheControlFor("/assets/app.js", 304)).toBeNull();
    expect(cacheControlFor("/", 404)).toBeNull();
  });

  it("existing cache control is replaced not duplicated", async () => {
    await start();
    // The handler sets exactly one Cache-Control value; a conditional
    // 304 must not accumulate the 200 policy header.
    const first = await fetch(`${base}/assets/app.js`);
    const etag = first.headers.get("etag")!;
    const conditional = await fetch(`${base}/assets/app.js`, {
      headers: { "If-None-Match": etag },
    });
    expect(conditional.status).toBe(304);
    expect(conditional.headers.get("cache-control")).toBeNull();
  });
});

describe("request id middleware", () => {
  it("request id minted and echoed when absent or unusable", async () => {
    await start();
    const minted = await fetch(`${base}/api/health`);
    expect(minted.headers.get("x-request-id")).toMatch(/^[0-9a-f]{32}$/);
    const unusable = await fetch(`${base}/api/health`, {
      headers: { "X-Request-ID": "x".repeat(200) },
    });
    expect(unusable.headers.get("x-request-id")).toMatch(/^[0-9a-f]{32}$/);
  });

  it("request id propagated from the caller when usable", async () => {
    await start();
    const res = await fetch(`${base}/api/health`, {
      headers: { "X-Request-ID": "leo-test-123" },
    });
    expect(res.headers.get("x-request-id")).toBe("leo-test-123");
    expect(usableRequestId("leo-test-123")).toBe(true);
    expect(usableRequestId("")).toBe(false);
    expect(usableRequestId("bad\nid")).toBe(false);
  });

  it("log lines carry the response request id via async context", async () => {
    await runWithRequestId("req-abc", async () => {
      expect(getRequestId()).toBe("req-abc");
      await Promise.resolve();
      expect(getRequestId()).toBe("req-abc");
    });
    expect(getRequestId()).toBeUndefined();
  });
});

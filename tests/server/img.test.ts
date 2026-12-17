import type { IncomingMessage, ServerResponse } from "node:http";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearRegisteredImageHosts,
  createImageHandler,
  ImageVariantCache,
  mintVariantUrls,
  parseImagePath,
  registerImageHosts,
  signVariant,
  validateSourceUrl,
  verifyVariantSignature,
  type ImageHandlerDeps,
  type ImageRequestParams,
} from "../../src/server/img/index.js";

const SECRET = "test-secret";
const SOURCE = "https://t1.nhentai.net/galleries/9101/thumb.jpg";

afterEach(() => {
  clearRegisteredImageHosts();
  vi.unstubAllEnvs();
});

/** Deterministic noisy 800x1200 JPEG fixture (poster-like). */
async function fixtureJpeg(): Promise<Buffer> {
  const width = 800;
  const height = 1200;
  const raw = Buffer.alloc(width * height * 3);
  let state = 42;
  for (let i = 0; i < raw.length; i += 1) {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    raw[i] = (state >> 8) & 0xff;
  }
  return sharp(raw, { raw: { width, height, channels: 3 } })
    .jpeg({ quality: 85 })
    .toBuffer();
}

interface FakeResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

async function callHandler(
  deps: ImageHandlerDeps,
  params: ImageRequestParams,
  init: { method?: string; headers?: Record<string, string> } = {},
): Promise<FakeResponse> {
  const handler = createImageHandler({ secret: SECRET, ...deps });
  return invoke(handler, params, init);
}

function invoke(
  handler: ReturnType<typeof createImageHandler>,
  params: ImageRequestParams,
  init: { method?: string; headers?: Record<string, string> } = {},
): Promise<FakeResponse> {
  return new Promise((resolve) => {
    const result: FakeResponse = { status: 0, headers: {}, body: Buffer.alloc(0) };
    const req = {
      method: init.method ?? "GET",
      headers: init.headers ?? {},
    } as unknown as IncomingMessage;
    const res = {
      writeHead(status: number, headers: Record<string, string>) {
        result.status = status;
        result.headers = headers;
        return this;
      },
      end(body?: Buffer) {
        result.body = body ?? Buffer.alloc(0);
        resolve(result);
      },
    } as unknown as ServerResponse;
    void handler(req, res, params);
  });
}

function paramsFor(url: string, variant: "blur" | "card" = "blur") {
  const minted = mintVariantUrls(url, { secret: SECRET });
  const path = variant === "blur" ? minted.blurUrl : minted.cardUrl;
  if (!path) throw new Error(`mint failed for ${url}`);
  const params = parseImagePath(path);
  if (!params) throw new Error(`parse failed for ${path}`);
  return params;
}

function imageFetch(body: Buffer, contentType = "image/jpeg") {
  return vi.fn(async () =>
    new Response(new Uint8Array(body), {
      status: 200,
      headers: { "content-type": contentType },
    }),
  );
}

describe("mintVariantUrls + signatures", () => {
  it("mints signed blur/card URLs in the contracted path format", () => {
    const urls = mintVariantUrls(SOURCE, { secret: SECRET });
    const encoded = Buffer.from(SOURCE, "utf8").toString("base64url");
    expect(urls.blurUrl).toBe(
      `/api/img/blur/${signVariant("blur", SOURCE, SECRET)}/${encoded}`,
    );
    expect(urls.cardUrl).toBe(
      `/api/img/card/${signVariant("card", SOURCE, SECRET)}/${encoded}`,
    );
    expect(parseImagePath(urls.blurUrl ?? "")).toEqual({
      variant: "blur",
      sig: signVariant("blur", SOURCE, SECRET),
      encoded,
    });
    expect(parseImagePath("/api/sauce/next")).toBeNull();
  });

  it("verify accepts minted sigs and rejects tampering / variant swaps", () => {
    const sig = signVariant("blur", SOURCE, SECRET);
    expect(verifyVariantSignature("blur", SOURCE, sig, SECRET)).toBe(true);
    expect(verifyVariantSignature("card", SOURCE, sig, SECRET)).toBe(false);
    expect(
      verifyVariantSignature("blur", `${SOURCE}x`, sig, SECRET),
    ).toBe(false);
    const flipped = `${sig.slice(0, -1)}${sig.endsWith("A") ? "B" : "A"}`;
    expect(verifyVariantSignature("blur", SOURCE, flipped, SECRET)).toBe(false);
    expect(verifyVariantSignature("blur", SOURCE, "short", SECRET)).toBe(false);
    expect(verifyVariantSignature("blur", SOURCE, sig, "other")).toBe(false);
  });

  it("returns {} when disabled or source missing/invalid", () => {
    expect(mintVariantUrls(SOURCE, { enabled: false })).toEqual({});
    vi.stubEnv("IMG_PROXY_ENABLED", "0");
    expect(mintVariantUrls(SOURCE)).toEqual({});
    vi.unstubAllEnvs();
    expect(mintVariantUrls(null)).toEqual({});
    expect(mintVariantUrls(undefined)).toEqual({});
    expect(mintVariantUrls("")).toEqual({});
    expect(mintVariantUrls("not a url")).toEqual({});
  });
});

describe("host allowlist", () => {
  it("accepts nhentai/hanime hosts, rejects lookalikes and SSRF shapes", () => {
    const ok = [
      "https://nhentai.net/galleries/1/thumb.jpg",
      "https://t1.nhentai.net/galleries/1/thumb.jpg",
      "https://i7.nhentai.net/galleries/1/1.jpg",
      "https://hanime.tv/poster.jpg",
      "https://cdn.hanime.tv/poster.jpg",
      "https://images.freeanimehentai.net/poster.jpg",
      "https://cdn.htv-services.com/poster.jpg",
    ];
    for (const url of ok) expect(validateSourceUrl(url), url).not.toBeNull();

    const bad = [
      "http://t1.nhentai.net/thumb.jpg", // HTTPS only
      "https://nhentai.net.evil.com/thumb.jpg",
      "https://evilnhentai.net/thumb.jpg",
      "https://evil.com/thumb.jpg",
      "https://127.0.0.1/thumb.jpg",
      "https://[::1]/thumb.jpg",
      "https://localhost/thumb.jpg",
      "https://user:pass@t1.nhentai.net/thumb.jpg",
      "https://t1.nhentai.net:8443/thumb.jpg",
      "https://10.0.0.5/thumb.jpg",
    ];
    for (const url of bad) expect(validateSourceUrl(url), url).toBeNull();
    for (const url of bad) expect(mintVariantUrls(url)).toEqual({});
  });

  it("extends via opts.allowHosts, env, and registerImageHosts", () => {
    const url = "https://posters.example-cdn.com/p.jpg";
    expect(mintVariantUrls(url)).toEqual({});
    expect(
      mintVariantUrls(url, { allowHosts: ["*.example-cdn.com"] }).blurUrl,
    ).toContain("/api/img/blur/");
    vi.stubEnv("IMG_PROXY_ALLOW_HOSTS", "*.example-cdn.com");
    expect(mintVariantUrls(url).blurUrl).toContain("/api/img/blur/");
    vi.unstubAllEnvs();
    expect(registerImageHosts([url, "https://127.0.0.1/x.jpg"])).toBe(1);
    expect(mintVariantUrls(url).blurUrl).toContain("/api/img/blur/");
  });
});

describe("ImageVariantCache LRU", () => {
  it("evicts least-recently-used entries by bytes; reads refresh recency", () => {
    const cache = new ImageVariantCache({ maxBytes: 100 });
    cache.set("a", Buffer.alloc(40));
    cache.set("b", Buffer.alloc(40));
    expect(cache.get("a")).not.toBeNull(); // a now most-recent
    cache.set("c", Buffer.alloc(40)); // evicts b, not a
    expect(cache.bytes).toBe(80);
    expect(cache.get("b")).toBeNull();
    expect(cache.get("a")).not.toBeNull();
    expect(cache.get("c")).not.toBeNull();
  });

  it("refuses oversize entries and expires by TTL / negative TTL", () => {
    let now = 1_000;
    const cache = new ImageVariantCache({
      maxBytes: 1000,
      maxEntryBytes: 100,
      ttlMs: 5000,
      negativeTtlMs: 60_000,
      now: () => now,
    });
    expect(cache.set("big", Buffer.alloc(101))).toBe(false);
    expect(cache.set("ok", Buffer.alloc(50))).toBe(true);
    cache.setNegative("dead");
    expect(cache.negativeRetryAfterMs("dead")).toBe(60_000);
    now += 5001;
    expect(cache.get("ok")).toBeNull();
    now += 60_000;
    expect(cache.negativeRetryAfterMs("dead")).toBe(0);
  });
});

describe("image handler", () => {
  it("serves blur 32w and card 720w WebP with immutable cache headers", async () => {
    const fixture = await fixtureJpeg();
    const fetchImpl = imageFetch(fixture);
    const handler = createImageHandler({
      secret: SECRET,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    const blur = await invoke(handler, paramsFor(SOURCE, "blur"));
    expect(blur.status).toBe(200);
    expect(blur.headers["Content-Type"]).toBe("image/webp");
    expect(blur.headers["Cache-Control"]).toBe(
      "public, max-age=86400, immutable",
    );
    expect(blur.headers.ETag).toMatch(/^"[0-9a-f]{32}"$/);
    expect(Number(blur.headers["Content-Length"])).toBe(blur.body.length);
    const blurMeta = await sharp(blur.body).metadata();
    expect(blurMeta.format).toBe("webp");
    expect(blurMeta.width).toBe(32);
    expect(blurMeta.height).toBe(48);
    expect(blur.body.length).toBeLessThan(4096);

    const card = await invoke(handler, paramsFor(SOURCE, "card"));
    const cardMeta = await sharp(card.body).metadata();
    expect(cardMeta.format).toBe("webp");
    expect(cardMeta.width).toBe(720);
    expect(cardMeta.height).toBe(1080);

    // Repeat blur request is a cache hit: no extra upstream fetch.
    const again = await invoke(handler, paramsFor(SOURCE, "blur"));
    expect(again.body.equals(blur.body)).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("answers If-None-Match with 304 and HEAD with headers only", async () => {
    const fixture = await fixtureJpeg();
    const handler = createImageHandler({
      secret: SECRET,
      fetchImpl: imageFetch(fixture) as unknown as typeof fetch,
    });
    const first = await invoke(handler, paramsFor(SOURCE));
    const etag = first.headers.ETag;

    const conditional = await invoke(handler, paramsFor(SOURCE), {
      headers: { "if-none-match": `"nope", ${etag}` },
    });
    expect(conditional.status).toBe(304);
    expect(conditional.headers.ETag).toBe(etag);
    expect(conditional.body.length).toBe(0);

    const weak = await invoke(handler, paramsFor(SOURCE), {
      headers: { "if-none-match": `W/${etag}` },
    });
    expect(weak.status).toBe(304);

    const head = await invoke(handler, paramsFor(SOURCE), { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(Number(head.headers["Content-Length"])).toBe(first.body.length);
    expect(head.body.length).toBe(0);
  });

  it("404s bad signature, unknown variant, non-allowlisted source, disabled", async () => {
    const fetchImpl = imageFetch(await fixtureJpeg());
    const deps = { fetchImpl: fetchImpl as unknown as typeof fetch };
    const good = paramsFor(SOURCE);
    expect(
      (await callHandler(deps, { ...good, sig: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" }))
        .status,
    ).toBe(404);
    expect(
      (await callHandler(deps, { ...good, variant: "full" })).status,
    ).toBe(404);
    // Correctly signed but host not allowlisted: still 404, no fetch.
    const evil = "https://evil.com/x.jpg";
    const evilParams = {
      variant: "blur",
      sig: signVariant("blur", evil, SECRET),
      encoded: Buffer.from(evil).toString("base64url"),
    };
    expect((await callHandler(deps, evilParams)).status).toBe(404);
    expect(
      (await callHandler({ ...deps, enabled: false }, good)).status,
    ).toBe(404);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("single-flights concurrent requests for the same variant", async () => {
    const fixture = await fixtureJpeg();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetchImpl = vi.fn(async () => {
      await gate;
      return new Response(new Uint8Array(fixture), {
        status: 200,
        headers: { "content-type": "image/jpeg" },
      });
    });
    const handler = createImageHandler({
      secret: SECRET,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const pending = Array.from({ length: 5 }, () =>
      invoke(handler, paramsFor(SOURCE)),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    const results = await Promise.all(pending);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    for (const result of results) {
      expect(result.status).toBe(200);
      expect(result.body.equals(results[0].body)).toBe(true);
    }
  });

  it("negative-caches upstream failures for 60s", async () => {
    let now = 0;
    const cache = new ImageVariantCache({
      maxBytes: 1024 * 1024,
      now: () => now,
    });
    const fetchImpl = vi.fn(async () => new Response("nope", { status: 500 }));
    const handler = createImageHandler({
      secret: SECRET,
      cache,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const first = await invoke(handler, paramsFor(SOURCE));
    expect(first.status).toBe(502);
    const second = await invoke(handler, paramsFor(SOURCE));
    expect(second.status).toBe(502);
    expect(second.headers["Retry-After"]).toBe("60");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    now += 61_000;
    await invoke(handler, paramsFor(SOURCE));
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("rejects redirect to non-allowlisted host, non-image, oversize", async () => {
    const fixture = await fixtureJpeg();
    const redirectEvil = vi.fn(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://evil.com/x.jpg" },
        }),
    );
    expect(
      (
        await callHandler(
          { fetchImpl: redirectEvil as unknown as typeof fetch },
          paramsFor(SOURCE),
        )
      ).status,
    ).toBe(502);

    const redirectOk = vi.fn(async (url: string) =>
      url.includes("t2.nhentai.net")
        ? new Response(new Uint8Array(fixture), {
            status: 200,
            headers: { "content-type": "image/jpeg" },
          })
        : new Response(null, {
            status: 302,
            headers: { location: "https://t2.nhentai.net/galleries/9101/thumb.jpg" },
          }),
    );
    expect(
      (
        await callHandler(
          { fetchImpl: redirectOk as unknown as typeof fetch },
          paramsFor(SOURCE),
        )
      ).status,
    ).toBe(200);

    const html = imageFetch(Buffer.from("<html>"), "text/html");
    expect(
      (
        await callHandler(
          { fetchImpl: html as unknown as typeof fetch },
          paramsFor(SOURCE),
        )
      ).status,
    ).toBe(502);

    const big = imageFetch(fixture);
    expect(
      (
        await callHandler(
          {
            fetchImpl: big as unknown as typeof fetch,
            maxSourceBytes: 1024,
          },
          paramsFor(SOURCE),
        )
      ).status,
    ).toBe(502);
  });

  it("503 + Retry-After when the transform semaphore is saturated", async () => {
    const fixture = await fixtureJpeg();
    let release!: (body: Buffer) => void;
    const gate = new Promise<Buffer>((resolve) => {
      release = resolve;
    });
    const handler = createImageHandler({
      secret: SECRET,
      fetchImpl: imageFetch(fixture) as unknown as typeof fetch,
      transformConcurrency: 1,
      transformQueueMax: 0,
      transform: () => gate,
    });
    const first = invoke(handler, paramsFor(SOURCE, "blur"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = await invoke(
      handler,
      paramsFor("https://t1.nhentai.net/galleries/9102/thumb.jpg", "blur"),
    );
    expect(second.status).toBe(503);
    expect(second.headers["Retry-After"]).toBeDefined();
    release(Buffer.from("webp-bytes"));
    expect((await first).status).toBe(200);
  });
});

import { describe, expect, it } from "vitest";
import { silentLogger } from "../../src/server/http/request-context.js";
import { MediaUrlBuilder, pickServer } from "../../src/server/upstream/cdn.js";
import {
  ResourceNotFoundError,
  UpstreamBlocked,
  UpstreamTransientError,
} from "../../src/server/upstream/errors.js";
import {
  JsonHttpClient,
  type TransportResponse,
  type UpstreamTransport,
} from "../../src/server/upstream/http-client.js";
import { SearchPool } from "../../src/server/upstream/pools.js";
import { FakeClock } from "./helpers.js";

function response(statusCode: number, payload: unknown, headers = {}): TransportResponse {
  return {
    statusCode,
    headers,
    content: typeof payload === "string" ? payload : JSON.stringify(payload),
  };
}

class QueueTransport implements UpstreamTransport {
  calls: Array<{ url: string; headers: Record<string, string> }> = [];
  constructor(private queue: Array<TransportResponse | Error>) {}
  async get(url: string, headers: Record<string, string>): Promise<TransportResponse> {
    this.calls.push({ url, headers });
    const next = this.queue.shift();
    if (!next) throw new Error("empty transport queue");
    if (next instanceof Error) throw next;
    return next;
  }
}

function makeHttp(queue: Array<TransportResponse | Error>, options = {}) {
  const clock = new FakeClock();
  const sleeps: number[] = [];
  const transport = new QueueTransport(queue);
  const http = new JsonHttpClient({
    transport,
    clock: clock.clock,
    wallClock: () => 1_700_000_000,
    sleep: async (seconds) => {
      sleeps.push(seconds);
      clock.advance(seconds);
    },
    random: () => 0,
    budgetRatePerMinute: null,
    logger: silentLogger,
    ...options,
  });
  return { http, transport, clock, sleeps };
}

describe("JsonHttpClient parity", () => {
  it("sends descriptive UA and records success", async () => {
    const { http, transport } = makeHttp([response(200, { ok: true })]);
    await expect(http.getJson("https://nhentai.net/api/v2/search")).resolves.toEqual({ ok: true });
    expect(transport.calls[0].headers["User-Agent"]).toBe(
      "SauceMeUpRNJesus/1.0 (https://github.com/leotanxd/sauce-me-up-rnjesus)",
    );
    expect(http.lastSuccessAt).toBe(1_700_000_000);
  });

  it("maps 404/401/malformed JSON without retry", async () => {
    await expect(makeHttp([response(404, {})]).http.getJson("https://x/api/v2/galleries/1")).rejects.toBeInstanceOf(ResourceNotFoundError);
    await expect(makeHttp([response(401, {})]).http.getJson("https://x")).rejects.toThrow(/authentication/);
    await expect(makeHttp([response(200, "not json")]).http.getJson("https://x")).rejects.toThrow(/could not be understood/);
  });

  it("403 enters 60s cooldown and later calls fail fast", async () => {
    const { http, transport } = makeHttp([response(403, {})]);
    await expect(http.getJson("https://x")).rejects.toMatchObject({ retryAfter: 60 });
    await expect(http.getJson("https://x")).rejects.toBeInstanceOf(UpstreamBlocked);
    expect(transport.calls).toHaveLength(1);
    expect(http.cooldownUntil()).toBe(1_700_000_060);
  });

  it("429 is not retried and cooldown has 30s floor / 300s cap", async () => {
    const floor = makeHttp([response(429, {}, { "Retry-After": "1" })]);
    await expect(floor.http.getJson("https://x")).rejects.toMatchObject({ retryAfter: 30 });
    expect(floor.transport.calls).toHaveLength(1);
    const cap = makeHttp([response(429, {}, { "Retry-After": "9999" })]);
    await expect(cap.http.getJson("https://x")).rejects.toMatchObject({ retryAfter: 300 });
  });

  it("retries 5xx/network with backoff, then classifies exhaustion", async () => {
    const recovered = makeHttp([response(503, {}), response(200, { ok: 1 })]);
    await expect(recovered.http.getJson("https://x")).resolves.toEqual({ ok: 1 });
    expect(recovered.sleeps).toEqual([2]);

    const five = makeHttp([response(503, {}), response(503, {}), response(503, {})]);
    await expect(five.http.getJson("https://x")).rejects.toMatchObject({ kind: "http_5xx" });
    expect(five.sleeps).toEqual([2, 4]);

    const network = makeHttp([new Error("down"), new Error("down"), new Error("down")]);
    await expect(network.http.getJson("https://x")).rejects.toBeInstanceOf(UpstreamTransientError);
  });

  it("token bucket waits, and blocks when wait exceeds deadline", async () => {
    const waiting = makeHttp([response(200, { a: 1 }), response(200, { b: 2 })], {
      budgetRatePerMinute: 60,
      budgetBurst: 1,
    });
    await waiting.http.getJson("https://x");
    await waiting.http.getJson("https://x");
    expect(waiting.sleeps).toEqual([1]);

    const blocked = makeHttp([response(200, { a: 1 })], {
      budgetRatePerMinute: 60,
      budgetBurst: 1,
    });
    await blocked.http.getJson("https://x");
    await expect(blocked.http.getJson("https://x", blocked.clock.now + 0.5)).rejects.toBeInstanceOf(UpstreamBlocked);
  });
});

describe("CDN builder", () => {
  it("hash-picks stably and prefers thumb servers for thumbnails", async () => {
    expect(pickServer(["https://a", "https://b"], "galleries/1/1.jpg")).toBe(
      pickServer(["https://a", "https://b"], "galleries/1/1.jpg"),
    );
    let calls = 0;
    const builder = new MediaUrlBuilder({
      async getJson() {
        calls += 1;
        return { image_servers: ["https://img/"], thumb_servers: ["https://thumb"] };
      },
    });
    await expect(builder.urlFor("/galleries/1/thumb.jpg")).resolves.toBe("https://thumb/galleries/1/thumb.jpg");
    await expect(builder.urlFor("galleries/1/1.jpg")).resolves.toBe("https://img/galleries/1/1.jpg");
    expect(calls).toBe(1);
  });

  it("serves stale config on refresh failure", async () => {
    const clock = new FakeClock();
    let fail = false;
    const builder = new MediaUrlBuilder(
      {
        async getJson() {
          if (fail) throw new Error("cdn down");
          return { image_servers: ["https://img"], thumb_servers: [] };
        },
      },
      { configTtlSeconds: 10, clock: clock.clock },
    );
    await expect(builder.urlFor("g/1.jpg")).resolves.toContain("https://img");
    clock.advance(11);
    fail = true;
    await expect(builder.urlFor("g/1.jpg")).resolves.toContain("https://img");
  });
});

describe("SearchPool", () => {
  function searchPayload(ids: number[], numPages = 1) {
    return {
      num_pages: numPages,
      result: ids.map((id) => ({ id, english_title: `G${id}`, thumbnail: `g/${id}/thumb.jpg` })),
    };
  }

  it("cold start discards page 1 when multiple pages exist", async () => {
    const urls: string[] = [];
    const pool = new SearchPool(
      {
        async getJson(url: string) {
          urls.push(url);
          return url.includes("page=1") && urls.length === 1
            ? searchPayload([1], 3)
            : searchPayload([2, 3], 3);
        },
      },
      { lowWaterMark: 0, random: () => 0, logger: silentLogger },
    );
    const item = await pool.next("random");
    expect([2, 3]).toContain(item.id);
    expect(urls).toHaveLength(2);
  });

  it("popular mode uses popular-week sort and separate pool", async () => {
    const urls: string[] = [];
    const pool = new SearchPool(
      {
        async getJson(url: string) {
          urls.push(url);
          return searchPayload([10]);
        },
      },
      { lowWaterMark: 0, logger: silentLogger },
    );
    await pool.next("popular");
    expect(urls[0]).toContain("sort=popular-week");
  });

  it("empty results fail like Python", async () => {
    const pool = new SearchPool(
      { async getJson() { return { num_pages: 1, result: [] }; } },
      { lowWaterMark: 0, logger: silentLogger },
    );
    await expect(pool.next()).rejects.toThrow(/No English-language galleries/);
  });
});

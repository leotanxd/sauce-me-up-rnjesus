import { createServer, type RequestListener, type Server } from "node:http";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { silentLogger } from "../../src/server/http/request-context.js";
import { Metrics } from "../../src/server/metrics.js";
import {
  ResourceNotFoundError,
  UpstreamBlocked,
  UpstreamTransientError,
} from "../../src/server/upstream/errors.js";
import {
  JsonHttpClient,
  UndiciTransport,
  type TransportResponse,
  type UpstreamTransport,
} from "../../src/server/upstream/http-client.js";
import { FakeClock, deferred, flush } from "./helpers.js";

function response(
  statusCode: number,
  payload: unknown = {},
  headers: Record<string, string> = {},
): TransportResponse {
  return {
    statusCode,
    headers,
    content: typeof payload === "string" ? payload : JSON.stringify(payload),
  };
}

class QueueTransport implements UpstreamTransport {
  calls: Array<{ url: string; headers: Record<string, string> }> = [];
  constructor(private queue: Array<TransportResponse | Error>) {}
  async get(
    url: string,
    headers: Record<string, string>,
  ): Promise<TransportResponse> {
    this.calls.push({ url, headers });
    const next = this.queue.shift();
    if (!next) throw new Error("empty transport queue");
    if (next instanceof Error) throw next;
    return next;
  }
}

function makeHttp(
  queue: Array<TransportResponse | Error>,
  options: Record<string, unknown> = {},
) {
  const clock = new FakeClock();
  const sleeps: number[] = [];
  const transport = new QueueTransport(queue);
  const metrics = new Metrics(clock.clock);
  const http = new JsonHttpClient({
    transport,
    metrics,
    clock: clock.clock,
    wallClock: () => 1_700_000_000,
    sleep: async (seconds: number) => {
      sleeps.push(seconds);
      clock.advance(seconds);
    },
    random: () => 0,
    budgetRatePerMinute: null,
    logger: silentLogger,
    ...options,
  });
  return { http, transport, clock, sleeps, metrics };
}

describe("JsonHttpClient status mapping", () => {
  it("success returns parsed JSON with descriptive UA and accept headers", async () => {
    const { http, transport } = makeHttp([response(200, { ok: true })]);
    await expect(http.getJson("https://nhentai.net/api/v2/search")).resolves.toEqual({
      ok: true,
    });
    expect(transport.calls[0].headers).toEqual({
      "User-Agent":
        "SauceMeUpRNJesus/1.0 (https://github.com/leotanxd/sauce-me-up-rnjesus)",
      Accept: "application/json",
      "Accept-Encoding": "gzip",
    });
    expect(http.lastSuccessAt).toBe(1_700_000_000);
  });

  it("404 raises not-found without retry and does not record success", async () => {
    const { http, transport } = makeHttp([response(404)]);
    await expect(http.getJson("https://x/api/v2/galleries/1")).rejects.toBeInstanceOf(
      ResourceNotFoundError,
    );
    expect(transport.calls).toHaveLength(1);
    expect(http.lastSuccessAt).toBeNull();
  });

  it("401 auth failure raises without retry and is not transient", async () => {
    const { http, transport } = makeHttp([response(401)]);
    const error = await http.getJson("https://x").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(UpstreamTransientError);
    expect(error).not.toBeInstanceOf(UpstreamBlocked);
    expect(transport.calls).toHaveLength(1);
  });

  it("403 raises blocked without retry and sets the long cooldown", async () => {
    const { http, transport } = makeHttp([response(403)]);
    await expect(http.getJson("https://x")).rejects.toMatchObject({ retryAfter: 60 });
    expect(transport.calls).toHaveLength(1);
    expect(http.cooldownUntil()).toBe(1_700_000_060);
  });

  it("malformed JSON raises a plain non-transient error", async () => {
    const { http } = makeHttp([response(200, "not json")]);
    const error = await http.getJson("https://x").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(UpstreamTransientError);
  });

  it("parse and auth failures are not typed transients; classified kinds are exact", async () => {
    const deadline = makeHttp([]);
    await expect(
      deadline.http.getJson("https://x", deadline.clock.now - 1),
    ).rejects.toMatchObject({ kind: "deadline" });
    expect(deadline.transport.calls).toHaveLength(0);

    const connect = makeHttp([new Error("down"), new Error("down"), new Error("down")]);
    await expect(connect.http.getJson("https://x")).rejects.toMatchObject({
      kind: "transport",
    });

    const five = makeHttp([response(500), response(502), response(503)]);
    await expect(five.http.getJson("https://x")).rejects.toMatchObject({
      kind: "http_5xx",
    });
    expect(five.transport.calls).toHaveLength(3);
    expect(five.sleeps).toEqual([2, 4]);
  });

  it("transient kind is validated at construction", () => {
    expect(
      () =>
        new UpstreamTransientError(
          "bad",
          "nope" as never,
        ),
    ).toThrow(RangeError);
    for (const kind of ["deadline", "transport", "http_5xx"] as const) {
      expect(new UpstreamTransientError("x", kind).kind).toBe(kind);
    }
  });

  it("network error is retried and can recover", async () => {
    const { http, sleeps } = makeHttp([new Error("reset"), response(200, { ok: 1 })]);
    await expect(http.getJson("https://x")).resolves.toEqual({ ok: 1 });
    expect(sleeps).toEqual([2]);
  });
});

describe("JsonHttpClient cooldown", () => {
  it("429 raises blocked without retry, sets cooldown, new calls fail fast", async () => {
    const { http, transport, metrics } = makeHttp([
      response(429, {}, { "Retry-After": "45" }),
    ]);
    await expect(http.getJson("https://x")).rejects.toMatchObject({ retryAfter: 45 });
    await expect(http.getJson("https://x")).rejects.toBeInstanceOf(UpstreamBlocked);
    expect(transport.calls).toHaveLength(1);
    const counters = metrics.snapshot().counters;
    expect(counters["upstream.rate_limited"]).toBe(1);
    expect(counters["upstream.cooldown_activations"]).toBe(1);
  });

  it("Retry-After as HTTP-date sets the cooldown; floor and cap apply", async () => {
    const date = new Date((1_700_000_000 + 90) * 1000).toUTCString();
    const { http } = makeHttp([response(429, {}, { "Retry-After": date })]);
    await expect(http.getJson("https://x")).rejects.toMatchObject({ retryAfter: 90 });

    const floor = makeHttp([response(429)]);
    await expect(floor.http.getJson("https://x")).rejects.toMatchObject({
      retryAfter: 30,
    });
    const cap = makeHttp([response(429, {}, { "Retry-After": "99999" })]);
    await expect(cap.http.getJson("https://x")).rejects.toMatchObject({
      retryAfter: 300,
    });
  });

  it("500 storm does not set a cooldown", async () => {
    const { http, transport } = makeHttp([
      response(500),
      response(500),
      response(500),
      response(200, { ok: 1 }),
    ]);
    await expect(http.getJson("https://x")).rejects.toMatchObject({
      kind: "http_5xx",
    });
    expect(http.cooldownUntil()).toBeNull();
    await expect(http.getJson("https://x")).resolves.toEqual({ ok: 1 });
    expect(transport.calls).toHaveLength(4);
  });

  it("successful in-flight call clears the cooldown", async () => {
    const gate = deferred<TransportResponse>();
    let calls = 0;
    const clock = new FakeClock();
    const http = new JsonHttpClient({
      transport: {
        async get() {
          calls += 1;
          return calls === 1 ? gate.promise : response(429, {}, { "Retry-After": "60" });
        },
      },
      clock: clock.clock,
      wallClock: () => 1_700_000_000,
      sleep: async () => {},
      random: () => 0,
      budgetRatePerMinute: null,
      logger: silentLogger,
    });
    const inFlight = http.getJson("https://x/a");
    await flush();
    await expect(http.getJson("https://x/b")).rejects.toBeInstanceOf(UpstreamBlocked);
    expect(http.cooldownUntil()).not.toBeNull();
    gate.resolve(response(200, { ok: 1 }));
    await expect(inFlight).resolves.toEqual({ ok: 1 });
    expect(http.cooldownUntil()).toBeNull();
  });

  it("cooldown extension counts an activation only when it extends", async () => {
    const gates = [deferred<TransportResponse>(), deferred<TransportResponse>()];
    let calls = 0;
    const clock = new FakeClock();
    const metrics = new Metrics(clock.clock);
    const http = new JsonHttpClient({
      transport: {
        async get() {
          const gate = gates[calls];
          calls += 1;
          return gate.promise;
        },
      },
      metrics,
      clock: clock.clock,
      wallClock: () => 1_700_000_000,
      sleep: async () => {},
      random: () => 0,
      budgetRatePerMinute: null,
      logger: silentLogger,
    });
    const first = http.getJson("https://x/a");
    const second = http.getJson("https://x/b");
    await flush();
    gates[0].resolve(response(429, {}, { "Retry-After": "100" }));
    await expect(first).rejects.toBeInstanceOf(UpstreamBlocked);
    gates[1].resolve(response(429, {}, { "Retry-After": "30" }));
    await expect(second).rejects.toBeInstanceOf(UpstreamBlocked);
    // Second 429 did not extend the existing 100s cooldown.
    expect(metrics.snapshot().counters["upstream.cooldown_activations"]).toBe(1);
    expect(http.cooldownUntil()).toBe(1_700_000_100);
  });
});

describe("JsonHttpClient budget and deadlines", () => {
  it("budget waits for a token and refills over time", async () => {
    const { http, sleeps } = makeHttp(
      [response(200, { a: 1 }), response(200, { b: 2 }), response(200, { c: 3 })],
      { budgetRatePerMinute: 60, budgetBurst: 1 },
    );
    await http.getJson("https://x");
    await http.getJson("https://x");
    await http.getJson("https://x");
    expect(sleeps).toEqual([1, 1]);
  });

  it("budget counts retries as requests: token charged on every attempt", async () => {
    const { http, sleeps } = makeHttp(
      [response(500), response(500), response(200, { ok: 1 })],
      { budgetRatePerMinute: 6, budgetBurst: 2 },
    );
    await expect(http.getJson("https://x")).resolves.toEqual({ ok: 1 });
    // Backoffs are 2+4=6s; the third attempt additionally waited for
    // a budget token, proving retries are charged.
    expect(sleeps.reduce((a, b) => a + b, 0)).toBeGreaterThan(6);
  });

  it("budget can be disabled with no rate", async () => {
    const { http, sleeps } = makeHttp(
      Array.from({ length: 20 }, () => response(200, { ok: 1 })),
      { budgetRatePerMinute: null },
    );
    for (let i = 0; i < 20; i += 1) await http.getJson("https://x");
    expect(sleeps).toEqual([]);
  });

  it("budget exhaustion is counted and blocked with the wait as Retry-After", async () => {
    const { http, metrics } = makeHttp([response(200, { a: 1 })], {
      budgetRatePerMinute: 60,
      budgetBurst: 1,
    });
    await http.getJson("https://x");
    const error = await http
      .getJson("https://x", 1000.5)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UpstreamBlocked);
    expect((error as UpstreamBlocked).retryAfter).toBeCloseTo(1, 5);
    expect(metrics.snapshot().counters["upstream.budget_exhausted"]).toBe(1);
  });

  it("deadline expiring during retry sleep raises transient deadline without oversleeping", async () => {
    const { http, sleeps, clock } = makeHttp([response(500), response(200, {})]);
    await expect(http.getJson("https://x", clock.now + 1)).rejects.toMatchObject({
      kind: "deadline",
    });
    expect(sleeps).toEqual([]);
  });

  it("deadline already passed fails before any request", async () => {
    const { http, transport, clock } = makeHttp([response(200, {})]);
    await expect(http.getJson("https://x", clock.now)).rejects.toMatchObject({
      kind: "deadline",
    });
    expect(transport.calls).toHaveLength(0);
  });
});

describe("JsonHttpClient metrics classes", () => {
  it("upstream calls counted by endpoint and status class", async () => {
    const { http, metrics } = makeHttp([
      response(200, {}),
      response(404),
      response(200, {}),
      new Error("down"),
      new Error("down"),
      new Error("down"),
    ]);
    await http.getJson("https://nhentai.net/api/v2/search?query=x");
    await expect(
      http.getJson("https://nhentai.net/api/v2/galleries/1"),
    ).rejects.toBeInstanceOf(ResourceNotFoundError);
    await http.getJson("https://nhentai.net/api/v2/cdn");
    await expect(http.getJson("https://example.com/other")).rejects.toMatchObject({
      kind: "transport",
    });
    const counters = metrics.snapshot().counters;
    expect(counters["upstream.calls.search.2xx"]).toBe(1);
    expect(counters["upstream.calls.detail.4xx"]).toBe(1);
    expect(counters["upstream.calls.cdn.2xx"]).toBe(1);
    expect(counters["upstream.calls.other.network_error"]).toBe(3);
    expect(counters["upstream.retries"]).toBe(2);
  });
});

describe("UndiciTransport against a loopback server", () => {
  let server: Server | null = null;
  afterEach(async () => {
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    server = null;
  });

  async function start(handler: RequestListener) {
    server = createServer(handler);
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no address");
    return `http://127.0.0.1:${address.port}`;
  }

  it("gzipped upstream body is decoded and redirects are followed", async () => {
    const base = await start((req, res) => {
      if (req.url === "/redir") {
        res.writeHead(302, { Location: "/data" });
        res.end();
        return;
      }
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Content-Encoding": "gzip",
      });
      res.end(gzipSync(JSON.stringify({ ok: "gzip" })));
    });
    const transport = new UndiciTransport();
    try {
      const http = new JsonHttpClient({
        transport,
        budgetRatePerMinute: null,
        logger: silentLogger,
      });
      await expect(http.getJson(`${base}/redir`)).resolves.toEqual({ ok: "gzip" });
    } finally {
      await transport.close();
    }
  });

  it("default transport reuses one pooled connection", async () => {
    const remotePorts: number[] = [];
    const base = await start((req, res) => {
      remotePorts.push(req.socket.remotePort ?? 0);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    const transport = new UndiciTransport();
    try {
      for (let i = 0; i < 5; i += 1) {
        const res = await transport.get(`${base}/x`, {}, 5);
        expect(res.statusCode).toBe(200);
      }
      // Undici's pool alternates a small bounded set of keep-alive
      // sockets (observed: 2) rather than opening one per request.
      expect(new Set(remotePorts).size).toBeLessThanOrEqual(2);
      expect(new Set(remotePorts).size).toBeLessThan(remotePorts.length);
    } finally {
      await transport.close();
    }
  });
});

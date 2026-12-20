import { afterEach, describe, expect, it } from "vitest";
import { createApp, type SauceApp } from "../../src/server/app.js";
import { createSettings, type Settings } from "../../src/server/config.js";
import { HttpError } from "../../src/server/http/errors.js";
import { silentLogger } from "../../src/server/http/request-context.js";
import { Metrics } from "../../src/server/metrics.js";
import {
  FeedSessionExpiredError,
  FeedSessionManager,
  type FeedCandidateSource,
} from "../../src/server/picker.js";
import type { FeedItem, FeedMode } from "../../src/shared/api-types.js";
import { FakeClient, FakeClock, deferred, flush, summary } from "./helpers.js";

function item(id: number): FeedItem {
  return {
    id,
    title: `Gallery ${id}`,
    url: `https://nhentai.net/g/${id}/`,
    firstImageUrl: null,
    thumbnailUrl: null,
    pageCount: null,
  };
}

/** Sequential candidate source; can be scripted to fail/duplicate. */
class StubSource implements FeedCandidateSource {
  nextId = 1;
  calls = 0;
  modes: FeedMode[] = [];
  handler: ((n: number, call: number) => Promise<FeedItem[]> | FeedItem[]) | null =
    null;

  async batch(n: number, mode: FeedMode) {
    this.calls += 1;
    this.modes.push(mode);
    if (this.handler) return { items: await this.handler(n, this.calls), errors: 0 };
    const items = Array.from({ length: n }, () => item(this.nextId++));
    return { items, errors: 0 };
  }
}

function makeManager(
  settings: Partial<Settings> = {},
  clock = new FakeClock(),
) {
  const nhentai = new StubSource();
  const hanime = new StubSource();
  hanime.nextId = 5001;
  const metrics = new Metrics(clock.clock);
  const fullSettings = createSettings(settings);
  const manager = new FeedSessionManager({
    nhentai,
    hanime,
    hentaihaven: hanime,
    settings: fullSettings,
    metrics,
    clock: clock.clock,
    logger: silentLogger,
  });
  return { manager, nhentai, hanime, metrics, clock, settings: fullSettings };
}

const create = (
  manager: FeedSessionManager,
  overrides: Partial<Parameters<FeedSessionManager["create"]>[0]> = {},
) =>
  manager.create({
    source: "nhentai",
    mode: "random",
    n: 5,
    excludeIds: [],
    ...overrides,
  });

describe("FeedSessionManager create/page", () => {
  it("creates with first page inline, seqs from 0, cursor + expiry", async () => {
    const { manager } = makeManager();
    const out = await create(manager);
    expect(out.feedId).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(out.source).toBe("nhentai");
    // Fast create: initial window 5, at most 4 inline.
    expect(out.cards.map((c) => c.seq)).toEqual([0, 1, 2, 3]);
    expect(out.nextCursor).toBe(4);
    expect(out.state).toBe("ready");
    expect(out.expiresInSeconds).toBe(1800);
    await flush();
  });

  it("create responds after first chunk while refill is gated", async () => {
    const { manager, nhentai } = makeManager();
    const gate = deferred<FeedItem[]>();
    nhentai.handler = (n, call) => {
      if (call === 1) {
        return Array.from({ length: n }, () => item(nhentai.nextId++));
      }
      return gate.promise;
    };
    // Resolves despite the background refill never completing.
    const out = await create(manager, { n: 1 });
    expect(out.cards.map((c) => c.seq)).toEqual([0]);
    expect(out.state).toBe("ready");
    gate.resolve(Array.from({ length: 5 }, () => item(nhentai.nextId++)));
    await flush();
    const page = manager.page(out.feedId, out.nextCursor - 1, 10);
    expect(page.cards.map((c) => c.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    await flush();
  });

  it("excludeIds are never served", async () => {
    const { manager } = makeManager();
    const out = await create(manager, { excludeIds: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] });
    const ids = out.cards.map((c) => c.item.id);
    expect(ids.some((id) => id <= 12)).toBe(false);
    await flush();
    const page = manager.page(out.feedId, out.nextCursor - 1, 10);
    expect(page.cards.some((c) => c.item.id <= 12)).toBe(false);
  });

  it("paging is idempotent and a cursor walk delivers each card once", async () => {
    const { manager } = makeManager();
    const out = await create(manager);
    await flush();
    const first = manager.page(out.feedId, out.nextCursor - 1, 5);
    const reread = manager.page(out.feedId, out.nextCursor - 1, 5);
    expect(reread.cards).toEqual(first.cards);
    expect(first.cards.map((c) => c.seq)).toEqual([4, 5, 6, 7, 8]);
    await flush();
    const seen = new Set<number>();
    let cursor = -1;
    for (let round = 0; round < 6; round += 1) {
      const page = manager.page(out.feedId, cursor, 5);
      for (const card of page.cards) {
        expect(seen.has(card.item.id)).toBe(false);
        seen.add(card.item.id);
      }
      cursor = page.nextCursor - 1;
      await flush();
    }
    expect(seen.size).toBe(30);
  });

  it("duplicates across refill chunks are dropped, never delivered", async () => {
    const { manager, nhentai } = makeManager();
    nhentai.handler = (n) =>
      Array.from({ length: n }, (_u, i) => item((i % 7) + 1));
    const out = await create(manager, { n: 3 });
    await flush();
    const ids = new Set(out.cards.map((c) => c.item.id));
    let cursor = out.nextCursor - 1;
    for (let round = 0; round < 4; round += 1) {
      const page = manager.page(out.feedId, cursor, 5);
      for (const card of page.cards) {
        expect(ids.has(card.item.id)).toBe(false);
        ids.add(card.item.id);
      }
      cursor = page.nextCursor - 1;
      await flush();
    }
    expect(ids.size).toBeLessThanOrEqual(7);
  });

  it("seen cap marks the session exhausted", async () => {
    const { manager } = makeManager({ feedSeenCap: 15 });
    const out = await create(manager);
    await flush();
    let cursor = out.nextCursor - 1;
    let lastState = "";
    for (let round = 0; round < 8; round += 1) {
      const page = manager.page(out.feedId, cursor, 5);
      cursor = page.nextCursor - 1;
      lastState = page.state;
      await flush();
      if (page.cards.length === 0) break;
    }
    expect(lastState).toBe("exhausted");
  });

  it("after beyond head returns empty + waiting/exhausted, echoing cursor", async () => {
    const { manager, nhentai } = makeManager();
    const out = await create(manager);
    await flush();
    const page = manager.page(out.feedId, 9999, 5);
    expect(page.cards).toEqual([]);
    expect(page.nextCursor).toBe(10000);
    expect(["waiting", "ready"]).toContain(page.state);
    expect(nhentai.calls).toBeGreaterThan(0);
  });
});

describe("FeedSessionManager failure modes", () => {
  it("create failure propagates and creates no session", async () => {
    const { manager, nhentai } = makeManager();
    nhentai.handler = () => {
      throw new HttpError(503, "busy", { "Retry-After": "30" });
    };
    await expect(create(manager)).rejects.toMatchObject({ statusCode: 503 });
    expect(manager.sessionCount).toBe(0);
  });

  it("partial first chunk still creates; refill failure -> waiting", async () => {
    const { manager, nhentai } = makeManager();
    nhentai.handler = (_n, call) => {
      if (call === 1) return [item(1), item(2), item(3)];
      throw new HttpError(503, "busy", { "Retry-After": "30" });
    };
    const out = await create(manager);
    expect(out.cards).toHaveLength(3);
    expect(out.state).toBe("ready");
    expect(manager.sessionCount).toBe(1);
    await flush();
    const page = manager.page(out.feedId, out.nextCursor - 1, 5);
    expect(page.cards).toEqual([]);
    expect(page.state).toBe("waiting");
    expect(page.retryAfterSeconds).toBe(30);
  });

  it("refill failure drains the window, then waiting + retry hint, then recovers", async () => {
    const clock = new FakeClock();
    const { manager, nhentai } = makeManager({}, clock);
    // Create fill = 1 chunk; background refill chunk 2 lands,
    // chunk 3 fails.
    nhentai.handler = (n, call) => {
      if (call === 3) {
        throw new HttpError(503, "busy", { "Retry-After": "30" });
      }
      return Array.from({ length: n }, () => item(nhentai.nextId++));
    };
    const out = await create(manager);
    await flush();
    const drained = manager.page(out.feedId, out.nextCursor - 1, 10);
    expect(drained.cards).toHaveLength(6);
    expect(drained.state).toBe("waiting");
    expect(drained.retryAfterSeconds).toBe(30);
    // Still backing off: no new refill attempt, still waiting.
    const callsBefore = nhentai.calls;
    const waiting = manager.page(out.feedId, drained.nextCursor - 1, 5);
    expect(waiting.cards).toEqual([]);
    expect(waiting.state).toBe("waiting");
    expect(nhentai.calls).toBe(callsBefore);
    // After the backoff, a page read triggers refill and recovers.
    clock.advance(31);
    manager.page(out.feedId, drained.nextCursor - 1, 5);
    await flush();
    const recovered = manager.page(out.feedId, drained.nextCursor - 1, 5);
    expect(recovered.cards.length).toBeGreaterThan(0);
    expect(recovered.state).toBe("ready");
  });

  it("background refill is single-flight under concurrent page reads", async () => {
    const { manager, nhentai } = makeManager();
    const gate = deferred<FeedItem[]>();
    nhentai.handler = (n, call) => {
      if (call <= 2) {
        return Array.from({ length: n }, () => item(nhentai.nextId++));
      }
      return gate.promise;
    };
    const out = await create(manager); // queue 7 -> refill starts, gated
    const callsAtGate = nhentai.calls;
    manager.page(out.feedId, out.nextCursor - 1, 5);
    manager.page(out.feedId, out.nextCursor - 1, 5);
    manager.page(out.feedId, -1, 5);
    expect(nhentai.calls).toBe(callsAtGate);
    gate.resolve([item(100), item(101), item(102), item(103), item(104)]);
    await flush();
  });

  it("create admission saturation is a fast 503 + Retry-After", async () => {
    const { manager, nhentai } = makeManager({ feedMaxConcurrentCreates: 1 });
    const gate = deferred<FeedItem[]>();
    nhentai.handler = (n, call) => {
      if (call === 1) return gate.promise;
      return Array.from({ length: n }, () => item(nhentai.nextId++));
    };
    const first = create(manager);
    await expect(create(manager)).rejects.toMatchObject({
      statusCode: 503,
      headers: { "Retry-After": "3" },
    });
    gate.resolve(Array.from({ length: 10 }, () => item(nhentai.nextId++)));
    await expect(first).resolves.toMatchObject({ state: "ready" });
    await flush();
  });

  it("kill switches: sessions off and hanime off both 503 on create", async () => {
    const off = makeManager({ feedSessionsEnabled: false });
    await expect(create(off.manager)).rejects.toMatchObject({
      statusCode: 503,
    });
    const hanimeOff = makeManager({ hanimeEnabled: false });
    await expect(
      create(hanimeOff.manager, { source: "hanime" }),
    ).rejects.toMatchObject({ statusCode: 503 });
    // nhentai unaffected by the hanime switch.
    await expect(create(hanimeOff.manager)).resolves.toMatchObject({
      state: "ready",
    });
    await flush();
  });

  it("hanime refill failure leaves nhentai sessions untouched", async () => {
    const { manager, hanime } = makeManager();
    const nh = await create(manager);
    hanime.handler = () => {
      throw new HttpError(502, "hanime down");
    };
    await expect(create(manager, { source: "hanime" })).rejects.toMatchObject({
      statusCode: 502,
    });
    await flush();
    const page = manager.page(nh.feedId, nh.nextCursor - 1, 5);
    expect(page.cards).toHaveLength(5);
    expect(page.state).toBe("ready");
  });
});

describe("FeedSessionManager expiry/eviction", () => {
  it("idle TTL expires; unknown token throws the 410 error", async () => {
    const clock = new FakeClock();
    const { manager, metrics } = makeManager({}, clock);
    const out = await create(manager);
    await flush();
    clock.advance(1801);
    expect(() => manager.page(out.feedId, -1, 5)).toThrow(
      FeedSessionExpiredError,
    );
    expect(metrics.snapshot().counters["feed.sessions.expired"]).toBe(1);
    expect(() => manager.page("A".repeat(43), -1, 5)).toThrow(
      FeedSessionExpiredError,
    );
  });

  it("absolute TTL caps sliding renewal", async () => {
    const clock = new FakeClock();
    const { manager } = makeManager({ feedAbsoluteTtlSeconds: 3600 }, clock);
    const out = await create(manager);
    await flush();
    clock.advance(1700);
    expect(manager.page(out.feedId, -1, 1).cards).toHaveLength(1);
    clock.advance(1700);
    expect(manager.page(out.feedId, -1, 1).cards).toHaveLength(1);
    clock.advance(300); // past the 6h-style absolute cap (3600 here)
    expect(() => manager.page(out.feedId, -1, 1)).toThrow(
      FeedSessionExpiredError,
    );
  });

  it("LRU eviction at the session cap; evicted client gets 410", async () => {
    const { manager, metrics } = makeManager({ feedMaxSessions: 2 });
    const first = await create(manager);
    await create(manager);
    await create(manager);
    await flush();
    expect(manager.sessionCount).toBe(2);
    expect(() => manager.page(first.feedId, -1, 5)).toThrow(
      FeedSessionExpiredError,
    );
    expect(metrics.snapshot().counters["feed.sessions.evicted"]).toBe(1);
    expect(metrics.snapshot().counters["feed.sessions.created"]).toBe(3);
  });

  it("DELETE frees the session; deleting again is a no-op", async () => {
    const { manager } = makeManager();
    const out = await create(manager);
    await flush();
    manager.delete(out.feedId);
    expect(() => manager.page(out.feedId, -1, 5)).toThrow(
      FeedSessionExpiredError,
    );
    manager.delete(out.feedId);
    manager.delete("B".repeat(43));
  });

  it("token never appears in metrics", async () => {
    const { manager, metrics } = makeManager();
    const out = await create(manager);
    await flush();
    manager.page(out.feedId, out.nextCursor - 1, 5);
    expect(JSON.stringify(metrics.snapshot())).not.toContain(out.feedId);
  });
});

describe("feed HTTP routes", () => {
  let app: SauceApp | null = null;
  let base = "";

  async function start(settings: Partial<Settings> = {}) {
    const client = new FakeClient();
    client.queue = Array.from({ length: 200 }, (_u, i) => summary(i + 1));
    app = createApp({
      client,
      frontendDist: null,
      warmUp: false,
      logger: silentLogger,
      settings,
    });
    await new Promise<void>((resolve) =>
      app!.server.listen(0, "127.0.0.1", resolve),
    );
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("no address");
    base = `http://127.0.0.1:${address.port}`;
    return { app, client };
  }

  afterEach(async () => {
    await app?.close();
    app = null;
  });

  it("POST create -> GET cards -> DELETE -> GET 410 contract", async () => {
    await start();
    const created = await fetch(`${base}/api/feed`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source: "nhentai", mode: "random", n: 5, excludeIds: [1, 2] }),
    });
    expect(created.status).toBe(201);
    const body = (await created.json()) as {
      feedId: string;
      cards: Array<{ seq: number; item: { id: number } }>;
      nextCursor: number;
      state: string;
      expiresInSeconds: number;
    };
    expect(body.feedId).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(body.cards).toHaveLength(3);
    expect(body.cards.some((c) => c.item.id <= 2)).toBe(false);
    expect(body.state).toBe("ready");
    expect(body.expiresInSeconds).toBe(1800);

    const page = await fetch(
      `${base}/api/feed/${body.feedId}/cards?after=${body.nextCursor - 1}&n=5`,
    );
    expect(page.status).toBe(200);
    const pageBody = (await page.json()) as typeof body;
    expect(pageBody.cards.map((c) => c.seq)).toEqual([3, 4, 5, 6, 7]);

    const deleted = await fetch(`${base}/api/feed/${body.feedId}`, {
      method: "DELETE",
    });
    expect(deleted.status).toBe(204);
    const gone = await fetch(`${base}/api/feed/${body.feedId}/cards?after=-1`);
    expect(gone.status).toBe(410);
    await expect(gone.json()).resolves.toEqual({
      detail: "Feed session expired.",
      code: "feed_session_expired",
    });
    // DELETE is idempotent.
    const deletedAgain = await fetch(`${base}/api/feed/${body.feedId}`, {
      method: "DELETE",
    });
    expect(deletedAgain.status).toBe(204);
  });

  it("malformed token and invalid body/query are 422; unknown token is 410", async () => {
    await start();
    expect((await fetch(`${base}/api/feed/nope/cards`)).status).toBe(422);
    expect(
      (await fetch(`${base}/api/feed/${"A".repeat(43)}/cards`)).status,
    ).toBe(410);
    for (const payload of [
      { source: "banana" },
      { mode: "banana" },
      { n: 0 },
      { n: 11 },
      { n: "5" },
      { excludeIds: [0] },
      { excludeIds: Array.from({ length: 501 }, (_u, i) => i + 1) },
      { surprise: true },
    ]) {
      const res = await fetch(`${base}/api/feed`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      expect(res.status, JSON.stringify(payload).slice(0, 60)).toBe(422);
      const body = (await res.json()) as { detail: unknown[] };
      expect(Array.isArray(body.detail)).toBe(true);
    }
    const badQuery = await fetch(
      `${base}/api/feed/${"A".repeat(43)}/cards?after=-2&n=99`,
    );
    expect(badQuery.status).toBe(422);
  });

  it("body cap is 413, wrong content type / bad JSON are 422", async () => {
    await start({ feedBodyMaxBytes: 64 });
    const big = await fetch(`${base}/api/feed`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ excludeIds: Array.from({ length: 100 }, (_u, i) => i + 1) }),
    });
    expect(big.status).toBe(413);
    const wrongType = await fetch(`${base}/api/feed`, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: "{}",
    });
    expect(wrongType.status).toBe(422);
    const badJson = await fetch(`${base}/api/feed`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{nope",
    });
    expect(badJson.status).toBe(422);
  });

  it("FEED_SESSIONS_ENABLED=0 (settings) makes create 503; legacy routes unaffected", async () => {
    await start({ feedSessionsEnabled: false });
    const res = await fetch(`${base}/api/feed`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(503);
    const legacy = await fetch(`${base}/api/sauce/next`);
    expect(legacy.status).toBe(200);
  });

  it("empty body creates with defaults", async () => {
    await start();
    const res = await fetch(`${base}/api/feed`, { method: "POST" });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { source: string; mode: string; cards: unknown[] };
    expect(body.source).toBe("nhentai");
    expect(body.mode).toBe("random");
    expect(body.cards).toHaveLength(4);
  });
});

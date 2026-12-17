import { afterEach, describe, expect, it } from "vitest";
import { createApp, type SauceApp } from "../../src/server/app.js";
import { silentLogger } from "../../src/server/http/request-context.js";
import {
  HanimePicker,
  parseHanimeIndex,
} from "../../src/server/upstream/hanime.js";
import {
  JsonHttpClient,
  type TransportResponse,
  type UpstreamTransport,
} from "../../src/server/upstream/http-client.js";
import { FakeClient, FakeClock, summary } from "./helpers.js";

function indexPayload(count = 20) {
  return {
    data: Array.from({ length: count }, (_unused, i) => ({
      id: 100 + i,
      name: `Video ${100 + i}`,
      slug: `video-${100 + i}`,
      views: (count - i) * 1000,
      likes: i,
      poster_url: `https://img.example/${100 + i}-poster.jpg`,
      cover_url: `https://img.example/${100 + i}-cover.jpg`,
      brand: "Studio",
      tags: ["a", "b"],
    })),
  };
}

class FakeTransport implements UpstreamTransport {
  calls = 0;
  fail = false;
  status = 200;
  payload: unknown = indexPayload();
  async get(): Promise<TransportResponse> {
    this.calls += 1;
    if (this.fail) throw new Error("hanime down");
    return {
      statusCode: this.status,
      headers: {},
      content: new TextEncoder().encode(JSON.stringify(this.payload)),
    };
  }
}

function makePicker(transport = new FakeTransport(), clock = new FakeClock()) {
  const picker = new HanimePicker({
    http: new JsonHttpClient({
      transport,
      budgetRatePerMinute: 100_000,
      budgetBurst: 10_000,
      clock: clock.clock,
      logger: silentLogger,
      sleep: async () => {},
    }),
    indexUrl: "https://guest.example/api/v11/search_hvs",
    clock: clock.clock,
    logger: silentLogger,
    random: () => 0.5,
  });
  return { picker, transport, clock };
}

describe("hanime catalogue parsing", () => {
  it("parses index entries and drops unusable ones", () => {
    const items = parseHanimeIndex({
      data: [
        ...indexPayload(2).data,
        { id: 999, name: "No poster", slug: "no-poster" },
        { id: "x", name: "Bad id", slug: "bad", poster_url: "https://i/x.jpg" },
        { id: 100, name: "Dupe", slug: "dupe", poster_url: "https://i/x.jpg" },
      ],
    });
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      kind: "hanime",
      source: "hanime",
      url: "https://hanime.tv/videos/hentai/video-100",
      tags: ["a", "b"],
    });
  });
});

describe("HanimePicker", () => {
  it("shuffles with no repeats and caches the index", async () => {
    const { picker, transport } = makePicker();
    const batch = await picker.batch(10, "random");
    expect(new Set(batch.items.map((i) => i.id)).size).toBe(10);
    const more = await picker.batch(10, "random");
    const all = new Set([...batch.items, ...more.items].map((i) => i.id));
    expect(all.size).toBe(20);
    expect(transport.calls).toBe(1); // cached, one upstream fetch
  });

  it("popular serves most-viewed first", async () => {
    const { picker } = makePicker();
    const first = await picker.nextSingle("popular");
    const second = await picker.nextSingle("popular");
    expect(first.views!).toBeGreaterThan(second.views!);
    expect(first.id).toBe(100);
  });

  it("refetches after cache TTL and serves stale on refresh failure", async () => {
    const { picker, transport, clock } = makePicker();
    await picker.nextSingle("random");
    clock.advance(3601);
    transport.fail = true;
    const item = await picker.nextSingle("random"); // stale catalogue
    expect(item.kind).toBe("hanime");
    expect(transport.calls).toBeGreaterThan(1);
  });

  it("502 when index fails with no cache; 503 when disabled", async () => {
    const transport = new FakeTransport();
    transport.fail = true;
    const { picker } = makePicker(transport);
    await expect(picker.nextSingle("random")).rejects.toMatchObject({
      statusCode: 502,
    });
    const disabled = new HanimePicker({
      http: new JsonHttpClient({ transport: new FakeTransport() }),
      indexUrl: "https://guest.example/search_hvs",
      enabled: false,
      logger: silentLogger,
    });
    await expect(disabled.nextSingle("random")).rejects.toMatchObject({
      statusCode: 503,
    });
  });
});

describe("hanime routes + isolation", () => {
  let app: SauceApp | null = null;
  let base = "";
  afterEach(async () => {
    await app?.close();
    app = null;
  });

  async function start(transport: FakeTransport) {
    const client = new FakeClient();
    client.queue = Array.from({ length: 10 }, (_u, i) => summary(i + 1));
    const { picker } = makePicker(transport);
    app = createApp({
      client,
      hanimePicker: picker,
      frontendDist: null,
      warmUp: false,
      logger: silentLogger,
    });
    await new Promise<void>((resolve) =>
      app!.server.listen(0, "127.0.0.1", resolve),
    );
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("no address");
    base = `http://127.0.0.1:${address.port}`;
  }

  it("?source=hanime next/batch; default stays nhentai; bad source 422", async () => {
    await start(new FakeTransport());
    const next = (await fetch(`${base}/api/sauce/next?source=hanime`).then(
      (r) => r.json(),
    )) as Record<string, unknown>;
    expect(next.kind).toBe("hanime");
    expect(next.url).toMatch(/^https:\/\/hanime\.tv\/videos\/hentai\//);
    const batch = (await fetch(
      `${base}/api/sauce/batch?source=hanime&n=4`,
    ).then((r) => r.json())) as { items: unknown[]; errors: number };
    expect(batch.items).toHaveLength(4);
    const plain = (await fetch(`${base}/api/sauce/next`).then((r) =>
      r.json(),
    )) as Record<string, unknown>;
    expect(plain.kind).toBeUndefined();
    expect(Object.keys(plain)).toEqual([
      "id",
      "title",
      "url",
      "firstImageUrl",
      "thumbnailUrl",
      "pageCount",
    ]);
    const bad = await fetch(`${base}/api/sauce/next?source=nope`);
    expect(bad.status).toBe(422);
  });

  it("hanime failure never affects nhentai or health", async () => {
    const transport = new FakeTransport();
    transport.fail = true;
    await start(transport);
    const hanime = await fetch(`${base}/api/sauce/next?source=hanime`);
    expect(hanime.status).toBe(502);
    const plain = await fetch(`${base}/api/sauce/next`);
    expect(plain.status).toBe(200);
    const health = await fetch(`${base}/api/health`);
    expect(health.status).toBe(200);
  });
});

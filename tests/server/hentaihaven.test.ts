import { describe, expect, it } from "vitest";
import { createApp } from "../../src/server/app.js";
import { silentLogger } from "../../src/server/http/request-context.js";
import {
  HentaiHavenPicker,
  isCloudflareChallenge,
  parseHentaiHavenApi,
  parseHentaiHavenListing,
  parseHentaiHavenSeed,
} from "../../src/server/upstream/hentaihaven.js";
import {
  JsonHttpClient,
  type TransportResponse,
  type UpstreamTransport,
} from "../../src/server/upstream/http-client.js";
import { FakeClient, FakeClock } from "./helpers.js";

function listing(count = 20, offset = 0): string {
  const cards = Array.from({ length: count }, (_unused, i) => {
    const n = offset + i + 1;
    return `<div class="page-item-detail video">
      <div class="item-thumb"><a href="https://hentaihaven.xxx/watch/stub-${n}/" title="Stub &amp; Title ${n}"><img data-src="https://img.hentaihaven.xxx/posters/${n}.jpg" alt="Stub Title ${n}"></a></div>
      <div class="post-title"><h3><a href="https://hentaihaven.xxx/watch/stub-${n}/">Stub Title ${n}</a></h3></div>
      <span>${(count - i) * 1000} views</span>
      <a href="https://hentaihaven.xxx/series/maid/">maid</a>
      <a href="https://hentaihaven.xxx/studio/stub-studio/">Stub Studio</a>
    </div>`;
  }).join("");
  return `<html><body>${cards}</body></html>`;
}

class FakeTransport implements UpstreamTransport {
  calls: string[] = [];
  fail = false;
  status = 200;
  body: string | null = null;
  async get(url: string): Promise<TransportResponse> {
    this.calls.push(url);
    if (this.fail) throw new Error("hentaihaven down");
    const page = Number(/\/page\/(\d+)\//.exec(url)?.[1] ?? "1");
    return {
      statusCode: this.status,
      headers: {},
      content: new TextEncoder().encode(
        this.body ?? listing(20, (page - 1) * 20),
      ),
    };
  }
}

function makePicker(
  transport = new FakeTransport(),
  clock = new FakeClock(),
  enabled = true,
  seedCatalogue: ReturnType<typeof parseHentaiHavenSeed> = [],
) {
  const picker = new HentaiHavenPicker({
    http: new JsonHttpClient({
      transport,
      budgetRatePerMinute: 100_000,
      budgetBurst: 10_000,
      clock: clock.clock,
      logger: silentLogger,
      sleep: async () => {},
    }),
    baseUrl: "https://hentaihaven.xxx",
    listingPages: 2,
    pageDelayMs: 0,
    enabled,
    clock: clock.clock,
    logger: silentLogger,
    random: () => 0.5,
    seedCatalogue,
  });
  return { picker, transport, clock };
}

describe("hentaihaven listing parsing", () => {
  it("parses Madara cards with poster, tags, studio, views", () => {
    const items = parseHentaiHavenListing(listing(3));
    expect(items).toHaveLength(3);
    expect(items[0]).toMatchObject({
      kind: "hentaihaven",
      source: "hentaihaven",
      slug: "stub-1",
      url: "https://hentaihaven.xxx/watch/stub-1/",
      posterUrl: "https://img.hentaihaven.xxx/posters/1.jpg",
      brand: "Stub Studio",
      tags: ["maid"],
      views: 3000,
    });
    expect(items[0].blurUrl).toContain("/api/img/blur/");
    expect(items[0].cardUrl).toContain("/api/img/card/");
  });

  it("parses the /api/manga/ fallback shape", () => {
    const items = parseHentaiHavenApi({
      data: [
        {
          id: 42,
          slug: "api-title",
          title: { rendered: "API &amp; Title" },
          meta: { vraven_remote_thumbnail: "posters/api title.jpg" },
        },
      ],
      engagement: { "42": { views: 12345 } },
    });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: 42,
      title: "API & Title",
      views: 12345,
      posterUrl: "https://img.hentaihaven.xxx/posters/api%20title.jpg",
    });
  });

  it("detects Cloudflare challenge pages", () => {
    expect(isCloudflareChallenge("<title>Just a moment...</title>")).toBe(true);
    expect(isCloudflareChallenge(listing(1))).toBe(false);
  });
});

describe("HentaiHavenPicker", () => {
  it("shuffles with no repeats and caches the catalogue", async () => {
    const { picker, transport } = makePicker();
    const batch = await picker.batch(10, "random");
    expect(new Set(batch.items.map((i) => i.id)).size).toBe(10);
    const more = await picker.batch(10, "random");
    const all = new Set([...batch.items, ...more.items].map((i) => i.id));
    expect(all.size).toBe(20);
    expect(transport.calls).toHaveLength(2); // 2 listing pages, then cached
  });

  it("popular serves most-viewed first; window other than all 422s", async () => {
    const { picker } = makePicker();
    const first = await picker.nextSingle("popular");
    expect(first.slug).toBe("stub-1");
    await expect(picker.nextSingle("popular", "week")).rejects.toMatchObject({
      statusCode: 422,
    });
  });

  it("filters locally by tag and studio brand", async () => {
    const { picker } = makePicker();
    const hit = await picker.batch(5, "random", {
      filters: { includeTags: ["maid"], brand: "stub studio" },
    });
    expect(hit.items).toHaveLength(5);
    const miss = await picker.batch(5, "random", {
      filters: { includeTags: ["nonexistent"] },
    });
    expect(miss.items).toHaveLength(0);
    expect(miss.exhausted).toBe(true);
  });

  it("serves stale on refresh failure; 503 when disabled", async () => {
    const { picker, transport, clock } = makePicker();
    await picker.nextSingle("random");
    clock.advance(21_601);
    transport.fail = true;
    const item = await picker.nextSingle("random");
    expect(item.kind).toBe("hentaihaven");

    const disabled = makePicker(new FakeTransport(), new FakeClock(), false);
    await expect(disabled.picker.nextSingle("random")).rejects.toMatchObject({
      statusCode: 503,
    });
  });

  it("challenge page backs off with 503, no hammering", async () => {
    const transport = new FakeTransport();
    transport.body = "<html><title>Just a moment...</title></html>";
    const { picker } = makePicker(transport);
    await expect(picker.nextSingle("random")).rejects.toMatchObject({
      statusCode: 503,
    });
    expect(transport.calls).toHaveLength(1);
  });
});

describe("hentaihaven routes", () => {
  it("serves next/batch/feed-session for source=hentaihaven", async () => {
    const { picker } = makePicker();
    const client = new FakeClient();
    const app = createApp({
      client,
      hentaihavenPicker: picker,
      frontendDist: null,
      warmUp: false,
      logger: silentLogger,
    });
    try {
      await new Promise<void>((resolve) =>
        app.server.listen(0, "127.0.0.1", resolve),
      );
      const address = app.server.address();
      if (!address || typeof address === "string") throw new Error("no address");
      const base = `http://127.0.0.1:${address.port}`;
      const next = await fetch(`${base}/api/sauce/next?source=hentaihaven`);
      expect(next.status).toBe(200);
      expect(await next.json()).toMatchObject({
        kind: "hentaihaven",
        source: "hentaihaven",
      });
      const batch = await fetch(
        `${base}/api/sauce/batch?n=3&source=hentaihaven&mode=popular`,
      );
      expect(batch.status).toBe(200);
      expect(((await batch.json()) as { items: unknown[] }).items).toHaveLength(3);
      const feed = await fetch(`${base}/api/feed`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source: "hentaihaven",
          mode: "random",
          n: 3,
          excludeIds: [],
        }),
      });
      expect(feed.status).toBe(201);
      const feedJson = (await feed.json()) as {
        source: string;
        cards: Array<{ item: { kind: string } }>;
      };
      expect(feedJson.source).toBe("hentaihaven");
      expect(feedJson.cards[0].item.kind).toBe("hentaihaven");
      const badWindow = await fetch(
        `${base}/api/sauce/next?source=hentaihaven&mode=popular&window=week`,
      );
      expect(badWindow.status).toBe(422);
      const badFilter = await fetch(`${base}/api/feed`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source: "hentaihaven",
          mode: "random",
          n: 3,
          excludeIds: [],
          filters: { language: "english" },
        }),
      });
      expect(badFilter.status).toBe(422);
    } finally {
      await app.close();
    }
  });
});

describe("hentaihaven seed catalogue", () => {
  const seed = parseHentaiHavenSeed({
    entries: [
      { title: "Seed One", url: "https://hentaihaven.xxx/watch/seed-one/", poster: "https://img.hentaihaven.xxx/p/1.jpg", views: 5000, rating: 4.5, uncensored: true },
      { title: "Seed Two", url: "https://hentaihaven.xxx/watch/seed-two/", poster: "https://img.hentaihaven.xxx/p/2.jpg", views: 9000, rating: null, uncensored: false },
      { title: "Dupe", url: "https://hentaihaven.xxx/watch/seed-one/", poster: "https://img.hentaihaven.xxx/p/3.jpg", views: 1 },
      { title: "No poster", url: "https://hentaihaven.xxx/watch/no-poster/", poster: null, views: 1 },
    ],
  });

  it("parses seed entries, dedupes, tags uncensored/rating", () => {
    expect(seed).toHaveLength(2);
    expect(seed[0]).toMatchObject({ slug: "seed-one", views: 5000, brand: null, tags: ["uncensored", "★ 4.5"] });
    expect(seed[0].blurUrl).toContain("/api/img/blur/");
  });

  it("serves seed when live scrape is challenged", async () => {
    const transport = new FakeTransport();
    transport.body = "<html><title>Just a moment...</title></html>";
    const { picker } = makePicker(transport, new FakeClock(), true, seed);
    const popular = await picker.nextSingle("popular");
    expect(popular.slug).toBe("seed-two");
    const batch = await picker.batch(2, "random");
    expect(new Set(batch.items.map((i) => i.slug)).size).toBe(2);
  });
});

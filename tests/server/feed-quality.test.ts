import { afterEach, describe, expect, it } from "vitest";
import { createApp, type SauceApp } from "../../src/server/app.js";
import { createSettings, type Settings } from "../../src/server/config.js";
import { HttpError } from "../../src/server/http/errors.js";
import { silentLogger } from "../../src/server/http/request-context.js";
import { Metrics } from "../../src/server/metrics.js";
import {
  FeedExhaustedError,
  FeedSessionManager,
  type FeedCandidateSource,
} from "../../src/server/picker.js";
import { RecentServedStore } from "../../src/server/stores.js";
import {
  CatalogueIndex,
  type CatalogueHttp,
} from "../../src/server/upstream/catalogue-index.js";
import { ResourceNotFoundError } from "../../src/server/upstream/errors.js";
import {
  buildSimilarTierQueries,
  compileFeedQuery,
  filterHash,
  isFiltering,
} from "../../src/server/upstream/feed-query.js";
import { HanimePicker } from "../../src/server/upstream/hanime.js";
import {
  JsonHttpClient,
  type TransportResponse,
  type UpstreamTransport,
} from "../../src/server/upstream/http-client.js";
import { GalleryDetail } from "../../src/server/upstream/models.js";
import {
  buildSearchUrl,
  SearchPool,
  SearchPoolExhaustedError,
} from "../../src/server/upstream/pools.js";
import { parseFeedCreateBody } from "../../src/shared/api-validation.js";
import type { FeedItem, FeedMode } from "../../src/shared/api-types.js";
import { dedupeKeyForTitle, titleKeys } from "../../src/shared/title-key.js";
import { FakeClient, FakeClock, detail, flush, makePicker, summary } from "./helpers.js";

function titled(id: number, englishTitle: string) {
  return { ...summary(id), englishTitle };
}

describe("title-key normalizer", () => {
  it("merges re-uploads across group/scanlator/version noise", () => {
    const a = dedupeKeyForTitle(
      "[Group (Artist)] My Long Story Title (Some Parody) [English] [Scanlator]",
    );
    const b = dedupeKeyForTitle("[OtherGroup] My Long Story Title [English]");
    const c = dedupeKeyForTitle("My Long Story Title [Decensored] [Complete]");
    const d = dedupeKeyForTitle("My Long Story Title v2 [Colorized]");
    expect(a).not.toBeNull();
    expect(b).toBe(a);
    expect(c).toBe(a);
    expect(d).toBe(a);
    expect(titleKeys("[Group (Artist)] My Long Story Title").groupKey).toBe(
      "group artist",
    );
  });

  it("keeps chapters/volumes/episodes distinct, normalizes spellings", () => {
    const ch2 = dedupeKeyForTitle("[G] My Long Story Title Ch. 2 [English]");
    const chapter2 = dedupeKeyForTitle("My Long Story Title Chapter 2");
    const ch3 = dedupeKeyForTitle("My Long Story Title Ch. 3");
    const vol2 = dedupeKeyForTitle("My Long Story Title Vol 2");
    expect(chapter2).toBe(ch2);
    expect(ch3).not.toBe(ch2);
    expect(vol2).not.toBe(ch2);
    // Chapter marker inside trailing brackets is identity too.
    expect(dedupeKeyForTitle("My Long Story Title [Ch 2]")).toBe(ch2);
    expect(dedupeKeyForTitle("Stub Video Series Title 4", "Brand")).not.toBe(
      dedupeKeyForTitle("Stub Video Series Title 5", "Brand"),
    );
  });

  it("short generic titles need a group match; null never merges", () => {
    expect(dedupeKeyForTitle("Summer")).toBeNull();
    expect(dedupeKeyForTitle("First Love")).toBeNull();
    expect(dedupeKeyForTitle("[Alpha] Summer")).toBe(
      dedupeKeyForTitle("[Alpha] Summer [English]"),
    );
    expect(dedupeKeyForTitle("[Alpha] Summer")).not.toBe(
      dedupeKeyForTitle("[Beta] Summer"),
    );
    expect(dedupeKeyForTitle("Summer", "Brand A")).not.toBe(
      dedupeKeyForTitle("Summer", "Brand B"),
    );
    expect(titleKeys(null)).toEqual({
      coreKey: null,
      groupKey: null,
      dedupeKey: null,
    });
    expect(dedupeKeyForTitle("")).toBeNull();
    expect(dedupeKeyForTitle("[English]")).toBeNull();
  });

  it("unicode/diacritics/punctuation collapse", () => {
    expect(dedupeKeyForTitle("Café — Déjà Vu! A Long Title")).toBe(
      dedupeKeyForTitle("cafe deja vu a long title"),
    );
  });
});

describe("feed create validation + query compiler", () => {
  it("canonicalizes filters (trim/lower/dedupe/sort) and echoes shape", () => {
    const parsed = parseFeedCreateBody({
      source: "nhentai",
      mode: "popular",
      popularWindow: "today",
      filters: {
        includeTags: [" Maid ", "full color", "maid"],
        excludeTags: ["Netorare"],
        language: "Japanese",
        minPages: 10,
        maxPages: 60,
        artist: "Some Artist",
      },
      similarTo: { id: 42 },
    });
    // similarTo forces the random channel; window is ignored.
    expect(parsed.ok).toBe(true);
    const ok = parseFeedCreateBody({
      mode: "popular",
      popularWindow: "today",
      filters: {
        includeTags: [" Maid ", "full color", "maid"],
        excludeTags: ["Netorare"],
        language: "Japanese",
        minPages: 10,
        maxPages: 60,
        artist: "Some Artist",
      },
    });
    expect(ok).toEqual({
      ok: true,
      value: {
        source: "nhentai",
        mode: "popular",
        n: 5,
        excludeIds: [],
        popularWindow: "today",
        filters: {
          includeTags: ["full color", "maid"],
          excludeTags: ["netorare"],
          language: "japanese",
          minPages: 10,
          maxPages: 60,
          artist: "some artist",
        },
      },
    });
  });

  it("rejects query injection and invalid filter shapes with 422 issues", () => {
    for (const payload of [
      { filters: { includeTags: ['x" pages:>1'] } },
      { filters: { includeTags: ["tag:maid"] } },
      { filters: { includeTags: ["-maid"] } },
      { filters: { includeTags: ["a".repeat(65)] } },
      { filters: { includeTags: Array.from({ length: 11 }, (_u, i) => `t${i}`) } },
      { filters: { includeTags: ["maid"], excludeTags: ["Maid"] } },
      { filters: { language: "french" } },
      { filters: { minPages: 0 } },
      { filters: { maxPages: 2001 } },
      { filters: { minPages: 50, maxPages: 10 } },
      { filters: { minPages: 1.5 } },
      { filters: { surprise: true } },
      { filters: { artist: 'a" OR pages:>1' } },
      { similarTo: { id: 0 } },
      { similarTo: { id: 5, source: "nhentai" } },
      { popularWindow: "year", mode: "popular" },
    ]) {
      const parsed = parseFeedCreateBody(payload);
      expect(parsed.ok, JSON.stringify(payload)).toBe(false);
      if (!parsed.ok) {
        expect(parsed.issues[0].loc[0]).toBe("body");
        expect(typeof parsed.issues[0].msg).toBe("string");
      }
    }
  });

  it("per-source applicability and window semantics are 422", () => {
    for (const payload of [
      { source: "hanime", filters: { language: "english" } },
      { source: "hanime", filters: { minPages: 5 } },
      { source: "hanime", filters: { artist: "x" } },
      { source: "nhentai", filters: { brand: "studio" } },
      { mode: "random", popularWindow: "today" },
      { popularWindow: "week" }, // mode defaults to random
      { source: "hanime", mode: "popular", popularWindow: "today" },
    ]) {
      expect(parseFeedCreateBody(payload).ok, JSON.stringify(payload)).toBe(false);
    }
    expect(
      parseFeedCreateBody({
        source: "hanime",
        mode: "popular",
        popularWindow: "all",
        filters: { brand: "Stub Studio", includeTags: ["maid"] },
      }).ok,
    ).toBe(true);
    // Legacy body unchanged.
    expect(parseFeedCreateBody({})).toEqual({
      ok: true,
      value: { source: "nhentai", mode: "random", n: 5, excludeIds: [] },
    });
    // Empty filters canonicalize away.
    expect(parseFeedCreateBody({ filters: { includeTags: [] } })).toEqual({
      ok: true,
      value: { source: "nhentai", mode: "random", n: 5, excludeIds: [] },
    });
  });

  it("compiles queries; english-only is the legacy query and not filtering", () => {
    expect(compileFeedQuery(undefined)).toBe("language:english");
    expect(compileFeedQuery({ language: "english" })).toBe("language:english");
    expect(isFiltering({ language: "english" })).toBe(false);
    expect(isFiltering({ language: "japanese" })).toBe(true);
    expect(
      compileFeedQuery({
        includeTags: ["full color"],
        excludeTags: ["netorare"],
        minPages: 20,
        maxPages: 60,
        artist: "some artist",
        language: "korean",
      }),
    ).toBe(
      'language:korean tag:"full color" -tag:"netorare" pages:>=20 pages:<=60 artist:"some artist"',
    );
    expect(filterHash({ includeTags: ["maid"] })).not.toBe(
      filterHash({ includeTags: ["glasses"] }),
    );
  });

  it("builds similar tiers closest-first and sanitizes seed names", () => {
    const seed = detail(1, ["english"], 2, [
      { type: "artist", name: 'Evil " Artist: x' },
      { type: "parody", name: "Some Parody" },
      { type: "character", name: "Heroine" },
      { type: "tag", name: "maid" },
      { type: "tag", name: "glasses" },
      { type: "tag", name: "sole female" },
    ]);
    const tiers = buildSimilarTierQueries(seed, { excludeTags: ["netorare"] });
    expect(tiers.length).toBeGreaterThanOrEqual(3);
    expect(tiers[0]).toContain('parody:"some parody"');
    expect(tiers[0]).not.toContain('Evil "');
    expect(tiers[0]).toContain('-tag:"netorare"');
    expect(tiers[1]).toContain('tag:"maid"');
    expect(tiers[2]).toContain('tag:"maid"');
    expect(tiers[2]).not.toContain("parody:");
    // No usable signal -> no tiers.
    expect(buildSimilarTierQueries(detail(2), undefined)).toEqual([]);
    // Typed tags survive parsing; language check is language-aware.
    expect(seed.tagsOfType("artist")).toHaveLength(1);
    expect(seed.hasLanguage("english")).toBe(true);
    expect(seed.hasLanguage("japanese")).toBe(false);
    expect(GalleryDetail.empty(3).hasLanguage("english")).toBeNull();
  });
});

class FakeSearchHttp {
  calls: string[] = [];
  handler: (url: URL) => unknown = () => ({ result: [], num_pages: 0 });
  async getJson(url: string): Promise<unknown> {
    this.calls.push(url);
    return this.handler(new URL(url));
  }
}

function searchPayload(ids: number[], numPages = 1) {
  return {
    num_pages: numPages,
    result: ids.map((id) => ({
      id,
      english_title: `Gallery Number ${id} Long Title`,
      media_id: String(9000 + id),
      thumbnail: `galleries/${9000 + id}/thumb.jpg`,
      cover: `galleries/${9000 + id}/cover.jpg`,
    })),
  };
}

describe("SearchPool windows + filtered pools", () => {
  it("window sorts map 1:1; week URL is byte-identical legacy", () => {
    expect(buildSearchUrl(2, "popular")).toBe(
      "https://nhentai.net/api/v2/search?query=language%3Aenglish&page=2&sort=popular-week",
    );
    expect(buildSearchUrl(1, "popular", { window: "today" })).toContain(
      "sort=popular-today",
    );
    expect(buildSearchUrl(1, "popular", { window: "month" })).toContain(
      "sort=popular-month",
    );
    expect(buildSearchUrl(1, "popular", { window: "all" })).toContain(
      "sort=popular",
    );
    expect(buildSearchUrl(1, "random")).not.toContain("sort=");
  });

  it("filtered pool is a finite universe: isolation + exhaustion", async () => {
    const http = new FakeSearchHttp();
    http.handler = (url) => {
      const query = url.searchParams.get("query") ?? "";
      if (query.includes("maid")) return searchPayload([1, 2, 3]);
      if (query.includes("glasses")) return searchPayload([7, 8]);
      return searchPayload([100]);
    };
    const pool = new SearchPool(http, {
      lowWaterMark: 0,
      logger: silentLogger,
      random: () => 0.5,
    });
    const maidQuery = 'language:english tag:"maid"';
    const glassesQuery = 'language:english tag:"glasses"';
    const maidIds = new Set<number>();
    for (let i = 0; i < 3; i += 1) {
      maidIds.add((await pool.next("random", null, { query: maidQuery })).id);
    }
    expect(maidIds).toEqual(new Set([1, 2, 3]));
    await expect(
      pool.next("random", null, { query: maidQuery }),
    ).rejects.toBeInstanceOf(SearchPoolExhaustedError);
    // Other filter pool is untouched by the drained one.
    expect((await pool.next("random", null, { query: glassesQuery })).id).toBeGreaterThan(0);
    expect(pool.poolKeys().length).toBe(2);
  });

  it("empty filtered universe exhausts immediately", async () => {
    const http = new FakeSearchHttp();
    const pool = new SearchPool(http, { lowWaterMark: 0, logger: silentLogger });
    await expect(
      pool.next("random", null, { query: 'language:english tag:"nope"' }),
    ).rejects.toBeInstanceOf(SearchPoolExhaustedError);
  });

  it("per-filter pools are LRU-bounded at 16", async () => {
    const http = new FakeSearchHttp();
    let nextId = 1;
    http.handler = () => searchPayload([nextId++]);
    const pool = new SearchPool(http, { lowWaterMark: 0, logger: silentLogger });
    for (let i = 0; i < 20; i += 1) {
      await pool.next("random", null, {
        query: `language:english tag:"t${i}"`,
      });
    }
    expect(pool.poolKeys().length).toBeLessThanOrEqual(16);
  });
});

class FakeCatalogueHttp implements CatalogueHttp {
  calls: string[] = [];
  budget = 5;
  cooldown = 0;
  lastWait = -Infinity;
  async getJson(url: string): Promise<unknown> {
    this.calls.push(url);
    const parsed = new URL(url);
    const page = Number(parsed.searchParams.get("page") ?? "1");
    const sort = parsed.searchParams.get("sort") ?? "random";
    const base = sort === "popular-today" ? 5000 : sort === "popular-week" ? 3000 : 1000;
    return searchPayload(
      Array.from({ length: 25 }, (_u, i) => base + page * 100 + i),
      8000,
    );
  }
  budgetLevel(): number {
    return this.budget;
  }
  cooldownRemaining(): number {
    return this.cooldown;
  }
  lastBudgetWaitAt(): number {
    return this.lastWait;
  }
}

describe("CatalogueIndex per-window + accept(entry)", () => {
  function makeIndex(options: Record<string, unknown> = {}) {
    const http = new FakeCatalogueHttp();
    const clock = new FakeClock();
    const index = new CatalogueIndex(http, {
      metrics: new Metrics(clock.clock),
      clock: clock.clock,
      logger: silentLogger,
      random: () => 0.5,
      scheduleDelay: () => () => {},
      minEntries: 1,
      ...options,
    });
    return { index, http, clock };
  }

  it("windows are separate channels with precomputed keys", () => {
    const { index } = makeIndex();
    index.ingest("popular", [titled(1, "[G] Week Chart Long Title")], {
      page: 1,
      window: "week",
    });
    index.ingest("popular", [titled(2, "[G] Today Chart Long Title")], {
      page: 1,
      window: "today",
    });
    expect(index.size("popular", "week")).toBe(1);
    expect(index.size("popular", "today")).toBe(1);
    expect(index.has("popular", 2, "week")).toBe(false);
    const seen: string[] = [];
    const drawn = index.draw(
      "popular",
      (entry) => {
        seen.push(entry.dedupeKey ?? "");
        return true;
      },
      "today",
    );
    expect(drawn?.id).toBe(2);
    expect(drawn?.window).toBe("today");
    expect(seen[0]).toContain("today chart long title");
    // Popular entries still join random.
    expect(index.size("random")).toBe(2);
  });

  it("sampler: cold windows are not sampled; demanded window goes first", async () => {
    const { index, http } = makeIndex();
    expect(await index.sampleOnce()).toBe(true);
    expect(http.calls[0]).toContain("sort=popular-week");
    const demanded = makeIndex();
    demanded.index.noteDemand("popular", "today");
    expect(await demanded.index.sampleOnce()).toBe(true);
    expect(demanded.http.calls[0]).toContain("sort=popular-today");
    // Spare-budget gates still apply to demanded windows.
    const gated = makeIndex();
    gated.index.noteDemand("popular", "today");
    gated.http.budget = 1;
    expect(await gated.index.sampleOnce()).toBe(false);
    expect(gated.http.calls).toHaveLength(0);
  });

  it("per-window TTL: today goes stale before week", () => {
    const { index, clock } = makeIndex({
      popularWindowTtlSeconds: { today: 10 },
      popularTtlSeconds: 3600,
    });
    index.ingest("popular", [summary(1)], { page: 1, window: "today" });
    index.ingest("popular", [summary(2)], { page: 1, window: "week" });
    clock.advance(20);
    expect(index.needsSampling("popular", "today")).toBe(true);
  });
});

describe("RecentServedStore title keys", () => {
  it("atomic id+key reserve, bounded, null keys never stored", () => {
    const store = new RecentServedStore(2);
    expect(store.tryReserveWithKey(1, "alpha title")).toBe(true);
    expect(store.tryReserveWithKey(2, "alpha title")).toBe(false);
    expect(store.has(2)).toBe(false); // rejected dup does not burn id
    expect(store.tryReserveWithKey(1, "other title")).toBe(false);
    expect(store.hasKey("other title")).toBe(false);
    expect(store.tryReserveKey(null)).toBe(true);
    expect(store.keySize).toBe(1);
    store.forgetWithKey(1, "alpha title");
    expect(store.tryReserveWithKey(2, "alpha title")).toBe(true);
  });
});

describe("SaucePicker dedupe + filtered + similar", () => {
  it("legacy pool draws dedupe by title key across ids", async () => {
    const client = new FakeClient();
    client.queue = [
      titled(1, "[Group] A Very Long Story Title [English]"),
      titled(2, "[Other] A Very Long Story Title [English] [Decensored]"),
      titled(3, "[Group] A Different Long Story [English]"),
    ];
    const { picker } = makePicker(client);
    expect((await picker.next()).id).toBe(1);
    expect((await picker.next()).id).toBe(3);
  });

  it("kill switch restores legacy (no title dedupe)", async () => {
    const client = new FakeClient();
    client.queue = [
      titled(1, "[Group] A Very Long Story Title [English]"),
      titled(2, "[Other] A Very Long Story Title [English]"),
    ];
    const { picker } = makePicker(client, { feedQualityEnabled: false });
    expect((await picker.next()).id).toBe(1);
    expect((await picker.next()).id).toBe(2);
  });

  it("filtered pick bypasses detail, compiles query, lazy pageCount", async () => {
    const client = new FakeClient();
    client.queue = [titled(9, "Filtered Long Title Here")];
    client.details.set(9, new Error("detail must not be fetched"));
    const { picker } = makePicker(client);
    const served = await picker.next("random", null, {
      filters: { includeTags: ["maid"], language: "japanese", minPages: 10 },
    });
    expect(served.id).toBe(9);
    expect(served.pageCount).toBeNull();
    expect(client.queryCalls).toEqual([
      'language:japanese tag:"maid" pages:>=10',
    ]);
  });

  it("detail language check is language-aware on legacy path", async () => {
    const client = new FakeClient();
    client.queue = [summary(1), summary(2)];
    client.details.set(1, detail(1, ["japanese"]));
    client.details.set(2, detail(2, ["english"]));
    const { picker } = makePicker(client);
    expect((await picker.next()).id).toBe(2);
  });

  it("similar plan drains tiers in order, seed key excluded by session", async () => {
    const client = new FakeClient();
    const seedTitle = "[Group] Seed Work Long Title (Parody) [English]";
    client.details.set(
      100,
      detail(100, ["english"], 2, [
        { type: "artist", name: "some artist" },
        { type: "parody", name: "some parody" },
        { type: "tag", name: "maid" },
        { type: "tag", name: "glasses" },
      ], seedTitle),
    );
    const tiers = buildSimilarTierQueries(client.details.get(100) as GalleryDetail, undefined);
    expect(tiers.length).toBeGreaterThanOrEqual(2);
    client.queryQueues.set(tiers[0], [
      titled(101, "[Other] Seed Work Long Title [English]"), // re-upload
      titled(102, "Tier One Similar Long Title"),
      new SearchPoolExhaustedError(),
    ]);
    client.queryQueues.set(tiers[1], [
      titled(103, "Tier Two Similar Long Title"),
      ...Array.from({ length: 12 }, (_u, i) =>
        titled(110 + i, `Tier Two Filler Long Title ${i}`),
      ),
    ]);
    const { picker } = makePicker(client);
    const manager = new FeedSessionManager({
      nhentai: picker,
      hanime: picker,
      hentaihaven: picker,
      settings: createSettings(),
      clock: new FakeClock().clock,
      logger: silentLogger,
    });
    const out = await manager.create({
      source: "nhentai",
      mode: "popular", // forced to random for similar
      n: 5,
      excludeIds: [],
      similarTo: { id: 100 },
    });
    expect(out.mode).toBe("random");
    expect(out.similarTo).toEqual({ id: 100 });
    const ids = out.cards.map((c) => c.item.id);
    expect(ids).not.toContain(100);
    expect(ids).not.toContain(101); // seed re-upload blocked by key
    expect(ids).toContain(102);
    expect(client.queryCalls[0]).toBe(tiers[0]);
    await flush();
  });

  it("seed 404 and tagless seed fail create with no session", async () => {
    const client = new FakeClient();
    client.details.set(404, new ResourceNotFoundError());
    client.details.set(7, detail(7));
    const { picker } = makePicker(client);
    const manager = new FeedSessionManager({
      nhentai: picker,
      hanime: picker,
      hentaihaven: picker,
      settings: createSettings(),
      logger: silentLogger,
    });
    await expect(
      manager.create({
        source: "nhentai",
        mode: "random",
        n: 5,
        excludeIds: [],
        similarTo: { id: 404 },
      }),
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(
      manager.create({
        source: "nhentai",
        mode: "random",
        n: 5,
        excludeIds: [],
        similarTo: { id: 7 },
      }),
    ).rejects.toMatchObject({ statusCode: 422 });
    expect(manager.sessionCount).toBe(0);
  });

  it("all tiers empty -> create fails honestly, no session", async () => {
    const client = new FakeClient();
    client.details.set(
      100,
      detail(100, ["english"], 2, [{ type: "artist", name: "some artist" }]),
    );
    client.queue = [new SearchPoolExhaustedError()];
    const { picker } = makePicker(client);
    const manager = new FeedSessionManager({
      nhentai: picker,
      hanime: picker,
      hentaihaven: picker,
      settings: createSettings(),
      logger: silentLogger,
    });
    await expect(
      manager.create({
        source: "nhentai",
        mode: "random",
        n: 5,
        excludeIds: [],
        similarTo: { id: 100 },
      }),
    ).rejects.toMatchObject({ statusCode: 502 });
    expect(manager.sessionCount).toBe(0);
  });
});

function item(id: number, title = `Gallery ${id}`): FeedItem {
  return {
    id,
    title,
    url: `https://nhentai.net/g/${id}/`,
    firstImageUrl: null,
    thumbnailUrl: null,
    pageCount: null,
  };
}

class StubSource implements FeedCandidateSource {
  nextId = 1;
  optionsSeen: Array<unknown> = [];
  handler: ((n: number) => FeedItem[]) | null = null;
  async batch(n: number, _mode: FeedMode, options?: unknown) {
    this.optionsSeen.push(options);
    if (this.handler) return { items: this.handler(n), errors: 0 };
    return {
      items: Array.from({ length: n }, () => item(this.nextId++)),
      errors: 0,
    };
  }
}

function makeManager(settings: Partial<Settings> = {}) {
  const nhentai = new StubSource();
  const hanime = new StubSource();
  hanime.nextId = 5001;
  const manager = new FeedSessionManager({
    nhentai,
    hanime,
    hentaihaven: hanime,
    settings: createSettings(settings),
    logger: silentLogger,
  });
  return { manager, nhentai, hanime };
}

describe("FeedSessionManager feed quality", () => {
  it("session seenKeys blocks re-upload ids", async () => {
    const { manager, nhentai } = makeManager();
    let call = 0;
    nhentai.handler = (n) => {
      call += 1;
      if (call === 1) {
        return [
          item(1, "[A] Same Long Work Title [English]"),
          item(2, "[B] Same Long Work Title [English]"),
          ...Array.from({ length: n - 2 }, (_u, i) =>
            item(10 + i, `Unique Long Work Title ${i}`),
          ),
        ];
      }
      return Array.from({ length: n }, (_u, i) =>
        item(100 + call * 20 + i, `More Unique Long Title ${call}-${i}`),
      );
    };
    const out = await manager.create({
      source: "nhentai",
      mode: "random",
      n: 5,
      excludeIds: [],
    });
    const ids = out.cards.map((c) => c.item.id);
    expect(ids).toContain(1);
    expect(ids).not.toContain(2);
    await flush();
  });

  it("echoes window/filters only when requested; passes options to source", async () => {
    const { manager, nhentai } = makeManager();
    const legacy = await manager.create({
      source: "nhentai",
      mode: "popular",
      n: 3,
      excludeIds: [],
    });
    expect(legacy.popularWindow).toBeUndefined();
    expect(legacy.appliedFilters).toBeUndefined();
    const filtered = await manager.create({
      source: "nhentai",
      mode: "popular",
      n: 3,
      excludeIds: [],
      popularWindow: "month",
      filters: { includeTags: ["maid"] },
    });
    expect(filtered.popularWindow).toBe("month");
    expect(filtered.appliedFilters).toEqual({ includeTags: ["maid"] });
    expect(nhentai.optionsSeen.at(-1)).toMatchObject({
      window: "month",
      filters: { includeTags: ["maid"] },
    });
    await flush();
  });

  it("kill switch: new params 503, legacy create untouched", async () => {
    const { manager } = makeManager({ feedQualityEnabled: false });
    await expect(
      manager.create({
        source: "nhentai",
        mode: "random",
        n: 3,
        excludeIds: [],
        filters: { includeTags: ["maid"] },
      }),
    ).rejects.toMatchObject({ statusCode: 503 });
    await expect(
      manager.create({
        source: "nhentai",
        mode: "popular",
        n: 3,
        excludeIds: [],
        popularWindow: "today",
      }),
    ).rejects.toBeInstanceOf(HttpError);
    await expect(
      manager.create({
        source: "nhentai",
        mode: "random",
        n: 3,
        excludeIds: [],
      }),
    ).resolves.toMatchObject({ state: "ready" });
    await flush();
  });

  it("semantic violations are 422 for direct callers", async () => {
    const { manager } = makeManager();
    await expect(
      manager.create({
        source: "hanime",
        mode: "random",
        n: 3,
        excludeIds: [],
        filters: { minPages: 5 },
      }),
    ).rejects.toMatchObject({ statusCode: 422 });
  });

  it("finite source exhaustion surfaces as exhausted state", async () => {
    const { manager, nhentai } = makeManager();
    nhentai.handler = () => {
      throw new FeedExhaustedError();
    };
    await expect(
      manager.create({
        source: "nhentai",
        mode: "random",
        n: 3,
        excludeIds: [],
        filters: { includeTags: ["maid"] },
      }),
    ).rejects.toMatchObject({ statusCode: 502 });
    expect(manager.sessionCount).toBe(0);
  });
});

function hanimePayload() {
  const brands = ["Stub Studio", "Other Studio"];
  return {
    data: Array.from({ length: 20 }, (_u, i) => ({
      id: 100 + i,
      name: `Video Title Number ${100 + i}`,
      slug: `video-${100 + i}`,
      views: (20 - i) * 1000,
      likes: i,
      poster_url: `https://img.example/${100 + i}-poster.jpg`,
      cover_url: `https://img.example/${100 + i}-cover.jpg`,
      brand: brands[i % 2],
      tags: i % 3 === 0 ? ["maid", "glasses"] : i % 3 === 1 ? ["maid"] : ["sister"],
    })),
  };
}

class HanimeTransport implements UpstreamTransport {
  async get(): Promise<TransportResponse> {
    return {
      statusCode: 200,
      headers: {},
      content: new TextEncoder().encode(JSON.stringify(hanimePayload())),
    };
  }
}

function makeHanime() {
  return new HanimePicker({
    http: new JsonHttpClient({
      transport: new HanimeTransport(),
      budgetRatePerMinute: 100_000,
      budgetBurst: 10_000,
      logger: silentLogger,
      sleep: async () => {},
    }),
    indexUrl: "https://guest.example/api/v11/search_hvs",
    logger: silentLogger,
    random: () => 0.5,
  });
}

describe("Hanime filters + similar", () => {
  it("tag/brand filters are local and finite", async () => {
    const picker = makeHanime();
    const batch = await picker.batch(10, "popular", {
      filters: { includeTags: ["maid"], brand: "stub studio" },
    });
    expect(batch.items.length).toBeGreaterThan(0);
    for (const entry of batch.items) {
      expect(entry.brand).toBe("Stub Studio");
      expect(entry.tags).toContain("maid");
    }
    const drained = await picker.batch(10, "popular", {
      filters: { includeTags: ["maid"], brand: "stub studio" },
    });
    expect(drained.exhausted).toBe(true);
    const none = await picker.batch(5, "random", {
      filters: { includeTags: ["nonexistent"] },
    });
    expect(none.items).toEqual([]);
    expect(none.exhausted).toBe(true);
  });

  it("window other than all is 422", async () => {
    const picker = makeHanime();
    await expect(picker.nextSingle("popular", "today")).rejects.toMatchObject({
      statusCode: 422,
    });
    await expect(picker.nextSingle("popular", "all")).resolves.toMatchObject({
      kind: "hanime",
    });
  });

  it("similar ranks shared tags + brand, excludes seed, 404s unknown", async () => {
    const picker = makeHanime();
    // Seed 100: Stub Studio, tags maid+glasses.
    const { seedKey, plan } = await picker.createSimilarPlan(100);
    expect(seedKey).not.toBeNull();
    const batch = await plan.nextBatch(5);
    expect(batch.items.map((i) => i.id)).not.toContain(100);
    const first = batch.items[0];
    expect("brand" in first && first.brand).toBe("Stub Studio");
    expect("tags" in first && first.tags).toContain("maid");
    await expect(picker.createSimilarPlan(99999)).rejects.toMatchObject({
      statusCode: 404,
    });
  });

  it("hanime session with filters echoes appliedFilters", async () => {
    const hanime = makeHanime();
    const manager = new FeedSessionManager({
      nhentai: new StubSource(),
      hanime,
      hentaihaven: hanime,
      settings: createSettings(),
      logger: silentLogger,
    });
    const out = await manager.create({
      source: "hanime",
      mode: "popular",
      n: 3,
      excludeIds: [],
      popularWindow: "all",
      filters: { brand: "other studio" },
    });
    expect(out.popularWindow).toBe("all");
    expect(out.appliedFilters).toEqual({ brand: "other studio" });
    for (const card of out.cards) {
      expect("brand" in card.item && card.item.brand).toBe("Other Studio");
    }
    await flush();
  });
});

describe("legacy window routes", () => {
  let app: SauceApp | null = null;
  let base = "";
  async function start(settings: Partial<Settings> = {}) {
    const client = new FakeClient();
    client.queue = Array.from({ length: 100 }, (_u, i) =>
      titled(i + 1, `Legacy Long Title Number ${i + 1}`),
    );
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
    return client;
  }
  afterEach(async () => {
    await app?.close();
    app = null;
  });

  it("?window= works with popular, 422 with random / hanime / bad value", async () => {
    const client = await start();
    const ok = await fetch(`${base}/api/sauce/batch?mode=popular&window=month&n=2`);
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["errors", "items"]);
    expect(client.windows).toContain("month");
    expect(
      (await fetch(`${base}/api/sauce/next?mode=random&window=today`)).status,
    ).toBe(422);
    expect(
      (await fetch(`${base}/api/sauce/next?source=hanime&mode=popular&window=today`))
        .status,
    ).toBe(422);
    expect(
      (await fetch(`${base}/api/sauce/next?mode=popular&window=year`)).status,
    ).toBe(422);
    // Legacy without window unchanged.
    expect((await fetch(`${base}/api/sauce/next`)).status).toBe(200);
  });

  it("kill switch rejects window, legacy untouched", async () => {
    await start({ feedQualityEnabled: false });
    expect(
      (await fetch(`${base}/api/sauce/next?mode=popular&window=today`)).status,
    ).toBe(503);
    expect((await fetch(`${base}/api/sauce/next?mode=popular`)).status).toBe(200);
    const created = await fetch(`${base}/api/feed`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filters: { includeTags: ["maid"] } }),
    });
    expect(created.status).toBe(503);
  });

  it("feed create validation 422 shape for new fields", async () => {
    await start();
    const res = await fetch(`${base}/api/feed`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        source: "hanime",
        filters: { language: "english" },
      }),
    });
    expect(res.status).toBe(422);
    const body = (await res.json()) as {
      detail: Array<{ loc: unknown[]; msg: string }>;
    };
    expect(body.detail[0].loc).toEqual(["body", "filters", "language"]);
  });
});

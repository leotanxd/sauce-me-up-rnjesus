import { describe, expect, it } from "vitest";
import { createSettings } from "../../src/server/config.js";
import { silentLogger } from "../../src/server/http/request-context.js";
import { Metrics } from "../../src/server/metrics.js";
import { SaucePicker } from "../../src/server/picker.js";
import { DetailCache, RecentServedStore } from "../../src/server/stores.js";
import {
  CatalogueIndex,
  type CatalogueHttp,
} from "../../src/server/upstream/catalogue-index.js";
import { ResourceNotFoundError } from "../../src/server/upstream/errors.js";
import { JsonHttpClient } from "../../src/server/upstream/http-client.js";
import { FakeClient, FakeClock, summary } from "./helpers.js";

function searchPayload(ids: number[], numPages = 8000) {
  return {
    num_pages: numPages,
    result: ids.map((id) => ({
      id,
      english_title: `Gallery ${id}`,
      media_id: String(9000 + id),
      thumbnail: `galleries/${9000 + id}/thumb.jpg`,
      cover: `galleries/${9000 + id}/cover.jpg`,
    })),
  };
}

class FakeCatalogueHttp implements CatalogueHttp {
  calls: string[] = [];
  budget = 5;
  cooldown = 0;
  lastWait = -Infinity;
  failWith: Error | null = null;
  /** page -> ids; default: 25 ids derived from the page number. */
  pages = new Map<string, number[]>();

  async getJson(url: string): Promise<unknown> {
    this.calls.push(url);
    if (this.failWith) throw this.failWith;
    const parsed = new URL(url);
    const page = Number(parsed.searchParams.get("page") ?? "1");
    const mode = parsed.searchParams.get("sort") ? "popular" : "random";
    const ids =
      this.pages.get(`${mode}:${page}`) ??
      Array.from({ length: 25 }, (_u, i) => page * 1000 + i);
    return searchPayload(ids);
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

function makeIndex(
  http = new FakeCatalogueHttp(),
  clock = new FakeClock(),
  options: Record<string, unknown> = {},
) {
  const metrics = new Metrics(clock.clock);
  const index = new CatalogueIndex(http, {
    metrics,
    clock: clock.clock,
    logger: silentLogger,
    random: () => 0.5,
    scheduleDelay: () => () => {},
    ...options,
  });
  return { index, http, clock, metrics };
}

describe("CatalogueIndex ingest/draw", () => {
  it("dedupes by id, refreshes fetchedAt, popular also joins random", () => {
    const { index, clock } = makeIndex(new FakeCatalogueHttp(), new FakeClock(), {
      minEntries: 1,
    });
    index.ingest("popular", [summary(1), summary(2)], { page: 1 });
    expect(index.size("popular")).toBe(2);
    expect(index.size("random")).toBe(2);
    clock.advance(100);
    index.ingest("popular", [summary(1)], { page: 1 });
    expect(index.size("popular")).toBe(2);
    const drawn = index.draw("popular", () => true);
    expect(drawn?.id).toBe(1); // rank order kept
  });

  it("evicts oldest above target, reserved entries last", () => {
    const reserved = new Set([1]);
    const { index, clock } = makeIndex(new FakeCatalogueHttp(), new FakeClock(), {
      randomTarget: 3,
      isReserved: (id: number) => reserved.has(id),
    });
    index.ingest("random", [summary(1), summary(2), summary(3)]);
    clock.advance(10);
    index.ingest("random", [summary(4)]);
    expect(index.size("random")).toBe(3);
    expect(index.has("random", 1)).toBe(true); // reserved survives
    expect(index.has("random", 2)).toBe(false); // oldest unreserved evicted
  });

  it("draw is gated by enabled + minimum size; rejected ids stay available", () => {
    const { index } = makeIndex(new FakeCatalogueHttp(), new FakeClock(), {
      minEntries: 3,
    });
    index.ingest("random", [summary(1), summary(2)]);
    expect(index.draw("random", () => true)).toBeNull();
    index.ingest("random", [summary(3)]);
    const reserved = new Set<number>();
    const first = index.draw("random", (entry) => {
      if (reserved.has(entry.id)) return false;
      reserved.add(entry.id);
      return true;
    });
    expect(first).not.toBeNull();
    const second = index.draw("random", (entry) => {
      if (reserved.has(entry.id)) return false;
      reserved.add(entry.id);
      return true;
    });
    expect(second?.id).not.toBe(first?.id);
    // Everything reserved -> null (caller falls back to SearchPool).
    reserved.add(1).add(2).add(3);
    expect(index.draw("random", (entry) => !reserved.has(entry.id))).toBeNull();

    const { index: disabled } = makeIndex(
      new FakeCatalogueHttp(),
      new FakeClock(),
      { enabled: false, minEntries: 1 },
    );
    disabled.ingest("random", [summary(9)]);
    expect(disabled.draw("random", () => true)).toBeNull();
    expect(disabled.needsSampling("random")).toBe(false);
  });

  it("popular draws walk rank order and skip reserved", () => {
    const { index } = makeIndex(new FakeCatalogueHttp(), new FakeClock(), {
      minEntries: 1,
    });
    index.ingest("popular", [summary(10), summary(11), summary(12)], {
      page: 1,
    });
    const reserved = new Set([10]);
    const accept = (entry: { id: number }) => {
      if (reserved.has(entry.id)) return false;
      reserved.add(entry.id);
      return true;
    };
    expect(index.draw("popular", accept)?.id).toBe(11);
    expect(index.draw("popular", accept)?.id).toBe(12);
    expect(index.draw("popular", accept)).toBeNull();
  });

  it("serves fresh entries first, stale only when nothing fresh is accepted", () => {
    const clock = new FakeClock();
    const { index } = makeIndex(new FakeCatalogueHttp(), clock, {
      minEntries: 1,
      popularTtlSeconds: 3600,
    });
    index.ingest("popular", [summary(1), summary(2)], { page: 1 });
    clock.advance(7200); // both stale
    index.ingest("popular", [summary(2)], { page: 1 }); // refresh #2 (rank 0)
    // Fresh #2 is served before stale #1 despite rank order.
    expect(index.draw("popular", () => true)?.id).toBe(2);
    // With #2 reserved, stale #1 still serves (stale-on-error).
    const reserved = new Set([2]);
    expect(
      index.draw("popular", (entry) => !reserved.has(entry.id))?.id,
    ).toBe(1);
  });
});

describe("CatalogueIndex sampler", () => {
  it("warmUp seeds page 1 per mode and learns num_pages", async () => {
    const { index, http } = makeIndex();
    await index.warmUp();
    expect(index.size("random")).toBe(25);
    // Popular page 1 (ids 1000..1024) also joined random: dedupe.
    expect(index.size("popular")).toBe(25);
    expect(index.numPages("random")).toBe(8000);
    expect(http.calls).toHaveLength(2);
    // Default minEntries is at/below the warm-up seed, so the
    // index serves from boot in both modes (no legacy detail
    // token per card while the sampler fills the deck).
    expect(index.draw("random", () => true)).not.toBeNull();
    expect(index.draw("popular", () => true)).not.toBeNull();
    expect(createSettings().catalogueMinEntries).toBeLessThanOrEqual(25);
  });

  it("cold channels get sampler priority; warm channels spend only spare budget", async () => {
    const clock = new FakeClock();
    const { index, http } = makeIndex(new FakeCatalogueHttp(), clock);
    // Cooldown always blocks, even cold.
    http.cooldown = 30;
    expect(await index.sampleOnce()).toBe(false);
    http.cooldown = 0;
    // Cold bucket floor is 2 (leaves a token for picks).
    http.budget = 1;
    expect(await index.sampleOnce()).toBe(false);
    http.budget = 2;
    // Cold is exempt from the 60s pick-waited gate: the legacy
    // picks caused by a cold index must not starve the sampler.
    http.lastWait = clock.now - 10;
    expect(await index.sampleOnce()).toBe(true);
    expect(http.calls).toHaveLength(1);
    // Popular head is sampled first.
    expect(http.calls[0]).toContain("sort=popular-week");
  });

  it("warm channels keep the spare-budget gates", async () => {
    const clock = new FakeClock();
    const { index, http } = makeIndex(new FakeCatalogueHttp(), clock, {
      samplerColdTargetEntries: 25,
    });
    // Fill both legacy channels past the cold target (popular
    // ingest also joins random).
    index.ingest(
      "popular",
      Array.from({ length: 25 }, (_u, i) => summary(1000 + i)),
      { page: 1 },
    );
    http.budget = 2; // below the warm >=3 floor
    expect(await index.sampleOnce()).toBe(false);
    http.budget = 5;
    http.lastWait = clock.now - 10; // a pick waited 10s ago
    expect(await index.sampleOnce()).toBe(false);
    expect(http.calls).toHaveLength(0);
    http.lastWait = clock.now - 61;
    expect(await index.sampleOnce()).toBe(true);
    expect(http.calls).toHaveLength(1);
  });

  it("cold sampler rate cap is 6/min, warm cap 2/min", async () => {
    const clock = new FakeClock();
    const { index, http } = makeIndex(new FakeCatalogueHttp(), clock, {
      popularTarget: 25,
    });
    // Popular fills to target on page 1; random stays cold, so
    // the cold cap (6) governs until the window fills.
    for (let i = 0; i < 6; i += 1) {
      expect(await index.sampleOnce()).toBe(true);
    }
    expect(await index.sampleOnce()).toBe(false); // cold rate cap
    expect(http.calls).toHaveLength(6);
    clock.advance(61);
    expect(await index.sampleOnce()).toBe(true);
  });

  it("empty random page retries once on a different page", async () => {
    const clock = new FakeClock();
    const http = new FakeCatalogueHttp();
    const { index } = makeIndex(http, clock, { popularTarget: 0 });
    index.ingest("random", [summary(1)], { numPages: 10 });
    // random()=0.5 -> page 6 first; make it empty, retry page 5.
    http.pages.set("random:6", []);
    expect(await index.sampleOnce()).toBe(true);
    expect(http.calls).toHaveLength(2);
    expect(index.size("random")).toBeGreaterThan(1);
  });

  it("sampler failure never throws and stale entries keep serving", async () => {
    const clock = new FakeClock();
    const http = new FakeCatalogueHttp();
    const { index } = makeIndex(http, clock, { minEntries: 1 });
    index.ingest("random", [summary(7)]);
    http.failWith = new Error("upstream down");
    expect(await index.sampleOnce()).toBe(false);
    expect(index.draw("random", () => true)?.id).toBe(7);
  });
});

describe("picker serve-from-index", () => {
  function makePickerWithIndex(minEntries = 2) {
    const clock = new FakeClock();
    const client = new FakeClient();
    const { index } = makeIndex(new FakeCatalogueHttp(), clock, {
      minEntries,
    });
    const recent = new RecentServedStore(1000);
    const picker = new SaucePicker({
      client,
      catalogue: index,
      recent,
      details: new DetailCache(300, 128, clock.clock),
      settings: createSettings(),
      metrics: new Metrics(clock.clock),
      clock: clock.clock,
      logger: silentLogger,
    });
    return { picker, client, index, recent, clock };
  }

  it("serves from index metadata with lazy detail (pageCount null)", async () => {
    const { picker, client, index, recent } = makePickerWithIndex();
    index.ingest("random", [summary(101), summary(102)]);
    let detailCalls = 0;
    const original = client.getGalleryDetails.bind(client);
    client.getGalleryDetails = async (id) => {
      detailCalls += 1;
      return original(id);
    };
    const served = await picker.next("random");
    expect(detailCalls).toBe(0);
    expect(served.pageCount).toBeNull();
    expect(served.title).toBe(`Gallery ${served.id}`);
    expect(served.firstImageUrl).toContain("cover.jpg");
    expect(served.thumbnailUrl).toContain("thumb.jpg");
    expect(recent.has(served.id)).toBe(true);
    expect(client.queue).toHaveLength(0); // no SearchPool draw either
  });

  it("falls back to the legacy pool+detail path when the index is small", async () => {
    const { picker, client, index } = makePickerWithIndex(100);
    index.ingest("random", [summary(101)]);
    client.queue = [summary(555)];
    const served = await picker.next("random");
    expect(served.id).toBe(555);
    expect(served.pageCount).toBe(2); // detail-verified legacy shape
  });

  it("pages() 404 evicts the entry from the index", async () => {
    const { picker, client, index } = makePickerWithIndex();
    index.ingest("random", [summary(101), summary(102)]);
    client.details.set(101, new ResourceNotFoundError());
    await expect(picker.pages(101)).rejects.toMatchObject({
      statusCode: 404,
    });
    expect(index.has("random", 101)).toBe(false);
  });
});

describe("JsonHttpClient budget peek", () => {
  it("budgetLevel peeks without consuming; cooldownRemaining is 0 when clear", () => {
    const clock = new FakeClock();
    const http = new JsonHttpClient({
      budgetRatePerMinute: 15,
      budgetBurst: 5,
      clock: clock.clock,
      logger: silentLogger,
    });
    expect(http.budgetLevel()).toBe(5);
    expect(http.budgetLevel()).toBe(5);
    expect(http.cooldownRemaining()).toBe(0);
    expect(http.lastBudgetWaitAt()).toBe(-Infinity);
  });
});

describe("kill switches (env)", () => {
  it("CATALOGUE_INDEX_ENABLED=0 / FEED_SESSIONS_ENABLED=0 via createSettings", () => {
    const prevCatalogue = process.env.CATALOGUE_INDEX_ENABLED;
    const prevFeed = process.env.FEED_SESSIONS_ENABLED;
    try {
      process.env.CATALOGUE_INDEX_ENABLED = "0";
      process.env.FEED_SESSIONS_ENABLED = "0";
      const settings = createSettings();
      expect(settings.catalogueIndexEnabled).toBe(false);
      expect(settings.feedSessionsEnabled).toBe(false);
      // Explicit overrides win over the environment.
      expect(
        createSettings({ catalogueIndexEnabled: true }).catalogueIndexEnabled,
      ).toBe(true);
    } finally {
      if (prevCatalogue === undefined) delete process.env.CATALOGUE_INDEX_ENABLED;
      else process.env.CATALOGUE_INDEX_ENABLED = prevCatalogue;
      if (prevFeed === undefined) delete process.env.FEED_SESSIONS_ENABLED;
      else process.env.FEED_SESSIONS_ENABLED = prevFeed;
    }
  });
});

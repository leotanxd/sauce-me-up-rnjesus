import { describe, expect, it } from "vitest";
import { silentLogger } from "../../src/server/http/request-context.js";
import { Metrics } from "../../src/server/metrics.js";
import { SearchPool } from "../../src/server/upstream/pools.js";
import { FakeClock, FakeClient, deferred, flush, makePicker } from "./helpers.js";

function payload(ids: number[], numPages: unknown = 1) {
  return {
    num_pages: numPages,
    result: ids.map((id) => ({
      id,
      english_title: `G${id}`,
      thumbnail: `g/${id}/thumb.jpg`,
    })),
  };
}

function pageOf(url: string): number {
  return Number(new URL(url).searchParams.get("page"));
}

describe("SearchPool cold start and draining", () => {
  it("pool drains a page before refetching", async () => {
    let fetches = 0;
    const pool = new SearchPool(
      {
        async getJson() {
          fetches += 1;
          return payload([1, 2, 3]);
        },
      },
      { lowWaterMark: 0, random: () => 0, logger: silentLogger },
    );
    const ids = [
      (await pool.next()).id,
      (await pool.next()).id,
      (await pool.next()).id,
    ];
    expect(new Set(ids)).toEqual(new Set([1, 2, 3]));
    expect(fetches).toBe(1);
    await pool.next();
    expect(fetches).toBe(2);
  });

  it("cold start multi-page discards page 1 and pools a random page", async () => {
    const pages: number[] = [];
    const pool = new SearchPool(
      {
        async getJson(url: string) {
          pages.push(pageOf(url));
          return pageOf(url) === 1 ? payload([1], 3) : payload([8, 9], 3);
        },
      },
      { lowWaterMark: 0, random: () => 0.99, logger: silentLogger },
    );
    const item = await pool.next();
    expect([8, 9]).toContain(item.id);
    expect(pages).toEqual([1, 3]);
  });

  it("cold start single-page catalogue pools page 1", async () => {
    const pages: number[] = [];
    const pool = new SearchPool(
      {
        async getJson(url: string) {
          pages.push(pageOf(url));
          return payload([4, 5], 1);
        },
      },
      { lowWaterMark: 0, random: () => 0, logger: silentLogger },
    );
    expect([4, 5]).toContain((await pool.next()).id);
    expect(pages).toEqual([1]);
  });

  it("cold start invalid num_pages serves the learning page", async () => {
    for (const numPages of ["banana", 0, -2, null, undefined]) {
      let fetches = 0;
      const pool = new SearchPool(
        {
          async getJson() {
            fetches += 1;
            return payload([6], numPages);
          },
        },
        { lowWaterMark: 0, random: () => 0, logger: silentLogger },
      );
      await expect(pool.next()).resolves.toMatchObject({ id: 6 });
      expect(fetches).toBe(1);
    }
  });

  it("restart lifetimes never open with page one when catalogue has many pages", async () => {
    for (const roll of [0.4, 0.6, 0.8, 0.99]) {
      const pages: number[] = [];
      const pool = new SearchPool(
        {
          async getJson(url: string) {
            pages.push(pageOf(url));
            return payload([pageOf(url) * 10], 5);
          },
        },
        { lowWaterMark: 0, random: () => roll, logger: silentLogger },
      );
      const item = await pool.next();
      expect(item.id).not.toBe(10);
      expect(pages[0]).toBe(1); // learning fetch only
      expect(pages[1]).toBeGreaterThan(1);
    }
  });

  it("empty random page tries a second distinct random page before page one", async () => {
    const pages: number[] = [];
    const pool = new SearchPool(
      {
        async getJson(url: string) {
          const page = pageOf(url);
          pages.push(page);
          if (page === 3) return payload([], 3);
          return payload([page * 10], 3);
        },
      },
      { lowWaterMark: 0, random: () => 0.99, logger: silentLogger },
    );
    await expect(pool.next()).resolves.toMatchObject({ id: 20 });
    expect(pages).toEqual([1, 3, 2]);
  });

  it("empty random pages fall back to page one", async () => {
    const pages: number[] = [];
    const pool = new SearchPool(
      {
        async getJson(url: string) {
          const page = pageOf(url);
          pages.push(page);
          return page === 1 ? payload([10], 3) : payload([], 3);
        },
      },
      { lowWaterMark: 0, random: () => 0.99, logger: silentLogger },
    );
    await expect(pool.next()).resolves.toMatchObject({ id: 10 });
    expect(pages).toEqual([1, 3, 2, 1]);
  });

  it("items with unusable ids are dropped at parse", async () => {
    const pool = new SearchPool(
      {
        async getJson() {
          return {
            num_pages: 1,
            result: [
              { id: "banana", english_title: "bad" },
              { english_title: "missing" },
              null,
              { id: 5, english_title: "G5", thumbnail: "g/5/thumb.jpg" },
            ],
          };
        },
      },
      { lowWaterMark: 0, random: () => 0, logger: silentLogger },
    );
    await expect(pool.next()).resolves.toMatchObject({ id: 5 });
  });

  it("modes have independent pools and sorts", async () => {
    const urls: string[] = [];
    const pool = new SearchPool(
      {
        async getJson(url: string) {
          urls.push(url);
          return url.includes("sort=popular-week")
            ? payload([100, 101])
            : payload([1, 2]);
        },
      },
      { lowWaterMark: 0, random: () => 0, logger: silentLogger },
    );
    await pool.next("random");
    await pool.next("popular");
    await pool.next("random");
    await pool.next("popular");
    expect(urls).toHaveLength(2); // each mode fetched exactly once
    expect(urls[0]).not.toContain("sort=");
    expect(urls[1]).toContain("sort=popular-week");
  });
});

describe("SearchPool background refill", () => {
  function scheduledPool(fetchImpl: (call: number) => Promise<unknown>) {
    const scheduled: Array<() => Promise<void>> = [];
    let calls = 0;
    const clock = new FakeClock();
    const metrics = new Metrics(clock.clock);
    const pool = new SearchPool(
      {
        async getJson() {
          calls += 1;
          return fetchImpl(calls);
        },
      },
      {
        lowWaterMark: 2,
        random: () => 0,
        logger: silentLogger,
        metrics,
        scheduleBackground: (task) => scheduled.push(task),
      },
    );
    return { pool, scheduled, metrics, calls: () => calls };
  }

  it("low water triggers exactly one background refill and success tops up", async () => {
    const { pool, scheduled, metrics } = scheduledPool(async (call) =>
      payload(call === 1 ? [1, 2, 3] : [4, 5, 6]),
    );
    await pool.next();
    expect(scheduled).toHaveLength(0);
    await pool.next(); // pool drops below low-water
    expect(scheduled).toHaveLength(1);
    await scheduled[0]();
    expect(metrics.snapshot().counters["pool.background_refills.random"]).toBe(1);
    const ids = new Set<number>();
    for (let i = 0; i < 4; i += 1) ids.add((await pool.next()).id);
    expect(ids.size).toBe(4);
  });

  it("background refill failure leaves pool usable and clears its mark", async () => {
    const { pool, scheduled } = scheduledPool(async (call) => {
      if (call === 2) throw new Error("refill down");
      return payload([1, 2, 3]);
    });
    await pool.next();
    await pool.next();
    expect(scheduled).toHaveLength(1);
    await scheduled[0](); // fails, swallowed
    // Remaining pooled item still serves, and a fresh background
    // refill is scheduled because the mark was handed back.
    await expect(pool.next()).resolves.toMatchObject({ id: expect.any(Number) });
    expect(scheduled.length).toBeGreaterThanOrEqual(2);
  });

  it("background refill clears its mark on a base non-Error exception", async () => {
    const { pool, scheduled } = scheduledPool(async (call) => {
      if (call === 2) throw "base exception";
      return payload([1, 2, 3]);
    });
    await pool.next();
    await pool.next();
    await scheduled[0]();
    await pool.next();
    expect(scheduled.length).toBeGreaterThanOrEqual(2);
  });

  it("injected scheduler throws synchronously: mark handed back deterministically", async () => {
    let attempts = 0;
    const pool = new SearchPool(
      {
        async getJson() {
          return payload([1, 2, 3]);
        },
      },
      {
        lowWaterMark: 2,
        random: () => 0,
        logger: silentLogger,
        scheduleBackground: () => {
          attempts += 1;
          throw new Error("cannot start thread");
        },
      },
    );
    await pool.next();
    await expect(pool.next()).resolves.toMatchObject({ id: expect.any(Number) });
    expect(attempts).toBe(1);
    // Mark was handed back: the next low-water draw tries again
    // instead of believing a refill is running forever.
    await expect(pool.next()).resolves.toMatchObject({ id: expect.any(Number) });
    expect(attempts).toBe(2);
  });
});

describe("SearchPool waiters and single-flight refill", () => {
  it("other mode draws while one mode refills", async () => {
    const gate = deferred<unknown>();
    const pool = new SearchPool(
      {
        async getJson(url: string) {
          return url.includes("sort=popular-week") ? payload([100]) : gate.promise;
        },
      },
      { lowWaterMark: 0, random: () => 0, logger: silentLogger },
    );
    const randomDraw = pool.next("random");
    await flush();
    await expect(pool.next("popular")).resolves.toMatchObject({ id: 100 });
    gate.resolve(payload([1]));
    await expect(randomDraw).resolves.toMatchObject({ id: 1 });
  });

  it("concurrent waiters share one refill and get distinct items", async () => {
    const gate = deferred<unknown>();
    let fetches = 0;
    const pool = new SearchPool(
      {
        async getJson() {
          fetches += 1;
          return gate.promise;
        },
      },
      { lowWaterMark: 0, random: () => 0, logger: silentLogger },
    );
    const draws = [pool.next(), pool.next(), pool.next()];
    await flush();
    expect(fetches).toBe(1);
    gate.resolve(payload([1, 2, 3]));
    const items = await Promise.all(draws);
    expect(new Set(items.map((i) => i.id)).size).toBe(3);
    expect(fetches).toBe(1);
  });

  it("waiter is served when the refill lands before its deadline; no early serve", async () => {
    const gate = deferred<unknown>();
    const clock = new FakeClock();
    const pool = new SearchPool(
      {
        async getJson() {
          return gate.promise;
        },
      },
      { lowWaterMark: 0, random: () => 0, logger: silentLogger, clock: clock.clock },
    );
    const first = pool.next();
    let waiterSettled = false;
    const waiter = pool.next("random", clock.now + 5).then((item) => {
      waiterSettled = true;
      return item;
    });
    await flush();
    expect(waiterSettled).toBe(false); // spurious wake would serve early
    gate.resolve(payload([1, 2]));
    await expect(first).resolves.toMatchObject({ id: expect.any(Number) });
    await expect(waiter).resolves.toMatchObject({ id: expect.any(Number) });
  });

  it("waiter deadline expires while a refill is in flight", async () => {
    const gate = deferred<unknown>();
    const clock = new FakeClock();
    const pool = new SearchPool(
      {
        async getJson() {
          return gate.promise;
        },
      },
      { lowWaterMark: 0, random: () => 0, logger: silentLogger, clock: clock.clock },
    );
    const first = pool.next();
    await expect(pool.next("random", clock.now + 0.05)).rejects.toThrow(
      /deadline exceeded/,
    );
    gate.resolve(payload([1]));
    await expect(first).resolves.toMatchObject({ id: 1 });
  });

  it("refill failure wakes a waiter which refills and serves", async () => {
    let calls = 0;
    const gate = deferred<unknown>();
    const pool = new SearchPool(
      {
        async getJson() {
          calls += 1;
          return calls === 1 ? gate.promise : payload([7, 8]);
        },
      },
      { lowWaterMark: 0, random: () => 0, logger: silentLogger },
    );
    const first = pool.next();
    const waiter = pool.next();
    await flush();
    gate.reject(new Error("refill down"));
    await expect(first).rejects.toThrow("refill down");
    await expect(waiter).resolves.toMatchObject({ id: expect.any(Number) });
    expect(calls).toBe(2);
  });

  it("batch stays within its budget while a refill is blocked", async () => {
    const gate = deferred<unknown>();
    const pool = new SearchPool(
      {
        async getJson() {
          return gate.promise;
        },
      },
      { lowWaterMark: 0, random: () => 0, logger: silentLogger },
    );
    const client = new FakeClient();
    client.getRandomEnglishGallery = (deadline, mode) =>
      pool.next(mode ?? "random", deadline ?? null);
    const { picker } = makePicker(client, {
      batchConcurrency: 2,
      batchBudgetSeconds: 0.05,
      pickBudgetSeconds: 20,
    });
    const started = Date.now();
    await expect(picker.batch(2)).rejects.toMatchObject({ statusCode: 502 });
    expect(Date.now() - started).toBeLessThan(2000);
    gate.resolve(payload([1, 2]));
    await flush();
  });
});

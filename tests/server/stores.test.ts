import { describe, expect, it } from "vitest";
import { DetailCache, RecentServedStore } from "../../src/server/stores.js";
import { FakeClock, detail } from "./helpers.js";

describe("RecentServedStore", () => {
  it("remember and contains", () => {
    const store = new RecentServedStore(10);
    expect(store.has(1)).toBe(false);
    store.remember(1);
    expect(store.has(1)).toBe(true);
    expect(store.size).toBe(1);
  });

  it("duplicate remember is a noop and tryReserve is atomic", () => {
    const store = new RecentServedStore(10);
    expect(store.tryReserve(1)).toBe(true);
    expect(store.tryReserve(1)).toBe(false);
    store.remember(1);
    expect(store.size).toBe(1);
  });

  it("eviction drops the oldest from both structures", () => {
    const store = new RecentServedStore(3);
    for (const id of [1, 2, 3, 4]) store.remember(id);
    expect(store.has(1)).toBe(false);
    expect([2, 3, 4].every((id) => store.has(id))).toBe(true);
    expect(store.size).toBe(3);
    // The evicted ID can be reserved again.
    expect(store.tryReserve(1)).toBe(true);
    expect(store.has(2)).toBe(false);
  });

  it("forget releases a reservation; forget of unknown id is a noop", () => {
    const store = new RecentServedStore(10);
    store.remember(1);
    store.forget(1);
    expect(store.has(1)).toBe(false);
    expect(store.tryReserve(1)).toBe(true);
    store.forget(999);
    expect(store.size).toBe(1);
  });

  it("concurrent hammer stays consistent (synchronous atomicity)", async () => {
    const store = new RecentServedStore(100);
    const sameId = await Promise.all(
      Array.from({ length: 500 }, () =>
        Promise.resolve().then(() => store.tryReserve(42)),
      ),
    );
    expect(sameId.filter(Boolean)).toHaveLength(1);
    const unique = await Promise.all(
      Array.from({ length: 500 }, (_u, i) =>
        Promise.resolve().then(() => store.tryReserve(1000 + i)),
      ),
    );
    expect(unique.every(Boolean)).toBe(true);
    expect(store.size).toBe(100);
  });
});

describe("DetailCache", () => {
  it("detail cache hit before TTL and miss after", () => {
    const clock = new FakeClock();
    const cache = new DetailCache(10, 128, clock.clock);
    cache.put(1, detail(1));
    clock.advance(9);
    expect(cache.get(1)?.id).toBe(1);
    clock.advance(2);
    expect(cache.get(1)).toBeNull();
  });

  it("detail cache put at capacity evicts only the oldest", () => {
    const clock = new FakeClock();
    const cache = new DetailCache(300, 2, clock.clock);
    cache.put(1, detail(1));
    clock.advance(1);
    cache.put(2, detail(2));
    clock.advance(1);
    cache.put(3, detail(3));
    expect(cache.get(1)).toBeNull();
    expect(cache.get(2)?.id).toBe(2);
    expect(cache.get(3)?.id).toBe(3);
  });

  it("detail cache reput refreshes the eviction order", () => {
    const clock = new FakeClock();
    const cache = new DetailCache(300, 2, clock.clock);
    cache.put(1, detail(1));
    clock.advance(1);
    cache.put(2, detail(2));
    clock.advance(1);
    cache.put(1, detail(1)); // re-put: 1 is now newest
    clock.advance(1);
    cache.put(3, detail(3));
    expect(cache.get(2)).toBeNull();
    expect(cache.get(1)?.id).toBe(1);
    expect(cache.get(3)?.id).toBe(3);
  });

  it("get does not refresh eviction order (true stored-at LRU)", () => {
    const clock = new FakeClock();
    const cache = new DetailCache(300, 2, clock.clock);
    cache.put(1, detail(1));
    clock.advance(1);
    cache.put(2, detail(2));
    expect(cache.get(1)?.id).toBe(1);
    clock.advance(1);
    cache.put(3, detail(3));
    expect(cache.get(1)).toBeNull();
  });
});

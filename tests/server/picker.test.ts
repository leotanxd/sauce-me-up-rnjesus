import { describe, expect, it } from "vitest";
import { HttpError } from "../../src/server/http/errors.js";
import {
  ResourceNotFoundError,
  UpstreamBlocked,
  UpstreamTransientError,
} from "../../src/server/upstream/errors.js";
import { FakeClient, deferred, detail, flush, makePicker, summary } from "./helpers.js";

describe("SaucePicker.next", () => {
  it("serves verified English gallery and reserves it", async () => {
    const client = new FakeClient();
    client.queue = [summary(101)];
    const { picker, recent, metrics } = makePicker(client);
    await expect(picker.next()).resolves.toMatchObject({
      id: 101,
      title: "Gallery 101",
      pageCount: 2,
      firstImageUrl: "https://cdn.example/galleries/9101/1.jpg",
    });
    expect(recent.has(101)).toBe(true);
    expect(metrics.snapshot().counters["picks.served"]).toBe(1);
  });

  it("re-rolls duplicates, non-English, and detail 404 while keeping reservations", async () => {
    const client = new FakeClient();
    client.queue = [summary(1), summary(1), summary(2), summary(3), summary(4)];
    client.details.set(2, detail(2, ["japanese"]));
    client.details.set(3, new ResourceNotFoundError("missing"));
    const { picker, recent } = makePicker(client);
    recent.tryReserve(1);
    await expect(picker.next()).resolves.toMatchObject({ id: 4 });
    expect([1, 2, 3, 4].every((id) => recent.has(id))).toBe(true);
  });

  it("blocked/transient detail serves unverified with pageCount null", async () => {
    for (const error of [
      new UpstreamBlocked(30),
      new UpstreamTransientError("slow", "deadline"),
      new UpstreamTransientError("down", "transport"),
      new UpstreamTransientError("503", "http_5xx"),
    ]) {
      const client = new FakeClient();
      client.queue = [summary(55)];
      client.details.set(55, error);
      const { picker } = makePicker(client);
      await expect(picker.next()).resolves.toMatchObject({ id: 55, pageCount: null });
    }
  });

  it("unclassified detail error propagates and releases reservation", async () => {
    const client = new FakeClient();
    client.queue = [summary(55)];
    client.details.set(55, new Error("parse blew up"));
    const { picker, recent } = makePicker(client);
    await expect(picker.next()).rejects.toThrow("parse blew up");
    expect(recent.has(55)).toBe(false);
  });

  it("blocked draw is immediate 503; two failed draws are 502", async () => {
    const blocked = new FakeClient();
    blocked.queue = [new UpstreamBlocked(42)];
    await expect(makePicker(blocked).picker.next()).rejects.toMatchObject({
      statusCode: 503,
      headers: { "Retry-After": "42" },
    });

    const failing = new FakeClient();
    failing.queue = [new Error("a"), new Error("b")];
    await expect(makePicker(failing).picker.next()).rejects.toMatchObject({ statusCode: 502 });
  });

  it("nextSingle admission rejects fast when saturated", async () => {
    const client = new FakeClient();
    let release!: (value: ReturnType<typeof summary>) => void;
    client.getRandomEnglishGallery = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    const { picker } = makePicker(client, { maxConcurrentPicks: 1 });
    const first = picker.nextSingle();
    await expect(picker.nextSingle()).rejects.toMatchObject({
      statusCode: 503,
      headers: { "Retry-After": "3" },
    });
    release(summary(101));
    await expect(first).resolves.toMatchObject({ id: 101 });
  });
});

describe("SaucePicker.batch/pages", () => {
  it("batch returns partial success with error count", async () => {
    const client = new FakeClient();
    client.queue = [summary(1), new Error("x"), new Error("y"), summary(2)];
    const { picker } = makePicker(client, { batchConcurrency: 1 });
    const result = await picker.batch(3);
    expect(result.items.map((item) => item.id)).toEqual([1, 2]);
    expect(result.errors).toBe(1);
  });

  it("all-blocked batch surfaces 503, other all-failed batch 502", async () => {
    const blocked = new FakeClient();
    blocked.queue = [new UpstreamBlocked(9)];
    await expect(makePicker(blocked).picker.batch(1)).rejects.toMatchObject({ statusCode: 503 });

    const failing = new FakeClient();
    failing.queue = [new Error("a"), new Error("b")];
    await expect(makePicker(failing).picker.batch(1)).rejects.toMatchObject({ statusCode: 502 });
  });

  it("batch admission rejects when saturated", async () => {
    const client = new FakeClient();
    let release!: (value: ReturnType<typeof summary>) => void;
    client.getRandomEnglishGallery = () => new Promise((resolve) => { release = resolve; });
    const { picker } = makePicker(client, { maxConcurrentBatches: 1 });
    const first = picker.batch(1);
    await expect(picker.batch(1)).rejects.toBeInstanceOf(HttpError);
    release(summary(1));
    await expect(first).resolves.toMatchObject({ errors: 0 });
  });

  it("pages is all-or-nothing and maps detail errors", async () => {
    const client = new FakeClient();
    const { picker } = makePicker(client);
    await expect(picker.pages(101)).resolves.toEqual({
      id: 101,
      count: 2,
      images: [
        "https://cdn.example/galleries/9101/1.jpg",
        "https://cdn.example/galleries/9101/2.jpg",
      ],
    });

    client.details.set(404, new ResourceNotFoundError("missing"));
    await expect(picker.pages(404)).rejects.toMatchObject({ statusCode: 404 });
    client.details.set(503, new UpstreamBlocked(12));
    await expect(picker.pages(503)).rejects.toMatchObject({
      statusCode: 503,
      headers: { "Retry-After": "12" },
    });
    client.mediaError = new Error("cdn");
    await expect(picker.pages(101)).rejects.toMatchObject({ statusCode: 502 });
  });
});

describe("SaucePicker detail single-flight", () => {
  it("detail single-flight: eight concurrent callers share one detail fetch", async () => {
    const client = new FakeClient();
    const gate = deferred<ReturnType<typeof detail>>();
    let fetches = 0;
    client.getGalleryDetails = () => {
      fetches += 1;
      return gate.promise;
    };
    const { picker } = makePicker(client);
    const calls = Array.from({ length: 8 }, () => picker.pages(101));
    await flush();
    expect(fetches).toBe(1);
    gate.resolve(detail(101));
    const results = await Promise.all(calls);
    expect(results.every((r) => r.count === 2)).toBe(true);
    expect(fetches).toBe(1);
  });

  it("detail single-flight waiter deadline is transient and owner continues", async () => {
    const client = new FakeClient();
    const gate = deferred<ReturnType<typeof detail>>();
    let fetches = 0;
    client.getGalleryDetails = () => {
      fetches += 1;
      return gate.promise;
    };
    const { picker } = makePicker(client, { pickBudgetSeconds: 0.05 });
    const owner = picker.pages(101);
    const waiter = picker.pages(101);
    await expect(waiter).rejects.toMatchObject({ statusCode: 502 });
    gate.resolve(detail(101));
    await expect(owner).resolves.toMatchObject({ id: 101, count: 2 });
    // Cache was populated by the owner: a later caller hits it.
    await expect(picker.pages(101)).resolves.toMatchObject({ id: 101 });
    expect(fetches).toBe(1);
  });

  it("detail single-flight shared exception cleans up and next caller retries", async () => {
    const client = new FakeClient();
    let fetches = 0;
    client.getGalleryDetails = async () => {
      fetches += 1;
      if (fetches === 1) throw new Error("detail down");
      return detail(101);
    };
    const { picker } = makePicker(client);
    const results = await Promise.allSettled([
      picker.pages(101),
      picker.pages(101),
      picker.pages(101),
    ]);
    expect(results.every((r) => r.status === "rejected")).toBe(true);
    expect(fetches).toBe(1);
    await expect(picker.pages(101)).resolves.toMatchObject({ id: 101 });
    expect(fetches).toBe(2);
  });

  it("detail cache hit and miss metrics move exactly", async () => {
    const client = new FakeClient();
    const { picker, metrics } = makePicker(client);
    await picker.pages(101);
    await picker.pages(101);
    await picker.pages(102);
    const counters = metrics.snapshot().counters;
    expect(counters["detail_cache.misses"]).toBe(2);
    expect(counters["detail_cache.hits"]).toBe(1);
  });
});

describe("SaucePicker batch concurrency and deadlines", () => {
  it("batch concurrency cap is actually observed", async () => {
    const client = new FakeClient();
    let active = 0;
    let maxActive = 0;
    let nextId = 0;
    const gates: Array<ReturnType<typeof deferred<ReturnType<typeof summary>>>> = [];
    client.getRandomEnglishGallery = () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      const gate = deferred<ReturnType<typeof summary>>();
      gates.push(gate);
      return gate.promise.then((value) => {
        active -= 1;
        return value;
      });
    };
    const { picker } = makePicker(client, { batchConcurrency: 2 });
    const batch = picker.batch(6);
    await flush();
    expect(gates).toHaveLength(2);
    while (gates.length > 0) {
      const gate = gates.shift()!;
      nextId += 1;
      gate.resolve(summary(nextId));
      await flush();
    }
    const result = await batch;
    expect(result.items).toHaveLength(6);
    expect(maxActive).toBe(2);
  });

  it("batch lazy submission deadline cut submits nothing after deadline", async () => {
    const client = new FakeClient();
    const { picker, clock } = makePicker(client, {
      batchConcurrency: 1,
      batchBudgetSeconds: 5,
      pickBudgetSeconds: 20,
    });
    let draws = 0;
    client.getRandomEnglishGallery = async () => {
      draws += 1;
      clock.advance(10); // first pick eats the whole batch budget
      return summary(1);
    };
    const result = await picker.batch(3);
    expect(result.items.map((i) => i.id)).toEqual([1]);
    expect(result.errors).toBe(1);
    expect(draws).toBe(1);
  });

  it("hanging pick inside batch returns within batch budget", async () => {
    const client = new FakeClient();
    let calls = 0;
    client.getRandomEnglishGallery = () => {
      calls += 1;
      return calls === 1
        ? new Promise<ReturnType<typeof summary>>(() => {})
        : Promise.resolve(summary(2));
    };
    const { picker } = makePicker(client, {
      batchConcurrency: 2,
      batchBudgetSeconds: 0.05,
      pickBudgetSeconds: 20,
    });
    const started = Date.now();
    const result = await picker.batch(2);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(result.items.map((i) => i.id)).toEqual([2]);
    expect(result.errors).toBe(1);
  });

  it("batch per-pick deadline is capped by pick budget and batch budget", async () => {
    const deadlines: Array<number | null | undefined> = [];
    const client = new FakeClient();
    client.getRandomEnglishGallery = async (deadline) => {
      deadlines.push(deadline);
      return summary(deadlines.length);
    };
    const pickCapped = makePicker(client, {
      batchBudgetSeconds: 100,
      pickBudgetSeconds: 7,
    });
    await pickCapped.picker.batch(1);
    expect(deadlines[0]).toBe(1007); // FakeClock starts at 1000

    const batchCapped = makePicker(client, {
      batchBudgetSeconds: 3,
      pickBudgetSeconds: 20,
    });
    await batchCapped.picker.batch(1);
    expect(deadlines[1]).toBe(1003);
  });

  it("concurrent batches never serve duplicates and parallel batch of ten is unique", async () => {
    const client = new FakeClient();
    client.queue = Array.from({ length: 30 }, (_u, i) => summary(i + 1));
    const { picker } = makePicker(client);
    const [a, b] = await Promise.all([picker.batch(5), picker.batch(5)]);
    const ids = [...a.items, ...b.items].map((i) => i.id);
    expect(new Set(ids).size).toBe(10);
    const ten = await picker.batch(10);
    expect(new Set(ten.items.map((i) => i.id)).size).toBe(10);
  });

  it("batch counts non-HTTP and unclassified detail failures as errors", async () => {
    const client = new FakeClient();
    client.queue = [summary(1), summary(2)];
    client.details.set(1, new TypeError("shape exploded"));
    const { picker } = makePicker(client, { batchConcurrency: 1 });
    const result = await picker.batch(2);
    expect(result.items.map((i) => i.id)).toEqual([2]);
    expect(result.errors).toBe(1);
  });
});

describe("SaucePicker admission slot release", () => {
  it("single-pick admission slot released after success, HTTP error, and non-HTTP error", async () => {
    const client = new FakeClient();
    const { picker } = makePicker(client, { maxConcurrentPicks: 1 });
    client.queue = [summary(1)];
    await expect(picker.nextSingle()).resolves.toMatchObject({ id: 1 });
    client.queue = [new UpstreamBlocked(5)];
    await expect(picker.nextSingle()).rejects.toMatchObject({ statusCode: 503 });
    client.queue = [summary(2)];
    client.details.set(2, new Error("unclassified"));
    await expect(picker.nextSingle()).rejects.toThrow("unclassified");
    client.queue = [summary(3)];
    await expect(picker.nextSingle()).resolves.toMatchObject({ id: 3 });
  });

  it("batch admission slot released after success, HTTP error, and non-HTTP error", async () => {
    const client = new FakeClient();
    const { picker } = makePicker(client, { maxConcurrentBatches: 1 });
    client.queue = [summary(1)];
    await expect(picker.batch(1)).resolves.toMatchObject({ errors: 0 });
    client.queue = [new UpstreamBlocked(5)];
    await expect(picker.batch(1)).rejects.toMatchObject({ statusCode: 503 });
    client.queue = [summary(2)];
    client.details.set(2, new Error("unclassified"));
    await expect(picker.batch(1)).rejects.toMatchObject({ statusCode: 502 });
    client.queue = [summary(3)];
    await expect(picker.batch(1)).resolves.toMatchObject({ errors: 0 });
  });

  it("saturated single picks do not block batches; direct next is never pick-capped", async () => {
    const client = new FakeClient();
    const gate = deferred<ReturnType<typeof summary>>();
    let calls = 0;
    client.getRandomEnglishGallery = () => {
      calls += 1;
      return calls === 1 ? gate.promise : Promise.resolve(summary(10 + calls));
    };
    const { picker } = makePicker(client, { maxConcurrentPicks: 1 });
    const hangingSingle = picker.nextSingle();
    await flush();
    await expect(picker.batch(1)).resolves.toMatchObject({ errors: 0 });
    await expect(picker.next()).resolves.toMatchObject({ id: expect.any(Number) });
    gate.resolve(summary(1));
    await expect(hangingSingle).resolves.toMatchObject({ id: 1 });
  });

  it("saturated batches do not block single picks", async () => {
    const client = new FakeClient();
    const gate = deferred<ReturnType<typeof summary>>();
    let calls = 0;
    client.getRandomEnglishGallery = () => {
      calls += 1;
      return calls === 1 ? gate.promise : Promise.resolve(summary(10 + calls));
    };
    const { picker } = makePicker(client, { maxConcurrentBatches: 1 });
    const hangingBatch = picker.batch(1);
    await flush();
    await expect(picker.nextSingle()).resolves.toMatchObject({
      id: expect.any(Number),
    });
    gate.resolve(summary(1));
    await expect(hangingBatch).resolves.toMatchObject({ errors: 0 });
  });
});

describe("SaucePicker draw/detail failure accounting", () => {
  it("first draw failure is retried and can still serve", async () => {
    const client = new FakeClient();
    client.queue = [new Error("draw down"), summary(7)];
    const { picker } = makePicker(client);
    await expect(picker.next()).resolves.toMatchObject({ id: 7 });
  });

  it("all-transient detail failures serve the first unverified once", async () => {
    const client = new FakeClient();
    client.queue = [summary(1), summary(2)];
    client.details.set(1, new UpstreamTransientError("slow", "deadline"));
    client.details.set(2, new UpstreamTransientError("slow", "deadline"));
    const { picker, metrics } = makePicker(client);
    await expect(picker.next()).resolves.toMatchObject({ id: 1, pageCount: null });
    expect(client.queue).toHaveLength(1); // second candidate never drawn
    expect(metrics.snapshot().counters["picks.fallback.deadline"]).toBe(1);
  });

  it("all detail 404s raise 502 and remember nothing", async () => {
    const client = new FakeClient();
    client.queue = Array.from({ length: 8 }, (_u, i) => summary(i + 1));
    for (let id = 1; id <= 8; id += 1) {
      client.details.set(id, new ResourceNotFoundError("missing"));
    }
    const { picker, recent } = makePicker(client);
    await expect(picker.next()).rejects.toMatchObject({ statusCode: 502 });
    expect(recent.size).toBe(0);
  });

  it("detail shape error propagates and releases the reservation", async () => {
    const client = new FakeClient();
    client.queue = [summary(9)];
    client.details.set(9, new TypeError("bad shape"));
    const { picker, recent } = makePicker(client);
    await expect(picker.next()).rejects.toBeInstanceOf(TypeError);
    expect(recent.has(9)).toBe(false);
  });

  it("http_5xx and blocked detail fallbacks count under their classes", async () => {
    const client = new FakeClient();
    client.queue = [summary(1), summary(2)];
    client.details.set(1, new UpstreamTransientError("500s", "http_5xx"));
    client.details.set(2, new UpstreamBlocked(30));
    const { picker, metrics } = makePicker(client);
    await picker.next();
    await picker.next();
    const counters = metrics.snapshot().counters;
    expect(counters["picks.fallback"]).toBe(2);
    expect(counters["picks.fallback.http_5xx"]).toBe(1);
    expect(counters["picks.fallback.blocked"]).toBe(1);
  });

  it("recent duplicate is skipped before any detail fetch", async () => {
    const client = new FakeClient();
    client.queue = [summary(1), summary(2)];
    let detailFetches = 0;
    const original = client.getGalleryDetails.bind(client);
    client.getGalleryDetails = async (id) => {
      detailFetches += 1;
      return original(id);
    };
    const { picker, recent } = makePicker(client);
    recent.tryReserve(1);
    await expect(picker.next()).resolves.toMatchObject({ id: 2 });
    expect(detailFetches).toBe(1);
  });
});

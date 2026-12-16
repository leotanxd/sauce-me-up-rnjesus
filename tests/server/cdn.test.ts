import { describe, expect, it } from "vitest";
import { MediaUrlBuilder, pickServer } from "../../src/server/upstream/cdn.js";
import { FakeClock, deferred, flush } from "./helpers.js";

const IMAGE_SERVERS = [
  "https://img0.example",
  "https://img1.example",
  "https://img2.example",
  "https://img3.example",
];
const THUMB_SERVERS = [
  "https://thumb0.example",
  "https://thumb1.example",
  "https://thumb2.example",
  "https://thumb3.example",
];

function config(image = IMAGE_SERVERS, thumb = THUMB_SERVERS) {
  return { image_servers: image, thumb_servers: thumb };
}

describe("CDN host selection", () => {
  it("same path same host across 100 calls with exact expected host", () => {
    // SHA-256 first-8-bytes big-endian modulo server count, as Python.
    expect(pickServer(IMAGE_SERVERS, "galleries/9101/1.jpg")).toBe(
      "https://img2.example",
    );
    expect(pickServer(THUMB_SERVERS, "galleries/9101/thumb.jpg")).toBe(
      "https://thumb3.example",
    );
    const first = pickServer(IMAGE_SERVERS, "galleries/2798745/3.jpg");
    expect(first).toBe("https://img3.example");
    for (let i = 0; i < 100; i += 1) {
      expect(pickServer(IMAGE_SERVERS, "galleries/2798745/3.jpg")).toBe(first);
    }
  });

  it("thumbnail paths use thumb servers; fallback order when a list is unusable", async () => {
    const builder = new MediaUrlBuilder({
      async getJson() {
        return config();
      },
    });
    await expect(builder.urlFor("galleries/9101/thumb.jpg")).resolves.toBe(
      "https://thumb3.example/galleries/9101/thumb.jpg",
    );
    await expect(builder.urlFor("galleries/9101/1.jpg")).resolves.toBe(
      "https://img2.example/galleries/9101/1.jpg",
    );

    const noThumbs = new MediaUrlBuilder({
      async getJson() {
        return config(IMAGE_SERVERS, []);
      },
    });
    await expect(noThumbs.urlFor("galleries/9101/thumb.jpg")).resolves.toContain(
      "img",
    );
    const noImages = new MediaUrlBuilder({
      async getJson() {
        return config([], THUMB_SERVERS);
      },
    });
    await expect(noImages.urlFor("galleries/9101/1.jpg")).resolves.toContain(
      "thumb",
    );
  });
});

describe("CDN config caching and refresh", () => {
  it("config fetched once within TTL under concurrent load", async () => {
    const gate = deferred<unknown>();
    let calls = 0;
    const builder = new MediaUrlBuilder({
      async getJson() {
        calls += 1;
        return gate.promise;
      },
    });
    const urls = Array.from({ length: 10 }, () =>
      builder.urlFor("galleries/9101/1.jpg"),
    );
    await flush();
    expect(calls).toBe(1);
    gate.resolve(config());
    await Promise.all(urls);
    await builder.urlFor("galleries/9101/2.jpg");
    expect(calls).toBe(1);
  });

  it("config refreshes after TTL and host stays stable when list unchanged", async () => {
    const clock = new FakeClock();
    let calls = 0;
    const builder = new MediaUrlBuilder(
      {
        async getJson() {
          calls += 1;
          return config();
        },
      },
      { configTtlSeconds: 100, clock: clock.clock },
    );
    const before = await builder.urlFor("galleries/9101/1.jpg");
    clock.advance(101);
    const after = await builder.urlFor("galleries/9101/1.jpg");
    expect(calls).toBe(2);
    expect(after).toBe(before);
  });

  it("failed refresh serves the stale config; first fetch failure propagates", async () => {
    const clock = new FakeClock();
    let fail = false;
    const builder = new MediaUrlBuilder(
      {
        async getJson() {
          if (fail) throw new Error("cdn down");
          return config();
        },
      },
      { configTtlSeconds: 10, clock: clock.clock },
    );
    await builder.urlFor("galleries/9101/1.jpg");
    clock.advance(11);
    fail = true;
    await expect(builder.urlFor("galleries/9101/1.jpg")).resolves.toContain(
      "img2",
    );

    const fresh = new MediaUrlBuilder({
      async getJson() {
        throw new Error("cdn down");
      },
    });
    await expect(fresh.urlFor("galleries/9101/1.jpg")).rejects.toThrow(
      "cdn down",
    );
  });

  it("failed refresh is backed off: no retry before 60s, retry after", async () => {
    const clock = new FakeClock();
    let calls = 0;
    let fail = false;
    const builder = new MediaUrlBuilder(
      {
        async getJson() {
          calls += 1;
          if (fail) throw new Error("cdn down");
          return config();
        },
      },
      { configTtlSeconds: 10, clock: clock.clock },
    );
    await builder.urlFor("galleries/9101/1.jpg");
    clock.advance(11);
    fail = true;
    await builder.urlFor("galleries/9101/1.jpg");
    expect(calls).toBe(2);
    clock.advance(30);
    await builder.urlFor("galleries/9101/1.jpg");
    expect(calls).toBe(2); // still backing off
    clock.advance(31);
    await builder.urlFor("galleries/9101/1.jpg");
    expect(calls).toBe(3); // backoff elapsed: retry attempted
  });

  it("config with no usable servers is not cached as fresh", async () => {
    let calls = 0;
    const builder = new MediaUrlBuilder({
      async getJson() {
        calls += 1;
        return calls === 1 ? config([], []) : config();
      },
    });
    await expect(builder.urlFor("galleries/9101/1.jpg")).rejects.toThrow(
      /available CDN server/,
    );
    await expect(builder.urlFor("galleries/9101/1.jpg")).resolves.toContain(
      "img2",
    );
    expect(calls).toBe(2);
  });

  it("unusable refresh serves stale and backs off", async () => {
    const clock = new FakeClock();
    let calls = 0;
    const builder = new MediaUrlBuilder(
      {
        async getJson() {
          calls += 1;
          return calls === 1 ? config() : config([], []);
        },
      },
      { configTtlSeconds: 10, clock: clock.clock },
    );
    await builder.urlFor("galleries/9101/1.jpg");
    clock.advance(11);
    await expect(builder.urlFor("galleries/9101/1.jpg")).resolves.toContain(
      "img2",
    );
    expect(calls).toBe(2);
    clock.advance(30);
    await builder.urlFor("galleries/9101/1.jpg");
    expect(calls).toBe(2); // backed off, stale served
  });

  it("concurrent refresh is single-flight", async () => {
    const clock = new FakeClock();
    const gate = deferred<unknown>();
    let calls = 0;
    const builder = new MediaUrlBuilder(
      {
        async getJson() {
          calls += 1;
          return calls === 1 ? config() : gate.promise;
        },
      },
      { configTtlSeconds: 10, clock: clock.clock },
    );
    await builder.urlFor("galleries/9101/1.jpg");
    clock.advance(11);
    const urls = Array.from({ length: 5 }, () =>
      builder.urlFor("galleries/9101/1.jpg"),
    );
    await flush();
    expect(calls).toBe(2);
    gate.resolve(config());
    await Promise.all(urls);
    expect(calls).toBe(2);
  });

  it("waiter past its deadline serves stale instead of parking", async () => {
    const clock = new FakeClock();
    const gate = deferred<unknown>();
    let calls = 0;
    const builder = new MediaUrlBuilder(
      {
        async getJson() {
          calls += 1;
          return calls === 1 ? config() : gate.promise;
        },
      },
      { configTtlSeconds: 10, clock: clock.clock },
    );
    await builder.urlFor("galleries/9101/1.jpg");
    clock.advance(11);
    const owner = builder.urlFor("galleries/9101/1.jpg");
    await flush();
    // Waiter deadline (50ms of real timer) expires while the owner
    // refresh is still in flight: stale config is served.
    await expect(
      builder.urlFor("galleries/9101/1.jpg", clock.now + 0.05),
    ).resolves.toContain("img2");
    gate.resolve(config());
    await expect(owner).resolves.toContain("img2");
  });

  it("waiter with no stale config gets a transient deadline error", async () => {
    const clock = new FakeClock();
    const gate = deferred<unknown>();
    const builder = new MediaUrlBuilder(
      {
        async getJson() {
          return gate.promise;
        },
      },
      { clock: clock.clock },
    );
    const owner = builder.urlFor("galleries/9101/1.jpg");
    await flush();
    await expect(
      builder.urlFor("galleries/9101/1.jpg", clock.now + 0.05),
    ).rejects.toMatchObject({ kind: "deadline" });
    gate.resolve(config());
    await expect(owner).resolves.toContain("img2");
  });
});

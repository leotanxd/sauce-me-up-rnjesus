import { afterEach, describe, expect, it } from "vitest";
import { createApp, type SauceApp } from "../../src/server/app.js";
import { silentLogger } from "../../src/server/http/request-context.js";
import { VisitorCounter } from "../../src/server/visitors.js";
import { FakeClient } from "./helpers.js";

const UA =
  "Mozilla/5.0 (Linux; Android 14; Pixel 10) AppleWebKit/537.36 Chrome/131 Mobile Safari/537.36";

describe("VisitorCounter", () => {
  it("counts a visitor once per day, distinct IP/UA separately", () => {
    const c = new VisitorCounter({ secret: "s" });
    expect(c.record("1.2.3.4", UA)).toBe(true);
    expect(c.record("1.2.3.4", UA)).toBe(false);
    expect(c.record("5.6.7.8", UA)).toBe(true);
    expect(c.record("1.2.3.4", UA + " other")).toBe(true);
    const snap = c.snapshot();
    expect(snap.totalUniqueToday).toBe(3);
    expect(snap.totalUniqueSinceBoot).toBe(3);
    expect(snap.newLastHour).toBe(3);
    expect(snap.enabled).toBe(true);
    expect(snap.bootAt).toMatch(/Z$/);
  });

  it("filters bots, health checkers, and empty UA", () => {
    const c = new VisitorCounter({ secret: "s" });
    expect(c.record("1.1.1.1", "Googlebot/2.1")).toBe(false);
    expect(c.record("1.1.1.2", "UptimeRobot/2.0")).toBe(false);
    expect(c.record("1.1.1.3", "curl/8.0")).toBe(false);
    expect(c.record("1.1.1.4", undefined)).toBe(false);
    expect(c.snapshot().totalUniqueToday).toBe(0);
  });

  it("daily rotation: same visitor counts again next UTC day", () => {
    let now = Date.parse("2026-12-17T23:00:00Z");
    const c = new VisitorCounter({ secret: "s", now: () => now });
    expect(c.record("1.2.3.4", UA)).toBe(true);
    now = Date.parse("2026-12-18T01:00:00Z");
    expect(c.snapshot().totalUniqueToday).toBe(0);
    expect(c.record("1.2.3.4", UA)).toBe(true);
    expect(c.snapshot().totalUniqueSinceBoot).toBe(2);
  });

  it("newLastHour expires after an hour", () => {
    let now = Date.parse("2026-12-17T12:00:00Z");
    const c = new VisitorCounter({ secret: "s", now: () => now });
    c.record("1.2.3.4", UA);
    now += 3_601_000;
    expect(c.snapshot().newLastHour).toBe(0);
    expect(c.snapshot().totalUniqueToday).toBe(1);
  });

  it("kill switch disables counting", () => {
    const c = new VisitorCounter({ enabled: false, secret: "s" });
    expect(c.record("1.2.3.4", UA)).toBe(false);
    expect(c.snapshot()).toMatchObject({
      enabled: false,
      totalUniqueToday: 0,
      totalUniqueSinceBoot: 0,
      newLastHour: 0,
    });
  });

  it("caps stored hashes", () => {
    const c = new VisitorCounter({ secret: "s", maxHashes: 2 });
    c.record("1.1.1.1", UA);
    c.record("2.2.2.2", UA);
    expect(c.record("3.3.3.3", UA)).toBe(false);
    expect(c.snapshot().totalUniqueToday).toBe(2);
  });
});

describe("GET /api/visitors", () => {
  let app: SauceApp | null = null;
  afterEach(async () => {
    await app?.close();
    app = null;
  });

  it("counts GET / page loads, not API or repeat loads", async () => {
    app = createApp({
      client: new FakeClient(),
      frontendDist: null,
      warmUp: false,
      logger: silentLogger,
    });
    await new Promise<void>((r) => app!.server.listen(0, "127.0.0.1", r));
    const addr = app.server.address();
    if (!addr || typeof addr === "string") throw new Error("no address");
    const base = `http://127.0.0.1:${addr.port}`;

    interface VisitorsResponse {
      enabled: boolean;
      totalUniqueToday: number;
      totalUniqueSinceBoot: number;
      newLastHour: number;
      bootAt: string;
    }
    const before = (await fetch(`${base}/api/visitors`).then((r) =>
      r.json(),
    )) as VisitorsResponse;
    expect(before).toMatchObject({ enabled: true, totalUniqueToday: 0 });

    await fetch(`${base}/`, { headers: { "user-agent": UA } });
    await fetch(`${base}/`, { headers: { "user-agent": UA } });
    await fetch(`${base}/api/health`, { headers: { "user-agent": UA } });
    await fetch(`${base}/`, {
      headers: { "user-agent": UA, "x-forwarded-for": "9.9.9.9" },
    });
    await fetch(`${base}/`, { headers: { "user-agent": "Googlebot/2.1" } });

    const after = (await fetch(`${base}/api/visitors`).then((r) =>
      r.json(),
    )) as VisitorsResponse;
    expect(after.totalUniqueToday).toBe(2);
    expect(after.totalUniqueSinceBoot).toBe(2);
    expect(after.newLastHour).toBe(2);
    expect(after.bootAt).toBe(before.bootAt);
  });
});

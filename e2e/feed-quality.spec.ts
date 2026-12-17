// Feed-quality E2E (slice 2/3): filters panel, popular window,
// more-like-this, exhausted-with-filters, 360/320px top-bar fit.
// The feed-session API is stubbed at the route layer so the spec
// asserts exactly what the client sends (filters / popularWindow
// / similarTo in the POST /api/feed body) and can force the
// exhausted state; everything else runs against the stub app.
import { expect, test, type Page } from "@playwright/test";

const PIXEL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=";

interface FeedBody {
  source: string;
  mode: string;
  n: number;
  excludeIds: number[];
  filters?: { includeTags?: string[] };
  popularWindow?: string;
  similarTo?: { id: number };
}

const LONG_TITLE =
  "Alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango";

async function stubFeed(
  page: Page,
  longTitles = false,
): Promise<FeedBody[]> {
  const bodies: FeedBody[] = [];
  let nextId = 1;
  let lastSource = "nhentai";
  const item = (id: number, source: string) =>
    source === "hanime"
      ? {
          kind: "hanime",
          source: "hanime",
          id,
          slug: `video-${id}`,
          title: longTitles ? LONG_TITLE : `Video ${id}`,
          url: `https://hanime.tv/videos/hentai/video-${id}`,
          posterUrl: PIXEL,
          coverUrl: PIXEL,
          brand: "Stub Brand",
          tags: ["alpha", "beta"],
          views: 1234,
          likes: 5,
        }
      : {
          id,
          title: longTitles ? LONG_TITLE : `Sauce ${id}`,
          url: `https://nhentai.net/g/${id}/`,
          firstImageUrl: PIXEL,
          pageCount: 5,
        };
  const cards = (fromSeq: number, count: number, source = lastSource) =>
    Array.from({ length: count }, (_, i) => ({
      seq: fromSeq + i,
      item: item(nextId++, source),
    }));

  await page.route("**/api/sauce/*/pages", async (route) => {
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ id: 1, count: 1, images: [PIXEL] }),
    });
  });
  await page.route("**/api/feed**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() === "POST") {
      const body = request.postDataJSON() as FeedBody;
      bodies.push(body);
      lastSource = body.source;
      const exhausted = body.filters?.includeTags?.includes("zzz") ?? false;
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify({
          feedId: `stub-${bodies.length}`,
          source: body.source,
          mode: body.mode,
          cards: exhausted ? [] : cards(0, body.n),
          nextCursor: exhausted ? 0 : body.n,
          state: exhausted ? "exhausted" : "ready",
          expiresInSeconds: 1800,
          ...(body.filters ? { appliedFilters: body.filters } : {}),
          ...(body.popularWindow
            ? { popularWindow: body.popularWindow }
            : {}),
          ...(body.similarTo ? { similarTo: body.similarTo } : {}),
        }),
      });
      return;
    }
    const after = Number(url.searchParams.get("after") ?? "0");
    const n = Number(url.searchParams.get("n") ?? "1");
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        cards: cards(after + 1, n),
        nextCursor: after + 1 + n,
        state: "ready",
        expiresInSeconds: 1800,
      }),
    });
  });
  return bodies;
}

async function gotoFeed(page: Page): Promise<void> {
  await page.goto("/");
  await expect(
    page.getByRole("button", { name: "Filters", exact: true }),
  ).toBeVisible();
  await expect(
    page.locator("article:not([aria-hidden])").first(),
  ).toBeVisible();
}

test("filters apply sends the narrowed body, badges, and persists", async ({
  page,
}) => {
  const bodies = await stubFeed(page);
  await gotoFeed(page);

  await page.getByRole("button", { name: "Filters", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Feed filters" });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("Include tags").fill("foo");
  await dialog.getByLabel("Include tags").press("Enter");
  await dialog.getByRole("button", { name: "Apply filters" }).click();

  await expect(
    page.getByRole("button", { name: "Filters, 1 active" }),
  ).toBeVisible();
  await expect
    .poll(() => bodies.at(-1)?.filters)
    .toEqual({ includeTags: ["foo"] });

  // Persistence: the badge (and filter) survives a reload.
  await page.reload();
  await expect(
    page.getByRole("button", { name: "Filters, 1 active" }),
  ).toBeVisible();
});

test("popular window sub-pill sends popularWindow", async ({ page }) => {
  const bodies = await stubFeed(page);
  await gotoFeed(page);

  await page.getByRole("button", { name: "Popular" }).click();
  const pill = page.getByRole("button", {
    name: "Popular window: Week. Change window",
  });
  await expect(pill).toBeVisible();
  await pill.click();
  await page.getByRole("menuitemradio", { name: "Month" }).click();

  await expect
    .poll(() => bodies.at(-1)?.popularWindow)
    .toBe("month");
  await expect(
    page.getByRole("button", {
      name: "Popular window: Month. Change window",
    }),
  ).toBeVisible();
});

test("heart like toggles, persists, no notification", async ({ page }) => {
  await stubFeed(page);
  await gotoFeed(page);
  const card = page.locator("article:not([aria-hidden])").first();
  await expect(card.getByRole("button", { name: /More like this/ })).toHaveCount(0);
  const heart = card.getByRole("button", { name: /^Like #\d+$/ });
  await heart.click();
  await expect(card.getByRole("button", { name: /^Unlike #\d+$/ })).toBeVisible();
  await expect(page.getByText(/^Like #\d+$/)).toHaveCount(0);
  const stored = await page.evaluate(() => localStorage.getItem("sauce-likes-v1"));
  expect(JSON.parse(stored ?? "{}").nhentai.length).toBeGreaterThan(0);
});

test("exhausted with filters offers Edit/Clear and recovers", async ({
  page,
}) => {
  await stubFeed(page);
  await gotoFeed(page);

  await page.getByRole("button", { name: "Filters", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Feed filters" });
  await dialog.getByLabel("Include tags").fill("zzz");
  await dialog.getByLabel("Include tags").press("Enter");
  await dialog.getByRole("button", { name: "Apply filters" }).click();

  await expect(page.getByText("Nothing matches those filters.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Edit filters" })).toBeVisible();
  // Chrome stays visible above the empty state.
  await expect(
    page.getByRole("button", { name: "Filters, 1 active" }),
  ).toBeVisible();

  await page.getByRole("button", { name: "Clear filters" }).click();
  await expect(
    page.locator("article:not([aria-hidden])").first(),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Filters", exact: true }),
  ).toBeVisible();
});

test("top bar fits 360px and 320px without overlap", async ({ page }) => {
  await stubFeed(page);
  for (const width of [360, 320]) {
    await page.setViewportSize({ width, height: 700 });
    await gotoFeed(page);
    const boxes = await Promise.all(
      [
        page.getByRole("button", { name: /Source:/ }),
        page.getByRole("group", { name: "Feed mode" }),
        page.getByRole("button", { name: "Filters", exact: true }),
      ].map((locator) => locator.boundingBox()),
    );
    const [source, mode, filters] = boxes;
    expect(source).not.toBeNull();
    expect(mode).not.toBeNull();
    expect(filters).not.toBeNull();
    if (source && mode && filters) {
      expect(source.x + source.width).toBeLessThanOrEqual(mode.x + 1);
      expect(mode.x + mode.width).toBeLessThanOrEqual(filters.x + 1);
      expect(filters.x + filters.width).toBeLessThanOrEqual(width);
      // One uniform responsive button size: same height across
      // the top bar, filters square, >=44px touch floor.
      expect(Math.abs(source.height - mode.height)).toBeLessThanOrEqual(1);
      expect(Math.abs(filters.height - mode.height)).toBeLessThanOrEqual(1);
      expect(Math.abs(filters.width - filters.height)).toBeLessThanOrEqual(1);
      expect(filters.height).toBeGreaterThanOrEqual(44);
    }
  }
});

test("nhentai source button shares center axis with heart and dim", async ({
  page,
}) => {
  await stubFeed(page);
  for (const viewport of [
    { width: 360, height: 700 },
    { width: 1280, height: 800 },
  ]) {
    await page.setViewportSize(viewport);
    await gotoFeed(page);
    const card = page.locator("article:not([aria-hidden])").first();
    const boxes = await Promise.all(
      [
        card.getByRole("button", { name: /^Like #/ }),
        card.getByRole("button", { name: /^Dim:/ }),
        card.getByRole("link", { name: /Source \(opens/ }),
      ].map((locator) => locator.boundingBox()),
    );
    const [heart, dim, source] = boxes;
    expect(heart).not.toBeNull();
    expect(dim).not.toBeNull();
    expect(source).not.toBeNull();
    if (heart && dim && source) {
      const center = (b: { x: number; width: number }) => b.x + b.width / 2;
      expect(Math.abs(center(source) - center(heart))).toBeLessThanOrEqual(1);
      expect(Math.abs(center(source) - center(dim))).toBeLessThanOrEqual(1);
    }
  }
});

test("title expands upward, same width, no internal scroll (both sources)", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await stubFeed(page, true);
  const measure = async () => {
    const card = page.locator("article:not([aria-hidden])").first();
    const condensed = card.getByRole("button", {
      name: "Alpha bravo charlie delta …",
    });
    await expect(condensed).toBeVisible();
    // Wait for scroll-snap / source-switch fade to settle so the
    // before/after geometry is comparable.
    let before = await condensed.boundingBox();
    for (let i = 0; i < 20; i++) {
      await page.waitForTimeout(150);
      const next = await condensed.boundingBox();
      if (
        before &&
        next &&
        Math.abs(next.y - before.y) <= 0.5 &&
        Math.abs(next.x - before.x) <= 0.5
      ) {
        before = next;
        break;
      }
      before = next;
    }
    await condensed.click();
    const panel = card.getByRole("button", { name: "Collapse title" });
    await expect(panel).toBeVisible();
    await expect(panel.getByText(LONG_TITLE)).toBeVisible();
    const after = await panel.boundingBox();
    const scroll = await panel.evaluate((el) => ({
      overflowY: getComputedStyle(el).overflowY,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
    }));
    expect(before).not.toBeNull();
    expect(after).not.toBeNull();
    if (before && after) {
      // Same box width, bottom edge fixed, top rises (upward).
      expect(Math.abs(after.width - before.width)).toBeLessThanOrEqual(1);
      expect(
        Math.abs(after.y + after.height - (before.y + before.height)),
      ).toBeLessThanOrEqual(1);
      expect(after.y).toBeLessThan(before.y);
      expect(after.height).toBeGreaterThan(before.height);
    }
    expect(scroll.overflowY).not.toBe("auto");
    expect(scroll.overflowY).not.toBe("scroll");
    expect(scroll.scrollHeight).toBeLessThanOrEqual(scroll.clientHeight + 1);
    await panel.click();
    await expect(condensed).toBeVisible();
    return { before, after };
  };

  for (const width of [360, 320]) {
    await page.setViewportSize({ width, height: 700 });
    await gotoFeed(page);
    const { before, after } = await measure();
    console.log(
      `nhentai ${width}px condensed=${JSON.stringify(before)} expanded=${JSON.stringify(after)}`,
    );
    if (width === 360) {
      const card = page.locator("article:not([aria-hidden])").first();
      await card
        .getByRole("button", { name: "Alpha bravo charlie delta …" })
        .click();
      await page.screenshot({ path: "/tmp/title-expanded-360.png" });
      await card.getByRole("button", { name: "Collapse title" }).click();
    }
  }

  // Hanime: same expansion geometry.
  await page.setViewportSize({ width: 360, height: 700 });
  await page.getByRole("button", { name: /Source: nhentai/ }).click();
  await page.getByRole("menuitemradio", { name: /hanime/ }).click();
  const { before, after } = await measure();
  console.log(
    `hanime 360px condensed=${JSON.stringify(before)} expanded=${JSON.stringify(after)}`,
  );
});

// Service worker E2E (stub app, built client): offline shell,
// no cached feed replay, and the ?nosw=1 recovery path.
// Prerequisites: npm run build (dist/client/sw.js must exist).
import { expect, test, type Page } from "@playwright/test";

async function waitForServiceWorker(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready;
    if (!registration.active) throw new Error("SW not active");
  });
  // First install claims the page; wait until controlled so later
  // fetches (img variants) actually flow through the SW.
  await expect
    .poll(() =>
      page.evaluate(() => Boolean(navigator.serviceWorker.controller)),
    )
    .toBe(true);
}

async function cacheInventory(
  page: Page,
): Promise<{ names: string[]; urls: string[] }> {
  return page.evaluate(async () => {
    const names = await caches.keys();
    const urls: string[] = [];
    for (const name of names) {
      const cache = await caches.open(name);
      for (const request of await cache.keys()) urls.push(request.url);
    }
    return { names, urls };
  });
}

test("offline reload serves the shell, never a cached feed", async ({
  page,
  context,
}) => {
  await page.goto("/");
  await expect(
    page.locator("article:not([aria-hidden])").first(),
  ).toBeVisible();
  await waitForServiceWorker(page);

  // Reload online under SW control, then inventory what got
  // cached. (The stub upstream is plain-http loopback, so the img
  // proxy never mints /api/img variants here — that route class is
  // covered by the SW router unit tests; this spec proves shell +
  // no-feed-replay against the real built app.)
  await page.reload();
  await expect(
    page.locator("article:not([aria-hidden])").first(),
  ).toBeVisible();
  const { names, urls } = await cacheInventory(page);
  expect(names.some((name) => name.startsWith("sauce-shell-"))).toBe(true);
  expect(urls.some((url) => url.includes("/assets/"))).toBe(true);
  // Feed/health/metrics are network-only: nothing stateful cached.
  for (const url of urls) {
    expect(url).not.toMatch(/\/api\/(feed|sauce|health|metrics)/);
  }

  // Offline: shell loads from cache, feed fetch fails honestly
  // (error/retry or loading state) instead of replaying seen cards.
  await context.setOffline(true);
  try {
    await page.reload();
    await expect(page).toHaveTitle(/Sauce Me Up/);
    await expect(page.locator("#root")).not.toBeEmpty();
    // No card can render: the feed was never cached.
    await page.waitForTimeout(1500);
    await expect(page.locator("article")).toHaveCount(0);
  } finally {
    await context.setOffline(false);
  }
});

test("?nosw=1 unregisters the SW and clears sauce caches", async ({
  page,
}) => {
  await page.goto("/");
  await expect(
    page.locator("article:not([aria-hidden])").first(),
  ).toBeVisible();
  await waitForServiceWorker(page);
  const before = await cacheInventory(page);
  expect(before.names.some((name) => name.startsWith("sauce-"))).toBe(true);

  await page.goto("/?nosw=1");
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const registrations =
          await navigator.serviceWorker.getRegistrations();
        const names = await caches.keys();
        return {
          registrations: registrations.length,
          sauceCaches: names.filter((name) => name.startsWith("sauce-"))
            .length,
        };
      }),
    )
    .toEqual({ registrations: 0, sauceCaches: 0 });
});

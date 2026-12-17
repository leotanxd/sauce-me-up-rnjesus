import { expect, test, type Locator, type Page } from "@playwright/test";

const CONTROL = "http://127.0.0.1:8902";

function currentCard(page: Page): Locator {
  return page.locator("article:not([aria-hidden])").first();
}

async function switchToHanime(page: Page): Promise<void> {
  await page.getByRole("button", { name: /Source: nhentai/ }).click();
  await page.getByRole("menuitemradio", { name: /hanime/ }).click();
}

test.afterEach(async ({ request }) => {
  await request.get(`${CONTROL}/__control/fail-hanime/off`);
});

test("switch source to hanime, scroll catalogue, source opens hanime.tv", async ({
  page,
  context,
}) => {
  // Keep the popup hermetic: never load the real hanime.tv.
  await context.route("https://hanime.tv/**", (route) =>
    route.fulfill({ status: 200, body: "stub hanime" }),
  );
  await page.goto("/");
  await expect(
    currentCard(page).getByRole("button", { name: "Reveal image" }),
  ).toBeVisible();
  await switchToHanime(page);
  const card = currentCard(page);
  await expect(
    card.getByRole("button", { name: "Reveal poster" }),
  ).toBeVisible();
  await expect(card.getByText(/Stub Video \d+/).first()).toBeVisible();
  await expect(card.getByRole("link", { name: /Watch/ })).toHaveCount(0);
  await expect(card.getByRole("link", { name: /Source/ })).toHaveAttribute(
    "href",
    /^https:\/\/hanime\.tv\/videos\/hentai\/stub-video-\d+$/,
  );
  // Scroll to next catalogue card.
  await page.keyboard.press("ArrowDown");
  await page.waitForTimeout(600);
  await expect(
    currentCard(page).getByRole("button", { name: "Reveal poster" }),
  ).toBeVisible();
  // Tap toggles blur like nhentai (reveal, then re-blur, then
  // reveal again); Source button opens hanime.tv in a new tab.
  await currentCard(page)
    .getByRole("button", { name: "Reveal poster" })
    .click({ force: true });
  await expect(
    currentCard(page).getByRole("button", { name: "Blur poster" }),
  ).toBeVisible();
  await currentCard(page)
    .getByRole("button", { name: "Blur poster" })
    .click({ force: true });
  await expect(
    currentCard(page).getByRole("button", { name: "Reveal poster" }),
  ).toBeVisible();
  const popupPromise = context.waitForEvent("page");
  await currentCard(page)
    .getByRole("link", { name: /Source/ })
    .click({ force: true });
  const popup = await popupPromise;
  expect(popup.url()).toMatch(/^https:\/\/hanime\.tv\/videos\/hentai\//);
  await popup.close();
  // Switch back: nhentai feed intact.
  await page.getByRole("button", { name: /Source: hanime/ }).click();
  await page.getByRole("menuitemradio", { name: /nhentai/ }).click();
  await expect(
    currentCard(page).getByRole("button", { name: /Reveal image|Blur image/ }),
  ).toBeVisible();
});

test("hanime failure does not break nhentai feed", async ({ page, request }) => {
  await request.get(`${CONTROL}/__control/fail-hanime/on`);
  await page.goto("/");
  await expect(
    currentCard(page).getByRole("button", { name: "Reveal image" }),
  ).toBeVisible();
  await switchToHanime(page);
  // Error state with retry + switcher still available.
  await expect(page.getByText(/Could not load sauce/).first()).toBeVisible({
    timeout: 40_000,
  });
  await page.getByRole("button", { name: /Source: hanime/ }).click();
  await page.getByRole("menuitemradio", { name: /nhentai/ }).click();
  await expect(
    currentCard(page).getByRole("button", { name: /Reveal image|Blur image/ }),
  ).toBeVisible();
});

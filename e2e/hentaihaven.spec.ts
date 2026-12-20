import { expect, test, type Locator, type Page } from "@playwright/test";

function currentCard(page: Page): Locator {
  return page.locator("article:not([aria-hidden])").first();
}

test("switch source to hentaihaven, blur tap toggle, source opens site", async ({
  page,
  context,
}) => {
  await context.route("https://hentaihaven.xxx/**", (route) =>
    route.fulfill({ status: 200, body: "stub hentaihaven" }),
  );
  await page.goto("/");
  await expect(
    currentCard(page).getByRole("button", { name: "Reveal image" }),
  ).toBeVisible();
  await page.getByRole("button", { name: /Source: nhentai/ }).click();
  await page.getByRole("menuitemradio", { name: /hentaihaven/ }).click();
  const card = currentCard(page);
  await expect(
    card.getByRole("button", { name: "Reveal poster" }),
  ).toBeVisible();
  await expect(card.getByText(/Stub Haven \d+/).first()).toBeVisible();
  await expect(card.getByRole("link", { name: /Source/ })).toHaveAttribute(
    "href",
    /^https:\/\/hentaihaven\.xxx\/watch\/stub-haven-\d+\/$/,
  );
  // Heart like present, no notification.
  await card.getByRole("button", { name: /Like|Unlike/ }).click({ force: true });
  await currentCard(page)
    .getByRole("button", { name: "Reveal poster" })
    .click({ force: true });
  await expect(
    currentCard(page).getByRole("button", { name: "Blur poster" }),
  ).toBeVisible();
  const popupPromise = context.waitForEvent("page");
  await currentCard(page)
    .getByRole("link", { name: /Source/ })
    .click({ force: true });
  const popup = await popupPromise;
  expect(popup.url()).toMatch(/^https:\/\/hentaihaven\.xxx\/watch\//);
  await popup.close();
});

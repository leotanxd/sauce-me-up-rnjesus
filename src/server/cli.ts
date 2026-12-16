/** Command-line entry point: print and open random English galleries. */

import { spawn } from "node:child_process";
import { NhentaiClient, type UpstreamClient } from "./upstream/client.js";

export interface BrowserOpener {
  open(url: string): void | Promise<void>;
}

export const systemBrowser: BrowserOpener = {
  open(url) {
    const command =
      process.platform === "darwin"
        ? "open"
        : process.platform === "win32"
          ? "cmd"
          : "xdg-open";
    const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
    const child = spawn(command, args, { detached: true, stdio: "ignore" });
    child.unref();
  },
};

export async function openGallery(
  client: UpstreamClient,
  browser: BrowserOpener,
  print: (line: string) => void = console.log,
): Promise<void> {
  try {
    const gallery = await client.getRandomEnglishGallery();
    const galleryUrl = client.buildGalleryUrl(gallery);
    print("Here is your random English sauce:");
    print(`Gallery ID: ${gallery.id}`);
    print(`Title: ${gallery.englishTitle || "Untitled"}`);
    print(galleryUrl);
    await browser.open(galleryUrl);
  } catch (error) {
    print(error instanceof Error ? error.message : String(error));
  }
}

export class SauceApp {
  readonly #client: UpstreamClient;
  readonly #browser: BrowserOpener;
  readonly #orderCount: number;

  constructor(
    client: UpstreamClient,
    browser: BrowserOpener = systemBrowser,
    orderCount = 1,
  ) {
    this.#client = client;
    this.#browser = browser;
    this.#orderCount = orderCount;
  }

  async run(): Promise<void> {
    for (let i = 0; i < this.#orderCount; i += 1) {
      await openGallery(this.#client, this.#browser);
    }
  }
}

export async function main(): Promise<void> {
  const client = new NhentaiClient();
  try {
    await new SauceApp(client).run();
  } finally {
    await client.close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await main();
}

/** Dev-frontend smoke: Vite dev (React StrictMode) + TypeScript stub
 * on alternate loopback ports. Guards the StrictMode abort deadlock
 * where the first /api/sauce/next was aborted by the simulated
 * unmount and never replaced, leaving the feed on its loading
 * screen. Production E2E cannot catch this; only Vite dev can.
 *
 * Prerequisites: `npm run build` (stub bundle + dist/client).
 * Run via `npm run test:e2e:dev`. Spawns and cleans up only its own
 * processes; never touches 5173/18001/18002 or 8901/8902.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import path from "node:path";
import { expect, test } from "@playwright/test";

const REPO = process.cwd();

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port =
        address && typeof address !== "string" ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function waitForOk(url: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // not up yet
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${url}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

function spawnLogged(
  command: string,
  args: string[],
  env: Record<string, string>,
): ChildProcess {
  const child = spawn(command, args, {
    cwd: REPO,
    env: { ...process.env, ...env },
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", (chunk: Buffer) =>
    process.stdout.write(`[dev-smoke] ${chunk}`),
  );
  child.stderr?.on("data", (chunk: Buffer) =>
    process.stderr.write(`[dev-smoke] ${chunk}`),
  );
  return child;
}

function stop(child: ChildProcess | null): void {
  if (!child?.pid) return;
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      // already gone
    }
  }
}

test("vite dev frontend renders a card against the typescript stub", async ({
  page,
}) => {
  const appPort = await freePort();
  const imgPort = await freePort();
  const vitePort = await freePort();
  let stub: ChildProcess | null = null;
  let vite: ChildProcess | null = null;
  try {
    stub = spawnLogged("node", [path.join(REPO, "dist", "stub-server.mjs")], {
      E2E_APP_PORT: String(appPort),
      E2E_IMG_PORT: String(imgPort),
      FRONTEND_DIST: path.join(REPO, "state-no-frontend-dist"),
      E2E_CORS_ORIGINS: `http://127.0.0.1:${vitePort}`,
    });
    await waitForOk(`http://127.0.0.1:${appPort}/api/health`);

    vite = spawnLogged(
      path.join(REPO, "node_modules", ".bin", "vite"),
      ["--config", "config/vite.config.ts", "--host", "127.0.0.1", "--port", String(vitePort), "--strictPort"],
      { VITE_API_BASE: `http://127.0.0.1:${appPort}` },
    );
    await waitForOk(`http://127.0.0.1:${vitePort}/`);

    const nextResponses: number[] = [];
    const nextFailures: string[] = [];
    const pageErrors: string[] = [];
    page.on("response", (res) => {
      if (/\/api\/(sauce\/next|feed)/.test(res.url())) nextResponses.push(res.status());
    });
    page.on("requestfailed", (req) => {
      if (/\/api\/(sauce\/next|feed)/.test(req.url())) {
        nextFailures.push(req.failure()?.errorText ?? "failed");
      }
    });
    page.on("pageerror", (error) => pageErrors.push(error.message));

    await page.goto(`http://127.0.0.1:${vitePort}/`);
    const card = page.locator("article:not([aria-hidden])").first();
    await expect(card).toBeVisible({ timeout: 10_000 });
    await expect(card.getByText(/Page 1 of 6/).first()).toBeVisible();
    await expect(page.getByText("Loading your first sauce…")).toHaveCount(0);

    // The StrictMode deadlock signature was a sole aborted request
    // with no successful replacement.
    expect(nextResponses.some((c) => c === 200 || c === 201)).toBe(true);
    expect(pageErrors).toEqual([]);
  } finally {
    stop(vite);
    stop(stub);
  }
});

test("built client served by the backend renders a card without vite", async ({
  page,
}) => {
  const appPort = await freePort();
  const imgPort = await freePort();
  let stub: ChildProcess | null = null;
  try {
    stub = spawnLogged("node", [path.join(REPO, "dist", "stub-server.mjs")], {
      E2E_APP_PORT: String(appPort),
      E2E_IMG_PORT: String(imgPort),
      FRONTEND_DIST: path.join(REPO, "dist", "client"),
    });
    await waitForOk(`http://127.0.0.1:${appPort}/api/health`);
    await page.goto(`http://127.0.0.1:${appPort}/`);
    const card = page.locator("article:not([aria-hidden])").first();
    await expect(card).toBeVisible({ timeout: 10_000 });
    await expect(card.getByText(/Page 1 of 6/).first()).toBeVisible();
  } finally {
    stop(stub);
  }
});

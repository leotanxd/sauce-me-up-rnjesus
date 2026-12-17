/** Dev-frontend smoke config: only e2e/dev-frontend.spec.ts, which
 * spawns its own alternate-port Vite dev + TypeScript stub servers.
 * No webServer here and no reuse of the production E2E ports. */
import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "../e2e",
  testMatch: "dev-frontend.spec.ts",
  timeout: 60_000,
  expect: { timeout: 10_000 },
  workers: 1,
  reporter: [["list"]],
  use: {
    trace: "retain-on-failure",
  },
  projects: [{ name: "desktop", use: { ...devices["Desktop Chrome"] } }],
});

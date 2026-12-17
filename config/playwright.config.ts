// Playwright E2E smoke suite: the real built app (dist/client,
// served by the real TypeScript backend) against a generative stub
// upstream — see e2e/stub-server.ts. Hermetic: no live network, no
// real upstream quota spent. Prerequisites: `npm run build`.
import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "../e2e",
  testMatch: "*.spec.ts",
  testIgnore: "dev-frontend.spec.ts",
  timeout: 60_000,
  expect: { timeout: 10_000 },
  workers: 1,
  reporter: [["list"]],
  use: {
    baseURL: "http://127.0.0.1:8901",
    trace: "retain-on-failure",
  },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"] } },
    { name: "mobile", use: { ...devices["Pixel 7"] } },
  ],
  webServer: {
    command: "node ../dist/stub-server.mjs",
    url: "http://127.0.0.1:8901/api/health",
    env: { E2E_APP_PORT: "8901", E2E_IMG_PORT: "8902" },
    reuseExistingServer: !process.env.CI,
    timeout: 60_000,
  },
});

/** CI performance budget (research-performance-features.md §c).
 *
 * Boots the built app against the generative stub upstream (same
 * harness shape as scripts/bench-extended.ts: dist/stub-server.mjs
 * on free loopback ports; bench-extended runs its full suite on
 * import, so the small stub-spawn helper is mirrored here rather
 * than imported) and gates client/render cost in Playwright
 * Chromium: desktop 1280x800 and Pixel 7 with 4x CPU throttle,
 * 2 warmup runs discarded + 9 measured, fresh context per run,
 * service workers BLOCKED (cache-first shell would make cold
 * first-card numbers meaningless).
 *
 * Stub != real upstream: this budget covers client/render cost
 * only. Upstream latency is covered by bench/metrics, not here.
 *
 * Flake control: judge median + p95 (never max); one automatic
 * retry of the whole run on a budget breach, failing only if both
 * attempts breach; 80-100% of a budget is a warning, not a failure.
 * Locally (non-CI) a loadavg > 2 at start skips the gate with a
 * warning — shared-CPU stall clusters are weather, not regressions
 * (override with --force). Desktop frame p95 is a regression
 * ceiling (headless software raster), mobile is the real gate.
 *
 * Usage: npm run build && npm run perf:budget [-- --force] [-- --out f]
 * Artifact JSON: --out, else $PERF_BUDGET_OUT, else ./perf-budget.json
 * in CI (uploaded by ci.yml on failure), else
 * ../state/benchmarks/perf-budget-<stamp>.json locally.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { brotliCompressSync } from "node:zlib";

const REPO = process.cwd();
const WARMUP_RUNS = 2;
const MEASURED_RUNS = 9;
const LOADAVG_SKIP = 2;

interface Budgets {
  firstCardMedianMs: number;
  firstCardP95Ms: number;
  frameP95Ms: number;
  transferredBytes: number;
  layoutShift: number;
}

const BUDGETS: Record<"desktop" | "mobile", Budgets> = {
  desktop: {
    firstCardMedianMs: 300,
    firstCardP95Ms: 450,
    frameP95Ms: 100, // ceiling: headless software raster (see header)
    transferredBytes: 150 * 1024,
    layoutShift: 0,
  },
  mobile: {
    firstCardMedianMs: 650,
    firstCardP95Ms: 900,
    frameP95Ms: 34, // two 60Hz frames (33.3ms) + rounding
    transferredBytes: 150 * 1024,
    layoutShift: 0,
  },
};
const BUNDLE_BROTLI_BUDGET = 70 * 1024; // JS+CSS, build artifact

interface RunSample {
  firstCardMs: number;
  frameP95Ms: number;
  transferredBytes: number;
  layoutShift: number;
}

interface Check {
  name: string;
  value: number;
  budget: number;
  status: "pass" | "warn" | "fail";
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return Number.NaN;
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[Math.min(rank, sorted.length) - 1];
}

function median(values: number[]): number {
  return percentile([...values].sort((a, b) => a - b), 50);
}

function p95(values: number[]): number {
  return percentile([...values].sort((a, b) => a - b), 95);
}

function check(name: string, value: number, budget: number): Check {
  const status =
    !Number.isFinite(value) || value > budget
      ? "fail"
      : budget > 0 && value > budget * 0.8
        ? "warn"
        : "pass";
  return { name, value, budget, status };
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = address && typeof address !== "string" ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

class Stub {
  child: ChildProcess | null = null;
  appPort = 0;
  imgPort = 0;

  get base(): string {
    return `http://127.0.0.1:${this.appPort}`;
  }

  async start(): Promise<void> {
    this.appPort = await freePort();
    this.imgPort = await freePort();
    this.child = spawn("node", ["dist/stub-server.mjs"], {
      cwd: REPO,
      env: {
        ...process.env,
        E2E_APP_PORT: String(this.appPort),
        E2E_IMG_PORT: String(this.imgPort),
        E2E_FAIL_SEARCH: "0",
        FRONTEND_DIST: path.join(REPO, "dist", "client"),
      },
      detached: true,
      stdio: "ignore",
    });
    const started = performance.now();
    for (;;) {
      try {
        const res = await fetch(`${this.base}/api/health`);
        if (res.ok) return;
      } catch {
        // not up yet
      }
      if (performance.now() - started > 30_000) {
        throw new Error("stub did not become healthy");
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  async stop(): Promise<void> {
    if (!this.child?.pid) return;
    const pid = this.child.pid;
    this.child = null;
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      return;
    }
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      try {
        process.kill(pid, 0);
      } catch {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // already gone
    }
  }

  async restart(): Promise<void> {
    await this.stop();
    await this.start();
  }
}

function bundleBrotliBytes(): number {
  const assetsDir = path.join(REPO, "dist", "client", "assets");
  let total = 0;
  for (const name of readdirSync(assetsDir)) {
    if (!/\.(js|css)$/.test(name)) continue;
    const sidecar = path.join(assetsDir, `${name}.br`);
    total += existsSync(sidecar)
      ? readFileSync(sidecar).length
      : brotliCompressSync(readFileSync(path.join(assetsDir, name))).length;
  }
  return total;
}

async function measureScenario(
  stub: Stub,
  scenario: "desktop" | "mobile",
): Promise<RunSample[]> {
  const { chromium, devices } = await import("@playwright/test");
  const browser = await chromium.launch();
  const samples: RunSample[] = [];
  try {
    for (let run = -WARMUP_RUNS; run < MEASURED_RUNS; run += 1) {
      if (run > 0 && run % 5 === 0) await stub.restart();
      const context = await browser.newContext({
        ...(scenario === "desktop"
          ? { viewport: { width: 1280, height: 800 } }
          : devices["Pixel 7"]),
        // Cold numbers only: never let the SW shell cache in.
        serviceWorkers: "block",
      });
      const page = await context.newPage();
      if (scenario === "mobile") {
        const cdp = await context.newCDPSession(page);
        await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
      }
      await page.addInitScript(() => {
        const w = globalThis as unknown as Record<string, unknown>;
        w.__layoutShift = 0;
        try {
          new (globalThis as unknown as {
            PerformanceObserver: new (
              cb: (list: {
                getEntries: () => Array<Record<string, unknown>>;
              }) => void,
            ) => { observe: (opts: Record<string, unknown>) => void };
          }).PerformanceObserver((list) => {
            for (const entry of list.getEntries()) {
              const shift = entry as { value?: number; hadRecentInput?: boolean };
              if (!shift.hadRecentInput) {
                w.__layoutShift =
                  (w.__layoutShift as number) + (shift.value ?? 0);
              }
            }
          }).observe({ type: "layout-shift", buffered: true });
        } catch {
          // observer unsupported: shift stays zero
        }
      });
      const started = performance.now();
      await page.goto(`${stub.base}/`, { waitUntil: "commit" });
      await page
        .locator("article:not([aria-hidden])")
        .first()
        .waitFor({ state: "visible", timeout: 15_000 });
      const firstCardMs = performance.now() - started;
      const transferredBytes = await page.evaluate(() => {
        const resources = performance.getEntriesByType(
          "resource",
        ) as unknown as Array<{ transferSize?: number }>;
        return resources.reduce(
          (sum, entry) => sum + (entry.transferSize ?? 0),
          0,
        );
      });
      // Frame p95 during a 10-card fling (same cadence as e2e).
      await page
        .locator("article")
        .nth(2)
        .waitFor({ state: "attached", timeout: 15_000 })
        .catch(() => undefined);
      const frameP95Ms = await page.evaluate(async () => {
        const g = globalThis as unknown as {
          document: { querySelector(sel: string): { clientHeight: number; scrollTop: number } | null };
          requestAnimationFrame(cb: (t: number) => void): void;
        };
        const main = g.document.querySelector("main");
        if (!main) return Number.NaN;
        const deltas: number[] = [];
        let last = performance.now();
        let collecting = true;
        const loop = (t: number) => {
          deltas.push(t - last);
          last = t;
          if (collecting) g.requestAnimationFrame(loop);
        };
        g.requestAnimationFrame(loop);
        const h = main.clientHeight;
        for (let i = 1; i <= 10; i += 1) {
          main.scrollTop = i * h;
          await new Promise((r) => setTimeout(r, 90));
        }
        collecting = false;
        const steady = deltas.slice(10).filter((d) => d > 0 && d < 1000);
        steady.sort((a, b) => a - b);
        // Too few frames in a 900ms fling is severe jank, not a
        // pass: report a ceiling value so the gate fails loudly.
        if (steady.length < 10) return 999;
        return steady[Math.floor(steady.length * 0.95)] ?? 999;
      });
      const layoutShift = await page.evaluate(
        () =>
          (globalThis as unknown as Record<string, unknown>)
            .__layoutShift as number,
      );
      if (run >= 0) {
        samples.push({ firstCardMs, frameP95Ms, transferredBytes, layoutShift });
      }
      await context.close();
    }
  } finally {
    await browser.close();
  }
  return samples;
}

interface Attempt {
  checks: Check[];
  samples: Record<string, RunSample[]>;
  bundleBrotliBytes: number;
  passed: boolean;
}

async function runAttempt(stub: Stub): Promise<Attempt> {
  const checks: Check[] = [];
  const samples: Record<string, RunSample[]> = {};
  for (const scenario of ["desktop", "mobile"] as const) {
    await stub.restart();
    const runs = await measureScenario(stub, scenario);
    samples[scenario] = runs;
    const budget = BUDGETS[scenario];
    checks.push(
      check(
        `${scenario}.firstCardMedianMs`,
        median(runs.map((r) => r.firstCardMs)),
        budget.firstCardMedianMs,
      ),
      check(
        `${scenario}.firstCardP95Ms`,
        p95(runs.map((r) => r.firstCardMs)),
        budget.firstCardP95Ms,
      ),
      check(
        `${scenario}.frameP95Ms`,
        median(runs.map((r) => r.frameP95Ms)),
        budget.frameP95Ms,
      ),
      check(
        `${scenario}.transferredBytes`,
        median(runs.map((r) => r.transferredBytes)),
        budget.transferredBytes,
      ),
      check(
        `${scenario}.layoutShift`,
        Math.max(...runs.map((r) => r.layoutShift)),
        budget.layoutShift,
      ),
    );
  }
  const bundle = bundleBrotliBytes();
  checks.push(check("bundle.jsCssBrotliBytes", bundle, BUNDLE_BROTLI_BUDGET));
  return {
    checks,
    samples,
    bundleBrotliBytes: bundle,
    passed: checks.every((entry) => entry.status !== "fail"),
  };
}

function argValue(name: string): string | null {
  const index = process.argv.indexOf(name);
  return index >= 0 ? (process.argv[index + 1] ?? null) : null;
}

function artifactPath(): string {
  const explicit = argValue("--out") ?? process.env.PERF_BUDGET_OUT;
  if (explicit) return path.resolve(REPO, explicit);
  if (process.env.CI) return path.join(REPO, "perf-budget.json");
  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\..*/, "Z");
  return path.join(
    REPO,
    "..",
    "state",
    "benchmarks",
    `perf-budget-${stamp}.json`,
  );
}

async function main(): Promise<void> {
  if (
    !existsSync(path.join(REPO, "dist", "client", "index.html")) ||
    !existsSync(path.join(REPO, "dist", "stub-server.mjs"))
  ) {
    throw new Error("dist missing; run npm run build first");
  }
  const loadavg = os.loadavg();
  const force = process.argv.includes("--force");
  const skipped = !force && !process.env.CI && loadavg[0] > LOADAVG_SKIP;

  const artifact: Record<string, unknown> = {
    schema: 1,
    capturedAt: new Date().toISOString(),
    machine: {
      platform: os.platform(),
      arch: os.arch(),
      cpuCount: os.cpus().length,
      node: process.version,
      loadavg,
      ci: Boolean(process.env.CI),
    },
    methodology: {
      warmupRuns: WARMUP_RUNS,
      measuredRuns: MEASURED_RUNS,
      scenarios: "desktop 1280x800; Pixel 7 + 4x CPU throttle",
      serviceWorkers: "blocked (cold shell numbers)",
      judge: "median + p95; one full retry on breach; 80-100% = warn",
      caveat:
        "stub upstream: client/render cost only, not upstream latency",
    },
    budgets: { ...BUDGETS, bundleBrotliBytes: BUNDLE_BROTLI_BUDGET },
    skipped,
    attempts: [] as Attempt[],
    passed: skipped ? null : false,
  };

  if (skipped) {
    console.warn(
      `perf-budget: SKIPPED (loadavg ${loadavg[0].toFixed(2)} > ${LOADAVG_SKIP}); ` +
        "rerun when quiet or pass --force. Gate not evaluated.",
    );
  } else {
    const stub = new Stub();
    try {
      await stub.start();
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const result = await runAttempt(stub);
        (artifact.attempts as Attempt[]).push(result);
        for (const entry of result.checks) {
          console.log(
            `perf-budget attempt ${attempt + 1}: ${entry.name} ` +
              `${entry.value.toFixed(entry.value < 10 ? 3 : 0)} / ${entry.budget} ${entry.status.toUpperCase()}`,
          );
        }
        if (result.passed) {
          artifact.passed = true;
          break;
        }
        if (attempt === 0) {
          console.warn("perf-budget: breach on attempt 1; retrying once");
        }
      }
    } finally {
      await stub.stop();
    }
  }

  const file = artifactPath();
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(artifact, null, 2)}\n`);
  console.log(
    `perf-budget: ${skipped ? "skipped" : artifact.passed ? "PASS" : "FAIL"} artifact=${file}`,
  );
  if (!skipped && !artifact.passed) process.exitCode = 1;
}

await main();

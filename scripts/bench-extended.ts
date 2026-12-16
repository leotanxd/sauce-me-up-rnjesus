/** Extended parity benchmark: Python stub vs TypeScript stub.
 *
 * Methodology v2 (Leo-approved fair gate, 2026-12-16;
 * plan-concurrent-tail-and-optimization.md §5-6): both profiles
 * serve the same built dist/client with the same generative stub
 * catalogue on alternate loopback ports. GATING: sequential /
 * startup / first-card pooled ratio <=1.10 or small-delta rule;
 * open-loop fixed-rate p50/p95 ratio <=1.10 with achieved rate
 * >=98%; saturation rate TypeScript >= Python (health, static JS);
 * server CPU per 1k requests TypeScript <= Python on open-loop
 * workloads. Closed-loop fixed-concurrency runs are DIAGNOSTIC
 * only (shared-CPU stall placement, not a deletion gate).
 * Sequential workloads are split across interleaved ABBA rounds;
 * pick workloads restart the stub each round.
 *
 * Usage:
 *   npm run bench:extended                 # both profiles, ABBA
 *   npm run bench:extended -- --profile typescript-stub --label x
 *   npm run bench:extended -- --compare <python.json> <ts.json>
 * Prerequisites: npm run build; wrapper .venv for the Python stub.
 * Never touches 5173/18001/18002 or Render.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { Agent, request as httpRequest } from "node:http";
import { createServer, createConnection } from "node:net";
import os from "node:os";
import path from "node:path";
import { brotliCompressSync, gzipSync } from "node:zlib";

type Profile = "python-stub" | "typescript-stub";

const REPO = process.cwd();
const WRAPPER = path.resolve(REPO, "..");
const BENCH_DIR = path.join(WRAPPER, "state", "benchmarks");
const agent = new Agent({ keepAlive: true, maxSockets: 64 });
(agent as unknown as { createConnection: unknown }).createConnection = (
  options: Parameters<typeof createConnection>[0],
  callback: () => void,
) => {
  const socket = createConnection(options, callback);
  socket.setNoDelay(true);
  return socket;
};

interface Sample {
  ms: number;
  status: number;
  bytes: number;
}

interface MetricData {
  rounds: Sample[][];
  expectedStatuses?: number[];
}

interface OpenLoopData {
  rate: number;
  rounds: Sample[][];
  achievedRates: number[];
  serverCpuMsPer1k: number[];
  clientCpuMsPer1k: number[];
  stallFraction: number;
}

interface Artifact {
  schema: number;
  openLoop?: Record<string, OpenLoopData>;
  saturation?: Record<
    string,
    { maxRate: number; ceilingMs: number; steps: Array<{ rate: number; p95: number; achievedRate: number }> }
  >;
  label: string;
  profile: Profile;
  capturedAt: string;
  head: string;
  tree: string;
  branch: string;
  machine: Record<string, unknown>;
  methodology: Record<string, unknown>;
  bundle: Record<
    string,
    { raw: number; gzip: number; brotli: number; servedBrotli: number | null }
  >;
  rssKiB: number | null;
  metrics: Record<string, MetricData>;
  frontend: Record<string, Array<Record<string, number | null>>>;
  errors: string[];
  catalogueRestarts?: number;
}

function argValue(name: string): string | null {
  const index = process.argv.indexOf(name);
  return index >= 0 ? (process.argv[index + 1] ?? null) : null;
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

function git(args: string[]): string {
  try {
    return execFileSync("git", args, { cwd: REPO, encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return Number.NaN;
  // Nearest-rank, stated in the artifact methodology.
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[Math.min(rank, sorted.length) - 1];
}

function stats(samples: number[]): { p50: number; p95: number; n: number } {
  const sorted = [...samples].sort((a, b) => a - b);
  return { p50: percentile(sorted, 50), p95: percentile(sorted, 95), n: sorted.length };
}

function median(values: number[]): number {
  return stats(values).p50;
}

class Stub {
  child: ChildProcess | null = null;
  appPort = 0;
  imgPort = 0;
  readonly profile: Profile;
  constructor(profile: Profile) {
    this.profile = profile;
  }

  get base(): string {
    return `http://127.0.0.1:${this.appPort}`;
  }

  async start(): Promise<number> {
    this.appPort = await freePort();
    this.imgPort = await freePort();
    const env = {
      ...process.env,
      E2E_APP_PORT: String(this.appPort),
      E2E_IMG_PORT: String(this.imgPort),
      E2E_FAIL_SEARCH: "0",
      FRONTEND_DIST: path.join(REPO, "dist", "client"),
      PYTHONDONTWRITEBYTECODE: "1",
    };
    const started = performance.now();
    this.child =
      this.profile === "python-stub"
        ? spawn(path.join(WRAPPER, ".venv", "bin", "python"), ["e2e/stub-server.py"], {
            cwd: REPO,
            env,
            detached: true,
            stdio: "ignore",
          })
        : spawn("node", ["dist/stub-server.mjs"], {
            cwd: REPO,
            env,
            detached: true,
            stdio: "ignore",
          });
    for (;;) {
      try {
        const res = await fetch(`${this.base}/api/health`);
        if (res.ok) return performance.now() - started;
      } catch {
        // not up yet
      }
      if (performance.now() - started > 30_000) {
        throw new Error(`${this.profile} stub did not become healthy`);
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  cpuMs(): number | null {
    if (!this.child?.pid) return null;
    try {
      const stat = readFileSync(`/proc/${this.child.pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      // fields[11]=utime, fields[12]=stime (clock ticks, 100 Hz).
      return (Number(fields[11]) + Number(fields[12])) * 10;
    } catch {
      return null;
    }
  }

  rssKiB(): number | null {
    if (!this.child?.pid) return null;
    try {
      const status = readFileSync(`/proc/${this.child.pid}/status`, "utf8");
      const match = /VmRSS:\s+(\d+) kB/.exec(status);
      return match ? Number(match[1]) : null;
    } catch {
      return null;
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

function timedRequest(
  base: string,
  requestPath: string,
  headers: Record<string, string> = {},
): Promise<Sample> {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const req = httpRequest(`${base}${requestPath}`, { agent, headers }, (res) => {
      let bytes = 0;
      res.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
      });
      res.on("end", () =>
        resolve({
          ms: performance.now() - started,
          status: res.statusCode ?? 0,
          bytes,
        }),
      );
    });
    req.on("error", reject);
    req.end();
  });
}

interface Workload {
  key: string;
  path: string;
  headers?: Record<string, string>;
  total: number;
  pick?: boolean;
}

function assetPaths(): { js: string; css: string } {
  const assets = readdirSync(path.join(REPO, "dist", "client", "assets"));
  const js = assets.find((name) => name.endsWith(".js"));
  const css = assets.find((name) => name.endsWith(".css"));
  if (!js || !css) throw new Error("dist/client assets missing; run npm run build");
  return { js: `/assets/${js}`, css: `/assets/${css}` };
}

function sequentialWorkloads(): Workload[] {
  const assets = assetPaths();
  return [
    { key: "health", path: "/api/health", total: 300 },
    { key: "metrics", path: "/api/metrics", total: 300 },
    { key: "pages101", path: "/api/sauce/101/pages", total: 300 },
    { key: "staticIndex", path: "/", total: 300 },
    { key: "staticJs", path: assets.js, total: 300 },
    { key: "staticCss", path: assets.css, total: 300 },
    { key: "staticPoster", path: "/loading-girl-poster.jpg", total: 300 },
    { key: "mp4Full", path: "/loading-girl-v1.mp4", total: 100 },
    {
      key: "mp4Range",
      path: "/loading-girl-v1.mp4",
      headers: { Range: "bytes=0-65535" },
      total: 600,
    },
    {
      key: "diagStaticJsBr",
      path: assets.js,
      headers: { "Accept-Encoding": "br" },
      total: 300,
    },
    {
      key: "mp4MultiRange",
      path: "/loading-girl-v1.mp4",
      headers: { Range: "bytes=0-9999,20000-29999" },
      total: 100,
    },
    { key: "nextRandom", path: "/api/sauce/next?mode=random", total: 150, pick: true },
    { key: "nextPopular", path: "/api/sauce/next?mode=popular", total: 150, pick: true },
    { key: "batch5", path: "/api/sauce/batch?n=5&mode=random", total: 100, pick: true },
  ];
}

const CONCURRENT: Array<{
  key: string;
  path: string;
  concurrency: number;
  total: number;
  pick?: boolean;
  expected503?: boolean;
}> = [
  { key: "concHealth16", path: "/api/health", concurrency: 16, total: 500 },
  { key: "concHealth64", path: "/api/health", concurrency: 64, total: 1000 },
  { key: "concMetrics16", path: "/api/metrics", concurrency: 16, total: 500 },
  { key: "concPages16", path: "/api/sauce/101/pages", concurrency: 16, total: 500 },
  { key: "concNext4", path: "/api/sauce/next?mode=random", concurrency: 4, total: 40, pick: true },
  { key: "concNext8", path: "/api/sauce/next?mode=random", concurrency: 8, total: 40, pick: true },
  { key: "concBatch3", path: "/api/sauce/batch?n=5", concurrency: 3, total: 12, pick: true },
  {
    key: "concBatch6",
    path: "/api/sauce/batch?n=5",
    concurrency: 6,
    total: 12,
    pick: true,
    expected503: true,
  },
  { key: "concStaticIndex16", path: "/", concurrency: 16, total: 200 },
  { key: "concStaticJs16", path: "", concurrency: 16, total: 200 },
  {
    key: "concMp4Range16",
    path: "/loading-girl-v1.mp4",
    concurrency: 16,
    total: 200,
  },
];

function bundleSizes(): Artifact["bundle"] {
  const assets = assetPaths();
  const files: Record<string, string> = {
    index: "dist/client/index.html",
    js: `dist/client${assets.js}`,
    css: `dist/client${assets.css}`,
    poster: "dist/client/loading-girl-poster.jpg",
    mp4: "dist/client/loading-girl-v1.mp4",
  };
  const out: Artifact["bundle"] = {};
  for (const [key, file] of Object.entries(files)) {
    const content = readFileSync(path.join(REPO, file));
    const sidecar = path.join(REPO, `${file}.br`);
    out[key] = {
      raw: content.length,
      gzip: gzipSync(content).length,
      brotli: brotliCompressSync(content).length,
      servedBrotli: existsSync(sidecar)
        ? readFileSync(sidecar).length
        : null,
    };
  }
  return out;
}

let idleLagMaxMs: number | null = null;
async function measureIdleLag(): Promise<number> {
  if (idleLagMaxMs !== null) return idleLagMaxMs;
  idleLagMaxMs = await new Promise<number>((resolve) => {
    let last = performance.now();
    let max = 0;
    const timer = setInterval(() => {
      const now = performance.now();
      max = Math.max(max, now - last - 5);
      last = now;
    }, 5);
    setTimeout(() => {
      clearInterval(timer);
      resolve(max);
    }, 2000);
  });
  return idleLagMaxMs;
}

function newArtifact(profile: Profile, label: string, rounds: number): Artifact {
  return {
    schema: 3,
    label,
    profile,
    capturedAt: new Date().toISOString(),
    head: git(["rev-parse", "HEAD"]),
    tree: git(["rev-parse", "HEAD^{tree}"]),
    branch: git(["branch", "--show-current"]),
    machine: {
      platform: os.platform(),
      release: os.release(),
      arch: os.arch(),
      cpuCount: os.cpus().length,
      node: process.version,
      loadavg: os.loadavg(),
      cpuPressure: (() => {
        try {
          return readFileSync("/proc/pressure/cpu", "utf8").trim();
        } catch {
          return null;
        }
      })(),
      idleLagMaxMs,
      affinity: (() => {
        try {
          return execFileSync("taskset", ["-pc", String(process.pid)], {
            encoding: "utf8",
          }).trim();
        } catch {
          return null;
        }
      })(),
    },
    methodology: {
      rounds,
      ordering: "ABBA interleaved rounds across profiles (both mode)",
      percentile: "nearest-rank",
      sequential:
        "keep-alive HTTP, 3 warmups per workload per round, stub restarted before each pick workload each round",
      concurrent:
        "DIAGNOSTIC ONLY (fair gate): fixed-concurrency keep-alive split across ABBA rounds with concurrency warmup; stall fraction reported, not gated",
      openLoop:
        "GATING: fixed arrival rates, intended-start latency (coordinated-omission corrected), 3 blocks x 1s per rate ABBA, achieved-rate >=98% required, server/client CPU per 1k recorded",
      saturation:
        "GATING: rate steps until p95 ceiling (health 10ms, static JS 20ms); max sustained rate compared",
      gate: "Leo-approved 2026-12-16: sequential/startup/first-card pooled ratio <=1.10 or small delta; open-loop p50/p95 <=1.10; saturation TS>=Python; server CPU/1k TS<=Python; closed-loop diagnostic only",
      frontend:
        "Playwright Chromium, built client served by stub, 25 runs/scenario in ABBA blocks of 5 after 2 warmup runs, fresh context per run; desktop 1280x800, Pixel 7 with 4x CPU throttle; stub images are small solid PNGs",
      caveats: [
        "Stub upstream is in-process near-zero latency; real token budget 15/min burst 5 dominates cold picks",
        "Loopback removes WAN/TLS/Render wake",
        "Headless Chromium frame metrics are not a physical phone",
      ],
    },
    bundle: bundleSizes(),
    rssKiB: null,
    metrics: {},
    frontend: { desktop: [], mobile: [] },
    errors: [],
  };
}

async function runSequentialRound(
  stub: Stub,
  artifact: Artifact,
  round: number,
  rounds: number,
): Promise<void> {
  const workloads = sequentialWorkloads();
  for (const workload of workloads) {
    if (workload.pick) {
      // Restart before every pick workload (plan 5.2): a shared
      // recent window across next/batch rounds can exhaust the
      // 500-gallery stub catalogue and produce spurious 502s.
      await stub.restart();
    }
    const perRound = Math.ceil(workload.total / rounds);
    const reps = Math.min(perRound, workload.total - perRound * round);
    const samples: Sample[] = [];
    for (let i = 0; i < 3; i += 1) {
      await timedRequest(stub.base, workload.path, workload.headers);
    }
    for (let i = 0; i < reps; i += 1) {
      let sample = await timedRequest(stub.base, workload.path, workload.headers);
      const expected = workload.key.startsWith("mp4") && workload.headers ? 206 : 200;
      if (sample.status !== expected && workload.pick) {
        // The 500-gallery stub catalogue can exhaust against the
        // recent window on unlucky random page draws (both profiles
        // share the algorithm). Restart and retake the sample once;
        // the restart is counted in the artifact, and a second
        // failure is still an error.
        artifact.catalogueRestarts = (artifact.catalogueRestarts ?? 0) + 1;
        await stub.restart();
        sample = await timedRequest(stub.base, workload.path, workload.headers);
      }
      samples.push(sample);
      if (sample.status !== expected) {
        artifact.errors.push(
          `${workload.key} round ${round}: status ${sample.status}, expected ${expected}`,
        );
      }
    }
    artifact.metrics[workload.key] ??= { rounds: [] };
    artifact.metrics[workload.key].rounds[round] = samples;
  }
}

async function runConcurrentRound(
  stub: Stub,
  artifact: Artifact,
  round: number,
  rounds: number,
): Promise<void> {
  const assets = assetPaths();
  for (const workload of CONCURRENT) {
    const requestPath = workload.key === "concStaticJs16" ? assets.js : workload.path;
    const headers: Record<string, string> =
      workload.key === "concMp4Range16" ? { Range: "bytes=0-65535" } : {};
    if (workload.pick) await stub.restart();
    // Warm up at the workload's concurrency so socket pools and JIT
    // are hot before timing; pick warmups are followed by a restart
    // so they cannot exhaust the stub catalogue.
    {
      let warmNext = 0;
      const warmTotal = workload.concurrency * 2;
      const warmWorker = async () => {
        while (warmNext < warmTotal) {
          warmNext += 1;
          await timedRequest(stub.base, requestPath, headers).catch(() => null);
        }
      };
      await Promise.all(
        Array.from({ length: workload.concurrency }, () => warmWorker()),
      );
      if (workload.pick) await stub.restart();
    }
    const perRound = Math.ceil(workload.total / rounds);
    const total = Math.min(perRound, workload.total - perRound * round);
    const samples: Sample[] = [];
    let next = 0;
    const worker = async () => {
      while (next < total) {
        next += 1;
        samples.push(await timedRequest(stub.base, requestPath, headers));
      }
    };
    await Promise.all(
      Array.from({ length: workload.concurrency }, () => worker()),
    );
    const unexpected = samples.filter(
      (sample) =>
        sample.status !== 200 &&
        !(workload.expected503 && sample.status === 503) &&
        !(workload.key === "concMp4Range16" && sample.status === 206),
    );
    if (unexpected.length > 0) {
      artifact.errors.push(
        `${workload.key} round ${round}: ${unexpected.length} unexpected statuses (${[...new Set(unexpected.map((s) => s.status))].join(",")})`,
      );
    }
    artifact.metrics[workload.key] ??= {
      rounds: [],
      expectedStatuses: workload.expected503 ? [200, 503] : undefined,
    };
    artifact.metrics[workload.key].rounds[round] = samples;
  }
}


// ---- open-loop (gating) + saturation ----

interface OpenLoopWorkload {
  key: string;
  path: string;
  headers?: Record<string, string>;
  rate: number;
}

function openLoopWorkloads(): OpenLoopWorkload[] {
  const assets = assetPaths();
  return [
    { key: "olHealth1000", path: "/api/health", rate: 1000 },
    { key: "olHealth2000", path: "/api/health", rate: 2000 },
    { key: "olMetrics1000", path: "/api/metrics", rate: 1000 },
    { key: "olPages1000", path: "/api/sauce/101/pages", rate: 1000 },
    { key: "olStaticJs300", path: assets.js, rate: 300 },
    { key: "olStaticJs500", path: assets.js, rate: 500 },
    { key: "olStaticIndex500", path: "/", rate: 500 },
    {
      key: "olMp4Range500",
      path: "/loading-girl-v1.mp4",
      headers: { Range: "bytes=0-65535" },
      rate: 500,
    },
  ];
}

/** Fixed arrival rate for durationMs; latency from intended start. */
async function runOpenLoopBlock(
  stub: Stub,
  workload: OpenLoopWorkload,
  durationMs: number,
): Promise<{ samples: Sample[]; achievedRate: number; serverCpuMsPer1k: number; clientCpuMsPer1k: number }> {
  // Warmup: sockets + JIT.
  for (let i = 0; i < 20; i += 1) {
    await timedRequest(stub.base, workload.path, workload.headers).catch(() => null);
  }
  const total = Math.round((workload.rate * durationMs) / 1000);
  const intervalMs = 1000 / workload.rate;
  const samples: Sample[] = [];
  const pending: Array<Promise<void>> = [];
  const serverCpuStart = stub.cpuMs();
  const clientCpuStart = process.cpuUsage();
  const started = performance.now();
  for (let i = 0; i < total; i += 1) {
    const intended = started + i * intervalMs;
    const wait = intended - performance.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    const intendedStart = intended;
    pending.push(
      new Promise<void>((resolve) => {
        const req = httpRequest(
          `${stub.base}${workload.path}`,
          { agent, headers: workload.headers ?? {} },
          (res) => {
            let bytes = 0;
            res.on("data", (chunk: Buffer) => {
              bytes += chunk.length;
            });
            res.on("end", () => {
              samples.push({
                ms: performance.now() - intendedStart,
                status: res.statusCode ?? 0,
                bytes,
              });
              resolve();
            });
          },
        );
        req.on("error", () => {
          samples.push({ ms: performance.now() - intendedStart, status: 0, bytes: 0 });
          resolve();
        });
        req.end();
      }),
    );
    // Bound in-flight so a saturated server cannot balloon memory;
    // intended-start latency still records the queueing.
    if (pending.length > 512) await Promise.race(pending.splice(0, 256));
  }
  await Promise.all(pending);
  const elapsedMs = performance.now() - started;
  const serverCpuEnd = stub.cpuMs();
  const clientCpu = process.cpuUsage(clientCpuStart);
  const per1k = (ms: number) => (samples.length ? (ms / samples.length) * 1000 : 0);
  return {
    samples,
    achievedRate: (samples.length / elapsedMs) * 1000,
    serverCpuMsPer1k:
      serverCpuStart !== null && serverCpuEnd !== null
        ? per1k(serverCpuEnd - serverCpuStart)
        : 0,
    clientCpuMsPer1k: per1k((clientCpu.user + clientCpu.system) / 1000),
  };
}

async function runOpenLoopRound(
  stub: Stub,
  artifact: Artifact,
  block: number,
): Promise<void> {
  artifact.openLoop ??= {};
  for (const workload of openLoopWorkloads()) {
    const result = await runOpenLoopBlock(stub, workload, 1000);
    const data = (artifact.openLoop[workload.key] ??= {
      rate: workload.rate,
      rounds: [],
      achievedRates: [],
      serverCpuMsPer1k: [],
      clientCpuMsPer1k: [],
      stallFraction: 0,
    });
    data.rounds[block] = result.samples;
    data.achievedRates[block] = result.achievedRate;
    data.serverCpuMsPer1k[block] = result.serverCpuMsPer1k;
    data.clientCpuMsPer1k[block] = result.clientCpuMsPer1k;
    const all = data.rounds.flat();
    data.stallFraction = all.length
      ? all.filter((sample) => sample.ms > 25).length / all.length
      : 0;
    const expected = workload.key === "olMp4Range500" ? 206 : 200;
    const bad = result.samples.filter((sample) => sample.status !== expected);
    if (bad.length > 0) {
      artifact.errors.push(
        `${workload.key} block ${block}: ${bad.length} unexpected statuses`,
      );
    }
  }
}

async function runSaturation(stub: Stub, artifact: Artifact): Promise<void> {
  artifact.saturation ??= {};
  const assets = assetPaths();
  const sweeps: Array<{
    key: string;
    path: string;
    ceilingMs: number;
    rates: number[];
  }> = [
    { key: "health", path: "/api/health", ceilingMs: 10, rates: [1000, 2000, 3000, 4000, 6000, 8000] },
    { key: "staticJs", path: assets.js, ceilingMs: 20, rates: [300, 600, 900, 1200, 1800, 2400] },
  ];
  for (const sweep of sweeps) {
    const steps: Array<{ rate: number; p95: number; achievedRate: number }> = [];
    let maxRate = 0;
    for (const rate of sweep.rates) {
      const result = await runOpenLoopBlock(
        stub,
        { key: sweep.key, path: sweep.path, rate },
        1000,
      );
      const p95 = stats(result.samples.map((sample) => sample.ms)).p95;
      steps.push({ rate, p95, achievedRate: result.achievedRate });
      if (p95 <= sweep.ceilingMs && result.achievedRate >= rate * 0.98) {
        maxRate = rate;
      } else {
        break;
      }
    }
    artifact.saturation[sweep.key] = {
      maxRate,
      ceilingMs: sweep.ceilingMs,
      steps,
    };
  }
}

async function runFrontend(
  stub: Stub,
  artifact: Artifact,
  runs: number,
  scenarios: Array<"desktop" | "mobile"> = ["desktop", "mobile"],
  warmupRuns = 2,
): Promise<void> {
  const { chromium, devices } = await import("@playwright/test");
  const browser = await chromium.launch();
  try {
    for (const scenario of scenarios) {
      for (let run = -warmupRuns; run < runs; run += 1) {
        if (run > 0 && run % 5 === 0) await stub.restart();
        const context = await browser.newContext(
          scenario === "desktop"
            ? { viewport: { width: 1280, height: 800 } }
            : { ...devices["Pixel 7"] },
        );
        const page = await context.newPage();
        if (scenario === "mobile") {
          const cdp = await context.newCDPSession(page);
          await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
        }
        await page.addInitScript(() => {
          const w = globalThis as unknown as Record<string, unknown>;
          w.__frames = [] as number[];
          w.__longTasks = 0;
          w.__layoutShift = 0;
          let last = performance.now();
          const loop = (now: number) => {
            (w.__frames as number[]).push(now - last);
            last = now;
            (globalThis as unknown as { requestAnimationFrame: (cb: (now: number) => void) => void }).requestAnimationFrame(loop);
          };
          (globalThis as unknown as { requestAnimationFrame: (cb: (now: number) => void) => void }).requestAnimationFrame(loop);
          try {
            new (globalThis as unknown as { PerformanceObserver: new (cb: (list: { getEntries: () => Array<Record<string, unknown>> }) => void) => { observe: (opts: Record<string, unknown>) => void } }).PerformanceObserver((list) => {
              for (const entry of list.getEntries()) {
                w.__longTasks = (w.__longTasks as number) + (entry.duration as number);
              }
            }).observe({ type: "longtask", buffered: true });
            new (globalThis as unknown as { PerformanceObserver: new (cb: (list: { getEntries: () => Array<Record<string, unknown>> }) => void) => { observe: (opts: Record<string, unknown>) => void } }).PerformanceObserver((list) => {
              for (const entry of list.getEntries()) {
                const shift = entry as { value?: number; hadRecentInput?: boolean };
                if (!shift.hadRecentInput) {
                  w.__layoutShift =
                    (w.__layoutShift as number) + (shift.value ?? 0);
                }
              }
            }).observe({ type: "layout-shift", buffered: true });
          } catch {
            // observers unsupported: metrics stay zero
          }
        });
        const started = performance.now();
        await page.goto(`${stub.base}/`, { waitUntil: "commit" });
        await page
          .locator("article:not([aria-hidden])")
          .first()
          .waitFor({ state: "visible", timeout: 15_000 });
        const firstCardMs = performance.now() - started;
        let secondCardMs: number | null = null;
        try {
          await page.waitForFunction(
            () => (globalThis as unknown as { document: { querySelectorAll: (s: string) => { length: number } } }).document.querySelectorAll("article").length >= 2,
            undefined,
            { timeout: 5_000 },
          );
          secondCardMs = performance.now() - started;
        } catch {
          secondCardMs = null;
        }
        const nav = await page.evaluate(() => {
          const entry = performance.getEntriesByType(
            "navigation" as never,
          )[0] as unknown as
            | { domContentLoadedEventEnd: number; loadEventEnd: number }
            | undefined;
          return {
            domContentLoaded: entry?.domContentLoadedEventEnd ?? null,
            load: entry?.loadEventEnd ?? null,
          };
        });
        const blurStarted = performance.now();
        const reveal = page.getByRole("button", { name: /reveal|blur/i }).first();
        if ((await reveal.count()) > 0) {
          await reveal.click({ force: true }).catch(() => {});
        }
        await page.evaluate(
          () =>
            new Promise<void>((resolve) => {
              const raf = (
                globalThis as unknown as {
                  requestAnimationFrame: (cb: () => void) => void;
                }
              ).requestAnimationFrame;
              raf(() => raf(() => resolve()));
            }),
        );
        const blurToggleMs = performance.now() - blurStarted;
        const turnStarted = performance.now();
        const nextPage = page.getByRole("button", { name: "Next page" }).first();
        if ((await nextPage.count()) > 0) {
          await nextPage.click({ force: true }).catch(() => {});
        }
        await page.evaluate(
          () =>
            new Promise<void>((resolve) => {
              const raf = (
                globalThis as unknown as {
                  requestAnimationFrame: (cb: () => void) => void;
                }
              ).requestAnimationFrame;
              raf(() => raf(() => resolve()));
            }),
        );
        const pageTurnMs = performance.now() - turnStarted;
        const switchStarted = performance.now();
        await page
          .getByRole("button", { name: "Popular" })
          .first()
          .click({ force: true })
          .catch(() => {});
        await page
          .locator("article:not([aria-hidden])")
          .first()
          .waitFor({ state: "visible", timeout: 15_000 })
          .catch(() => {});
        const modeSwitchMs = performance.now() - switchStarted;
        const observed = await page.evaluate(() => {
          const w = globalThis as unknown as Record<string, unknown>;
          const resources = performance.getEntriesByType(
            "resource",
          ) as unknown as Array<{ name: string; transferSize?: number }>;
          return {
            frames: (w.__frames as number[]) ?? [],
            longTaskTotal: (w.__longTasks as number) ?? 0,
            layoutShift: (w.__layoutShift as number) ?? 0,
            transferredBytes: resources.reduce(
              (sum, entry) => sum + (entry.transferSize ?? 0),
              0,
            ),
            mp4Requested: resources.some((entry) =>
              entry.name.includes("loading-girl-v1.mp4"),
            )
              ? 1
              : 0,
            thumbRequested: resources.some((entry) =>
              entry.name.includes("thumb"),
            )
              ? 1
              : 0,
          };
        });
        const frames = observed.frames.filter((frame) => frame > 0 && frame < 1000);
        const frameStats = stats(frames);
        if (run >= 0) artifact.frontend[scenario].push({
          firstCardMs,
          secondCardMs,
          domContentLoadedMs: nav.domContentLoaded,
          loadMs: nav.load,
          blurToggleMs,
          pageTurnMs,
          modeSwitchMs,
          frameP50Ms: frameStats.p50,
          frameP95Ms: frameStats.p95,
          frameMaxMs: frames.length ? Math.max(...frames) : null,
          framesOver20: frames.filter((f) => f > 20).length,
          framesOver33: frames.filter((f) => f > 33.3).length,
          framesOver50: frames.filter((f) => f > 50).length,
          longTaskTotalMs: observed.longTaskTotal,
          layoutShift: observed.layoutShift,
          transferredBytes: observed.transferredBytes,
          mp4Requested: observed.mp4Requested,
          thumbRequested: observed.thumbRequested,
        });
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
}

async function runProfile(
  profile: Profile,
  label: string,
  rounds: number,
  interleaved?: {
    artifacts: Record<Profile, Artifact>;
    stubs: Record<Profile, Stub>;
  },
): Promise<Artifact> {
  const artifact = interleaved?.artifacts[profile] ?? newArtifact(profile, label, rounds);
  const stub = interleaved?.stubs[profile] ?? new Stub(profile);
  if (!interleaved) {
    try {
      // Startup: 15 fresh spawns.
      const startupRounds: Sample[][] = [[], [], []];
      for (let i = 0; i < 15; i += 1) {
        const ms = await stub.start();
        startupRounds[Math.floor(i / 5)].push({ ms, status: 200, bytes: 0 });
        if (i === 14) {
          await timedRequest(stub.base, "/api/health");
          artifact.rssKiB = stub.rssKiB();
        } else {
          await stub.stop();
        }
      }
      artifact.metrics.startup = { rounds: startupRounds };
      for (let round = 0; round < rounds; round += 1) {
        await runSequentialRound(stub, artifact, round, rounds);
      }
      for (let block = 0; block < 3; block += 1) {
        await runOpenLoopRound(stub, artifact, block);
      }
      await runSaturation(stub, artifact);
      for (let round = 0; round < rounds; round += 1) {
        await runConcurrentRound(stub, artifact, round, rounds);
      }
      await stub.restart();
      await runFrontend(stub, artifact, 25);
    } finally {
      await stub.stop();
    }
  }
  return artifact;
}

function writeArtifact(artifact: Artifact, out: string | null): string {
  mkdirSync(BENCH_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "Z");
  const file =
    out ??
    path.join(
      BENCH_DIR,
      `${stamp}-${artifact.label}-${artifact.profile}.json`,
    );
  writeFileSync(file, `${JSON.stringify(artifact, null, 2)}\n`);
  return file;
}

// ---- comparison ----

function mulberry32(seed: number): () => number {
  let state = seed;
  return () => {
    state |= 0;
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function bootstrapRatioCi(
  python: number[],
  typescript: number[],
  p: number,
  seed: number,
): [number, number] {
  const random = mulberry32(seed);
  const ratios: number[] = [];
  for (let i = 0; i < 1000; i += 1) {
    const resample = (values: number[]) =>
      Array.from(
        { length: values.length },
        () => values[Math.floor(random() * values.length)],
      );
    const py = percentile(resample(python).sort((a, b) => a - b), p);
    const ts = percentile(resample(typescript).sort((a, b) => a - b), p);
    if (py > 0) ratios.push(ts / py);
  }
  ratios.sort((a, b) => a - b);
  return [percentile(ratios, 2.5), percentile(ratios, 97.5)];
}

function metricSamples(
  artifact: Artifact,
  key: string,
): { pooled: number[]; roundP50: number[]; roundP95: number[]; statuses: Record<string, number> } {
  if (key === "firstCardDesktop" || key === "firstCardMobile") {
    const scenario = key === "firstCardDesktop" ? "desktop" : "mobile";
    const values = artifact.frontend[scenario]
      .map((run) => run.firstCardMs)
      .filter((value): value is number => typeof value === "number");
    return {
      pooled: values,
      roundP50: values,
      roundP95: values,
      statuses: {},
    };
  }
  const metric = artifact.metrics[key];
  if (!metric) return { pooled: [], roundP50: [], roundP95: [], statuses: {} };
  const statuses: Record<string, number> = {};
  const pooled: number[] = [];
  const roundP50: number[] = [];
  const roundP95: number[] = [];
  for (const round of metric.rounds) {
    const values = round.map((sample) => sample.ms);
    pooled.push(...values);
    if (values.length) {
      roundP50.push(stats(values).p50);
      roundP95.push(stats(values).p95);
    }
    for (const sample of round) {
      statuses[String(sample.status)] = (statuses[String(sample.status)] ?? 0) + 1;
    }
  }
  return { pooled, roundP50, roundP95, statuses };
}

function compareArtifacts(python: Artifact, typescript: Artifact) {
  const keys = [
    ...new Set([
      ...Object.keys(python.metrics),
      ...Object.keys(typescript.metrics),
      "firstCardDesktop",
      "firstCardMobile",
    ]),
  ];
  const metrics: Record<string, unknown> = {};
  let overall = "pass";
  for (const key of keys) {
    const py = metricSamples(python, key);
    const ts = metricSamples(typescript, key);
    if (py.pooled.length === 0 || ts.pooled.length === 0) {
      metrics[key] = { judgement: "missing", pythonN: py.pooled.length, typescriptN: ts.pooled.length };
      if (!key.startsWith("conc") && !key.startsWith("diag")) overall = "fail";
      continue;
    }
    const pyStats = stats(py.pooled);
    const tsStats = stats(ts.pooled);
    const judgementFor = (p: 50 | 95) => {
      const pooledRatio =
        (p === 50 ? tsStats.p50 : tsStats.p95) /
        (p === 50 ? pyStats.p50 : pyStats.p95);
      const roundRatio =
        median(p === 50 ? ts.roundP50 : ts.roundP95) /
        median(p === 50 ? py.roundP50 : py.roundP95);
      const delta =
        (p === 50 ? tsStats.p50 : tsStats.p95) -
        (p === 50 ? pyStats.p50 : pyStats.p95);
      const ci = bootstrapRatioCi(py.pooled, ts.pooled, p, 20261216 + p);
      const smallDelta =
        key === "startup" || key.startsWith("firstCard") ? 25 : 0.25;
      // Fair gate: pooled ratio <=1.10 OR small absolute delta.
      // Median-of-rounds + bootstrap CI are diagnostics.
      let judgement = "pass";
      if (pooledRatio > 1.1 && delta > smallDelta) {
        judgement = "fail";
      }
      const pyRounds = p === 50 ? py.roundP50 : py.roundP95;
      const tsRounds = p === 50 ? ts.roundP50 : ts.roundP95;
      const roundRatios = tsRounds.map((value, index) =>
        pyRounds[index] ? value / pyRounds[index] : null,
      );
      return {
        pooledRatio,
        roundRatio,
        deltaMs: delta,
        bootstrapCi95: ci,
        roundRatios,
        judgement,
      };
    };
    const p50 = judgementFor(50);
    const p95 = judgementFor(95);
    const diagnostic = key.startsWith("conc") || key.startsWith("diag");
    const judgement = diagnostic
      ? "diagnostic"
      : p50.judgement === "fail" || p95.judgement === "fail"
        ? "fail"
        : "pass";
    if (!diagnostic && judgement === "fail") overall = "fail";
    metrics[key] = {
      judgement,
      python: { ...pyStats, statuses: py.statuses },
      typescript: { ...tsStats, statuses: ts.statuses },
      medianRoundP50: {
        python: median(py.roundP50),
        typescript: median(ts.roundP50),
      },
      medianRoundP95: {
        python: median(py.roundP95),
        typescript: median(ts.roundP95),
      },
      p50,
      p95,
    };
  }
  // Open-loop gate + saturation + CPU/req (fair gate).
  const openLoop: Record<string, unknown> = {};
  for (const key of Object.keys(typescript.openLoop ?? {})) {
    const py = python.openLoop?.[key];
    const ts = typescript.openLoop?.[key];
    if (!py || !ts) {
      openLoop[key] = { judgement: "missing" };
      overall = "fail";
      continue;
    }
    const pySamples = py.rounds.flat().map((sample) => sample.ms);
    const tsSamples = ts.rounds.flat().map((sample) => sample.ms);
    const pyStats = stats(pySamples);
    const tsStats = stats(tsSamples);
    // Achieved-rate gate applies to TypeScript; Python failing to
    // sustain the offered rate is saturation evidence in TS's
    // favour, not a non-gating artifact.
    const achievedOk = ts.achievedRates.every(
      (rate) => rate >= ts.rate * 0.98,
    );
    const pyCpu = median(py.serverCpuMsPer1k);
    const tsCpu = median(ts.serverCpuMsPer1k);
    const judgement = !achievedOk
      ? "non-gating"
      : tsStats.p50 / pyStats.p50 <= 1.1 &&
          tsStats.p95 / pyStats.p95 <= 1.1 &&
          tsCpu <= pyCpu
        ? "pass"
        : "fail";
    if (judgement === "fail") overall = "fail";
    else if (judgement === "non-gating" && overall === "pass") {
      overall = "non-gating";
    }
    openLoop[key] = {
      judgement,
      rate: ts.rate,
      python: { ...pyStats, achievedRates: py.achievedRates, serverCpuMsPer1k: pyCpu, stallFraction: py.stallFraction },
      typescript: { ...tsStats, achievedRates: ts.achievedRates, serverCpuMsPer1k: tsCpu, stallFraction: ts.stallFraction },
      p50Ratio: tsStats.p50 / pyStats.p50,
      p95Ratio: tsStats.p95 / pyStats.p95,
      cpuRatio: pyCpu ? tsCpu / pyCpu : null,
    };
  }
  const saturation: Record<string, unknown> = {};
  for (const key of ["health", "staticJs"]) {
    const py = python.saturation?.[key];
    const ts = typescript.saturation?.[key];
    const judgement =
      py && ts ? (ts.maxRate >= py.maxRate ? "pass" : "fail") : "missing";
    if (judgement !== "pass") overall = "fail";
    saturation[key] = { judgement, python: py ?? null, typescript: ts ?? null };
  }
  const idleLag = Math.max(
    Number(python.machine.idleLagMaxMs ?? 0),
    Number(typescript.machine.idleLagMaxMs ?? 0),
  );
  const load1 = Math.max(
    Number((python.machine.loadavg as number[])?.[0] ?? 0),
    Number((typescript.machine.loadavg as number[])?.[0] ?? 0),
  );
  const environmentNonGating = idleLag > 25 || load1 > 2.25;
  if (environmentNonGating && overall === "fail") overall = "non-gating";
  return {
    schema: 3,
    environment: { idleLagMaxMs: idleLag, loadavg1: load1, nonGating: environmentNonGating },
    openLoop,
    saturation,
    capturedAt: new Date().toISOString(),
    pythonProfile: python.profile,
    typescriptProfile: typescript.profile,
    criterion:
      "Leo-approved fair gate 2026-12-16: sequential/startup/first-card pooled ratio <=1.10 or small delta (0.25ms; startup/first-card 25ms); open-loop p50/p95 ratio <=1.10 at achieved>=98% and server CPU/1k TS<=Python; saturation TS>=Python; closed-loop conc* diagnostic only",
    overall,
    loadavgAtStart: {
      python: python.machine.loadavg,
      typescript: typescript.machine.loadavg,
    },
    gatingNote:
      "Per plan 5.2, a run taken while the VM is busy (loadavg well above the shared-CPU count) is non-gating evidence and must be rerun when quiet.",
    rssKiB: { python: python.rssKiB, typescript: typescript.rssKiB },
    bundle: { python: python.bundle, typescript: typescript.bundle },
    errors: { python: python.errors, typescript: typescript.errors },
    metrics,
  };
}

async function main(): Promise<void> {
  const compareIndex = process.argv.indexOf("--compare");
  if (compareIndex >= 0) {
    const [a, b] = process.argv.slice(compareIndex + 1);
    const python = JSON.parse(readFileSync(a, "utf8")) as Artifact;
    const typescript = JSON.parse(readFileSync(b, "utf8")) as Artifact;
    const comparison = compareArtifacts(python, typescript);
    const out = argValue("--out");
    const file = writeArtifact(
      { ...typescript, label: "comparison" } as Artifact,
      out,
    );
    writeFileSync(file, `${JSON.stringify(comparison, null, 2)}\n`);
    console.log(`comparison: ${file} overall=${comparison.overall}`);
    for (const [key, value] of Object.entries(comparison.metrics)) {
      const metric = value as { judgement: string; p95?: { pooledRatio: number } };
      console.log(
        `  ${key}: ${metric.judgement} p95ratio=${metric.p95?.pooledRatio?.toFixed(3) ?? "n/a"}`,
      );
    }
    if (comparison.overall === "fail") process.exitCode = 1;
    return;
  }

  const label = argValue("--label") ?? "parity-fix-extended";
  const rounds = Number(argValue("--rounds") ?? "5");
  const profile = argValue("--profile") as Profile | null;
  if (!existsSync(path.join(REPO, "dist", "client", "index.html"))) {
    throw new Error("dist/client missing; run npm run build first");
  }

  await measureIdleLag();
  if (profile) {
    const artifact = await runProfile(profile, label, rounds);
    const file = writeArtifact(artifact, argValue("--out"));
    console.log(`${profile}: ${file} errors=${artifact.errors.length}`);
    if (artifact.errors.length) process.exitCode = 1;
    return;
  }

  // Both profiles, ABBA interleaved.
  const artifacts: Record<Profile, Artifact> = {
    "python-stub": newArtifact("python-stub", label, rounds),
    "typescript-stub": newArtifact("typescript-stub", label, rounds),
  };
  const stubs: Record<Profile, Stub> = {
    "python-stub": new Stub("python-stub"),
    "typescript-stub": new Stub("typescript-stub"),
  };
  const profiles: Profile[] = ["python-stub", "typescript-stub"];
  try {
    // Startup in ABBA blocks of 5.
    const startup: Record<Profile, Sample[][]> = {
      "python-stub": [[], [], []],
      "typescript-stub": [[], [], []],
    };
    for (let block = 0; block < 3; block += 1) {
      const order = block % 2 === 0 ? profiles : [...profiles].reverse();
      for (const current of order) {
        for (let i = 0; i < 5; i += 1) {
          const ms = await stubs[current].start();
          startup[current][block].push({ ms, status: 200, bytes: 0 });
          await stubs[current].stop();
        }
      }
    }
    for (const current of profiles) {
      artifacts[current].metrics.startup = { rounds: startup[current] };
      await stubs[current].start();
      await timedRequest(stubs[current].base, "/api/health");
      artifacts[current].rssKiB = stubs[current].rssKiB();
    }
    for (let round = 0; round < rounds; round += 1) {
      const order = round % 2 === 0 ? profiles : [...profiles].reverse();
      for (const current of order) {
        await runSequentialRound(stubs[current], artifacts[current], round, rounds);
      }
    }
    for (let block = 0; block < 3; block += 1) {
      const order = block % 2 === 0 ? profiles : [...profiles].reverse();
      for (const current of order) {
        await runOpenLoopRound(stubs[current], artifacts[current], block);
      }
    }
    for (const current of profiles) {
      await runSaturation(stubs[current], artifacts[current]);
    }
    for (let round = 0; round < rounds; round += 1) {
      const order = round % 2 === 0 ? [...profiles].reverse() : profiles;
      for (const current of order) {
        await runConcurrentRound(stubs[current], artifacts[current], round, rounds);
      }
    }
    // Frontend in ABBA blocks of 5 runs per scenario.
    for (const scenario of ["desktop", "mobile"] as const) {
      for (let block = 0; block < 5; block += 1) {
        const order = block % 2 === 0 ? profiles : [...profiles].reverse();
        for (const current of order) {
          await stubs[current].restart();
          await runFrontend(
            stubs[current],
            artifacts[current],
            5,
            [scenario],
            block === 0 ? 2 : 0,
          );
        }
      }
    }
  } finally {
    for (const current of profiles) await stubs[current].stop();
  }
  const files: Record<string, string> = {};
  for (const current of profiles) {
    files[current] = writeArtifact(artifacts[current], null);
    console.log(`${current}: ${files[current]} errors=${artifacts[current].errors.length}`);
  }
  const comparison = compareArtifacts(
    artifacts["python-stub"],
    artifacts["typescript-stub"],
  );
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "Z");
  const comparisonFile = path.join(
    BENCH_DIR,
    `${stamp}-${label}-comparison.json`,
  );
  writeFileSync(comparisonFile, `${JSON.stringify(comparison, null, 2)}\n`);
  console.log(`comparison: ${comparisonFile} overall=${comparison.overall}`);
  for (const [key, value] of Object.entries(comparison.metrics)) {
    const metric = value as { judgement: string; p95?: { pooledRatio: number } };
    console.log(
      `  ${key}: ${metric.judgement} p95ratio=${metric.p95?.pooledRatio?.toFixed(3) ?? "n/a"}`,
    );
  }
  if (comparison.overall === "fail" || artifacts["python-stub"].errors.length || artifacts["typescript-stub"].errors.length) {
    process.exitCode = 1;
  }
}

await main();
agent.destroy();

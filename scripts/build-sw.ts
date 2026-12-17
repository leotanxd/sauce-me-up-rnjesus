/** Build the service worker: bundle src/client/sw.ts to
 * dist/client/sw.js with the precache manifest + build version
 * inlined (esbuild define). Run AFTER `vite build` and AFTER
 * precompress (see build:client), so sw.js itself never gets
 * .br/.gz sidecars — it must stay byte-fresh for update checks and
 * is served no-cache by the existing static policy (non-/assets/).
 *
 * Precache: "/" + "/index.html" (app shell), hashed /assets/*.js|css,
 * and the loading poster. The MP4 is deliberately excluded (413 KB,
 * range-served, HTTP cache handles it).
 *
 * Version: short SHA-256 over the precached files' contents, so any
 * shell change produces a new shell cache generation.
 *
 * Emergency kill switch: SW_SELF_DESTROY=1 npm run build:client
 * emits a self-destroying sw.js (deletes sauce-* caches, unregisters,
 * reloads clients on activate). Deploy that to testing to evict a
 * bad SW, then ship a normal build again.
 */

import { build } from "esbuild";
import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

const DIST = path.resolve(process.cwd(), "dist", "client");
const selfDestroy = process.env.SW_SELF_DESTROY === "1";

async function exists(file: string): Promise<boolean> {
  try {
    return (await stat(file)).isFile();
  } catch {
    return false;
  }
}

const precache: string[] = ["/", "/index.html"];
const hash = createHash("sha256");

const indexHtml = path.join(DIST, "index.html");
if (!(await exists(indexHtml))) {
  throw new Error("dist/client/index.html missing; run vite build first");
}
hash.update(await readFile(indexHtml));

const assetsDir = path.join(DIST, "assets");
for (const name of (await readdir(assetsDir)).sort()) {
  // Hashed JS/CSS only — never the .br/.gz precompress sidecars.
  if (!/\.(js|css)$/.test(name)) continue;
  precache.push(`/assets/${name}`);
  hash.update(name);
  hash.update(await readFile(path.join(assetsDir, name)));
}

const poster = path.join(DIST, "loading-girl-poster.jpg");
if (await exists(poster)) {
  precache.push("/loading-girl-poster.jpg");
  hash.update(await readFile(poster));
}

const version = selfDestroy
  ? `destroy-${hash.digest("hex").slice(0, 12)}`
  : hash.digest("hex").slice(0, 12);

await build({
  entryPoints: ["src/client/sw.ts"],
  outfile: path.join(DIST, "sw.js"),
  bundle: true,
  platform: "browser",
  format: "iife",
  target: "es2022",
  minify: true,
  sourcemap: false,
  define: {
    __SW_VERSION__: JSON.stringify(version),
    __SW_PRECACHE__: JSON.stringify(precache),
    __SW_SELF_DESTROY__: JSON.stringify(selfDestroy),
  },
  logLevel: "info",
});

console.log(
  `build-sw: dist/client/sw.js version=${version} precache=${precache.length} entries` +
    (selfDestroy ? " SELF-DESTROY variant" : ""),
);

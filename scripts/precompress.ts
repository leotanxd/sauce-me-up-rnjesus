/** Build-time precompression: write .br/.gz sidecars next to text
 * assets in dist/client. The static handler serves them by
 * Accept-Encoding (identity fallback, ranges identity-only), so
 * first load transfers brotli bytes with zero per-request CPU. */

import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";

const COMPRESSIBLE = new Set([
  ".js",
  ".mjs",
  ".css",
  ".html",
  ".svg",
  ".json",
  ".txt",
  ".map",
]);
const MIN_BYTES = 256;

async function walk(dir: string): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await walk(full);
      continue;
    }
    if (!COMPRESSIBLE.has(path.extname(entry.name).toLowerCase())) continue;
    const body = await readFile(full);
    if (body.length < MIN_BYTES) continue;
    const brotli = brotliCompressSync(body, {
      params: { [constants.BROTLI_PARAM_QUALITY]: 11 },
    });
    const gzip = gzipSync(body, { level: 9 });
    if (brotli.length < body.length) await writeFile(`${full}.br`, brotli);
    if (gzip.length < body.length) await writeFile(`${full}.gz`, gzip);
    console.log(
      `precompress ${path.relative(process.cwd(), full)}: ${body.length} -> br ${brotli.length} / gz ${gzip.length}`,
    );
  }
}

await walk(path.resolve(process.cwd(), "dist", "client"));

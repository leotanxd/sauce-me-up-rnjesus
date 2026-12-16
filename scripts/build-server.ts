/** Bundle server, CLI, and E2E stub with esbuild. */

import { build } from "esbuild";
import { readdir, rm } from "node:fs/promises";

for (const name of await readdir("dist").catch(() => [])) {
  if (/^(server|cli|stub-server)\.(js|mjs)$/.test(name)) {
    await rm(`dist/${name}`, { force: true });
  }
}

await build({
  entryPoints: {
    server: "src/server/main.ts",
    cli: "src/server/cli.ts",
    "stub-server": "e2e/stub-server.ts",
  },
  outdir: "dist",
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  external: ["undici"],
  sourcemap: false,
  logLevel: "info",
});

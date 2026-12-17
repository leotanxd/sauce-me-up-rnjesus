/** Run the TypeScript API and Vite client together for local development. */

import { spawn, type ChildProcess } from "node:child_process";

const children: ChildProcess[] = [];
let stopping = false;

function run(command: string, args: string[], env: NodeJS.ProcessEnv): ChildProcess {
  const child = spawn(command, args, { stdio: "inherit", env });
  children.push(child);
  child.on("exit", (code) => {
    if (!stopping) {
      stopping = true;
      for (const other of children) {
        if (other !== child && !other.killed) other.kill("SIGTERM");
      }
      process.exitCode = code ?? 1;
    }
  });
  return child;
}

await new Promise<void>((resolve, reject) => {
  const build = spawn(
    process.execPath,
    ["--experimental-strip-types", "scripts/build-server.ts"],
    { stdio: "inherit" },
  );
  build.on("exit", (code) =>
    code === 0 ? resolve() : reject(new Error(`build failed (${code})`)),
  );
});

run(process.execPath, ["dist/server.mjs"], {
  ...process.env,
  HOST: "127.0.0.1",
  PORT: process.env.PORT ?? "8000",
  FRONTEND_DIST: process.env.FRONTEND_DIST ?? "dist/client",
});
run("npx", ["vite", "--config", "config/vite.config.ts", "--host", "127.0.0.1", "--port", "5173"], process.env);

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    stopping = true;
    for (const child of children) if (!child.killed) child.kill("SIGTERM");
  });
}

/** Production/local server entry point. */

import { createApp } from "./app.js";

const port = Number(process.env.PORT ?? "8000");
const host = process.env.HOST ?? "0.0.0.0";
const app = createApp({
  settings: {
    // Hanime kill switch / index override (testing source).
    ...(process.env.HANIME_ENABLED !== undefined
      ? { hanimeEnabled: process.env.HANIME_ENABLED !== "0" }
      : {}),
    ...(process.env.HANIME_INDEX_URL
      ? { hanimeIndexUrl: process.env.HANIME_INDEX_URL }
      : {}),
  },
});

app.server.listen(port, host, () => {
  console.log(`Sauce Me Up listening on http://${host}:${port}`);
});

let shuttingDown = false;
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void app.close().finally(() => process.exit(0));
  });
}

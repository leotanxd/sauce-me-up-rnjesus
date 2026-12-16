/** Production/local server entry point. */

import { createApp } from "./app.js";

const port = Number(process.env.PORT ?? "8000");
const host = process.env.HOST ?? "0.0.0.0";
const app = createApp();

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

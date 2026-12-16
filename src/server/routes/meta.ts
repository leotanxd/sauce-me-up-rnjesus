/** Health and metrics route helpers. */

import type { HealthOut } from "../../shared/api-types.js";

function isoSeconds(epochSeconds: number): string {
  return new Date(epochSeconds * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function buildHealth(
  lastSuccessAt: number | null,
  freshSeconds: number,
  now: number = Date.now() / 1000,
  cooldownUntil: number | null = null,
): HealthOut {
  const upstream: HealthOut["upstream"] =
    lastSuccessAt === null
      ? { lastSuccessAt: null, upstreamStatus: "unknown" }
      : {
          lastSuccessAt: isoSeconds(lastSuccessAt),
          upstreamStatus:
            now - lastSuccessAt <= freshSeconds ? "ok" : "stale",
        };
  if (cooldownUntil !== null) {
    upstream.cooldownUntil = isoSeconds(cooldownUntil);
  }
  return { status: "ok", upstream };
}

/**
 * Image-origin preconnect (optimization slice 4): one
 * <link rel="preconnect"> per image origin actually seen, so the
 * next card's image skips DNS/TLS setup. CDN host varies by media
 * hash, so origins are derived from real image URLs and capped —
 * never preconnect speculatively. Respects Data Saver.
 */

const MAX_ORIGINS = 4;
const seen = new Set<string>();

export function preconnectImageOrigin(url: string | null | undefined): void {
  if (!url || typeof document === "undefined") return;
  const connection = (
    navigator as Navigator & { connection?: { saveData?: boolean } }
  ).connection;
  if (connection?.saveData) return;
  let origin: string;
  try {
    origin = new URL(url).origin;
  } catch {
    return;
  }
  if (!origin.startsWith("http") || seen.has(origin)) return;
  if (seen.size >= MAX_ORIGINS) return;
  seen.add(origin);
  const link = document.createElement("link");
  link.rel = "preconnect";
  link.href = origin;
  // No crossOrigin: card <img> loads are no-cors, and the
  // preconnected socket must match that mode to be reused.
  document.head.appendChild(link);
}

/** Test hook: forget preconnected origins. */
export function resetPreconnectForTests(): void {
  seen.clear();
}

/** Hand-rolled service worker (no Workbox: one bundle, five route
 * classes). Built by scripts/build-sw.ts, which inlines the precache
 * manifest + build version via esbuild `define`:
 *   __SW_VERSION__       build hash; names the shell cache
 *   __SW_PRECACHE__      ["/", "/index.html", "/assets/*", poster]
 *   __SW_SELF_DESTROY__  emergency kill-switch variant (see below)
 * In dev/tests the defines are absent and the fallbacks apply; the
 * listener registration at the bottom only runs inside a real
 * ServiceWorkerGlobalScope, so unit tests can import the pure router.
 *
 * Strategy per route class (research-performance-features.md §a):
 *   navigations        network-first, cached-shell fallback. A
 *                      navigation response is only cached when it
 *                      carries our app marker — Render's
 *                      "APPLICATION LOADING" placeholder must never
 *                      become the offline shell.
 *   /assets/*, poster  cache-first (hashed/immutable, precached)
 *   /api/img/*         cache-first, runtime cache capped ~150
 *   hanime posters     stale-while-revalidate (cross-origin, opaque)
 *   /api/* (feed,      network-only, NEVER cached: feed responses
 *     sauce, health,   encode session cursor / no-repeat / waiting
 *     metrics)         state; replaying one would break all three.
 *   full-page CDN,     network-only in v1 (size + privacy).
 *     MP4, Range       MP4 range requests always pass through;
 *                      partial responses cannot be cache.put safely.
 *
 * Update flow: no unconditional skipWaiting. A new SW waits, the
 * page shows an "Update available" toast (main.tsx), and only the
 * user's Refresh click posts SKIP_WAITING. clients.claim() runs on
 * first install only, so the first visit gets the offline shell
 * without a reload but later deploys never swap mid-scroll.
 * Activate keeps the previous shell generation (an old page in
 * memory may still request its hashed assets after a deploy; the
 * server no longer has them, the cache is the only copy).
 *
 * Kill switches: VITE_SW_ENABLED=0 at build time (no registration),
 * ?nosw=1 in the page (unregister + clear, main.tsx), and the
 * self-destroy variant: build with SW_SELF_DESTROY=1 and deploy the
 * resulting sw.js — on activate it deletes every sauce-* cache,
 * unregisters itself, and reloads clients.
 */

declare const __SW_VERSION__: string | undefined;
declare const __SW_PRECACHE__: string[] | undefined;
declare const __SW_SELF_DESTROY__: boolean | undefined;

export const SW_VERSION =
  typeof __SW_VERSION__ !== "undefined" ? __SW_VERSION__ : "dev";
export const SW_PRECACHE: readonly string[] =
  typeof __SW_PRECACHE__ !== "undefined" ? __SW_PRECACHE__ : [];
export const SW_SELF_DESTROY =
  typeof __SW_SELF_DESTROY__ !== "undefined" ? __SW_SELF_DESTROY__ : false;

export const SHELL_CACHE_PREFIX = "sauce-shell-";
export const IMG_CACHE = "sauce-img-v1";
export const IMG_CACHE_CAP = 150;
export const POSTER_PATH = "/loading-girl-poster.jpg";

export function shellCacheName(version: string = SW_VERSION): string {
  return `${SHELL_CACHE_PREFIX}${version}`;
}

export type SwStrategy =
  | "passthrough" // do not intercept: network-only
  | "navigation" // network-first, shell fallback
  | "cache-first-shell"
  | "cache-first-img"
  | "swr-img";

export interface RouteInput {
  url: string;
  /** Origin of the SW scope, e.g. "https://example.com". */
  origin: string;
  method?: string;
  /** Request.mode ("navigate" for page loads). */
  mode?: string;
  /** Request.destination ("image", "video", ...). */
  destination?: string;
  hasRange?: boolean;
}

/** Cross-origin hosts whose posters may be SWR-cached. Mirrors the
 * img-proxy allowlist's hanime entries; full-page nhentai CDN images
 * are deliberately absent (network-only in v1). */
const HANIME_POSTER_SUFFIXES = [
  "hanime.tv",
  "freeanimehentai.net",
  "htv-services.com",
] as const;

export function isHanimePosterHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return HANIME_POSTER_SUFFIXES.some(
    (suffix) => host === suffix || host.endsWith(`.${suffix}`),
  );
}

/** Pure strategy router: URL + request shape -> cache strategy. */
export function routeRequest(input: RouteInput): SwStrategy {
  if ((input.method ?? "GET") !== "GET") return "passthrough";
  // Range requests (loading MP4) can never be served from / stored
  // in the Cache API safely.
  if (input.hasRange) return "passthrough";

  let url: URL;
  try {
    url = new URL(input.url, input.origin);
  } catch {
    return "passthrough";
  }
  if (url.pathname.toLowerCase().endsWith(".mp4")) return "passthrough";

  if (url.origin !== input.origin) {
    if (
      input.destination === "image" &&
      isHanimePosterHost(url.hostname)
    ) {
      return "swr-img";
    }
    return "passthrough";
  }

  if (input.mode === "navigate") return "navigation";
  if (url.pathname === "/sw.js") return "passthrough";
  if (url.pathname.startsWith("/api/img/")) return "cache-first-img";
  // Feed / sauce / health / metrics / every other API: network-only.
  if (url.pathname.startsWith("/api/")) return "passthrough";
  if (url.pathname.startsWith("/assets/")) return "cache-first-shell";
  if (url.pathname === POSTER_PATH) return "cache-first-shell";
  return "passthrough";
}

/** True only for our real app shell HTML. Guards against caching
 * Render's "APPLICATION LOADING" placeholder (or any other HTML a
 * waking/erroring host returns) as the offline shell. */
export function isAppShellHtml(
  body: string,
  contentType: string | null | undefined,
): boolean {
  if (contentType && !contentType.toLowerCase().includes("text/html")) {
    return false;
  }
  if (/application loading/i.test(body)) return false;
  return body.includes('id="root"') && body.includes("Sauce Me Up");
}

/** Oldest-first keys to delete so `keys` fits `cap`. Cache API
 * keys() order is insertion order, which is all the ageing we need. */
export function trimExcessKeys<T>(keys: readonly T[], cap: number): T[] {
  if (cap < 0) return [...keys];
  return keys.length > cap ? keys.slice(0, keys.length - cap) : [];
}

/** Shell caches to delete on activate: keep the current generation
 * plus the most recently created previous one (caches.keys() is in
 * creation order); drop everything older. */
export function shellCachesToDelete(
  cacheNames: readonly string[],
  current: string,
): string[] {
  const shells = cacheNames.filter((name) =>
    name.startsWith(SHELL_CACHE_PREFIX),
  );
  const previous = shells.filter((name) => name !== current);
  const keepPrevious = previous.at(-1);
  return previous.filter((name) => name !== keepPrevious);
}

/** Non-shell sauce-* caches to delete on activate (stale runtime
 * cache generations), keeping the current image cache. */
export function staleCachesToDelete(cacheNames: readonly string[]): string[] {
  return cacheNames.filter(
    (name) =>
      name.startsWith("sauce-") &&
      !name.startsWith(SHELL_CACHE_PREFIX) &&
      name !== IMG_CACHE,
  );
}

// ---- runtime (ServiceWorkerGlobalScope only) ----

interface SwRequest {
  url: string;
  method: string;
  mode: string;
  destination: string;
  headers: { get(name: string): string | null };
  clone(): SwRequest;
}

interface SwResponse {
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  clone(): SwResponse;
  text(): Promise<string>;
}

interface SwCache {
  match(request: SwRequest | string): Promise<SwResponse | undefined>;
  put(request: SwRequest | string, response: SwResponse): Promise<void>;
  delete(request: SwRequest | string): Promise<boolean>;
  keys(): Promise<Array<{ url: string }>>;
}

interface SwEvent {
  request: SwRequest;
  waitUntil(promise: Promise<unknown>): void;
  respondWith(promise: Promise<SwResponse>): void;
  data?: unknown;
}

interface SwScope {
  location: { origin: string };
  caches: {
    open(name: string): Promise<SwCache>;
    keys(): Promise<string[]>;
    delete(name: string): Promise<boolean>;
    match(request: SwRequest | string): Promise<SwResponse | undefined>;
  };
  fetch(input: SwRequest | string, init?: unknown): Promise<SwResponse>;
  skipWaiting(): Promise<void>;
  clients: {
    claim(): Promise<void>;
    matchAll(options?: unknown): Promise<
      Array<{ navigate(url: string): Promise<unknown>; url: string }>
    >;
  };
  registration: { unregister(): Promise<boolean> };
  navigator?: {
    storage?: {
      estimate(): Promise<{ usage?: number; quota?: number }>;
    };
  };
  addEventListener(type: string, listener: (event: SwEvent) => void): void;
}

const scope = globalThis as unknown as Partial<SwScope> & {
  skipWaiting?: unknown;
};

if (
  typeof scope.addEventListener === "function" &&
  typeof scope.skipWaiting === "function" &&
  scope.caches
) {
  const sw = scope as SwScope;
  const shellCache = shellCacheName();
  let firstInstall = false;

  async function safePut(
    cache: SwCache,
    key: SwRequest | string,
    response: SwResponse,
  ): Promise<void> {
    try {
      await cache.put(key, response);
    } catch {
      // Quota / opaque-padding errors must never break display.
    }
  }

  async function trimImgCache(cache: SwCache): Promise<void> {
    try {
      const keys = await cache.keys();
      for (const key of trimExcessKeys(keys, IMG_CACHE_CAP)) {
        await cache.delete(key.url);
      }
    } catch {
      // Trimming is best-effort.
    }
  }

  async function storageNearlyFull(): Promise<boolean> {
    try {
      const estimate = await sw.navigator?.storage?.estimate();
      if (!estimate?.quota) return false;
      return (estimate.usage ?? 0) / estimate.quota > 0.9;
    } catch {
      return false;
    }
  }

  async function precache(): Promise<void> {
    const existing = await sw.caches.keys();
    firstInstall = !existing.some(
      (name) => name.startsWith(SHELL_CACHE_PREFIX) && name !== shellCache,
    );
    const cache = await sw.caches.open(shellCache);
    for (const path of SW_PRECACHE) {
      // "reload" bypasses the HTTP cache so a stale index.html can
      // never be precached under a fresh version name.
      const response = await sw.fetch(path, { cache: "reload" });
      if (!response.ok) {
        throw new Error(`precache failed for ${path}: ${response.status}`);
      }
      if (path === "/" || path.endsWith(".html")) {
        const body = await response.clone().text();
        if (!isAppShellHtml(body, response.headers.get("content-type"))) {
          // Placeholder / foreign HTML: fail the install so any
          // previous SW (with a good shell) stays in control.
          throw new Error(`precache refused non-app shell at ${path}`);
        }
      }
      await cache.put(path, response);
    }
  }

  async function activate(): Promise<void> {
    if (SW_SELF_DESTROY) {
      for (const name of await sw.caches.keys()) {
        if (name.startsWith("sauce-")) await sw.caches.delete(name);
      }
      await sw.registration.unregister();
      const clients = await sw.clients.matchAll({ type: "window" });
      await Promise.all(
        clients.map((client) => client.navigate(client.url).catch(() => null)),
      );
      return;
    }
    const names = await sw.caches.keys();
    for (const name of [
      ...shellCachesToDelete(names, shellCache),
      ...staleCachesToDelete(names),
    ]) {
      await sw.caches.delete(name);
    }
    if (firstInstall) await sw.clients.claim();
  }

  async function handleNavigation(
    event: SwEvent,
  ): Promise<SwResponse> {
    try {
      const response = await sw.fetch(event.request);
      if (response.ok) {
        const body = await response.clone().text().catch(() => "");
        if (isAppShellHtml(body, response.headers.get("content-type"))) {
          const cache = await sw.caches.open(shellCache);
          event.waitUntil(safePut(cache, "/", response.clone()));
        }
        // Placeholder HTML is returned as-is (Render is waking) but
        // never cached over the good shell.
      }
      return response;
    } catch (error) {
      const cached =
        (await (await sw.caches.open(shellCache)).match("/")) ??
        (await sw.caches.match("/")) ??
        (await sw.caches.match("/index.html"));
      if (cached) return cached;
      throw error;
    }
  }

  async function handleCacheFirstShell(
    event: SwEvent,
  ): Promise<SwResponse> {
    const cache = await sw.caches.open(shellCache);
    const cached =
      (await cache.match(event.request)) ??
      // Previous generation may hold this hashed asset.
      (await sw.caches.match(event.request));
    if (cached) return cached;
    const response = await sw.fetch(event.request);
    if (response.ok) {
      event.waitUntil(safePut(cache, event.request, response.clone()));
    }
    return response;
  }

  async function handleCacheFirstImg(
    event: SwEvent,
  ): Promise<SwResponse> {
    const cache = await sw.caches.open(IMG_CACHE);
    const cached = await cache.match(event.request);
    if (cached) return cached;
    const response = await sw.fetch(event.request);
    if (response.ok && !(await storageNearlyFull())) {
      event.waitUntil(
        safePut(cache, event.request, response.clone()).then(() =>
          trimImgCache(cache),
        ),
      );
    }
    return response;
  }

  async function handleSwrImg(event: SwEvent): Promise<SwResponse> {
    const cache = await sw.caches.open(IMG_CACHE);
    const cached = await cache.match(event.request);
    const network = (async () => {
      const response = await sw.fetch(event.request);
      // Opaque cross-origin responses have status 0 / ok=false;
      // they are still cacheable and displayable as images.
      if (
        (response.ok || response.status === 0) &&
        !(await storageNearlyFull())
      ) {
        await safePut(cache, event.request, response.clone());
        await trimImgCache(cache);
      }
      return response;
    })();
    if (cached) {
      event.waitUntil(network.catch(() => undefined));
      return cached;
    }
    return network;
  }

  sw.addEventListener("install", (event) => {
    if (SW_SELF_DESTROY) {
      // The kill switch is the one variant that must take over now.
      event.waitUntil(sw.skipWaiting());
      return;
    }
    // No skipWaiting: the new SW waits for the user's Refresh (or
    // the next full navigation after all clients close).
    event.waitUntil(precache());
  });

  sw.addEventListener("activate", (event) => {
    event.waitUntil(activate());
  });

  sw.addEventListener("message", (event) => {
    const data = event.data as { type?: string } | null;
    if (data?.type === "SKIP_WAITING" && !SW_SELF_DESTROY) {
      event.waitUntil(sw.skipWaiting());
    }
  });

  sw.addEventListener("fetch", (event) => {
    const { request } = event;
    const strategy = routeRequest({
      url: request.url,
      origin: sw.location.origin,
      method: request.method,
      mode: request.mode,
      destination: request.destination,
      hasRange: request.headers.get("range") !== null,
    });
    switch (strategy) {
      case "navigation":
        event.respondWith(handleNavigation(event));
        break;
      case "cache-first-shell":
        event.respondWith(handleCacheFirstShell(event));
        break;
      case "cache-first-img":
        event.respondWith(handleCacheFirstImg(event));
        break;
      case "swr-img":
        event.respondWith(handleSwrImg(event));
        break;
      case "passthrough":
        // Network-only: do not intercept at all.
        break;
    }
  });
}

/** Signed image-variant proxy (blur + card) for thumbnails/posters.
 *
 * The server mints opaque signed URLs when serving feed items:
 *   /api/img/{variant}/{sig}/{base64url(sourceUrl)}
 * sig = base64url(HMAC-SHA256(secret, variant + "\n" + sourceUrl)).
 * The endpoint is therefore not an open proxy; a host allowlist is
 * enforced on top of the signature (defense in depth), HTTPS only,
 * redirects re-checked per hop. Full-size images stay direct CDN.
 *
 * Env:
 *   IMG_PROXY_ENABLED   default on; "0"/"false"/"no"/"off" disables
 *                       (mintVariantUrls returns {}, handler 404s).
 *   IMG_PROXY_SECRET    HMAC secret; dev default below — set in prod.
 *   IMG_CACHE_MAX_BYTES in-memory LRU budget, default 64 MiB.
 *   IMG_PROXY_ALLOW_HOSTS comma-separated extra host patterns
 *                       ("example.com" exact, "*.example.com" subdomains).
 *
 * sharp is imported lazily inside a try/catch: if the native module
 * fails to load, the handler degrades to 503 and clients fall back to
 * the direct thumbnail/poster URL. Nothing here touches the nhentai
 * or hanime picker budgets/cooldowns.
 */

import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { recordCdnSample } from "../upstream/cdn.js";
import { ImageVariantCache } from "./cache.js";

export { ImageVariantCache } from "./cache.js";

export type ImageVariant = "blur" | "card";

export interface VariantUrls {
  blurUrl?: string;
  cardUrl?: string;
}

export interface MintOptions {
  secret?: string;
  enabled?: boolean;
  /** Extra allowlist patterns, extending the defaults for this call. */
  allowHosts?: readonly string[];
}

export interface ImageRequestParams {
  variant: string;
  sig: string;
  encoded: string;
}

export type ImageHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  params: ImageRequestParams,
) => Promise<void>;

export interface ImageHandlerDeps {
  secret?: string;
  enabled?: boolean;
  /** Extra allowlist patterns, extending the defaults. */
  allowHosts?: readonly string[];
  fetchImpl?: typeof fetch;
  cacheMaxBytes?: number;
  maxEntryBytes?: number;
  cacheTtlMs?: number;
  negativeTtlMs?: number;
  /** Upstream response size cap. Default 8 MiB. */
  maxSourceBytes?: number;
  /** Parallel transforms. Default 2. */
  transformConcurrency?: number;
  /** Queued transforms beyond the semaphore before 503. Default 16. */
  transformQueueMax?: number;
  upstreamTimeoutMs?: number;
  now?: () => number;
  /** Test seam: replace the sharp transform. */
  transform?: (source: Buffer, variant: ImageVariant) => Promise<Buffer>;
  /** Test seam: pre-built cache (inspectable). */
  cache?: ImageVariantCache;
  /** Latency-recording hook for measured CDN host selection:
   * called once per upstream fetch hop with the hop URL, elapsed
   * ms to response headers, and whether the hop succeeded (200 or
   * redirect). Defaults to the CDN registry in upstream/cdn.ts. */
  onCdnSample?: (url: string, latencyMs: number, ok: boolean) => void;
}

const DEV_SECRET = "sauce-me-up-dev-img-secret";
const DEFAULT_CACHE_MAX_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_SOURCE_BYTES = 8 * 1024 * 1024;
const MAX_REDIRECTS = 2;
const MAX_ENCODED_LENGTH = 4096;
const CACHE_CONTROL = "public, max-age=86400, immutable";

const VARIANT_SPECS: Record<
  ImageVariant,
  { width: number; quality: number; blurSigma?: number }
> = {
  // 32px downscale destroys detail; small extra blur kills edges.
  // More private than CSS blur: the clear image never reaches the
  // client while blurred.
  blur: { width: 32, quality: 40, blurSigma: 2 },
  card: { width: 720, quality: 75 },
};

/** Default host allowlist. "*.x" matches subdomains only, not apex.
 * nhentai CDN hosts live under *.nhentai.net; hanime poster/cover
 * hosts observed in the catalogue sit under hanime.tv /
 * freeanimehentai.net / htv-services.com. Anything else must be added
 * via IMG_PROXY_ALLOW_HOSTS, deps.allowHosts, or registerImageHosts —
 * minting simply returns {} for unlisted hosts, so the client keeps
 * using the direct URL (safe fallback, never a broken image). */
export const DEFAULT_ALLOW_HOSTS: readonly string[] = [
  "nhentai.net",
  "*.nhentai.net",
  "hanime.tv",
  "*.hanime.tv",
  "freeanimehentai.net",
  "*.freeanimehentai.net",
  "htv-services.com",
  "*.htv-services.com",
  "hentaihaven.xxx",
  "*.hentaihaven.xxx",
];

const MAX_REGISTERED_HOSTS = 128;
const registeredHosts = new Set<string>();

/** Register exact poster hosts observed at runtime (e.g. from hanime
 * catalogue entries) so their variants can be minted/served. Accepts
 * URLs or bare hostnames; IP literals and localhost are refused.
 * Returns how many new hosts were added. Capped at 128. */
export function registerImageHosts(hosts: Iterable<string>): number {
  let added = 0;
  for (const raw of hosts) {
    if (registeredHosts.size >= MAX_REGISTERED_HOSTS) break;
    let host = raw.trim().toLowerCase();
    try {
      host = new URL(host).hostname.toLowerCase();
    } catch {
      // Bare hostname; validated below.
    }
    host = host.replace(/\.$/, "");
    if (!isPlausibleHostname(host) || registeredHosts.has(host)) continue;
    registeredHosts.add(host);
    added += 1;
  }
  return added;
}

/** Test/ops seam: forget runtime-registered hosts. */
export function clearRegisteredImageHosts(): void {
  registeredHosts.clear();
}

function isPlausibleHostname(host: string): boolean {
  if (!host || host.length > 253 || host === "localhost") return false;
  if (host.endsWith(".localhost") || host.endsWith(".local")) return false;
  // Reject IP literals (v4 dotted quad, v6 contains ":").
  if (host.includes(":") || /^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return false;
  return /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(
    host,
  );
}

function envAllowHosts(): string[] {
  const raw = process.env.IMG_PROXY_ALLOW_HOSTS;
  if (!raw) return [];
  return raw
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
}

function allowPatterns(extra?: readonly string[]): string[] {
  return [
    ...DEFAULT_ALLOW_HOSTS,
    ...envAllowHosts(),
    ...registeredHosts,
    ...(extra ?? []).map((p) => p.trim().toLowerCase()).filter(Boolean),
  ];
}

function hostMatches(hostname: string, patterns: readonly string[]): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (!isPlausibleHostname(host)) return false;
  for (const pattern of patterns) {
    if (pattern.startsWith("*.")) {
      const suffix = pattern.slice(1); // ".example.com"
      if (host.endsWith(suffix) && host.length > suffix.length) return true;
    } else if (host === pattern) {
      return true;
    }
  }
  return false;
}

/** Parse + policy-check a candidate source URL. Returns the URL when
 * it is HTTPS, credential-free, default-port, and allowlisted. */
export function validateSourceUrl(
  raw: string,
  extraAllowHosts?: readonly string[],
): URL | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  if (url.port) return null; // non-default port
  if (!hostMatches(url.hostname, allowPatterns(extraAllowHosts))) return null;
  return url;
}

export function isImageProxyEnabled(override?: boolean): boolean {
  if (override !== undefined) return override;
  const raw = process.env.IMG_PROXY_ENABLED;
  if (raw === undefined) return true;
  return !["0", "false", "no", "off"].includes(raw.trim().toLowerCase());
}

function resolveSecret(override?: string): string {
  return override ?? process.env.IMG_PROXY_SECRET ?? DEV_SECRET;
}

function resolveCacheMaxBytes(override?: number): number {
  if (override !== undefined && override > 0) return override;
  const parsed = Number.parseInt(process.env.IMG_CACHE_MAX_BYTES ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0
    ? parsed
    : DEFAULT_CACHE_MAX_BYTES;
}

export function signVariant(
  variant: ImageVariant,
  sourceUrl: string,
  secret?: string,
): string {
  return createHmac("sha256", resolveSecret(secret))
    .update(`${variant}\n${sourceUrl}`)
    .digest("base64url");
}

export function verifyVariantSignature(
  variant: ImageVariant,
  sourceUrl: string,
  sig: string,
  secret?: string,
): boolean {
  if (!/^[A-Za-z0-9_-]+$/.test(sig)) return false;
  const expected = Buffer.from(signVariant(variant, sourceUrl, secret));
  const given = Buffer.from(sig);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

function isVariant(value: string): value is ImageVariant {
  return value === "blur" || value === "card";
}

/** Mint signed variant URLs for a thumbnail/poster source. Returns {}
 * when the proxy is disabled or the source is missing/invalid/not
 * allowlisted — callers spread the result into the feed item and the
 * client falls back to the direct URL. */
export function mintVariantUrls(
  sourceUrl: string | null | undefined,
  opts?: MintOptions,
): VariantUrls {
  if (!sourceUrl || !isImageProxyEnabled(opts?.enabled)) return {};
  if (!validateSourceUrl(sourceUrl, opts?.allowHosts)) return {};
  const encoded = Buffer.from(sourceUrl, "utf8").toString("base64url");
  return {
    blurUrl: `/api/img/blur/${signVariant("blur", sourceUrl, opts?.secret)}/${encoded}`,
    cardUrl: `/api/img/card/${signVariant("card", sourceUrl, opts?.secret)}/${encoded}`,
  };
}

/** Convenience for the router: extract params from a pathname, or
 * null when it is not an image-variant path. */
export function parseImagePath(pathname: string): ImageRequestParams | null {
  const match = /^\/api\/img\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(pathname);
  if (!match) return null;
  return { variant: match[1], sig: match[2], encoded: match[3] };
}

function etagFor(variant: ImageVariant, sourceUrl: string): string {
  const digest = createHash("sha256")
    .update(`${variant}\n${sourceUrl}`)
    .digest("hex")
    .slice(0, 32);
  return `"${digest}"`;
}

function ifNoneMatchHits(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  for (const part of header.split(",")) {
    const candidate = part.trim().replace(/^W\//, "");
    if (candidate === "*" || candidate === etag) return true;
  }
  return false;
}

class UpstreamError extends Error {}
class SaturatedError extends Error {}
class SharpUnavailableError extends Error {}

/** Bounded transform semaphore: `limit` running, up to `queueMax`
 * waiting, beyond that SaturationError (-> 503 + Retry-After). */
class Semaphore {
  #running = 0;
  readonly #waiters: Array<() => void> = [];
  readonly #limit: number;
  readonly #queueMax: number;

  constructor(limit: number, queueMax: number) {
    this.#limit = Math.max(1, limit);
    this.#queueMax = Math.max(0, queueMax);
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.#running >= this.#limit) {
      if (this.#waiters.length >= this.#queueMax) throw new SaturatedError();
      await new Promise<void>((resolve) => this.#waiters.push(resolve));
      // Slot ownership transferred by the releaser; #running unchanged.
    } else {
      this.#running += 1;
    }
    try {
      return await fn();
    } finally {
      const next = this.#waiters.shift();
      if (next) next();
      else this.#running -= 1;
    }
  }
}

type SharpFactory = typeof import("sharp").default;
let sharpPromise: Promise<SharpFactory | null> | null = null;

function loadSharp(): Promise<SharpFactory | null> {
  sharpPromise ??= (async () => {
    try {
      const mod = await import("sharp");
      const sharp = mod.default;
      // We cache outputs ourselves; one libvips thread per transform,
      // parallelism comes from the semaphore (Render free is tiny).
      sharp.cache(false);
      sharp.concurrency(1);
      return sharp;
    } catch {
      return null;
    }
  })();
  return sharpPromise;
}

async function sharpTransform(
  source: Buffer,
  variant: ImageVariant,
): Promise<Buffer> {
  const sharp = await loadSharp();
  if (!sharp) throw new SharpUnavailableError();
  const spec = VARIANT_SPECS[variant];
  let pipeline = sharp(source, {
    limitInputPixels: 40_000_000,
    failOn: "error",
  })
    .rotate()
    .resize({ width: spec.width, withoutEnlargement: true });
  if (spec.blurSigma) pipeline = pipeline.blur(spec.blurSigma);
  return pipeline.webp({ quality: spec.quality }).toBuffer();
}

async function readBodyCapped(
  response: Response,
  maxBytes: number,
): Promise<Buffer> {
  const declared = Number.parseInt(
    response.headers.get("content-length") ?? "",
    10,
  );
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new UpstreamError("source too large");
  }
  const reader = response.body?.getReader?.();
  if (!reader) {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > maxBytes) throw new UpstreamError("source too large");
    return buffer;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new UpstreamError("source too large");
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total);
}

/** Fetch a source image, re-validating the allowlist on every
 * redirect hop (<=2). Any failure is an UpstreamError (-> 502). */
async function fetchSource(
  initial: URL,
  deps: Required<Pick<ImageHandlerDeps, "fetchImpl" | "maxSourceBytes" | "upstreamTimeoutMs">> &
    Pick<ImageHandlerDeps, "allowHosts" | "onCdnSample">,
): Promise<Buffer> {
  const recordSample = deps.onCdnSample ?? recordCdnSample;
  let url = initial;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    let response: Response;
    const fetchStarted = performance.now();
    try {
      response = await deps.fetchImpl(url.toString(), {
        redirect: "manual",
        headers: {
          accept: "image/*",
          "user-agent": "sauce-me-up-img-proxy/1.0",
        },
        signal: AbortSignal.timeout(deps.upstreamTimeoutMs),
      });
    } catch {
      recordSample(url.toString(), performance.now() - fetchStarted, false);
      throw new UpstreamError("upstream fetch failed");
    }
    recordSample(
      url.toString(),
      performance.now() - fetchStarted,
      response.status === 200 ||
        [301, 302, 303, 307, 308].includes(response.status),
    );
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => undefined);
      if (!location || hop === MAX_REDIRECTS) {
        throw new UpstreamError("too many redirects");
      }
      let next: URL;
      try {
        next = new URL(location, url);
      } catch {
        throw new UpstreamError("bad redirect");
      }
      const validated = validateSourceUrl(next.toString(), deps.allowHosts);
      if (!validated) throw new UpstreamError("redirect not allowlisted");
      url = validated;
      continue;
    }
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      throw new UpstreamError(`upstream status ${response.status}`);
    }
    const contentType = (response.headers.get("content-type") ?? "")
      .split(";")[0]
      .trim()
      .toLowerCase();
    // Raster only: SVG is scriptable XML, never a poster format here.
    if (!contentType.startsWith("image/") || contentType === "image/svg+xml") {
      await response.body?.cancel().catch(() => undefined);
      throw new UpstreamError("upstream not an image");
    }
    return readBodyCapped(response, deps.maxSourceBytes);
  }
  throw new UpstreamError("too many redirects");
}

function sendError(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  message: string,
  extraHeaders: Record<string, string> = {},
): void {
  const body = Buffer.from(message);
  res.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": String(body.length),
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(req.method === "HEAD" ? undefined : body);
}

/** Build the GET/HEAD handler for /api/img/:variant/:sig/:encoded.
 * The coordinator routes matching paths here with the three params
 * (see parseImagePath). Errors: 404 unknown variant / bad signature /
 * non-allowlisted source (indistinguishable), 502 upstream fetch or
 * decode failure (negative-cached 60s), 503 + Retry-After when the
 * transform semaphore is saturated or sharp failed to load. */
export function createImageHandler(deps: ImageHandlerDeps = {}): ImageHandler {
  const cache =
    deps.cache ??
    new ImageVariantCache({
      maxBytes: resolveCacheMaxBytes(deps.cacheMaxBytes),
      maxEntryBytes: deps.maxEntryBytes,
      ttlMs: deps.cacheTtlMs,
      negativeTtlMs: deps.negativeTtlMs,
      now: deps.now,
    });
  const semaphore = new Semaphore(
    deps.transformConcurrency ?? 2,
    deps.transformQueueMax ?? 16,
  );
  const inFlight = new Map<string, Promise<Buffer>>();
  const fetchImpl = deps.fetchImpl ?? fetch;
  const maxSourceBytes = deps.maxSourceBytes ?? DEFAULT_MAX_SOURCE_BYTES;
  const upstreamTimeoutMs = deps.upstreamTimeoutMs ?? 8000;
  const transform = deps.transform ?? sharpTransform;

  async function produce(
    variant: ImageVariant,
    source: URL,
    sourceUrl: string,
    key: string,
  ): Promise<Buffer> {
    const existing = inFlight.get(key);
    if (existing) return existing;
    const promise = (async () => {
      const body = await semaphore.run(async () => {
        const sourceBytes = await fetchSource(source, {
          fetchImpl,
          maxSourceBytes,
          upstreamTimeoutMs,
          allowHosts: deps.allowHosts,
          onCdnSample: deps.onCdnSample,
        });
        try {
          return await transform(sourceBytes, variant);
        } catch (error) {
          if (error instanceof SharpUnavailableError) throw error;
          throw new UpstreamError("decode failed");
        }
      });
      cache.set(key, body);
      return body;
    })();
    inFlight.set(key, promise);
    try {
      return await promise;
    } catch (error) {
      if (error instanceof UpstreamError) cache.setNegative(key);
      throw error;
    } finally {
      if (inFlight.get(key) === promise) inFlight.delete(key);
    }
  }

  return async (req, res, params) => {
    if (
      (req.method !== "GET" && req.method !== "HEAD") ||
      !isImageProxyEnabled(deps.enabled) ||
      !isVariant(params.variant) ||
      params.encoded.length > MAX_ENCODED_LENGTH ||
      !/^[A-Za-z0-9_-]+$/.test(params.encoded)
    ) {
      sendError(req, res, 404, "not found");
      return;
    }
    const variant = params.variant;
    const sourceUrl = Buffer.from(params.encoded, "base64url").toString("utf8");
    const source = validateSourceUrl(sourceUrl, deps.allowHosts);
    if (
      !source ||
      !verifyVariantSignature(variant, sourceUrl, params.sig, deps.secret)
    ) {
      sendError(req, res, 404, "not found");
      return;
    }

    const etag = etagFor(variant, sourceUrl);
    if (ifNoneMatchHits(req.headers["if-none-match"], etag)) {
      res.writeHead(304, { ETag: etag, "Cache-Control": CACHE_CONTROL });
      res.end();
      return;
    }

    const key = `${variant}\n${sourceUrl}`;
    let body = cache.get(key);
    if (!body) {
      const negativeMs = cache.negativeRetryAfterMs(key);
      if (negativeMs > 0) {
        sendError(req, res, 502, "upstream image unavailable", {
          "Retry-After": String(Math.max(1, Math.ceil(negativeMs / 1000))),
        });
        return;
      }
      try {
        body = await produce(variant, source, sourceUrl, key);
      } catch (error) {
        if (error instanceof SaturatedError) {
          sendError(req, res, 503, "image proxy busy", { "Retry-After": "2" });
        } else if (error instanceof SharpUnavailableError) {
          sendError(req, res, 503, "image proxy unavailable", {
            "Retry-After": "60",
          });
        } else {
          sendError(req, res, 502, "upstream image unavailable");
        }
        return;
      }
    }

    res.writeHead(200, {
      "Content-Type": "image/webp",
      "Content-Length": String(body.length),
      "Cache-Control": CACHE_CONTROL,
      ETag: etag,
    });
    res.end(req.method === "HEAD" ? undefined : body);
  };
}

let defaultHandler: ImageHandler | null = null;

/** Default handler wired from env, for direct mounting:
 * handleImageRequest(req, res, { variant, sig, encoded }). */
export function handleImageRequest(
  req: IncomingMessage,
  res: ServerResponse,
  params: ImageRequestParams,
): Promise<void> {
  defaultHandler ??= createImageHandler();
  return defaultHandler(req, res, params);
}

/** HentaiHaven.xxx catalogue source (catalogue-only, mirroring
 * hanime): randomized poster cards, tap opens hentaihaven.xxx.
 * No in-app playback, no player-token/HLS replication.
 *
 * Catalogue is scraped server-side from Madara listing pages
 * (/page/{N}/?m_orderby=views), cached for hours with
 * stale-on-error, shuffled locally. If listing HTML parses to
 * zero cards (structure change), a documented-by-extractor JSON
 * catalogue endpoint (/api/manga/) is tried once as fallback.
 * Own JsonHttpClient (cooldown + low-rate budget), own no-repeat
 * store — failures never consume nhentai/hanime budget.
 * Cloudflare challenges are detected and backed off, never
 * hammered or bypassed. */

import type {
  FeedFilters,
  FeedMode,
  HentaiHavenItem,
  PopularWindow,
} from "../../shared/api-types.js";
import { dedupeKeyForTitle } from "../../shared/title-key.js";
import { HttpError } from "../http/errors.js";
import { mintVariantUrls, registerImageHosts } from "../img/index.js";
import { consoleLogger, type Logger } from "../http/request-context.js";
import type { Metrics } from "../metrics.js";
import {
  monotonicSeconds,
  RecentServedStore,
  type Clock,
  type SimilarPlan,
} from "../stores.js";
import { UpstreamBlocked } from "./errors.js";
import type { JsonHttpClient } from "./http-client.js";
import seedPayload from "./hentaihaven-seed.json" with { type: "json" };

export interface HentaiHavenPickerOptions {
  http: JsonHttpClient;
  baseUrl: string;
  listingPages?: number;
  pageDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  cacheTtlSeconds?: number;
  recentMax?: number;
  enabled?: boolean;
  upstream502Text?: string;
  metrics?: Metrics | null;
  logger?: Logger;
  clock?: Clock;
  random?: () => number;
  /** FEED_QUALITY_ENABLED=0: title dedupe off, new params rejected
   * upstream of here; legacy behaviour restored. */
  feedQualityEnabled?: boolean;
  /** Bundled seed catalogue (browser-extracted) served when the
   * live scrape is challenged/fails. Defaults to the bundled
   * seed file; pass [] to disable (tests). */
  seedCatalogue?: HentaiHavenItem[];
}

export interface HentaiHavenBatchOptions {
  window?: PopularWindow;
  filters?: FeedFilters;
}


function decodeEntities(text: string): string {
  return text
    .replace(/&#(\d+);/g, (_m, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, n: string) =>
      String.fromCodePoint(parseInt(n, 16)),
    )
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

function stripTags(html: string): string {
  return decodeEntities(html.replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function attr(tag: string, name: string): string | null {
  const match = new RegExp(
    `\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`,
    "i",
  ).exec(tag);
  const value = match?.[1] ?? match?.[2];
  return value ? decodeEntities(value).trim() : null;
}

function resolveUrl(raw: string | null, baseUrl: string): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw, baseUrl);
    return url.protocol === "https:" || url.protocol === "http:"
      ? url.toString()
      : null;
  } catch {
    return null;
  }
}

/** Stable numeric id from slug (client seen/likes are numeric). */
export function hentaihavenIdForSlug(slug: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < slug.length; i += 1) {
    hash ^= slug.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % 90_000_000 + 1;
}

function parseViews(context: string): number | null {
  const match = /([\d][\d,.]*)\s*([KM])?\s*(?:views|viewed)/i.exec(
    stripTags(context),
  );
  if (!match) return null;
  const base = Number(match[1].replace(/,/g, ""));
  if (!Number.isFinite(base)) return null;
  const mult = match[2]?.toUpperCase() === "M" ? 1_000_000 : match[2] ? 1_000 : 1;
  return Math.trunc(base * mult);
}

function parseTags(context: string): string[] {
  const tags = new Set<string>();
  const re = /<a\b[^>]*href\s*=\s*["'][^"']*\/(?:series|genre|tag)\/([a-z0-9-]+)\/?["'][^>]*>([\s\S]*?)<\/a>/gi;
  for (const match of context.matchAll(re)) {
    const label = stripTags(match[2]) || match[1].replace(/-/g, " ");
    if (label && label.length <= 64) tags.add(label.toLowerCase());
  }
  return [...tags].slice(0, 12);
}

function parseBrand(context: string): string | null {
  const match =
    /<a\b[^>]*href\s*=\s*["'][^"']*\/studio\/[a-z0-9-]+\/?["'][^>]*>([\s\S]*?)<\/a>/i.exec(
      context,
    );
  const label = match ? stripTags(match[1]) : "";
  return label || null;
}

function posterFromContext(context: string, baseUrl: string): string | null {
  for (const match of context.matchAll(/<img\b[^>]*>/gi)) {
    const tag = match[0];
    const raw =
      attr(tag, "data-src") ??
      attr(tag, "data-lazy-src") ??
      attr(tag, "src") ??
      attr(tag, "srcset")?.split(",")[0]?.trim().split(/\s+/)[0] ??
      null;
    if (!raw || raw.startsWith("data:")) continue;
    if (/logo|avatar|placeholder|blank\.|spacer/i.test(raw)) continue;
    const url = resolveUrl(raw, baseUrl);
    if (url) return url;
  }
  return null;
}

/** Parse one Madara listing page. Cards are anchored on
 * /watch/{slug}/ links; poster/tags/views/studio are read from
 * the surrounding card context. Deduped by slug. */
export function parseHentaiHavenListing(
  html: string,
  baseUrl = "https://hentaihaven.xxx",
): HentaiHavenItem[] {
  const items: HentaiHavenItem[] = [];
  const seenSlugs = new Set<string>();
  const usedIds = new Set<number>();
  const anchorRe =
    /<a\b[^>]*href\s*=\s*["']([^"']*\/watch\/([a-z0-9][a-z0-9-]*)\/(?:episode-\d+\/?)?)["'][^>]*>([\s\S]*?)<\/a>/gi;
  for (const match of html.matchAll(anchorRe)) {
    const slug = match[2].toLowerCase();
    if (seenSlugs.has(slug)) continue;
    const index = match.index ?? 0;
    const context = html.slice(
      Math.max(0, index - 1800),
      index + match[0].length + 2600,
    );
    const posterUrl = posterFromContext(context, baseUrl);
    if (!posterUrl) continue;
    const anchorTag = match[0].slice(0, match[0].indexOf(">") + 1);
    const imgAlt = /<img\b[^>]*>/i.exec(context)?.[0];
    const title =
      attr(anchorTag, "title") ||
      (imgAlt ? attr(imgAlt, "alt") : null) ||
      stripTags(match[3]) ||
      slug.replace(/-/g, " ");
    if (!title || title.length < 2) continue;
    seenSlugs.add(slug);
    let id = hentaihavenIdForSlug(slug);
    while (usedIds.has(id)) id += 1;
    usedIds.add(id);
    const url =
      resolveUrl(match[1], baseUrl) ?? `${baseUrl}/watch/${slug}/`;
    items.push(
      withVariants({
        kind: "hentaihaven",
        source: "hentaihaven",
        id,
        slug,
        title: stripTags(title),
        url,
        posterUrl,
        coverUrl: posterUrl,
        brand: parseBrand(context),
        tags: parseTags(context),
        views: parseViews(context),
        likes: null,
      }),
    );
  }
  return items;
}

/** Parse the extractor-documented /api/manga/ JSON catalogue. */
export function parseHentaiHavenApi(payload: unknown): HentaiHavenItem[] {
  if (typeof payload !== "object" || payload === null) return [];
  const record = payload as Record<string, unknown>;
  const list = Array.isArray(record.data) ? record.data : [];
  const engagement =
    typeof record.engagement === "object" && record.engagement !== null
      ? (record.engagement as Record<string, Record<string, unknown>>)
      : {};
  const items: HentaiHavenItem[] = [];
  const seen = new Set<string>();
  for (const entry of list) {
    if (typeof entry !== "object" || entry === null) continue;
    const e = entry as Record<string, unknown>;
    const slug = typeof e.slug === "string" ? e.slug.toLowerCase() : null;
    if (!slug || seen.has(slug) || !/^[a-z0-9][a-z0-9-]*$/.test(slug)) continue;
    const titleRecord =
      typeof e.title === "object" && e.title !== null
        ? (e.title as Record<string, unknown>)
        : null;
    const title =
      typeof titleRecord?.rendered === "string"
        ? stripTags(titleRecord.rendered)
        : slug.replace(/-/g, " ");
    const meta =
      typeof e.meta === "object" && e.meta !== null
        ? (e.meta as Record<string, unknown>)
        : {};
    const thumb = meta.vraven_remote_thumbnail;
    if (typeof thumb !== "string" || !thumb.trim()) continue;
    const posterUrl = thumb.startsWith("http")
      ? thumb
      : `https://img.hentaihaven.xxx/${thumb.replace(/^\//, "").split("/").map(encodeURIComponent).join("/")}`;
    seen.add(slug);
    const numericId = typeof e.id === "number" && e.id > 0 ? Math.trunc(e.id) : hentaihavenIdForSlug(slug);
    const viewsRaw = engagement[String(e.id)]?.views;
    items.push(
      withVariants({
        kind: "hentaihaven",
        source: "hentaihaven",
        id: numericId,
        slug,
        title,
        url: `https://hentaihaven.xxx/watch/${slug}/`,
        posterUrl,
        coverUrl: posterUrl,
        brand: null,
        tags: [],
        views: typeof viewsRaw === "number" ? Math.trunc(viewsRaw) : null,
        likes: null,
      }),
    );
  }
  return items;
}

/** Parse the bundled seed catalogue: browser-extracted entries
 * {title,url,poster,views,rating,uncensored}. No tags/studio in
 * the seed, so filters degrade honestly (uncensored is the only
 * tag; rating is shown as a meta tag). */
export function parseHentaiHavenSeed(payload: unknown): HentaiHavenItem[] {
  if (typeof payload !== "object" || payload === null) return [];
  const entries = (payload as Record<string, unknown>).entries;
  if (!Array.isArray(entries)) return [];
  const items: HentaiHavenItem[] = [];
  const seen = new Set<string>();
  const usedIds = new Set<number>();
  for (const entry of entries) {
    if (typeof entry !== "object" || entry === null) continue;
    const e = entry as Record<string, unknown>;
    const title = typeof e.title === "string" ? stripTags(e.title) : "";
    const url = resolveUrl(
      typeof e.url === "string" ? e.url : null,
      "https://hentaihaven.xxx",
    );
    const posterUrl = resolveUrl(
      typeof e.poster === "string" ? e.poster : null,
      "https://hentaihaven.xxx",
    );
    if (!title || !url || !posterUrl) continue;
    const slug =
      new URL(url).pathname.split("/").filter(Boolean).pop()?.toLowerCase() ??
      "";
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    let id = hentaihavenIdForSlug(slug);
    while (usedIds.has(id)) id += 1;
    usedIds.add(id);
    const tags: string[] = [];
    if (e.uncensored === true) tags.push("uncensored");
    if (typeof e.rating === "number" && e.rating > 0) {
      tags.push(`★ ${e.rating.toFixed(1)}`);
    }
    items.push(
      withVariants({
        kind: "hentaihaven",
        source: "hentaihaven",
        id,
        slug,
        title,
        url,
        posterUrl,
        coverUrl: posterUrl,
        brand: null,
        tags,
        views:
          typeof e.views === "number" && e.views >= 0
            ? Math.trunc(e.views)
            : null,
        likes: null,
      }),
    );
  }
  return items;
}

export function isCloudflareChallenge(html: string): boolean {
  return /just a moment|attention required|cf-challenge|challenge-platform|verify you are human/i.test(
    html.slice(0, 200_000),
  );
}

function withVariants(item: HentaiHavenItem): HentaiHavenItem {
  const source = item.posterUrl ?? item.coverUrl;
  if (source) registerImageHosts([source]);
  return { ...item, ...mintVariantUrls(source) };
}

export class HentaiHavenPicker {
  readonly #http: JsonHttpClient;
  readonly #baseUrl: string;
  readonly #listingPages: number;
  readonly #pageDelayMs: number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #cacheTtlSeconds: number;
  readonly #enabled: boolean;
  readonly #upstream502Text: string;
  readonly #metrics: Metrics | null;
  readonly #logger: Logger;
  readonly #clock: Clock;
  readonly #random: () => number;
  readonly #recent: RecentServedStore;
  readonly #feedQualityEnabled: boolean;
  readonly #seed: HentaiHavenItem[];
  #seedRetryAt = 0;
  #backgroundRefresh: Promise<void> | null = null;

  #catalogue: HentaiHavenItem[] | null = null;
  #catalogueAt = 0;
  #inFlight: Promise<HentaiHavenItem[]> | null = null;
  /** Shuffled deck for random draws; reshuffled when drained. */
  #deck: HentaiHavenItem[] = [];
  /** Views-sorted list + cursor for popular draws. */
  #popular: HentaiHavenItem[] = [];
  #popularCursor = 0;

  constructor(options: HentaiHavenPickerOptions) {
    this.#http = options.http;
    this.#baseUrl = options.baseUrl.replace(/\/$/, "");
    this.#listingPages = Math.max(1, Math.min(20, options.listingPages ?? 8));
    this.#pageDelayMs = options.pageDelayMs ?? 1500;
    this.#sleep =
      options.sleep ??
      ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.#cacheTtlSeconds = options.cacheTtlSeconds ?? 21_600;
    this.#enabled = options.enabled ?? true;
    this.#upstream502Text =
      options.upstream502Text ?? "Upstream request failed. Please retry.";
    this.#metrics = options.metrics ?? null;
    this.#logger = options.logger ?? consoleLogger;
    this.#clock = options.clock ?? monotonicSeconds;
    this.#random = options.random ?? Math.random;
    this.#recent = new RecentServedStore(options.recentMax ?? 1000);
    this.#feedQualityEnabled = options.feedQualityEnabled ?? true;
    this.#seed = options.seedCatalogue ?? parseHentaiHavenSeed(seedPayload);
  }

  #adoptCatalogue(items: HentaiHavenItem[]): void {
    this.#catalogue = items;
    this.#catalogueAt = this.#clock();
    this.#deck = [];
    this.#popular = [...items].sort((a, b) => (b.views ?? 0) - (a.views ?? 0));
    this.#popularCursor = 0;
  }

  /** Seed-first: serve the bundled seed immediately and try one
   * background live refresh per cache TTL (cooldown/budget in the
   * HTTP client still apply; failure keeps serving the seed). */
  #maybeBackgroundRefresh(): void {
    if (this.#backgroundRefresh || this.#clock() < this.#seedRetryAt) return;
    this.#seedRetryAt = this.#clock() + this.#cacheTtlSeconds;
    this.#backgroundRefresh = (async () => {
      try {
        const items = await this.#fetchCatalogue();
        this.#adoptCatalogue(items);
        this.#metrics?.hentaihavenCatalogueLoaded(items.length);
      } catch (error) {
        this.#logger.warn(
          `HentaiHaven live refresh failed; serving seed catalogue: ${error instanceof Error ? error.message : String(error)}`,
        );
      } finally {
        this.#backgroundRefresh = null;
      }
    })();
  }

  async #fetchCatalogue(): Promise<HentaiHavenItem[]> {
    const bySlug = new Map<string, HentaiHavenItem>();
    let firstError: unknown = null;
    for (let page = 1; page <= this.#listingPages; page += 1) {
      if (page > 1 && this.#pageDelayMs > 0) {
        await this.#sleep(this.#pageDelayMs);
      }
      const url =
        page === 1
          ? `${this.#baseUrl}/?m_orderby=views`
          : `${this.#baseUrl}/page/${page}/?m_orderby=views`;
      let html: string;
      try {
        html = await this.#http.getText(url);
      } catch (error) {
        if (page === 1) throw error;
        firstError ??= error;
        break;
      }
      if (isCloudflareChallenge(html)) {
        this.#metrics?.hentaihavenChallengeBlocked();
        throw new UpstreamBlocked(3600);
      }
      const parsed = parseHentaiHavenListing(html, this.#baseUrl);
      let added = 0;
      for (const item of parsed) {
        if (!bySlug.has(item.slug)) {
          bySlug.set(item.slug, item);
          added += 1;
        }
      }
      if (added === 0 && bySlug.size > 0) break;
    }
    if (bySlug.size > 0) return [...bySlug.values()];
    if (firstError) throw firstError;
    // Listing structure changed: one JSON catalogue fallback try.
    const payload = await this.#http.getJson(
      `${this.#baseUrl}/api/manga/?per_page=40&page=1&trending_period=monthly&live=1`,
    );
    const items = parseHentaiHavenApi(payload);
    if (items.length === 0) {
      throw new Error("HentaiHaven catalogue returned no usable entries.");
    }
    return items;
  }

  async #loadCatalogue(): Promise<HentaiHavenItem[]> {
    if (!this.#enabled) {
      throw new HttpError(503, "HentaiHaven source is disabled.", {
        "Retry-After": "3600",
      });
    }
    const fresh =
      this.#catalogue !== null &&
      this.#clock() - this.#catalogueAt < this.#cacheTtlSeconds;
    if (fresh) return this.#catalogue!;
    if (this.#catalogue === null && this.#seed.length > 0) {
      this.#adoptCatalogue(this.#seed);
      this.#metrics?.hentaihavenCatalogueLoaded(this.#seed.length);
      this.#maybeBackgroundRefresh();
      return this.#catalogue!;
    }
    if (this.#inFlight) return this.#inFlight;
    this.#inFlight = (async () => {
      try {
        const items = await this.#fetchCatalogue();
        this.#adoptCatalogue(items);
        this.#metrics?.hentaihavenCatalogueLoaded(items.length);
        return items;
      } catch (error) {
        if (this.#seed.length > 0) {
          this.#logger.warn(
            `HentaiHaven catalogue fetch failed; serving seed catalogue: ${error instanceof Error ? error.message : String(error)}`,
          );
          this.#adoptCatalogue(this.#seed);
          this.#seedRetryAt = this.#clock() + this.#cacheTtlSeconds;
          return this.#catalogue!;
        }
        if (this.#catalogue !== null) {
          this.#logger.warn(
            `HentaiHaven catalogue refresh failed; serving stale catalogue: ${error instanceof Error ? error.message : String(error)}`,
          );
          return this.#catalogue;
        }
        if (error instanceof UpstreamBlocked) {
          throw new HttpError(
            503,
            "HentaiHaven is temporarily unavailable (upstream protection). Please retry later.",
            {
              "Retry-After": String(
                Math.max(1, Math.ceil(error.retryAfter)),
              ),
            },
          );
        }
        if (error instanceof HttpError) throw error;
        this.#logger.warn(
          `HentaiHaven catalogue fetch failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        throw new HttpError(502, this.#upstream502Text);
      } finally {
        this.#inFlight = null;
      }
    })();
    return this.#inFlight;
  }

  #reshuffle(catalogue: HentaiHavenItem[]): void {
    this.#deck = [...catalogue];
    for (let i = this.#deck.length - 1; i > 0; i -= 1) {
      const j = Math.floor(this.#random() * (i + 1));
      [this.#deck[i], this.#deck[j]] = [this.#deck[j], this.#deck[i]];
    }
  }

  #keyFor(item: HentaiHavenItem): string | null {
    return this.#feedQualityEnabled
      ? dedupeKeyForTitle(item.title, item.brand)
      : null;
  }

  #reserve(item: HentaiHavenItem): boolean {
    return this.#recent.tryReserveWithKey(item.id, this.#keyFor(item));
  }

  #forceReserve(item: HentaiHavenItem): void {
    this.#recent.forgetWithKey(item.id, this.#keyFor(item));
    this.#reserve(item);
  }

  /** Draw one item honouring the no-repeat window (+ title key).
   * Synchronous after catalogue load, so reserve-at-draw is atomic. */
  #draw(catalogue: HentaiHavenItem[], mode: FeedMode): HentaiHavenItem {
    if (mode === "popular") {
      for (let scanned = 0; scanned < this.#popular.length; scanned += 1) {
        const item =
          this.#popular[this.#popularCursor % this.#popular.length];
        this.#popularCursor += 1;
        if (this.#reserve(item)) return item;
      }
      // Whole catalogue inside the no-repeat window: serve the
      // most-viewed anyway rather than erroring.
      const top = this.#popular[0];
      this.#forceReserve(top);
      return top;
    }
    for (;;) {
      if (this.#deck.length === 0) this.#reshuffle(catalogue);
      const item = this.#deck.pop()!;
      if (this.#reserve(item)) return item;
      // Deck drained into the no-repeat window (small catalogue):
      // if everything left is recent, accept a repeat.
      if (
        this.#deck.every(
          (entry) =>
            this.#recent.has(entry.id) ||
            this.#recent.hasKey(this.#keyFor(entry)),
        )
      ) {
        this.#forceReserve(item);
        return item;
      }
    }
  }

  /** Local honest filter: tags include/exclude (case-insensitive,
   * exact tag strings) + brand. Language/pages/artist/etc are
   * rejected at validation for video sources, never silently ignored. */
  #matchesFilters(item: HentaiHavenItem, filters: FeedFilters): boolean {
    const tags = new Set(item.tags.map((tag) => tag.toLowerCase()));
    for (const tag of filters.includeTags ?? []) {
      if (!tags.has(tag)) return false;
    }
    for (const tag of filters.excludeTags ?? []) {
      if (tags.has(tag)) return false;
    }
    if (filters.brand) {
      if (!item.brand || item.brand.toLowerCase() !== filters.brand) {
        return false;
      }
    }
    return true;
  }

  #assertWindow(window: PopularWindow | undefined): void {
    if (window !== undefined && window !== "all") {
      throw new HttpError(422, [
        {
          type: "value_error",
          loc: ["body", "popularWindow"],
          msg: "HentaiHaven only supports the 'all' popular window",
          input: window,
        },
      ]);
    }
  }

  async nextSingle(
    mode: FeedMode,
    window?: PopularWindow,
  ): Promise<HentaiHavenItem> {
    this.#assertWindow(window);
    const catalogue = await this.#loadCatalogue();
    const item = this.#draw(catalogue, mode);
    this.#metrics?.hentaihavenPickServed();
    return withVariants(item);
  }

  async batch(
    n: number,
    mode: FeedMode,
    options: HentaiHavenBatchOptions = {},
  ): Promise<{ items: HentaiHavenItem[]; errors: number; exhausted?: boolean }> {
    this.#assertWindow(options.window);
    const catalogue = await this.#loadCatalogue();
    const filters = options.filters;
    const filtering = Boolean(
      filters &&
        (filters.includeTags?.length ||
          filters.excludeTags?.length ||
          filters.brand),
    );
    if (filtering && filters) {
      // Finite filtered universe: walk candidates in channel order
      // (views for popular, shuffled for random), reserving as we
      // go; drained = exhausted, honestly.
      const candidates = catalogue.filter((item) =>
        this.#matchesFilters(item, filters),
      );
      if (mode === "popular") {
        candidates.sort((a, b) => (b.views ?? 0) - (a.views ?? 0));
      } else {
        for (let i = candidates.length - 1; i > 0; i -= 1) {
          const j = Math.floor(this.#random() * (i + 1));
          [candidates[i], candidates[j]] = [candidates[j], candidates[i]];
        }
      }
      const items: HentaiHavenItem[] = [];
      let scannedAll = true;
      for (const item of candidates) {
        if (items.length >= n) {
          scannedAll = false;
          break;
        }
        if (this.#reserve(item)) items.push(withVariants(item));
      }
      this.#metrics?.hentaihavenPickServed(items.length);
      return { items, errors: 0, exhausted: scannedAll };
    }
    const items: HentaiHavenItem[] = [];
    const seen = new Set<number>();
    // Bounded draws: duplicates only occur when the catalogue is
    // smaller than the batch + no-repeat window.
    for (let attempt = 0; attempt < n * 4 && items.length < n; attempt += 1) {
      const item = this.#draw(catalogue, mode);
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      items.push(withVariants(item));
    }
    this.#metrics?.hentaihavenPickServed(items.length);
    return { items, errors: 0 };
  }

  /** More-like-this, local and free: rank the catalogue by
   * shared-tag count + same-brand bonus, tie-break views. Seed
   * 404s honestly; zero-signal items are not "similar". */
  async createSimilarPlan(
    seedId: number,
    filters?: FeedFilters,
  ): Promise<{ seedKey: string | null; plan: SimilarPlan }> {
    const catalogue = await this.#loadCatalogue();
    const seed = catalogue.find((item) => item.id === seedId);
    if (!seed) throw new HttpError(404, "Seed video not found.");
    const seedTags = new Set(seed.tags.map((tag) => tag.toLowerCase()));
    const ranked = catalogue
      .filter((item) => item.id !== seedId)
      .filter((item) => !filters || this.#matchesFilters(item, filters))
      .map((item) => {
        const shared = item.tags.filter((tag) =>
          seedTags.has(tag.toLowerCase()),
        ).length;
        const sameBrand =
          seed.brand !== null &&
          item.brand !== null &&
          seed.brand.toLowerCase() === item.brand.toLowerCase();
        return { item, score: shared + (sameBrand ? 2 : 0) };
      })
      .filter((entry) => entry.score > 0)
      .sort(
        (a, b) =>
          b.score - a.score || (b.item.views ?? 0) - (a.item.views ?? 0),
      )
      .map((entry) => entry.item);
    let cursor = 0;
    const plan: SimilarPlan = {
      nextBatch: async (n: number) => {
        const items: HentaiHavenItem[] = [];
        while (cursor < ranked.length && items.length < n) {
          const item = ranked[cursor];
          cursor += 1;
          if (this.#reserve(item)) items.push(withVariants(item));
        }
        this.#metrics?.hentaihavenPickServed(items.length);
        return { items, errors: 0, exhausted: cursor >= ranked.length };
      },
    };
    return { seedKey: this.#keyFor(seed), plan };
  }

  /** Drop cached catalogue/deck (stub control + tests). */
  clearCache(): void {
    this.#catalogue = null;
    this.#catalogueAt = 0;
    this.#deck = [];
    this.#popular = [];
    this.#popularCursor = 0;
  }

  async close(): Promise<void> {
    await this.#http.close();
  }
}

/** SaucePicker: pick orchestration and feed policy. */

import { createHash, randomBytes } from "node:crypto";
import type {
  BatchOut,
  FeedCard,
  FeedCreateOut,
  FeedItem,
  FeedMode,
  FeedPageOut,
  FeedSource,
  FeedState,
  PagesOut,
  SauceOut,
} from "../shared/api-types.js";
import type { FeedCreateRequest } from "../shared/api-validation.js";
import type { Settings } from "./config.js";
import { HttpError } from "./http/errors.js";
import { consoleLogger, type Logger } from "./http/request-context.js";
import type { Metrics } from "./metrics.js";
import {
  FeedSessionStore,
  monotonicSeconds,
  type Clock,
  type DetailCache,
  type FeedSession,
  type RecentServedStore,
} from "./stores.js";
import type { CatalogueIndex, IndexEntry } from "./upstream/catalogue-index.js";
import { mintVariantUrls } from "./img/index.js";
import type { UpstreamClient } from "./upstream/client.js";
import {
  ResourceNotFoundError,
  UpstreamBlocked,
  UpstreamTransientError,
} from "./upstream/errors.js";
import {
  GalleryDetail,
  type GallerySummary,
} from "./upstream/models.js";

interface DetailFlight {
  promise: Promise<GalleryDetail>;
  resolve: (detail: GalleryDetail) => void;
  reject: (error: unknown) => void;
}

function createDetailFlight(): DetailFlight {
  let resolve!: (detail: GalleryDetail) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<GalleryDetail>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  promise.catch(() => {});
  return { promise, resolve, reject };
}

export interface SaucePickerOptions {
  client: UpstreamClient;
  /** Sampled catalogue index; null/disabled = pure legacy picks. */
  catalogue?: CatalogueIndex | null;
  recent: RecentServedStore;
  details: DetailCache;
  settings: Settings;
  metrics?: Metrics | null;
  clock?: Clock;
  logger?: Logger;
}

export class SaucePicker {
  readonly #client: UpstreamClient;
  readonly #catalogue: CatalogueIndex | null;
  readonly #recent: RecentServedStore;
  readonly #details: DetailCache;
  readonly #settings: Settings;
  readonly #metrics: Metrics | null;
  readonly #clock: Clock;
  readonly #logger: Logger;
  #detailFlights = new Map<number, DetailFlight>();
  #batchSlots: number;
  #pickSlots: number;

  constructor(options: SaucePickerOptions) {
    this.#client = options.client;
    this.#catalogue = options.catalogue ?? null;
    this.#recent = options.recent;
    this.#details = options.details;
    this.#settings = options.settings;
    this.#metrics = options.metrics ?? null;
    this.#clock = options.clock ?? monotonicSeconds;
    this.#logger = options.logger ?? consoleLogger;
    this.#batchSlots = Math.max(1, options.settings.maxConcurrentBatches);
    this.#pickSlots = Math.max(1, options.settings.maxConcurrentPicks);
  }

  async #getDetail(
    galleryId: number,
    deadline: number | null,
  ): Promise<GalleryDetail> {
    const hit = this.#details.get(galleryId);
    if (hit !== null) this.#metrics?.detailCacheHit();
    else this.#metrics?.detailCacheMiss();
    if (hit !== null) return hit;

    const existing = this.#detailFlights.get(galleryId);
    if (existing) {
      try {
        if (deadline === null) return await existing.promise;
        const remainingMs = Math.max(0, (deadline - this.#clock()) * 1000);
        let timer: NodeJS.Timeout | undefined;
        try {
          return await Promise.race([
            existing.promise,
            new Promise<never>((_resolve, reject) => {
              timer = setTimeout(
                () => reject(new Error("__detail_wait_deadline__")),
                remainingMs,
              );
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      } catch (error) {
        if (
          error instanceof Error &&
          error.message === "__detail_wait_deadline__"
        ) {
          throw new UpstreamTransientError(
            `Timed out waiting for the in-flight detail fetch for gallery ${galleryId}.`,
            "deadline",
          );
        }
        throw error;
      }
    }

    const flight = createDetailFlight();
    this.#detailFlights.set(galleryId, flight);
    try {
      const detail = await this.#client.getGalleryDetails(galleryId, deadline);
      this.#details.put(galleryId, detail);
      flight.resolve(detail);
      return detail;
    } catch (error) {
      flight.reject(error);
      throw error;
    } finally {
      if (this.#detailFlights.get(galleryId) === flight) {
        this.#detailFlights.delete(galleryId);
      }
    }
  }

  async #serve(
    gallery: GallerySummary,
    detail: GalleryDetail,
    deadline: number | null,
  ): Promise<SauceOut> {
    const firstPath = detail.firstMediaPath(gallery);
    const buildUrl = async (mediaPath: string | null): Promise<string | null> => {
      if (!mediaPath) return null;
      if (mediaPath.startsWith("http://") || mediaPath.startsWith("https://")) {
        return mediaPath;
      }
      try {
        return await this.#client.buildMediaUrl(mediaPath, deadline);
      } catch {
        return null;
      }
    };
    const firstImageUrl = await buildUrl(firstPath);
    // Blurred-state thumbnail: only when it is a genuinely smaller
    // asset than the first page (not when firstPath already fell
    // back to the thumbnail itself).
    const thumbPath = detail.thumbnailPath ?? gallery.thumbnailPath;
    const thumbnailUrl =
      thumbPath && thumbPath !== firstPath ? await buildUrl(thumbPath) : null;
    return {
      id: gallery.id,
      title: detail.displayTitle(gallery),
      url: this.#client.buildGalleryUrl(gallery),
      firstImageUrl,
      thumbnailUrl,
      ...mintVariantUrls(thumbnailUrl ?? firstImageUrl),
      pageCount: detail.pageCount,
    };
  }

  /** Serve-from-index: title/thumb/cover come from the search
   * payload already in the index; pageCount stays null until the
   * lazy detail fetch (reveal / /pages). Same shape the
   * availability fallback serves today.
   * NOTE: this path serves a candidate with NO detail. Any future
   * tag blocklist or other safety filter must run BEFORE this
   * path, because nothing here has seen the gallery's tags. (No
   * such filter exists today.) Index entries came from
   * language:english search, the same trust level as the
   * availability fallback; detail, when fetched, still verifies
   * and evicts on 404/non-English (see pages()). */
  async #serveFromIndex(
    entry: IndexEntry,
    deadline: number | null,
  ): Promise<SauceOut> {
    const buildUrl = async (
      mediaPath: string | null,
    ): Promise<string | null> => {
      if (!mediaPath) return null;
      if (mediaPath.startsWith("http://") || mediaPath.startsWith("https://")) {
        return mediaPath;
      }
      try {
        return await this.#client.buildMediaUrl(mediaPath, deadline);
      } catch {
        return null;
      }
    };
    const firstPath = entry.coverPath ?? entry.thumbnailPath;
    const firstImageUrl = await buildUrl(firstPath);
    const thumbnailUrl =
      entry.thumbnailPath && entry.thumbnailPath !== firstPath
        ? await buildUrl(entry.thumbnailPath)
        : null;
    return {
      id: entry.id,
      title: entry.englishTitle ?? "Untitled",
      url: this.#client.buildGalleryUrl(entry),
      firstImageUrl,
      thumbnailUrl,
      ...mintVariantUrls(thumbnailUrl ?? firstImageUrl),
      pageCount: null,
    };
  }

  async next(
    mode: FeedMode = "random",
    deadline: number | null = null,
  ): Promise<SauceOut> {
    const effectiveDeadline =
      deadline ?? this.#clock() + this.#settings.pickBudgetSeconds;
    const reserved: number[] = [];
    let drawFailures = 0;

    // Serve-from-index first (zero upstream when warm). The draw
    // is synchronous and reserve-at-draw against the same
    // no-repeat window, so it is atomic. Any miss (cold/small
    // index, deck exhausted into the window) falls through to the
    // legacy SearchPool + detail-verify path below, unchanged.
    if (this.#catalogue?.enabled) {
      const entry = this.#catalogue.draw(mode, (id) =>
        this.#recent.tryReserve(id),
      );
      if (entry !== null) {
        reserved.push(entry.id);
        try {
          const served = await this.#serveFromIndex(entry, effectiveDeadline);
          this.#metrics?.pickServed();
          return served;
        } catch (error) {
          for (const galleryId of reserved) this.#recent.forget(galleryId);
          throw error;
        }
      }
      this.#metrics?.catalogueFallback(mode);
    }

    try {
      for (let attempt = 0; attempt < 8; attempt += 1) {
        if (this.#clock() > effectiveDeadline) break;
        let gallery: GallerySummary;
        try {
          gallery = await this.#client.getRandomEnglishGallery(
            effectiveDeadline,
            mode,
          );
        } catch (error) {
          if (error instanceof UpstreamBlocked) {
            throw new HttpError(
              503,
              "The upstream source is busy. Please retry shortly.",
              { "Retry-After": String(Math.max(1, Math.trunc(error.retryAfter))) },
            );
          }
          drawFailures += 1;
          this.#logger.warn(
            `Pick draw failed (${drawFailures}/2): ${error instanceof Error ? error.message : String(error)}`,
          );
          if (drawFailures >= 2) {
            throw new HttpError(502, this.#settings.upstream502Text);
          }
          continue;
        }

        // Atomic check-and-reserve: no await between check and set.
        if (!this.#recent.tryReserve(gallery.id)) continue;
        reserved.push(gallery.id);

        let detail: GalleryDetail;
        try {
          detail = await this.#getDetail(gallery.id, effectiveDeadline);
        } catch (error) {
          if (error instanceof ResourceNotFoundError) {
            this.#logger.warn(
              `Detail for gallery ${gallery.id} returned 404; re-rolling.`,
            );
            this.#metrics?.pickRerolled();
            continue;
          }
          if (
            error instanceof UpstreamBlocked ||
            error instanceof UpstreamTransientError
          ) {
            const failureClass =
              error instanceof UpstreamBlocked ? "blocked" : error.kind;
            this.#logger.warn(
              `Detail fetch for gallery ${gallery.id} failed [${failureClass}] (${error.message}); serving without verification.`,
            );
            this.#metrics?.pickFallback(failureClass);
            // NOTE: this path serves a candidate with NO detail. Any
            // future tag blocklist or other safety filter must run
            // BEFORE this path, because nothing here has seen the
            // gallery's tags. (No such filter exists today.)
            return await this.#serve(
              gallery,
              GalleryDetail.empty(gallery.id),
              effectiveDeadline,
            );
          }
          this.#logger.error(
            `Unexpected detail failure for gallery ${gallery.id}; not serving unverified.`,
            error,
          );
          throw error;
        }

        if (detail.isEnglish === false) {
          this.#metrics?.pickRerolled();
          continue;
        }
        this.#metrics?.pickServed();
        return await this.#serve(gallery, detail, effectiveDeadline);
      }
      throw new HttpError(
        502,
        "Could not find a new English-language gallery in time. Please retry.",
      );
    } catch (error) {
      if (error instanceof HttpError) this.#metrics?.pickError();
      for (const galleryId of reserved) this.#recent.forget(galleryId);
      throw error;
    }
  }

  async nextSingle(mode: FeedMode = "random"): Promise<SauceOut> {
    if (this.#pickSlots <= 0) {
      this.#metrics?.pickAdmissionRejected();
      throw new HttpError(503, "The service is busy. Please retry shortly.", {
        "Retry-After": "3",
      });
    }
    this.#pickSlots -= 1;
    this.#metrics?.pickAdmissionAccepted();
    const started = this.#clock();
    try {
      return await this.next(mode);
    } finally {
      this.#pickSlots += 1;
      this.#metrics?.observePickDuration(this.#clock() - started);
    }
  }

  async batch(n: number, mode: FeedMode = "random"): Promise<BatchOut> {
    if (this.#batchSlots <= 0) {
      throw new HttpError(503, "The service is busy. Please retry shortly.", {
        "Retry-After": "3",
      });
    }
    this.#batchSlots -= 1;
    const started = this.#clock();
    try {
      return await this.#batch(n, mode);
    } finally {
      this.#batchSlots += 1;
      this.#metrics?.observeBatchDuration(this.#clock() - started);
    }
  }

  async #batch(n: number, mode: FeedMode): Promise<BatchOut> {
    const deadline = this.#clock() + this.#settings.batchBudgetSeconds;
    const cap = Math.max(1, this.#settings.batchConcurrency);
    const items: SauceOut[] = [];
    let errors = 0;
    let lastHttpError: HttpError | null = null;

    interface Outcome {
      settled: boolean;
      item?: SauceOut;
      error?: unknown;
      promise: Promise<Outcome>;
    }
    const inFlight: Outcome[] = [];
    let submitted = 0;

    while (submitted < n || inFlight.length > 0) {
      while (submitted < n && inFlight.length < cap) {
        if (this.#clock() > deadline) {
          errors += 1;
          submitted = n;
          break;
        }
        const pickDeadline = Math.min(
          deadline,
          this.#clock() + this.#settings.pickBudgetSeconds,
        );
        const outcome: Outcome = {
          settled: false,
          promise: Promise.resolve(null as unknown as Outcome),
        };
        outcome.promise = this.next(mode, pickDeadline).then(
          (item) => {
            outcome.settled = true;
            outcome.item = item;
            return outcome;
          },
          (error: unknown) => {
            outcome.settled = true;
            outcome.error = error;
            return outcome;
          },
        );
        inFlight.push(outcome);
        submitted += 1;
      }
      const current = inFlight.shift();
      if (!current) break;

      let outcome: Outcome | null = current.settled ? current : null;
      if (!outcome) {
        const remainingMs = Math.max(0, (deadline - this.#clock()) * 1000);
        let timer: NodeJS.Timeout | undefined;
        outcome = await Promise.race([
          current.promise,
          new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), remainingMs);
          }),
        ]);
        if (timer) clearTimeout(timer);
        if (!outcome && current.settled) outcome = current;
      }
      if (!outcome) {
        errors += 1;
        this.#logger.warn("Batch pick failed: deadline exceeded");
        continue;
      }
      if (outcome.item) {
        items.push(outcome.item);
      } else {
        errors += 1;
        if (outcome.error instanceof HttpError) {
          lastHttpError = outcome.error;
        } else {
          this.#logger.warn(
            `Batch pick failed: ${outcome.error instanceof Error ? outcome.error.message : String(outcome.error)}`,
          );
        }
      }
    }

    if (items.length === 0) {
      if (lastHttpError?.statusCode === 503) throw lastHttpError;
      throw new HttpError(502, "Upstream returned no galleries.");
    }
    return { items, errors };
  }

  async pages(galleryId: number): Promise<PagesOut> {
    const deadline = this.#clock() + this.#settings.pickBudgetSeconds;
    let detail: GalleryDetail;
    try {
      detail = await this.#getDetail(galleryId, deadline);
    } catch (error) {
      if (error instanceof ResourceNotFoundError) {
        // Lazy detail verification failed: drop it from the index
        // so it is never served again.
        this.#catalogue?.evict(galleryId);
        throw new HttpError(404, "Gallery not found.");
      }
      if (error instanceof UpstreamBlocked) {
        throw new HttpError(
          503,
          "The upstream source is busy. Please retry shortly.",
          { "Retry-After": String(Math.max(1, Math.trunc(error.retryAfter))) },
        );
      }
      this.#logger.warn(
        `Detail fetch for ${galleryId} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw new HttpError(502, this.#settings.upstream502Text);
    }

    if (detail.isEnglish === false) {
      this.#catalogue?.evict(galleryId);
    }
    const urls: string[] = [];
    for (const path of detail.pagePaths) {
      try {
        urls.push(await this.#client.buildMediaUrl(path, deadline));
      } catch (error) {
        this.#logger.warn(
          `Page URL build failed for gallery ${galleryId}: ${error instanceof Error ? error.message : String(error)}`,
        );
        throw new HttpError(502, this.#settings.upstream502Text);
      }
    }
    if (urls.length === 0) {
      const firstPath = detail.firstMediaPath();
      if (firstPath) {
        try {
          urls.push(await this.#client.buildMediaUrl(firstPath, deadline));
        } catch {
          // Fall through to the no-images error below.
        }
      }
    }
    if (urls.length === 0) {
      throw new HttpError(502, "No page images available.");
    }
    return { id: galleryId, count: urls.length, images: urls };
  }
}

/** Feed sessions (core slice 2): one server-side queue per
 * (source, mode) with a session seen-set — zero repeats within a
 * session by construction. Refill is background + single-flight
 * per session from the existing pickers (nhentai picks are
 * index-served when the catalogue is warm; hanime stays fully
 * isolated in its own picker/budget). Page reads are idempotent
 * cursor reads served from the delivered ring + ready window and
 * never wait on upstream: an empty window reports
 * state:"waiting" with a retry hint instead of blocking.
 *
 * Cursor contract: GET ?after=<seq> returns cards with
 * seq > after (-1 = from the start); nextCursor is the seq AFTER
 * the last returned card (after+1 when empty), i.e. the next seq
 * to fetch — the client pages with after = nextCursor - 1. */

export class FeedSessionExpiredError extends Error {
  constructor() {
    super("Feed session expired.");
    this.name = "FeedSessionExpiredError";
  }
}

/** Structural candidate source: SaucePicker and HanimePicker both
 * satisfy this; their budgets/cooldowns stay isolated. */
export interface FeedCandidateSource {
  batch(
    n: number,
    mode: FeedMode,
  ): Promise<{ items: FeedItem[]; errors: number }>;
}

export interface FeedSessionManagerOptions {
  nhentai: FeedCandidateSource;
  hanime: FeedCandidateSource;
  settings: Settings;
  metrics?: Metrics | null;
  clock?: Clock;
  logger?: Logger;
  store?: FeedSessionStore;
  /** Token generator (tests inject deterministic tokens). Must
   * return a 43-char base64url string. */
  newToken?: () => string;
}

const MAX_FILL_ATTEMPTS = 4;
const ZERO_NEW_CHUNKS_TO_EXHAUST = 3;

function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export class FeedSessionManager {
  readonly #sources: Record<FeedSource, FeedCandidateSource>;
  readonly #settings: Settings;
  readonly #metrics: Metrics | null;
  readonly #clock: Clock;
  readonly #logger: Logger;
  readonly #store: FeedSessionStore;
  readonly #newToken: () => string;
  #createSlots: number;

  constructor(options: FeedSessionManagerOptions) {
    this.#sources = { nhentai: options.nhentai, hanime: options.hanime };
    this.#settings = options.settings;
    this.#metrics = options.metrics ?? null;
    this.#clock = options.clock ?? monotonicSeconds;
    this.#logger = options.logger ?? consoleLogger;
    this.#store =
      options.store ??
      new FeedSessionStore({
        maxSessions: options.settings.feedMaxSessions,
        idleTtlSeconds: options.settings.feedIdleTtlSeconds,
        absoluteTtlSeconds: options.settings.feedAbsoluteTtlSeconds,
        clock: this.#clock,
        onEvict: () => this.#metrics?.feedSessionEvicted(),
        onExpire: () => this.#metrics?.feedSessionExpired(),
      });
    this.#newToken =
      options.newToken ?? (() => randomBytes(32).toString("base64url"));
    this.#createSlots = Math.max(1, options.settings.feedMaxConcurrentCreates);
  }

  get sessionCount(): number {
    return this.#store.size;
  }

  /** Create a session and synchronously fill the ready window so
   * the first page rides inline (one RTT). If nothing at all can
   * be filled, the picker's 503/502 propagates and NO session is
   * created; a partial fill creates the session in
   * state:"waiting" with background refill continuing. */
  async create(request: FeedCreateRequest): Promise<FeedCreateOut> {
    if (!this.#settings.feedSessionsEnabled) {
      throw new HttpError(503, "Feed sessions are disabled.", {
        "Retry-After": "3600",
      });
    }
    if (request.source === "hanime" && !this.#settings.hanimeEnabled) {
      throw new HttpError(503, "Hanime source is disabled.", {
        "Retry-After": "3600",
      });
    }
    if (this.#createSlots <= 0) {
      throw new HttpError(503, "The service is busy. Please retry shortly.", {
        "Retry-After": "3",
      });
    }
    this.#createSlots -= 1;
    try {
      const now = this.#clock();
      const token = this.#newToken();
      const session: FeedSession = {
        idHash: hashToken(token),
        source: request.source,
        mode: request.mode,
        createdAt: now,
        lastAccessAt: now,
        expiresAt: now + this.#settings.feedIdleTtlSeconds,
        absoluteExpiresAt: now + this.#settings.feedAbsoluteTtlSeconds,
        nextSeq: 0,
        queue: [],
        delivered: [],
        seen: new Set(request.excludeIds),
        refill: null,
        refillError: null,
        exhausted: false,
        zeroNewChunks: 0,
      };
      const target = Math.max(request.n, this.#settings.feedReadyWindow);
      let fillError: unknown = null;
      try {
        await this.#fill(session, target, 10);
      } catch (error) {
        fillError = error;
      }
      if (session.queue.length === 0) {
        // No half-born sessions: surface the picker failure.
        if (fillError instanceof HttpError) throw fillError;
        if (session.exhausted) {
          throw new HttpError(502, "Upstream returned no galleries.");
        }
        throw new HttpError(502, this.#settings.upstream502Text);
      }
      this.#store.add(session);
      this.#metrics?.feedSessionCreated();
      const cards = this.#deliver(session, -1, request.n);
      this.#maybeRefill(session);
      return {
        feedId: token,
        source: session.source,
        mode: session.mode,
        cards,
        nextCursor: cards.length > 0 ? cards[cards.length - 1].seq + 1 : 0,
        state: this.#state(session),
        expiresInSeconds: this.#expiresIn(session),
      };
    } finally {
      this.#createSlots += 1;
    }
  }

  /** Idempotent cursor page. Unknown/expired/evicted tokens throw
   * FeedSessionExpiredError (410 at the route); the client
   * recreates seeded with its persisted seen list. */
  page(token: string, after: number, n: number): FeedPageOut {
    const session = this.#store.get(hashToken(token));
    if (!session) throw new FeedSessionExpiredError();
    const cards = this.#deliver(session, after, n);
    this.#maybeRefill(session);
    const state = this.#state(session);
    const out: FeedPageOut = {
      cards,
      nextCursor: cards.length > 0 ? cards[cards.length - 1].seq + 1 : after + 1,
      state,
      expiresInSeconds: this.#expiresIn(session),
    };
    if (state === "waiting") {
      out.retryAfterSeconds = this.#retryAfterSeconds(session);
    }
    this.#metrics?.feedPageServed();
    return out;
  }

  /** Best-effort early free. Always succeeds, even if already gone. */
  delete(token: string): void {
    this.#store.delete(hashToken(token));
  }

  #state(session: FeedSession): FeedState {
    if (session.queue.length > 0) return "ready";
    return session.exhausted ? "exhausted" : "waiting";
  }

  #expiresIn(session: FeedSession): number {
    const deadline = Math.min(session.expiresAt, session.absoluteExpiresAt);
    return Math.max(0, Math.ceil(deadline - this.#clock()));
  }

  #retryAfterSeconds(session: FeedSession): number {
    if (session.refillError) {
      const remaining =
        session.refillError.at +
        session.refillError.retryAfterSeconds -
        this.#clock();
      if (remaining > 0) return Math.max(1, Math.ceil(remaining));
    }
    return 1;
  }

  /** Move cards with seq > after (up to n) from the ready window
   * into the delivered ring and return them. Re-reads of already
   * delivered seqs return the identical cards. */
  #deliver(session: FeedSession, after: number, n: number): FeedCard[] {
    const combined = [...session.delivered, ...session.queue];
    const selected = combined.filter((card) => card.seq > after).slice(0, n);
    const selectedSeqs = new Set(selected.map((card) => card.seq));
    const newlyDelivered = session.queue.filter((card) =>
      selectedSeqs.has(card.seq),
    );
    if (newlyDelivered.length > 0) {
      session.queue = session.queue.filter(
        (card) => !selectedSeqs.has(card.seq),
      );
      session.delivered.push(...newlyDelivered);
      const ring = Math.max(1, this.#settings.feedDeliveredRingSize);
      while (session.delivered.length > ring) session.delivered.shift();
    }
    return selected.map((card) => ({ seq: card.seq, item: card.item }));
  }

  #maybeRefill(session: FeedSession): void {
    if (session.exhausted || session.refill) return;
    if (session.queue.length >= this.#settings.feedLowWaterMark) return;
    if (session.refillError) {
      const retryAt =
        session.refillError.at + session.refillError.retryAfterSeconds;
      if (this.#clock() < retryAt) return;
    }
    session.refill = this.#fill(
      session,
      this.#settings.feedReadyWindow,
      this.#settings.feedRefillChunk,
    )
      .catch((error: unknown) => {
        // #fill records refillError itself; this is belt-and-braces
        // so a background refill can never reject unhandled.
        this.#logger.warn(
          `Feed refill (${session.source}/${session.mode}) failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      })
      .finally(() => {
        session.refill = null;
      });
  }

  /** Fill the ready window to `target` queued cards in chunks.
   * Candidate admission is a synchronous check-and-add against
   * session.seen, so duplicates across chunks are dropped, never
   * delivered. Errors are recorded as refillError (backoff from
   * Retry-After) and rethrown for the create path to judge. */
  async #fill(
    session: FeedSession,
    target: number,
    maxChunk: number,
  ): Promise<void> {
    if (session.source === "hanime" && !this.#settings.hanimeEnabled) {
      // Kill switch flipped mid-session: drain, then exhausted.
      session.exhausted = true;
      return;
    }
    let attempts = 0;
    while (
      session.queue.length < target &&
      !session.exhausted &&
      attempts < MAX_FILL_ATTEMPTS
    ) {
      if (session.seen.size >= this.#settings.feedSeenCap) {
        session.exhausted = true;
        break;
      }
      attempts += 1;
      // Exact shortfall, chunk-capped: never enqueue past the
      // ready window; duplicate-heavy chunks simply trigger
      // another attempt.
      const want = Math.min(
        10,
        maxChunk,
        target - session.queue.length,
      );
      let items: FeedItem[];
      try {
        const batch = await this.#sources[session.source].batch(
          want,
          session.mode,
        );
        items = batch.items;
      } catch (error) {
        session.refillError = {
          status: error instanceof HttpError ? error.statusCode : 502,
          retryAfterSeconds:
            error instanceof HttpError
              ? Math.max(1, Number(error.headers["Retry-After"]) || 3)
              : 3,
          at: this.#clock(),
        };
        this.#metrics?.feedRefillError();
        throw error;
      }
      session.refillError = null;
      let added = 0;
      for (const item of items) {
        if (session.seen.has(item.id)) continue;
        if (session.seen.size >= this.#settings.feedSeenCap) {
          session.exhausted = true;
          break;
        }
        session.seen.add(item.id);
        session.queue.push({ seq: session.nextSeq, item });
        session.nextSeq += 1;
        added += 1;
      }
      if (added === 0) {
        session.zeroNewChunks += 1;
        if (session.zeroNewChunks >= ZERO_NEW_CHUNKS_TO_EXHAUST) {
          session.exhausted = true;
        }
      } else {
        session.zeroNewChunks = 0;
      }
    }
  }
}

/** SaucePicker: pick orchestration and feed policy. */

import type {
  BatchOut,
  FeedMode,
  PagesOut,
  SauceOut,
} from "../shared/api-types.js";
import type { Settings } from "./config.js";
import { HttpError } from "./http/errors.js";
import { consoleLogger, type Logger } from "./http/request-context.js";
import type { Metrics } from "./metrics.js";
import {
  monotonicSeconds,
  type Clock,
  type DetailCache,
  type RecentServedStore,
} from "./stores.js";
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
  recent: RecentServedStore;
  details: DetailCache;
  settings: Settings;
  metrics?: Metrics | null;
  clock?: Clock;
  logger?: Logger;
}

export class SaucePicker {
  readonly #client: UpstreamClient;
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
      pageCount: detail.pageCount,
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

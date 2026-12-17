/** Upstream API facade over transport, CDN, and search pools. */

import type { FeedMode, PopularWindow } from "../../shared/api-types.js";
import { MediaUrlBuilder } from "./cdn.js";
import { JsonHttpClient } from "./http-client.js";
import { GalleryDetail, type GallerySummary } from "./models.js";
import { SearchPool } from "./pools.js";
import type { CatalogueIndex } from "./catalogue-index.js";

export const GALLERY_DETAIL_URL_TEMPLATE =
  "https://nhentai.net/api/v2/galleries/{gallery_id}";
export const PUBLIC_GALLERY_URL_TEMPLATE = "https://nhentai.net/g/{gallery_id}/";

export interface UpstreamClient {
  getRandomEnglishGallery(
    deadline?: number | null,
    mode?: FeedMode,
    window?: PopularWindow,
  ): Promise<GallerySummary>;
  /** Draw from a custom search query (filtered / similarity pool).
   * Optional so test fakes predating feed quality still satisfy
   * the interface; the real client always implements it. Throws
   * SearchPoolExhaustedError when the query universe is drained. */
  getGalleryForQuery?(
    query: string,
    deadline?: number | null,
    mode?: FeedMode,
    window?: PopularWindow,
  ): Promise<GallerySummary>;
  getGalleryDetails(
    galleryId: number,
    deadline?: number | null,
  ): Promise<GalleryDetail>;
  buildMediaUrl(
    relativeMediaPath: string,
    deadline?: number | null,
  ): Promise<string>;
  buildGalleryUrl(gallery: GallerySummary | number): string;
  upstreamLastSuccessAt(): number | null;
  upstreamCooldownUntil(): number | null;
  warmUp(deadline?: number | null): Promise<void>;
  close?(): Promise<void>;
}

export class NhentaiClient implements UpstreamClient {
  readonly #http: JsonHttpClient;
  readonly #media: MediaUrlBuilder;
  readonly #pool: SearchPool;
  readonly #catalogue: CatalogueIndex | null;

  constructor(
    options: {
      http?: JsonHttpClient;
      media?: MediaUrlBuilder;
      pool?: SearchPool;
      catalogue?: CatalogueIndex | null;
    } = {},
  ) {
    this.#http = options.http ?? new JsonHttpClient();
    this.#media = options.media ?? new MediaUrlBuilder(this.#http);
    this.#pool = options.pool ?? new SearchPool(this.#http);
    this.#catalogue = options.catalogue ?? null;
  }

  get catalogue(): CatalogueIndex | null {
    return this.#catalogue;
  }

  getRandomEnglishGallery(
    deadline: number | null = null,
    mode: FeedMode = "random",
    window: PopularWindow = "week",
  ): Promise<GallerySummary> {
    return this.#pool.next(mode, deadline, { window });
  }

  getGalleryForQuery(
    query: string,
    deadline: number | null = null,
    mode: FeedMode = "random",
    window: PopularWindow = "week",
  ): Promise<GallerySummary> {
    return this.#pool.next(mode, deadline, { window, query });
  }

  get searchPool(): SearchPool {
    return this.#pool;
  }

  upstreamLastSuccessAt(): number | null {
    return this.#http.lastSuccessAt;
  }

  upstreamCooldownUntil(): number | null {
    return this.#http.cooldownUntil();
  }

  async warmUp(deadline: number | null = null): Promise<void> {
    let firstError: unknown = null;
    const attempt = async (step: () => Promise<unknown>): Promise<void> => {
      try {
        await step();
      } catch (error) {
        if (firstError === null) firstError = error;
      }
    };
    if (this.#catalogue?.enabled) {
      // Boot seed: page 1 per mode into the sampled index (same
      // cost as the legacy pool warm-up); sampler builds from there.
      await attempt(() => this.#catalogue!.warmUp(deadline));
    } else {
      for (const mode of ["random", "popular"] as const) {
        await attempt(() => this.#pool.next(mode, deadline));
      }
    }
    await attempt(() => this.#media.fetchConfig(deadline));
    if (firstError !== null) throw firstError;
  }

  async getGalleryDetails(
    galleryId: number,
    deadline: number | null = null,
  ): Promise<GalleryDetail> {
    const detailUrl = GALLERY_DETAIL_URL_TEMPLATE.replace(
      "{gallery_id}",
      String(galleryId),
    );
    const raw = await this.#http.getJson(detailUrl, deadline);
    return GalleryDetail.fromDetail(raw, galleryId);
  }

  buildMediaUrl(
    relativeMediaPath: string,
    deadline: number | null = null,
  ): Promise<string> {
    return this.#media.urlFor(relativeMediaPath, deadline);
  }

  buildGalleryUrl(gallery: GallerySummary | number): string {
    const rawId = typeof gallery === "number" ? gallery : gallery.id;
    const galleryId = Number(rawId);
    if (!Number.isFinite(galleryId)) {
      throw new Error("The API response did not contain a valid gallery ID.");
    }
    return PUBLIC_GALLERY_URL_TEMPLATE.replace(
      "{gallery_id}",
      String(Math.trunc(galleryId)),
    );
  }

  async close(): Promise<void> {
    this.#catalogue?.close();
    await this.#http.close();
  }
}

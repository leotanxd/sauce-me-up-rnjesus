/** Shared client/server API contract. */

export type FeedMode = "random" | "popular";

export interface Sauce {
  id: number;
  title: string;
  /** Public source page, e.g. https://nhentai.net/g/{id}/ */
  url: string;
  /** ONLY the first page/cover image. Full page lists are fetched
   * separately via GET /api/sauce/{id}/pages. */
  firstImageUrl: string | null;
  /** Small cover thumbnail for the blurred state (additive, optional
   * for backward compatibility); null/absent = use firstImageUrl. */
  thumbnailUrl?: string | null;
  /** Total pages when verified; null = unknown until pages are fetched. */
  pageCount: number | null;
}

export type SauceOut = Sauce;

export interface BatchOut {
  items: SauceOut[];
  errors: number;
}

export interface PagesOut {
  id: number;
  count: number;
  images: string[];
}

export interface HealthOut {
  status: "ok";
  upstream: {
    lastSuccessAt: string | null;
    upstreamStatus: "ok" | "stale" | "unknown";
    cooldownUntil?: string;
  };
}

export interface DurationSummary {
  count: number;
  sum: number;
  max: number;
  buckets: Record<string, number>;
}

export interface MetricsOut {
  uptimeSeconds: number;
  counters: Record<string, number>;
  batchDurationSeconds: DurationSummary;
  pickDurationSeconds: DurationSummary;
}

/** Shared client/server API contract. */

export type FeedMode = "random" | "popular";

/** Feed sources selectable in the top-left switcher. */
export type FeedSource = "nhentai" | "hanime";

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
  /** Signed/derived image variants (additive, optional; minted by
   * the image-variant layer, absent until then). */
  blurUrl?: string;
  cardUrl?: string;
  /** Total pages when verified; null = unknown until pages are fetched. */
  pageCount: number | null;
}

export type SauceOut = Sauce;

/** One hanime.tv catalogue entry (catalogue-only source: poster
 * card, tap opens the video page on hanime.tv; no in-app playback). */
export interface HanimeItem {
  kind: "hanime";
  source: "hanime";
  id: number;
  slug: string;
  title: string;
  /** https://hanime.tv/videos/hentai/{slug} */
  url: string;
  posterUrl: string | null;
  coverUrl: string | null;
  brand: string | null;
  tags: string[];
  views: number | null;
  likes: number | null;
  /** Signed/derived image variants (additive, optional). */
  blurUrl?: string;
  cardUrl?: string;
}

export type FeedItem = SauceOut | HanimeItem;

export function isHanimeItem(item: FeedItem): item is HanimeItem {
  return (item as HanimeItem).kind === "hanime";
}

export interface BatchOut {
  items: FeedItem[];
  errors: number;
}

/** Feed sessions (additive): one server-side queue per
 * (source, mode); seq is a transport cursor, never rendered. */
export type FeedState = "ready" | "waiting" | "exhausted";

export interface FeedCard {
  seq: number;
  item: FeedItem;
}

export interface FeedCreateOut {
  feedId: string;
  source: FeedSource;
  mode: FeedMode;
  cards: FeedCard[];
  nextCursor: number;
  state: FeedState;
  expiresInSeconds: number;
}

export interface FeedPageOut {
  cards: FeedCard[];
  nextCursor: number;
  state: FeedState;
  expiresInSeconds: number;
  retryAfterSeconds?: number;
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

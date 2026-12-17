/** Typed models for upstream payloads, parsed once at the boundary. */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function mediaPath(node: unknown): string | null {
  if (typeof node === "string") return node || null;
  if (isRecord(node)) {
    for (const key of ["path", "url"] as const) {
      const value = node[key];
      if (typeof value === "string" && value) return value;
    }
  }
  return null;
}

function sortedPagePaths(pages: unknown): string[] {
  if (!Array.isArray(pages)) return [];
  const entries: Array<{ key: number; index: number; path: string }> = [];
  pages.forEach((page, index) => {
    if (!isRecord(page)) return;
    const path = mediaPath(page);
    if (!path) return;
    const number = page.number;
    entries.push({
      key: typeof number === "number" && Number.isFinite(number) ? number : Infinity,
      index,
      path,
    });
  });
  entries.sort((a, b) => a.key - b.key || a.index - b.index);
  return entries.map((entry) => entry.path);
}

function parseGalleryId(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.trunc(value);
  }
  if (typeof value === "string" && /^[+-]?\d+$/.test(value.trim())) {
    return Number(value.trim());
  }
  return null;
}

export interface GallerySummary {
  id: number;
  englishTitle: string | null;
  thumbnailPath: string | null;
  coverPath: string | null;
  /** Search payload media_id (catalogue index keeps it; enables a
   * page-1 path guess if ever needed). Optional for constructors
   * that predate the index. */
  mediaId?: string | null;
}

export function gallerySummaryFromSearchItem(raw: unknown): GallerySummary | null {
  if (!isRecord(raw)) return null;
  const id = parseGalleryId(raw.id);
  if (id === null) return null;
  const title = raw.english_title;
  return {
    id,
    englishTitle: typeof title === "string" && title ? title : null,
    thumbnailPath: mediaPath(raw.thumbnail),
    coverPath: mediaPath(raw.cover),
    mediaId:
      typeof raw.media_id === "string" && raw.media_id
        ? raw.media_id
        : typeof raw.media_id === "number" && Number.isFinite(raw.media_id)
          ? String(Math.trunc(raw.media_id))
          : null,
  };
}

export class GalleryDetail {
  readonly id: number;
  readonly englishTitle: string | null;
  readonly prettyTitle: string | null;
  readonly pagePaths: readonly string[];
  readonly pageCount: number | null;
  readonly coverPath: string | null;
  readonly thumbnailPath: string | null;
  readonly languages: ReadonlySet<string>;

  constructor(init: {
    id: number;
    englishTitle: string | null;
    prettyTitle: string | null;
    pagePaths: readonly string[];
    pageCount: number | null;
    coverPath: string | null;
    thumbnailPath: string | null;
    languages: ReadonlySet<string>;
  }) {
    this.id = init.id;
    this.englishTitle = init.englishTitle;
    this.prettyTitle = init.prettyTitle;
    this.pagePaths = init.pagePaths;
    this.pageCount = init.pageCount;
    this.coverPath = init.coverPath;
    this.thumbnailPath = init.thumbnailPath;
    this.languages = init.languages;
  }

  static empty(galleryId: number): GalleryDetail {
    return new GalleryDetail({
      id: galleryId,
      englishTitle: null,
      prettyTitle: null,
      pagePaths: [],
      pageCount: null,
      coverPath: null,
      thumbnailPath: null,
      languages: new Set(),
    });
  }

  static fromDetail(raw: unknown, galleryId: number): GalleryDetail {
    const root = isRecord(raw) ? raw : {};
    const data = asRecord("result" in root ? root.result : root);
    const title = asRecord(data.title);
    const english = title.english;
    const pretty = title.pretty;
    const pages = data.pages;
    const languages = new Set<string>();
    if (Array.isArray(data.tags)) {
      for (const tag of data.tags) {
        if (
          isRecord(tag) &&
          tag.type === "language" &&
          typeof tag.name === "string"
        ) {
          languages.add(tag.name);
        }
      }
    }
    return new GalleryDetail({
      id: galleryId,
      englishTitle: typeof english === "string" && english ? english : null,
      prettyTitle: typeof pretty === "string" && pretty ? pretty : null,
      pagePaths: sortedPagePaths(pages),
      pageCount: Array.isArray(pages) ? pages.length : null,
      coverPath: mediaPath(data.cover),
      thumbnailPath: mediaPath(data.thumbnail),
      languages,
    });
  }

  get isEnglish(): boolean | null {
    if (this.languages.size === 0) return null;
    return this.languages.has("english");
  }

  displayTitle(summary?: GallerySummary | null): string {
    if (summary?.englishTitle) return summary.englishTitle;
    return this.englishTitle || this.prettyTitle || "Untitled";
  }

  firstMediaPath(summary?: GallerySummary | null): string | null {
    if (this.pagePaths.length > 0) return this.pagePaths[0];
    if (this.coverPath) return this.coverPath;
    if (this.thumbnailPath) return this.thumbnailPath;
    if (summary) return summary.thumbnailPath || summary.coverPath;
    return null;
  }
}

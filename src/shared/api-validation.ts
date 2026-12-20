import type { BatchOut, FeedCreateRequest, FeedFilters, FeedItem, FeedMode, FeedSource, HanimeItem, HentaiHavenItem, VideoItem, PagesOut, PopularWindow, SauceOut } from "./api-types.js";

export type { FeedCreateRequest, FeedFilters, PopularWindow };
import { MAX_BATCH_SIZE, MAX_GALLERY_ID, MIN_BATCH_SIZE } from "./constants.js";

export interface ValidationIssue {
  type: string;
  loc: Array<string | number>;
  msg: string;
  input: unknown;
  ctx?: Record<string, unknown>;
}

export type ParseResult<T> =
  | { ok: true; value: T }
  | { ok: false; issues: ValidationIssue[] };

export function isFeedMode(value: unknown): value is FeedMode {
  return value === "random" || value === "popular";
}

export function parseFeedMode(raw: string | null): ParseResult<FeedMode> {
  if (raw === null) return { ok: true, value: "random" };
  if (isFeedMode(raw)) return { ok: true, value: raw };
  return {
    ok: false,
    issues: [
      {
        type: "enum",
        loc: ["query", "mode"],
        msg: "Input should be 'random' or 'popular'",
        input: raw,
        ctx: { expected: "'random' or 'popular'" },
      },
    ],
  };
}

export function isFeedSource(value: unknown): value is FeedSource {
  return value === "nhentai" || value === "hanime" || value === "hentaihaven";
}

export function parseFeedSource(raw: string | null): ParseResult<FeedSource> {
  if (raw === null) return { ok: true, value: "nhentai" };
  if (isFeedSource(raw)) return { ok: true, value: raw };
  return {
    ok: false,
    issues: [
      {
        type: "enum",
        loc: ["query", "source"],
        msg: "Input should be 'nhentai', 'hanime' or 'hentaihaven'",
        input: raw,
        ctx: { expected: "'nhentai', 'hanime' or 'hentaihaven'" },
      },
    ],
  };
}

export const POPULAR_WINDOWS = ["today", "week", "month", "all"] as const;
export const FEED_LANGUAGES = [
  "english",
  "japanese",
  "chinese",
  "korean",
] as const;
export const DEFAULT_FEED_LANGUAGE = "english";
export const DEFAULT_POPULAR_WINDOW: PopularWindow = "week";

export function isPopularWindow(value: unknown): value is PopularWindow {
  return (
    value === "today" ||
    value === "week" ||
    value === "month" ||
    value === "all"
  );
}

/** Legacy ?window= query param; absent = undefined (legacy). */
export function parsePopularWindow(
  raw: string | null,
): ParseResult<PopularWindow | undefined> {
  if (raw === null) return { ok: true, value: undefined };
  if (isPopularWindow(raw)) return { ok: true, value: raw };
  return {
    ok: false,
    issues: [
      {
        type: "enum",
        loc: ["query", "window"],
        msg: "Input should be 'today', 'week', 'month' or 'all'",
        input: raw,
        ctx: { expected: "'today', 'week', 'month' or 'all'" },
      },
    ],
  };
}

function parseInteger(
  raw: string,
  loc: Array<string | number>,
  min: number,
  max: number,
): ParseResult<number> {
  // FastAPI/Pydantic accepts an optional sign and decimal digits for
  // query/path integers. Reject floats, exponents, blanks and junk.
  if (!/^[+-]?\d+$/.test(raw)) {
    return {
      ok: false,
      issues: [
        {
          type: "int_parsing",
          loc,
          msg: "Input should be a valid integer, unable to parse string as an integer",
          input: raw,
        },
      ],
    };
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    return {
      ok: false,
      issues: [
        {
          type: "int_parsing",
          loc,
          msg: "Input should be a valid integer, unable to parse string as an integer",
          input: raw,
        },
      ],
    };
  }
  if (value < min) {
    return {
      ok: false,
      issues: [
        {
          type: "greater_than_equal",
          loc,
          msg: `Input should be greater than or equal to ${min}`,
          input: raw,
          ctx: { ge: min },
        },
      ],
    };
  }
  if (value > max) {
    return {
      ok: false,
      issues: [
        {
          type: "less_than_equal",
          loc,
          msg: `Input should be less than or equal to ${max}`,
          input: raw,
          ctx: { le: max },
        },
      ],
    };
  }
  return { ok: true, value };
}

export function parseBatchSize(raw: string | null): ParseResult<number> {
  if (raw === null) return { ok: true, value: 5 };
  return parseInteger(raw, ["query", "n"], MIN_BATCH_SIZE, MAX_BATCH_SIZE);
}

export function parseGalleryId(raw: string): ParseResult<number> {
  return parseInteger(raw, ["path", "gallery_id"], 1, MAX_GALLERY_ID);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isSauceOut(value: unknown): value is SauceOut {
  return (
    isRecord(value) &&
    Number.isInteger(value.id) &&
    typeof value.title === "string" &&
    typeof value.url === "string" &&
    (typeof value.firstImageUrl === "string" || value.firstImageUrl === null) &&
    (value.thumbnailUrl === undefined ||
      typeof value.thumbnailUrl === "string" ||
      value.thumbnailUrl === null) &&
    (value.blurUrl === undefined || typeof value.blurUrl === "string") &&
    (value.cardUrl === undefined || typeof value.cardUrl === "string") &&
    (Number.isInteger(value.pageCount) || value.pageCount === null)
  );
}

export function isVideoItemOut(value: unknown): value is VideoItem {
  return (
    isRecord(value) &&
    ((value.kind === "hanime" && value.source === "hanime") ||
      (value.kind === "hentaihaven" && value.source === "hentaihaven")) &&
    Number.isInteger(value.id) &&
    typeof value.slug === "string" &&
    typeof value.title === "string" &&
    typeof value.url === "string" &&
    (typeof value.posterUrl === "string" || value.posterUrl === null) &&
    (typeof value.coverUrl === "string" || value.coverUrl === null) &&
    (typeof value.brand === "string" || value.brand === null) &&
    Array.isArray(value.tags) &&
    value.tags.every((tag) => typeof tag === "string") &&
    (Number.isInteger(value.views) || value.views === null) &&
    (Number.isInteger(value.likes) || value.likes === null) &&
    (value.blurUrl === undefined || typeof value.blurUrl === "string") &&
    (value.cardUrl === undefined || typeof value.cardUrl === "string")
  );
}

export function isHanimeItemOut(value: unknown): value is HanimeItem {
  return isVideoItemOut(value) && value.kind === "hanime";
}

export function isHentaiHavenItemOut(
  value: unknown,
): value is HentaiHavenItem {
  return isVideoItemOut(value) && value.kind === "hentaihaven";
}

export function isFeedItemOut(value: unknown): value is FeedItem {
  return isVideoItemOut(value) || isSauceOut(value);
}

export function isBatchOut(value: unknown): value is BatchOut {
  return (
    isRecord(value) &&
    Array.isArray(value.items) &&
    value.items.every(isFeedItemOut) &&
    Number.isInteger(value.errors)
  );
}

export function isPagesOut(value: unknown): value is PagesOut {
  return (
    isRecord(value) &&
    Number.isInteger(value.id) &&
    Number.isInteger(value.count) &&
    Array.isArray(value.images) &&
    value.images.every((image) => typeof image === "string")
  );
}

/** Feed sessions: create-body, cards-query and token validation.
 * Shapes mirror the existing FastAPI-style 422 issues. */

export const MAX_EXCLUDE_IDS = 500;
export const MAX_FILTER_TAGS = 10;
export const MAX_FILTER_TEXT_LENGTH = 64;
/** Scalar name fields (artist/brand/...) allow longer names. */
export const MAX_FILTER_NAME_LENGTH = 100;
export const MIN_FILTER_PAGES = 1;
export const MAX_FILTER_PAGES = 2000;
/** 32 random bytes, base64url (43 chars, no padding). */
export const FEED_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

function issue(
  type: string,
  loc: Array<string | number>,
  msg: string,
  input: unknown,
  ctx?: Record<string, unknown>,
): ValidationIssue {
  return ctx ? { type, loc, msg, input, ctx } : { type, loc, msg, input };
}

/** Filter text (tags, artist/group/parody/character, brand) is
 * compiled into the upstream search query by the server, so the
 * charset is an allowlist: quotes, colons, brackets, operators and
 * control characters are rejected outright rather than escaped —
 * a crafted tag must never smuggle a namespace or pages: term. */
const FILTER_TEXT_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N} .&'_-]*$/u;

export function canonicalFilterText(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

function parseFilterText(
  value: unknown,
  loc: Array<string | number>,
  issues: ValidationIssue[],
  maxLength: number = MAX_FILTER_TEXT_LENGTH,
): string | undefined {
  if (typeof value !== "string") {
    issues.push(issue("string_type", loc, "Input should be a valid string", value));
    return undefined;
  }
  const canonical = canonicalFilterText(value);
  if (canonical.length === 0) {
    issues.push(
      issue("string_too_short", loc, "String should have at least 1 character", value, { min_length: 1 }),
    );
    return undefined;
  }
  if (canonical.length > maxLength) {
    issues.push(
      issue("string_too_long", loc, `String should have at most ${maxLength} characters`, value, { max_length: maxLength }),
    );
    return undefined;
  }
  if (!FILTER_TEXT_PATTERN.test(canonical)) {
    issues.push(
      issue("string_pattern_mismatch", loc, "Input contains characters that are not allowed in a filter", value),
    );
    return undefined;
  }
  return canonical;
}

function parseFilterTags(
  value: unknown,
  field: "includeTags" | "excludeTags",
  issues: ValidationIssue[],
): string[] | undefined {
  if (!Array.isArray(value)) {
    issues.push(
      issue("list_type", ["body", "filters", field], "Input should be a valid list", value),
    );
    return undefined;
  }
  if (value.length > MAX_FILTER_TAGS) {
    issues.push(
      issue("too_long", ["body", "filters", field], `List should have at most ${MAX_FILTER_TAGS} items`, value.length, { max_length: MAX_FILTER_TAGS }),
    );
    return undefined;
  }
  const tags = new Set<string>();
  value.forEach((entry, index) => {
    const parsed = parseFilterText(entry, ["body", "filters", field, index], issues);
    if (parsed) tags.add(parsed);
  });
  const sorted = [...tags].sort();
  return sorted.length > 0 ? sorted : undefined;
}

function parseFilterPages(
  value: unknown,
  field: "minPages" | "maxPages",
  issues: ValidationIssue[],
): number | undefined {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    issues.push(
      issue("int_type", ["body", "filters", field], "Input should be a valid integer", value),
    );
    return undefined;
  }
  if (value < MIN_FILTER_PAGES) {
    issues.push(
      issue("greater_than_equal", ["body", "filters", field], `Input should be greater than or equal to ${MIN_FILTER_PAGES}`, value, { ge: MIN_FILTER_PAGES }),
    );
    return undefined;
  }
  if (value > MAX_FILTER_PAGES) {
    issues.push(
      issue("less_than_equal", ["body", "filters", field], `Input should be less than or equal to ${MAX_FILTER_PAGES}`, value, { le: MAX_FILTER_PAGES }),
    );
    return undefined;
  }
  return value;
}

const FILTER_FIELDS = new Set([
  "includeTags",
  "excludeTags",
  "language",
  "minPages",
  "maxPages",
  "brand",
  "artist",
  "group",
  "parody",
  "character",
]);

/** Parse + canonicalize the filters object. Returns undefined when
 * absent or when every field canonicalizes away (empty tag lists). */
function parseFeedFilters(
  value: unknown,
  issues: ValidationIssue[],
): FeedFilters | undefined {
  if (!isRecord(value)) {
    issues.push(
      issue("dict_type", ["body", "filters"], "Input should be a valid dictionary", value),
    );
    return undefined;
  }
  for (const key of Object.keys(value)) {
    if (!FILTER_FIELDS.has(key)) {
      issues.push(
        issue("extra_forbidden", ["body", "filters", key], "Extra inputs are not permitted", value[key]),
      );
    }
  }
  const filters: FeedFilters = {};
  if (value.includeTags !== undefined) {
    const tags = parseFilterTags(value.includeTags, "includeTags", issues);
    if (tags) filters.includeTags = tags;
  }
  if (value.excludeTags !== undefined) {
    const tags = parseFilterTags(value.excludeTags, "excludeTags", issues);
    if (tags) filters.excludeTags = tags;
  }
  if (filters.includeTags && filters.excludeTags) {
    const excluded = new Set(filters.excludeTags);
    const overlap = filters.includeTags.filter((tag) => excluded.has(tag));
    if (overlap.length > 0) {
      issues.push(
        issue("value_error", ["body", "filters", "excludeTags"], "A tag cannot be both included and excluded", overlap),
      );
    }
  }
  if (value.language !== undefined) {
    const language =
      typeof value.language === "string"
        ? value.language.trim().toLowerCase()
        : null;
    if (language && (FEED_LANGUAGES as readonly string[]).includes(language)) {
      filters.language = language;
    } else {
      issues.push(
        issue("enum", ["body", "filters", "language"], "Input should be 'english', 'japanese', 'chinese' or 'korean'", value.language, {
          expected: "'english', 'japanese', 'chinese' or 'korean'",
        }),
      );
    }
  }
  if (value.minPages !== undefined) {
    const pages = parseFilterPages(value.minPages, "minPages", issues);
    if (pages !== undefined) filters.minPages = pages;
  }
  if (value.maxPages !== undefined) {
    const pages = parseFilterPages(value.maxPages, "maxPages", issues);
    if (pages !== undefined) filters.maxPages = pages;
  }
  if (
    filters.minPages !== undefined &&
    filters.maxPages !== undefined &&
    filters.minPages > filters.maxPages
  ) {
    issues.push(
      issue("value_error", ["body", "filters", "maxPages"], "maxPages should be greater than or equal to minPages", filters.maxPages),
    );
  }
  for (const field of ["brand", "artist", "group", "parody", "character"] as const) {
    if (value[field] !== undefined) {
      const text = parseFilterText(
        value[field],
        ["body", "filters", field],
        issues,
        MAX_FILTER_NAME_LENGTH,
      );
      if (text) filters[field] = text;
    }
  }
  return Object.keys(filters).length > 0 ? filters : undefined;
}

/** Cross-field rules shared by the body parser and the session
 * manager (direct callers): window only with popular, hanime only
 * window "all", per-source filter applicability. */
export function validateFeedCreateSemantics(
  request: Pick<FeedCreateRequest, "source" | "mode" | "popularWindow" | "filters" | "similarTo">,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (request.popularWindow !== undefined && request.similarTo === undefined) {
    if (request.mode !== "popular") {
      issues.push(
        issue("value_error", ["body", "popularWindow"], "popularWindow is only valid with mode 'popular'", request.popularWindow),
      );
    } else if (request.source !== "nhentai" && request.popularWindow !== "all") {
      issues.push(
        issue("value_error", ["body", "popularWindow"], "Video sources only support the 'all' popular window", request.popularWindow),
      );
    }
  }
  const filters = request.filters;
  if (filters) {
    if (request.source !== "nhentai") {
      for (const field of ["language", "minPages", "maxPages", "artist", "group", "parody", "character"] as const) {
        if (filters[field] !== undefined) {
          issues.push(
            issue("value_error", ["body", "filters", field], `${field} is not supported for the ${request.source} source`, filters[field]),
          );
        }
      }
    } else if (filters.brand !== undefined) {
      issues.push(
        issue("value_error", ["body", "filters", "brand"], "brand is only supported for video sources", filters.brand),
      );
    }
  }
  return issues;
}

export function parseFeedCreateBody(
  value: unknown,
): ParseResult<FeedCreateRequest> {
  if (!isRecord(value)) {
    return {
      ok: false,
      issues: [
        issue("dict_type", ["body"], "Input should be a valid dictionary", value),
      ],
    };
  }
  const issues: ValidationIssue[] = [];
  const allowed = new Set([
    "source",
    "mode",
    "n",
    "excludeIds",
    "popularWindow",
    "filters",
    "similarTo",
  ]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      issues.push(
        issue("extra_forbidden", ["body", key], "Extra inputs are not permitted", value[key]),
      );
    }
  }
  let source: FeedSource = "nhentai";
  if (value.source !== undefined) {
    if (isFeedSource(value.source)) source = value.source;
    else {
      issues.push(
        issue("enum", ["body", "source"], "Input should be 'nhentai', 'hanime' or 'hentaihaven'", value.source, {
          expected: "'nhentai', 'hanime' or 'hentaihaven'",
        }),
      );
    }
  }
  let mode: FeedMode = "random";
  if (value.mode !== undefined) {
    if (isFeedMode(value.mode)) mode = value.mode;
    else {
      issues.push(
        issue("enum", ["body", "mode"], "Input should be 'random' or 'popular'", value.mode, {
          expected: "'random' or 'popular'",
        }),
      );
    }
  }
  let n = 5;
  if (value.n !== undefined) {
    if (typeof value.n !== "number" || !Number.isInteger(value.n)) {
      issues.push(
        issue("int_type", ["body", "n"], "Input should be a valid integer", value.n),
      );
    } else if (value.n < MIN_BATCH_SIZE) {
      issues.push(
        issue("greater_than_equal", ["body", "n"], `Input should be greater than or equal to ${MIN_BATCH_SIZE}`, value.n, { ge: MIN_BATCH_SIZE }),
      );
    } else if (value.n > MAX_BATCH_SIZE) {
      issues.push(
        issue("less_than_equal", ["body", "n"], `Input should be less than or equal to ${MAX_BATCH_SIZE}`, value.n, { le: MAX_BATCH_SIZE }),
      );
    } else {
      n = value.n;
    }
  }
  const excludeIds: number[] = [];
  if (value.excludeIds !== undefined) {
    if (!Array.isArray(value.excludeIds)) {
      issues.push(
        issue("list_type", ["body", "excludeIds"], "Input should be a valid list", value.excludeIds),
      );
    } else if (value.excludeIds.length > MAX_EXCLUDE_IDS) {
      issues.push(
        issue("too_long", ["body", "excludeIds"], `List should have at most ${MAX_EXCLUDE_IDS} items`, value.excludeIds.length, { max_length: MAX_EXCLUDE_IDS }),
      );
    } else {
      const seen = new Set<number>();
      value.excludeIds.forEach((entry, index) => {
        if (
          typeof entry !== "number" ||
          !Number.isInteger(entry) ||
          entry < 1 ||
          entry > MAX_GALLERY_ID
        ) {
          issues.push(
            issue("int_parsing", ["body", "excludeIds", index], "Input should be a positive integer id", entry),
          );
        } else if (!seen.has(entry)) {
          seen.add(entry);
          excludeIds.push(entry);
        }
      });
    }
  }
  let popularWindow: PopularWindow | undefined;
  if (value.popularWindow !== undefined) {
    if (isPopularWindow(value.popularWindow)) {
      popularWindow = value.popularWindow;
    } else {
      issues.push(
        issue("enum", ["body", "popularWindow"], "Input should be 'today', 'week', 'month' or 'all'", value.popularWindow, {
          expected: "'today', 'week', 'month' or 'all'",
        }),
      );
    }
  }
  let filters: FeedFilters | undefined;
  if (value.filters !== undefined) {
    filters = parseFeedFilters(value.filters, issues);
  }
  let similarTo: { id: number } | undefined;
  if (value.similarTo !== undefined) {
    if (!isRecord(value.similarTo)) {
      issues.push(
        issue("dict_type", ["body", "similarTo"], "Input should be a valid dictionary", value.similarTo),
      );
    } else {
      for (const key of Object.keys(value.similarTo)) {
        if (key !== "id") {
          issues.push(
            issue("extra_forbidden", ["body", "similarTo", key], "Extra inputs are not permitted", value.similarTo[key]),
          );
        }
      }
      const id = value.similarTo.id;
      if (
        typeof id !== "number" ||
        !Number.isInteger(id) ||
        id < 1 ||
        id > MAX_GALLERY_ID
      ) {
        issues.push(
          issue("int_parsing", ["body", "similarTo", "id"], "Input should be a positive integer id", id ?? null),
        );
      } else {
        similarTo = { id };
      }
    }
  }
  issues.push(
    ...validateFeedCreateSemantics({ source, mode, popularWindow, filters, similarTo }),
  );
  if (issues.length > 0) return { ok: false, issues };
  const request: FeedCreateRequest = { source, mode, n, excludeIds };
  if (popularWindow !== undefined) request.popularWindow = popularWindow;
  if (filters !== undefined) request.filters = filters;
  if (similarTo !== undefined) request.similarTo = similarTo;
  return { ok: true, value: request };
}

export function parseFeedCardsQuery(
  searchParams: URLSearchParams,
): ParseResult<{ after: number; n: number }> {
  const afterRaw = searchParams.get("after");
  const after =
    afterRaw === null
      ? { ok: true as const, value: -1 }
      : parseInteger(afterRaw, ["query", "after"], -1, MAX_GALLERY_ID);
  const n = parseBatchSize(searchParams.get("n"));
  const issues = [
    ...(after.ok ? [] : after.issues),
    ...(n.ok ? [] : n.issues),
  ];
  if (!after.ok || !n.ok) return { ok: false, issues };
  return { ok: true, value: { after: after.value, n: n.value } };
}

export function parseFeedToken(raw: string): ParseResult<string> {
  if (FEED_TOKEN_PATTERN.test(raw)) return { ok: true, value: raw };
  return {
    ok: false,
    issues: [
      issue("string_pattern_mismatch", ["path", "feedId"], "Input should be a valid feed session id", raw),
    ],
  };
}

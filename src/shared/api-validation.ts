import type { BatchOut, FeedItem, FeedMode, FeedSource, HanimeItem, PagesOut, SauceOut } from "./api-types.js";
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
  return value === "nhentai" || value === "hanime";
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
        msg: "Input should be 'nhentai' or 'hanime'",
        input: raw,
        ctx: { expected: "'nhentai' or 'hanime'" },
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
    (Number.isInteger(value.pageCount) || value.pageCount === null)
  );
}

export function isHanimeItemOut(value: unknown): value is HanimeItem {
  return (
    isRecord(value) &&
    value.kind === "hanime" &&
    value.source === "hanime" &&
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
    (Number.isInteger(value.likes) || value.likes === null)
  );
}

export function isFeedItemOut(value: unknown): value is FeedItem {
  return isHanimeItemOut(value) || isSauceOut(value);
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

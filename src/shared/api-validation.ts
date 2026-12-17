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
    (value.blurUrl === undefined || typeof value.blurUrl === "string") &&
    (value.cardUrl === undefined || typeof value.cardUrl === "string") &&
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
    (Number.isInteger(value.likes) || value.likes === null) &&
    (value.blurUrl === undefined || typeof value.blurUrl === "string") &&
    (value.cardUrl === undefined || typeof value.cardUrl === "string")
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

/** Feed sessions: create-body, cards-query and token validation.
 * Shapes mirror the existing FastAPI-style 422 issues. */

export interface FeedCreateRequest {
  source: FeedSource;
  mode: FeedMode;
  n: number;
  excludeIds: number[];
}

export const MAX_EXCLUDE_IDS = 500;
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
  const allowed = new Set(["source", "mode", "n", "excludeIds"]);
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
        issue("enum", ["body", "source"], "Input should be 'nhentai' or 'hanime'", value.source, {
          expected: "'nhentai' or 'hanime'",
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
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, value: { source, mode, n, excludeIds } };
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

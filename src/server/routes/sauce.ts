/** Feed route validation helpers. */

import type { IncomingMessage } from "node:http";
import {
  parseBatchSize,
  parseFeedCardsQuery,
  parseFeedCreateBody,
  parseFeedMode,
  parseFeedSource,
  parsePopularWindow,
  parseFeedToken,
  parseGalleryId,
  type FeedCreateRequest,
  type ValidationIssue,
} from "../../shared/api-validation.js";
import type {
  FeedMode,
  FeedSource,
  PopularWindow,
} from "../../shared/api-types.js";
import { HttpError } from "../http/errors.js";

function validationError(issues: ValidationIssue[]): HttpError {
  return new HttpError(422, issues);
}

export interface LegacyQueryOptions {
  feedQualityEnabled?: boolean;
}

/** Legacy ?window= semantics: only with mode=popular, hanime only
 * "all" for video sources, and rejected while the feed-quality kill switch is off.
 * Absent window = legacy behaviour, byte-identical. */
function resolveWindow(
  searchParams: URLSearchParams,
  mode: FeedMode,
  source: FeedSource,
  options: LegacyQueryOptions,
): { window: PopularWindow | undefined; issues: ValidationIssue[] } {
  const parsed = parsePopularWindow(searchParams.get("window"));
  if (!parsed.ok) return { window: undefined, issues: parsed.issues };
  const window = parsed.value;
  if (window === undefined) return { window, issues: [] };
  if (options.feedQualityEnabled === false) {
    throw new HttpError(503, "Feed quality features are disabled.", {
      "Retry-After": "3600",
    });
  }
  const issues: ValidationIssue[] = [];
  if (mode !== "popular") {
    issues.push({
      type: "value_error",
      loc: ["query", "window"],
      msg: "window is only valid with mode 'popular'",
      input: window,
    });
  } else if (source !== "nhentai" && window !== "all") {
    issues.push({
      type: "value_error",
      loc: ["query", "window"],
      msg: "Video sources only support the 'all' popular window",
      input: window,
    });
  }
  return { window, issues };
}

export function parseNextQuery(
  searchParams: URLSearchParams,
  options: LegacyQueryOptions = {},
): {
  mode: FeedMode;
  source: FeedSource;
  window: PopularWindow | undefined;
} {
  const mode = parseFeedMode(searchParams.get("mode"));
  const source = parseFeedSource(searchParams.get("source"));
  const issues = [
    ...(mode.ok ? [] : mode.issues),
    ...(source.ok ? [] : source.issues),
  ];
  if (!mode.ok || !source.ok) throw validationError(issues);
  const resolved = resolveWindow(searchParams, mode.value, source.value, options);
  if (resolved.issues.length > 0) throw validationError(resolved.issues);
  return { mode: mode.value, source: source.value, window: resolved.window };
}

export function parseBatchQuery(
  searchParams: URLSearchParams,
  options: LegacyQueryOptions = {},
): {
  n: number;
  mode: FeedMode;
  source: FeedSource;
  window: PopularWindow | undefined;
} {
  const n = parseBatchSize(searchParams.get("n"));
  const mode = parseFeedMode(searchParams.get("mode"));
  const source = parseFeedSource(searchParams.get("source"));
  const issues = [
    ...(n.ok ? [] : n.issues),
    ...(mode.ok ? [] : mode.issues),
    ...(source.ok ? [] : source.issues),
  ];
  if (!n.ok || !mode.ok || !source.ok) throw validationError(issues);
  const resolved = resolveWindow(searchParams, mode.value, source.value, options);
  if (resolved.issues.length > 0) throw validationError(resolved.issues);
  return {
    n: n.value,
    mode: mode.value,
    source: source.value,
    window: resolved.window,
  };
}

export function parsePagesPath(rawGalleryId: string): number {
  const galleryId = parseGalleryId(rawGalleryId);
  if (!galleryId.ok) throw validationError(galleryId.issues);
  return galleryId.value;
}

/** Feed session route helpers (core slice 2). */


/** Capped JSON body reader — the server's first body parser,
 * shared with future likes/auth POST routes. Oversized bodies are
 * 413; wrong content type / malformed JSON are 422 with the usual
 * issue shape. An empty body reads as {} (all defaults). */
export async function readJsonBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<unknown> {
  const contentType = req.headers["content-type"];
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > maxBytes) {
      throw new HttpError(413, "Request body too large.");
    }
    chunks.push(buffer);
  }
  if (total === 0) return {};
  if (!contentType || !/^application\/json\b/i.test(contentType)) {
    throw validationError([
      {
        type: "content_type",
        loc: ["header", "content-type"],
        msg: "Content-Type should be application/json",
        input: contentType ?? null,
      },
    ]);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw validationError([
      {
        type: "json_invalid",
        loc: ["body"],
        msg: "Input should be valid JSON",
        input: null,
      },
    ]);
  }
}

export async function parseFeedCreateRequest(
  req: IncomingMessage,
  maxBytes: number,
): Promise<FeedCreateRequest> {
  const body = await readJsonBody(req, maxBytes);
  const parsed = parseFeedCreateBody(body);
  if (!parsed.ok) throw validationError(parsed.issues);
  return parsed.value;
}

export function parseFeedCardsRequest(
  rawFeedId: string,
  searchParams: URLSearchParams,
): { feedId: string; after: number; n: number } {
  const token = parseFeedToken(rawFeedId);
  const query = parseFeedCardsQuery(searchParams);
  const issues = [
    ...(token.ok ? [] : token.issues),
    ...(query.ok ? [] : query.issues),
  ];
  if (!token.ok || !query.ok) throw validationError(issues);
  return { feedId: token.value, after: query.value.after, n: query.value.n };
}

export function parseFeedDeleteRequest(rawFeedId: string): string {
  const token = parseFeedToken(rawFeedId);
  if (!token.ok) throw validationError(token.issues);
  return token.value;
}

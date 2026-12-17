/** Feed route validation helpers. */

import {
  parseBatchSize,
  parseFeedMode,
  parseFeedSource,
  parseGalleryId,
  type ValidationIssue,
} from "../../shared/api-validation.js";
import type { FeedMode, FeedSource } from "../../shared/api-types.js";
import { HttpError } from "../http/errors.js";

function validationError(issues: ValidationIssue[]): HttpError {
  return new HttpError(422, issues);
}

export function parseNextQuery(searchParams: URLSearchParams): {
  mode: FeedMode;
  source: FeedSource;
} {
  const mode = parseFeedMode(searchParams.get("mode"));
  const source = parseFeedSource(searchParams.get("source"));
  const issues = [
    ...(mode.ok ? [] : mode.issues),
    ...(source.ok ? [] : source.issues),
  ];
  if (!mode.ok || !source.ok) throw validationError(issues);
  return { mode: mode.value, source: source.value };
}

export function parseBatchQuery(searchParams: URLSearchParams): {
  n: number;
  mode: FeedMode;
  source: FeedSource;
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
  return { n: n.value, mode: mode.value, source: source.value };
}

export function parsePagesPath(rawGalleryId: string): number {
  const galleryId = parseGalleryId(rawGalleryId);
  if (!galleryId.ok) throw validationError(galleryId.issues);
  return galleryId.value;
}

/** Feed route validation helpers. */

import {
  parseBatchSize,
  parseFeedMode,
  parseGalleryId,
  type ValidationIssue,
} from "../../shared/api-validation.js";
import type { FeedMode } from "../../shared/api-types.js";
import { HttpError } from "../http/errors.js";

function validationError(issues: ValidationIssue[]): HttpError {
  return new HttpError(422, issues);
}

export function parseNextQuery(searchParams: URLSearchParams): FeedMode {
  const mode = parseFeedMode(searchParams.get("mode"));
  if (!mode.ok) throw validationError(mode.issues);
  return mode.value;
}

export function parseBatchQuery(searchParams: URLSearchParams): {
  n: number;
  mode: FeedMode;
} {
  const n = parseBatchSize(searchParams.get("n"));
  const mode = parseFeedMode(searchParams.get("mode"));
  const issues = [
    ...(n.ok ? [] : n.issues),
    ...(mode.ok ? [] : mode.issues),
  ];
  if (!n.ok || !mode.ok) throw validationError(issues);
  return { n: n.value, mode: mode.value };
}

export function parsePagesPath(rawGalleryId: string): number {
  const galleryId = parseGalleryId(rawGalleryId);
  if (!galleryId.ok) throw validationError(galleryId.issues);
  return galleryId.value;
}

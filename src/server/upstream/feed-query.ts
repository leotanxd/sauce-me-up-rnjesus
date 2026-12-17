/** Feed-quality query compiler: canonical filters / similarity
 * tiers -> nhentai search query strings.
 *
 * The server builds every query; the client never sends raw query
 * text. User filter text is allowlist-validated in
 * shared/api-validation (quotes/colons/operators rejected) and is
 * always emitted as a quoted namespace term here. Seed-derived tag
 * names (more-like-this) come from upstream detail payloads, so
 * they are sanitized again here before quoting.
 */

import { createHash } from "node:crypto";
import type { FeedFilters } from "../../shared/api-types.js";
import {
  canonicalFilterText,
  DEFAULT_FEED_LANGUAGE,
  FEED_LANGUAGES,
} from "../../shared/api-validation.js";
import type { GalleryDetail } from "./models.js";

/** True when filters narrow beyond the legacy english feed, i.e.
 * the catalogue index (which cannot prove tag/pages compliance)
 * must be bypassed for a per-filter search pool. Language
 * "english" alone is the legacy feed. */
export function isFiltering(filters: FeedFilters | undefined): boolean {
  if (!filters) return false;
  if (filters.includeTags?.length) return true;
  if (filters.excludeTags?.length) return true;
  if (filters.language && filters.language !== DEFAULT_FEED_LANGUAGE) {
    return true;
  }
  if (filters.minPages !== undefined || filters.maxPages !== undefined) {
    return true;
  }
  return Boolean(
    filters.brand ||
      filters.artist ||
      filters.group ||
      filters.parody ||
      filters.character,
  );
}

/** Stable hash of the canonical filter form (pool-cache key part). */
export function filterHash(filters: FeedFilters | undefined): string {
  return createHash("sha256")
    .update(JSON.stringify(filters ?? {}), "utf8")
    .digest("hex")
    .slice(0, 16);
}

/** Sanitize an upstream-derived name for a quoted query term.
 * Returns null when nothing usable remains. */
export function sanitizeQueryTerm(value: string): string | null {
  const cleaned = canonicalFilterText(
    value.replace(/["\\:()[\]{}<>]/g, " ").replace(/\p{Cc}/gu, " "),
  );
  return cleaned.length > 0 && cleaned.length <= 100 ? cleaned : null;
}

function term(namespace: string, value: string): string {
  return `${namespace}:"${value}"`;
}

function languageTerm(filters: FeedFilters | undefined): string {
  const language = filters?.language ?? DEFAULT_FEED_LANGUAGE;
  // Allowlist only — never interpolate an unvalidated language.
  const safe = (FEED_LANGUAGES as readonly string[]).includes(language)
    ? language
    : DEFAULT_FEED_LANGUAGE;
  return `language:${safe}`;
}

function overlayTerms(filters: FeedFilters | undefined): string[] {
  if (!filters) return [];
  const terms: string[] = [];
  for (const tag of filters.includeTags ?? []) terms.push(term("tag", tag));
  for (const tag of filters.excludeTags ?? []) {
    terms.push(`-${term("tag", tag)}`);
  }
  if (filters.minPages !== undefined) {
    terms.push(`pages:>=${filters.minPages}`);
  }
  if (filters.maxPages !== undefined) {
    terms.push(`pages:<=${filters.maxPages}`);
  }
  for (const field of ["artist", "group", "parody", "character"] as const) {
    const value = filters[field];
    if (value) terms.push(term(field, value));
  }
  return terms;
}

/** Compile canonical filters to an upstream search query. With no
 * filters (or language english only) this is the legacy query. */
export function compileFeedQuery(filters: FeedFilters | undefined): string {
  return [languageTerm(filters), ...overlayTerms(filters)].join(" ");
}

/** Content tags too generic to carry similarity on their own. */
const GENERIC_TAGS = new Set([
  "sole female",
  "sole male",
  "group",
  "translated",
  "english",
  "japanese",
  "chinese",
  "korean",
  "digital",
  "decensored",
  "uncensored",
  "full color",
]);

/** Tiered more-like-this queries from a seed's typed tags,
 * closest first. Tiers drain in order through the filtered-pool
 * machinery; an empty tier just advances to the next. Overlay
 * filters (exclude-tags especially) apply to every tier. Returns
 * [] when the seed carries no usable similarity signal. */
export function buildSimilarTierQueries(
  detail: GalleryDetail,
  filters: FeedFilters | undefined,
): string[] {
  const first = (type: string): string | null => {
    for (const name of detail.tagsOfType(type)) {
      const cleaned = sanitizeQueryTerm(name);
      if (cleaned) return cleaned;
    }
    return null;
  };
  const artist = first("artist");
  const group = first("group");
  const parody = first("parody");
  const character = first("character");
  const contentTags = detail
    .tagsOfType("tag")
    .map(sanitizeQueryTerm)
    .filter((tag): tag is string => tag !== null && !GENERIC_TAGS.has(tag));

  const tiers: string[][] = [];
  const pushTier = (terms: Array<string | null>) => {
    const present = terms.filter((t): t is string => t !== null);
    if (present.length > 0) tiers.push(present);
  };

  // Tier 1: same creator + same parody/character (closest works).
  if (artist && parody) pushTier([term("artist", artist), term("parody", parody)]);
  else if (artist && character) {
    pushTier([term("artist", artist), term("character", character)]);
  } else if (group && parody) {
    pushTier([term("group", group), term("parody", parody)]);
  }
  // Tier 2: parody/character + rarest-looking content tags, or
  // creator + content tags when tier 1 had no pairing.
  const anchor = parody
    ? term("parody", parody)
    : character
      ? term("character", character)
      : artist
        ? term("artist", artist)
        : group
          ? term("group", group)
          : null;
  if (anchor && contentTags.length > 0) {
    pushTier([anchor, ...contentTags.slice(0, 2).map((t) => term("tag", t))]);
  }
  // Tier 3: content tags alone; single-anchor fallback so a seed
  // with only an artist/parody still yields a similarity channel.
  if (contentTags.length >= 2) {
    pushTier(contentTags.slice(0, 3).map((t) => term("tag", t)));
  }
  if (tiers.length === 0 && anchor) pushTier([anchor]);
  if (tiers.length === 0 && contentTags.length === 1) {
    pushTier([term("tag", contentTags[0])]);
  }

  const overlay = overlayTerms(filters);
  const queries: string[] = [];
  for (const tier of tiers) {
    // Overlay terms that duplicate a tier term are harmless ANDs,
    // but dedupe keeps the pool key / query readable.
    const terms = [languageTerm(filters), ...tier, ...overlay];
    const query = [...new Set(terms)].join(" ");
    if (!queries.includes(query)) queries.push(query);
  }
  return queries;
}

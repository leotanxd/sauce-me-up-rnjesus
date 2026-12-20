import type {
  FeedFilters as FeedFiltersWire,
  FeedMode,
  FeedSource,
  PopularWindow,
} from "../../shared/api-types"

export type { FeedFiltersWire, PopularWindow }

/**
 * Feed-quality filters (slice 2/3 client UI): types, persistence,
 * and the channel-identity helpers that wire filters / popular
 * window / more-like-this into the feed machine and the API client.
 *
 * Wire types come from the shared contract (POST /api/feed
 * popularWindow?/filters?/similarTo?, echoed back as
 * appliedFilters/popularWindow/similarTo); the client-side state
 * type below keeps tag lists always-present for the panel.
 *
 * Defaults are implicit on the wire: language "english" and window
 * "week" are the server defaults (today's feed), so they are
 * omitted from request bodies and from the channel identity. That
 * keeps the default channel byte-identical to the pre-filter feed
 * (same POST body, same stored session key, legacy fallback still
 * allowed) and makes "filters active" mean exactly "the user
 * narrowed the feed beyond the default".
 */

export type FeedLanguage = "english" | "japanese" | "chinese" | "korean"

export const LANGUAGES: Array<{ id: FeedLanguage; label: string }> = [
  { id: "english", label: "English" },
  { id: "japanese", label: "Japanese" },
  { id: "chinese", label: "Chinese" },
  { id: "korean", label: "Korean" },
]

export const POPULAR_WINDOWS: Array<{
  id: PopularWindow
  label: string
  announcement: string
}> = [
  { id: "today", label: "Day", announcement: "Popular today" },
  { id: "week", label: "Week", announcement: "Popular this week" },
  { id: "month", label: "Month", announcement: "Popular this month" },
  { id: "all", label: "All time", announcement: "Popular of all time" },
]

export const DEFAULT_LANGUAGE: FeedLanguage = "english"
export const DEFAULT_POPULAR_WINDOW: PopularWindow = "week"
export const MAX_TAGS_PER_LIST = 10
const MAX_TAG_LENGTH = 64
const MAX_TEXT_LENGTH = 100
export const MIN_PAGES = 1
export const MAX_PAGES = 999

/** Client-side filter state for one source. Tag lists are always
 * present (possibly empty); scalar fields are absent when unset.
 * `language` is present for nhentai (default english) and absent
 * for video sources, which have no language filter. */
export interface FeedFilters {
  includeTags: string[]
  excludeTags: string[]
  language?: FeedLanguage
  minPages?: number
  maxPages?: number
  brand?: string
  artist?: string
  group?: string
  parody?: string
  character?: string
}

export interface SimilarTo {
  id: number
}

/** Per-source persisted state: filters plus the popular window
 * (the window is only offered for nhentai, but persisting it per
 * source keeps the record shape uniform). */
export interface SourceFilterState {
  filters: FeedFilters
  popularWindow: PopularWindow
}

export type FiltersBySource = Record<FeedSource, SourceFilterState>

export const FILTERS_STORAGE_KEY = "sauce-filters-v1"

export function defaultFilters(source: FeedSource): FeedFilters {
  return source === "nhentai"
    ? { includeTags: [], excludeTags: [], language: DEFAULT_LANGUAGE }
    : { includeTags: [], excludeTags: [] }
}

export function defaultFiltersBySource(): FiltersBySource {
  return {
    nhentai: {
      filters: defaultFilters("nhentai"),
      popularWindow: DEFAULT_POPULAR_WINDOW,
    },
    hanime: {
      filters: defaultFilters("hanime"),
      popularWindow: DEFAULT_POPULAR_WINDOW,
    },
    hentaihaven: {
      filters: defaultFilters("hentaihaven"),
      popularWindow: DEFAULT_POPULAR_WINDOW,
    },
  }
}

/** Canonical tag form: trimmed, inner whitespace collapsed,
 * lowercased, length-capped. Empty string = not a tag. */
export function normalizeTag(raw: string): string {
  return raw.trim().replace(/\s+/g, " ").toLowerCase().slice(0, MAX_TAG_LENGTH)
}

function sanitizeTags(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const tags: string[] = []
  for (const entry of value) {
    if (typeof entry !== "string") continue
    const tag = normalizeTag(entry)
    if (!tag || seen.has(tag)) continue
    seen.add(tag)
    tags.push(tag)
    if (tags.length >= MAX_TAGS_PER_LIST) break
  }
  return tags
}

function sanitizeText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const text = value.trim().replace(/\s+/g, " ").slice(0, MAX_TEXT_LENGTH)
  return text ? text : undefined
}

function sanitizePages(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined
  return Math.min(MAX_PAGES, Math.max(MIN_PAGES, Math.round(value)))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * Strict sanitizer for untrusted filter data (localStorage, server
 * echoes): unknown keys dropped, fields that do not apply to the
 * source dropped (video sources keep tag/brand only; nhentai drops
 * brand), tags normalized/deduped/capped, a tag in both lists is
 * kept only as excluded (never show what was excluded), page range
 * clamped and dropped when inverted, language validated against
 * the known set with english as the nhentai default.
 */
export function sanitizeFilters(
  value: unknown,
  source: FeedSource,
): FeedFilters {
  const record = isRecord(value) ? value : {}
  const includeTags = sanitizeTags(record.includeTags)
  const excludeTags = sanitizeTags(record.excludeTags)
  const excluded = new Set(excludeTags)
  const filters: FeedFilters = {
    includeTags: includeTags.filter((tag) => !excluded.has(tag)),
    excludeTags,
  }
  if (source !== "nhentai") {
    const brand = sanitizeText(record.brand)
    if (brand) filters.brand = brand
    return filters
  }
  filters.language = LANGUAGES.some((entry) => entry.id === record.language)
    ? (record.language as FeedLanguage)
    : DEFAULT_LANGUAGE
  const minPages = sanitizePages(record.minPages)
  const maxPages = sanitizePages(record.maxPages)
  if (minPages === undefined || maxPages === undefined || minPages <= maxPages) {
    if (minPages !== undefined) filters.minPages = minPages
    if (maxPages !== undefined) filters.maxPages = maxPages
  }
  for (const field of ["artist", "group", "parody", "character"] as const) {
    const text = sanitizeText(record[field])
    if (text) filters[field] = text
  }
  return filters
}

export function sanitizePopularWindow(value: unknown): PopularWindow {
  return POPULAR_WINDOWS.some((entry) => entry.id === value)
    ? (value as PopularWindow)
    : DEFAULT_POPULAR_WINDOW
}

export function sanitizeFiltersBySource(value: unknown): FiltersBySource {
  const record = isRecord(value) ? value : {}
  const result = defaultFiltersBySource()
  for (const source of ["nhentai", "hanime", "hentaihaven"] as const) {
    const bucket = isRecord(record[source]) ? record[source] : {}
    result[source] = {
      filters: sanitizeFilters(bucket.filters, source),
      popularWindow: sanitizePopularWindow(bucket.popularWindow),
    }
  }
  return result
}

/** Load persisted filters; corrupt/absent/blocked storage degrades
 * to defaults — the feed must never break over its own prefs. */
export function loadFilters(): FiltersBySource {
  try {
    const raw = window.localStorage.getItem(FILTERS_STORAGE_KEY)
    if (raw === null) return defaultFiltersBySource()
    return sanitizeFiltersBySource(JSON.parse(raw) as unknown)
  } catch {
    return defaultFiltersBySource()
  }
}

export function saveFilters(record: FiltersBySource): void {
  try {
    window.localStorage.setItem(FILTERS_STORAGE_KEY, JSON.stringify(record))
  } catch {
    // Non-fatal: the in-memory record covers this session.
  }
}

/**
 * How many filters narrow the feed beyond the default, for the
 * Filters pill badge. The default language does not count; a page
 * range counts once however many bounds are set.
 */
export function activeFilterCount(
  filters: FeedFilters,
  source: FeedSource,
): number {
  let count = filters.includeTags.length + filters.excludeTags.length
  if (source === "nhentai") {
    if (filters.language && filters.language !== DEFAULT_LANGUAGE) count += 1
    if (filters.minPages !== undefined || filters.maxPages !== undefined) {
      count += 1
    }
    for (const field of ["artist", "group", "parody", "character"] as const) {
      if (filters[field]) count += 1
    }
  } else if (filters.brand) {
    count += 1
  }
  return count
}

export function hasActiveFilters(
  filters: FeedFilters,
  source: FeedSource,
): boolean {
  return activeFilterCount(filters, source) > 0
}

/** The wire `filters` object, or undefined when nothing narrows
 * the feed (the default channel sends no filters key at all). */
export function toWireFilters(
  filters: FeedFilters,
  source: FeedSource,
): FeedFiltersWire | undefined {
  const clean = sanitizeFilters(filters, source)
  const wire: FeedFiltersWire = {}
  if (clean.includeTags.length > 0) wire.includeTags = clean.includeTags
  if (clean.excludeTags.length > 0) wire.excludeTags = clean.excludeTags
  if (source !== "nhentai") {
    if (clean.brand) wire.brand = clean.brand
  } else {
    if (clean.language && clean.language !== DEFAULT_LANGUAGE) {
      wire.language = clean.language
    }
    if (clean.minPages !== undefined) wire.minPages = clean.minPages
    if (clean.maxPages !== undefined) wire.maxPages = clean.maxPages
    for (const field of ["artist", "group", "parody", "character"] as const) {
      if (clean[field]) wire[field] = clean[field]
    }
  }
  return Object.keys(wire).length > 0 ? wire : undefined
}

export function filtersEqual(
  a: FeedFilters,
  b: FeedFilters,
  source: FeedSource,
): boolean {
  return (
    JSON.stringify(sanitizeFilters(a, source)) ===
    JSON.stringify(sanitizeFilters(b, source))
  )
}

/** Everything that makes one feed channel distinct from another. */
export interface ChannelIdentity {
  source: FeedSource
  mode: FeedMode
  filters: FeedFilters
  popularWindow: PopularWindow
  similarTo: SimilarTo | null
}

/**
 * The window only shapes the channel when it is actually sent:
 * popular mode on nhentai. In random mode (or on video sources, which have
 * no window UI) a stored non-default window must not split the
 * channel — it takes effect when Popular is selected.
 */
export function effectivePopularWindow(
  identity: Pick<
    ChannelIdentity,
    "source" | "mode" | "popularWindow" | "similarTo"
  >,
): PopularWindow | undefined {
  // Similarity forces its own channel server-side; a window sent
  // alongside the seed would be meaningless (and may 422).
  if (
    identity.source !== "nhentai" ||
    identity.mode !== "popular" ||
    identity.similarTo !== null
  ) {
    return undefined
  }
  return identity.popularWindow === DEFAULT_POPULAR_WINDOW
    ? undefined
    : identity.popularWindow
}

/**
 * True when the channel is narrowed beyond the default feed, so
 * the legacy /next+/batch routes (which cannot honour filters,
 * windows, or similarity) must not silently serve it.
 */
export function isNarrowedChannel(identity: ChannelIdentity): boolean {
  return (
    toWireFilters(identity.filters, identity.source) !== undefined ||
    effectivePopularWindow(identity) !== undefined ||
    identity.similarTo !== null
  )
}

/**
 * Stable identity string for a channel. The default channel keeps
 * the historic `source:mode` form (stored session keys and cache
 * identity unchanged); a narrowed channel appends its wire shape.
 */
export function channelKey(identity: ChannelIdentity): string {
  const base = `${identity.source}:${identity.mode}`
  if (!isNarrowedChannel(identity)) return base
  return `${base}:${JSON.stringify({
    filters: toWireFilters(identity.filters, identity.source),
    popularWindow: effectivePopularWindow(identity),
    similarTo: identity.similarTo ?? undefined,
  })}`
}

/** Read-only summary chips for the exhausted-with-filters state. */
export function filterSummaryChips(
  filters: FeedFilters,
  source: FeedSource,
  similarTo: SimilarTo | null,
): string[] {
  const chips: string[] = []
  if (similarTo) chips.push(`Like #${similarTo.id}`)
  for (const tag of filters.includeTags) chips.push(tag)
  for (const tag of filters.excludeTags) chips.push(`not ${tag}`)
  if (source === "nhentai") {
    if (filters.language && filters.language !== DEFAULT_LANGUAGE) {
      chips.push(
        LANGUAGES.find((entry) => entry.id === filters.language)?.label ??
          filters.language,
      )
    }
    if (filters.minPages !== undefined || filters.maxPages !== undefined) {
      chips.push(
        filters.minPages !== undefined && filters.maxPages !== undefined
          ? `${filters.minPages}–${filters.maxPages} pages`
          : filters.minPages !== undefined
            ? `${filters.minPages}+ pages`
            : `under ${(filters.maxPages ?? 0) + 1} pages`,
      )
    }
    for (const field of ["artist", "group", "parody", "character"] as const) {
      if (filters[field]) chips.push(`${field}: ${filters[field]}`)
    }
  } else if (filters.brand) {
    chips.push(`brand: ${filters.brand}`)
  }
  return chips
}

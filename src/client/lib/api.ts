import type {
  FeedCreateOut,
  FeedCreateRequest,
  FeedItem,
  FeedMode,
  FeedPageOut,
  FeedSource,
  FeedState,
  PopularWindow,
} from "../../shared/api-types"
import {
  sanitizeFilters,
  sanitizePopularWindow,
  toWireFilters,
  type FeedFiltersWire,
  type SimilarTo,
} from "./filters"
import {
  BATCH_SIZE,
  COLD_START_TIMEOUT_MS,
  FETCH_TIMEOUT_MS,
  MAX_RETRY_AFTER_MS,
  RETRYABLE_STATUSES,
  RETRY_DELAYS_MS,
  RETRY_TOTAL_BUDGET_MS,
} from "./config"

/** An API failure with its HTTP status preserved as data, so callers
 * can distinguish "not found" from "upstream down" without parsing
 * message strings. Message format is unchanged ("API 404").
 * retryAfterSeconds carries the final response's Retry-After when
 * it had a valid one (the backend's 503s do), parsed and clamped
 * exactly as the retry loop clamps it — the feed's waiting state
 * shows it and schedules its auto-retry from it. Absent when the
 * response carried no usable header. */
export class ApiError extends Error {
  readonly status: number
  readonly path: string
  readonly retryAfterSeconds?: number
  constructor(status: number, path: string, retryAfterSeconds?: number) {
    super(`API ${status}`)
    this.name = "ApiError"
    this.status = status
    this.path = path
    this.retryAfterSeconds = retryAfterSeconds
  }
}

const API_BASE = import.meta.env.VITE_API_BASE ?? "" // "" = Vite dev proxy

type QueryParams = Record<string, string | number | boolean | undefined>

let hasHadSuccess = false // the first request may be waking a sleeping host

/**
 * An AbortController that fires after `ms`, merged with an optional
 * caller signal. AbortSignal.timeout is the native one-liner, but it
 * only exists from Safari 16 / Chrome 103 / Firefox 100 and cannot be
 * merged with a caller's signal; the controller + timer works on
 * every engine and composes with the caller's abort.
 *
 * One named handler serves both the timer and the caller-signal
 * listener (abort() is idempotent), so done() can remove the EXACT
 * listener that was registered: without that, every attempt would
 * leave a listener (and its controller closure) on the caller's
 * signal for the signal's whole lifetime. done() runs from
 * apiFetch's finally on every path — success, HTTP error, network
 * error, local timeout — and is itself idempotent.
 */
function timeoutController(ms: number, outer?: AbortSignal) {
  const c = new AbortController()
  const onAbort = () => c.abort()
  const t = setTimeout(onAbort, ms)
  if (outer) {
    // An already-aborted caller signal never fires its listener, so
    // check up front: abort now rather than run until our timeout.
    if (outer.aborted) c.abort()
    else outer.addEventListener("abort", onAbort, { once: true })
  }
  return {
    signal: c.signal,
    done: () => {
      clearTimeout(t)
      outer?.removeEventListener("abort", onAbort)
    },
  }
}

/**
 * A wait that the caller's signal can cut short: on abort it clears
 * its timer, removes its listener, and rejects with an AbortError —
 * the same rejection an aborted fetch produces, so callers cannot
 * tell the two apart. (Retry sleeps sit outside apiFetch's
 * try/finally, so this rejection propagates without another retry.)
 */
function sleep(ms: number, outer?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (outer?.aborted) {
      reject(new DOMException("The operation was aborted.", "AbortError"))
      return
    }
    const onAbort = () => {
      clearTimeout(t)
      reject(new DOMException("The operation was aborted.", "AbortError"))
    }
    const t = setTimeout(() => {
      outer?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    outer?.addEventListener("abort", onAbort, { once: true })
  })
}

/**
 * A response's Retry-After as raw milliseconds (delta-seconds or
 * HTTP-date), or null when the header is absent or malformed.
 * Header access is defensive — a response without a headers
 * object (older mocks, odd proxies) yields null rather than
 * throwing. No clamping or fallback here: the two callers apply
 * their own (the retry loop clamps and falls back to its fixed
 * schedule; ApiError clamps and converts to whole seconds).
 */
function parseRetryAfterMs(res: Response): number | null {
  const raw = res.headers?.get?.("Retry-After")
  if (!raw) return null
  const value = raw.trim()
  if (/^\d+$/.test(value)) {
    return Number(value) * 1000
  }
  const parsed = Date.parse(value)
  if (Number.isNaN(parsed)) return null
  return Math.max(0, parsed - Date.now())
}

/**
 * The server-directed retry delay for a response, in ms: its
 * Retry-After header, clamped to MAX_RETRY_AFTER_MS. Absent or
 * malformed → the fallback (the fixed schedule's delay for this
 * attempt).
 */
function retryAfterMs(res: Response, fallbackMs: number): number {
  const ms = parseRetryAfterMs(res)
  return ms === null ? fallbackMs : Math.min(ms, MAX_RETRY_AFTER_MS)
}

/**
 * The Retry-After an ApiError should carry, in whole seconds
 * (rounded up — the wait must not start before the server's
 * window), clamped to the same MAX_RETRY_AFTER_MS the retry loop
 * honours. Undefined when the response had no usable header.
 */
function retryAfterSeconds(res: Response): number | undefined {
  const ms = parseRetryAfterMs(res)
  if (ms === null) return undefined
  return Math.ceil(Math.min(ms, MAX_RETRY_AFTER_MS) / 1000)
}

/**
 * One API fetch with automatic retry for transient failures: a
 * 502/503/504 response or a network error (TypeError) is retried
 * twice. The wait before a retry is the response's Retry-After when
 * it carries a valid one (the backend's 503s do), else the fixed
 * backoff (RETRY_DELAYS_MS); network errors have no response, so
 * they always use the fixed schedule. Our own timeout and caller
 * aborts are never retried — the caller has already given up. The
 * first request of the session gets the cold-start timeout (the
 * host may be waking); once anything has succeeded, the normal
 * FETCH_TIMEOUT_MS applies. Everything is bounded overall by
 * RETRY_TOTAL_BUDGET_MS: per-attempt timeouts and retry sleeps are
 * clipped to the remaining budget, and when it runs out the call
 * settles with the last attempt's outcome, exactly as if the
 * attempts had run out.
 */
interface ApiFetchOptions {
  method?: string
  body?: unknown
  /** False = single attempt (feed-session create: a 503/404 means
   * "fall back to legacy now", not "wait out Retry-After here" —
   * the legacy call applies its own retry policy). */
  retry?: boolean
}

async function apiFetch(
  path: string,
  params?: QueryParams,
  outer?: AbortSignal,
  options?: ApiFetchOptions,
): Promise<Response> {
  const qs = new URLSearchParams()
  for (const [key, value] of Object.entries(params ?? {})) {
    if (value !== undefined) qs.set(key, String(value))
  }
  const query = qs.toString()
  const url = `${API_BASE}${path}${query ? `?${query}` : ""}`

  const startedAt = performance.now()
  const remainingBudget = () => RETRY_TOTAL_BUDGET_MS - (performance.now() - startedAt)

  let lastResponse: Response | undefined
  let lastError: unknown
  for (let attempt = 0; ; attempt++) {
    if (attempt > 0 && remainingBudget() <= 0) break
    const baseTimeout = hasHadSuccess ? FETCH_TIMEOUT_MS : COLD_START_TIMEOUT_MS
    const { signal, done } = timeoutController(
      Math.min(baseTimeout, Math.max(0, remainingBudget())),
      outer,
    )
    let delay: number
    try {
      const res = await fetch(url, {
        signal,
        method: options?.method,
        headers:
          options?.body !== undefined
            ? { "Content-Type": "application/json" }
            : undefined,
        body:
          options?.body !== undefined
            ? JSON.stringify(options.body)
            : undefined,
      })
      if (res.ok) hasHadSuccess = true
      if (
        res.ok ||
        options?.retry === false ||
        !RETRYABLE_STATUSES.has(res.status) ||
        attempt >= RETRY_DELAYS_MS.length
      ) {
        return res
      }
      lastResponse = res
      lastError = undefined
      delay = retryAfterMs(res, RETRY_DELAYS_MS[attempt])
    } catch (error) {
      // Our own timeout or the caller's abort: do not retry. Network
      // errors (TypeError) get the same backoff as retryable statuses.
      if (
        signal.aborted ||
        options?.retry === false ||
        !(error instanceof TypeError) ||
        attempt >= RETRY_DELAYS_MS.length
      ) {
        throw error
      }
      lastResponse = undefined
      lastError = error
      delay = RETRY_DELAYS_MS[attempt]
    } finally {
      done()
    }
    const remaining = remainingBudget()
    if (remaining <= 0) break
    await sleep(Math.min(delay, remaining), outer)
  }
  // The overall budget ran out mid-retry: settle with the last
  // attempt's outcome — its response (whose status the caller turns
  // into an ApiError) or its network error.
  if (lastResponse !== undefined) return lastResponse
  throw lastError
}

// Demo fallback so the feed is scrollable/testable with no backend
// running — DEVELOPMENT BUILDS ONLY. In production a backend failure
// must surface as an error, never as fake placeholder content. The
// dynamic import keeps the demo data out of the production bundle.
const DEMO_ENABLED = import.meta.env.DEV

async function demoSauce() {
  const { demoSauce: next } = await import("./demo")
  return next()
}

export async function fetchNextSauce(
  mode: FeedMode = "random",
  signal?: AbortSignal,
  source: FeedSource = "nhentai",
): Promise<FeedItem> {
  try {
    const res = await apiFetch(
      "/api/sauce/next",
      source === "nhentai" ? { mode } : { mode, source },
      signal,
    )
    if (!res.ok) throw new ApiError(res.status, "/api/sauce/next", retryAfterSeconds(res))
    return (await res.json()) as FeedItem
  } catch (error) {
    // An abort is the caller cancelling, not a backend failure:
    // never let the demo fallback turn it into a sauce.
    if (error instanceof DOMException && error.name === "AbortError") throw error
    if (DEMO_ENABLED) return demoSauce()
    throw error
  }
}

/** All page image URLs for one gallery, in order (for arrow-key browsing). */
export async function fetchSaucePages(id: number, signal?: AbortSignal): Promise<string[]> {
  const path = `/api/sauce/${id}/pages`
  const res = await apiFetch(path, undefined, signal)
  if (!res.ok) throw new ApiError(res.status, path, retryAfterSeconds(res))
  const data = (await res.json()) as { images: string[] }
  return data.images
}

export async function fetchSauceBatch(
  n = BATCH_SIZE,
  mode: FeedMode = "random",
  signal?: AbortSignal,
  source: FeedSource = "nhentai",
): Promise<FeedItem[]> {
  try {
    const res = await apiFetch(
      "/api/sauce/batch",
      source === "nhentai" ? { n, mode } : { n, mode, source },
      signal,
    )
    if (!res.ok) throw new ApiError(res.status, "/api/sauce/batch", retryAfterSeconds(res))
    const data = (await res.json()) as { items: FeedItem[] }
    return data.items
  } catch (error) {
    // Same abort guard as fetchNextSauce: a cancelled batch is
    // not demo content either.
    if (error instanceof DOMException && error.name === "AbortError") throw error
    if (DEMO_ENABLED) {
      const { demoSauce: next } = await import("./demo")
      return Array.from({ length: n }, () => next())
    }
    throw error
  }
}

// ---- Feed sessions -------------------------------------------------
//
// One server-side queue per (source, mode) channel
// (research-core-feed-sessions §4-5): POST /api/feed creates a
// session seeded with the client's seen IDs and returns the first
// page; GET /api/feed/:id/cards pages it idempotently by cursor.
// The feedId + cursor persist per channel in sessionStorage
// (survives reload, dies with the tab, isolates tabs).
//
// Recovery rules, per contract:
// - 410 feed_session_expired on a page read (server sleep/restart,
//   TTL, eviction): recreate ONCE, seeded with seen + current item
//   IDs; the caller keeps its items/position and appends the new
//   session's cards. A second failure surfaces as a normal error.
// - POST 503/404 (kill switch, or an old server with no session
//   routes): fall back to the legacy /next + /batch routes for the
//   rest of this page load.
// - A network failure on create falls back for that call only
//   (the legacy call retries with its own policy; the next refill
//   may find sessions working again). Aborts never fall back.

/** Server echoes of the narrowed-channel fields actually applied
 * (present only when the create request carried them). */
export interface FeedEchoes {
  appliedFilters?: FeedFiltersWire
  popularWindow?: PopularWindow
  similarTo?: SimilarTo
}

export type FeedFirstResult = FeedEchoes &
  (
    | { kind: "item"; item: FeedItem }
    | { kind: "waiting"; seconds: number }
    | { kind: "exhausted" }
  )

export interface FeedBatchResult extends FeedEchoes {
  items: FeedItem[]
  state: FeedState
  retryAfterSeconds?: number
}

export interface FeedFetchArgs {
  source: FeedSource
  mode: FeedMode
  /** Seen + current IDs, for seeding a (re)created session. */
  excludeIds: number[]
  signal?: AbortSignal
  /** Narrowed-channel fields (feed quality); absent on the
   * default channel. When any is present the legacy routes must
   * not serve the request — see FeedFiltersUnavailable. */
  filters?: FeedFiltersWire
  popularWindow?: PopularWindow
  similarTo?: SimilarTo
}

/**
 * A narrowed channel (filters / popular window / more-like-this)
 * cannot be served: feed sessions are unavailable and the legacy
 * /next+/batch routes cannot honour the narrowing, so serving
 * them would silently lie to the UI. Surfaced as an explicit
 * error instead of an unfiltered fallback.
 */
export class FeedFiltersUnavailable extends Error {
  constructor() {
    super(
      "Filtered feed is unavailable right now. Clear filters or try again.",
    )
    this.name = "FeedFiltersUnavailable"
  }
}

function isNarrowed(args: FeedFetchArgs): boolean {
  return (
    (args.filters !== undefined && Object.keys(args.filters).length > 0) ||
    args.popularWindow !== undefined ||
    args.similarTo !== undefined
  )
}

const FEED_SESSION_KEY_PREFIX = "sauce-feed-session:"
const DEFAULT_FEED_WAIT_SECONDS = 3

/** Kill switch / old server seen this page load: legacy only. */
let feedSessionsDisabled = false

/** Test hook: forget the page-load legacy fallback. */
export function resetFeedSessionsForTests(): void {
  feedSessionsDisabled = false
}

interface StoredFeedSession {
  feedId: string
  nextCursor: number
}

/**
 * Stored-session key per channel identity. The default channel
 * keeps the historic `source:mode` key; a narrowed channel gets
 * its wire shape appended, so filtered and unfiltered sessions
 * never page each other's queues.
 */
function sessionKey(args: FeedFetchArgs): string {
  const base = `${FEED_SESSION_KEY_PREFIX}${args.source}:${args.mode}`
  if (!isNarrowed(args)) return base
  return `${base}:${JSON.stringify({
    filters: args.filters,
    popularWindow: args.popularWindow,
    similarTo: args.similarTo,
  })}`
}

function loadStoredSession(
  args: FeedFetchArgs,
): StoredFeedSession | null {
  try {
    const raw = window.sessionStorage.getItem(sessionKey(args))
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<StoredFeedSession>
    if (
      typeof parsed.feedId !== "string" ||
      parsed.feedId.length === 0 ||
      parsed.feedId.length > 200 ||
      typeof parsed.nextCursor !== "number" ||
      !Number.isInteger(parsed.nextCursor) ||
      parsed.nextCursor < 0
    ) {
      return null
    }
    return { feedId: parsed.feedId, nextCursor: parsed.nextCursor }
  } catch {
    return null
  }
}

function storeSession(
  args: FeedFetchArgs,
  session: StoredFeedSession,
): void {
  try {
    window.sessionStorage.setItem(
      sessionKey(args),
      JSON.stringify(session),
    )
  } catch {
    // Non-fatal: the session still works for this page load via
    // the next create; only reload-resume is lost.
  }
}

function clearStoredSession(args: FeedFetchArgs): void {
  try {
    window.sessionStorage.removeItem(sessionKey(args))
  } catch {
    // Non-fatal, as above.
  }
}

/** Internal signal: sessions unavailable, use legacy routes. */
class FeedSessionsUnavailable extends Error {}
/** Internal signal: stored session expired; recreate once. */
class FeedSessionExpired extends Error {}

function isAbort(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { name?: unknown }).name === "AbortError"
  )
}

async function readJsonSafe(res: Response): Promise<unknown> {
  try {
    return await res.json()
  } catch {
    return null
  }
}

/** Validate a create/page payload into items + state, or throw. */
function parseFeedPage(
  data: unknown,
  path: string,
  source: FeedSource,
): {
  items: FeedItem[]
  nextCursor: number
  state: FeedState
  retryAfterSeconds?: number
} & FeedEchoes {
  const page = data as Partial<FeedPageOut> | null
  if (
    !page ||
    !Array.isArray(page.cards) ||
    typeof page.nextCursor !== "number" ||
    (page.state !== "ready" &&
      page.state !== "waiting" &&
      page.state !== "exhausted")
  ) {
    throw new ApiError(502, path)
  }
  const items: FeedItem[] = []
  for (const card of page.cards) {
    const item = (card as { item?: FeedItem })?.item
    if (item && typeof item.id === "number") items.push(item)
  }
  const echoes = data as Partial<FeedCreateOut>
  const result: ReturnType<typeof parseFeedPage> = {
    items,
    nextCursor: page.nextCursor,
    state: page.state,
    retryAfterSeconds:
      typeof page.retryAfterSeconds === "number"
        ? page.retryAfterSeconds
        : undefined,
  }
  if (echoes.appliedFilters !== undefined) {
    result.appliedFilters = toWireFilters(
      sanitizeFilters(echoes.appliedFilters, source),
      source,
    )
  }
  if (echoes.popularWindow !== undefined) {
    result.popularWindow = sanitizePopularWindow(echoes.popularWindow)
  }
  if (
    echoes.similarTo &&
    Number.isInteger(echoes.similarTo.id) &&
    echoes.similarTo.id > 0
  ) {
    result.similarTo = { id: echoes.similarTo.id }
  }
  return result
}

async function createFeedSession(
  args: FeedFetchArgs,
  n: number,
): Promise<FeedBatchResult> {
  let res: Response
  try {
    const body: FeedCreateRequest = {
      source: args.source,
      mode: args.mode,
      n,
      excludeIds: args.excludeIds,
    }
    if (args.filters && Object.keys(args.filters).length > 0) {
      body.filters = args.filters
    }
    if (args.popularWindow) body.popularWindow = args.popularWindow
    if (args.similarTo) body.similarTo = args.similarTo
    res = await apiFetch("/api/feed", undefined, args.signal, {
      method: "POST",
      body,
      retry: false,
    })
  } catch (error) {
    if (isAbort(error)) throw error
    if (error instanceof TypeError) {
      // Network failure on create: legacy for this call (its own
      // retries/demo fallback apply); sessions stay enabled. A
      // narrowed channel has no honest legacy route: explicit
      // error instead of unfiltered results.
      if (isNarrowed(args)) throw new FeedFiltersUnavailable()
      throw new FeedSessionsUnavailable()
    }
    throw error
  }
  if (res.status === 503 || res.status === 404) {
    feedSessionsDisabled = true
    if (isNarrowed(args)) throw new FeedFiltersUnavailable()
    throw new FeedSessionsUnavailable()
  }
  if (!res.ok) {
    throw new ApiError(res.status, "/api/feed", retryAfterSeconds(res))
  }
  const data = (await readJsonSafe(res)) as Partial<FeedCreateOut> | null
  const page = parseFeedPage(data, "/api/feed", args.source)
  if (typeof data?.feedId !== "string" || data.feedId.length === 0) {
    throw new ApiError(502, "/api/feed")
  }
  if (page.state === "exhausted") {
    // Retry must create a fresh session, not re-page a drained one.
    clearStoredSession(args)
  } else {
    storeSession(args, {
      feedId: data.feedId,
      nextCursor: page.nextCursor,
    })
  }
  return {
    items: page.items,
    state: page.state,
    retryAfterSeconds: page.retryAfterSeconds,
    appliedFilters: page.appliedFilters,
    popularWindow: page.popularWindow,
    similarTo: page.similarTo,
  }
}

async function pageFeedSession(
  args: FeedFetchArgs,
  session: StoredFeedSession,
  n: number,
): Promise<FeedBatchResult> {
  const path = `/api/feed/${encodeURIComponent(session.feedId)}/cards`
  // after = last seq the client holds = nextCursor - 1.
  const res = await apiFetch(
    path,
    { after: session.nextCursor - 1, n },
    args.signal,
  )
  if (res.status === 410) {
    const body = (await readJsonSafe(res)) as { code?: unknown } | null
    if (body && body.code !== undefined && body.code !== "feed_session_expired") {
      throw new ApiError(410, path)
    }
    clearStoredSession(args)
    throw new FeedSessionExpired()
  }
  if (!res.ok) throw new ApiError(res.status, path, retryAfterSeconds(res))
  const page = parseFeedPage(await readJsonSafe(res), path, args.source)
  if (page.state === "exhausted") {
    clearStoredSession(args)
  } else {
    storeSession(args, {
      feedId: session.feedId,
      nextCursor: page.nextCursor,
    })
  }
  return {
    items: page.items,
    state: page.state,
    retryAfterSeconds: page.retryAfterSeconds,
    appliedFilters: page.appliedFilters,
    popularWindow: page.popularWindow,
    similarTo: page.similarTo,
  }
}

/**
 * One session page of `n` cards for the channel: page the stored
 * session when there is one, create otherwise, recreate once on
 * 410. Throws FeedSessionsUnavailable when the caller should use
 * the legacy routes instead.
 */
async function fetchFeedPage(
  args: FeedFetchArgs,
  n: number,
): Promise<FeedBatchResult> {
  if (feedSessionsDisabled) {
    if (isNarrowed(args)) throw new FeedFiltersUnavailable()
    throw new FeedSessionsUnavailable()
  }
  const stored = loadStoredSession(args)
  if (!stored) return createFeedSession(args, n)
  try {
    return await pageFeedSession(args, stored, n)
  } catch (error) {
    if (!(error instanceof FeedSessionExpired)) throw error
    // Recreate once, seeded with seen + current IDs (excludeIds);
    // items/position stay with the caller. If the recreate itself
    // hits the kill switch, FeedSessionsUnavailable propagates to
    // the legacy fallback; any other failure is a normal error —
    // no recreate loop.
    return createFeedSession(args, n)
  }
}

/**
 * The first card of a feed: a session page of 1 (first paint never
 * waits for a whole buffer fill), or the legacy /next single when
 * sessions are unavailable. An empty waiting/exhausted page maps
 * to the matching result kind instead of throwing.
 */
export async function fetchFeedFirst(
  args: FeedFetchArgs,
): Promise<FeedFirstResult> {
  try {
    const page = await fetchFeedPage(args, 1)
    const echoes: FeedEchoes = {
      appliedFilters: page.appliedFilters,
      popularWindow: page.popularWindow,
      similarTo: page.similarTo,
    }
    if (page.items.length > 0) {
      return { kind: "item", item: page.items[0], ...echoes }
    }
    if (page.state === "exhausted") return { kind: "exhausted", ...echoes }
    return {
      kind: "waiting",
      seconds: page.retryAfterSeconds ?? DEFAULT_FEED_WAIT_SECONDS,
      ...echoes,
    }
  } catch (error) {
    if (error instanceof FeedSessionsUnavailable) {
      const item = await fetchNextSauce(args.mode, args.signal, args.source)
      return { kind: "item", item }
    }
    throw error
  }
}

/**
 * A refill page of `n` cards, or the legacy /batch when sessions
 * are unavailable. Waiting/exhausted ride in the result state —
 * partial cards still append before the terminal hold applies.
 */
export async function fetchFeedBatch(
  args: FeedFetchArgs & { n: number },
): Promise<FeedBatchResult> {
  try {
    return await fetchFeedPage(args, args.n)
  } catch (error) {
    if (error instanceof FeedSessionsUnavailable) {
      const items = await fetchSauceBatch(
        args.n,
        args.mode,
        args.signal,
        args.source,
      )
      return { items, state: "ready" }
    }
    throw error
  }
}

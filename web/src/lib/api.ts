import type { FeedMode, Sauce } from "../types"
import {
  BATCH_SIZE,
  COLD_START_TIMEOUT_MS,
  FETCH_TIMEOUT_MS,
  RETRYABLE_STATUSES,
  RETRY_DELAYS_MS,
} from "./config"

/** An API failure with its HTTP status preserved as data, so callers
 * can distinguish "not found" from "upstream down" without parsing
 * message strings. Message format is unchanged ("API 404"). */
export class ApiError extends Error {
  readonly status: number
  readonly path: string
  constructor(status: number, path: string) {
    super(`API ${status}`)
    this.name = "ApiError"
    this.status = status
    this.path = path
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
 */
function timeoutController(ms: number, outer?: AbortSignal) {
  const c = new AbortController()
  const t = setTimeout(() => c.abort(), ms)
  outer?.addEventListener("abort", () => c.abort(), { once: true })
  return { signal: c.signal, done: () => clearTimeout(t) }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

/**
 * One API fetch with automatic retry for transient failures: a
 * 502/503/504 response or a network error (TypeError) is retried
 * twice with backoff (RETRY_DELAYS_MS). Our own timeout and caller
 * aborts are never retried — the caller has already given up. The
 * first request of the session gets the cold-start timeout (the
 * host may be waking); once anything has succeeded, the normal
 * FETCH_TIMEOUT_MS applies.
 */
async function apiFetch(
  path: string,
  params?: QueryParams,
  outer?: AbortSignal,
): Promise<Response> {
  const qs = new URLSearchParams()
  for (const [key, value] of Object.entries(params ?? {})) {
    if (value !== undefined) qs.set(key, String(value))
  }
  const query = qs.toString()
  const url = `${API_BASE}${path}${query ? `?${query}` : ""}`

  for (let attempt = 0; ; attempt++) {
    const { signal, done } = timeoutController(
      hasHadSuccess ? FETCH_TIMEOUT_MS : COLD_START_TIMEOUT_MS,
      outer,
    )
    try {
      const res = await fetch(url, { signal })
      if (res.ok) hasHadSuccess = true
      if (res.ok || !RETRYABLE_STATUSES.has(res.status) || attempt >= RETRY_DELAYS_MS.length) {
        return res
      }
    } catch (error) {
      // Our own timeout or the caller's abort: do not retry. Network
      // errors (TypeError) get the same backoff as retryable statuses.
      if (signal.aborted || !(error instanceof TypeError) || attempt >= RETRY_DELAYS_MS.length) {
        throw error
      }
    } finally {
      done()
    }
    await sleep(RETRY_DELAYS_MS[attempt])
  }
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
): Promise<Sauce> {
  try {
    const res = await apiFetch("/api/sauce/next", { mode }, signal)
    if (!res.ok) throw new ApiError(res.status, "/api/sauce/next")
    return (await res.json()) as Sauce
  } catch (error) {
    if (DEMO_ENABLED) return demoSauce()
    throw error
  }
}

/** All page image URLs for one gallery, in order (for arrow-key browsing). */
export async function fetchSaucePages(id: number, signal?: AbortSignal): Promise<string[]> {
  const path = `/api/sauce/${id}/pages`
  const res = await apiFetch(path, undefined, signal)
  if (!res.ok) throw new ApiError(res.status, path)
  const data = (await res.json()) as { images: string[] }
  return data.images
}

export async function fetchSauceBatch(
  n = BATCH_SIZE,
  mode: FeedMode = "random",
  signal?: AbortSignal,
): Promise<Sauce[]> {
  try {
    const res = await apiFetch("/api/sauce/batch", { n, mode }, signal)
    if (!res.ok) throw new ApiError(res.status, "/api/sauce/batch")
    const data = (await res.json()) as { items: Sauce[] }
    return data.items
  } catch (error) {
    if (DEMO_ENABLED) {
      const { demoSauce: next } = await import("./demo")
      return Array.from({ length: n }, () => next())
    }
    throw error
  }
}

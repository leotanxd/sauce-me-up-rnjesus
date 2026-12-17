/** Frontend tunables. */
import { DEFAULT_BATCH_SIZE } from "../../shared/constants";

/** Sauces per batch fetch; shared with the server default. */
export const BATCH_SIZE = DEFAULT_BATCH_SIZE

/** Attempts per one-ahead prefetch cycle (useSauceFeed): how many
 * /next singles a cycle may spend while every result comes back
 * already-seen before it declares the feed exhausted. Each attempt
 * costs one detail call against the shared upstream budget, and
 * the server's own no-repeat window already makes a collision
 * uncommon — three in a row is a strong exhaustion signal. (Not
 * BATCH_SIZE: that counts sauces per /batch call, this counts
 * singles per cycle — different meanings, different values.) */
export const PREFETCH_ATTEMPTS = 3

/** Unused cards kept ahead of the active one (TikTok-fast scroll,
 * plan-tiktok-fast-scroll Slice A). The feed refills the shortfall
 * in ONE /batch call whenever the buffer drops below this, so a
 * fast swipe lands on an already-appended, thumb-decoded card
 * instead of racing a cold fetch. 4 covers ~2 fast swipes plus
 * refill latency, matches the batch default (5) and the server
 * pick semaphore (4), and bounds waste: at most 4 sauces are
 * reserved/marked seen unseen on tab close or mode switch. The
 * sustained rate is still capped by the server token bucket
 * (15/min, burst 5) — the buffer spends that budget earlier, not
 * more of it. Named so Leo can tune it after trying testing. */
export const BUFFER_TARGET = 4

/** Velocity-adaptive buffer tiers (lib/velocity.ts): the target
 * starts at BUFFER_TARGET (normal) and moves between these as the
 * scroll velocity changes — calm while reading, deep while
 * flinging. Fling 8 stays inside the server batch cap (10), so a
 * refill is still one call. Named so Leo can tune after testing. */
export const BUFFER_TARGET_CALM = 2
export const BUFFER_TARGET_FAST = 6
export const BUFFER_TARGET_FLING = 8

/** Cards retained behind the active one (Slice D). Older items are
 * trimmed with scrollTop compensation so placeholder DOM and list
 * reconciliation stay bounded in marathon sessions. */
export const HISTORY_KEEP = 50

/** Per-fetch abort timeout (ms) for every request after the first.
 * The timeout stack is ordered so a normal request always resolves —
 * or returns its own error — before the client gives up on it:
 * backend pick budget 20s (pick_budget_seconds, caps /next and
 * /pages) < batch budget 25s (batch_budget_seconds, caps /batch) <
 * this 35s. In practice pooled picks answer in a few seconds; the
 * budgets only bound a pathological upstream. The FIRST request of
 * a session is the exception — it may be waking a sleeping host, so
 * it uses COLD_START_TIMEOUT_MS instead (see api.ts). */
export const FETCH_TIMEOUT_MS = 35_000

/** Statuses worth retrying automatically (transient server/proxy
 * failures). 429 is deliberately absent: it means "slow down", and
 * the backend's own rate signals must not be retried into. */
export const RETRYABLE_STATUSES = new Set([502, 503, 504])
/** Delays before each automatic retry (ms). Two retries. */
export const RETRY_DELAYS_MS = [1000, 3000]
/** First request of a page load may hit a sleeping free-tier host (30-60s wake). */
export const COLD_START_TIMEOUT_MS = 75_000
/** Longest server-directed retry wait (ms) the client will honour.
 * A retryable response's Retry-After (the backend's 503s carry one:
 * 3s for batch saturation, up to 300s for an upstream cooldown) is
 * clamped to this before use. Leo's deliberate choice (2026-11-29):
 * 60s, NOT the backend's 300s maximum cooldown — retry sooner and
 * accept that a retry may land inside a still-running cooldown and
 * draw another 503, rather than park the feed's loading state for
 * up to five minutes. The common server values (3s, 30s, 60s) are
 * honoured in full; only the extreme tail is cut. */
export const MAX_RETRY_AFTER_MS = 60_000
/** Overall wall-clock budget (ms) for one apiFetch call, retries
 * included. Derived, not a fourth magic number: one cold-start
 * attempt + one normal attempt + one maximum server-directed wait
 * (75s + 35s + 60s = 170s). Beyond that, the user's own Retry is
 * the next attempt. Per-attempt timeouts and retry sleeps are both
 * clipped to what is left of this budget. */
export const RETRY_TOTAL_BUDGET_MS =
  COLD_START_TIMEOUT_MS + FETCH_TIMEOUT_MS + MAX_RETRY_AFTER_MS

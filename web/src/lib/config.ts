/** Frontend tunables — the one home for values that mirror backend settings. */

/** Sauces per fetch. The backend's /api/sauce/batch default
 * (api/sauce_me_up/routes/sauce.py, Query(default=3)) mirrors this value —
 * the two are the same setting in two languages; keep them in step. */
export const BATCH_SIZE = 3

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

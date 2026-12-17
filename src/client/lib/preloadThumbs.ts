import { waitForImage } from "./waitForImage"

/**
 * Thumbnail preload+decode ahead of the swipe (TikTok-fast scroll
 * Slice B): buffered cards' thumbnails are loaded and decoded
 * before the user reaches them, so the incoming card's first
 * paint during the snap animation is a cache hit, not network +
 * decode + blur raster. Thumbnails only — full images keep the
 * 700 ms dwell rule in SauceCard (fast scrolling stays cheap).
 *
 * Deduped by URL for the session, concurrency-capped so a refill
 * burst never saturates the connection pool the active card's
 * image needs, and skipped entirely under Data Saver.
 */

const MAX_CONCURRENT = 3
const queued = new Set<string>()
const done = new Set<string>()
let inFlight = 0
const waiters: Array<() => void> = []

function saveData(): boolean {
  const connection = (
    navigator as Navigator & { connection?: { saveData?: boolean } }
  ).connection
  return connection?.saveData === true
}

async function run(url: string): Promise<void> {
  if (inFlight >= MAX_CONCURRENT) {
    await new Promise<void>((resolve) => waiters.push(resolve))
  }
  inFlight += 1
  try {
    await waitForImage(url)
  } finally {
    inFlight -= 1
    queued.delete(url)
    done.add(url)
    waiters.shift()?.()
  }
}

/** Queue thumbnail URLs for preload+decode. Fire-and-forget. */
export function preloadThumbs(urls: Array<string | null | undefined>): void {
  if (typeof window === "undefined" || saveData()) return
  for (const url of urls) {
    if (!url || done.has(url) || queued.has(url)) continue
    queued.add(url)
    void run(url)
  }
}

/** Test hook: forget dedupe/concurrency state. */
export function resetPreloadThumbsForTests(): void {
  queued.clear()
  done.clear()
  waiters.length = 0
  inFlight = 0
}

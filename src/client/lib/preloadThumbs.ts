import { waitForImage } from "./waitForImage"

/**
 * Thumbnail decode-ahead of the swipe: buffered cards' blurred
 * images (the tiny blurUrl variant when the server mints one, else
 * the thumbnail) are loaded and decoded before the user reaches
 * them, so the incoming card's first paint during the snap
 * animation is a cache hit, not network + decode + blur raster.
 * Full images keep the 700 ms dwell rule in SauceCard (fast
 * scrolling stays cheap).
 *
 * Scheduling (research-core-client-state §5): URLs arrive ordered
 * by distance from the active card and form a priority queue —
 * +1/+2 jump ahead of the far tail. The near tail (distance <= 4,
 * today's range) decodes immediately; the far tail a fling target
 * adds (+5..+8) waits for an idle callback so its decode burst
 * never competes with snap animation frames. The queue is
 * generation-scoped: a mode/source switch (new gen) flushes queued
 * entries from the old feed, and within a generation the latest
 * call's URL set is the desired set — queued entries that fall out
 * of it (velocity dropped, card reached) are dropped instead of
 * decoded. Deduped by URL for the session, concurrency-capped so a
 * refill burst never saturates the connection pool the active
 * card's image needs, and skipped entirely under Data Saver.
 */

const MAX_CONCURRENT = 3
const IMMEDIATE_DISTANCE = 4
const IDLE_FALLBACK_MS = 200

interface QueueEntry {
  url: string
  /** Distance from the active card (1 = next card); lower first. */
  priority: number
  gen: number | null
  /** Far-tail entry still waiting for its idle slot. */
  idlePending: boolean
  seq: number
}

const done = new Set<string>()
const inFlightUrls = new Set<string>()
let queue: QueueEntry[] = []
let inFlight = 0
let currentGen: number | null = null
let nextSeq = 0
let idleEpoch = 0
let idleScheduledEpoch: number | null = null

function saveData(): boolean {
  const connection = (
    navigator as Navigator & { connection?: { saveData?: boolean } }
  ).connection
  return connection?.saveData === true
}

function scheduleIdle(): void {
  if (idleScheduledEpoch === idleEpoch) return
  const epoch = idleEpoch
  idleScheduledEpoch = epoch
  const release = () => {
    if (idleScheduledEpoch === epoch) idleScheduledEpoch = null
    // A callback armed before a generation flush must not release
    // the new feed's far tail early.
    if (epoch !== idleEpoch) return
    for (const entry of queue) entry.idlePending = false
    pump()
  }
  const ric = (
    window as Window & {
      requestIdleCallback?: (
        cb: () => void,
        opts?: { timeout: number },
      ) => void
    }
  ).requestIdleCallback
  if (typeof ric === "function") {
    ric(release, { timeout: IDLE_FALLBACK_MS })
  } else {
    window.setTimeout(release, IDLE_FALLBACK_MS)
  }
}

function pump(): void {
  while (inFlight < MAX_CONCURRENT) {
    // Highest-priority eligible entry; idle-pending far tail and
    // stale generations never start.
    let best = -1
    for (let i = 0; i < queue.length; i++) {
      const entry = queue[i]
      if (entry.idlePending) continue
      if (entry.gen !== null && currentGen !== null && entry.gen < currentGen) {
        continue
      }
      if (
        best === -1 ||
        entry.priority < queue[best].priority ||
        (entry.priority === queue[best].priority && entry.seq < queue[best].seq)
      ) {
        best = i
      }
    }
    if (best === -1) {
      if (queue.some((e) => e.idlePending)) scheduleIdle()
      return
    }
    const [entry] = queue.splice(best, 1)
    inFlight += 1
    inFlightUrls.add(entry.url)
    void waitForImage(entry.url).finally(() => {
      inFlight -= 1
      inFlightUrls.delete(entry.url)
      done.add(entry.url)
      pump()
    })
  }
}

/**
 * Queue image URLs for preload+decode, ordered nearest-first.
 * `gen` scopes the queue to a feed generation (mode/source
 * switch): older generations' queued entries are flushed, and
 * within the generation only the latest call's set stays queued.
 * Fire-and-forget.
 */
export function preloadThumbs(
  urls: Array<string | null | undefined>,
  gen?: number,
): void {
  if (typeof window === "undefined" || saveData()) return
  if (gen !== undefined) {
    if (currentGen !== null && gen < currentGen) return // stale call
    if (currentGen === null || gen > currentGen) {
      // New feed generation: the old feed's queued decodes must
      // not eat the new feed's slots. In-flight ones finish (they
      // are cache warming for content URLs either way).
      queue = queue.filter((e) => e.gen === gen)
      currentGen = gen
      idleEpoch += 1
    }
    // Latest desired set wins within the generation.
    const desired = new Set(urls.filter((u): u is string => Boolean(u)))
    queue = queue.filter((e) => e.gen !== gen || desired.has(e.url))
  }
  urls.forEach((url, index) => {
    if (!url || done.has(url) || inFlightUrls.has(url)) return
    const priority = index + 1
    const existing = queue.find((e) => e.url === url)
    if (existing) {
      // Re-queued nearer than before: promote it (and out of the
      // idle tail if it is near now).
      if (priority < existing.priority) existing.priority = priority
      if (priority <= IMMEDIATE_DISTANCE) existing.idlePending = false
      if (gen !== undefined) existing.gen = gen
      return
    }
    queue.push({
      url,
      priority,
      gen: gen ?? currentGen,
      idlePending: priority > IMMEDIATE_DISTANCE,
      seq: nextSeq++,
    })
  })
  pump()
}

/** Test hook: forget dedupe/concurrency/queue state. */
export function resetPreloadThumbsForTests(): void {
  queue = []
  done.clear()
  inFlightUrls.clear()
  inFlight = 0
  currentGen = null
  nextSeq = 0
  idleEpoch += 1
  idleScheduledEpoch = null
}

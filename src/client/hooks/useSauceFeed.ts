import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import type { FeedItem, FeedMode, FeedSource } from "../../shared/api-types"
import { BUFFER_TARGET, HISTORY_KEEP, PREFETCH_ATTEMPTS } from "../lib/config"
import { ApiError, fetchNextSauce, fetchSauceBatch } from "../lib/api"
import { shouldIgnoreArrowKeys } from "../lib/keyboard"
import { loadSeen, scheduleSaveSeen, type SeenLists } from "../lib/seenSauce"
import { loadSource, saveSource } from "../lib/source"

/**
 * The feed state machine: deep-buffer prefetching (TikTok-fast
 * scroll), Random | Popular mode switching, and ↑/↓ keyboard
 * navigation. SauceFeed.tsx is left as pure layout over this state.
 *
 * The buffer rule is the whole machine: the feed keeps
 * BUFFER_TARGET unused cards ahead of the active one, plus at
 * most one fetch cycle in flight. Whenever the buffer drops
 * below target — on mount, on an append, on the active index
 * moving — one cycle runs. The FIRST card of a feed comes from a
 * /next single (it must not wait for a whole batch); refills
 * fetch the shortfall in ONE /batch call and append every unique
 * item atomically, persisting seen once, so a later failure can
 * never take appended cards back. Duplicates (already-seen, or
 * repeated within a batch) are filtered; a cycle may spend up to
 * PREFETCH_ATTEMPTS batch calls topping up, and a cycle that
 * appends nothing at all settles exhausted. The other terminal
 * states are failure and a 503 wait (the server's Retry-After
 * becomes a timed auto-retry instead of an error). Terminal
 * states hold until retry() or a mode switch clears them.
 *
 * The seen set is backed by the persisted per-mode lists in
 * lib/seenSauce (localStorage): a refresh — or a server restart,
 * which wipes the server's own no-repeat window — no longer makes
 * already-served sauces count as new again.
 *
 * Mode switches are guarded by a generation counter AND an abort:
 * a cycle in flight when the mode changes is cancelled through
 * its AbortController, and even a late resolution is discarded by
 * the generation check instead of mixing the two modes' sauces
 * into one feed. A client abort does not cancel the server-side
 * pick — it completes and its reservation stands in the server's
 * no-repeat window; only the client-side result is dropped.
 * SauceFeed starts the incoming mode's first fetch during its
 * 170 ms fade-out (prefetchMode), so the fetch overlaps the fade
 * instead of starting after it; switchMode consumes that promise
 * as the new feed's first single.
 */

type TerminalState = "exhausted" | "failed" | "waiting" | null

function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { name?: unknown }).name === "AbortError"
  )
}

export function useSauceFeed() {
  const [items, setItems] = useState<FeedItem[]>([])
  const [blurred, setBlurred] = useState(true) // global toggle, on by default
  const [dimmed, setDimmed] = useState(false) // dim mode: hide all chrome
  const [popular, setPopular] = useState(false) // feed mode: random vs popular
  const [source, setSource] = useState<FeedSource>(() => loadSource())
  const [error, setError] = useState<string | null>(null)
  const [loadingMore, setLoadingMore] = useState(false) // a fetch cycle is in flight
  const [waitSeconds, setWaitSeconds] = useState<number | null>(null) // 503 wait: the auto-retry delay
  const [activeIndex, setActiveIndex] = useState(0) // card in the viewport
  // The current fetch cycle, identified by a token so a stale cycle
  // settling late can never clear its replacement's state. A cycle
  // whose signal is already aborted (StrictMode's simulated unmount,
  // a mode switch) is replaceable: ensurePrefetch starts a fresh
  // cycle instead of waiting forever for the aborted one to settle.
  const cycleRef = useRef<{
    id: number
    gen: number
    controller: AbortController
  } | null>(null)
  const cycleIdRef = useRef(0)
  const mountedRef = useRef(false)
  const terminalRef = useRef<TerminalState>(null)
  const waitTimerRef = useRef<number | undefined>(undefined)
  // Ref mirrors of items/activeIndex: the buffer rule is evaluated
  // from callbacks (retry, mode switch, the wait timer) whose
  // closures may predate the latest render, so — like popularRef —
  // the rule reads refs, never state.
  const itemsRef = useRef<FeedItem[]>([])
  const activeIndexRef = useRef(0)
  // Persisted per-mode seen lists, loaded lazily on first render;
  // seenRef starts as the initial mode's (random's) list, so IDs
  // served in earlier sessions already count as seen.
  const seenListsRef = useRef<SeenLists | null>(null)
  if (seenListsRef.current === null) seenListsRef.current = loadSeen()
  const sourceRef = useRef<FeedSource>(source)
  const seenRef = useRef<Set<number>>(
    new Set(seenListsRef.current[source].random),
  )
  // Per-source feed cache: switching source preserves items,
  // position and mode for the session (research-source-switcher-ui).
  const sourceCacheRef = useRef(
    new Map<
      FeedSource,
      { items: FeedItem[]; activeIndex: number; popular: boolean; scrollTop: number }
    >(),
  )
  const pendingScrollRef = useRef<number | null>(null)
  const feedRef = useRef<HTMLDivElement>(null)
  const popularRef = useRef(false)
  const genRef = useRef(0) // bumped on mode switch; stale cycles discard
  // The incoming mode's first single, started during the fade-out.
  const pendingModeRef = useRef<{
    popular: boolean
    source: FeedSource
    controller: AbortController
    promise: Promise<FeedItem>
  } | null>(null)
  // History trim pending scroll compensation (Slice D): cards to
  // drop from the front, applied in a layout effect with the
  // matching scrollTop shift so snap position never jumps.
  const trimRef = useRef(0)

  const bufferAhead = useCallback(
    () => itemsRef.current.length - 1 - activeIndexRef.current,
    [],
  )

  // Append unique sauces atomically and persist seen once.
  // Returns how many were actually appended.
  const appendUnique = useCallback((mode: FeedMode, batch: FeedItem[]): number => {
    const fresh: FeedItem[] = []
    for (const s of batch) {
      if (seenRef.current.has(s.id)) continue
      seenRef.current.add(s.id)
      fresh.push(s)
    }
    if (fresh.length === 0) return 0
    const lists = seenListsRef.current ?? (seenListsRef.current = loadSeen())
    lists[sourceRef.current][mode] = [...seenRef.current]
    scheduleSaveSeen(lists)
    const next = [...itemsRef.current, ...fresh]
    itemsRef.current = next
    setItems(next)
    setError(null) // a successful append clears any earlier failure notice
    return fresh.length
  }, [])

  // One fetch cycle for generation `gen`, per the machine above.
  // `firstSingle` is the mode-switch prefetch promise, consumed as
  // the initial card when the feed is empty. Never throws.
  const runCycle = useCallback(
    async (gen: number, firstSingle?: Promise<FeedItem>) => {
      const controller = new AbortController()
      const cycleId = ++cycleIdRef.current
      cycleRef.current = { id: cycleId, gen, controller }
      setLoadingMore(true)
      const mode: FeedMode = popularRef.current ? "popular" : "random"
      const cycleSource = sourceRef.current
      try {
        let appended = 0
        if (itemsRef.current.length === 0) {
          // Initial card: a /next single, so first paint never
          // waits for a batch. Duplicate retries bounded as before.
          for (let attempt = 0; attempt < PREFETCH_ATTEMPTS; attempt++) {
            const s =
              attempt === 0 && firstSingle
                ? await firstSingle
                : await fetchNextSauce(mode, controller.signal, cycleSource)
            if (genRef.current !== gen || controller.signal.aborted) return
            appended = appendUnique(mode, [s])
            if (appended > 0) break
          }
          if (appended === 0) {
            if (genRef.current === gen) {
              terminalRef.current = "exhausted"
              setError("No new sauce right now.")
            }
            return
          }
          // First card is in; fall through to batch-fill the buffer
          // in the same cycle (one in-flight guard covers both).
        }
        // Refill: fetch the shortfall in one /batch call per
        // attempt, topping up while duplicates ate into it.
        let refillAppended = 0
        for (let attempt = 0; attempt < PREFETCH_ATTEMPTS; attempt++) {
          const shortfall = Math.min(BUFFER_TARGET, BUFFER_TARGET - bufferAhead())
          if (shortfall <= 0) return
          const batch = await fetchSauceBatch(shortfall, mode, controller.signal, cycleSource)
          if (genRef.current !== gen || controller.signal.aborted) return
          refillAppended += appendUnique(mode, batch)
        }
        if (bufferAhead() >= BUFFER_TARGET) return
        if (refillAppended === 0) {
          // Every attempt came back already-seen: the supply is
          // exhausted for now. Say so — the error pill offers
          // Retry — instead of leaving the feed silently dead-ended.
          if (genRef.current === gen) {
            terminalRef.current = "exhausted"
            setError("No new sauce right now.")
          }
        }
        // Partial progress but still short: the loadingMore flip in
        // finally re-fires the buffer rule for another cycle. Each
        // such cycle appends ≥1, so this terminates at the target
        // (or in exhaustion above) — never a spin.
      } catch (error) {
        // Aborts (mode switch, unmount) and stale generations are
        // silent: the caller has already moved on.
        if (isAbortError(error) || genRef.current !== gen) return
        if (
          error instanceof ApiError &&
          error.status === 503 &&
          error.retryAfterSeconds != null
        ) {
          // Capacity/cooldown wait: not an error — the placeholder
          // carries the message and the auto-retry fires when the
          // server's window (already clamped by the API layer) ends.
          // apiFetch's own retries ran first, so this wait is the
          // second line of defence, not the first.
          const seconds = error.retryAfterSeconds
          terminalRef.current = "waiting"
          setWaitSeconds(seconds)
          waitTimerRef.current = window.setTimeout(() => {
            waitTimerRef.current = undefined
            if (genRef.current !== gen) return
            terminalRef.current = null
            setWaitSeconds(null)
            ensurePrefetchRef.current()
          }, seconds * 1000)
        } else {
          terminalRef.current = "failed"
          setError("Could not load sauce. Check your connection and try again.")
        }
      } finally {
        // Only the owning cycle clears in-flight state; an aborted
        // cycle replaced by a newer one must not clear the new cycle.
        if (cycleRef.current?.id === cycleId) {
          cycleRef.current = null
          setLoadingMore(false)
          // Belt and braces: if this cycle was aborted while the
          // component is still mounted in the same generation (the
          // StrictMode simulated-unmount case), re-evaluate the
          // buffer rule so the feed can never deadlock on loading.
          if (controller.signal.aborted && mountedRef.current && genRef.current === gen) {
            ensurePrefetchRef.current()
          }
        }
      }
    },
    [appendUnique, bufferAhead],
  )

  // The buffer rule: start one cycle iff nothing is in flight, no
  // terminal state is holding, and the buffer (unused cards ahead
  // of the active one) is below BUFFER_TARGET — or the feed is
  // empty, when the cycle is the initial load.
  const ensurePrefetch = useCallback(
    (firstSingle?: Promise<FeedItem>) => {
      const current = cycleRef.current
      if (current && !current.controller.signal.aborted) return
      if (terminalRef.current !== null) return
      if (itemsRef.current.length > 0 && bufferAhead() >= BUFFER_TARGET) return
      void runCycle(genRef.current, firstSingle)
    },
    [runCycle, bufferAhead],
  )

  // The wait timer outlives runCycle's closure; this ref always
  // points at the current ensurePrefetch for it to re-arm through.
  const ensurePrefetchRef = useRef(ensurePrefetch)
  useEffect(() => {
    ensurePrefetchRef.current = ensurePrefetch
  })

  // The rule's trigger: mount (initial load), every append, every
  // move of the active card, every mode switch, and every cycle
  // end (loadingMore flip — partial-progress top-ups). The
  // in-flight and terminal guards make repeat firings harmless.
  useEffect(() => {
    ensurePrefetch()
  }, [items.length, activeIndex, popular, source, loadingMore, ensurePrefetch])

  // Mounted tracking: StrictMode's simulated unmount flips this
  // false and the remount flips it back before the buffer rule
  // re-fires, so an aborted first cycle is replaced, not awaited.
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  // Unmount: cancel the in-flight cycle, any mode prefetch, and
  // any pending auto-retry.
  useEffect(
    () => () => {
      cycleRef.current?.controller.abort()
      pendingModeRef.current?.controller.abort()
      if (waitTimerRef.current !== undefined) {
        window.clearTimeout(waitTimerRef.current)
      }
    },
    [],
  )

  const clearWaitTimer = useCallback(() => {
    if (waitTimerRef.current !== undefined) {
      window.clearTimeout(waitTimerRef.current)
      waitTimerRef.current = undefined
    }
  }, [])

  // Start the incoming mode's first fetch NOW (SauceFeed calls
  // this at fade-out start). No state changes; switchMode
  // consumes the promise. A second call for the other mode
  // replaces (aborts) the first.
  const prefetchMode = useCallback((nextPopular: boolean) => {
    if (nextPopular === popularRef.current) return
    if (pendingModeRef.current?.popular === nextPopular) return
    pendingModeRef.current?.controller.abort()
    const controller = new AbortController()
    const promise = fetchNextSauce(
      nextPopular ? "popular" : "random",
      controller.signal,
      sourceRef.current,
    )
    // The rejection is consumed in switchMode's cycle; swallow it
    // here so an abandoned prefetch never logs unhandled.
    promise.catch(() => {})
    pendingModeRef.current = { popular: nextPopular, source: sourceRef.current, controller, promise }
  }, [])

  const cancelModePrefetch = useCallback(() => {
    pendingModeRef.current?.controller.abort()
    pendingModeRef.current = null
  }, [])

  // Switch between the default whole-catalogue random feed and the
  // currently-popular feed: reset the list and start over in the
  // new mode.
  const switchMode = useCallback(
    (nextPopular: boolean) => {
      if (nextPopular === popularRef.current) {
        cancelModePrefetch()
        return
      }
      // Each mode keeps its OWN seen list: stash the outgoing
      // mode's set into its persisted list and load the incoming
      // mode's — so switching back re-applies what that mode has
      // already served, in this and earlier sessions alike.
      const lists = seenListsRef.current ?? (seenListsRef.current = loadSeen())
      lists[sourceRef.current][popularRef.current ? "popular" : "random"] = [
        ...seenRef.current,
      ]
      seenRef.current = new Set(
        lists[sourceRef.current][nextPopular ? "popular" : "random"],
      )
      popularRef.current = nextPopular
      setPopular(nextPopular)
      genRef.current += 1 // invalidate any in-flight cycle
      cycleRef.current?.controller.abort() // and cancel it outright
      clearWaitTimer()
      terminalRef.current = null
      setWaitSeconds(null)
      itemsRef.current = []
      activeIndexRef.current = 0
      trimRef.current = 0
      setItems([])
      setActiveIndex(0)
      setError(null)
      feedRef.current?.scrollTo({ top: 0 })
      const pending =
        pendingModeRef.current?.popular === nextPopular &&
        pendingModeRef.current?.source === sourceRef.current
          ? pendingModeRef.current
          : null
      if (!pending) cancelModePrefetch()
      pendingModeRef.current = null
      ensurePrefetch(pending?.promise)
    },
    [cancelModePrefetch, clearWaitTimer, ensurePrefetch],
  )

  // Start the incoming source's first fetch during the fade-out.
  const prefetchSource = useCallback((nextSource: FeedSource) => {
    if (nextSource === sourceRef.current) return
    // Cached feed restores instantly; no fetch needed.
    if ((sourceCacheRef.current.get(nextSource)?.items.length ?? 0) > 0) return
    const cachedPopular =
      sourceCacheRef.current.get(nextSource)?.popular ?? false
    if (
      pendingModeRef.current?.source === nextSource &&
      pendingModeRef.current?.popular === cachedPopular
    ) {
      return
    }
    pendingModeRef.current?.controller.abort()
    const controller = new AbortController()
    const promise = fetchNextSauce(
      cachedPopular ? "popular" : "random",
      controller.signal,
      nextSource,
    )
    promise.catch(() => {})
    pendingModeRef.current = {
      popular: cachedPopular,
      source: nextSource,
      controller,
      promise,
    }
  }, [])

  const switchSource = useCallback(
    (nextSource: FeedSource) => {
      if (nextSource === sourceRef.current) {
        cancelModePrefetch()
        return
      }
      const lists = seenListsRef.current ?? (seenListsRef.current = loadSeen())
      lists[sourceRef.current][popularRef.current ? "popular" : "random"] = [
        ...seenRef.current,
      ]
      // Preserve the outgoing feed for the session.
      sourceCacheRef.current.set(sourceRef.current, {
        items: itemsRef.current,
        activeIndex: activeIndexRef.current,
        popular: popularRef.current,
        scrollTop: feedRef.current?.scrollTop ?? 0,
      })
      const cached = sourceCacheRef.current.get(nextSource)
      const nextPopular = cached?.popular ?? false
      sourceRef.current = nextSource
      saveSource(nextSource)
      setSource(nextSource)
      popularRef.current = nextPopular
      setPopular(nextPopular)
      seenRef.current = new Set(
        lists[nextSource][nextPopular ? "popular" : "random"],
      )
      genRef.current += 1
      cycleRef.current?.controller.abort()
      clearWaitTimer()
      terminalRef.current = null
      setWaitSeconds(null)
      setError(null)
      trimRef.current = 0
      const restored = cached?.items ?? []
      itemsRef.current = restored
      activeIndexRef.current = cached?.activeIndex ?? 0
      setItems(restored)
      setActiveIndex(cached?.activeIndex ?? 0)
      pendingScrollRef.current = cached?.scrollTop ?? 0
      const pending =
        pendingModeRef.current?.source === nextSource &&
        pendingModeRef.current?.popular === nextPopular
          ? pendingModeRef.current
          : null
      if (!pending) cancelModePrefetch()
      pendingModeRef.current = null
      if (restored.length === 0) ensurePrefetch(pending?.promise)
    },
    [cancelModePrefetch, clearWaitTimer, ensurePrefetch],
  )

  // Restore scroll position after a source switch renders.
  useLayoutEffect(() => {
    if (pendingScrollRef.current === null) return
    const top = pendingScrollRef.current
    pendingScrollRef.current = null
    feedRef.current?.scrollTo({ top })
  }, [source, items.length])

  const retry = useCallback(() => {
    setError(null)
    clearWaitTimer() // a manual retry during a 503 wait fires NOW
    terminalRef.current = null
    setWaitSeconds(null)
    ensurePrefetch()
  }, [clearWaitTimer, ensurePrefetch])

  // History trim (Slice D): once the active card is HISTORY_KEEP
  // past the front, drop the excess in a layout effect and shift
  // scrollTop by the same card count before paint, so the snap
  // position — and the card on screen — never moves. Card keys
  // are sauce IDs (unique per feed), so mounted cards survive
  // the reindex without remounting.
  useLayoutEffect(() => {
    if (activeIndex <= HISTORY_KEEP) return
    const trim = activeIndex - HISTORY_KEEP
    const el = feedRef.current
    const nextItems = itemsRef.current.slice(trim)
    itemsRef.current = nextItems
    activeIndexRef.current = HISTORY_KEEP
    trimRef.current = trim
    setItems(nextItems)
    setActiveIndex(HISTORY_KEEP)
    if (el && el.clientHeight > 0) {
      el.scrollTop -= trim * el.clientHeight
    }
  }, [activeIndex])

  // Feed windowing: SauceFeed mounts only the cards within ±2 of the
  // active index (placeholders keep the scroll geometry identical).
  // With mandatory snap and exactly-100dvh cards, scrollTop at rest
  // is a multiple of the card height, so this index is exact — and it
  // updates continuously during scrolling, which is when mounting
  // needs to happen. rAF-coalesced (Slice D): a fling fires many
  // scroll events per frame; at most one React commit per frame.
  const scrollRafRef = useRef<number | undefined>(undefined)
  const onFeedScroll = useCallback(() => {
    if (scrollRafRef.current !== undefined) return
    const update = () => {
      scrollRafRef.current = undefined
      const el = feedRef.current
      if (!el || el.clientHeight <= 0) return
      const i = Math.round(el.scrollTop / el.clientHeight)
      if (activeIndexRef.current !== i) {
        activeIndexRef.current = i
        setActiveIndex(i)
      }
    }
    if (typeof window.requestAnimationFrame === "function") {
      scrollRafRef.current = window.requestAnimationFrame(update)
    } else {
      update()
    }
  }, [])

  useEffect(
    () => () => {
      if (scrollRafRef.current !== undefined) {
        window.cancelAnimationFrame(scrollRafRef.current)
      }
    },
    [],
  )

  const toggleBlur = useCallback(() => setBlurred((b) => !b), [])

  // Dim mode is feed-global like blur, and like blur it is plain
  // useState — nothing persists across a reload, so reloading is
  // always a way out. Mode switches deliberately leave it alone.
  const toggleDim = useCallback(() => setDimmed((d) => !d), [])

  // Keyboard: ↑/↓ move between cards (the feed container scrolls by snap)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return
      // Don't hijack arrows while a control has focus (the tap
      // layer itself is exempt — arrows are its navigation).
      if (shouldIgnoreArrowKeys(e)) return
      feedRef.current?.scrollBy({
        top: (e.key === "ArrowDown" ? 1 : -1) * window.innerHeight,
        behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
      })
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [])

  return {
    items,
    blurred,
    setBlurred,
    toggleBlur,
    dimmed,
    toggleDim,
    popular,
    source,
    switchSource,
    prefetchSource,
    switchMode,
    prefetchMode,
    cancelModePrefetch,
    error,
    loadingMore,
    waitSeconds,
    retry,
    activeIndex,
    onFeedScroll,
    feedRef,
  }
}

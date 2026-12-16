import { useCallback, useEffect, useRef, useState } from "react"
import type { FeedMode, Sauce } from "../../shared/api-types"
import { PREFETCH_ATTEMPTS } from "../lib/config"
import { ApiError, fetchNextSauce } from "../lib/api"
import { shouldIgnoreArrowKeys } from "../lib/keyboard"
import { loadSeen, scheduleSaveSeen, type SeenLists } from "../lib/seenSauce"

/**
 * The feed state machine: one-ahead prefetching over /next singles,
 * Random | Popular mode switching, and ↑/↓ keyboard navigation.
 * SauceFeed.tsx is left as pure layout over this state.
 *
 * The buffer rule is the whole machine: the feed keeps at most ONE
 * unused card ahead of the active one, plus at most one fetch in
 * flight. Whenever that invariant is broken — on mount, on an
 * append, on the active index moving — one fetch cycle runs: it
 * fetches ONE sauce (retrying already-seen results within the
 * cycle, up to PREFETCH_ATTEMPTS), appends it the moment it lands,
 * and persists it as seen at the same moment, so a later failure
 * can never take an appended card back. A cycle ends in exactly
 * one of: an append (the rule re-fires if the buffer is still
 * short), exhaustion (every attempt already-seen), a failure, or
 * a 503 wait (the server's Retry-After becomes a timed auto-retry
 * instead of an error). The last three are terminal states: no
 * further cycle starts until retry() or a mode switch clears them.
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
  const [items, setItems] = useState<Sauce[]>([])
  const [blurred, setBlurred] = useState(true) // global toggle, on by default
  const [dimmed, setDimmed] = useState(false) // dim mode: hide all chrome
  const [popular, setPopular] = useState(false) // feed mode: random vs popular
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
  const itemsRef = useRef<Sauce[]>([])
  const activeIndexRef = useRef(0)
  // Persisted per-mode seen lists, loaded lazily on first render;
  // seenRef starts as the initial mode's (random's) list, so IDs
  // served in earlier sessions already count as seen.
  const seenListsRef = useRef<SeenLists | null>(null)
  if (seenListsRef.current === null) seenListsRef.current = loadSeen()
  const seenRef = useRef<Set<number>>(new Set(seenListsRef.current.random))
  const feedRef = useRef<HTMLDivElement>(null)
  const popularRef = useRef(false)
  const genRef = useRef(0) // bumped on mode switch; stale cycles discard

  // One fetch cycle for generation `gen`: fetch one sauce and
  // append it, per the machine described above. Never throws.
  const runCycle = useCallback(async (gen: number) => {
    const controller = new AbortController()
    const cycleId = ++cycleIdRef.current
    cycleRef.current = { id: cycleId, gen, controller }
    setLoadingMore(true)
    const mode: FeedMode = popularRef.current ? "popular" : "random"
    try {
      for (let attempt = 0; attempt < PREFETCH_ATTEMPTS; attempt++) {
        const s = await fetchNextSauce(mode, controller.signal)
        if (genRef.current !== gen) return // stale: discard silently
        if (seenRef.current.has(s.id)) continue // duplicate: bounded retry
        // Unique: append NOW; persist is debounced with a
        // pagehide flush (seenSauce.scheduleSaveSeen).
        seenRef.current.add(s.id)
        const lists = seenListsRef.current ?? (seenListsRef.current = loadSeen())
        lists[mode] = [...seenRef.current]
        scheduleSaveSeen(lists)
        const next = [...itemsRef.current, s]
        itemsRef.current = next
        setItems(next)
        setError(null) // a successful append clears any earlier failure notice
        return
      }
      // Every attempt came back already-seen: the supply is
      // exhausted for now. Say so — the error pill offers Retry —
      // instead of leaving the feed silently dead-ended.
      if (genRef.current === gen) {
        terminalRef.current = "exhausted"
        setError("No new sauce right now.")
      }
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
  }, [])

  // The buffer rule: start one cycle iff nothing is in flight, no
  // terminal state is holding, and the buffer (unused cards ahead
  // of the active one) is short — or the feed is empty, when the
  // cycle is the initial load.
  const ensurePrefetch = useCallback(() => {
    const current = cycleRef.current
    if (current && !current.controller.signal.aborted) return
    if (terminalRef.current !== null) return
    const buffer = itemsRef.current.length - 1 - activeIndexRef.current
    if (itemsRef.current.length > 0 && buffer >= 1) return
    void runCycle(genRef.current)
  }, [runCycle])

  // The wait timer outlives runCycle's closure; this ref always
  // points at the current ensurePrefetch for it to re-arm through.
  const ensurePrefetchRef = useRef(ensurePrefetch)
  useEffect(() => {
    ensurePrefetchRef.current = ensurePrefetch
  })

  // The rule's trigger: mount (initial load), every append, every
  // move of the active card, every mode switch. The in-flight and
  // terminal guards make repeat firings harmless.
  useEffect(() => {
    ensurePrefetch()
  }, [items.length, activeIndex, popular, ensurePrefetch])

  // Mounted tracking: StrictMode's simulated unmount flips this
  // false and the remount flips it back before the buffer rule
  // re-fires, so an aborted first cycle is replaced, not awaited.
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  // Unmount: cancel the in-flight cycle and any pending auto-retry.
  useEffect(
    () => () => {
      cycleRef.current?.controller.abort()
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

  // Switch between the default whole-catalogue random feed and the
  // currently-popular feed: reset the list and start over in the
  // new mode.
  const switchMode = useCallback(
    (nextPopular: boolean) => {
      if (nextPopular === popularRef.current) return
      // Each mode keeps its OWN seen list: stash the outgoing
      // mode's set into its persisted list and load the incoming
      // mode's — so switching back re-applies what that mode has
      // already served, in this and earlier sessions alike.
      const lists = seenListsRef.current ?? (seenListsRef.current = loadSeen())
      lists[popularRef.current ? "popular" : "random"] = [...seenRef.current]
      seenRef.current = new Set(lists[nextPopular ? "popular" : "random"])
      popularRef.current = nextPopular
      setPopular(nextPopular)
      genRef.current += 1 // invalidate any in-flight cycle
      cycleRef.current?.controller.abort() // and cancel it outright
      clearWaitTimer()
      terminalRef.current = null
      setWaitSeconds(null)
      itemsRef.current = []
      activeIndexRef.current = 0
      setItems([])
      setActiveIndex(0)
      setError(null)
      feedRef.current?.scrollTo({ top: 0 })
      ensurePrefetch()
    },
    [clearWaitTimer, ensurePrefetch],
  )

  const retry = useCallback(() => {
    setError(null)
    clearWaitTimer() // a manual retry during a 503 wait fires NOW
    terminalRef.current = null
    setWaitSeconds(null)
    ensurePrefetch()
  }, [clearWaitTimer, ensurePrefetch])

  // Feed windowing: SauceFeed mounts only the cards within ±2 of the
  // active index (placeholders keep the scroll geometry identical).
  // With mandatory snap and exactly-100dvh cards, scrollTop at rest
  // is a multiple of the card height, so this index is exact — and it
  // updates continuously during scrolling, which is when mounting
  // needs to happen.
  const onFeedScroll = useCallback(() => {
    const el = feedRef.current
    if (!el || el.clientHeight <= 0) return
    const i = Math.round(el.scrollTop / el.clientHeight)
    if (activeIndexRef.current !== i) {
      activeIndexRef.current = i
      setActiveIndex(i)
    }
  }, [])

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
    switchMode,
    error,
    loadingMore,
    waitSeconds,
    retry,
    activeIndex,
    onFeedScroll,
    feedRef,
  }
}

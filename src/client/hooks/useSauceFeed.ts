import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import type { FeedSource } from "../../shared/api-types"
import {
  ApiError,
  FeedFiltersUnavailable,
  fetchFeedBatch,
  fetchFeedFirst,
  type FeedFirstResult,
} from "../lib/api"
import {
  defaultFilters,
  loadFilters,
  saveFilters,
  type FeedFilters,
  type PopularWindow,
} from "../lib/filters"
import {
  feedError,
  feedExhaustedWithFilters,
  feedLoadingMore,
  feedWaitSeconds,
  initialFeedState,
  transition,
  FAILED_MESSAGE,
  type FeedEffect,
  type FeedEvent,
  type FeedMachineState,
} from "../lib/feedMachine"
import { BUFFER_TARGET } from "../lib/config"
import { shouldIgnoreArrowKeys } from "../lib/keyboard"
import { loadSeen, scheduleSaveSeen } from "../lib/seenSauce"
import { loadSource, saveSource } from "../lib/source"
import { currentConnectionCap, VelocityTracker } from "../lib/velocity"

/**
 * The feed hook as effect runner over the pure state machine in
 * lib/feedMachine.ts (research-core-client-state §2-3). All
 * judgement — buffer rule, dedupe, terminal holds, staleness,
 * velocity-adaptive target — lives in the machine/tracker; this
 * hook only interprets effects (fetch, abort, wait timer, persist,
 * scroll) and feeds DOM events (scroll, keys) back in as machine
 * events. Non-serializable things stay here, keyed by the IDs the
 * machine issues: an AbortController per cycleId, the pending
 * switch-prefetch promise per promiseId, the wait timer.
 *
 * Fetches go through the feed-session client (lib/api.ts): one
 * server queue per channel, 410-recreate seeded with seen+current,
 * legacy /next+/batch fallback when sessions are unavailable.
 * Blur and dim stay plain useState — chrome toggles with no
 * interaction with the fetch lifecycle.
 */

function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { name?: unknown }).name === "AbortError"
  )
}

export function useSauceFeed() {
  const [blurred, setBlurred] = useState(true) // global toggle, on by default
  const [dimmed, setDimmed] = useState(false) // dim mode: hide all chrome
  const feedRef = useRef<HTMLDivElement>(null)

  // Machine state, mirrored in a ref so dispatch (called from
  // timers, scroll handlers and fetch settlements whose closures
  // may predate the latest render) always transitions the latest
  // state. Effects execute synchronously in dispatch — fetch
  // starts are immediate, exactly as the pre-machine hook's
  // ensurePrefetch — except layout effects (scroll/trim), which
  // queue for the layout phase so they land after the render they
  // belong to and before paint.
  const [state, setState] = useState<FeedMachineState>(() => {
    const cap = currentConnectionCap()
    return initialFeedState({
      source: loadSource(),
      seenLists: loadSeen(),
      bufferTarget: Math.min(BUFFER_TARGET, cap),
      filtersBySource: loadFilters(),
    })
  })
  const stateRef = useRef(state)
  const controllersRef = useRef(new Map<number, AbortController>())
  const switchPrefetchRef = useRef(
    new Map<
      number,
      { controller: AbortController; promise: Promise<FeedFirstResult> }
    >(),
  )
  const waitTimerRef = useRef<number | undefined>(undefined)
  const layoutQueueRef = useRef<FeedEffect[]>([])
  const trackerRef = useRef<VelocityTracker | null>(null)
  if (trackerRef.current === null) {
    trackerRef.current = new VelocityTracker(currentConnectionCap())
  }

  const dispatch = useCallback((event: FeedEvent) => {
    const [next, effects] = transition(stateRef.current, event)
    stateRef.current = next
    setState(next)
    for (const effect of effects) executeEffect(effect)
    // executeEffect is stable via refs + dispatch itself; declared
    // below as a hoisted function so dispatch can stay referentially
    // stable for listeners/timers.
    function executeEffect(effect: FeedEffect): void {
      switch (effect.type) {
        case "FETCH_FIRST": {
          const pending =
            effect.promiseId !== undefined
              ? switchPrefetchRef.current.get(effect.promiseId)
              : undefined
          if (effect.promiseId !== undefined) {
            switchPrefetchRef.current.delete(effect.promiseId)
          }
          const controller = pending?.controller ?? new AbortController()
          controllersRef.current.set(effect.cycleId, controller)
          const promise =
            pending?.promise ??
            fetchFeedFirst({
              source: effect.source,
              mode: effect.mode,
              excludeIds: effect.excludeIds,
              signal: controller.signal,
              filters: effect.filters,
              popularWindow: effect.popularWindow,
              similarTo: effect.similarTo,
            })
          void promise.then(
            (result) => {
              if (controllersRef.current.get(effect.cycleId) === controller) {
                controllersRef.current.delete(effect.cycleId)
              }
              dispatch({
                type: "CYCLE_FIRST_RESOLVED",
                cycleId: effect.cycleId,
                gen: effect.gen,
                result,
              })
            },
            (error: unknown) => {
              if (controllersRef.current.get(effect.cycleId) === controller) {
                controllersRef.current.delete(effect.cycleId)
              }
              dispatch({
                type: "CYCLE_FAILED",
                cycleId: effect.cycleId,
                gen: effect.gen,
                failure: classifyFailure(error),
              })
            },
          )
          break
        }
        case "FETCH_BATCH": {
          const controller = new AbortController()
          controllersRef.current.set(effect.cycleId, controller)
          void fetchFeedBatch({
            source: effect.source,
            mode: effect.mode,
            n: effect.n,
            excludeIds: effect.excludeIds,
            signal: controller.signal,
            filters: effect.filters,
            popularWindow: effect.popularWindow,
            similarTo: effect.similarTo,
          }).then(
            (result) => {
              if (controllersRef.current.get(effect.cycleId) === controller) {
                controllersRef.current.delete(effect.cycleId)
              }
              dispatch({
                type: "CYCLE_BATCH_RESOLVED",
                cycleId: effect.cycleId,
                gen: effect.gen,
                result,
              })
            },
            (error: unknown) => {
              if (controllersRef.current.get(effect.cycleId) === controller) {
                controllersRef.current.delete(effect.cycleId)
              }
              dispatch({
                type: "CYCLE_FAILED",
                cycleId: effect.cycleId,
                gen: effect.gen,
                failure: classifyFailure(error),
              })
            },
          )
          break
        }
        case "ABORT_CYCLE":
          controllersRef.current.get(effect.cycleId)?.abort()
          controllersRef.current.delete(effect.cycleId)
          break
        case "START_SWITCH_PREFETCH": {
          const controller = new AbortController()
          const promise = fetchFeedFirst({
            source: effect.source,
            mode: effect.mode,
            excludeIds: effect.excludeIds,
            signal: controller.signal,
            filters: effect.filters,
            popularWindow: effect.popularWindow,
            similarTo: effect.similarTo,
          })
          // The rejection is consumed when the switch lands;
          // swallow it here so an abandoned prefetch never logs
          // unhandled.
          promise.catch(() => {})
          switchPrefetchRef.current.set(effect.promiseId, {
            controller,
            promise,
          })
          break
        }
        case "ABORT_SWITCH_PREFETCH":
          switchPrefetchRef.current.get(effect.promiseId)?.controller.abort()
          switchPrefetchRef.current.delete(effect.promiseId)
          break
        case "SCHEDULE_WAIT":
          window.clearTimeout(waitTimerRef.current)
          waitTimerRef.current = window.setTimeout(() => {
            waitTimerRef.current = undefined
            dispatch({ type: "WAIT_ELAPSED", gen: effect.gen })
          }, effect.seconds * 1000)
          break
        case "CLEAR_WAIT":
          window.clearTimeout(waitTimerRef.current)
          waitTimerRef.current = undefined
          break
        case "PERSIST_SEEN":
          scheduleSaveSeen(effect.lists)
          break
        case "SAVE_SOURCE_PREF":
          saveSource(effect.source)
          break
        case "SAVE_FILTERS_PREF":
          saveFilters(effect.record)
          break
        case "SCROLL_TO":
        case "TRIM_SCROLL_COMPENSATION":
          layoutQueueRef.current.push(effect)
          break
      }
    }
  }, [])

  function classifyFailure(
    error: unknown,
  ):
    | { kind: "aborted" }
    | { kind: "waiting"; seconds: number }
    | { kind: "error"; message: string } {
    if (isAbortError(error)) return { kind: "aborted" }
    if (error instanceof FeedFiltersUnavailable) {
      // Explicit narrowed-channel error: its message tells the
      // user the filters could not be served, never a silent
      // unfiltered feed.
      return { kind: "error", message: error.message }
    }
    if (
      error instanceof ApiError &&
      error.status === 503 &&
      error.retryAfterSeconds != null
    ) {
      // Capacity/cooldown wait: not an error — the placeholder
      // carries the message and the machine auto-retries when the
      // server's window (already clamped by the API layer) ends.
      return { kind: "waiting", seconds: error.retryAfterSeconds }
    }
    return { kind: "error", message: FAILED_MESSAGE }
  }

  // Layout effects (scroll restore/reset, trim compensation) run
  // after the render their dispatch caused, before paint — the
  // snap position never jumps.
  useLayoutEffect(() => {
    const queued = layoutQueueRef.current
    if (queued.length === 0) return
    layoutQueueRef.current = []
    const el = feedRef.current
    for (const effect of queued) {
      if (!el) break
      if (effect.type === "SCROLL_TO") {
        el.scrollTo({ top: effect.top })
      } else if (effect.type === "TRIM_SCROLL_COMPENSATION") {
        if (el.clientHeight > 0) {
          el.scrollTop -= effect.cards * el.clientHeight
        }
      }
    }
  })

  // Mount/unmount: StrictMode's simulated unmount aborts the first
  // cycle and the remount's MOUNT starts its replacement — either
  // order of the aborted settlement converges in the machine.
  useEffect(() => {
    dispatch({ type: "MOUNT" })
    return () => dispatch({ type: "UNMOUNT" })
  }, [dispatch])

  // Dwell/decay tick: lets the velocity tier fall (and calm engage
  // after a long read) while no scroll samples arrive.
  useEffect(() => {
    const timer = window.setInterval(() => {
      const target = trackerRef.current?.tick(performance.now())
      if (target != null) {
        dispatch({ type: "BUFFER_TARGET_CHANGED", target })
      }
    }, 1000)
    return () => window.clearInterval(timer)
  }, [dispatch])

  // Feed windowing: SauceFeed mounts only the cards within ±2 of
  // the active index (placeholders keep the scroll geometry
  // identical). With mandatory snap and exactly-100dvh cards,
  // scrollTop at rest is a multiple of the card height, so this
  // index is exact — and it updates continuously during scrolling,
  // which is when mounting needs to happen. rAF-coalesced: a fling
  // fires many scroll events per frame; at most one dispatch (and
  // one velocity sample) per frame.
  const scrollRafRef = useRef<number | undefined>(undefined)
  const onFeedScroll = useCallback(() => {
    if (scrollRafRef.current !== undefined) return
    const update = () => {
      scrollRafRef.current = undefined
      const el = feedRef.current
      if (!el || el.clientHeight <= 0) return
      const pos = el.scrollTop / el.clientHeight
      const target = trackerRef.current?.sample(pos, performance.now())
      if (target != null) {
        dispatch({ type: "BUFFER_TARGET_CHANGED", target })
      }
      const i = Math.round(pos)
      if (stateRef.current.activeIndex !== i) {
        dispatch({ type: "ACTIVE_INDEX_CHANGED", index: i })
      }
    }
    if (typeof window.requestAnimationFrame === "function") {
      scrollRafRef.current = window.requestAnimationFrame(update)
    } else {
      update()
    }
  }, [dispatch])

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

  // Keyboard: ↑/↓ move between cards (the feed container scrolls
  // by snap); the resulting scroll events drive the machine, so
  // keyboard velocity counts toward the adaptive buffer for free.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return
      // Don't hijack arrows while a control has focus (the tap
      // layer itself is exempt — arrows are its navigation).
      if (shouldIgnoreArrowKeys(e)) return
      feedRef.current?.scrollBy({
        top: (e.key === "ArrowDown" ? 1 : -1) * window.innerHeight,
        behavior: window.matchMedia("(prefers-reduced-motion: reduce)")
          .matches
          ? "auto"
          : "smooth",
      })
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [])

  const switchMode = useCallback(
    (popular: boolean) => dispatch({ type: "SWITCH_MODE", popular }),
    [dispatch],
  )
  const prefetchMode = useCallback(
    (popular: boolean) => dispatch({ type: "PREFETCH_MODE", popular }),
    [dispatch],
  )
  const switchSource = useCallback(
    (source: FeedSource) =>
      dispatch({
        type: "SWITCH_SOURCE",
        source,
        scrollTop: feedRef.current?.scrollTop ?? 0,
      }),
    [dispatch],
  )
  const prefetchSource = useCallback(
    (source: FeedSource) => dispatch({ type: "PREFETCH_SOURCE", source }),
    [dispatch],
  )
  const cancelModePrefetch = useCallback(
    () => dispatch({ type: "CANCEL_PENDING_SWITCH" }),
    [dispatch],
  )
  const retry = useCallback(() => dispatch({ type: "RETRY" }), [dispatch])
  const applyFilters = useCallback(
    (filters: FeedFilters) => dispatch({ type: "APPLY_FILTERS", filters }),
    [dispatch],
  )
  const clearFilters = useCallback(
    () =>
      dispatch({
        type: "APPLY_FILTERS",
        filters: defaultFilters(stateRef.current.source),
      }),
    [dispatch],
  )
  const setPopularWindow = useCallback(
    (popularWindow: PopularWindow) =>
      dispatch({ type: "SET_POPULAR_WINDOW", popularWindow }),
    [dispatch],
  )
  const moreLikeThis = useCallback(
    (id: number) => dispatch({ type: "MORE_LIKE_THIS", id }),
    [dispatch],
  )
  const clearSimilar = useCallback(
    () => dispatch({ type: "CLEAR_SIMILAR" }),
    [dispatch],
  )

  return {
    items: state.items,
    blurred,
    setBlurred,
    toggleBlur,
    dimmed,
    toggleDim,
    popular: state.popular,
    source: state.source,
    switchSource,
    prefetchSource,
    switchMode,
    prefetchMode,
    cancelModePrefetch,
    filters: state.filtersBySource[state.source].filters,
    popularWindow: state.filtersBySource[state.source].popularWindow,
    similarTo: state.similarTo,
    applyFilters,
    clearFilters,
    setPopularWindow,
    moreLikeThis,
    clearSimilar,
    exhaustedWithFilters: feedExhaustedWithFilters(state),
    error: feedError(state),
    loadingMore: feedLoadingMore(state),
    waitSeconds: feedWaitSeconds(state),
    retry,
    activeIndex: state.activeIndex,
    bufferTarget: state.bufferTarget,
    feedGen: state.gen,
    onFeedScroll,
    feedRef,
  }
}

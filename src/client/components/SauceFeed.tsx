import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
} from "react"
import SauceCard from "./SauceCard"
import HanimeCard from "./HanimeCard"
import SourceSwitcher from "./SourceSwitcher"
import { isHanimeItem, type FeedSource } from "../../shared/api-types"
import LoadingGirl from "./LoadingGirl"
import ModeToggle from "./ModeToggle"
import FilterPanel, { FiltersPill } from "./FilterPanel"
import PopularWindow from "./PopularWindow"
import {
  POPULAR_WINDOWS,
  activeFilterCount,
  filterSummaryChips,
  type FeedFilters,
  type PopularWindow as PopularWindowValue,
} from "../lib/filters"
import { shouldIgnoreFeedShortcuts } from "../lib/keyboard"
import PillButton from "./ui/PillButton"
import { useSauceFeed } from "../hooks/useSauceFeed"
import { useUiZoom } from "../hooks/useUiZoom"
import { preconnectImageOrigin } from "../lib/preconnect"
import { preloadThumbs } from "../lib/preloadThumbs"

/**
 * The scroll-snap sauce feed. All state and behaviour (deep-buffer
 * prefetching, dedupe, mode switching, keyboard nav, dim mode)
 * lives in useSauceFeed; this component is layout, plus the two
 * presentation concerns that belong to it: the screen-reader
 * announcements and the mode-switch fade. A prefetch in flight —
 * or a 503 wait — shows as an inline placeholder card in the next
 * scroll slot, never as an overlay over the card being read.
 */
export default function SauceFeed() {
  const {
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
    filters,
    popularWindow,
    similarTo,
    applyFilters,
    clearFilters,
    setPopularWindow,
    moreLikeThis,
    clearSimilar,
    exhaustedWithFilters,
    error,
    loadingMore,
    waitSeconds,
    retry,
    activeIndex,
    bufferTarget,
    feedGen,
    onFeedScroll,
    feedRef,
  } = useSauceFeed()

  // UI zoom (Ctrl+Shift+wheel): scales the chrome groups that opt
  // in via .ui-zoom, driven by this wrapper's --ui-zoom variable.
  // The state lives here — outside the keyed <main> — so it
  // survives mode switches; the hook persists it across reloads.
  const { uiScale, uiZoomRef } = useUiZoom()

  // ---- Live region (polite): mode switches and load errors, for
  // screen-reader users. Mode and error share the one region — the
  // latest announcement wins, which is correct polite behaviour.
  const [announcement, setAnnouncement] = useState("")
  const firstRunRef = useRef(true)
  useEffect(() => {
    // Skip the initial mount: only an actual switch announces.
    if (firstRunRef.current) {
      firstRunRef.current = false
      return
    }
    setAnnouncement(popular ? "Popular feed" : "Random feed")
  }, [popular])
  useEffect(() => {
    if (error) setAnnouncement(error)
  }, [error])
  // Declared after the error announcement so the specific
  // no-matches message wins over the generic exhausted text.
  useEffect(() => {
    if (exhaustedWithFilters) {
      setAnnouncement("No matches for those filters")
    }
  }, [exhaustedWithFilters])
  const firstSourceRef = useRef(true)
  useEffect(() => {
    if (firstSourceRef.current) {
      firstSourceRef.current = false
      return
    }
    setAnnouncement(source === "hanime" ? "hanime video feed" : "nhentai sauce feed")
  }, [source])
  // A 503 wait announces ONCE, when it starts — ordinary prefetch
  // starts/stops are never announced (every card would chatter).
  useEffect(() => {
    if (waitSeconds !== null) {
      setAnnouncement("Source is busy. Retrying shortly.")
    }
  }, [waitSeconds])
  // Preconnect the image origins of the active + buffered cards
  // (cap 4 inside preconnect) and decode-ahead their blurred
  // images, so a fast swipe lands on an already-painted card.
  // The range follows the velocity-adaptive buffer target; the
  // queue is generation-scoped so a mode/source switch flushes
  // the old feed's decodes. Preload uses the tiny blurUrl variant
  // when minted (same origin, no preconnect needed); preconnect
  // targets the direct image origin the reveal will need. Full
  // images keep SauceCard's 700 ms dwell rule.
  useEffect(() => {
    const directOf = (item: (typeof items)[number]) =>
      isHanimeItem(item)
        ? (item.coverUrl ?? item.posterUrl)
        : (item.thumbnailUrl ?? item.firstImageUrl)
    const blurredOf = (item: (typeof items)[number]) =>
      item.blurUrl ?? directOf(item)
    const buffered = items.slice(activeIndex, activeIndex + bufferTarget + 1)
    for (const item of buffered) {
      preconnectImageOrigin(directOf(item))
    }
    preloadThumbs(
      items.slice(activeIndex + 1, activeIndex + bufferTarget + 1).map(blurredOf),
      feedGen,
    )
  }, [items, activeIndex, bufferTarget, feedGen])
  const liveRegion = (
    <div className="sr-only" aria-live="polite" aria-atomic="true">
      {announcement}
    </div>
  )

  // ---- Mode-switch fade: the outgoing feed fades down before the
  // switch lands (the incoming one fades in via .feed-swap-in).
  // Only <main> fades — ModeToggle stays solid, and controls are
  // never blocked: a second click mid-fade cancels the timer and
  // switches immediately to the latest choice, and reduced-motion
  // skips the delay entirely.
  const leaveTimerRef = useRef<number | undefined>(undefined)
  const [leaving, setLeaving] = useState(false)
  useEffect(() => () => window.clearTimeout(leaveTimerRef.current), [])

  const handleSwitch = (next: boolean) => {
    if (similarTo) {
      setAnnouncement(next ? "Popular feed" : "Random feed")
    }
    // Mid-fade, ANY second click is the latest choice: cancel the
    // pending switch and act now. (This check must come first —
    // a click back to the current mode has next === popular, and
    // it still has to clear the timer, or the faded-to mode would
    // land anyway.)
    if (leaving) {
      window.clearTimeout(leaveTimerRef.current)
      setLeaving(false)
      // switchMode cancels the fade prefetch itself when `next`
      // is the current mode again.
      switchMode(next)
      return
    }
    if (!items.length || (next === popular && !similarTo)) {
      switchMode(next)
      return
    }
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      switchMode(next)
      return
    }
    // Start the incoming feed's first fetch now so it overlaps
    // the fade instead of starting after it (Slice D).
    prefetchMode(next)
    setLeaving(true)
    leaveTimerRef.current = window.setTimeout(() => {
      setLeaving(false)
      switchMode(next)
    }, 170)
  }

  const handleSwitchSource = (next: FeedSource) => {
    if (leaving) {
      window.clearTimeout(leaveTimerRef.current)
      setLeaving(false)
      switchSource(next)
      return
    }
    if (!items.length || next === source) {
      switchSource(next)
      return
    }
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      switchSource(next)
      return
    }
    prefetchSource(next)
    setLeaving(true)
    leaveTimerRef.current = window.setTimeout(() => {
      setLeaving(false)
      switchSource(next)
    }, 170)
  }

  // ---- Feed quality: filters panel, popular window, similar ----
  const [filtersOpen, setFiltersOpen] = useState(false)
  const filterCount = activeFilterCount(filters, source)

  const handleApplyFilters = useCallback(
    (next: FeedFilters) => {
      setFiltersOpen(false)
      applyFilters(next)
      setAnnouncement(
        activeFilterCount(next, source) > 0
          ? "Filters applied"
          : "Filters cleared",
      )
    },
    [applyFilters, source],
  )
  const handleClearFilters = useCallback(() => {
    clearFilters()
    setAnnouncement("Filters cleared")
  }, [clearFilters])
  const handleWindowChange = useCallback(
    (next: PopularWindowValue) => {
      setPopularWindow(next)
      setAnnouncement(
        POPULAR_WINDOWS.find((entry) => entry.id === next)?.announcement ??
          "Popular feed",
      )
    },
    [setPopularWindow],
  )
  const handleMoreLikeThis = useCallback(
    (id: number) => {
      moreLikeThis(id)
      setAnnouncement(`More like #${id}`)
    },
    [moreLikeThis],
  )
  const handleClearSimilar = useCallback(() => {
    clearSimilar()
    setAnnouncement(popular ? "Popular feed" : "Random feed")
  }, [clearSimilar, popular])

  // F opens filters, M is more-like-this on the current card.
  // Guarded like the arrow keys (never while typing or on a
  // control), and inert while dimmed or the panel is open — dim
  // hides the chrome these shortcuts belong to.
  const currentItemId = items[activeIndex]?.id
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.repeat || filtersOpen || dimmed) return
      if (shouldIgnoreFeedShortcuts(e)) return
      const key = e.key.toLowerCase()
      if (key === "f") {
        e.preventDefault()
        setFiltersOpen(true)
      } else if (key === "m" && currentItemId !== undefined) {
        e.preventDefault()
        handleMoreLikeThis(currentItemId)
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [filtersOpen, dimmed, currentItemId, handleMoreLikeThis])

  const filterPanel = filtersOpen ? (
    <FilterPanel
      source={source}
      filters={filters}
      onApply={handleApplyFilters}
      onClose={() => setFiltersOpen(false)}
    />
  ) : null

  // Top chrome shared by the empty and feed views: source |
  // mode | filters, with the popular-window sub-pill or the
  // more-like-this context chip under the toggle.
  const topChrome = (onModeSwitch: (next: boolean) => void) => (
    <>
      <SourceSwitcher source={source} onSwitch={handleSwitchSource} />
      <ModeToggle
        popular={popular}
        similarActive={similarTo !== null}
        onSwitch={onModeSwitch}
      />
      <FiltersPill
        count={filterCount}
        expanded={filtersOpen}
        onClick={() => setFiltersOpen(true)}
      />
      {similarTo ? (
        <div
          className="ui-zoom fixed left-1/2 top-[calc(max(0.75rem,env(safe-area-inset-top))+4.25rem)] z-30 flex -translate-x-1/2 items-center gap-1 rounded-full border border-white/20 bg-white/10 py-1 pl-4 pr-1 text-sm font-medium text-white backdrop-blur"
          title="Filters still apply"
        >
          <span>Like #{similarTo.id}</span>
          <button
            type="button"
            aria-label="Exit more like this"
            onClick={handleClearSimilar}
            className="grid h-12 w-12 min-h-12 min-w-12 place-items-center rounded-full text-base leading-none transition-colors duration-150 hover:bg-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ember"
          >
            ×
          </button>
        </div>
      ) : popular && source === "nhentai" ? (
        <PopularWindow value={popularWindow} onChange={handleWindowChange} />
      ) : null}
    </>
  )

  const exhaustedActions = (
    <>
      <p className="px-6 text-center text-base font-medium text-white">
        Nothing matches those filters.
      </p>
      <ul
        aria-label="Active filters"
        className="flex max-w-md flex-wrap justify-center gap-2 px-6"
      >
        {filterSummaryChips(filters, source, similarTo).map((chip) => (
          <li
            key={chip}
            className="rounded-full border border-white/20 bg-white/10 px-3 py-1 text-sm text-neutral-200"
          >
            {chip}
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap justify-center gap-3">
        <PillButton
          accent
          onClick={() => setFiltersOpen(true)}
          className="px-8 py-4 text-base font-medium transition-colors duration-150"
        >
          Edit filters
        </PillButton>
        <PillButton
          onClick={handleClearFilters}
          className="px-8 py-4 text-base font-medium backdrop-blur transition-colors duration-150"
        >
          Clear filters
        </PillButton>
      </div>
    </>
  )

  const mainLabel = similarTo
    ? `More like #${similarTo.id} ${source === "hanime" ? "hanime video" : "sauce"} feed`
    : `${popular ? "Popular" : "Random"} ${source === "hanime" ? "hanime video" : "sauce"} feed`

  if (!items.length) {
    return (
      <>
      <main
        key={`${source}:${popular ? "popular" : "random"}:${feedGen}`}
        aria-label={mainLabel}
        className="feed-swap-in h-[100dvh] bg-black text-white flex flex-col items-center justify-center gap-3"
      >
        {liveRegion}
        {topChrome((next) => {
          if (similarTo) {
            setAnnouncement(next ? "Popular feed" : "Random feed")
          }
          switchMode(next)
        })}
        {exhaustedWithFilters ? (
          exhaustedActions
        ) : error ? (
          <>
            <p className="text-sm text-neutral-400">{error}</p>
            <PillButton accent onClick={retry} className="px-8 py-4 text-base font-medium transition-colors duration-150">
              Tap to retry
            </PillButton>
          </>
        ) : (
          <LoadingGirl
            label={
              source === "hanime"
                ? "Loading your first video…"
                : "Loading your first sauce…"
            }
          />
        )}
        <label className="text-sm text-neutral-500 flex items-center gap-2 py-3">
          <input
            type="checkbox"
            className="h-6 w-6 accent-ember focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ember focus-visible:ring-offset-2 focus-visible:ring-offset-black"
            checked={blurred}
            onChange={(e) => setBlurred(e.target.checked)}
          />
          Blur media
        </label>
      </main>
      {filterPanel}
      </>
    )
  }

  // Dim mode: this ModeToggle wrapper fades out and goes inert
  // (invisible also drops it from the tab order). Each card's own
  // Dim toggle is the exit — SauceCard keeps it visible, at
  // reduced opacity while dimmed.
  const chromeClass = `transition-opacity duration-200 ${
    dimmed ? "opacity-0 invisible pointer-events-none" : "opacity-100 visible"
  }`

  return (
    <div
      className="relative bg-black"
      ref={uiZoomRef}
      style={{ "--ui-zoom": uiScale } as CSSProperties}
    >
      {liveRegion}
      <div className={chromeClass} data-feed-chrome>
        {topChrome(handleSwitch)}
      </div>

      {/* prefetch failure notice — without this, a failed load mid-feed
          was invisible (the error only rendered on the empty screen).
          Deliberately NOT dimmed away: it is a transient, actionable
          alert, not viewing chrome. */}
      {error && !loadingMore && !exhaustedWithFilters && (
        <div className="fixed bottom-[max(0.75rem,env(safe-area-inset-bottom))] inset-x-0 z-20 flex justify-center">
          <div className="ui-zoom flex items-center gap-3 rounded-full bg-white/10 backdrop-blur px-2 py-1 border border-white/20">
            <p className="text-xs text-white">{error}</p>
            <button
              type="button"
              onClick={retry}
              className="min-h-12 px-5 py-3 text-sm font-medium text-white underline underline-offset-2 rounded-full transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ember focus-visible:ring-offset-2 focus-visible:ring-offset-black"
            >
              Retry
            </button>
          </div>
        </div>
      )}

      <main
        key={`${source}:${popular ? "popular" : "random"}:${feedGen}`}
        ref={feedRef}
        onScroll={onFeedScroll}
        className={`sauce-feed feed-swap-in transition-[opacity,transform] duration-[160ms] ease-in ${
          leaving ? "opacity-0 translate-y-1 pointer-events-none" : ""
        }`}
        aria-label={mainLabel}
      >
        {items.map((sauce, i) =>
          // Windowing: only the active card ±2 is mounted. Far cards
          // render as placeholders carrying the .sauce-card class, so
          // height/snap geometry is identical and scrolling is
          // undisturbed; a placeholder has no img, hooks, or network.
          Math.abs(i - activeIndex) > 2 ? (
            <div
              key={`${source}:${sauce.id}`}
              className="sauce-card"
              aria-hidden="true"
            />
          ) : isHanimeItem(sauce) ? (
            <HanimeCard
              key={`${source}:${sauce.id}`}
              item={sauce}
              blurred={blurred}
              onToggleBlur={toggleBlur}
              dimmed={dimmed}
              onToggleDim={toggleDim}
              onMoreLikeThis={handleMoreLikeThis}
              current={i === activeIndex}
              priority={i - activeIndex <= 1 ? "high" : "low"}
              nearActive={Math.abs(i - activeIndex) <= 1}
            />
          ) : (
            <SauceCard
              key={`${source}:${sauce.id}`}
              sauce={sauce}
              blurred={blurred}
              onToggleBlur={toggleBlur}
              dimmed={dimmed}
              onToggleDim={toggleDim}
              onMoreLikeThis={handleMoreLikeThis}
              current={i === activeIndex}
              priority={i - activeIndex <= 1 ? "high" : "low"}
              nearActive={Math.abs(i - activeIndex) <= 1}
            />
          ),
        )}
        {/* The next slot while a refill is in flight (or a 503
            wait is running) AND the buffer is actually empty —
            with a deep buffer this is near-unreachable in normal
            scrolling. An inline placeholder with the same
            .sauce-card snap geometry as a real card, so when the
            sauce lands and takes this slot there is no scroll
            jump — and the card being read is never covered. The
            waiting label is static text set when the wait starts
            (no ticking countdown); LoadingGirl's role="status"
            announces it without extra wiring. */}
        {(loadingMore || waitSeconds !== null) &&
          items.length - 1 - activeIndex <= 0 && (
          <div className="sauce-card flex items-center justify-center">
            <LoadingGirl
              small
              label={
                waitSeconds !== null
                  ? `Source is busy — retrying in ~${waitSeconds}s`
                  : source === "hanime"
                    ? "Loading next video…"
                    : "Loading next sauce…"
              }
            />
          </div>
        )}
        {/* Mid-feed exhaustion on a narrowed channel: an end
            placeholder with the same snap geometry and the same
            Edit/Clear actions as the empty state. */}
        {exhaustedWithFilters && (
          <div className="sauce-card flex flex-col items-center justify-center gap-3 bg-black text-white">
            {exhaustedActions}
          </div>
        )}
      </main>
      {filterPanel}
    </div>
  )
}

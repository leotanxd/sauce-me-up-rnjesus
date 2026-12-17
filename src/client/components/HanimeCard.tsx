import { memo, useEffect, useRef, useState } from "react"
import type { HanimeItem } from "../../shared/api-types"
import PillButton, { PILL_BASE, PILL_LG } from "./ui/PillButton"
import { waitForImage } from "../lib/waitForImage"

type Props = {
  item: HanimeItem
  blurred: boolean
  onToggleBlur: () => void
  dimmed: boolean
  onToggleDim: () => void
  current?: boolean
  priority?: "high" | "low"
  nearActive?: boolean
}

function formatViews(views: number | null): string {
  if (views === null) return ""
  if (views >= 1_000_000) return `${(views / 1_000_000).toFixed(1)}M views`
  if (views >= 1_000) return `${(views / 1_000).toFixed(1)}k views`
  return `${views} views`
}

/** Hanime catalogue card: same snap geometry and right column as
 * SauceCard, poster art only (catalogue-only source — no in-app
 * playback). Blurred by default; tap reveals, tap again (or Watch)
 * opens the video page on hanime.tv in a new tab. */
function HanimeCard({
  item,
  blurred,
  onToggleBlur,
  dimmed,
  onToggleDim,
  current = true,
  priority,
  nearActive = false,
}: Props) {
  const cardRef = useRef<HTMLElement>(null)
  const [titleExpanded, setTitleExpanded] = useState(false)
  const [imgError, setImgError] = useState(false)
  const [retryNonce, setRetryNonce] = useState(0)

  useEffect(() => {
    const el = cardRef.current
    if (el) el.inert = !current
  }, [current])

  useEffect(() => {
    if (!current) setTitleExpanded(false)
  }, [current])

  const poster = item.coverUrl ?? item.posterUrl
  // Image variants, same contract as SauceCard: blurred renders
  // the pre-blurred blurUrl with no CSS filter, revealed renders
  // cardUrl immediately and swaps to the direct poster once
  // loaded. Fallback chain on error: variant -> direct poster ->
  // error panel. Absent variants = previous behaviour exactly.
  const [failedVariantSrc, setFailedVariantSrc] = useState<string | null>(
    null,
  )
  const [fullReadyFor, setFullReadyFor] = useState<string | null>(null)
  const blurVariant =
    item.blurUrl && failedVariantSrc !== item.blurUrl ? item.blurUrl : null
  const cardVariant =
    item.cardUrl && failedVariantSrc !== item.cardUrl ? item.cardUrl : null
  const revealedVariant =
    !blurred && cardVariant && (poster === null || fullReadyFor !== poster)
      ? cardVariant
      : null
  const displaySrc = blurred
    ? (blurVariant ?? poster)
    : (revealedVariant ?? poster)
  const variantSrc = blurred ? blurVariant : revealedVariant
  const displayIsVariant = variantSrc !== null && displaySrc === variantSrc
  const displayIsPreBlurred =
    blurred && blurVariant !== null && displaySrc === blurVariant
  useEffect(() => {
    if (!revealedVariant || !poster) return
    let cancelled = false
    void waitForImage(poster).then(() => {
      if (!cancelled) setFullReadyFor(poster)
    })
    return () => {
      cancelled = true
    }
  }, [revealedVariant, poster])
  const handleImgError = () => {
    if (displayIsVariant && displaySrc) {
      setFailedVariantSrc(displaySrc)
      return
    }
    setImgError(true)
  }
  const chromeClass = `transition-opacity duration-200 ${
    dimmed ? "opacity-0 invisible pointer-events-none" : "opacity-100 visible"
  }`
  const words = item.title.trim().split(/\s+/)
  const condensable = words.length > 4
  const condensedTitle = `${words.slice(0, 4).join(" ")} …`
  const meta = [formatViews(item.views), item.brand]
    .filter(Boolean)
    .join(" · ")

  const onTap = () => {
    if (titleExpanded) {
      setTitleExpanded(false)
      return
    }
    if (blurred) {
      onToggleBlur()
      return
    }
    window.open(item.url, "_blank", "noreferrer")
  }

  return (
    <article
      ref={cardRef}
      aria-hidden={!current || undefined}
      className={`sauce-card relative flex items-center justify-center bg-black overflow-hidden${nearActive ? " will-change-transform" : ""}`}
    >
      {displaySrc ? (
        <img
          key={`${displaySrc}:${retryNonce}`}
          src={displaySrc}
          alt={blurred ? "" : item.title}
          aria-hidden={blurred}
          draggable={false}
          decoding="async"
          fetchPriority={priority === "high" ? "high" : undefined}
          onError={handleImgError}
          className={`sauce-img ${blurred ? (displayIsPreBlurred ? "is-blurred-pre" : "is-blurred") : "is-clear"} absolute inset-0 h-full w-full object-contain select-none`}
        />
      ) : (
        <p className="text-neutral-500 text-sm px-8 text-center">
          No poster was returned for this video.
        </p>
      )}

      {/* Play affordance: catalogue cards link out, they do not
          play in-app. Hidden while blurred (tap reveals first). */}
      {!blurred && !imgError ? (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-[6] flex items-center justify-center"
        >
          <span className="flex h-20 w-20 items-center justify-center rounded-full bg-black/50 backdrop-blur text-3xl text-white">
            ▶
          </span>
        </div>
      ) : null}

      {imgError && poster ? (
        <div className="absolute inset-0 z-10 flex items-center justify-center pointer-events-none">
          <div className="ui-zoom pointer-events-auto flex flex-col items-center gap-3 rounded-2xl border border-white/15 bg-black/85 backdrop-blur px-6 py-5">
            <p className="text-sm text-white">This poster didn't load.</p>
            <PillButton
              onClick={() => {
                setImgError(false)
                setRetryNonce((n) => n + 1)
              }}
              aria-label="Retry loading this poster"
              className="px-5 py-3 text-sm font-medium"
            >
              Retry
            </PillButton>
          </div>
        </div>
      ) : null}

      <header
        aria-hidden="true"
        className={`absolute top-0 inset-x-0 z-10 h-20 bg-gradient-to-b from-black/60 to-transparent ${chromeClass}`}
      />

      <div className="ui-zoom absolute right-[max(1rem,env(safe-area-inset-right))] bottom-[max(1rem,env(safe-area-inset-bottom))] z-20 flex flex-col items-end gap-4 [@media(max-height:560px)]:gap-2">
        <div
          className={`flex w-44 flex-col items-end gap-4 [@media(max-height:560px)]:gap-2 ${chromeClass}`}
        >
          <span className="text-sm text-neutral-400 [text-shadow:_0_1px_3px_rgb(0_0_0_/_0.9)]">
            #{item.id}
          </span>
          {condensable && titleExpanded ? (
            <button
              type="button"
              aria-expanded={true}
              aria-label="Collapse title"
              onClick={() => setTitleExpanded(false)}
              className="block w-full max-h-[calc(100dvh-360px)] [@media(max-height:560px)]:max-h-[calc(100dvh-296px)] overflow-y-auto rounded-xl border border-white/15 bg-black/85 backdrop-blur p-3 text-right focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ember"
            >
              <span className="text-base font-medium leading-snug break-words">
                {item.title}
              </span>
              {item.tags.length > 0 ? (
                <span className="mt-2 flex flex-wrap justify-end gap-1">
                  {item.tags.slice(0, 8).map((tag) => (
                    <span
                      key={tag}
                      className="rounded-full bg-white/10 px-2 py-0.5 text-xs text-neutral-300"
                    >
                      {tag}
                    </span>
                  ))}
                </span>
              ) : null}
            </button>
          ) : condensable ? (
            <button
              type="button"
              aria-expanded={false}
              onClick={() => setTitleExpanded(true)}
              className="block w-full rounded-xl border border-white/15 bg-black/85 backdrop-blur p-3 text-right text-base font-medium leading-snug break-words focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ember"
            >
              {condensedTitle}
            </button>
          ) : (
            <p className="text-base font-medium leading-snug text-right break-words [text-shadow:_0_1px_3px_rgb(0_0_0_/_0.9)]">
              {item.title}
            </p>
          )}
          <p className="min-h-4 text-xs text-neutral-400 text-right [text-shadow:_0_1px_3px_rgb(0_0_0_/_0.9)]">
            {meta}
          </p>
        </div>

        <PillButton
          onClick={onToggleDim}
          aria-pressed={dimmed}
          className={`backdrop-blur ${PILL_LG} [@media(max-height:560px)]:py-3 transition-[opacity,background-color,border-color] duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ember focus-visible:ring-offset-2 focus-visible:ring-offset-black ${
            dimmed ? "opacity-40 hover:opacity-100 focus-visible:opacity-100" : ""
          }`}
        >
          {dimmed ? "Dim: ON" : "Dim: OFF"}
        </PillButton>

        <div
          className={`flex flex-col items-center gap-4 [@media(max-height:560px)]:gap-2 ${chromeClass}`}
        >
          <a
            href={item.url}
            target="_blank"
            rel="noreferrer"
            className={`${PILL_BASE} backdrop-blur ${PILL_LG} [@media(max-height:560px)]:py-3 font-medium transition-colors duration-150`}
          >
            ▶ Watch
          </a>
          <a
            href={item.url}
            target="_blank"
            rel="noreferrer"
            className={`${PILL_BASE} backdrop-blur ${PILL_LG} [@media(max-height:560px)]:py-3 font-medium transition-colors duration-150`}
          >
            ↗ Source
          </a>
        </div>
      </div>

      {/* Tap layer: reveal when blurred, open hanime.tv when clear.
          No focus ring, same ruling as SauceCard's tap layer. */}
      <button
        type="button"
        aria-label={
          blurred ? "Reveal poster" : `Watch ${item.title} on hanime.tv`
        }
        onClick={onTap}
        className="sauce-swipe-layer absolute inset-0 z-[5] cursor-default focus-visible:outline-none"
      />
    </article>
  )
}

export default memo(HanimeCard)

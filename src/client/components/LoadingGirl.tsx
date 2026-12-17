import { useEffect, useState } from "react"

interface LoadingGirlProps {
  label: string
  small?: boolean
}

/** How long the placeholder must persist before the video loads. */
export const LOADING_VIDEO_DELAY_MS = 400

/**
 * Loading indicator: a small looping animation of a cute anime girl
 * sitting and waiting, with a caption. Shown on first load and again
 * while more sauces generate.
 *
 * Deferred video (optimization slice 2): the poster frame renders
 * first and the 413 KB MP4 is only fetched if the placeholder
 * persists past LOADING_VIDEO_DELAY_MS — fast loads never download
 * it. Slow loads still get the animation promptly; unmount cancels
 * the timer. The clip itself is unchanged.
 */
export default function LoadingGirl({ label, small = false }: LoadingGirlProps) {
  const [showVideo, setShowVideo] = useState(false)
  useEffect(() => {
    const timer = window.setTimeout(
      () => setShowVideo(true),
      LOADING_VIDEO_DELAY_MS,
    )
    return () => window.clearTimeout(timer)
  }, [])
  const className = small
    ? "w-[21rem] max-w-[80vw] rounded-xl shadow-lg shadow-black/60"
    : "w-[33rem] max-w-[92vw] rounded-2xl shadow-lg shadow-black/60"
  return (
    <div className="flex flex-col items-center gap-2" role="status" aria-label={label}>
      {showVideo ? (
        <video
          src="/loading-girl-v1.mp4"
          poster="/loading-girl-poster.jpg"
          autoPlay
          loop
          muted
          playsInline
          preload="auto"
          aria-hidden
          className={className}
        />
      ) : (
        <img
          src="/loading-girl-poster.jpg"
          alt=""
          aria-hidden
          draggable={false}
          className={className}
        />
      )}
      <p className="text-xs text-neutral-400 animate-pulse">{label}</p>
    </div>
  )
}

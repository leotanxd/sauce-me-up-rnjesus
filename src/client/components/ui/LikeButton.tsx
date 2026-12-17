import { useEffect, useState } from "react"
import type { FeedSource } from "../../../shared/api-types"
import { LIKES_EVENT, isLiked, toggleLiked } from "../../lib/likes"
import PillButton from "./PillButton"

/** TikTok-style heart like: icon-only, uniform size, fills ember
 * when liked. Persisted locally per source; no notification. */
export default function LikeButton({ source, id }: { source: FeedSource; id: number }) {
  const [liked, setLiked] = useState(() => isLiked(source, id))
  useEffect(() => {
    const sync = () => setLiked(isLiked(source, id))
    sync()
    window.addEventListener(LIKES_EVENT, sync)
    window.addEventListener("storage", sync)
    return () => {
      window.removeEventListener(LIKES_EVENT, sync)
      window.removeEventListener("storage", sync)
    }
  }, [source, id])
  return (
    <PillButton
      onClick={() => setLiked(toggleLiked(source, id))}
      aria-pressed={liked}
      aria-label={liked ? `Unlike #${id}` : `Like #${id}`}
      title={liked ? "Unlike" : "Like"}
      className={`backdrop-blur ${liked ? "text-ember" : ""}`}
    >
      <span aria-hidden="true" className="btn-glyph">{liked ? "♥" : "♡"}</span>
    </PillButton>
  )
}

import type { FeedSource } from "../../shared/api-types"

/** Local liked ids per source (no account yet). Persisted in
 * localStorage; toggling never shows a notification. */
const KEY = "sauce-likes-v1"
const CAP = 1000
export const LIKES_EVENT = "sauce-likes-changed"

type Likes = Record<FeedSource, number[]>

function load(): Likes {
  try {
    const raw = localStorage.getItem(KEY)
    if (!raw) return { nhentai: [], hanime: [], hentaihaven: [] }
    const parsed = JSON.parse(raw) as Partial<Likes>
    const clean = (v: unknown) =>
      Array.isArray(v) ? v.filter((n): n is number => typeof n === "number") : []
    return {
      nhentai: clean(parsed.nhentai),
      hanime: clean(parsed.hanime),
      hentaihaven: clean(parsed.hentaihaven),
    }
  } catch {
    return { nhentai: [], hanime: [], hentaihaven: [] }
  }
}

export function isLiked(source: FeedSource, id: number): boolean {
  return load()[source].includes(id)
}

export function toggleLiked(source: FeedSource, id: number): boolean {
  const likes = load()
  const list = likes[source]
  const next = list.includes(id)
    ? list.filter((n) => n !== id)
    : [...list, id].slice(-CAP)
  likes[source] = next
  try {
    localStorage.setItem(KEY, JSON.stringify(likes))
  } catch { /* private mode: like still toggles in-session via event */ }
  window.dispatchEvent(new CustomEvent(LIKES_EVENT))
  return next.includes(id)
}

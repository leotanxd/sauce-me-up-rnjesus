import type { FeedSource } from "../../shared/api-types"

/** Persisted feed source (top-left switcher). Same never-throw
 * localStorage pattern as seenSauce/uiZoom. */

export const SOURCE_STORAGE_KEY = "sauce-source"

export const SOURCES: Array<{
  id: FeedSource
  label: string
  description: string
}> = [
  { id: "nhentai", label: "nhentai", description: "Image galleries" },
  { id: "hanime", label: "hanime", description: "Random videos" },
  { id: "hentaihaven", label: "hentaihaven", description: "Random videos" },
]

export function loadSource(): FeedSource {
  try {
    const raw = window.localStorage.getItem(SOURCE_STORAGE_KEY)
    return raw === "hanime" || raw === "hentaihaven" ? raw : "nhentai"
  } catch {
    return "nhentai"
  }
}

export function saveSource(source: FeedSource): void {
  try {
    window.localStorage.setItem(SOURCE_STORAGE_KEY, source)
  } catch {
    // Non-fatal: the in-memory source still covers this session.
  }
}

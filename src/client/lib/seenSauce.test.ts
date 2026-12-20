import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  capSeen,
  flushSeen,
  loadSeen,
  saveSeen,
  scheduleSaveSeen,
  SEEN_CAP,
  SEEN_STORAGE_KEY,
} from "./seenSauce"

beforeEach(() => {
  window.localStorage.clear()
})

const lists = (random: number[] = [], popular: number[] = []) => ({
  nhentai: { random, popular },
  hanime: { random: [] as number[], popular: [] as number[] },
  hentaihaven: { random: [] as number[], popular: [] as number[] },
})

describe("seenSauce persistence", () => {
  it("round-trips both modes through localStorage", () => {
    saveSeen(lists([1, 2, 3], [9, 8]))
    expect(loadSeen()).toEqual(lists([1, 2, 3], [9, 8]))
    const raw = window.localStorage.getItem(SEEN_STORAGE_KEY)
    expect(raw).not.toBeNull()
    expect(JSON.parse(raw as string)).toEqual(lists([1, 2, 3], [9, 8]))
  })

  it("returns empty lists when nothing was stored", () => {
    expect(loadSeen()).toEqual(lists())
  })

  it("treats corrupt JSON as empty", () => {
    window.localStorage.setItem(SEEN_STORAGE_KEY, "{not json")
    expect(loadSeen()).toEqual(lists())
  })

  it("treats a non-object payload as empty", () => {
    window.localStorage.setItem(SEEN_STORAGE_KEY, JSON.stringify([1, 2, 3]))
    expect(loadSeen()).toEqual(lists())
  })

  it("drops non-numeric and implausible entries, keeps valid IDs", () => {
    window.localStorage.setItem(
      SEEN_STORAGE_KEY,
      JSON.stringify({
        random: [1, "2", null, 3.5, -4, 0, 5, Number.NaN],
        popular: "not-an-array",
      }),
    )
    expect(loadSeen()).toEqual(lists([1, 5], []))
  })

  it("dedupes stored IDs, preserving first-seen order", () => {
    window.localStorage.setItem(
      SEEN_STORAGE_KEY,
      JSON.stringify({ random: [7, 7, 8, 7], popular: [] }),
    )
    expect(loadSeen().nhentai.random).toEqual([7, 8])
  })

  it("keeps the two modes independent", () => {
    saveSeen(lists([1], []))
    saveSeen(lists([1], [2]))
    expect(loadSeen()).toEqual(lists([1], [2]))
  })

  it("caps each mode at SEEN_CAP, keeping the most recent IDs", () => {
    const ids = Array.from({ length: SEEN_CAP + 10 }, (_, i) => i + 1)
    saveSeen(lists(ids, []))
    const loaded = loadSeen()
    expect(loaded.nhentai.random).toHaveLength(SEEN_CAP)
    expect(loaded.nhentai.random[0]).toBe(11) // the oldest 10 rolled off
    expect(loaded.nhentai.random.at(-1)).toBe(SEEN_CAP + 10)
  })

  it("capSeen trims a long list to its newest SEEN_CAP entries", () => {
    const ids = Array.from({ length: SEEN_CAP + 1 }, (_, i) => i + 1)
    expect(capSeen(ids)).toEqual(ids.slice(1))
    expect(capSeen([1, 2])).toEqual([1, 2])
  })

  it("never throws when storage itself throws", () => {
    const getItem = window.localStorage.getItem.bind(window.localStorage)
    const setItem = window.localStorage.setItem.bind(window.localStorage)
    window.localStorage.getItem = () => {
      throw new Error("storage disabled")
    }
    window.localStorage.setItem = () => {
      throw new Error("storage disabled")
    }
    try {
      expect(loadSeen()).toEqual(lists())
      expect(() => saveSeen(lists([1], []))).not.toThrow()
    } finally {
      window.localStorage.getItem = getItem
      window.localStorage.setItem = setItem
    }
  })
})

describe("seenSauce v2 sources", () => {
  it("migrates v1 {random,popular} into nhentai", () => {
    window.localStorage.setItem(
      SEEN_STORAGE_KEY,
      JSON.stringify({ random: [3, 4], popular: [5] }),
    )
    expect(loadSeen()).toEqual(lists([3, 4], [5]))
  })

  it("keeps sources independent", () => {
    const seen = lists([1], [])
    seen.hanime.random = [1, 2]
    saveSeen(seen)
    const loaded = loadSeen()
    expect(loaded.nhentai.random).toEqual([1])
    expect(loaded.hanime.random).toEqual([1, 2])
  })
})

describe("scheduleSaveSeen debounce", () => {
  afterEach(() => {
    flushSeen()
    vi.useRealTimers()
  })

  it("coalesces writes and flushes on pagehide", () => {
    vi.useFakeTimers()
    scheduleSaveSeen(lists([1], []))
    scheduleSaveSeen(lists([1, 2], []))
    expect(window.localStorage.getItem(SEEN_STORAGE_KEY)).toBeNull()
    window.dispatchEvent(new Event("pagehide"))
    expect(loadSeen()).toEqual(lists([1, 2], []))
  })

  it("writes after the debounce window", () => {
    vi.useFakeTimers()
    scheduleSaveSeen(lists([7], []))
    vi.advanceTimersByTime(500)
    expect(loadSeen()).toEqual(lists([7], []))
  })
})

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { StrictMode } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { FeedItem, Sauce } from "../../shared/api-types"

vi.mock("../lib/api", () => {
  // A faithful ApiError stand-in: the hook branches on
  // instanceof + status + retryAfterSeconds, so the mock module
  // must export the class, not just the fetch functions.
  class ApiError extends Error {
    readonly status: number
    readonly path: string
    readonly retryAfterSeconds?: number
    constructor(status: number, path: string, retryAfterSeconds?: number) {
      super(`API ${status}`)
      this.name = "ApiError"
      this.status = status
      this.path = path
      this.retryAfterSeconds = retryAfterSeconds
    }
  }
  class FeedFiltersUnavailable extends Error {
    constructor() {
      super(
        "Filtered feed is unavailable right now. Clear filters or try again.",
      )
      this.name = "FeedFiltersUnavailable"
    }
  }
  return {
    ApiError,
    FeedFiltersUnavailable,
    fetchFeedFirst: vi.fn(),
    fetchFeedBatch: vi.fn(),
    fetchSaucePages: vi.fn(),
  }
})

import { ApiError, fetchFeedBatch, fetchFeedFirst } from "../lib/api"
import type { FeedBatchResult, FeedFirstResult } from "../lib/api"
import { BUFFER_TARGET } from "../lib/config"
import { SEEN_STORAGE_KEY } from "../lib/seenSauce"
import { useSauceFeed } from "./useSauceFeed"

const mockNext = vi.mocked(fetchFeedFirst)
const mockBatch = vi.mocked(fetchFeedBatch)

const sauce = (id: number): Sauce => ({
  id,
  title: `Sauce ${id}`,
  url: `https://nhentai.net/g/${id}/`,
  firstImageUrl: `https://img.example/${id}.jpg`,
  thumbnailUrl: `https://img.example/${id}-thumb.jpg`,
  pageCount: 5,
})

const first = (id: number): FeedFirstResult => ({
  kind: "item",
  item: sauce(id),
})
const batchOf = (items: FeedItem[]): FeedBatchResult => ({
  items,
  state: "ready",
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** A fetch that never settles: a cycle parked in flight. */
const hanging = () => new Promise<FeedFirstResult>(() => {})
const hangingBatch = () => new Promise<FeedBatchResult>(() => {})

/** Standing mocks: /next and /batch both serve fresh sauces. */
function mockFreshFrom(start: number) {
  let id = start
  mockNext.mockImplementation(async () => first(id++))
  mockBatch.mockImplementation(async ({ n }) =>
    batchOf(Array.from({ length: n }, () => sauce(id++))),
  )
  return () => id
}

let hook!: ReturnType<typeof useSauceFeed>

function Harness() {
  hook = useSauceFeed()
  return <main ref={hook.feedRef} />
}

function feedEl(): HTMLElement {
  const el = hook.feedRef.current
  if (!el) throw new Error("feed element not mounted")
  Object.defineProperty(el, "clientHeight", { value: 800, configurable: true })
  return el
}

/** Scroll to a card index and flush the rAF-coalesced handler. */
async function scrollToIndex(i: number) {
  const el = feedEl()
  el.scrollTop = i * 800
  act(() => hook.onFeedScroll())
  await act(async () => {
    await new Promise((r) => requestAnimationFrame(r))
  })
}

beforeEach(() => {
  cleanup()
  vi.resetAllMocks()
  // The hook persists its seen set: without a wipe, one test's
  // served IDs would filter the next test's sauces.
  window.localStorage.clear()
})

describe("useSauceFeed deep buffer", () => {
  it("replaces the aborted first cycle under StrictMode instead of deadlocking on loading", async () => {
    let calls = 0
    mockNext.mockImplementation(({ signal }) => {
      calls += 1
      if (calls === 1) {
        return new Promise<FeedFirstResult>((_resolve, reject) => {
          signal?.addEventListener("abort", () => {
            const error = new Error("aborted")
            error.name = "AbortError"
            reject(error)
          })
        })
      }
      return Promise.resolve(first(calls))
    })
    mockBatch.mockImplementation(async ({ n }) =>
      batchOf(Array.from({ length: n }, (_, i) => sauce(100 + i))),
    )
    render(
      <StrictMode>
        <Harness />
      </StrictMode>,
    )
    await waitFor(() => expect(hook.items.length).toBeGreaterThanOrEqual(1))
    expect(calls).toBeGreaterThanOrEqual(2)
    expect(hook.error).toBeNull()
    await waitFor(() => expect(hook.loadingMore).toBe(false))
  })

  it("first card from a single fetch, then one batch fills the buffer to BUFFER_TARGET", async () => {
    const fill = deferred<FeedBatchResult>()
    mockNext.mockResolvedValueOnce(first(1))
    mockBatch.mockReturnValueOnce(fill.promise)
    render(<Harness />)

    // First sauce renders the moment the single succeeds — no batch wait.
    await waitFor(() => expect(hook.items).toHaveLength(1))
    // The buffer fill is already under way, sized to the shortfall.
    await waitFor(() => expect(mockBatch).toHaveBeenCalledTimes(1))
    expect(mockBatch.mock.calls[0][0].n).toBe(BUFFER_TARGET)
    expect(mockBatch.mock.calls[0][0].mode).toBe("random")

    await act(async () => {
      fill.resolve(batchOf([sauce(2), sauce(3), sauce(4), sauce(5)]))
    })
    expect(hook.items.map((s) => s.id)).toEqual([1, 2, 3, 4, 5])
    expect(hook.error).toBeNull()
    expect(hook.loadingMore).toBe(false)
    // Buffer full: no further cycle.
    await act(async () => {})
    expect(mockBatch).toHaveBeenCalledTimes(1)
    expect(mockNext).toHaveBeenCalledTimes(1)
  })

  it("refills only the shortfall as the active card advances", async () => {
    mockFreshFrom(1)
    render(<Harness />)
    await waitFor(() => expect(hook.items).toHaveLength(1 + BUFFER_TARGET))
    expect(mockBatch).toHaveBeenCalledTimes(1)

    await scrollToIndex(1)
    // Buffer dropped to 3: one batch of exactly 1.
    await waitFor(() => expect(hook.items).toHaveLength(2 + BUFFER_TARGET))
    expect(mockBatch).toHaveBeenCalledTimes(2)
    expect(mockBatch.mock.calls[1][0].n).toBe(1)

    await scrollToIndex(3)
    await waitFor(() => expect(hook.items).toHaveLength(4 + BUFFER_TARGET))
    expect(mockBatch.mock.calls[2][0].n).toBe(2)
    expect(hook.error).toBeNull()
  })

  it("filters duplicates within/across a batch and tops up bounded", async () => {
    mockNext.mockResolvedValueOnce(first(1))
    mockBatch
      // Shortfall 4: two fresh, one already-seen, one intra-batch dup.
      .mockResolvedValueOnce(batchOf([sauce(2), sauce(1), sauce(3), sauce(3)]))
      // Top-up shortfall 2: both fresh.
      .mockResolvedValueOnce(batchOf([sauce(4), sauce(5)]))
      .mockImplementation(() => hangingBatch())
    render(<Harness />)
    await waitFor(() =>
      expect(hook.items.map((s) => s.id)).toEqual([1, 2, 3, 4, 5]),
    )
    expect(mockBatch).toHaveBeenCalledTimes(2)
    expect(mockBatch.mock.calls[1][0].n).toBe(2)
    expect(hook.error).toBeNull()
  })

  it("exhausted when every batch attempt is already-seen; retry recovers", async () => {
    mockNext.mockResolvedValueOnce(first(1))
    mockBatch.mockImplementation(async () => batchOf([sauce(1)]))
    render(<Harness />)
    await waitFor(() => expect(hook.error).toBe("No new sauce right now."))
    expect(mockBatch).toHaveBeenCalledTimes(3) // PREFETCH_ATTEMPTS bound
    expect(hook.items).toHaveLength(1)
    expect(hook.loadingMore).toBe(false)

    mockBatch.mockImplementation(async ({ n }) =>
      batchOf(Array.from({ length: n }, (_, i) => sauce(10 + i))),
    )
    act(() => hook.retry())
    await waitFor(() => expect(hook.items).toHaveLength(1 + BUFFER_TARGET))
    expect(hook.error).toBeNull()
  })

  it("keeps appended items when a later refill fails; failed is terminal until retry", async () => {
    mockFreshFrom(1)
    render(<Harness />)
    await waitFor(() => expect(hook.items).toHaveLength(1 + BUFFER_TARGET))

    mockBatch.mockRejectedValueOnce(new Error("backend down"))
    await scrollToIndex(1)
    await waitFor(() => expect(hook.error).not.toBeNull())
    expect(hook.items).toHaveLength(1 + BUFFER_TARGET)
    expect(hook.loadingMore).toBe(false)
    const calls = mockBatch.mock.calls.length
    await scrollToIndex(2)
    await act(async () => {})
    expect(mockBatch).toHaveBeenCalledTimes(calls) // terminal holds

    act(() => hook.retry())
    await waitFor(() => expect(hook.error).toBeNull())
  })

  it("waits out a batch 503's Retry-After and auto-retries when it ends", async () => {
    vi.useFakeTimers()
    try {
      mockNext.mockResolvedValueOnce(first(1))
      mockBatch
        .mockRejectedValueOnce(new ApiError(503, "/api/feed", 30))
        .mockImplementation(async ({ n }) =>
          batchOf(Array.from({ length: n }, (_, i) => sauce(10 + i))),
        )
      render(<Harness />)
      await act(async () => {})
      await act(async () => {})
      expect(hook.items.map((s) => s.id)).toEqual([1])
      expect(hook.waitSeconds).toBe(30)
      expect(hook.error).toBeNull()
      expect(mockBatch).toHaveBeenCalledTimes(1)

      await act(async () => {
        vi.advanceTimersByTime(29_999)
      })
      expect(mockBatch).toHaveBeenCalledTimes(1)

      await act(async () => {
        vi.advanceTimersByTime(1)
      })
      await act(async () => {})
      expect(mockBatch).toHaveBeenCalledTimes(2)
      expect(hook.items).toHaveLength(1 + BUFFER_TARGET)
      expect(hook.waitSeconds).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it("a manual retry during a 503 wait fires at once and cancels the timer", async () => {
    vi.useFakeTimers()
    try {
      mockNext.mockResolvedValueOnce(first(1))
      mockBatch
        .mockRejectedValueOnce(new ApiError(503, "/api/feed", 30))
        .mockImplementation(async ({ n }) =>
          batchOf(Array.from({ length: n }, (_, i) => sauce(10 + i))),
        )
      render(<Harness />)
      await act(async () => {})
      await act(async () => {})
      expect(hook.waitSeconds).toBe(30)

      act(() => hook.retry())
      await act(async () => {})
      expect(mockBatch).toHaveBeenCalledTimes(2)
      expect(hook.items).toHaveLength(1 + BUFFER_TARGET)
      expect(hook.waitSeconds).toBeNull()

      await act(async () => {
        vi.advanceTimersByTime(60_000)
      })
      expect(mockBatch).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it("discards a stale load that resolves after a mode switch, and aborts it", async () => {
    const randomLoad = deferred<FeedFirstResult>()
    const popularLoad = deferred<FeedFirstResult>()
    mockNext
      .mockReturnValueOnce(randomLoad.promise)
      .mockReturnValueOnce(popularLoad.promise)
      .mockImplementation(() => hanging())
    mockBatch.mockImplementation(() => hangingBatch())
    render(<Harness />)
    await waitFor(() => expect(mockNext).toHaveBeenCalledTimes(1))
    const randomSignal = mockNext.mock.calls[0][0].signal as AbortSignal
    expect(randomSignal.aborted).toBe(false)

    act(() => hook.switchMode(true))
    expect(hook.popular).toBe(true)
    await waitFor(() => expect(mockNext).toHaveBeenCalledTimes(2))
    expect(mockNext.mock.calls[1][0].mode).toBe("popular")
    expect(randomSignal.aborted).toBe(true)

    await act(async () => {
      randomLoad.resolve(first(50))
    })
    expect(hook.items).toHaveLength(0)

    await act(async () => {
      popularLoad.resolve(first(7))
    })
    expect(hook.items.map((s) => s.id)).toEqual([7])
  })

  it("prefetchMode starts the incoming fetch before switchMode consumes it", async () => {
    mockFreshFrom(1)
    render(<Harness />)
    await waitFor(() => expect(hook.items).toHaveLength(1 + BUFFER_TARGET))
    const nextCalls = mockNext.mock.calls.length

    const popularLoad = deferred<FeedFirstResult>()
    mockNext.mockReturnValueOnce(popularLoad.promise)
    act(() => hook.prefetchMode(true))
    // Fetch started during the (simulated) fade, feed untouched.
    expect(mockNext).toHaveBeenCalledTimes(nextCalls + 1)
    expect(mockNext.mock.calls[nextCalls][0].mode).toBe("popular")
    expect(hook.popular).toBe(false)
    expect(hook.items).toHaveLength(1 + BUFFER_TARGET)

    act(() => hook.switchMode(true))
    expect(hook.popular).toBe(true)
    // No second single: the prefetch promise is the first card.
    expect(mockNext).toHaveBeenCalledTimes(nextCalls + 1)
    await act(async () => {
      popularLoad.resolve(first(77))
    })
    await waitFor(() => expect(hook.items[0]?.id).toBe(77))
    await waitFor(() => expect(hook.items).toHaveLength(1 + BUFFER_TARGET))
  })

  it("keeps at most one cycle in flight while advancing rapidly", async () => {
    let inFlight = 0
    let maxInFlight = 0
    const pending: Array<ReturnType<typeof deferred<FeedBatchResult>>> = []
    mockNext.mockResolvedValueOnce(first(1))
    mockBatch.mockImplementation(() => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      const d = deferred<FeedBatchResult>()
      pending.push(d)
      return d.promise.finally(() => {
        inFlight -= 1
      })
    })
    render(<Harness />)
    await waitFor(() => expect(mockBatch).toHaveBeenCalledTimes(1))

    // Advance while the fill is in flight: nothing new starts.
    await scrollToIndex(1)
    await scrollToIndex(2)
    expect(mockBatch).toHaveBeenCalledTimes(1)

    await act(async () => {
      pending[0].resolve(batchOf([sauce(2), sauce(3), sauce(4), sauce(5)]))
    })
    // Buffer now 5-1-2=2 < 4: exactly one refill starts.
    await waitFor(() => expect(mockBatch).toHaveBeenCalledTimes(2))
    expect(mockBatch.mock.calls[1][0].n).toBe(2)
    await act(async () => {
      pending[1].resolve(batchOf([sauce(6), sauce(7)]))
    })
    await waitFor(() => expect(hook.loadingMore).toBe(false))
    expect(maxInFlight).toBe(1)
  })

  it("aborts the in-flight cycle on unmount, silently", async () => {
    const fill = deferred<FeedBatchResult>()
    mockNext.mockResolvedValueOnce(first(1))
    mockBatch.mockReturnValueOnce(fill.promise)
    const { unmount } = render(<Harness />)
    await waitFor(() => expect(mockBatch).toHaveBeenCalledTimes(1))
    const signal = mockBatch.mock.calls[0][0].signal as AbortSignal
    expect(signal.aborted).toBe(false)
    unmount()
    expect(signal.aborted).toBe(true)
    await act(async () => {
      fill.resolve(batchOf([sauce(2)]))
    })
    expect(mockBatch).toHaveBeenCalledTimes(1)
  })

  it("trims history past HISTORY_KEEP with scroll compensation, no jump", async () => {
    mockFreshFrom(1)
    render(<Harness />)
    await waitFor(() => expect(hook.items).toHaveLength(1 + BUFFER_TARGET))
    // Advance one card at a time to index 52; each advance refills.
    const el0 = feedEl()
    for (let i = 1; i <= 52; i++) {
      // Relative advance, like a real swipe: after a trim the
      // absolute index shifts, the scroll position does not jump.
      el0.scrollTop += 800
      act(() => hook.onFeedScroll())
      await act(async () => {
        await new Promise((r) => requestAnimationFrame(r))
      })
      await waitFor(() => expect(hook.loadingMore).toBe(false))
    }
    // Trimmed: active pinned at HISTORY_KEEP, front cards dropped,
    // scrollTop shifted by exactly the trimmed card count.
    expect(hook.activeIndex).toBe(50)
    const el = feedEl()
    expect(el.scrollTop).toBe(50 * 800)
    expect(hook.items.length).toBeLessThanOrEqual(50 + 1 + BUFFER_TARGET)
    // The card on screen is the one scrolled to (id 53 = index 52
    // of the untrimmed feed, sauces served from 1).
    expect(hook.items[hook.activeIndex].id).toBe(53)
    expect(hook.error).toBeNull()
  })

  it("dimmed defaults to false, toggleDim flips, mode switch leaves it", async () => {
    mockFreshFrom(1)
    render(<Harness />)
    await waitFor(() => expect(hook.items).toHaveLength(1 + BUFFER_TARGET))
    expect(hook.dimmed).toBe(false)
    act(() => hook.toggleDim())
    expect(hook.dimmed).toBe(true)
    act(() => hook.switchMode(true))
    expect(hook.dimmed).toBe(true)
    await waitFor(() => expect(hook.items).toHaveLength(1 + BUFFER_TARGET))
  })

  it("sets an error on initial failure and retry() recovers", async () => {
    mockNext
      .mockRejectedValueOnce(new Error("backend down"))
      .mockImplementation(async () => first(9))
    mockBatch.mockImplementation(async ({ n }) =>
      batchOf(Array.from({ length: n }, (_, i) => sauce(20 + i))),
    )
    render(<Harness />)
    await waitFor(() => expect(hook.error).not.toBeNull())
    expect(hook.items).toHaveLength(0)
    act(() => hook.retry())
    await waitFor(() => expect(hook.items).toHaveLength(1 + BUFFER_TARGET))
    expect(hook.items[0].id).toBe(9)
    expect(hook.error).toBeNull()
  })

  it("ignores arrow keys originating inside a control, scrolls from the body", async () => {
    mockFreshFrom(1)
    function KeyHarness() {
      hook = useSauceFeed()
      return (
        <main ref={hook.feedRef}>
          <button type="button">Chrome control</button>
        </main>
      )
    }
    render(<KeyHarness />)
    await waitFor(() => expect(hook.items).toHaveLength(1 + BUFFER_TARGET))
    const el = feedEl()
    const scrollBy = vi.fn()
    el.scrollBy = scrollBy
    fireEvent.keyDown(screen.getByRole("button", { name: "Chrome control" }), {
      key: "ArrowDown",
    })
    expect(scrollBy).not.toHaveBeenCalled()
    fireEvent.keyDown(document.body, { key: "ArrowDown" })
    expect(scrollBy).toHaveBeenCalledTimes(1)
  })
})

describe("useSauceFeed session page states", () => {
  it("a waiting first page arms the auto-retry instead of erroring", async () => {
    vi.useFakeTimers()
    try {
      mockNext
        .mockResolvedValueOnce({ kind: "waiting", seconds: 5 })
        .mockResolvedValueOnce(first(1))
      mockBatch.mockImplementation(async ({ n }) =>
        batchOf(Array.from({ length: n }, (_, i) => sauce(10 + i))),
      )
      render(<Harness />)
      await act(async () => {})
      expect(hook.waitSeconds).toBe(5)
      expect(hook.error).toBeNull()
      expect(hook.items).toHaveLength(0)

      await act(async () => {
        vi.advanceTimersByTime(5_000)
      })
      await act(async () => {})
      expect(hook.items).toHaveLength(1 + BUFFER_TARGET)
      expect(hook.waitSeconds).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it("an exhausted refill page appends its cards, then holds; retry recovers", async () => {
    mockNext.mockResolvedValueOnce(first(1))
    mockBatch.mockResolvedValueOnce({
      items: [sauce(2)],
      state: "exhausted",
    })
    render(<Harness />)
    await waitFor(() => expect(hook.error).toBe("No new sauce right now."))
    expect(hook.items.map((s) => s.id)).toEqual([1, 2])

    mockBatch.mockImplementation(async ({ n }) =>
      batchOf(Array.from({ length: n }, (_, i) => sauce(10 + i))),
    )
    act(() => hook.retry())
    await waitFor(() => expect(hook.items).toHaveLength(1 + BUFFER_TARGET))
    expect(hook.error).toBeNull()
  })

  it("a waiting refill page with no cards waits out retryAfterSeconds", async () => {
    vi.useFakeTimers()
    try {
      mockNext.mockResolvedValueOnce(first(1))
      mockBatch
        .mockResolvedValueOnce({
          items: [],
          state: "waiting",
          retryAfterSeconds: 7,
        })
        .mockImplementation(async ({ n }) =>
          batchOf(Array.from({ length: n }, (_, i) => sauce(10 + i))),
        )
      render(<Harness />)
      await act(async () => {})
      await act(async () => {})
      expect(hook.waitSeconds).toBe(7)
      expect(hook.error).toBeNull()
      await act(async () => {
        vi.advanceTimersByTime(7_000)
      })
      await act(async () => {})
      expect(hook.items).toHaveLength(1 + BUFFER_TARGET)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("useSauceFeed persisted seen list", () => {
  const seedStorage = (seen: { random: number[]; popular: number[] }) =>
    window.localStorage.setItem(SEEN_STORAGE_KEY, JSON.stringify(seen))

  it("filters IDs persisted from an earlier session", async () => {
    seedStorage({ random: [1], popular: [] })
    // Initial single 1 is persisted-seen, retry lands 2; batch
    // contains persisted 1 again plus fresh — filtered + topped up.
    mockNext.mockResolvedValueOnce(first(1)).mockResolvedValueOnce(first(2))
    mockBatch
      .mockResolvedValueOnce(batchOf([sauce(1), sauce(3), sauce(4), sauce(5)]))
      .mockResolvedValueOnce(batchOf([sauce(6)]))
    render(<Harness />)
    await waitFor(() =>
      expect(hook.items.map((s) => s.id)).toEqual([2, 3, 4, 5, 6]),
    )
    window.dispatchEvent(new Event("pagehide"))
    const stored = JSON.parse(
      window.localStorage.getItem(SEEN_STORAGE_KEY) ?? "{}",
    ) as { nhentai?: { random?: number[] } }
    expect(stored.nhentai?.random).toEqual([1, 2, 3, 4, 5, 6])
  })

  it("persists served IDs under the active mode only", async () => {
    mockFreshFrom(1)
    render(<Harness />)
    await waitFor(() => expect(hook.items).toHaveLength(1 + BUFFER_TARGET))
    window.dispatchEvent(new Event("pagehide"))
    const stored = JSON.parse(
      window.localStorage.getItem(SEEN_STORAGE_KEY) ?? "{}",
    ) as { nhentai?: { random?: number[]; popular?: number[] } }
    expect(stored.nhentai?.random).toEqual([1, 2, 3, 4, 5])
    expect(stored.nhentai?.popular).toEqual([])
  })

  it("keeps the modes' seen lists independent across switches", async () => {
    seedStorage({ random: [], popular: [10] })
    let id = 10
    mockNext.mockImplementation(async () => first(id++))
    mockBatch.mockImplementation(async ({ n }) =>
      batchOf(Array.from({ length: n }, () => sauce(id++))),
    )
    render(<Harness />)
    // Random serves 10 (Popular's list is not Random's) + buffer.
    await waitFor(() => expect(hook.items[0]?.id).toBe(10))
    await waitFor(() => expect(hook.items).toHaveLength(1 + BUFFER_TARGET))

    act(() => hook.switchMode(true))
    await waitFor(() => expect(hook.items).toHaveLength(1 + BUFFER_TARGET))
    // Popular's persisted 10 never appears in its feed.
    expect(hook.items.map((s) => s.id)).not.toContain(10)
  })

  it("exhausted when every initial attempt is persisted-seen", async () => {
    seedStorage({ random: [1, 2, 3], popular: [] })
    mockNext.mockImplementation(async () => first(1))
    mockBatch.mockImplementation(() => hangingBatch())
    render(<Harness />)
    await waitFor(() => expect(hook.error).toBe("No new sauce right now."))
    expect(hook.items).toHaveLength(0)
    expect(mockNext).toHaveBeenCalledTimes(3)
    expect(mockBatch).not.toHaveBeenCalled()
  })

  it("loads normally when localStorage throws on read and write", async () => {
    const getSpy = vi
      .spyOn(Storage.prototype, "getItem")
      .mockImplementation(() => {
        throw new Error("storage denied")
      })
    const setSpy = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new Error("storage denied")
      })
    try {
      mockFreshFrom(1)
      render(<Harness />)
      await waitFor(() => expect(hook.items).toHaveLength(1 + BUFFER_TARGET))
      expect(hook.error).toBeNull()
    } finally {
      getSpy.mockRestore()
      setSpy.mockRestore()
    }
  })
})

describe("useSauceFeed source switching", () => {
  it("switches to hanime, preserves nhentai feed on return", async () => {
    let nhId = 1
    let haId = 5001
    const hanime = (id: number) => ({
      kind: "hanime" as const,
      source: "hanime" as const,
      id,
      slug: `video-${id}`,
      title: `Video ${id}`,
      url: `https://hanime.tv/videos/hentai/video-${id}`,
      posterUrl: `https://img.example/${id}.jpg`,
      coverUrl: null,
      brand: null,
      tags: [],
      views: 10,
      likes: 1,
    })
    mockNext.mockImplementation(async ({ source }) => ({
      kind: "item" as const,
      item: source === "hanime" ? hanime(haId++) : sauce(nhId++),
    }))
    mockBatch.mockImplementation(async ({ n, source }) =>
      batchOf(
        Array.from({ length: n }, () =>
          source === "hanime" ? hanime(haId++) : sauce(nhId++),
        ),
      ),
    )
    render(<Harness />)
    await waitFor(() => expect(hook.items).toHaveLength(1 + BUFFER_TARGET))
    const nhentaiIds = hook.items.map((s) => s.id)
    act(() => hook.switchSource("hanime"))
    await waitFor(() => expect(hook.items).toHaveLength(1 + BUFFER_TARGET))
    expect(hook.source).toBe("hanime")
    expect(hook.items[0].id).toBeGreaterThanOrEqual(5001)
    expect(window.localStorage.getItem("sauce-source")).toBe("hanime")
    act(() => hook.switchSource("nhentai"))
    await waitFor(() =>
      expect(hook.items.map((s) => s.id)).toEqual(nhentaiIds),
    )
  })
})

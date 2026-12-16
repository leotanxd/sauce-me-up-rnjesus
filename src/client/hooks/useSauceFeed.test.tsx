import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { StrictMode } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { Sauce } from "../../shared/api-types"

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
  return {
    ApiError,
    fetchNextSauce: vi.fn(),
    fetchSauceBatch: vi.fn(),
    fetchSaucePages: vi.fn(),
  }
})

import { ApiError, fetchNextSauce, fetchSauceBatch } from "../lib/api"
import { SEEN_STORAGE_KEY } from "../lib/seenSauce"
import { useSauceFeed } from "./useSauceFeed"

const mockNext = vi.mocked(fetchNextSauce)
const mockBatch = vi.mocked(fetchSauceBatch)

const sauce = (id: number): Sauce => ({
  id,
  title: `Sauce ${id}`,
  url: `https://nhentai.net/g/${id}/`,
  firstImageUrl: `https://img.example/${id}.jpg`,
  pageCount: 5,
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
const hanging = () => new Promise<Sauce>(() => {})

/** Standing mock: every /next returns the next fresh sauce. */
function mockFreshFrom(start: number) {
  let id = start
  mockNext.mockImplementation(async () => sauce(id++))
}

let hook!: ReturnType<typeof useSauceFeed>

function Harness() {
  hook = useSauceFeed()
  return <main ref={hook.feedRef} />
}

beforeEach(() => {
  cleanup()
  vi.resetAllMocks()
  // The hook persists its seen set: without a wipe, one test's
  // served IDs would filter the next test's singles.
  window.localStorage.clear()
})

describe("useSauceFeed", () => {
  it("replaces the aborted first cycle under StrictMode instead of deadlocking on loading", async () => {
    let calls = 0
    mockNext.mockImplementation((_mode, signal) => {
      calls += 1
      if (calls === 1) {
        // The first cycle is aborted by StrictMode's simulated
        // unmount; like real fetch, it rejects with AbortError.
        return new Promise<Sauce>((_resolve, reject) => {
          signal?.addEventListener("abort", () => {
            const error = new Error("aborted")
            error.name = "AbortError"
            reject(error)
          })
        })
      }
      return Promise.resolve(sauce(calls))
    })
    render(
      <StrictMode>
        <Harness />
      </StrictMode>,
    )

    // A replacement cycle must start and append; the aborted cycle
    // must not surface an error or demo content.
    await waitFor(() => expect(hook.items.length).toBeGreaterThanOrEqual(1))
    expect(calls).toBeGreaterThanOrEqual(2)
    expect(hook.error).toBeNull()
    expect(hook.loadingMore).toBe(false)
  })

  it("populates items from the initial load, one single at a time", async () => {
    const prefetch = deferred<Sauce>()
    mockNext
      .mockResolvedValueOnce(sauce(1))
      .mockReturnValueOnce(prefetch.promise)
      .mockImplementation(() => hanging())
    render(<Harness />)

    // The first sauce renders the moment its request succeeds —
    // no waiting for a batch to fill.
    await waitFor(() => expect(hook.items).toHaveLength(1))
    // And the prefetch for the next card is already under way.
    await waitFor(() => expect(mockNext).toHaveBeenCalledTimes(2))
    expect(hook.items).toHaveLength(1) // until it resolves
    expect(mockNext.mock.calls[0][0]).toBe("random")

    await act(async () => {
      prefetch.resolve(sauce(2))
    })
    expect(hook.items.map((s) => s.id)).toEqual([1, 2])
    expect(hook.error).toBeNull()
    // The feed no longer touches the batch endpoint at all.
    expect(mockBatch).not.toHaveBeenCalled()
  })

  it("retries already-seen singles within a cycle, without duplicating", async () => {
    mockNext
      .mockResolvedValueOnce(sauce(1)) // initial load
      .mockResolvedValueOnce(sauce(1)) // prefetch attempt 1: already-seen
      .mockResolvedValueOnce(sauce(1)) // attempt 2: already-seen
      .mockResolvedValueOnce(sauce(2)) // attempt 3: fresh — appended
      .mockImplementation(() => hanging())
    render(<Harness />)

    await waitFor(() => expect(hook.items.map((s) => s.id)).toEqual([1, 2]))
    // 1 initial + exactly 3 attempts for the prefetch cycle.
    expect(mockNext).toHaveBeenCalledTimes(4)
    expect(hook.error).toBeNull()
  })

  it("discards a stale load that resolves after a mode switch, and aborts it", async () => {
    const randomLoad = deferred<Sauce>()
    const popularLoad = deferred<Sauce>()
    mockNext
      .mockReturnValueOnce(randomLoad.promise)
      .mockReturnValueOnce(popularLoad.promise)
      .mockImplementation(() => hanging())
    render(<Harness />)
    await waitFor(() => expect(mockNext).toHaveBeenCalledTimes(1))
    expect(mockNext.mock.calls[0][0]).toBe("random")
    const randomSignal = mockNext.mock.calls[0][1] as AbortSignal
    expect(randomSignal.aborted).toBe(false)

    act(() => hook.switchMode(true))
    expect(hook.popular).toBe(true)
    await waitFor(() => expect(mockNext).toHaveBeenCalledTimes(2))
    expect(mockNext.mock.calls[1][0]).toBe("popular")
    // The switch cancelled the in-flight random cycle outright.
    expect(randomSignal.aborted).toBe(true)

    // Its late resolution must be discarded, not appended.
    await act(async () => {
      randomLoad.resolve(sauce(50))
    })
    expect(hook.items).toHaveLength(0)

    await act(async () => {
      popularLoad.resolve(sauce(7))
    })
    expect(hook.items.map((s) => s.id)).toEqual([7])
  })

  it("derives the active index from scroll position for windowing", async () => {
    mockFreshFrom(1)
    render(<Harness />)
    await waitFor(() => expect(hook.items).toHaveLength(2)) // viewed + prefetched

    const el = hook.feedRef.current
    if (!el) throw new Error("feed element not mounted")
    Object.defineProperty(el, "clientHeight", {
      value: 800,
      configurable: true,
    })

    // Advancing into the prefetched card lands a third behind it.
    el.scrollTop = 800
    act(() => hook.onFeedScroll())
    expect(hook.activeIndex).toBe(1)
    await waitFor(() => expect(hook.items).toHaveLength(3))

    el.scrollTop = 1600 // third card at rest (snap multiples)
    act(() => hook.onFeedScroll())
    expect(hook.activeIndex).toBe(2)

    el.scrollTop = 1700 // mid-scroll: still rounds to the nearest card
    act(() => hook.onFeedScroll())
    expect(hook.activeIndex).toBe(2)

    el.scrollTop = 0
    act(() => hook.onFeedScroll())
    expect(hook.activeIndex).toBe(0)
  })

  it("dimmed defaults to false and toggleDim flips it both ways", async () => {
    mockNext.mockResolvedValueOnce(sauce(1)).mockImplementation(() => hanging())
    render(<Harness />)
    await waitFor(() => expect(hook.items).toHaveLength(1))
    expect(hook.dimmed).toBe(false)

    act(() => hook.toggleDim())
    expect(hook.dimmed).toBe(true)

    act(() => hook.toggleDim())
    expect(hook.dimmed).toBe(false)
  })

  it("leaves dimmed as it was across a mode switch", async () => {
    mockNext.mockResolvedValueOnce(sauce(1)).mockImplementation(() => hanging())
    render(<Harness />)
    await waitFor(() => expect(hook.items).toHaveLength(1))

    act(() => hook.toggleDim())
    expect(hook.dimmed).toBe(true)

    mockNext.mockResolvedValueOnce(sauce(2))
    act(() => hook.switchMode(true))
    expect(hook.popular).toBe(true)
    expect(hook.dimmed).toBe(true)
    await waitFor(() => expect(hook.items.map((s) => s.id)).toEqual([2]))
  })

  it("surfaces an exhausted state when every cycle attempt is already-seen, and retry recovers", async () => {
    mockNext
      .mockResolvedValueOnce(sauce(1))
      // Every later single is the same already-seen sauce.
      .mockImplementation(async () => sauce(1))
    render(<Harness />)
    await waitFor(() => expect(hook.items).toHaveLength(1))

    // The prefetch cycle burns its 3 attempts on duplicates and
    // settles in the exhausted state — not silently dead-ended.
    await waitFor(() => expect(hook.error).toBe("No new sauce right now."))
    expect(mockNext).toHaveBeenCalledTimes(4) // 1 initial + 3 attempts
    expect(hook.items).toHaveLength(1)
    expect(hook.loadingMore).toBe(false)

    // Retry (the error pill's button calls this) re-arms and recovers.
    mockNext.mockResolvedValueOnce(sauce(2))
    act(() => hook.retry())
    await waitFor(() => expect(hook.items.map((s) => s.id)).toEqual([1, 2]))
    expect(hook.error).toBeNull()
  })

  it("sets an error on failure and retry() recovers", async () => {
    mockNext
      .mockRejectedValueOnce(new Error("backend down"))
      .mockImplementation(() => hanging())
    render(<Harness />)
    await waitFor(() => expect(hook.error).not.toBeNull())
    expect(hook.items).toHaveLength(0)

    mockNext.mockResolvedValueOnce(sauce(9))
    act(() => hook.retry())
    await waitFor(() => expect(hook.items).toHaveLength(1))
    expect(hook.items[0].id).toBe(9)
    expect(hook.error).toBeNull()
    // The recovery append re-arms the buffer rule: a prefetch for
    // the next card is already in flight (the hanging standing mock).
    await waitFor(() => expect(mockNext).toHaveBeenCalledTimes(3))
  })

  it("ignores arrow keys originating inside a control, scrolls from the body", async () => {
    mockNext.mockResolvedValueOnce(sauce(1)).mockImplementation(() => hanging())
    // A harness with a chrome control for the event to originate
    // from (the plain Harness above has no focusable elements).
    function KeyHarness() {
      hook = useSauceFeed()
      return (
        <main ref={hook.feedRef}>
          <button type="button">Chrome control</button>
        </main>
      )
    }
    render(<KeyHarness />)
    await waitFor(() => expect(hook.items).toHaveLength(1))

    const el = hook.feedRef.current
    if (!el) throw new Error("feed element not mounted")
    const scrollBy = vi.fn()
    el.scrollBy = scrollBy

    // Focus sits on a chrome control: ↓ must not scroll the feed.
    fireEvent.keyDown(screen.getByRole("button", { name: "Chrome control" }), { key: "ArrowDown" })
    expect(scrollBy).not.toHaveBeenCalled()

    // The same key from the page body scrolls as always.
    fireEvent.keyDown(document.body, { key: "ArrowDown" })
    expect(scrollBy).toHaveBeenCalledTimes(1)
  })

  it("keeps already-appended items when a later prefetch fails", async () => {
    mockNext
      .mockResolvedValueOnce(sauce(1))
      .mockResolvedValueOnce(sauce(2))
      .mockImplementation(() => hanging())
    render(<Harness />)
    await waitFor(() => expect(hook.items).toHaveLength(2))

    // Advance into the prefetched card; the next prefetch fails.
    mockNext.mockRejectedValueOnce(new Error("backend down"))
    const el = hook.feedRef.current
    if (!el) throw new Error("feed element not mounted")
    Object.defineProperty(el, "clientHeight", {
      value: 800,
      configurable: true,
    })
    el.scrollTop = 800
    act(() => hook.onFeedScroll())

    await waitFor(() => expect(hook.error).not.toBeNull())
    // Append-on-success is one-way: the failure took nothing back.
    expect(hook.items.map((s) => s.id)).toEqual([1, 2])
    expect(hook.loadingMore).toBe(false)
  })

  it("waits out a 503's Retry-After and auto-retries when it ends", async () => {
    vi.useFakeTimers()
    try {
      mockNext
        .mockResolvedValueOnce(sauce(1))
        .mockRejectedValueOnce(new ApiError(503, "/api/sauce/next", 30))
        .mockImplementation(() => hanging())
      render(<Harness />)
      await act(async () => {})
      await act(async () => {})
      expect(hook.items.map((s) => s.id)).toEqual([1])
      // The waiting state, not an error: the auto-retry is scheduled.
      expect(hook.waitSeconds).toBe(30)
      expect(hook.error).toBeNull()
      expect(mockNext).toHaveBeenCalledTimes(2)

      // Not before the server's window ends…
      await act(async () => {
        vi.advanceTimersByTime(29_999)
      })
      expect(mockNext).toHaveBeenCalledTimes(2)

      // …and the auto-retry fires right at it.
      mockNext.mockResolvedValueOnce(sauce(2))
      await act(async () => {
        vi.advanceTimersByTime(1)
      })
      await act(async () => {})
      expect(mockNext).toHaveBeenCalledTimes(3)
      expect(hook.items.map((s) => s.id)).toEqual([1, 2])
      expect(hook.waitSeconds).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it("a manual retry during a 503 wait fires at once and cancels the timer", async () => {
    vi.useFakeTimers()
    try {
      mockNext
        .mockResolvedValueOnce(sauce(1))
        .mockRejectedValueOnce(new ApiError(503, "/api/sauce/next", 30))
        .mockImplementation(() => hanging())
      render(<Harness />)
      await act(async () => {})
      await act(async () => {})
      expect(hook.waitSeconds).toBe(30)
      expect(mockNext).toHaveBeenCalledTimes(2)

      mockNext.mockResolvedValueOnce(sauce(2))
      act(() => hook.retry()) // no timer advance: it fires NOW
      await act(async () => {})
      expect(mockNext).toHaveBeenCalledTimes(3)
      expect(hook.items.map((s) => s.id)).toEqual([1, 2])
      expect(hook.waitSeconds).toBeNull()

      // The cancelled wait never fires a second retry.
      await act(async () => {
        vi.advanceTimersByTime(60_000)
      })
      expect(mockNext).toHaveBeenCalledTimes(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it("aborts the in-flight cycle on unmount, silently", async () => {
    const prefetch = deferred<Sauce>()
    mockNext
      .mockResolvedValueOnce(sauce(1))
      .mockReturnValueOnce(prefetch.promise)
      .mockImplementation(() => hanging())
    const { unmount } = render(<Harness />)
    await waitFor(() => expect(hook.items).toHaveLength(1))
    await waitFor(() => expect(mockNext).toHaveBeenCalledTimes(2))
    const signal = mockNext.mock.calls[1][1] as AbortSignal
    expect(signal.aborted).toBe(false)

    unmount()
    expect(signal.aborted).toBe(true)

    // A late resolution is discarded without a sound.
    await act(async () => {
      prefetch.resolve(sauce(2))
    })
    expect(mockNext).toHaveBeenCalledTimes(2)
  })

  it("keeps at most one request in flight while advancing rapidly", async () => {
    let inFlight = 0
    let maxInFlight = 0
    const pending: Array<ReturnType<typeof deferred<Sauce>>> = []
    mockNext.mockImplementation(() => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      const d = deferred<Sauce>()
      pending.push(d)
      return d.promise.finally(() => {
        inFlight -= 1
      })
    })
    render(<Harness />)
    await waitFor(() => expect(mockNext).toHaveBeenCalledTimes(1))

    // Card 1 lands; the prefetch for card 2 starts at once.
    await act(async () => {
      pending[0].resolve(sauce(1))
    })
    await waitFor(() => expect(mockNext).toHaveBeenCalledTimes(2))
    expect(hook.items).toHaveLength(1)

    // Advancing (past the loaded end — the index moves, the buffer
    // is short) while the prefetch is in flight starts nothing new.
    const el = hook.feedRef.current
    if (!el) throw new Error("feed element not mounted")
    Object.defineProperty(el, "clientHeight", {
      value: 800,
      configurable: true,
    })
    el.scrollTop = 800
    act(() => hook.onFeedScroll())
    act(() => hook.onFeedScroll())
    await act(async () => {})
    expect(mockNext).toHaveBeenCalledTimes(2)

    // Card 2 lands with the index already on it: the buffer is
    // short again, so exactly one more request starts.
    await act(async () => {
      pending[1].resolve(sauce(2))
    })
    await waitFor(() => expect(mockNext).toHaveBeenCalledTimes(3))
    act(() => hook.onFeedScroll())
    await act(async () => {})
    expect(mockNext).toHaveBeenCalledTimes(3)

    await act(async () => {
      pending[2].resolve(sauce(3))
    })
    expect(hook.items.map((s) => s.id)).toEqual([1, 2, 3])
    expect(maxInFlight).toBe(1)
  })
})

describe("useSauceFeed keyboard load-more", () => {
  // Drive the feed the way the browser does for a ↓ keypress: the
  // key handler scrolls by one viewport, the container's scrollTop
  // advances — clamped at the end of the loaded cards, as mandatory
  // snap clamps it in a real browser — and onFeedScroll (the
  // container's onScroll) derives the new active index. Any
  // prefetch here must come from the buffer rule reacting to the
  // index, never from a scroll sentinel (there is none any more).
  function stubKeyboardScrolling() {
    const el = hook.feedRef.current
    if (!el) throw new Error("feed element not mounted")
    Object.defineProperty(el, "clientHeight", {
      value: 800,
      configurable: true,
    })
    const scrollBy = vi.fn()
    scrollBy.mockImplementation((options?: ScrollToOptions) => {
      const max = (hook.items.length - 1) * 800
      const step = Math.sign(options?.top ?? 0) * 800
      el.scrollTop = Math.max(0, Math.min(el.scrollTop + step, max))
      hook.onFeedScroll()
    })
    el.scrollBy = scrollBy
  }

  const pressDown = () =>
    fireEvent.keyDown(document.body, { key: "ArrowDown" })

  it("fetches another single when ↓ navigation reaches the last loaded card", async () => {
    mockFreshFrom(1)
    render(<Harness />)
    // The steady state: the viewed card + its prefetched successor.
    await waitFor(() => expect(hook.items).toHaveLength(2))
    expect(mockNext).toHaveBeenCalledTimes(2)

    stubKeyboardScrolling()
    pressDown()
    expect(hook.activeIndex).toBe(1) // the prefetched (last) card

    // Entering it consumed the buffer: exactly one new fetch.
    await waitFor(() => expect(hook.items).toHaveLength(3))
    expect(hook.items.map((s) => s.id)).toEqual([1, 2, 3])
    expect(mockNext).toHaveBeenCalledTimes(3)
    expect(hook.error).toBeNull()
  })

  it("does not duplicate the fetch while a prefetch is in flight", async () => {
    mockNext
      .mockResolvedValueOnce(sauce(1))
      .mockResolvedValueOnce(sauce(2))
      .mockImplementation(() => hanging())
    render(<Harness />)
    await waitFor(() => expect(hook.items).toHaveLength(2))
    expect(mockNext).toHaveBeenCalledTimes(2)

    stubKeyboardScrolling()
    const prefetch = deferred<Sauce>()
    mockNext.mockReturnValueOnce(prefetch.promise)
    pressDown()
    expect(hook.activeIndex).toBe(1)
    await waitFor(() => expect(mockNext).toHaveBeenCalledTimes(3))
    expect(hook.loadingMore).toBe(true)

    // More ↓ presses at the end (scroll clamped, index unchanged)
    // and stray scroll events must not start a second fetch: the
    // in-flight guard dedupes every trigger.
    pressDown()
    pressDown()
    act(() => hook.onFeedScroll())
    expect(mockNext).toHaveBeenCalledTimes(3)

    await act(async () => {
      prefetch.resolve(sauce(3))
    })
    expect(hook.items.map((s) => s.id)).toEqual([1, 2, 3])
    expect(mockNext).toHaveBeenCalledTimes(3)
    expect(hook.loadingMore).toBe(false)
  })

  it("does not spin when a prefetch returns only already-seen sauces", async () => {
    mockNext
      .mockResolvedValueOnce(sauce(1))
      .mockResolvedValueOnce(sauce(2))
      // Everything the prefetch draws is already in the feed.
      .mockImplementation(async () => sauce(1))
    render(<Harness />)
    await waitFor(() => expect(hook.items).toHaveLength(2))
    expect(mockNext).toHaveBeenCalledTimes(2)

    stubKeyboardScrolling()
    pressDown()
    expect(hook.activeIndex).toBe(1)

    // The cycle retries internally (3 attempts), appends nothing,
    // and settles in the exhausted terminal state.
    await waitFor(() => expect(mockNext).toHaveBeenCalledTimes(5))
    await waitFor(() => expect(hook.loadingMore).toBe(false))
    expect(hook.items).toHaveLength(2)
    expect(hook.error).toBe("No new sauce right now.")

    // Further ↓ presses change neither index nor items, and the
    // terminal state holds: no new cycle fires.
    pressDown()
    pressDown()
    await act(async () => {})
    expect(mockNext).toHaveBeenCalledTimes(5)
    expect(hook.items).toHaveLength(2)
  })

  it("keeps the error/retry path when a prefetch fails", async () => {
    mockNext
      .mockResolvedValueOnce(sauce(1))
      .mockResolvedValueOnce(sauce(2))
      .mockImplementation(() => hanging())
    render(<Harness />)
    await waitFor(() => expect(hook.items).toHaveLength(2))

    stubKeyboardScrolling()
    mockNext.mockRejectedValueOnce(new Error("backend down"))
    pressDown()
    expect(hook.activeIndex).toBe(1)

    await waitFor(() => expect(hook.error).not.toBeNull())
    expect(hook.loadingMore).toBe(false)
    expect(mockNext).toHaveBeenCalledTimes(3)
    expect(hook.items).toHaveLength(2) // the loaded cards survive

    // Further ↓ presses at the end don't hammer the backend: the
    // failed state is terminal until retry().
    pressDown()
    await act(async () => {})
    expect(mockNext).toHaveBeenCalledTimes(3)

    // The existing retry path still recovers.
    mockNext.mockResolvedValueOnce(sauce(3))
    act(() => hook.retry())
    await waitFor(() => expect(hook.items).toHaveLength(3))
    expect(hook.error).toBeNull()
  })
})

describe("useSauceFeed persisted seen list", () => {
  const seedStorage = (seen: { random: number[]; popular: number[] }) =>
    window.localStorage.setItem(SEEN_STORAGE_KEY, JSON.stringify(seen))

  it("filters IDs persisted from an earlier session, one single at a time", async () => {
    // ID 1 was served before the refresh: the first cycle filters
    // it (a duplicate attempt) and lands on 2; the prefetch behind
    // it lands on 3. Persists are debounced; pagehide flushes.
    seedStorage({ random: [1], popular: [] })
    mockNext
      .mockResolvedValueOnce(sauce(1))
      .mockResolvedValueOnce(sauce(2))
      .mockResolvedValueOnce(sauce(3))
      .mockImplementation(() => hanging())
    render(<Harness />)
    await waitFor(() => expect(hook.items.map((s) => s.id)).toEqual([2, 3]))
    expect(mockNext).toHaveBeenCalledTimes(3)
    window.dispatchEvent(new Event("pagehide"))
    const stored = JSON.parse(
      window.localStorage.getItem(SEEN_STORAGE_KEY) ?? "{}",
    ) as { random?: number[] }
    expect(stored.random).toEqual([1, 2, 3])
  })

  it("persists the IDs it serves, under the active mode only", async () => {
    mockFreshFrom(1)
    render(<Harness />)
    await waitFor(() => expect(hook.items).toHaveLength(2))
    window.dispatchEvent(new Event("pagehide"))
    const stored = JSON.parse(
      window.localStorage.getItem(SEEN_STORAGE_KEY) ?? "{}",
    ) as { random?: number[]; popular?: number[] }
    expect(stored.random).toEqual([1, 2])
    expect(stored.popular).toEqual([])
  })

  it("keeps the modes' seen lists independent across switches", async () => {
    seedStorage({ random: [], popular: [10] })
    // The /next sequence for the whole session, in order: Random
    // serves 10 (not filtered — Popular's list is not Random's)
    // and 11; Popular filters its persisted 10 within the cycle
    // and serves 15, then 16; back on Random, this session's 10 is
    // filtered and the cycle serves 20, then 21.
    const queue = [10, 11, 10, 15, 16, 10, 20, 21]
    mockNext.mockImplementation(() => {
      const id = queue.shift()
      return id === undefined ? hanging() : Promise.resolve(sauce(id))
    })
    render(<Harness />)
    await waitFor(() => expect(hook.items.map((s) => s.id)).toEqual([10, 11]))

    act(() => hook.switchMode(true))
    await waitFor(() => expect(hook.items.map((s) => s.id)).toEqual([15, 16]))

    act(() => hook.switchMode(false))
    await waitFor(() => expect(hook.items.map((s) => s.id)).toEqual([20, 21]))
    expect(queue).toHaveLength(0)
  })

  it("still surfaces the exhausted state when every attempt is persisted-seen", async () => {
    seedStorage({ random: [1, 2, 3], popular: [] })
    mockNext.mockImplementation(async () => sauce(1))
    render(<Harness />)
    await waitFor(() => expect(hook.error).toBe("No new sauce right now."))
    expect(hook.items).toHaveLength(0)
    expect(mockNext).toHaveBeenCalledTimes(3) // exactly the cycle's attempt bound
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
      await waitFor(() => expect(hook.items).toHaveLength(2))
      expect(hook.error).toBeNull()
    } finally {
      getSpy.mockRestore()
      setSpy.mockRestore()
    }
  })
})

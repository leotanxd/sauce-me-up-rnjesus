import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { FeedItem, Sauce } from "../../shared/api-types"

vi.mock("../lib/api", () => {
  // A faithful ApiError stand-in (see useSauceFeed.test.tsx): the
  // hook branches on instanceof + retryAfterSeconds.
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

// Cards page through the load gate; stub it resolved (cache-hot),
// as the card tests do — jsdom's Image never fires load.
vi.mock("../lib/waitForImage", () => ({
  waitForImage: vi.fn(() => Promise.resolve()),
}))

import { ApiError, fetchFeedBatch, fetchFeedFirst, fetchSaucePages } from "../lib/api"
import type { FeedBatchResult, FeedFirstResult } from "../lib/api"
import { waitForImage } from "../lib/waitForImage"
import SauceFeed from "./SauceFeed"

const mockNext = vi.mocked(fetchFeedFirst)
const mockBatch = vi.mocked(fetchFeedBatch)
const mockPages = vi.mocked(fetchSaucePages)
const mockWaitForImage = vi.mocked(waitForImage)

const sauce = (id: number): Sauce => ({
  id,
  title: `Sauce ${id}`,
  url: `https://nhentai.net/g/${id}/`,
  firstImageUrl: `https://img.example/${id}.jpg`,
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

const PAGES = [1, 2, 3, 4, 5].map((n) => `https://img.example/p${n}.jpg`)

const region = (container: HTMLElement) => container.querySelector("[aria-live='polite']")

// Dim is rendered per card (it scrolls with the card), so a loaded
// feed shows one Dim: OFF button per mounted card. Mounted
// neighbour cards are aria-hidden (off-screen treatment), so
// presence checks must include hidden elements — `hidden: true`.
const dimOffButtons = () =>
  screen.getAllByRole("button", { name: "Dim: OFF", hidden: true })

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

/**
 * The settled feed, component view: first card from a single, then
 * one batch fills the deep buffer (5 items); windowing mounts
 * active ±2, so a healthy feed at the top mounts THREE cards
 * (three "Dim: OFF" buttons) — the steady state every count in
 * this file assumes.
 */
function mockSettledFeed() {
  let id = 1
  mockNext.mockImplementation(async () => first(id++))
  mockBatch.mockImplementation(async ({ n }) =>
    batchOf(Array.from({ length: n }, () => sauce(id++))),
  )
}

beforeEach(() => {
  cleanup()
  vi.resetAllMocks()
  window.localStorage.clear()
  // resetAllMocks wipes factory implementations too: re-stub the
  // auxiliaries every card relies on (page lists, the load gate).
  mockPages.mockResolvedValue(PAGES)
  mockWaitForImage.mockImplementation(() => Promise.resolve())
})

afterEach(() => {
  // Tests that freeze time must not leak the fake clock into the
  // next test (vitest does not reset it on its own).
  vi.useRealTimers()
})

describe("SauceFeed live-region announcements", () => {
  it("announces the active mode to screen readers on switch", async () => {
    mockSettledFeed()
    const { container } = render(<SauceFeed />)
    // Viewed card + mounted buffered neighbours.
    await waitFor(() => expect(dimOffButtons()).toHaveLength(3))

    fireEvent.click(screen.getByRole("button", { name: "Popular" }))

    await waitFor(() => expect(region(container)?.textContent).toBe("Popular feed"))
  })

  it("announces a load error to screen readers", async () => {
    mockNext.mockRejectedValue(new Error("backend down"))
    const { container } = render(<SauceFeed />)

    await waitFor(() =>
      expect(region(container)?.textContent).toBe(
        "Could not load sauce. Check your connection and try again.",
      ),
    )
  })
})

describe("SauceFeed main landmark", () => {
  it("labels <main> with the active mode for assistive technology", async () => {
    mockSettledFeed()
    render(<SauceFeed />)
    await waitFor(() => expect(dimOffButtons()).toHaveLength(3))

    expect(screen.getByRole("main", { name: "Random sauce feed" })).toBeTruthy()

    fireEvent.click(screen.getByRole("button", { name: "Popular" }))

    await waitFor(() =>
      expect(screen.getByRole("main", { name: "Popular sauce feed" })).toBeTruthy(),
    )
  })

  it("marks only the current card interactive; neighbour cards are inert", async () => {
    mockSettledFeed()
    render(<SauceFeed />)
    await waitFor(() => expect(dimOffButtons()).toHaveLength(3))

    // Advance one card (windowing mounts a fourth), then scroll
    // back to the top so card 1 is the current one again.
    const main = screen.getByRole("main")
    Object.defineProperty(main, "clientHeight", {
      value: 800,
      configurable: true,
    })
    main.scrollTop = 800
    fireEvent.scroll(main)
    await waitFor(() => expect(document.querySelectorAll("article")).toHaveLength(4))
    main.scrollTop = 0
    fireEvent.scroll(main)
    await waitFor(() => expect(document.querySelectorAll("article")).toHaveLength(3))

    // SauceCard keeps every card's subtree mounted; the current
    // card alone stays in the accessibility tree and tab order.
    const articles = document.querySelectorAll("article")
    expect(articles).toHaveLength(3)
    // React assigns inert as a DOM property (it does not reflect
    // to an attribute in jsdom), so check property-or-attribute.
    const isInert = (el: Element) =>
      (el as HTMLElement).inert === true || el.hasAttribute("inert")
    expect(isInert(articles[0])).toBe(false)
    expect(articles[0].getAttribute("aria-hidden")).toBeNull()
    for (const card of [articles[1], articles[2]]) {
      expect(isInert(card)).toBe(true)
      expect(card.getAttribute("aria-hidden")).toBe("true")
    }
    // The neighbouring cards' buttons are out of the a11y tree, so
    // the role query (visible only) sees only the current card's.
    expect(screen.getAllByRole("button", { name: "Dim: OFF" })).toHaveLength(1)
  })
})

describe("SauceFeed card chrome", () => {
  it("keeps Dim out of the card headers: one Dim control per mounted card, in its column", async () => {
    mockSettledFeed()
    render(<SauceFeed />)
    await waitFor(() => expect(dimOffButtons()).toHaveLength(3))

    // Exactly one Dim per mounted card (the settled feed mounts
    // three), and none of them lives in a card's header bar.
    const headers = document.querySelectorAll("header")
    expect(headers.length).toBe(3)
    for (const header of headers) {
      expect(header.textContent ?? "").not.toContain("Dim")
    }
    for (const button of dimOffButtons()) {
      expect(button.closest("header")).toBeNull()
      expect(button.closest("article")).not.toBeNull()
    }
  })
})

describe("SauceFeed prefetch placeholder", () => {
  it("shows an inline placeholder card — never the old full-screen overlay — while the buffer fill is pending", async () => {
    const fill = deferred<FeedBatchResult>()
    mockNext.mockResolvedValueOnce(first(1))
    mockBatch.mockReturnValueOnce(fill.promise)
    render(<SauceFeed />)
    await waitFor(() => expect(document.querySelectorAll("article")).toHaveLength(1))
    await waitFor(() => expect(mockBatch).toHaveBeenCalledTimes(1))

    // Buffer empty + fill pending: the next slot is a .sauce-card
    // placeholder; the old overlay text is gone.
    expect(screen.queryByText("Generating more sauce…")).toBeNull()
    const placeholder = screen.getByText("Loading next sauce…").closest("div.sauce-card")
    expect(placeholder).not.toBeNull()
    expect(placeholder?.querySelector("article")).toBeNull()
  })

  it("shows the static busy label on the placeholder during a 503 wait, with no error pill", async () => {
    mockNext.mockResolvedValueOnce(first(1))
    mockBatch.mockRejectedValueOnce(new ApiError(503, "/api/feed", 30))
    render(<SauceFeed />)
    await waitFor(() => expect(document.querySelectorAll("article")).toHaveLength(1))

    await waitFor(() =>
      expect(screen.getByText("Source is busy — retrying in ~30s")).toBeTruthy(),
    )
    // A wait is not a failure: no error pill, no Retry button.
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull()
  })

  it("hides the placeholder while the buffer still has cards", async () => {
    mockSettledFeed()
    render(<SauceFeed />)
    await waitFor(() => expect(dimOffButtons()).toHaveLength(3))
    // Buffer full and settled: no loading slot at all.
    expect(screen.queryByText("Loading next sauce…")).toBeNull()
  })

  it("replaces the placeholder with real cards when the fill lands", async () => {
    const fill = deferred<FeedBatchResult>()
    mockNext.mockResolvedValueOnce(first(1))
    mockBatch.mockReturnValueOnce(fill.promise)
    render(<SauceFeed />)
    await waitFor(() => expect(document.querySelectorAll("article")).toHaveLength(1))
    await waitFor(() => expect(screen.getByText("Loading next sauce…")).toBeTruthy())

    await act(async () => {
      fill.resolve(batchOf([sauce(2), sauce(3), sauce(4), sauce(5)]))
    })
    // Buffered cards mount (window ±2) and the placeholder is gone.
    await waitFor(() => expect(document.querySelectorAll("article")).toHaveLength(3))
    expect(screen.queryByText("Loading next sauce…")).toBeNull()
  })
})

describe("SauceFeed mode-switch fade", () => {
  const CARD_SELECTOR = "article, .sauce-card"

  it("holds the old feed visible through the fade, then swaps", async () => {
    vi.useFakeTimers()
    mockSettledFeed()
    render(<SauceFeed />)
    await act(async () => {})
    expect(document.querySelectorAll(CARD_SELECTOR).length).toBeGreaterThan(0)

    fireEvent.click(screen.getByRole("button", { name: "Popular" }))

    // Mid-fade the old cards are still mounted (the fade needs
    // something to fade out), and the incoming mode's first fetch
    // has ALREADY started — it overlaps the fade (Slice D).
    await act(async () => {
      vi.advanceTimersByTime(100)
    })
    expect(document.querySelectorAll(CARD_SELECTOR).length).toBeGreaterThan(0)
    expect(mockNext).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: "popular",
        source: "nhentai",
        signal: expect.any(AbortSignal),
      }),
    )
    const popularCalls = mockNext.mock.calls.filter(
      ([args]) => args.mode === "popular",
    ).length

    // The fade elapses: the switch lands and consumes the
    // prefetch — no second popular single.
    await act(async () => {
      vi.advanceTimersByTime(100)
    })
    expect(
      mockNext.mock.calls.filter(([args]) => args.mode === "popular"),
    ).toHaveLength(popularCalls)
  })

  it("cancels a pending switch when the active mode is clicked again", async () => {
    vi.useFakeTimers()
    mockSettledFeed()
    render(<SauceFeed />)
    await act(async () => {})

    fireEvent.click(screen.getByRole("button", { name: "Popular" }))
    // Still Random during the fade; clicking it again aborts the
    // pending switch.
    fireEvent.click(screen.getByRole("button", { name: "Random" }))
    await act(async () => {
      vi.advanceTimersByTime(500)
    })

    // The original feed is untouched: still settled on random.
    // The popular prefetch that started with the fade was aborted
    // by the cancel click.
    expect(dimOffButtons()).toHaveLength(3)
    const popularCall = mockNext.mock.calls.find(
      ([args]) => args.mode === "popular",
    )
    expect(popularCall).toBeTruthy()
    expect((popularCall?.[0].signal as AbortSignal).aborted).toBe(true)
  })
})

describe("ModeToggle focus ring", () => {
  it("gives the selected mode the white ring and the other the ember ring", async () => {
    mockSettledFeed()
    render(<SauceFeed />)
    await waitFor(() => expect(dimOffButtons()).toHaveLength(3))

    const random = screen.getByRole("button", { name: "Random" })
    const popular = screen.getByRole("button", { name: "Popular" })

    // The selected button (Random at rest) wears the ember fill,
    // so its focus ring is white — an ember ring would vanish on
    // the fill. Both rings are inset (the group clips overflow).
    expect(random.className).toContain("bg-ember")
    expect(random.className).toContain("focus-visible:ring-white")
    expect(popular.className).not.toContain("bg-ember")
    expect(popular.className).toContain("focus-visible:ring-ember")
    for (const button of [random, popular]) {
      expect(button.className).toContain("focus-visible:ring-2")
      expect(button.className).toContain("focus-visible:ring-inset")
    }
  })

  it("moves the fill and white ring to Popular when it becomes the selected mode", async () => {
    mockSettledFeed()
    render(<SauceFeed />)
    await waitFor(() => expect(dimOffButtons()).toHaveLength(3))

    fireEvent.click(screen.getByRole("button", { name: "Popular" }))

    await waitFor(() => {
      const popular = screen.getByRole("button", { name: "Popular" })
      const random = screen.getByRole("button", { name: "Random" })
      expect(popular.className).toContain("bg-ember")
      expect(popular.className).toContain("focus-visible:ring-white")
      expect(random.className).not.toContain("bg-ember")
      expect(random.className).toContain("focus-visible:ring-ember")
    })
  })
})

describe("SauceFeed UI zoom inventory", () => {
  // The chrome groups the Ctrl+Shift+scroll zoom scales as units:
  // the mode toggle, each card's header bar and bottom-right
  // column, and the error pill. Anything chrome-like that mounts
  // outside these groups would escape the zoom.
  it("mounts all chrome inside the .ui-zoom groups (toggle, card header + column)", async () => {
    mockSettledFeed()
    const { container } = render(<SauceFeed />)
    await waitFor(() => expect(dimOffButtons()).toHaveLength(3))

    // Source switcher + mode toggle + filters pill + one column
    // group per mounted card; the settled feed mounts three cards.
    expect(container.querySelectorAll(".ui-zoom")).toHaveLength(6)

    // The toggle group carries both mode buttons.
    const toggle = screen.getByRole("group", { name: "Feed mode" })
    expect(toggle.classList.contains("ui-zoom")).toBe(true)
    expect(toggle.contains(screen.getByRole("button", { name: "Random" }))).toBe(true)
    expect(toggle.contains(screen.getByRole("button", { name: "Popular" }))).toBe(true)

    // The first card holds exactly one zoom group: its right
    // column (brand moved into the source-switcher menu). The
    // image side (tap layer, zoom surface) stays unscaled.
    const firstCard = container.querySelector("article")
    expect(firstCard?.querySelectorAll(".ui-zoom")).toHaveLength(1)

    // The column carries the #number, the title, the page-count
    // line, Dim, and the rail.
    const column = Array.from(firstCard?.querySelectorAll(".ui-zoom") ?? []).find(
      (el) => el.querySelector('button[aria-label="Next page"]'),
    )
    expect(column).toBeTruthy()
    expect(column?.textContent).toContain("#1")
    expect(column?.textContent).toContain("Sauce 1")
    expect(column?.contains(dimOffButtons()[0])).toBe(true)
    const source = column?.querySelector("a")
    expect(source?.getAttribute("href")).toBe("https://nhentai.net/g/1/")
    expect(source?.textContent).not.toContain("Source")
    expect(column?.querySelector('button[aria-label="Previous page"]')).not.toBeNull()
    // The page line fills in once the active card's page list
    // lands (fetched after a ~700 ms dwell).
    await waitFor(
      () => expect(column?.textContent).toContain("Page 1 of 5"),
      { timeout: 3000 },
    )
  })

  it("zooms the UI in on Ctrl+Shift+wheel over the feed", async () => {
    mockSettledFeed()
    render(<SauceFeed />)
    await waitFor(() => expect(dimOffButtons()).toHaveLength(3))

    const main = screen.getByRole("main")
    fireEvent.wheel(main, { ctrlKey: true, shiftKey: true, deltaY: -100 })

    // One standard 100-unit notch in: ×e^0.15 ≈ 1.16 (the
    // exponential step in lib/uiZoom), published on the feed
    // wrapper's --ui-zoom variable (the .ui-zoom groups consume
    // it) and persisted.
    const expected = String(Math.exp(0.15))
    const wrapper = main.parentElement as HTMLElement
    expect(wrapper.style.getPropertyValue("--ui-zoom")).toBe(expected)
    expect(window.localStorage.getItem("sauce-ui-zoom")).toBe(expected)
  })

  it("keeps the error pill inside a .ui-zoom group", async () => {
    mockSettledFeed()
    render(<SauceFeed />)
    await waitFor(() => expect(dimOffButtons()).toHaveLength(3))

    // Fail the refill: advancing drops the buffer below target,
    // the batch rejects, and the error pill raises.
    mockBatch.mockRejectedValueOnce(new Error("backend down"))
    const main = screen.getByRole("main")
    Object.defineProperty(main, "clientHeight", {
      value: 800,
      configurable: true,
    })
    main.scrollTop = 800
    fireEvent.scroll(main)

    const retry = await screen.findByRole("button", { name: "Retry" })
    expect(retry.closest(".ui-zoom")).not.toBeNull()
  })
})

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { FeedItem, Sauce } from "../../shared/api-types"

vi.mock("../lib/api", () => {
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

vi.mock("../lib/waitForImage", () => ({
  waitForImage: vi.fn(() => Promise.resolve()),
}))

import { fetchFeedBatch, fetchFeedFirst, fetchSaucePages } from "../lib/api"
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
const first = (id: number): FeedFirstResult => ({ kind: "item", item: sauce(id) })
const batchOf = (items: FeedItem[]): FeedBatchResult => ({
  items,
  state: "ready",
})
const region = (container: HTMLElement) =>
  container.querySelector("[aria-live='polite']")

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
  window.sessionStorage.clear()
  mockPages.mockResolvedValue([1, 2, 3, 4, 5].map((n) => `https://img.example/p${n}.jpg`))
  mockWaitForImage.mockImplementation(() => Promise.resolve())
})

afterEach(() => {
  vi.useRealTimers()
})

describe("SauceFeed filters", () => {
  it("F opens the panel; Apply refetches narrowed, badges, persists, announces", async () => {
    mockSettledFeed()
    const { container } = render(<SauceFeed />)
    await screen.findByRole("button", { name: "Filters" })

    fireEvent.keyDown(document.body, { key: "f" })
    const dialog = await screen.findByRole("dialog", { name: "Feed filters" })
    expect(dialog).toBeTruthy()
    // Feed behind is inert while the panel is open.
    expect((screen.getByRole("main", { hidden: true }) as HTMLElement).inert).toBe(true)

    const input = screen.getByLabelText("Include tags")
    fireEvent.change(input, { target: { value: "Foo" } })
    fireEvent.keyDown(input, { key: "Enter" })
    fireEvent.click(screen.getByRole("button", { name: "Apply filters" }))

    await waitFor(() =>
      expect(mockNext).toHaveBeenCalledWith(
        expect.objectContaining({ filters: { includeTags: ["foo"] } }),
      ),
    )
    await screen.findByRole("button", { name: "Filters, 1 active" })
    expect(region(container)?.textContent).toBe("Filters applied")
    const stored = JSON.parse(
      window.localStorage.getItem("sauce-filters-v1") ?? "null",
    )
    expect(stored.nhentai.filters.includeTags).toEqual(["foo"])
    expect(stored.hanime.filters.includeTags).toEqual([])
  })

  it("F does not trigger from a focused button; Esc discards", async () => {
    mockSettledFeed()
    render(<SauceFeed />)
    const popular = await screen.findByRole("button", { name: "Popular" })
    popular.focus()
    fireEvent.keyDown(popular, { key: "f" })
    expect(screen.queryByRole("dialog")).toBeNull()

    fireEvent.click(screen.getByRole("button", { name: "Filters" }))
    await screen.findByRole("dialog")
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" })
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
    expect(document.activeElement?.id).toBe("sauce-filters-pill")
  })

  it("exhausted with filters shows Edit/Clear with chrome visible; Clear recovers", async () => {
    let id = 1
    mockNext.mockImplementation(async (args) =>
      args.filters ? { kind: "exhausted" } : first(id++),
    )
    mockBatch.mockImplementation(async ({ n }) =>
      batchOf(Array.from({ length: n }, () => sauce(id++))),
    )
    const { container } = render(<SauceFeed />)
    await screen.findByRole("button", { name: "Filters" })
    fireEvent.click(screen.getByRole("button", { name: "Filters" }))
    const input = await screen.findByLabelText("Include tags")
    fireEvent.change(input, { target: { value: "zzz" } })
    fireEvent.keyDown(input, { key: "Enter" })
    fireEvent.click(screen.getByRole("button", { name: "Apply filters" }))

    await screen.findByText("Nothing matches those filters.")
    expect(screen.getByRole("button", { name: "Edit filters" })).toBeTruthy()
    expect(screen.getByRole("button", { name: "Clear filters" })).toBeTruthy()
    // Chrome stays visible so the filter is fixable from here.
    expect(screen.getByRole("button", { name: "Filters, 1 active" })).toBeTruthy()
    expect(screen.getByRole("button", { name: "Random" })).toBeTruthy()
    expect(region(container)?.textContent).toBe(
      "No matches for those filters",
    )

    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }))
    await waitFor(() =>
      expect(screen.queryByText("Nothing matches those filters.")).toBeNull(),
    )
    await screen.findByRole("button", { name: "Filters" })
    expect(region(container)?.textContent).toBe("Filters cleared")
  })
})

describe("SauceFeed popular window", () => {
  it("sub-pill appears only in Popular; selecting Month refetches + announces", async () => {
    mockSettledFeed()
    const { container } = render(<SauceFeed />)
    await screen.findByRole("button", { name: "Filters" })
    expect(
      screen.queryByRole("button", { name: /Popular window/ }),
    ).toBeNull()

    fireEvent.click(screen.getByRole("button", { name: "Popular" }))
    // Wait for the popular feed to settle (the pill remounts when
    // the empty branch flips to the feed branch; Dim alone could
    // still be the outgoing random feed during the fade).
    await waitFor(() => {
      expect(screen.getByRole("main").getAttribute("aria-label")).toBe(
        "Popular sauce feed",
      )
      expect(screen.getByRole("button", { name: "Dim: OFF" })).toBeTruthy()
    })
    const pill = await screen.findByRole("button", {
      name: "Popular window: Week. Change window",
    })
    fireEvent.click(pill)
    fireEvent.click(
      await screen.findByRole("menuitemradio", { name: "Month" }),
    )

    await waitFor(() =>
      expect(mockNext).toHaveBeenCalledWith(
        expect.objectContaining({ mode: "popular", popularWindow: "month" }),
      ),
    )
    expect(region(container)?.textContent).toBe("Popular this month")
    const stored = JSON.parse(
      window.localStorage.getItem("sauce-filters-v1") ?? "null",
    )
    expect(stored.nhentai.popularWindow).toBe("month")
  })
})

describe("SauceFeed more like this", () => {
  it("pill seeds similarity, chip exits, mode neither-selected", async () => {
    mockSettledFeed()
    const { container } = render(<SauceFeed />)
    const pill = await screen.findByRole("button", {
      name: "More like this #1",
    })
    fireEvent.click(pill)

    await waitFor(() =>
      expect(mockNext).toHaveBeenCalledWith(
        expect.objectContaining({ similarTo: { id: 1 } }),
      ),
    )
    await screen.findByText("Like #1")
    expect(region(container)?.textContent).toBe("More like #1")
    expect(
      screen.getByRole("button", { name: "Random" }).getAttribute("aria-pressed"),
    ).toBe("false")
    expect(
      screen.getByRole("button", { name: "Popular" }).getAttribute("aria-pressed"),
    ).toBe("false")

    fireEvent.click(screen.getByRole("button", { name: "Exit more like this" }))
    await waitFor(() => expect(screen.queryByText("Like #1")).toBeNull())
    expect(region(container)?.textContent).toBe("Random feed")
  })

  it("M seeds from the current card; Random exits", async () => {
    mockSettledFeed()
    render(<SauceFeed />)
    await screen.findByRole("button", { name: "More like this #1" })
    fireEvent.keyDown(document.body, { key: "m" })
    await screen.findByText("Like #1")
    fireEvent.click(screen.getByRole("button", { name: "Random" }))
    await waitFor(() => expect(screen.queryByText("Like #1")).toBeNull())
  })

  it("dim hides the chrome including Filters, and F stays inert", async () => {
    mockSettledFeed()
    render(<SauceFeed />)
    const dim = await screen.findByRole("button", { name: "Dim: OFF" })
    fireEvent.click(dim)
    const filters = screen.getByRole("button", {
      name: "Filters",
      hidden: true,
    })
    expect(filters.closest("[data-feed-chrome]")?.className).toContain(
      "invisible",
    )
    fireEvent.keyDown(document.body, { key: "f" })
    expect(screen.queryByRole("dialog")).toBeNull()
  })
})

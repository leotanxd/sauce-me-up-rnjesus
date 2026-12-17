import { beforeEach, describe, expect, it } from "vitest"
import {
  FILTERS_STORAGE_KEY,
  activeFilterCount,
  channelKey,
  defaultFilters,
  filterSummaryChips,
  isNarrowedChannel,
  loadFilters,
  normalizeTag,
  sanitizeFilters,
  sanitizeFiltersBySource,
  saveFilters,
  toWireFilters,
  type ChannelIdentity,
} from "./filters"

beforeEach(() => {
  window.localStorage.clear()
})

describe("sanitizeFilters", () => {
  it("defaults nhentai to english and hanime to no language", () => {
    expect(defaultFilters("nhentai")).toEqual({
      includeTags: [],
      excludeTags: [],
      language: "english",
    })
    expect(sanitizeFilters({}, "hanime")).toEqual({
      includeTags: [],
      excludeTags: [],
    })
    expect(sanitizeFilters({ language: "klingon" }, "nhentai").language).toBe(
      "english",
    )
  })

  it("drops unknown keys and fields that do not apply to the source", () => {
    const hanime = sanitizeFilters(
      {
        includeTags: ["a"],
        language: "japanese",
        minPages: 5,
        artist: "x",
        brand: " Studio ",
        bogus: true,
      },
      "hanime",
    )
    expect(hanime).toEqual({
      includeTags: ["a"],
      excludeTags: [],
      brand: "Studio",
    })
    const nhentai = sanitizeFilters({ brand: "Studio" }, "nhentai")
    expect(nhentai.brand).toBeUndefined()
  })

  it("normalizes, dedupes and caps tags; exclusion wins conflicts", () => {
    const filters = sanitizeFilters(
      {
        includeTags: ["  Foo   Bar ", "foo bar", "both", 42, ""],
        excludeTags: ["BOTH", "nope"],
      },
      "nhentai",
    )
    expect(filters.includeTags).toEqual(["foo bar"])
    expect(filters.excludeTags).toEqual(["both", "nope"])
    const many = sanitizeFilters(
      { includeTags: Array.from({ length: 15 }, (_, i) => `t${i}`) },
      "nhentai",
    )
    expect(many.includeTags).toHaveLength(10)
  })

  it("clamps page bounds and drops an inverted range", () => {
    expect(
      sanitizeFilters({ minPages: 0, maxPages: 5000 }, "nhentai"),
    ).toMatchObject({ minPages: 1, maxPages: 999 })
    const inverted = sanitizeFilters({ minPages: 60, maxPages: 20 }, "nhentai")
    expect(inverted.minPages).toBeUndefined()
    expect(inverted.maxPages).toBeUndefined()
  })

  it("normalizeTag trims, collapses and lowercases", () => {
    expect(normalizeTag("  A   B ")).toBe("a b")
  })
})

describe("activeFilterCount / toWireFilters", () => {
  it("default filters count zero and send no wire object", () => {
    expect(activeFilterCount(defaultFilters("nhentai"), "nhentai")).toBe(0)
    expect(toWireFilters(defaultFilters("nhentai"), "nhentai")).toBeUndefined()
    expect(toWireFilters(defaultFilters("hanime"), "hanime")).toBeUndefined()
  })

  it("counts tags, non-default language, page range once, text fields", () => {
    const filters = sanitizeFilters(
      {
        includeTags: ["a", "b"],
        excludeTags: ["c"],
        language: "japanese",
        minPages: 20,
        maxPages: 60,
        artist: "someone",
      },
      "nhentai",
    )
    expect(activeFilterCount(filters, "nhentai")).toBe(6)
    expect(toWireFilters(filters, "nhentai")).toEqual({
      includeTags: ["a", "b"],
      excludeTags: ["c"],
      language: "japanese",
      minPages: 20,
      maxPages: 60,
      artist: "someone",
    })
  })
})

describe("channel identity", () => {
  const base: ChannelIdentity = {
    source: "nhentai",
    mode: "random",
    filters: defaultFilters("nhentai"),
    popularWindow: "week",
    similarTo: null,
  }

  it("default channel keeps the historic key and is not narrowed", () => {
    expect(channelKey(base)).toBe("nhentai:random")
    expect(isNarrowedChannel(base)).toBe(false)
    // A stored non-default window does not split random mode.
    expect(channelKey({ ...base, popularWindow: "month" })).toBe(
      "nhentai:random",
    )
    expect(
      channelKey({ ...base, mode: "popular", popularWindow: "week" }),
    ).toBe("nhentai:popular")
  })

  it("filters, popular window and similar each narrow the channel", () => {
    const filtered = {
      ...base,
      filters: sanitizeFilters({ includeTags: ["a"] }, "nhentai"),
    }
    expect(isNarrowedChannel(filtered)).toBe(true)
    expect(channelKey(filtered)).not.toBe("nhentai:random")
    expect(
      isNarrowedChannel({ ...base, mode: "popular", popularWindow: "month" }),
    ).toBe(true)
    expect(isNarrowedChannel({ ...base, similarTo: { id: 7 } })).toBe(true)
    // Window is not sent alongside a similarity seed.
    expect(
      channelKey({
        ...base,
        mode: "popular",
        popularWindow: "month",
        similarTo: { id: 7 },
      }),
    ).toBe(
      channelKey({ ...base, mode: "popular", similarTo: { id: 7 } }),
    )
  })
})

describe("persistence", () => {
  it("round-trips per source including the window", () => {
    const record = sanitizeFiltersBySource({
      nhentai: {
        filters: { includeTags: ["a"], language: "korean" },
        popularWindow: "month",
      },
      hanime: { filters: { brand: "Studio" }, popularWindow: "bogus" },
    })
    saveFilters(record)
    const loaded = loadFilters()
    expect(loaded.nhentai.filters.includeTags).toEqual(["a"])
    expect(loaded.nhentai.filters.language).toBe("korean")
    expect(loaded.nhentai.popularWindow).toBe("month")
    expect(loaded.hanime.filters.brand).toBe("Studio")
    expect(loaded.hanime.popularWindow).toBe("week")
  })

  it("corrupt storage degrades to defaults", () => {
    window.localStorage.setItem(FILTERS_STORAGE_KEY, "{nope")
    expect(loadFilters().nhentai.popularWindow).toBe("week")
    window.localStorage.setItem(
      FILTERS_STORAGE_KEY,
      JSON.stringify({ nhentai: "junk", hanime: { filters: [1] } }),
    )
    expect(loadFilters().hanime.filters).toEqual({
      includeTags: [],
      excludeTags: [],
    })
  })
})

describe("filterSummaryChips", () => {
  it("summarizes similar, tags, language and pages", () => {
    const filters = sanitizeFilters(
      {
        includeTags: ["a"],
        excludeTags: ["b"],
        language: "japanese",
        minPages: 20,
        maxPages: 60,
        artist: "someone",
      },
      "nhentai",
    )
    expect(filterSummaryChips(filters, "nhentai", { id: 9 })).toEqual([
      "Like #9",
      "a",
      "not b",
      "Japanese",
      "20–60 pages",
      "artist: someone",
    ])
  })
})

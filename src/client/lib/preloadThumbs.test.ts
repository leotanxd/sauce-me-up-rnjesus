import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("./waitForImage", () => ({ waitForImage: vi.fn(async () => {}) }))

import { waitForImage } from "./waitForImage"
import { preloadThumbs, resetPreloadThumbsForTests } from "./preloadThumbs"

const mockWait = vi.mocked(waitForImage)

beforeEach(() => {
  vi.resetAllMocks()
  mockWait.mockResolvedValue(undefined)
  resetPreloadThumbsForTests()
  Object.defineProperty(window.navigator, "connection", {
    value: undefined,
    configurable: true,
  })
})

describe("preloadThumbs", () => {
  it("preloads each URL once, deduped across calls", async () => {
    preloadThumbs(["https://img.example/1.jpg", "https://img.example/2.jpg"])
    preloadThumbs(["https://img.example/1.jpg", null, undefined])
    await vi.waitFor(() => expect(mockWait).toHaveBeenCalledTimes(2))
    preloadThumbs(["https://img.example/1.jpg"])
    await Promise.resolve()
    expect(mockWait).toHaveBeenCalledTimes(2)
  })

  it("caps concurrency at 3", async () => {
    const resolvers: Array<() => void> = []
    mockWait.mockImplementation(
      () => new Promise<void>((resolve) => resolvers.push(resolve)),
    )
    preloadThumbs([1, 2, 3, 4, 5].map((i) => `https://img.example/${i}.jpg`))
    await Promise.resolve()
    expect(mockWait).toHaveBeenCalledTimes(3)
    resolvers[0]()
    await vi.waitFor(() => expect(mockWait).toHaveBeenCalledTimes(4))
    resolvers.forEach((r) => r())
  })

  it("skips entirely under Data Saver", async () => {
    Object.defineProperty(window.navigator, "connection", {
      value: { saveData: true },
      configurable: true,
    })
    preloadThumbs(["https://img.example/1.jpg"])
    await Promise.resolve()
    expect(mockWait).not.toHaveBeenCalled()
  })
})

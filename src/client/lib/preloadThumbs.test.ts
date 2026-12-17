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

describe("preloadThumbs priority + generation + idle tail", () => {
  const url = (n: number) => `https://img.example/${n}.jpg`

  /** waitForImage that parks until released, recording start order. */
  function parking() {
    const started: string[] = []
    const resolvers = new Map<string, () => void>()
    mockWait.mockImplementation(
      (u: string) =>
        new Promise<void>((resolve) => {
          started.push(u)
          resolvers.set(u, resolve)
        }),
    )
    return { started, release: (u: string) => resolvers.get(u)?.() }
  }

  it("near cards jump the queue ahead of the far tail", async () => {
    const { started, release } = parking()
    // Fill all 3 slots, queue distances 4..6.
    preloadThumbs([url(1), url(2), url(3), url(4), url(5), url(6)])
    expect(started).toEqual([url(1), url(2), url(3)])
    // A nearer card arrives in a later call (distance 1).
    preloadThumbs([url(7)])
    release(url(1))
    await vi.waitFor(() => expect(started).toContain(url(7)))
    // url(4) (distance 4) still queued behind it.
    expect(started).not.toContain(url(4))
  })

  it("a new generation flushes the old feed's queued decodes", async () => {
    const { started, release } = parking()
    preloadThumbs([url(1), url(2), url(3), url(4), url(5)], 0)
    expect(started).toEqual([url(1), url(2), url(3)])
    // Mode switch: gen 1 replaces the desired set entirely.
    preloadThumbs([url(10), url(11)], 1)
    release(url(1))
    await vi.waitFor(() => expect(started).toContain(url(10)))
    release(url(2))
    await vi.waitFor(() => expect(started).toContain(url(11)))
    // The old feed's queued tail never decoded.
    expect(started).not.toContain(url(4))
    expect(started).not.toContain(url(5))
  })

  it("within a generation, entries leaving the desired set are dropped", async () => {
    const { started, release } = parking()
    preloadThumbs([url(1), url(2), url(3), url(4), url(5)], 0)
    // Velocity dropped: the far tail is no longer desired.
    preloadThumbs([url(1), url(2), url(3)], 0)
    release(url(1))
    release(url(2))
    release(url(3))
    await Promise.resolve()
    await Promise.resolve()
    expect(started).toEqual([url(1), url(2), url(3)])
  })

  it("the far tail (distance > 4) waits for an idle slot", async () => {
    // Capture the idle callback instead of letting jsdom fire it.
    const idle: { callback: (() => void) | null } = { callback: null }
    Object.defineProperty(window, "requestIdleCallback", {
      value: (cb: () => void) => {
        idle.callback = cb
      },
      configurable: true,
    })
    try {
      const { started, release } = parking()
      preloadThumbs([url(1), url(2), url(3), url(4), url(5), url(6)])
      expect(started).toEqual([url(1), url(2), url(3)])
      release(url(1))
      await vi.waitFor(() => expect(started).toContain(url(4)))
      // Slots free up, but 5/6 are idle-pending: not started yet.
      release(url(2))
      release(url(3))
      await Promise.resolve()
      await Promise.resolve()
      expect(started).not.toContain(url(5))
      // Idle slot arrives: the tail decodes.
      expect(idle.callback).not.toBeNull()
      idle.callback?.()
      expect(started).toContain(url(5))
      expect(started).toContain(url(6))
    } finally {
      Object.defineProperty(window, "requestIdleCallback", {
        value: undefined,
        configurable: true,
      })
    }
  })
})

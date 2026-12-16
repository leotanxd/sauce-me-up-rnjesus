import { act, cleanup, render } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import LoadingGirl, { LOADING_VIDEO_DELAY_MS } from "./LoadingGirl"

beforeEach(() => vi.useFakeTimers())
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe("LoadingGirl deferred video", () => {
  it("renders poster only first; video mounts after the delay", () => {
    const { container } = render(<LoadingGirl label="Loading…" />)
    expect(container.querySelector("video")).toBeNull()
    expect(container.querySelector("img")?.getAttribute("src")).toBe(
      "/loading-girl-poster.jpg",
    )
    act(() => {
      vi.advanceTimersByTime(LOADING_VIDEO_DELAY_MS)
    })
    const video = container.querySelector("video")
    expect(video?.getAttribute("src")).toBe("/loading-girl-v1.mp4")
    expect(video?.getAttribute("poster")).toBe("/loading-girl-poster.jpg")
  })

  it("unmount before the delay never mounts the video", () => {
    const { container, unmount } = render(<LoadingGirl label="Loading…" />)
    unmount()
    act(() => {
      vi.advanceTimersByTime(LOADING_VIDEO_DELAY_MS * 2)
    })
    expect(container.querySelector("video")).toBeNull()
  })
})

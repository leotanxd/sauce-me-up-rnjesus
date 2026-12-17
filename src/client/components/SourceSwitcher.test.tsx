import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { HanimeItem } from "../../shared/api-types"
import { loadSource, saveSource } from "../lib/source"
import HanimeCard from "./HanimeCard"
import SourceSwitcher from "./SourceSwitcher"

beforeEach(() => {
  cleanup()
  window.localStorage.clear()
  vi.restoreAllMocks()
})

describe("SourceSwitcher", () => {
  it("opens menu, selects hanime, persists source", () => {
    const onSwitch = vi.fn()
    render(<SourceSwitcher source="nhentai" onSwitch={onSwitch} />)
    fireEvent.click(screen.getByRole("button", { name: /Source: nhentai/ }))
    expect(screen.getByRole("menu")).toBeTruthy()
    fireEvent.click(screen.getByRole("menuitemradio", { name: /hanime/ }))
    expect(onSwitch).toHaveBeenCalledWith("hanime")
    saveSource("hanime")
    expect(loadSource()).toBe("hanime")
  })

  it("invalid stored source falls back to nhentai; Esc closes", () => {
    window.localStorage.setItem("sauce-source", "bogus")
    expect(loadSource()).toBe("nhentai")
    render(<SourceSwitcher source="hanime" onSwitch={vi.fn()} />)
    fireEvent.click(screen.getByRole("button", { name: /Source: hanime/ }))
    fireEvent.keyDown(document, { key: "Escape" })
    expect(screen.queryByRole("menu")).toBeNull()
  })
})

const item: HanimeItem = {
  kind: "hanime",
  source: "hanime",
  id: 5001,
  slug: "stub-video-5001",
  title: "Stub Video 5001 Extra Words Here",
  url: "https://hanime.tv/videos/hentai/stub-video-5001",
  posterUrl: "https://img.example/poster.jpg",
  coverUrl: "https://img.example/cover.jpg",
  brand: "Stub Studio",
  tags: ["stub", "test"],
  views: 1_200_000,
  likes: 10,
}

describe("HanimeCard", () => {
  it("tap toggles blur both ways, never opens hanime.tv", () => {
    const onToggleBlur = vi.fn()
    const open = vi.spyOn(window, "open").mockImplementation(() => null)
    const { rerender } = render(
      <HanimeCard
        item={item}
        blurred={true}
        onToggleBlur={onToggleBlur}
        dimmed={false}
        onToggleDim={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByRole("button", { name: "Reveal poster" }))
    expect(onToggleBlur).toHaveBeenCalled()
    expect(open).not.toHaveBeenCalled()
    rerender(
      <HanimeCard
        item={item}
        blurred={false}
        onToggleBlur={onToggleBlur}
        dimmed={false}
        onToggleDim={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByRole("button", { name: "Blur poster" }))
    expect(onToggleBlur).toHaveBeenCalledTimes(2)
    expect(open).not.toHaveBeenCalled()
    expect(screen.getByText(/1\.2M views/)).toBeTruthy()
    expect(screen.queryByRole("link", { name: /Watch/ })).toBeNull()
    const src = screen.getByRole("link", { name: /Source/ })
    expect(src.getAttribute("rel")).toContain("noopener")
  })
})

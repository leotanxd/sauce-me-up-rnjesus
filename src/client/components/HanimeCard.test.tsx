import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { HanimeItem } from "../../shared/api-types"

vi.mock("../lib/waitForImage", () => ({
  waitForImage: vi.fn(() => Promise.resolve()),
}))

import HanimeCard from "./HanimeCard"

const item: HanimeItem = {
  kind: "hanime",
  source: "hanime",
  id: 31,
  slug: "video-31",
  title: "Video 31",
  url: "https://hanime.tv/videos/hentai/video-31",
  posterUrl: "https://img.example/31-poster.jpg",
  coverUrl: "https://img.example/31-cover.jpg",
  brand: null,
  tags: [],
  views: 10,
  likes: 1,
  blurUrl: "https://sauce.example/api/img/blur/31",
  cardUrl: "https://sauce.example/api/img/card/31",
}

const img = (container: HTMLElement) =>
  container.querySelector("img.sauce-img") as HTMLImageElement

function renderCard(blurred: boolean, value: HanimeItem = item) {
  return render(
    <HanimeCard
      item={value}
      blurred={blurred}
      onToggleBlur={() => {}}
      dimmed={false}
      onToggleDim={() => {}}
    />,
  )
}

afterEach(() => {
  cleanup()
})

describe("HanimeCard image variants", () => {
  it("blurred renders blurUrl with no CSS filter class", () => {
    const { container } = renderCard(true)
    expect(img(container).src).toBe(item.blurUrl)
    expect(img(container).className).toContain("is-blurred-pre")
  })

  it("blurUrl error falls back to the direct poster, then the panel", () => {
    const { container } = renderCard(true)
    fireEvent.error(img(container))
    expect(img(container).src).toBe(item.coverUrl)
    expect(img(container).className).toContain("is-blurred")
    expect(screen.queryByText("This poster didn't load.")).toBeNull()
    fireEvent.error(img(container))
    expect(screen.getByText("This poster didn't load.")).not.toBeNull()
  })

  it("revealed renders cardUrl immediately, then swaps to the poster", async () => {
    const { container, rerender } = renderCard(true)
    rerender(
      <HanimeCard
        item={item}
        blurred={false}
        onToggleBlur={() => {}}
        dimmed={false}
        onToggleDim={() => {}}
      />,
    )
    expect(img(container).src).toBe(item.cardUrl)
    await waitFor(() => expect(img(container).src).toBe(item.coverUrl))
  })

  it("without variants, blurred uses the poster + CSS blur", () => {
    const { container } = renderCard(true, {
      ...item,
      blurUrl: undefined,
      cardUrl: undefined,
    })
    expect(img(container).src).toBe(item.coverUrl)
    expect(img(container).className).toContain("is-blurred")
    expect(img(container).className).not.toContain("is-blurred-pre")
  })
})

describe("HanimeCard action buttons (thumb-zone rail)", () => {
  it("no Watch button; Source/Dim/heart icon-only, uniform, press-feedback", () => {
    renderCard(true)
    expect(screen.queryByRole("link", { name: /Watch/ })).toBeNull()
    const heart = screen.getByRole("button", { name: /Like #31/ })
    expect(heart.className).toContain("btn-uniform")
    const source = screen.getByRole("link", { name: /Source/ })
    expect(source.className).toContain("btn-uniform")
    expect(source.className).toContain("btn-press")
    expect(source.textContent).not.toContain("Source")
    const dim = screen.getByRole("button", { name: "Dim: OFF" })
    expect(dim.getAttribute("aria-pressed")).toBe("false")
    expect(dim.className).toContain("btn-uniform")
    expect(dim.textContent).not.toContain("Dim")
  })

  it("dimmed exit is discoverable: icon at near-full opacity", () => {
    const onToggleDim = vi.fn()
    render(
      <HanimeCard
        item={item}
        blurred={true}
        onToggleBlur={() => {}}
        dimmed={true}
        onToggleDim={onToggleDim}
      />,
    )
    const dim = screen.getByRole("button", { name: "Dim: ON — show UI" })
    expect(dim.getAttribute("aria-pressed")).toBe("true")
    expect(dim.textContent).not.toContain("Show UI")
    expect(dim.className).toContain("opacity-90")
    expect(dim.className).not.toMatch(/(^|\s)opacity-40(\s|$)/)
    fireEvent.click(dim)
    expect(onToggleDim).toHaveBeenCalledTimes(1)
  })
})

describe("HanimeCard title expansion", () => {
  it("expands full title + tags upward: same width, height auto, no scroll", () => {
    const long = {
      ...item,
      title: "One two three four five six seven eight nine ten",
      tags: ["alpha", "beta"],
    }
    renderCard(true, long)
    const toggle = screen.getByRole("button", { name: "One two three four …" })
    expect(toggle.getAttribute("aria-expanded")).toBe("false")
    fireEvent.click(toggle)
    const panel = screen.getByRole("button", { name: "Collapse title" })
    expect(panel.getAttribute("aria-expanded")).toBe("true")
    expect(panel.className).toContain("w-full")
    expect(panel.className).toContain("h-auto")
    expect(panel.className).not.toContain("overflow-y-auto")
    expect(panel.className).not.toContain("max-h-")
    expect(panel.className).not.toContain("btn-uniform-height")
    expect(screen.getByText(long.title)).not.toBeNull()
    expect(screen.getByText("alpha")).not.toBeNull()
    fireEvent.click(panel)
    expect(
      screen.getByRole("button", { name: "One two three four …" }),
    ).not.toBeNull()
  })
})

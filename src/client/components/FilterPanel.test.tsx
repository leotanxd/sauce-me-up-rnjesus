import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import FilterPanel, { FiltersPill } from "./FilterPanel"
import PopularWindow from "./PopularWindow"
import { defaultFilters, sanitizeFilters } from "../lib/filters"

afterEach(() => {
  cleanup()
  document.body.innerHTML = ""
})

function renderPanel(
  overrides: Partial<Parameters<typeof FilterPanel>[0]> = {},
) {
  const onApply = vi.fn()
  const onClose = vi.fn()
  const utils = render(
    <FilterPanel
      source="nhentai"
      filters={defaultFilters("nhentai")}
      onApply={onApply}
      onClose={onClose}
      {...overrides}
    />,
  )
  return { ...utils, onApply, onClose }
}

function addTag(label: string, value: string) {
  const input = screen.getByLabelText(label)
  fireEvent.change(input, { target: { value } })
  fireEvent.keyDown(input, { key: "Enter" })
}

describe("FiltersPill", () => {
  it("shows the count badge and announces active filters", () => {
    render(<FiltersPill count={3} expanded={false} onClick={() => {}} />)
    const pill = screen.getByRole("button", { name: "Filters, 3 active" })
    expect(pill.textContent).toContain("3")
    expect(pill.getAttribute("aria-haspopup")).toBe("dialog")
  })

  it("is icon-only at every width, uniform size, word kept in aria/title", () => {
    render(<FiltersPill count={0} expanded={false} onClick={() => {}} />)
    const pill = screen.getByRole("button", { name: "Filters" })
    expect(pill.textContent).not.toContain("Filters")
    expect(pill.className).toContain("btn-uniform")
    expect(pill.getAttribute("title")).toBe("Filters")
  })
})

describe("FilterPanel staging", () => {
  it("stages edits and only applies on Apply", () => {
    const { onApply, onClose } = renderPanel()
    addTag("Include tags", "Foo")
    addTag("Exclude tags", "bar")
    fireEvent.click(screen.getByLabelText("Japanese"))
    expect(onApply).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button", { name: "Apply filters" }))
    expect(onApply).toHaveBeenCalledWith(
      expect.objectContaining({
        includeTags: ["foo"],
        excludeTags: ["bar"],
        language: "japanese",
      }),
    )
    expect(onClose).not.toHaveBeenCalled()
  })

  it("backdrop tap and Esc discard staged edits", () => {
    const { onApply, onClose } = renderPanel()
    addTag("Include tags", "foo")
    fireEvent.click(screen.getByTestId("filter-backdrop"))
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onApply).not.toHaveBeenCalled()

    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" })
    expect(onClose).toHaveBeenCalledTimes(2)
    expect(onApply).not.toHaveBeenCalled()
  })

  it("adding a tag to one list removes it from the other", () => {
    const { onApply } = renderPanel()
    addTag("Exclude tags", "foo")
    addTag("Include tags", "foo")
    expect(
      screen.queryByRole("button", { name: "Remove exclude tag foo" }),
    ).toBeNull()
    expect(
      screen.getByRole("button", { name: "Remove include tag foo" }),
    ).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "Apply filters" }))
    expect(onApply).toHaveBeenCalledWith(
      expect.objectContaining({ includeTags: ["foo"], excludeTags: [] }),
    )
  })

  it("caps each tag list at 10", () => {
    renderPanel({
      filters: sanitizeFilters(
        { includeTags: Array.from({ length: 10 }, (_, i) => `t${i}`) },
        "nhentai",
      ),
    })
    const input = screen.getByLabelText("Include tags") as HTMLInputElement
    expect(input.disabled).toBe(true)
  })

  it("page presets set min/max; inverted range blocks Apply", () => {
    const { onApply } = renderPanel()
    fireEvent.click(screen.getByRole("button", { name: "20–60" }))
    expect(
      (screen.getByLabelText("Minimum pages") as HTMLInputElement).value,
    ).toBe("20")
    expect(
      (screen.getByLabelText("Maximum pages") as HTMLInputElement).value,
    ).toBe("60")
    fireEvent.change(screen.getByLabelText("Minimum pages"), {
      target: { value: "90" },
    })
    expect(screen.getByRole("alert").textContent).toContain("must not exceed")
    expect(
      (screen.getByRole("button", { name: "Apply filters" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true)
    fireEvent.click(screen.getByRole("button", { name: "Apply filters" }))
    expect(onApply).not.toHaveBeenCalled()
  })

  it("Clear all stages defaults; Apply then sends them", () => {
    const { onApply } = renderPanel({
      filters: sanitizeFilters(
        { includeTags: ["a"], language: "korean", artist: "x" },
        "nhentai",
      ),
    })
    fireEvent.click(screen.getByRole("button", { name: "Clear all" }))
    expect(
      screen.queryByRole("button", { name: "Remove include tag a" }),
    ).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Apply filters" }))
    expect(onApply).toHaveBeenCalledWith(defaultFilters("nhentai"))
  })

  it("hanime panel has tag/brand only — no language or pages", () => {
    renderPanel({ source: "hanime", filters: defaultFilters("hanime") })
    expect(screen.getByLabelText("Brand")).toBeTruthy()
    expect(screen.queryByText("Language")).toBeNull()
    expect(screen.queryByText("Page count")).toBeNull()
    expect(screen.queryByLabelText("Artist")).toBeNull()
  })

  it("nhentai panel has artist/group/parody/character, no brand", () => {
    renderPanel()
    for (const label of ["Artist", "Group", "Parody", "Character"]) {
      expect(screen.getByLabelText(label)).toBeTruthy()
    }
    expect(screen.queryByLabelText("Brand")).toBeNull()
  })
})

describe("FilterPanel focus + inert", () => {
  it("inerts the feed, traps Tab, and returns focus to the pill", () => {
    const main = document.createElement("main")
    document.body.appendChild(main)
    const onClose = vi.fn()
    const { rerender } = render(
      <>
        <FiltersPill count={0} expanded onClick={() => {}} />
        <FilterPanel
          source="nhentai"
          filters={defaultFilters("nhentai")}
          onApply={() => {}}
          onClose={onClose}
        />
      </>,
    )
    expect(main.inert).toBe(true)
    const dialog = screen.getByRole("dialog")
    expect(document.activeElement).toBe(dialog)

    // Tab from the last focusable wraps to the first.
    const apply = screen.getByRole("button", { name: "Apply filters" })
    apply.focus()
    fireEvent.keyDown(dialog, { key: "Tab" })
    expect(document.activeElement).not.toBe(apply)
    expect(dialog.contains(document.activeElement)).toBe(true)

    rerender(<FiltersPill count={0} expanded={false} onClick={() => {}} />)
    expect(main.inert).toBe(false)
    expect(document.activeElement?.id).toBe("sauce-filters-pill")
    main.remove()
  })
})

describe("PopularWindow", () => {
  it("shows the current window and selects via radio menu", () => {
    const onChange = vi.fn()
    render(<PopularWindow value="week" onChange={onChange} />)
    const pill = screen.getByRole("button", {
      name: "Popular window: Week. Change window",
    })
    fireEvent.click(pill)
    const month = screen.getByRole("menuitemradio", { name: "Month" })
    expect(
      screen
        .getByRole("menuitemradio", { name: /Week/ })
        .getAttribute("aria-checked"),
    ).toBe("true")
    fireEvent.click(month)
    expect(onChange).toHaveBeenCalledWith("month")
    expect(screen.queryByRole("menu")).toBeNull()
  })

  it("Esc closes the menu and returns focus", () => {
    render(<PopularWindow value="today" onChange={() => {}} />)
    const pill = screen.getByRole("button", {
      name: "Popular window: Day. Change window",
    })
    fireEvent.click(pill)
    fireEvent.keyDown(document, { key: "Escape" })
    expect(screen.queryByRole("menu")).toBeNull()
    expect(document.activeElement).toBe(pill)
  })
})

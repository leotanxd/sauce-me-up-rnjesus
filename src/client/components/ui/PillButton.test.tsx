import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import PillButton, {
  ACTION_MIN,
  ACTION_PRIMARY,
  onPressHaptic,
  PILL_BASE,
  pressHaptic,
} from "./PillButton"

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  // @ts-expect-error test cleanup of the stubbed API
  delete navigator.vibrate
})

function stubVibrate() {
  const vibrate = vi.fn(() => true)
  Object.defineProperty(navigator, "vibrate", {
    value: vibrate,
    configurable: true,
  })
  return vibrate
}

describe("PillButton press feedback + sizing", () => {
  it("carries the btn-press scale class and the 48px minimum", () => {
    render(<PillButton>Dim</PillButton>)
    const btn = screen.getByRole("button", { name: "Dim" })
    expect(btn.className).toContain("btn-press")
    expect(btn.className).toContain("min-h-12")
    expect(btn.className).toContain("min-w-12")
    // Ember focus ring stays on buttons (tap layer has none).
    expect(btn.className).toContain("focus-visible:ring-ember")
  })

  it("tokens: 48px minimum, 64px primary (incl. reserved Like slot)", () => {
    expect(ACTION_MIN).toBe("min-h-12 min-w-12")
    expect(ACTION_PRIMARY).toBe("min-h-16 min-w-16")
    expect(PILL_BASE).toContain("btn-press")
  })

  it("haptic tick on primary pointer-down, chained with caller handler", () => {
    const vibrate = stubVibrate()
    const onPointerDown = vi.fn()
    render(<PillButton onPointerDown={onPointerDown}>Watch</PillButton>)
    fireEvent.pointerDown(screen.getByRole("button", { name: "Watch" }), {
      button: 0,
    })
    expect(vibrate).toHaveBeenCalledWith(10)
    expect(onPointerDown).toHaveBeenCalledTimes(1)
  })

  it("no haptic on secondary button, disabled, or reduced motion", () => {
    const vibrate = stubVibrate()
    render(
      <>
        <PillButton>Enabled</PillButton>
        <PillButton disabled>Disabled</PillButton>
      </>,
    )
    fireEvent.pointerDown(screen.getByRole("button", { name: "Enabled" }), {
      button: 2,
    })
    fireEvent.pointerDown(screen.getByRole("button", { name: "Disabled" }), {
      button: 0,
    })
    expect(vibrate).not.toHaveBeenCalled()

    vi.spyOn(window, "matchMedia").mockImplementation(
      (query: string) =>
        ({
          matches: query.includes("prefers-reduced-motion"),
          media: query,
          onchange: null,
          addEventListener: () => {},
          removeEventListener: () => {},
          addListener: () => {},
          removeListener: () => {},
          dispatchEvent: () => false,
        }) as MediaQueryList,
    )
    pressHaptic()
    expect(vibrate).not.toHaveBeenCalled()
  })

  it("pressHaptic is a silent no-op without the Vibration API", () => {
    expect(() => pressHaptic()).not.toThrow()
    expect(() =>
      onPressHaptic({ button: 0 } as React.PointerEvent),
    ).not.toThrow()
  })

  it("clear disabled + active (aria-pressed) states in the base", () => {
    render(
      <>
        <PillButton disabled>Off</PillButton>
        <PillButton aria-pressed={true}>On</PillButton>
        <PillButton aria-pressed={false}>Toggle</PillButton>
      </>,
    )
    const off = screen.getByRole("button", { name: "Off" }) as HTMLButtonElement
    expect(off.disabled).toBe(true)
    expect(off.className).toContain("disabled:opacity-40")
    expect(off.className).toContain("disabled:cursor-not-allowed")
    const on = screen.getByRole("button", { name: "On" })
    expect(on.getAttribute("aria-pressed")).toBe("true")
    expect(on.className).toContain("aria-[pressed=true]:bg-ember/20")
    expect(on.className).toContain("aria-[pressed=true]:border-ember/70")
  })
})

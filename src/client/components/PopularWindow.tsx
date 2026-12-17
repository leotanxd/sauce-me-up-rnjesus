import { useEffect, useRef, useState } from "react"
import { POPULAR_WINDOWS, type PopularWindow as Window } from "../lib/filters"
import { PILL_BASE } from "./ui/PillButton"

type Props = {
  value: Window
  onChange: (window: Window) => void
}

/**
 * Popular-window sub-pill attached under ModeToggle (popular +
 * nhentai only; SauceFeed decides visibility). Radio menu reusing
 * the SourceSwitcher pattern: Esc/outside-tap close, focus
 * returns to the pill.
 */
export default function PopularWindow({ value, onChange }: Props) {
  const [open, setOpen] = useState(false)
  const pillRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const current =
    POPULAR_WINDOWS.find((entry) => entry.id === value) ?? POPULAR_WINDOWS[1]

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node
      if (
        !menuRef.current?.contains(target) &&
        !pillRef.current?.contains(target)
      ) {
        setOpen(false)
      }
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false)
        pillRef.current?.focus()
      }
    }
    document.addEventListener("pointerdown", onPointerDown)
    document.addEventListener("keydown", onKey)
    return () => {
      document.removeEventListener("pointerdown", onPointerDown)
      document.removeEventListener("keydown", onKey)
    }
  }, [open])

  const select = (next: Window) => {
    setOpen(false)
    pillRef.current?.focus()
    if (next !== value) onChange(next)
  }

  return (
    <div className="ui-zoom fixed left-1/2 top-[calc(max(0.75rem,env(safe-area-inset-top))+4.25rem)] z-30 -translate-x-1/2">
      <button
        ref={pillRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Popular window: ${current.label}. Change window`}
        onClick={() => setOpen((value) => !value)}
        className={`${PILL_BASE} flex min-h-11 items-center gap-1 px-4 py-2 text-sm font-medium backdrop-blur transition-colors duration-150`}
      >
        {current.label}
        <span aria-hidden="true" className="text-xs">
          ▾
        </span>
      </button>
      {open ? (
        <div
          ref={menuRef}
          role="menu"
          aria-label="Popular window"
          className="absolute left-1/2 top-full mt-2 w-48 -translate-x-1/2 rounded-2xl border border-white/15 bg-black/85 p-2 backdrop-blur"
        >
          {POPULAR_WINDOWS.map((entry) => (
            <button
              key={entry.id}
              type="button"
              role="menuitemradio"
              aria-checked={entry.id === value}
              onClick={() => select(entry.id)}
              className="flex min-h-11 w-full items-center justify-between gap-3 rounded-xl px-3 py-2 text-left text-base font-medium text-white transition-colors duration-150 hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ember"
            >
              {entry.label}
              {entry.id === value ? (
                <span aria-hidden="true" className="text-ember">
                  ✓
                </span>
              ) : null}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  )
}

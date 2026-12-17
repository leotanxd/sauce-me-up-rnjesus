import { useEffect, useRef, useState } from "react"
import type { FeedSource } from "../../shared/api-types"
import { SOURCES } from "../lib/source"
import { onPressHaptic, PILL_BASE, PRESS } from "./ui/PillButton"

type Props = {
  source: FeedSource
  onSwitch: (source: FeedSource) => void
}

/** Top-left source switcher (nhentai / hanime), fixed like
 * ModeToggle. Data-driven from SOURCES so future sites are one
 * entry. Menu: radio items, Esc/outside-tap close, focus returns
 * to the pill. */
export default function SourceSwitcher({ source, onSwitch }: Props) {
  const [open, setOpen] = useState(false)
  const pillRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const current = SOURCES.find((entry) => entry.id === source) ?? SOURCES[0]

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
  }, [open ])

  const select = (next: FeedSource) => {
    setOpen(false)
    if (next !== source) onSwitch(next)
  }

  return (
    <div className="ui-zoom fixed top-[max(0.75rem,env(safe-area-inset-top))] left-[max(0.75rem,env(safe-area-inset-left))] max-[479px]:left-[max(0.5rem,env(safe-area-inset-left))] z-30">
      <button
        ref={pillRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Source: ${current.label}. Switch source`}
        onClick={() => setOpen((value) => !value)}
        onPointerDown={onPressHaptic}
        className={`${PILL_BASE} backdrop-blur flex min-h-12 items-center gap-1 max-[479px]:gap-0.5 px-4 py-3 max-[479px]:px-2 max-[479px]:text-[13px] text-base font-medium sm:px-5 sm:py-4`}
      >
        {current.label}
        <span aria-hidden="true" className="text-sm">
          ▾
        </span>
      </button>
      {open ? (
        <div
          ref={menuRef}
          role="menu"
          aria-label="Feed source"
          className="absolute left-0 top-full mt-2 w-56 rounded-2xl border border-white/15 bg-black/85 backdrop-blur p-2"
        >
          <p className="px-3 pb-1 pt-2 text-xs font-semibold tracking-wide text-neutral-400">
            Sauce Me Up, RNJesus
          </p>
          {SOURCES.map((entry) => (
            <button
              key={entry.id}
              type="button"
              role="menuitemradio"
              aria-checked={entry.id === source}
              onClick={() => select(entry.id)}
              onPointerDown={onPressHaptic}
              className={`${PRESS} flex min-h-12 w-full items-center justify-between gap-3 rounded-xl px-3 py-3 text-left hover:bg-white/10 ${entry.id === source ? "bg-ember/15" : ""} focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ember`}
            >
              <span>
                <span className="block text-base font-medium text-white">
                  {entry.label}
                </span>
                <span className="block text-xs text-neutral-400">
                  {entry.description}
                </span>
              </span>
              {entry.id === source ? (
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

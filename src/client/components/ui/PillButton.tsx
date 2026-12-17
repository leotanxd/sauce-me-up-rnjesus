import type {
  ButtonHTMLAttributes,
  PointerEvent as ReactPointerEvent,
  ReactNode,
} from "react"

/** Button redesign tokens (Leo-approved): every tappable control
 * clears the 48px thumb minimum; primary actions (Watch / Source /
 * page arrows, and the future Like slot) get the 64px slot. The
 * Like action itself is NOT built here — ACTION_PRIMARY is the
 * reserved design token/slot it will occupy in the lower-right
 * thumb-zone rail when it lands, so it drops in at the same size
 * as Watch/Source instead of inventing a new one. */
export const ACTION_MIN = "btn-uniform"
export const ACTION_PRIMARY = "btn-uniform"
export const BTN_UNIFORM = "btn-uniform"
export const BTN_HEIGHT = "btn-uniform-height"
export const BTN_WORD = "btn-word"
export const BTN_GLYPH = "btn-glyph"

/** Press feedback: scale-down on :active (see .btn-press in
 * index.css, which also owns the transition and the
 * prefers-reduced-motion opt-out). One class so buttons, the
 * Watch/Source links, ModeToggle and SourceSwitcher all press
 * identically. */
export const PRESS = "btn-press"

/** Haptic tick on press, where supported. Silent no-op when the
 * Vibration API is absent (desktop, iOS Safari) and when the user
 * prefers reduced motion — press feedback of any kind is motion
 * feedback, so both halves respect the same preference. */
export function pressHaptic(): void {
  try {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return
    navigator.vibrate?.(10)
  } catch {
    // A haptic tick must never break the press it decorates.
  }
}

/** Pointer-down handler for non-<button> actions (the Watch/Source
 * links): same tick PillButton gives buttons. Primary button only,
 * so a right-click / long-press menu doesn't buzz. */
export function onPressHaptic(event: ReactPointerEvent): void {
  if (event.button === 0) pressHaptic()
}

/** The shared pill styling — one home for what was copy-pasted across
 * SauceFeed and SauceCard. Variants that differ per call site
 * (backdrop blur, padding, text size, font weight, positioning) are
 * passed through className; they never conflict with the base.
 *
 * Hover + focus live here so every pill gets them at once: the ember
 * focus ring (the app's one accent) with a black offset halo so it
 * stays visible over bright artwork. Press feedback (scale-down +
 * transition) lives in .btn-press (index.css) so links and toggle
 * segments that aren't PillButtons share it verbatim.
 *
 * Sizing/disabled/active also live here: the 48px minimum, a clear
 * disabled state (dimmed, not-allowed, no hover lift, no press
 * scale — see index.css), and an ember-tinted active state for
 * aria-pressed="true" toggles. */
export const PILL_BASE =
  `btn-press ${ACTION_MIN} rounded-full bg-white/10 text-white border border-white/20 hover:bg-white/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ember focus-visible:ring-offset-2 focus-visible:ring-offset-black disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-white/10 aria-[pressed=true]:border-ember/70 aria-[pressed=true]:bg-ember/20`

/** Filled-accent variant for the app's one primary action (the
 * empty-screen "Tap to retry"). White focus ring: an ember ring on
 * an ember fill would vanish. Composed here, never by appending
 * conflicting utilities through className. */
const PILL_ACCENT =
  `btn-press ${ACTION_MIN} rounded-full bg-ember text-black border border-black/20 hover:bg-ember-bright focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-2 focus-visible:ring-offset-black disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-ember`

/** Large labelled-pill sizing: ~58px tall at text-base, so every
 * labelled control clears the 48px thumb minimum. The base stays
 * size-free beyond the minimum — call sites compose this plus
 * their own extras (backdrop-blur, font-medium, positioning), or
 * ACTION_PRIMARY for the 64px primary slot. */
export const PILL_LG = "btn-uniform"

/** Icon-over-label action layout (Watch / Source / Dim / arrows):
 * the glyph sits above its word so the rail reads at a glance in
 * the thumb zone without relying on icon-only recognition. */
export const ACTION_STACK = "btn-uniform"

type Props = ButtonHTMLAttributes<HTMLButtonElement> & {
  children: ReactNode
  className?: string
  accent?: boolean
}

export default function PillButton({
  children,
  className = "",
  accent = false,
  onPointerDown,
  disabled,
  ...rest
}: Props) {
  return (
    <button
      type="button"
      {...rest}
      disabled={disabled}
      onPointerDown={(event) => {
        if (!disabled && event.button === 0) pressHaptic()
        onPointerDown?.(event)
      }}
      className={`${accent ? PILL_ACCENT : PILL_BASE} ${className}`.trim()}
    >
      {children}
    </button>
  )
}

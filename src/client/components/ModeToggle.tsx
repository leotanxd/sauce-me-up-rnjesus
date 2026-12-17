import { onPressHaptic, PRESS } from "./ui/PillButton"

type Props = {
  popular: boolean
  onSwitch: (popular: boolean) => void
  /** More-like-this is active: neither mode is selected, and
   * tapping either exits the similarity channel. */
  similarActive?: boolean
}

/** Feed-mode toggle (Random = whole catalogue, Popular = currently
 * popular), fixed at the top centre in both the loading and feed views. */
export default function ModeToggle({ popular, onSwitch, similarActive = false }: Props) {
  // The focus ring is inset because the group container clips
  // overflow — an outer ring would be cut off. The selected button
  // wears the ember fill, so its ring is white (the same treatment
  // as the filled accent pill): an ember ring on the ember fill
  // would vanish.
  const ringBase =
    "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset"
  const ring = `${ringBase} focus-visible:ring-ember`
  const ringSelected = `${ringBase} focus-visible:ring-white`
  const randomSelected = !popular && !similarActive
  const popularSelected = popular && !similarActive
  // Compact under 480px so source | mode | filters fit 320px.
  const size = "h-[calc(var(--btn-size)-2px)] px-4 max-[479px]:px-2 max-[479px]:text-[13px] sm:px-7 text-base font-medium"
  return (
    <div
      className="ui-zoom fixed top-[max(0.75rem,env(safe-area-inset-top))] left-1/2 -translate-x-1/2 z-30 flex rounded-full bg-white/10 backdrop-blur border border-white/20 overflow-hidden"
      role="group"
      aria-label="Feed mode"
    >
      <button
        type="button"
        onClick={() => onSwitch(false)}
        aria-pressed={randomSelected}
        onPointerDown={onPressHaptic}
        className={`${PRESS} ${size} ${randomSelected ? `${ringSelected} bg-ember text-black` : `${ring} text-white hover:bg-white/10`}`}
      >
        Random
      </button>
      <button
        type="button"
        onClick={() => onSwitch(true)}
        aria-pressed={popularSelected}
        onPointerDown={onPressHaptic}
        className={`${PRESS} ${size} ${popularSelected ? `${ringSelected} bg-ember text-black` : `${ring} text-white hover:bg-white/10`}`}
      >
        Popular
      </button>
    </div>
  )
}

import {
  BUFFER_TARGET,
  BUFFER_TARGET_CALM,
  BUFFER_TARGET_FAST,
  BUFFER_TARGET_FLING,
} from "./config"

/**
 * Scroll-velocity tracker driving the adaptive buffer target
 * (research-core-client-state §4). Pure and clock-injected: the
 * hook feeds fractional card positions from its rAF scroll handler
 * and a 1 s tick for dwell/decay; the tracker answers with a new
 * buffer target only when the tier (or its connection cap) changes.
 *
 * Tiers: calm 2 / normal 4 / fast 6 / fling 8, with hysteresis —
 * rise immediately (that is the point: refill before the user
 * arrives), fall only after the exit condition is sustained and a
 * minimum in-tier time has passed, so the target never oscillates
 * around a threshold and spams batch calls.
 *
 * The target starts at normal and does not decay to calm before
 * the first real movement, so first paint + first refill are
 * identical to the fixed-target feed. A discrete jump of most of a
 * card between two frames is a teleport (programmatic scroll,
 * source restore, test harness), not a gesture: it resets the
 * baseline and counts as movement for dwell, but contributes no
 * velocity — real gestures and snap animations move fractionally
 * frame to frame.
 */

export type VelocityTier = "calm" | "normal" | "fast" | "fling"

export const TIER_TARGETS: Record<VelocityTier, number> = {
  calm: BUFFER_TARGET_CALM,
  normal: BUFFER_TARGET,
  fast: BUFFER_TARGET_FAST,
  fling: BUFFER_TARGET_FLING,
}

const TIER_ORDER: VelocityTier[] = ["calm", "normal", "fast", "fling"]

// Enter/exit thresholds in cards/sec. v = 1 is already brisk
// reading; v >= 2.5 is a fling.
const FAST_ENTER = 1.2
const FAST_EXIT = 0.8
const FLING_ENTER = 2.5
const FLING_EXIT = 1.8
const CALM_ENTER_V = 0.3
const CALM_EXIT_V = 0.6

const EMA_ALPHA = 0.3
const RISE_SAMPLES = 2 // consecutive samples above the enter threshold
const FALL_SUSTAIN_MS = 2_000
const MIN_IN_TIER_MS = 1_500
const CALM_SUSTAIN_MS = 3_000
const DWELL_CALM_MS = 6_000
const GAP_DECAY_MS = 250 // no-scroll gap after which v decays
const TELEPORT_CARDS = 0.75 // >= this between frames = a jump, not a gesture

export interface ConnectionInfo {
  saveData?: boolean
  effectiveType?: string
}

/**
 * Buffer-target cap from the connection: Data Saver and 2g cap at
 * calm, 3g at normal, anything else (including Safari's absent
 * API) uncapped. Reduced motion deliberately does not cap — it
 * governs animation, not reading speed.
 */
export function connectionCap(connection?: ConnectionInfo | null): number {
  if (!connection) return Number.POSITIVE_INFINITY
  if (connection.saveData) return BUFFER_TARGET_CALM
  switch (connection.effectiveType) {
    case "slow-2g":
    case "2g":
      return BUFFER_TARGET_CALM
    case "3g":
      return BUFFER_TARGET
    default:
      return Number.POSITIVE_INFINITY
  }
}

/** The live connection cap, read defensively (absent on Safari). */
export function currentConnectionCap(): number {
  if (typeof navigator === "undefined") return Number.POSITIVE_INFINITY
  const connection = (
    navigator as Navigator & { connection?: ConnectionInfo }
  ).connection
  return connectionCap(connection)
}

export class VelocityTracker {
  private readonly cap: number
  private tier: VelocityTier = "normal"
  private tierSince = 0
  private v = 0 // smoothed forward velocity, cards/sec
  private lastPos: number | null = null
  private lastSampleAt: number | null = null
  private lastMoveAt: number | null = null // last position change (dwell)
  private moved = false
  private riseStreak = 0
  private riseTier: VelocityTier | null = null
  private belowExitSince: number | null = null
  private belowCalmSince: number | null = null

  constructor(cap: number = Number.POSITIVE_INFINITY) {
    this.cap = cap
  }

  /** Current effective target (tier target under the cap). */
  get target(): number {
    return Math.min(TIER_TARGETS[this.tier], this.cap)
  }

  get currentTier(): VelocityTier {
    return this.tier
  }

  /** Smoothed velocity, for tests/diagnostics. */
  get velocity(): number {
    return this.v
  }

  /**
   * One scroll sample: fractional position in cards at `now` ms.
   * Returns the new effective target when it changed, else null.
   */
  sample(pos: number, now: number): number | null {
    const before = this.target
    if (this.lastPos === null || this.lastSampleAt === null) {
      this.lastPos = pos
      this.lastSampleAt = now
      this.tierSince = now
      return null
    }
    const dtMs = now - this.lastSampleAt
    const dPos = pos - this.lastPos
    this.lastPos = pos
    this.lastSampleAt = now
    if (dtMs <= 0) return null
    if (dPos !== 0) {
      this.moved = true
      this.lastMoveAt = now
    }
    if (Math.abs(dPos) >= TELEPORT_CARDS && dtMs < 100) {
      // A jump, not a gesture: no velocity contribution. Dwell
      // still counts from here.
      return this.evaluate(now, before, false)
    }
    if (dtMs > GAP_DECAY_MS) {
      // Idle gap: decay toward 0 before folding the new sample in.
      this.v *= Math.pow(0.5, (dtMs - GAP_DECAY_MS) / 500)
    }
    // Forward only: backward scrolling never raises the target; it
    // pulls the EMA down like a stop does.
    const instant = Math.max(0, dPos) / (dtMs / 1000)
    this.v += EMA_ALPHA * (instant - this.v)
    return this.evaluate(now, before, true)
  }

  /**
   * Periodic check (the hook ticks ~1/s) so dwell and sustained
   * exits can lower the tier while no scroll samples arrive.
   */
  tick(now: number): number | null {
    const before = this.target
    if (this.lastSampleAt !== null && now - this.lastSampleAt > GAP_DECAY_MS) {
      const idleMs = now - this.lastSampleAt
      this.v *= Math.pow(0.5, idleMs / 500)
      this.lastSampleAt = now
    }
    return this.evaluate(now, before, false)
  }

  private setTier(tier: VelocityTier, now: number): void {
    if (tier === this.tier) return
    this.tier = tier
    this.tierSince = now
    this.riseStreak = 0
    this.riseTier = null
    this.belowExitSince = null
    this.belowCalmSince = null
  }

  private evaluate(now: number, before: number, fromSample: boolean): number | null {
    if (!this.moved) return null
    const dwellMs = this.lastMoveAt === null ? 0 : now - this.lastMoveAt

    // ---- Rise: immediate, after RISE_SAMPLES consecutive samples
    // whose smoothed velocity clears the enter threshold. Calm
    // exits on its lower threshold so a reader resuming gets the
    // normal buffer back before reaching fast.
    const desired: VelocityTier =
      this.v >= FLING_ENTER
        ? "fling"
        : this.v >= FAST_ENTER
          ? "fast"
          : this.tier === "calm" && this.v >= CALM_EXIT_V
            ? "normal"
            : this.tier
    if (fromSample && TIER_ORDER.indexOf(desired) > TIER_ORDER.indexOf(this.tier)) {
      if (this.riseTier === desired) this.riseStreak += 1
      else {
        this.riseTier = desired
        this.riseStreak = 1
      }
      if (this.riseStreak >= RISE_SAMPLES) this.setTier(desired, now)
    } else {
      this.riseStreak = 0
      this.riseTier = null
    }

    // ---- Fall: sustained exit + minimum in-tier time.
    if (this.tier === "fling" || this.tier === "fast") {
      const exit = this.tier === "fling" ? FLING_EXIT : FAST_EXIT
      if (this.v < exit) {
        this.belowExitSince ??= now
        if (
          now - this.belowExitSince >= FALL_SUSTAIN_MS &&
          now - this.tierSince >= MIN_IN_TIER_MS
        ) {
          // Land on the tier the velocity actually supports.
          this.setTier(
            this.v >= FAST_EXIT ? "fast" : "normal",
            now,
          )
        }
      } else {
        this.belowExitSince = null
      }
    } else if (this.tier === "normal") {
      // Calm entry: long dwell, or slow velocity sustained. Only
      // after movement — the initial target never decays.
      if (this.v < CALM_ENTER_V) this.belowCalmSince ??= now
      else this.belowCalmSince = null
      const sustainedCalm =
        this.belowCalmSince !== null &&
        now - this.belowCalmSince >= CALM_SUSTAIN_MS
      if (
        (dwellMs > DWELL_CALM_MS || sustainedCalm) &&
        now - this.tierSince >= MIN_IN_TIER_MS
      ) {
        this.setTier("calm", now)
      }
    }

    const after = this.target
    return after !== before ? after : null
  }
}

import { describe, expect, it } from "vitest"
import { connectionCap, VelocityTracker } from "./velocity"

/** Feed fractional samples at a steady cadence; return last change. */
function scroll(
  tracker: VelocityTracker,
  fromPos: number,
  stepCards: number,
  stepMs: number,
  samples: number,
  startAt: number,
): { pos: number; at: number; changes: number[] } {
  let pos = fromPos
  let at = startAt
  const changes: number[] = []
  for (let i = 0; i < samples; i++) {
    pos += stepCards
    at += stepMs
    const target = tracker.sample(pos, at)
    if (target !== null) changes.push(target)
  }
  return { pos, at, changes }
}

describe("VelocityTracker tiers", () => {
  it("starts at normal and never decays before first movement", () => {
    const tracker = new VelocityTracker()
    expect(tracker.target).toBe(4)
    tracker.sample(0, 0)
    expect(tracker.tick(60_000)).toBeNull()
    expect(tracker.target).toBe(4)
    expect(tracker.currentTier).toBe("normal")
  })

  it("a sustained fling raises to 8 within a few samples", () => {
    const tracker = new VelocityTracker()
    tracker.sample(0, 0)
    // 0.12 cards / 40 ms = 3 cards/sec.
    const { changes } = scroll(tracker, 0, 0.12, 40, 20, 0)
    expect(tracker.currentTier).toBe("fling")
    expect(tracker.target).toBe(8)
    expect(changes[changes.length - 1]).toBe(8)
  })

  it("brisk scrolling raises to fast (6), not fling", () => {
    const tracker = new VelocityTracker()
    tracker.sample(0, 0)
    // 0.06 / 40 ms = 1.5 cards/sec.
    scroll(tracker, 0, 0.06, 40, 30, 0)
    expect(tracker.currentTier).toBe("fast")
    expect(tracker.target).toBe(6)
  })

  it("slow reading settles to calm (2) after dwell", () => {
    const tracker = new VelocityTracker()
    tracker.sample(0, 0)
    // One gentle move, then read.
    tracker.sample(0.2, 400)
    tracker.sample(0.4, 800)
    expect(tracker.tick(3_000)).toBeNull() // dwell not yet 6 s
    expect(tracker.tick(8_000)).toBe(2)
    expect(tracker.currentTier).toBe("calm")
  })

  it("resuming from calm restores normal before fast", () => {
    const tracker = new VelocityTracker()
    tracker.sample(0, 0)
    tracker.sample(0.2, 400)
    expect(tracker.tick(8_000)).toBe(2)
    // 0.032 / 40 ms = 0.8 cards/sec: above calm-exit, below fast.
    const { changes } = scroll(tracker, 0.2, 0.032, 40, 20, 8_000)
    expect(changes).toContain(4)
    expect(tracker.currentTier).toBe("normal")
  })

  it("backward scrolling never raises the target", () => {
    const tracker = new VelocityTracker()
    tracker.sample(5, 0)
    const { changes } = scroll(tracker, 5, -0.12, 40, 20, 0)
    expect(changes).toEqual([])
    expect(tracker.target).toBe(4)
  })

  it("discrete card jumps are teleports, not velocity", () => {
    const tracker = new VelocityTracker()
    tracker.sample(0, 0)
    // Programmatic/test-harness jumps: a whole card per frame.
    for (let i = 1; i <= 10; i++) {
      expect(tracker.sample(i, i * 16)).toBeNull()
    }
    expect(tracker.target).toBe(4)
    expect(tracker.velocity).toBe(0)
  })
})

describe("VelocityTracker hysteresis", () => {
  it("hovering above the exit threshold does not drop the tier", () => {
    const tracker = new VelocityTracker()
    tracker.sample(0, 0)
    const fast = scroll(tracker, 0, 0.06, 40, 30, 0) // 1.5/s -> fast
    expect(tracker.currentTier).toBe("fast")
    // Ease to 1.0/s — below fast-enter (1.2), above fast-exit
    // (0.8): the tier must hold, no oscillation.
    const hover = scroll(tracker, fast.pos, 0.04, 40, 100, fast.at)
    expect(hover.changes).toEqual([])
    expect(tracker.currentTier).toBe("fast")
    expect(tracker.target).toBe(6)
  })

  it("falling requires the exit sustained, then drops to normal", () => {
    const tracker = new VelocityTracker()
    tracker.sample(0, 0)
    const fling = scroll(tracker, 0, 0.12, 40, 20, 0)
    expect(tracker.currentTier).toBe("fling")
    // Stop dead. One tick is not a sustained exit yet.
    expect(tracker.tick(fling.at + 1_000)).toBeNull()
    expect(tracker.currentTier).toBe("fling")
    // Sustained below exit for > 2 s: fall.
    expect(tracker.tick(fling.at + 3_500)).toBe(4)
    expect(tracker.currentTier).toBe("normal")
  })

  it("a long idle gap decays velocity before the next sample", () => {
    const tracker = new VelocityTracker()
    tracker.sample(0, 0)
    const fast = scroll(tracker, 0, 0.06, 40, 30, 0)
    expect(tracker.velocity).toBeGreaterThan(1.2)
    tracker.sample(fast.pos, fast.at + 5_000) // same pos, 5 s later
    expect(tracker.velocity).toBeLessThan(0.3)
  })
})

describe("VelocityTracker connection caps", () => {
  it("connectionCap maps saveData/2g to calm, 3g to normal", () => {
    expect(connectionCap({ saveData: true })).toBe(2)
    expect(connectionCap({ effectiveType: "2g" })).toBe(2)
    expect(connectionCap({ effectiveType: "slow-2g" })).toBe(2)
    expect(connectionCap({ effectiveType: "3g" })).toBe(4)
    expect(connectionCap({ effectiveType: "4g" })).toBe(
      Number.POSITIVE_INFINITY,
    )
    expect(connectionCap(undefined)).toBe(Number.POSITIVE_INFINITY)
    expect(connectionCap(null)).toBe(Number.POSITIVE_INFINITY)
  })

  it("a capped tracker never exceeds its cap, even flinging", () => {
    const tracker = new VelocityTracker(connectionCap({ saveData: true }))
    expect(tracker.target).toBe(2)
    tracker.sample(0, 0)
    const { changes } = scroll(tracker, 0, 0.12, 40, 20, 0)
    expect(changes).toEqual([])
    expect(tracker.target).toBe(2)
  })

  it("a 3g cap allows normal but not fast/fling targets", () => {
    const tracker = new VelocityTracker(connectionCap({ effectiveType: "3g" }))
    expect(tracker.target).toBe(4)
    tracker.sample(0, 0)
    scroll(tracker, 0, 0.12, 40, 20, 0)
    expect(tracker.target).toBe(4)
  })
})

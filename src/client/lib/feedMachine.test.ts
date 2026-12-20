import { describe, expect, it } from "vitest"
import type { FeedItem, Sauce } from "../../shared/api-types"
import {
  initialFeedState,
  needsRefill,
  transition,
  type FeedEffect,
  type FeedEvent,
  type FeedMachineState,
} from "./feedMachine"
import type { SeenLists } from "./seenSauce"

const sauce = (id: number): Sauce => ({
  id,
  title: `Sauce ${id}`,
  url: `https://nhentai.net/g/${id}/`,
  firstImageUrl: `https://img.example/${id}.jpg`,
  pageCount: 5,
})

const emptySeen = (): SeenLists => ({
  nhentai: { random: [], popular: [] },
  hanime: { random: [], popular: [] },
  hentaihaven: { random: [], popular: [] },
})

function start(seen: SeenLists = emptySeen()): FeedMachineState {
  return initialFeedState({ source: "nhentai", seenLists: seen })
}

/** Drive a sequence of events, collecting every effect. */
function drive(
  state: FeedMachineState,
  events: FeedEvent[],
): [FeedMachineState, FeedEffect[]] {
  const all: FeedEffect[] = []
  for (const event of events) {
    const [next, effects] = transition(state, event)
    state = next
    all.push(...effects)
  }
  return [state, all]
}

const effectTypes = (effects: FeedEffect[]) => effects.map((e) => e.type)

/** Mounted feed with `count` items and a full buffer, cycle idle. */
function settled(count = 5): FeedMachineState {
  let [state] = drive(start(), [{ type: "MOUNT" }])
  const cycle = state.cycle as Extract<typeof state.cycle, { kind: "running" }>
  ;[state] = drive(state, [
    {
      type: "CYCLE_FIRST_RESOLVED",
      cycleId: cycle.cycleId,
      gen: cycle.gen,
      result: { kind: "item", item: sauce(1) },
    },
    {
      type: "CYCLE_BATCH_RESOLVED",
      cycleId: cycle.cycleId,
      gen: cycle.gen,
      result: {
        items: Array.from({ length: count - 1 }, (_, i) => sauce(i + 2)),
        state: "ready",
      },
    },
  ])
  return state
}

describe("feedMachine initial load", () => {
  it("MOUNT starts a first fetch seeded with the persisted seen IDs", () => {
    const seen = emptySeen()
    seen.nhentai.random = [41, 42]
    const [state, effects] = drive(start(seen), [{ type: "MOUNT" }])
    expect(state.status.kind).toBe("initial")
    expect(state.cycle.kind).toBe("running")
    expect(effects).toEqual([
      expect.objectContaining({
        type: "FETCH_FIRST",
        source: "nhentai",
        mode: "random",
        excludeIds: [41, 42],
      }),
    ])
    expect(needsRefill(state)).toBe(false) // cycle already running
  })

  it("first card appends + persists, then the same cycle batch-fills", () => {
    let [state] = drive(start(), [{ type: "MOUNT" }])
    let effects: FeedEffect[]
    const cycle = state.cycle as Extract<typeof state.cycle, { kind: "running" }>
    ;[state, effects] = drive(state, [
      {
        type: "CYCLE_FIRST_RESOLVED",
        cycleId: cycle.cycleId,
        gen: cycle.gen,
        result: { kind: "item", item: sauce(1) },
      },
    ])
    expect(state.items.map((i) => i.id)).toEqual([1])
    expect(state.status.kind).toBe("ready")
    expect(effectTypes(effects)).toEqual(["PERSIST_SEEN", "FETCH_BATCH"])
    expect(effects[1]).toMatchObject({ n: 4, cycleId: cycle.cycleId })

    ;[state, effects] = drive(state, [
      {
        type: "CYCLE_BATCH_RESOLVED",
        cycleId: cycle.cycleId,
        gen: cycle.gen,
        result: { items: [2, 3, 4, 5].map(sauce), state: "ready" },
      },
    ])
    expect(state.items).toHaveLength(5)
    expect(state.cycle.kind).toBe("idle")
    expect(effectTypes(effects)).toEqual(["PERSIST_SEEN"])
  })

  it("duplicate singles retry bounded, then exhausted", () => {
    const seen = emptySeen()
    seen.nhentai.random = [1]
    let [state] = drive(start(seen), [{ type: "MOUNT" }])
    const cycle = state.cycle as Extract<typeof state.cycle, { kind: "running" }>
    for (let attempt = 0; attempt < 3; attempt++) {
      const [next, effects] = drive(state, [
        {
          type: "CYCLE_FIRST_RESOLVED",
          cycleId: cycle.cycleId,
          gen: cycle.gen,
          result: { kind: "item", item: sauce(1) },
        },
      ])
      state = next
      if (attempt < 2) expect(effectTypes(effects)).toEqual(["FETCH_FIRST"])
    }
    expect(state.status).toEqual({
      kind: "exhausted",
      message: "No new sauce right now.",
    })
    expect(state.cycle.kind).toBe("idle")
  })

  it("waiting/exhausted first results hold without an error cycle", () => {
    let [state] = drive(start(), [{ type: "MOUNT" }])
    let cycle = state.cycle as Extract<typeof state.cycle, { kind: "running" }>
    let effects: FeedEffect[]
    ;[state, effects] = drive(state, [
      {
        type: "CYCLE_FIRST_RESOLVED",
        cycleId: cycle.cycleId,
        gen: cycle.gen,
        result: { kind: "waiting", seconds: 9 },
      },
    ])
    expect(state.status).toEqual({ kind: "waiting", seconds: 9 })
    expect(effects).toEqual([
      { type: "SCHEDULE_WAIT", gen: state.gen, seconds: 9 },
    ])
    ;[state, effects] = drive(state, [
      { type: "WAIT_ELAPSED", gen: state.gen },
    ])
    expect(effectTypes(effects)).toEqual(["FETCH_FIRST"])
    cycle = state.cycle as Extract<typeof state.cycle, { kind: "running" }>
    ;[state] = drive(state, [
      {
        type: "CYCLE_FIRST_RESOLVED",
        cycleId: cycle.cycleId,
        gen: cycle.gen,
        result: { kind: "exhausted" },
      },
    ])
    expect(state.status.kind).toBe("exhausted")
  })
})

describe("feedMachine refill", () => {
  it("index advance refills only the shortfall; full buffer is quiet", () => {
    const [, effects] = drive(settled(), [
      { type: "ACTIVE_INDEX_CHANGED", index: 1 },
    ])
    expect(effects).toEqual([expect.objectContaining({ type: "FETCH_BATCH", n: 1 })])
    const [back, backEffects] = drive(settled(), [
      { type: "ACTIVE_INDEX_CHANGED", index: 0 },
    ])
    expect(back).toBeDefined()
    expect(backEffects).toEqual([])
  })

  it("duplicates top up bounded; zero-append cycle settles exhausted", () => {
    let [state] = drive(settled(), [{ type: "ACTIVE_INDEX_CHANGED", index: 4 }])
    const cycle = state.cycle as Extract<typeof state.cycle, { kind: "running" }>
    // Every attempt returns only already-seen items.
    for (let attempt = 0; attempt < 3; attempt++) {
      ;[state] = drive(state, [
        {
          type: "CYCLE_BATCH_RESOLVED",
          cycleId: cycle.cycleId,
          gen: cycle.gen,
          result: { items: [sauce(1)], state: "ready" },
        },
      ])
    }
    expect(state.status.kind).toBe("exhausted")
    expect(state.items).toHaveLength(5)
  })

  it("partial progress past the attempt bound re-fires a fresh cycle", () => {
    let [state] = drive(settled(), [{ type: "ACTIVE_INDEX_CHANGED", index: 4 }])
    let cycle = state.cycle as Extract<typeof state.cycle, { kind: "running" }>
    // Three attempts, one fresh card each, still short of target 4.
    for (let attempt = 0; attempt < 3; attempt++) {
      const [next, effects] = drive(state, [
        {
          type: "CYCLE_BATCH_RESOLVED",
          cycleId: cycle.cycleId,
          gen: cycle.gen,
          result: { items: [sauce(10 + attempt)], state: "ready" },
        },
      ])
      state = next
      if (attempt === 2) {
        // New cycle, new cycleId, still fetching.
        expect(effectTypes(effects)).toContain("FETCH_BATCH")
        const fresh = state.cycle as Extract<typeof state.cycle, { kind: "running" }>
        expect(fresh.cycleId).not.toBe(cycle.cycleId)
        cycle = fresh
      }
    }
    expect(state.status.kind).toBe("ready")
    expect(state.items).toHaveLength(8)
  })

  it("waiting/exhausted batch states append first, then hold", () => {
    let [state] = drive(settled(), [{ type: "ACTIVE_INDEX_CHANGED", index: 4 }])
    let cycle = state.cycle as Extract<typeof state.cycle, { kind: "running" }>
    const [waitingState, effects] = drive(state, [
      {
        type: "CYCLE_BATCH_RESOLVED",
        cycleId: cycle.cycleId,
        gen: cycle.gen,
        result: { items: [sauce(9)], state: "waiting", retryAfterSeconds: 12 },
      },
    ])
    state = waitingState
    expect(state.items.map((i) => i.id)).toContain(9)
    expect(state.status).toEqual({ kind: "waiting", seconds: 12 })
    expect(effectTypes(effects)).toEqual(["PERSIST_SEEN", "SCHEDULE_WAIT"])

    ;[state] = drive(settled(), [{ type: "ACTIVE_INDEX_CHANGED", index: 4 }])
    cycle = state.cycle as Extract<typeof state.cycle, { kind: "running" }>
    ;[state] = drive(state, [
      {
        type: "CYCLE_BATCH_RESOLVED",
        cycleId: cycle.cycleId,
        gen: cycle.gen,
        result: { items: [sauce(9)], state: "exhausted" },
      },
    ])
    expect(state.items.map((i) => i.id)).toContain(9)
    expect(state.status.kind).toBe("exhausted")
  })

  it("buffer target rise refills the new shortfall; fall never fetches", () => {
    const [risen, riseEffects] = drive(settled(), [
      { type: "BUFFER_TARGET_CHANGED", target: 8 },
    ])
    expect(risen.bufferTarget).toBe(8)
    expect(riseEffects).toEqual([
      expect.objectContaining({ type: "FETCH_BATCH", n: 4 }),
    ])
    const [fallen, fallEffects] = drive(settled(), [
      { type: "BUFFER_TARGET_CHANGED", target: 2 },
    ])
    expect(fallen.bufferTarget).toBe(2)
    expect(fallEffects).toEqual([])
  })
})

describe("feedMachine terminal holds", () => {
  it("waiting holds against scrolling and target rises; retry fires now", () => {
    let [state] = drive(settled(), [{ type: "ACTIVE_INDEX_CHANGED", index: 4 }])
    const cycle = state.cycle as Extract<typeof state.cycle, { kind: "running" }>
    ;[state] = drive(state, [
      {
        type: "CYCLE_FAILED",
        cycleId: cycle.cycleId,
        gen: cycle.gen,
        failure: { kind: "waiting", seconds: 30 },
      },
    ])
    expect(state.status).toEqual({ kind: "waiting", seconds: 30 })
    const [scrolled, scrollEffects] = drive(state, [
      { type: "ACTIVE_INDEX_CHANGED", index: 5 },
      { type: "BUFFER_TARGET_CHANGED", target: 8 },
    ])
    expect(scrolled.activeIndex).toBe(5)
    expect(scrollEffects).toEqual([])
    const [, retryEffects] = drive(state, [{ type: "RETRY" }])
    expect(effectTypes(retryEffects)).toEqual(["CLEAR_WAIT", "FETCH_BATCH"])
  })

  it("failed keeps items, holds until retry; stale wait timers are inert", () => {
    let [state] = drive(settled(), [{ type: "ACTIVE_INDEX_CHANGED", index: 4 }])
    const cycle = state.cycle as Extract<typeof state.cycle, { kind: "running" }>
    ;[state] = drive(state, [
      {
        type: "CYCLE_FAILED",
        cycleId: cycle.cycleId,
        gen: cycle.gen,
        failure: { kind: "error", message: "boom" },
      },
    ])
    expect(state.status).toEqual({ kind: "failed", message: "boom" })
    expect(state.items).toHaveLength(5)
    const [same, effects] = drive(state, [
      { type: "WAIT_ELAPSED", gen: state.gen },
      { type: "ACTIVE_INDEX_CHANGED", index: 5 },
    ])
    expect(effects).toEqual([])
    expect(same.status.kind).toBe("failed")
    const [retried, retryEffects] = drive(state, [{ type: "RETRY" }])
    expect(retried.status.kind).toBe("ready")
    expect(effectTypes(retryEffects)).toEqual(["CLEAR_WAIT", "FETCH_BATCH"])
  })

  it("stale gen/cycle resolutions are identity", () => {
    const state = settled()
    const [next, effects] = drive(state, [
      {
        type: "CYCLE_BATCH_RESOLVED",
        cycleId: 999,
        gen: state.gen,
        result: { items: [sauce(50)], state: "ready" },
      },
      {
        type: "CYCLE_FAILED",
        cycleId: 1,
        gen: state.gen + 1,
        failure: { kind: "error", message: "stale" },
      },
    ])
    expect(next).toBe(state)
    expect(effects).toEqual([])
  })
})

describe("feedMachine switches", () => {
  it("prefetchMode overlaps the fade; switchMode consumes the promise", () => {
    let [state, effects] = drive(settled(), [
      { type: "PREFETCH_MODE", popular: true },
    ])
    expect(effectTypes(effects)).toEqual(["START_SWITCH_PREFETCH"])
    const promiseId = state.pendingSwitch?.promiseId
    expect(promiseId).toBeDefined()
    ;[state, effects] = drive(state, [{ type: "SWITCH_MODE", popular: true }])
    expect(state.popular).toBe(true)
    expect(state.items).toEqual([])
    expect(state.pendingSwitch).toBeNull()
    expect(effects).toContainEqual({ type: "SCROLL_TO", top: 0 })
    expect(effects).toContainEqual(
      expect.objectContaining({
        type: "FETCH_FIRST",
        mode: "popular",
        promiseId,
      }),
    )
    // Outgoing seen stashed under random; incoming list loaded.
    expect(state.seenLists.nhentai.random).toEqual([1, 2, 3, 4, 5])
  })

  it("switch aborts the in-flight cycle and bumps the generation", () => {
    let [state] = drive(settled(), [{ type: "ACTIVE_INDEX_CHANGED", index: 4 }])
    const cycle = state.cycle as Extract<typeof state.cycle, { kind: "running" }>
    const gen = state.gen
    const [switched, effects] = drive(state, [
      { type: "SWITCH_MODE", popular: true },
    ])
    state = switched
    expect(state.gen).toBe(gen + 1)
    expect(effects).toContainEqual({
      type: "ABORT_CYCLE",
      cycleId: cycle.cycleId,
    })
    // The aborted cycle resolving late is inert.
    const [same, lateEffects] = drive(state, [
      {
        type: "CYCLE_BATCH_RESOLVED",
        cycleId: cycle.cycleId,
        gen,
        result: { items: [sauce(50)], state: "ready" },
      },
    ])
    expect(same).toBe(state)
    expect(lateEffects).toEqual([])
  })

  it("a second prefetch replaces the first; cancel aborts it", () => {
    let [state] = drive(settled(), [{ type: "PREFETCH_MODE", popular: true }])
    const firstPromise = state.pendingSwitch?.promiseId
    let effects: FeedEffect[]
    ;[state, effects] = drive(state, [
      { type: "PREFETCH_SOURCE", source: "hanime" },
    ])
    expect(effects[0]).toEqual({
      type: "ABORT_SWITCH_PREFETCH",
      promiseId: firstPromise,
    })
    expect(state.pendingSwitch?.source).toBe("hanime")
    ;[state, effects] = drive(state, [{ type: "CANCEL_PENDING_SWITCH" }])
    expect(state.pendingSwitch).toBeNull()
    expect(effectTypes(effects)).toEqual(["ABORT_SWITCH_PREFETCH"])
  })

  it("source switch preserves the outgoing feed and restores it", () => {
    let [state, effects] = drive(settled(), [
      { type: "SWITCH_SOURCE", source: "hanime", scrollTop: 1600 },
    ])
    expect(state.source).toBe("hanime")
    expect(state.items).toEqual([])
    expect(effects).toContainEqual({ type: "SAVE_SOURCE_PREF", source: "hanime" })
    expect(effects).toContainEqual({ type: "SCROLL_TO", top: 0 })
    // Cached source needs no prefetch.
    const [, prefetchEffects] = drive(state, [
      { type: "PREFETCH_SOURCE", source: "nhentai" },
    ])
    expect(prefetchEffects).toEqual([])
    ;[state, effects] = drive(state, [
      { type: "SWITCH_SOURCE", source: "nhentai", scrollTop: 0 },
    ])
    expect(state.items.map((i) => i.id)).toEqual([1, 2, 3, 4, 5])
    expect(effects).toContainEqual({ type: "SCROLL_TO", top: 1600 })
    // Buffer was full: no fetch on restore.
    expect(effectTypes(effects)).not.toContain("FETCH_BATCH")
    expect(effectTypes(effects)).not.toContain("FETCH_FIRST")
  })

  it("switching to the current mode/source just cancels the prefetch", () => {
    const [prefetched] = drive(settled(), [
      { type: "PREFETCH_MODE", popular: true },
    ])
    const [state, effects] = drive(prefetched, [
      { type: "SWITCH_MODE", popular: false },
    ])
    expect(state.popular).toBe(false)
    expect(state.items).toHaveLength(5)
    expect(effectTypes(effects)).toEqual(["ABORT_SWITCH_PREFETCH"])
  })
})

describe("feedMachine trim + StrictMode", () => {
  it("trims history past HISTORY_KEEP with scroll compensation", () => {
    const state = settled(60)
    const [next, effects] = drive(state, [
      { type: "ACTIVE_INDEX_CHANGED", index: 52 },
    ])
    expect(next.activeIndex).toBe(50)
    expect(next.items[50].id).toBe(53)
    expect(effects[0]).toEqual({ type: "TRIM_SCROLL_COMPENSATION", cards: 2 })
  })

  it("unmount aborts; remount restarts; aborted settlement converges", () => {
    let [state] = drive(start(), [{ type: "MOUNT" }])
    let effects: FeedEffect[]
    const cycle = state.cycle as Extract<typeof state.cycle, { kind: "running" }>
    ;[state, effects] = drive(state, [{ type: "UNMOUNT" }])
    expect(effectTypes(effects)).toContain("ABORT_CYCLE")
    expect(state.cycle.kind).toBe("idle")
    ;[state, effects] = drive(state, [{ type: "MOUNT" }])
    expect(effectTypes(effects)).toEqual(["FETCH_FIRST"])
    // The first cycle's aborted failure arrives late: inert.
    const [same, late] = drive(state, [
      {
        type: "CYCLE_FAILED",
        cycleId: cycle.cycleId,
        gen: cycle.gen,
        failure: { kind: "aborted" },
      },
    ])
    expect(same).toBe(state)
    expect(late).toEqual([])
  })

  it("remount during a wait re-arms the timer", () => {
    let [state] = drive(start(), [{ type: "MOUNT" }])
    const cycle = state.cycle as Extract<typeof state.cycle, { kind: "running" }>
    ;[state] = drive(state, [
      {
        type: "CYCLE_FAILED",
        cycleId: cycle.cycleId,
        gen: cycle.gen,
        failure: { kind: "waiting", seconds: 20 },
      },
      { type: "UNMOUNT" },
    ])
    const [, effects] = drive(state, [{ type: "MOUNT" }])
    expect(effects).toEqual([
      { type: "SCHEDULE_WAIT", gen: state.gen, seconds: 20 },
    ])
  })
})

describe("feedMachine invariants (seeded fuzz)", () => {
  it("never breaks structural invariants over random event sequences", () => {
    // Small deterministic PRNG (mulberry32).
    let seed = 0x5eed
    const rand = () => {
      seed = (seed + 0x6d2b79f5) | 0
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
    let nextId = 1
    for (let run = 0; run < 40; run++) {
      let state = start()
      for (let step = 0; step < 120; step++) {
        const cycle =
          state.cycle.kind === "running" ? state.cycle : null
        const pick = rand()
        let event: FeedEvent
        if (pick < 0.08) event = { type: "MOUNT" }
        else if (pick < 0.12) event = { type: "UNMOUNT" }
        else if (pick < 0.32) {
          event = {
            type: "ACTIVE_INDEX_CHANGED",
            index: Math.floor(rand() * (state.items.length + 3)),
          }
        } else if (pick < 0.4) {
          event = {
            type: "BUFFER_TARGET_CHANGED",
            target: 2 + Math.floor(rand() * 7),
          }
        } else if (pick < 0.62 && cycle) {
          const items: FeedItem[] = Array.from(
            { length: Math.floor(rand() * 5) },
            () => sauce(rand() < 0.3 ? 1 + Math.floor(rand() * 5) : nextId++),
          )
          event =
            cycle.phase === "first"
              ? {
                  type: "CYCLE_FIRST_RESOLVED",
                  cycleId: cycle.cycleId,
                  gen: cycle.gen,
                  result:
                    rand() < 0.8
                      ? { kind: "item", item: items[0] ?? sauce(nextId++) }
                      : rand() < 0.5
                        ? { kind: "waiting", seconds: 3 }
                        : { kind: "exhausted" },
                }
              : {
                  type: "CYCLE_BATCH_RESOLVED",
                  cycleId: cycle.cycleId,
                  gen: cycle.gen,
                  result: {
                    items,
                    state:
                      rand() < 0.75
                        ? "ready"
                        : rand() < 0.5
                          ? "waiting"
                          : "exhausted",
                    retryAfterSeconds: 3,
                  },
                }
        } else if (pick < 0.7 && cycle) {
          event = {
            type: "CYCLE_FAILED",
            cycleId: cycle.cycleId,
            gen: cycle.gen,
            failure:
              rand() < 0.4
                ? { kind: "waiting", seconds: 3 }
                : rand() < 0.5
                  ? { kind: "aborted" }
                  : { kind: "error", message: "boom" },
          }
        } else if (pick < 0.76) event = { type: "RETRY" }
        else if (pick < 0.82) event = { type: "WAIT_ELAPSED", gen: state.gen }
        else if (pick < 0.88) {
          event = { type: "SWITCH_MODE", popular: rand() < 0.5 }
        } else if (pick < 0.94) {
          event = {
            type: "SWITCH_SOURCE",
            source: rand() < 0.5 ? "hanime" : "nhentai",
            scrollTop: 0,
          }
        } else if (pick < 0.97) {
          event = { type: "PREFETCH_MODE", popular: rand() < 0.5 }
        } else {
          event = { type: "CANCEL_PENDING_SWITCH" }
        }
        const [next, effects] = transition(state, event)
        state = next
        // Invariants:
        const ids = state.items.map((i) => i.id)
        expect(new Set(ids).size).toBe(ids.length) // unique items
        for (const id of ids) expect(state.seen.has(id)).toBe(true)
        expect(state.activeIndex).toBeGreaterThanOrEqual(0)
        expect(state.bufferTarget).toBeGreaterThanOrEqual(1)
        expect(state.bufferTarget).toBeLessThanOrEqual(10)
        if (state.cycle.kind === "running") {
          expect(["initial", "ready"]).toContain(state.status.kind)
          expect(state.cycle.gen).toBe(state.gen)
        }
        for (const effect of effects) {
          if (effect.type === "FETCH_FIRST" || effect.type === "FETCH_BATCH") {
            // Fetch effects only into a live cycle of this gen,
            // never out of a terminal hold.
            expect(["initial", "ready"]).toContain(state.status.kind)
            expect(state.cycle.kind).toBe("running")
            if (state.cycle.kind === "running") {
              expect(effect.cycleId).toBe(state.cycle.cycleId)
              expect(effect.gen).toBe(state.gen)
            }
            expect(effect.excludeIds.length).toBeLessThanOrEqual(500)
          }
          if (effect.type === "FETCH_BATCH") {
            expect(effect.n).toBeGreaterThanOrEqual(1)
            expect(effect.n).toBeLessThanOrEqual(10)
          }
        }
      }
    }
  })
})

describe("feedMachine feed quality", () => {
  it("applying filters resets the feed and fetches the narrowed channel", async () => {
    const { sanitizeFilters } = await import("./filters")
    const [state, effects] = drive(settled(), [
      {
        type: "APPLY_FILTERS",
        filters: sanitizeFilters({ includeTags: ["a"] }, "nhentai"),
      },
    ])
    expect(state.items).toEqual([])
    expect(effects.map((e) => e.type)).toContain("SAVE_FILTERS_PREF")
    expect(effects).toContainEqual(
      expect.objectContaining({
        type: "FETCH_FIRST",
        filters: { includeTags: ["a"] },
      }),
    )
    // Seen survives the reset: no repeats across filter changes.
    expect(state.seen.has(1)).toBe(true)
  })

  it("popular window resets only in popular mode; random just persists", async () => {
    const [randomState, randomEffects] = drive(settled(), [
      { type: "SET_POPULAR_WINDOW", popularWindow: "month" },
    ])
    expect(randomState.items).toHaveLength(5)
    expect(randomState.filtersBySource.nhentai.popularWindow).toBe("month")
    expect(randomEffects.map((e) => e.type)).toEqual(["SAVE_FILTERS_PREF"])

    const [popular] = drive(settled(), [{ type: "SWITCH_MODE", popular: true }])
    const [windowed, effects] = drive(popular, [
      { type: "SET_POPULAR_WINDOW", popularWindow: "month" },
    ])
    expect(windowed.items).toEqual([])
    expect(effects).toContainEqual(
      expect.objectContaining({
        type: "FETCH_FIRST",
        mode: "popular",
        popularWindow: "month",
      }),
    )
  })

  it("more-like-this seeds similarity; mode switch and clear exit it", () => {
    const [similar, effects] = drive(settled(), [
      { type: "MORE_LIKE_THIS", id: 3 },
    ])
    expect(similar.similarTo).toEqual({ id: 3 })
    expect(similar.items).toEqual([])
    expect(effects).toContainEqual(
      expect.objectContaining({
        type: "FETCH_FIRST",
        similarTo: { id: 3 },
      }),
    )
    // Same-mode tap exits the seed instead of being a no-op.
    const [exited] = drive(similar, [{ type: "SWITCH_MODE", popular: false }])
    expect(exited.similarTo).toBeNull()
    const [cleared] = drive(similar, [{ type: "CLEAR_SIMILAR" }])
    expect(cleared.similarTo).toBeNull()
  })

  it("filters are preserved per source across switches", async () => {
    const { sanitizeFilters } = await import("./filters")
    let [state] = drive(settled(), [
      {
        type: "APPLY_FILTERS",
        filters: sanitizeFilters({ includeTags: ["a"] }, "nhentai"),
      },
    ])
    ;[state] = drive(state, [
      { type: "SWITCH_SOURCE", source: "hanime", scrollTop: 0 },
    ])
    expect(state.filtersBySource.nhentai.filters.includeTags).toEqual(["a"])
    expect(state.filtersBySource.hanime.filters.includeTags).toEqual([])
    ;[state] = drive(state, [
      { type: "SWITCH_SOURCE", source: "nhentai", scrollTop: 0 },
    ])
    expect(state.filtersBySource.nhentai.filters.includeTags).toEqual(["a"])
  })

  it("exhausted on a narrowed channel is flagged for Edit/Clear", async () => {
    const { feedExhaustedWithFilters, } = await import("./feedMachine")
    const { sanitizeFilters } = await import("./filters")
    const [filtered] = drive(settled(), [
      {
        type: "APPLY_FILTERS",
        filters: sanitizeFilters({ includeTags: ["zzz"] }, "nhentai"),
      },
    ])
    const cycle = filtered.cycle as Extract<
      typeof filtered.cycle,
      { kind: "running" }
    >
    const [exhaustedState] = drive(filtered, [
      {
        type: "CYCLE_FIRST_RESOLVED",
        cycleId: cycle.cycleId,
        gen: cycle.gen,
        result: { kind: "exhausted" },
      },
    ])
    expect(feedExhaustedWithFilters(exhaustedState)).toBe(true)
    // Unfiltered exhaustion is not the filters empty state.
    const [plain] = drive(start(), [{ type: "MOUNT" }])
    const plainCycle = plain.cycle as Extract<
      typeof plain.cycle,
      { kind: "running" }
    >
    const [plainExhausted] = drive(plain, [
      {
        type: "CYCLE_FIRST_RESOLVED",
        cycleId: plainCycle.cycleId,
        gen: plainCycle.gen,
        result: { kind: "exhausted" },
      },
    ])
    expect(feedExhaustedWithFilters(plainExhausted)).toBe(false)
  })
})

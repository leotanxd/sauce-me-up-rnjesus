import type {
  FeedItem,
  FeedMode,
  FeedSource,
  FeedState as FeedPageState,
} from "../../shared/api-types"
import { BUFFER_TARGET, HISTORY_KEEP, PREFETCH_ATTEMPTS } from "./config"
import type { SeenLists } from "./seenSauce"

/**
 * The feed as an explicit, pure state machine
 * (research-core-client-state §2): `transition(state, event)`
 * returns the next state plus effects-as-data for the hook's
 * runner to interpret. No React, no DOM, no timers, no fetch —
 * every judgement (staleness, dedupe, terminal holds, whether to
 * fetch more) lives here, so the transition table is unit-testable
 * without rendering anything.
 *
 * The buffer rule is a decision made inside the transition that
 * changed the buffer (append, index move, target change, wait
 * elapsed, retry, switch), not an effect watching state: if the
 * buffer is short and no cycle is running, the transition itself
 * emits the fetch effect and marks the cycle running. One cycle in
 * flight is then structural, not a guard.
 *
 * Behaviour preserved from the pre-machine hook: first card from a
 * single fetch, then the same cycle batch-fills to the buffer
 * target; duplicates filtered against the persisted per-channel
 * seen lists with bounded top-up attempts; a cycle that appends
 * nothing settles exhausted; partial progress re-fires a fresh
 * cycle; 503 waits auto-retry after Retry-After and hold against
 * scrolling; mode/source switches bump the generation so a late
 * resolution is inert by construction (one staleness check, at the
 * top of the cycle-event handlers); history trim past HISTORY_KEEP
 * emits scroll compensation; the incoming channel's first fetch
 * can be prefetched during the fade and consumed by the switch.
 */

export type FeedStatus =
  | { kind: "initial" } // no items yet
  | { kind: "ready" } // has items, no terminal hold
  | { kind: "waiting"; seconds: number } // Retry-After auto-retry armed
  | { kind: "failed"; message: string }
  | { kind: "exhausted"; message: string }

export type Cycle =
  | { kind: "idle" }
  | {
      kind: "running"
      cycleId: number
      gen: number
      phase: "first" | "refill"
      /** Further attempts allowed if this one does not fill. */
      attemptsLeft: number
      /** Items appended so far in the refill phase. */
      appended: number
    }

export interface CachedFeed {
  items: FeedItem[]
  activeIndex: number
  popular: boolean
  scrollTop: number
}

export interface PendingSwitch {
  source: FeedSource
  popular: boolean
  promiseId: number
}

export interface FeedMachineState {
  status: FeedStatus
  cycle: Cycle
  /** Bumped on mode/source switch; stale cycle events are inert. */
  gen: number
  source: FeedSource
  popular: boolean
  items: FeedItem[]
  activeIndex: number
  /** Seen IDs for the active channel (source + mode). */
  seen: ReadonlySet<number>
  seenLists: SeenLists
  /** Adaptive buffer target (lib/velocity.ts); starts at normal. */
  bufferTarget: number
  pendingSwitch: PendingSwitch | null
  sourceCache: ReadonlyMap<FeedSource, CachedFeed>
  mounted: boolean
  nextCycleId: number
  nextPromiseId: number
}

/** Result of a first-card fetch (session page of 1, or legacy single). */
export type FirstResult =
  | { kind: "item"; item: FeedItem }
  | { kind: "waiting"; seconds: number }
  | { kind: "exhausted" }

/** Result of a refill fetch (session page, or legacy batch). */
export interface BatchResult {
  items: FeedItem[]
  state: FeedPageState
  retryAfterSeconds?: number
}

export type FeedEvent =
  | { type: "MOUNT" }
  | { type: "UNMOUNT" }
  | { type: "ACTIVE_INDEX_CHANGED"; index: number }
  | { type: "BUFFER_TARGET_CHANGED"; target: number }
  | {
      type: "CYCLE_FIRST_RESOLVED"
      cycleId: number
      gen: number
      result: FirstResult
    }
  | {
      type: "CYCLE_BATCH_RESOLVED"
      cycleId: number
      gen: number
      result: BatchResult
    }
  | {
      type: "CYCLE_FAILED"
      cycleId: number
      gen: number
      failure:
        | { kind: "aborted" }
        | { kind: "waiting"; seconds: number }
        | { kind: "error"; message: string }
    }
  | { type: "WAIT_ELAPSED"; gen: number }
  | { type: "RETRY" }
  | { type: "PREFETCH_MODE"; popular: boolean }
  | { type: "SWITCH_MODE"; popular: boolean }
  | { type: "PREFETCH_SOURCE"; source: FeedSource }
  | { type: "SWITCH_SOURCE"; source: FeedSource; scrollTop: number }
  | { type: "CANCEL_PENDING_SWITCH" }

export type FeedEffect =
  | {
      type: "FETCH_FIRST"
      cycleId: number
      gen: number
      source: FeedSource
      mode: FeedMode
      excludeIds: number[]
      promiseId?: number
    }
  | {
      type: "FETCH_BATCH"
      cycleId: number
      gen: number
      source: FeedSource
      mode: FeedMode
      n: number
      excludeIds: number[]
    }
  | { type: "ABORT_CYCLE"; cycleId: number }
  | {
      type: "START_SWITCH_PREFETCH"
      promiseId: number
      source: FeedSource
      mode: FeedMode
      excludeIds: number[]
    }
  | { type: "ABORT_SWITCH_PREFETCH"; promiseId: number }
  | { type: "SCHEDULE_WAIT"; gen: number; seconds: number }
  | { type: "CLEAR_WAIT" }
  | { type: "PERSIST_SEEN"; lists: SeenLists }
  | { type: "SAVE_SOURCE_PREF"; source: FeedSource }
  | { type: "SCROLL_TO"; top: number }
  | { type: "TRIM_SCROLL_COMPENSATION"; cards: number }

export const EXHAUSTED_MESSAGE = "No new sauce right now."
export const FAILED_MESSAGE =
  "Could not load sauce. Check your connection and try again."
/** Wait used when a session page says "waiting" with no hint. */
export const DEFAULT_WAIT_SECONDS = 3
/** Server cap on excludeIds (feed-session contract). */
const MAX_EXCLUDE_IDS = 500

export function modeOf(popular: boolean): FeedMode {
  return popular ? "popular" : "random"
}

export function initialFeedState(init: {
  source: FeedSource
  seenLists: SeenLists
  bufferTarget?: number
}): FeedMachineState {
  return {
    status: { kind: "initial" },
    cycle: { kind: "idle" },
    gen: 0,
    source: init.source,
    popular: false,
    items: [],
    activeIndex: 0,
    seen: new Set(init.seenLists[init.source].random),
    seenLists: init.seenLists,
    bufferTarget: init.bufferTarget ?? BUFFER_TARGET,
    pendingSwitch: null,
    sourceCache: new Map(),
    mounted: false,
    nextCycleId: 1,
    nextPromiseId: 1,
  }
}

/** Unused cards ahead of the active one. */
export function bufferAhead(state: FeedMachineState): number {
  return state.items.length - 1 - state.activeIndex
}

/** The buffer rule: a fetch cycle should start now. */
export function needsRefill(state: FeedMachineState): boolean {
  if (state.cycle.kind !== "idle") return false
  if (state.status.kind !== "initial" && state.status.kind !== "ready") {
    return false
  }
  return state.items.length === 0 || bufferAhead(state) < state.bufferTarget
}

// ---- Derived selectors for the component (props unchanged) ----

export function feedError(state: FeedMachineState): string | null {
  return state.status.kind === "failed" || state.status.kind === "exhausted"
    ? state.status.message
    : null
}

export function feedWaitSeconds(state: FeedMachineState): number | null {
  return state.status.kind === "waiting" ? state.status.seconds : null
}

export function feedLoadingMore(state: FeedMachineState): boolean {
  return state.cycle.kind === "running"
}

// ---- Internals ----

/**
 * excludeIds for a session (re)create: the channel's seen IDs plus
 * the IDs currently in the feed, most recent last, capped at the
 * contract maximum. Current items are normally a subset of seen;
 * unioning them explicitly is the 410-recreate seed the contract
 * asks for.
 */
function excludeIdsFor(
  state: FeedMachineState,
  source: FeedSource,
  popular: boolean,
): number[] {
  const isCurrent = source === state.source && popular === state.popular
  const seen = isCurrent
    ? [...state.seen]
    : state.seenLists[source][modeOf(popular)]
  const ids = isCurrent ? [...seen, ...state.items.map((i) => i.id)] : seen
  const deduped: number[] = []
  const present = new Set<number>()
  for (let i = ids.length - 1; i >= 0; i--) {
    if (present.has(ids[i])) continue
    present.add(ids[i])
    deduped.push(ids[i])
    if (deduped.length >= MAX_EXCLUDE_IDS) break
  }
  return deduped.reverse()
}

function withSeenList(
  lists: SeenLists,
  source: FeedSource,
  popular: boolean,
  ids: number[],
): SeenLists {
  return {
    ...lists,
    [source]: { ...lists[source], [modeOf(popular)]: ids },
  }
}

/** Append unique items atomically; returns [state, appended]. */
function appendItems(
  state: FeedMachineState,
  batch: FeedItem[],
): [FeedMachineState, number] {
  const seen = new Set(state.seen)
  const fresh: FeedItem[] = []
  for (const item of batch) {
    if (seen.has(item.id)) continue
    seen.add(item.id)
    fresh.push(item)
  }
  if (fresh.length === 0) return [state, 0]
  const seenLists = withSeenList(
    state.seenLists,
    state.source,
    state.popular,
    [...seen],
  )
  return [
    {
      ...state,
      status: { kind: "ready" },
      items: [...state.items, ...fresh],
      seen,
      seenLists,
    },
    fresh.length,
  ]
}

/**
 * Start a fetch cycle iff the buffer rule says so. `promiseId`
 * consumes a switch prefetch as the first card when the feed is
 * empty.
 */
function maybeStartCycle(
  state: FeedMachineState,
  effects: FeedEffect[],
  promiseId?: number,
): [FeedMachineState, FeedEffect[]] {
  if (!needsRefill(state)) return [state, effects]
  const cycleId = state.nextCycleId
  const first = state.items.length === 0
  const cycle: Cycle = {
    kind: "running",
    cycleId,
    gen: state.gen,
    phase: first ? "first" : "refill",
    attemptsLeft: PREFETCH_ATTEMPTS - 1,
    appended: 0,
  }
  const next = { ...state, cycle, nextCycleId: cycleId + 1 }
  if (first) {
    effects.push({
      type: "FETCH_FIRST",
      cycleId,
      gen: state.gen,
      source: state.source,
      mode: modeOf(state.popular),
      excludeIds: excludeIdsFor(state, state.source, state.popular),
      promiseId,
    })
  } else {
    effects.push({
      type: "FETCH_BATCH",
      cycleId,
      gen: state.gen,
      source: state.source,
      mode: modeOf(state.popular),
      n: Math.min(
        state.bufferTarget,
        state.bufferTarget - bufferAhead(state),
      ),
      excludeIds: excludeIdsFor(state, state.source, state.popular),
    })
  }
  return [next, effects]
}

function exhausted(
  state: FeedMachineState,
  effects: FeedEffect[],
): [FeedMachineState, FeedEffect[]] {
  return [
    {
      ...state,
      status: { kind: "exhausted", message: EXHAUSTED_MESSAGE },
      cycle: { kind: "idle" },
    },
    effects,
  ]
}

function waiting(
  state: FeedMachineState,
  effects: FeedEffect[],
  seconds: number,
): [FeedMachineState, FeedEffect[]] {
  effects.push({ type: "SCHEDULE_WAIT", gen: state.gen, seconds })
  return [
    { ...state, status: { kind: "waiting", seconds }, cycle: { kind: "idle" } },
    effects,
  ]
}

/** Stash the outgoing channel's seen set into its persisted list. */
function stashSeen(state: FeedMachineState): FeedMachineState {
  return {
    ...state,
    seenLists: withSeenList(state.seenLists, state.source, state.popular, [
      ...state.seen,
    ]),
  }
}

function startPendingSwitch(
  state: FeedMachineState,
  source: FeedSource,
  popular: boolean,
): [FeedMachineState, FeedEffect[]] {
  if (
    state.pendingSwitch?.source === source &&
    state.pendingSwitch?.popular === popular
  ) {
    return [state, []]
  }
  const effects: FeedEffect[] = []
  if (state.pendingSwitch) {
    effects.push({
      type: "ABORT_SWITCH_PREFETCH",
      promiseId: state.pendingSwitch.promiseId,
    })
  }
  const promiseId = state.nextPromiseId
  effects.push({
    type: "START_SWITCH_PREFETCH",
    promiseId,
    source,
    mode: modeOf(popular),
    excludeIds: excludeIdsFor(state, source, popular),
  })
  return [
    {
      ...state,
      pendingSwitch: { source, popular, promiseId },
      nextPromiseId: promiseId + 1,
    },
    effects,
  ]
}

function cancelPendingSwitch(
  state: FeedMachineState,
  effects: FeedEffect[],
): FeedMachineState {
  if (!state.pendingSwitch) return state
  effects.push({
    type: "ABORT_SWITCH_PREFETCH",
    promiseId: state.pendingSwitch.promiseId,
  })
  return { ...state, pendingSwitch: null }
}

/**
 * Shared switch landing: invalidate the old generation, abort its
 * cycle, clear any wait, consume a matching prefetch, and let the
 * buffer rule start whatever the incoming feed needs.
 */
function landSwitch(
  state: FeedMachineState,
  effects: FeedEffect[],
): [FeedMachineState, FeedEffect[]] {
  if (state.cycle.kind === "running") {
    effects.push({ type: "ABORT_CYCLE", cycleId: state.cycle.cycleId })
  }
  effects.push({ type: "CLEAR_WAIT" })
  const pending =
    state.pendingSwitch?.source === state.source &&
    state.pendingSwitch?.popular === state.popular
      ? state.pendingSwitch
      : null
  let next: FeedMachineState = {
    ...state,
    gen: state.gen + 1,
    cycle: { kind: "idle" },
    pendingSwitch: null,
  }
  if (!pending && state.pendingSwitch) {
    effects.push({
      type: "ABORT_SWITCH_PREFETCH",
      promiseId: state.pendingSwitch.promiseId,
    })
  }
  // The gen bump above must not orphan the cycle maybeStartCycle
  // is about to start: it reads gen from the state it is given.
  ;[next, effects] = maybeStartCycle(next, effects, pending?.promiseId)
  return [next, effects]
}

function isStale(
  state: FeedMachineState,
  cycleId: number,
  gen: number,
): boolean {
  return (
    state.cycle.kind !== "running" ||
    state.cycle.cycleId !== cycleId ||
    state.cycle.gen !== gen ||
    gen !== state.gen
  )
}

export function transition(
  state: FeedMachineState,
  event: FeedEvent,
): [FeedMachineState, FeedEffect[]] {
  switch (event.type) {
    case "MOUNT": {
      if (state.mounted) return [state, []]
      const next = { ...state, mounted: true }
      if (next.status.kind === "waiting") {
        // StrictMode remount during a wait: the unmount cleared
        // the timer, so re-arm it rather than deadlocking.
        return [
          next,
          [
            {
              type: "SCHEDULE_WAIT",
              gen: next.gen,
              seconds: next.status.seconds,
            },
          ],
        ]
      }
      return maybeStartCycle(next, [])
    }

    case "UNMOUNT": {
      if (!state.mounted && state.cycle.kind === "idle" && !state.pendingSwitch) {
        return [state, []]
      }
      const effects: FeedEffect[] = []
      if (state.cycle.kind === "running") {
        effects.push({ type: "ABORT_CYCLE", cycleId: state.cycle.cycleId })
      }
      const next = cancelPendingSwitch(
        { ...state, mounted: false, cycle: { kind: "idle" } },
        effects,
      )
      effects.push({ type: "CLEAR_WAIT" })
      return [next, effects]
    }

    case "ACTIVE_INDEX_CHANGED": {
      const index = Math.max(0, event.index)
      if (index === state.activeIndex) return [state, []]
      const effects: FeedEffect[] = []
      let next: FeedMachineState = { ...state, activeIndex: index }
      // History trim: drop cards past HISTORY_KEEP behind the
      // active one, rebasing the index; the runner shifts
      // scrollTop by the same count before paint. Never trim the
      // active card itself (index may sit on the loading slot
      // past the last item).
      if (index > HISTORY_KEEP) {
        const trim = Math.min(
          index - HISTORY_KEEP,
          Math.max(0, state.items.length - 1 - HISTORY_KEEP),
        )
        if (trim > 0) {
          next = {
            ...next,
            items: state.items.slice(trim),
            activeIndex: index - trim,
          }
          effects.push({ type: "TRIM_SCROLL_COMPENSATION", cards: trim })
        }
      }
      // Terminal holds: the index moves, no fetch starts.
      return maybeStartCycle(next, effects)
    }

    case "BUFFER_TARGET_CHANGED": {
      const target = Math.max(1, Math.min(10, Math.round(event.target)))
      if (target === state.bufferTarget) return [state, []]
      // A fall never cancels an in-flight cycle (items already
      // paid for just sit in the buffer); a rise refills at once.
      return maybeStartCycle({ ...state, bufferTarget: target }, [])
    }

    case "CYCLE_FIRST_RESOLVED": {
      if (isStale(state, event.cycleId, event.gen)) return [state, []]
      const cycle = state.cycle as Extract<Cycle, { kind: "running" }>
      if (cycle.phase !== "first") return [state, []]
      const { result } = event
      if (result.kind === "waiting") return waiting(state, [], result.seconds)
      if (result.kind === "exhausted") return exhausted(state, [])
      const [appendedState, appended] = appendItems(state, [result.item])
      if (appended === 0) {
        // Already-seen single: bounded duplicate retries.
        if (cycle.attemptsLeft <= 0) return exhausted(state, [])
        return [
          {
            ...state,
            cycle: { ...cycle, attemptsLeft: cycle.attemptsLeft - 1 },
          },
          [
            {
              type: "FETCH_FIRST",
              cycleId: cycle.cycleId,
              gen: cycle.gen,
              source: state.source,
              mode: modeOf(state.popular),
              excludeIds: excludeIdsFor(state, state.source, state.popular),
            },
          ],
        ]
      }
      const effects: FeedEffect[] = [
        { type: "PERSIST_SEEN", lists: appendedState.seenLists },
      ]
      if (bufferAhead(appendedState) >= appendedState.bufferTarget) {
        return [{ ...appendedState, cycle: { kind: "idle" } }, effects]
      }
      // First card is in; batch-fill the buffer in the same cycle.
      const refillCycle: Cycle = {
        ...cycle,
        phase: "refill",
        attemptsLeft: PREFETCH_ATTEMPTS - 1,
        appended: 0,
      }
      effects.push({
        type: "FETCH_BATCH",
        cycleId: cycle.cycleId,
        gen: cycle.gen,
        source: state.source,
        mode: modeOf(state.popular),
        n: Math.min(
          appendedState.bufferTarget,
          appendedState.bufferTarget - bufferAhead(appendedState),
        ),
        excludeIds: excludeIdsFor(
          appendedState,
          appendedState.source,
          appendedState.popular,
        ),
      })
      return [{ ...appendedState, cycle: refillCycle }, effects]
    }

    case "CYCLE_BATCH_RESOLVED": {
      if (isStale(state, event.cycleId, event.gen)) return [state, []]
      const cycle = state.cycle as Extract<Cycle, { kind: "running" }>
      if (cycle.phase !== "refill") return [state, []]
      const [appendedState, appended] = appendItems(state, event.result.items)
      const effects: FeedEffect[] = []
      if (appended > 0) {
        effects.push({ type: "PERSIST_SEEN", lists: appendedState.seenLists })
      }
      const cycleAppended = cycle.appended + appended
      if (bufferAhead(appendedState) >= appendedState.bufferTarget) {
        return [{ ...appendedState, cycle: { kind: "idle" } }, effects]
      }
      if (event.result.state === "exhausted") {
        return exhausted(appendedState, effects)
      }
      if (event.result.state === "waiting") {
        return waiting(
          appendedState,
          effects,
          event.result.retryAfterSeconds ?? DEFAULT_WAIT_SECONDS,
        )
      }
      if (cycle.attemptsLeft > 0) {
        // Duplicates ate into the shortfall: top up, bounded.
        effects.push({
          type: "FETCH_BATCH",
          cycleId: cycle.cycleId,
          gen: cycle.gen,
          source: state.source,
          mode: modeOf(state.popular),
          n: Math.min(
            appendedState.bufferTarget,
            appendedState.bufferTarget - bufferAhead(appendedState),
          ),
          excludeIds: excludeIdsFor(
            appendedState,
            appendedState.source,
            appendedState.popular,
          ),
        })
        return [
          {
            ...appendedState,
            cycle: {
              ...cycle,
              attemptsLeft: cycle.attemptsLeft - 1,
              appended: cycleAppended,
            },
          },
          effects,
        ]
      }
      if (cycleAppended === 0) return exhausted(appendedState, effects)
      // Partial progress but still short: a fresh cycle re-fires.
      // Each such cycle appends >= 1, so this terminates at the
      // target (or in exhaustion) — never a spin.
      return maybeStartCycle(
        { ...appendedState, cycle: { kind: "idle" } },
        effects,
      )
    }

    case "CYCLE_FAILED": {
      if (isStale(state, event.cycleId, event.gen)) return [state, []]
      const { failure } = event
      if (failure.kind === "waiting") {
        return waiting(state, [], failure.seconds)
      }
      if (failure.kind === "error") {
        return [
          {
            ...state,
            status: { kind: "failed", message: failure.message },
            cycle: { kind: "idle" },
          },
          [],
        ]
      }
      // Aborted while still mounted in the same generation
      // (StrictMode replacement): re-evaluate the buffer rule so
      // the feed can never deadlock on loading.
      const idle = { ...state, cycle: { kind: "idle" } as Cycle }
      return state.mounted ? maybeStartCycle(idle, []) : [idle, []]
    }

    case "WAIT_ELAPSED": {
      if (state.status.kind !== "waiting" || event.gen !== state.gen) {
        return [state, []]
      }
      const next: FeedMachineState = {
        ...state,
        status:
          state.items.length > 0 ? { kind: "ready" } : { kind: "initial" },
      }
      return maybeStartCycle(next, [])
    }

    case "RETRY": {
      if (state.cycle.kind === "running") return [state, []]
      const effects: FeedEffect[] = [{ type: "CLEAR_WAIT" }]
      const next: FeedMachineState = {
        ...state,
        status:
          state.items.length > 0 ? { kind: "ready" } : { kind: "initial" },
      }
      return maybeStartCycle(next, effects)
    }

    case "PREFETCH_MODE": {
      if (event.popular === state.popular) return [state, []]
      return startPendingSwitch(state, state.source, event.popular)
    }

    case "SWITCH_MODE": {
      if (event.popular === state.popular) {
        const effects: FeedEffect[] = []
        return [cancelPendingSwitch(state, effects), effects]
      }
      const stashed = stashSeen(state)
      const effects: FeedEffect[] = [
        { type: "PERSIST_SEEN", lists: stashed.seenLists },
        { type: "SCROLL_TO", top: 0 },
      ]
      const next: FeedMachineState = {
        ...stashed,
        status: { kind: "initial" },
        popular: event.popular,
        items: [],
        activeIndex: 0,
        seen: new Set(
          stashed.seenLists[state.source][modeOf(event.popular)],
        ),
      }
      return landSwitch(next, effects)
    }

    case "PREFETCH_SOURCE": {
      if (event.source === state.source) return [state, []]
      const cached = state.sourceCache.get(event.source)
      // A cached feed restores instantly; no fetch needed.
      if ((cached?.items.length ?? 0) > 0) return [state, []]
      return startPendingSwitch(state, event.source, cached?.popular ?? false)
    }

    case "SWITCH_SOURCE": {
      if (event.source === state.source) {
        const effects: FeedEffect[] = []
        return [cancelPendingSwitch(state, effects), effects]
      }
      const stashed = stashSeen(state)
      const sourceCache = new Map(stashed.sourceCache)
      sourceCache.set(state.source, {
        items: state.items,
        activeIndex: state.activeIndex,
        popular: state.popular,
        scrollTop: event.scrollTop,
      })
      const cached = sourceCache.get(event.source)
      const popular = cached?.popular ?? false
      const items = cached?.items ?? []
      const effects: FeedEffect[] = [
        { type: "PERSIST_SEEN", lists: stashed.seenLists },
        { type: "SAVE_SOURCE_PREF", source: event.source },
        { type: "SCROLL_TO", top: cached?.scrollTop ?? 0 },
      ]
      const next: FeedMachineState = {
        ...stashed,
        status: items.length > 0 ? { kind: "ready" } : { kind: "initial" },
        source: event.source,
        popular,
        items,
        activeIndex: cached?.activeIndex ?? 0,
        seen: new Set(stashed.seenLists[event.source][modeOf(popular)]),
        sourceCache,
      }
      return landSwitch(next, effects)
    }

    case "CANCEL_PENDING_SWITCH": {
      const effects: FeedEffect[] = []
      return [cancelPendingSwitch(state, effects), effects]
    }
  }
}

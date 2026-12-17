import type {
  FeedItem,
  FeedMode,
  FeedSource,
  FeedState as FeedPageState,
} from "../../shared/api-types"
import { BUFFER_TARGET, HISTORY_KEEP, PREFETCH_ATTEMPTS } from "./config"
import {
  channelKey,
  defaultFiltersBySource,
  effectivePopularWindow,
  isNarrowedChannel,
  sanitizeFilters,
  sanitizePopularWindow,
  toWireFilters,
  type ChannelIdentity,
  type FeedFilters,
  type FeedFiltersWire,
  type FiltersBySource,
  type PopularWindow,
  type SimilarTo,
} from "./filters"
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
  /** Channel identity the cached items belong to; a cache whose
   * key no longer matches the source's current filters/window/
   * similar identity is stale and must not be restored. */
  channelKey: string
  similarTo: SimilarTo | null
}

export interface PendingSwitch {
  source: FeedSource
  popular: boolean
  promiseId: number
  /** Identity of the prefetched channel; consumed only by a
   * switch landing on exactly that channel. */
  channelKey: string
}

export interface FeedMachineState {
  status: FeedStatus
  cycle: Cycle
  /** Bumped on mode/source switch; stale cycle events are inert. */
  gen: number
  source: FeedSource
  popular: boolean
  /** Per-source filters + popular window (persisted); the active
   * source's entry is part of the channel identity. */
  filtersBySource: FiltersBySource
  /** More-like-this seed for the active channel, or null. Forces
   * the similarity channel server-side; filters still apply. */
  similarTo: SimilarTo | null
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
  | { type: "APPLY_FILTERS"; filters: FeedFilters }
  | { type: "SET_POPULAR_WINDOW"; popularWindow: PopularWindow }
  | { type: "MORE_LIKE_THIS"; id: number }
  | { type: "CLEAR_SIMILAR" }

/** The narrowed-channel fields a fetch effect carries to the API
 * client; all absent on the default channel. */
export interface FetchChannelFields {
  filters?: FeedFiltersWire
  popularWindow?: PopularWindow
  similarTo?: SimilarTo
}

export type FeedEffect =
  | ({
      type: "FETCH_FIRST"
      cycleId: number
      gen: number
      source: FeedSource
      mode: FeedMode
      excludeIds: number[]
      promiseId?: number
    } & FetchChannelFields)
  | ({
      type: "FETCH_BATCH"
      cycleId: number
      gen: number
      source: FeedSource
      mode: FeedMode
      n: number
      excludeIds: number[]
    } & FetchChannelFields)
  | { type: "ABORT_CYCLE"; cycleId: number }
  | ({
      type: "START_SWITCH_PREFETCH"
      promiseId: number
      source: FeedSource
      mode: FeedMode
      excludeIds: number[]
    } & FetchChannelFields)
  | { type: "ABORT_SWITCH_PREFETCH"; promiseId: number }
  | { type: "SCHEDULE_WAIT"; gen: number; seconds: number }
  | { type: "CLEAR_WAIT" }
  | { type: "PERSIST_SEEN"; lists: SeenLists }
  | { type: "SAVE_SOURCE_PREF"; source: FeedSource }
  | { type: "SAVE_FILTERS_PREF"; record: FiltersBySource }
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
  filtersBySource?: FiltersBySource
}): FeedMachineState {
  return {
    status: { kind: "initial" },
    cycle: { kind: "idle" },
    gen: 0,
    source: init.source,
    popular: false,
    filtersBySource: init.filtersBySource ?? defaultFiltersBySource(),
    similarTo: null,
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

/** The active channel's identity (source/mode/filters/window/seed). */
export function currentIdentity(state: FeedMachineState): ChannelIdentity {
  const entry = state.filtersBySource[state.source]
  return {
    source: state.source,
    mode: modeOf(state.popular),
    filters: entry.filters,
    popularWindow: entry.popularWindow,
    similarTo: state.similarTo,
  }
}

/** Exhausted on a narrowed channel: the empty state offers
 * Edit/Clear filters instead of the generic retry. */
export function feedExhaustedWithFilters(state: FeedMachineState): boolean {
  return (
    state.status.kind === "exhausted" &&
    isNarrowedChannel(currentIdentity(state))
  )
}

/** Wire fields for a channel identity; empty on the default
 * channel so fetch effects stay byte-identical to before. */
function fetchFields(identity: ChannelIdentity): FetchChannelFields {
  const fields: FetchChannelFields = {}
  const filters = toWireFilters(identity.filters, identity.source)
  if (filters) fields.filters = filters
  const popularWindow = effectivePopularWindow(identity)
  if (popularWindow) fields.popularWindow = popularWindow
  if (identity.similarTo) fields.similarTo = identity.similarTo
  return fields
}

function identityFor(
  state: FeedMachineState,
  source: FeedSource,
  popular: boolean,
  similarTo: SimilarTo | null,
): ChannelIdentity {
  const entry = state.filtersBySource[source]
  return {
    source,
    mode: modeOf(popular),
    filters: entry.filters,
    popularWindow: entry.popularWindow,
    similarTo,
  }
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
      ...fetchFields(currentIdentity(state)),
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
      ...fetchFields(currentIdentity(state)),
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
  similarTo: SimilarTo | null,
): [FeedMachineState, FeedEffect[]] {
  const identity = identityFor(state, source, popular, similarTo)
  const key = channelKey(identity)
  if (state.pendingSwitch?.channelKey === key) {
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
    ...fetchFields(identity),
  })
  return [
    {
      ...state,
      pendingSwitch: { source, popular, promiseId, channelKey: key },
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
    state.pendingSwitch?.channelKey === channelKey(currentIdentity(state))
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

/**
 * Shared channel reset for mode/filter/window/similar changes:
 * stash seen, drop the items, restart from the top of the new
 * channel. landSwitch aborts the old cycle, bumps the generation,
 * and consumes a pending prefetch only when it targeted exactly
 * this channel identity.
 */
function resetChannel(
  state: FeedMachineState,
  patch: Partial<FeedMachineState>,
  extraEffects: FeedEffect[] = [],
): [FeedMachineState, FeedEffect[]] {
  const stashed = stashSeen(state)
  const next: FeedMachineState = {
    ...stashed,
    ...patch,
    status: { kind: "initial" },
    items: [],
    activeIndex: 0,
  }
  next.seen = new Set(
    stashed.seenLists[next.source][modeOf(next.popular)],
  )
  const effects: FeedEffect[] = [
    { type: "PERSIST_SEEN", lists: stashed.seenLists },
    ...extraEffects,
    { type: "SCROLL_TO", top: 0 },
  ]
  return landSwitch(next, effects)
}

/** The cached feed for a source, only when its channel identity
 * still matches that source's current filters/window/seed. */
function validCache(
  state: FeedMachineState,
  source: FeedSource,
): CachedFeed | undefined {
  const cached = state.sourceCache.get(source)
  if (!cached) return undefined
  const key = channelKey(
    identityFor(state, source, cached.popular, cached.similarTo),
  )
  return cached.channelKey === key ? cached : undefined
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
              ...fetchFields(currentIdentity(state)),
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
        ...fetchFields(currentIdentity(appendedState)),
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
          ...fetchFields(currentIdentity(appendedState)),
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
      // Same mode with no similarity seed: nothing to prefetch.
      // With a seed active, the prefetch targets the plain mode
      // channel the switch will exit to.
      if (event.popular === state.popular && state.similarTo === null) {
        return [state, []]
      }
      return startPendingSwitch(state, state.source, event.popular, null)
    }

    case "SWITCH_MODE": {
      if (event.popular === state.popular && state.similarTo === null) {
        const effects: FeedEffect[] = []
        return [cancelPendingSwitch(state, effects), effects]
      }
      // Random/Popular always exits more-like-this, even when the
      // tapped mode is the one already showing.
      return resetChannel(state, { popular: event.popular, similarTo: null })
    }

    case "PREFETCH_SOURCE": {
      if (event.source === state.source) return [state, []]
      const cached = validCache(state, event.source)
      // A cached feed restores instantly; no fetch needed.
      if ((cached?.items.length ?? 0) > 0) return [state, []]
      return startPendingSwitch(
        state,
        event.source,
        cached?.popular ?? false,
        cached?.similarTo ?? null,
      )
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
        channelKey: channelKey(currentIdentity(state)),
        similarTo: state.similarTo,
      })
      const cached = validCache({ ...state, sourceCache }, event.source)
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
        similarTo: cached?.similarTo ?? null,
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

    case "APPLY_FILTERS": {
      // An explicit apply always starts a fresh session for the
      // (possibly unchanged) filter set — from the exhausted
      // state that is the retry the user asked for. The seed
      // survives: filters apply on top of more-like-this.
      const filters = sanitizeFilters(event.filters, state.source)
      const record: FiltersBySource = {
        ...state.filtersBySource,
        [state.source]: { ...state.filtersBySource[state.source], filters },
      }
      return resetChannel(state, { filtersBySource: record }, [
        { type: "SAVE_FILTERS_PREF", record },
      ])
    }

    case "SET_POPULAR_WINDOW": {
      // Hanime has no window UI; ignore rather than split its
      // channel on a control it never showed.
      if (state.source !== "nhentai") return [state, []]
      const popularWindow = sanitizePopularWindow(event.popularWindow)
      if (popularWindow === state.filtersBySource.nhentai.popularWindow) {
        return [state, []]
      }
      const record: FiltersBySource = {
        ...state.filtersBySource,
        nhentai: { ...state.filtersBySource.nhentai, popularWindow },
      }
      // In random mode the window is inert until Popular is
      // picked: persist it without disturbing the feed.
      if (!state.popular || state.similarTo !== null) {
        return [
          { ...state, filtersBySource: record },
          [{ type: "SAVE_FILTERS_PREF", record }],
        ]
      }
      return resetChannel(state, { filtersBySource: record }, [
        { type: "SAVE_FILTERS_PREF", record },
      ])
    }

    case "MORE_LIKE_THIS": {
      if (!Number.isInteger(event.id) || event.id <= 0) return [state, []]
      if (state.similarTo?.id === event.id) return [state, []]
      // The seed itself is already in the seen set (it was served
      // in this feed), so the client dedupe also excludes it.
      return resetChannel(state, { similarTo: { id: event.id } })
    }

    case "CLEAR_SIMILAR": {
      if (state.similarTo === null) return [state, []]
      return resetChannel(state, { similarTo: null })
    }
  }
}

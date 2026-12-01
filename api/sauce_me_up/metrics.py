"""In-process metrics registry (Package 4): plain counters + locks.

Deliberately boring: a fixed, low-cardinality set of counters and
two duration summaries (batch + single pick), kept in dicts behind
a lock and served as JSON by /api/metrics. No per-gallery labels (cardinality AND
privacy), no new dependency, no external service — the numbers live
and die with the process, which matches the single-instance
deployment (see DEPLOY.md's scale-out note). Their job is tuning:
the Package 2 cooldown/budget defaults and the Package 3 cache/pool
sizing were chosen generously on purpose, and these counters are
how later changes earn tighter values.

Consumers receive the registry by injection and may pass None
(metrics disabled / direct construction), in which case every
instrumentation site simply skips counting.
"""

import threading
import time

from sauce_me_up.upstream.errors import TransientKind

# Upstream endpoint classes: the only upstream URLs are search,
# gallery detail, and the CDN config; anything else is "other".
ENDPOINT_CLASSES = ("search", "detail", "cdn", "other")
# Per-attempt outcomes: HTTP status classes, plus transport failures
# (no response at all) as their own class.
STATUS_CLASSES = ("2xx", "3xx", "4xx", "5xx", "network_error")
# Feed modes, for pool refill counts.
POOL_MODES = ("random", "popular")
# The classified transient failure classes a detail fetch can fail
# with when a pick falls back to serving unverified (Availability
# mode): the upstream blocked us, or an UpstreamTransientError kind.
# A fixed tuple — the per-class fallback counters below are the only
# label the fallback metric ever takes, so cardinality stays at 4.
# The kind labels are DERIVED from TransientKind (B3): the enum is
# the single source, so a class metrics cannot count cannot be
# raised, and every raisable kind has a counter from boot.
FALLBACK_CLASSES = ("blocked", *(kind.value for kind in TransientKind))

# Duration bucket bounds (seconds), shared by the batch and pick
# summaries. A duration lands in exactly one bucket: the first
# bound it fits, else "over".
BATCH_DURATION_BOUNDS = (1.0, 5.0, 10.0, 20.0, 45.0)


def _bucket_keys() -> list[str]:
    keys = [f"le_{int(bound)}s" for bound in BATCH_DURATION_BOUNDS]
    keys.append("over")
    return keys


def _new_duration_summary() -> dict:
    """One zeroed duration summary's mutable state."""
    return {
        "count": 0,
        "sum": 0.0,
        "max": 0.0,
        "buckets": {key: 0 for key in _bucket_keys()},
    }


def _record_duration(state: dict, seconds: float) -> None:
    state["count"] += 1
    state["sum"] += seconds
    state["max"] = max(state["max"], seconds)
    for bound, key in zip(BATCH_DURATION_BOUNDS, _bucket_keys(), strict=False):
        if seconds <= bound:
            state["buckets"][key] += 1
            break
    else:
        state["buckets"]["over"] += 1


def _duration_snapshot(state: dict) -> dict:
    return {
        "count": state["count"],
        "sum": round(state["sum"], 6),
        "max": round(state["max"], 6),
        "buckets": dict(state["buckets"]),
    }


def _initial_counters() -> dict[str, int]:
    """The full fixed counter set, zeroed — the snapshot's shape is
    stable from boot, so consumers never guess which keys exist."""
    counters: dict[str, int] = {}
    for endpoint in ENDPOINT_CLASSES:
        for status in STATUS_CLASSES:
            counters[f"upstream.calls.{endpoint}.{status}"] = 0
    counters["upstream.retries"] = 0
    counters["upstream.rate_limited"] = 0  # 429 responses observed
    counters["upstream.cooldown_activations"] = 0
    counters["upstream.budget_exhausted"] = 0
    counters["detail_cache.hits"] = 0
    counters["detail_cache.misses"] = 0
    for mode in POOL_MODES:
        counters[f"pool.refills.{mode}"] = 0
        counters[f"pool.background_refills.{mode}"] = 0
    # Pick outcomes, counted once per event in SaucePicker.next:
    # a verified serve, each rejected candidate (re-roll), the
    # unverified last-resort serve, and each pick that 502s.
    counters["picks.served"] = 0
    counters["picks.rerolled"] = 0
    counters["picks.fallback"] = 0
    for failure_class in FALLBACK_CLASSES:
        counters[f"picks.fallback.{failure_class}"] = 0
    counters["picks.error"] = 0
    # Single-pick admission (prefetch plan): /next calls admitted
    # vs shed by the pick cap in SaucePicker.next_single. Batch
    # picks are NOT admissions — they never pass that gate.
    counters["picks.admission.accepted"] = 0
    counters["picks.admission.rejected"] = 0
    return counters


class Metrics:
    """Thread-safe counters + batch/pick duration summaries."""

    def __init__(self, clock=time.monotonic):
        self._clock = clock
        self._started_at = clock()
        self._lock = threading.Lock()
        self._counters = _initial_counters()
        self._batch_duration = _new_duration_summary()
        self._pick_duration = _new_duration_summary()

    def _incr(self, name: str, amount: int = 1) -> None:
        with self._lock:
            self._counters[name] = self._counters.get(name, 0) + amount

    # -- Upstream (JsonHttpClient) ------------------------------------

    def upstream_call(self, endpoint_class: str, status_class: str) -> None:
        """One upstream attempt and how it ended."""
        self._incr(f"upstream.calls.{endpoint_class}.{status_class}")

    def upstream_retry(self) -> None:
        """An attempt beyond the first within one get_json call."""
        self._incr("upstream.retries")

    def upstream_rate_limited(self) -> None:
        """A 429 response was observed."""
        self._incr("upstream.rate_limited")

    def cooldown_activated(self) -> None:
        """The shared cooldown window was set or extended."""
        self._incr("upstream.cooldown_activations")

    def budget_exhausted(self) -> None:
        """A call failed fast because the request budget ran out."""
        self._incr("upstream.budget_exhausted")

    # -- Detail cache (SaucePicker lookups) ----------------------------

    def detail_cache_hit(self) -> None:
        self._incr("detail_cache.hits")

    def detail_cache_miss(self) -> None:
        self._incr("detail_cache.misses")

    # -- Search pools ---------------------------------------------------

    def pool_refill(self, mode: str) -> None:
        """One search page fetched into a mode's pool (any path)."""
        self._incr(f"pool.refills.{mode}")

    def pool_background_refill(self, mode: str) -> None:
        """A refill that ran on the background low-water thread."""
        self._incr(f"pool.background_refills.{mode}")

    # -- Picks ----------------------------------------------------------

    def pick_served(self) -> None:
        self._incr("picks.served")

    def pick_rerolled(self) -> None:
        self._incr("picks.rerolled")

    def pick_fallback(self, failure_class: str | TransientKind) -> None:
        """An unverified serve, counted in the total AND under its
        classified transient failure class (FALLBACK_CLASSES only —
        an unknown class counts in the total alone, keeping the
        snapshot's key set fixed). Callers pass "blocked" or a
        TransientKind; since B3 the kind is an enum whose values are
        exactly the non-"blocked" classes, so every typed transient
        failure lands in its per-class counter."""
        self._incr("picks.fallback")
        if failure_class in FALLBACK_CLASSES:
            self._incr(f"picks.fallback.{failure_class}")

    def pick_error(self) -> None:
        self._incr("picks.error")

    def pick_admission_accepted(self) -> None:
        """A /next call admitted by the pick cap (next_single)."""
        self._incr("picks.admission.accepted")

    def pick_admission_rejected(self) -> None:
        """A /next call shed by the pick cap with a fast 503."""
        self._incr("picks.admission.rejected")

    # -- Durations --------------------------------------------------------

    def observe_batch_duration(self, seconds: float) -> None:
        with self._lock:
            _record_duration(self._batch_duration, seconds)

    def observe_pick_duration(self, seconds: float) -> None:
        """One admitted single pick's wall time (next_single)."""
        with self._lock:
            _record_duration(self._pick_duration, seconds)

    # -- Snapshot ---------------------------------------------------------

    def snapshot(self) -> dict:
        """The /api/metrics body: counters + duration summaries."""
        with self._lock:
            return {
                "uptimeSeconds": round(self._clock() - self._started_at, 3),
                "counters": dict(self._counters),
                "batchDurationSeconds": _duration_snapshot(self._batch_duration),
                "pickDurationSeconds": _duration_snapshot(self._pick_duration),
            }

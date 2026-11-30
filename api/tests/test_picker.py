"""SaucePicker policy: verification, re-rolls, no-repeat, accounting."""

import threading
import time

import pytest
from conftest import FakeClient, make_detail, make_picker
from fastapi import HTTPException

from sauce_me_up.config import Settings
from sauce_me_up.metrics import Metrics
from sauce_me_up.stores import RecentServedStore
from sauce_me_up.upstream.errors import (
    ResourceNotFoundError,
    UpstreamBlocked,
    UpstreamTransientError,
)
from sauce_me_up.upstream.http_client import JsonHttpClient
from sauce_me_up.upstream.models import GallerySummary
from sauce_me_up.upstream.pools import FeedMode, SearchPool

NOT_FOUND = ResourceNotFoundError("gone")
# A CLASSIFIED transient (improvement plan C): the fallback serves
# unverified only for the typed classes, so the fixture must be one.
TRANSIENT = UpstreamTransientError("upstream hiccup", kind="transport")


def test_happy_path_shape_and_remember():
    recent = RecentServedStore()
    picker = make_picker(FakeClient(draws=[1]), recent=recent)
    item = picker.next()
    assert item.id == 1
    assert item.title == "Title 1"  # search title wins the priority
    assert item.url == "https://nhentai.net/g/1/"
    assert item.first_image_url == "https://cdn.example/galleries/1/1.jpg"
    assert item.page_count == 2  # from the detail, free with verification
    assert 1 in recent


def test_non_english_pick_is_rerolled_not_served():
    client = FakeClient(
        draws=[1, 2],
        details={1: make_detail(1, languages=("japanese",))},
    )
    picker = make_picker(client)
    assert picker.next().id == 2


def test_recent_duplicate_is_skipped_before_any_detail_fetch():
    recent = RecentServedStore()
    recent.remember(1)
    client = FakeClient(draws=[1, 2])
    picker = make_picker(client, recent=recent)
    assert picker.next().id == 2
    assert client.detail_calls == [2]  # 1 was skipped on the recent check


def test_draw_failure_maps_to_502():
    recent = RecentServedStore()
    client = FakeClient(draws=[RuntimeError("upstream down")])
    picker = make_picker(client, recent=recent)
    with pytest.raises(HTTPException) as excinfo:
        picker.next()
    assert excinfo.value.status_code == 502
    # The first failed draw counts as an attempt and is retried
    # (MD §1.2a): the 502 lands only on the SECOND consecutive
    # draw failure (here, the exhausted queue failing again).
    assert client.draw_calls == 2
    # A failed draw never reserves anything.
    assert len(recent._ids) == 0


def test_first_draw_failure_is_retried_and_can_still_serve():
    client = FakeClient(draws=[RuntimeError("upstream hiccup"), 1])
    picker = make_picker(client)
    assert picker.next().id == 1
    assert client.draw_calls == 2


def test_detail_transient_failure_serves_that_gallery_unverified():
    client = FakeClient(draws=[1, 2], details={1: TRANSIENT})
    picker = make_picker(client)
    item = picker.next()
    # Served at once on the search filter alone (MD §1.1): no
    # re-roll, so the second draw is never spent.
    assert item.id == 1
    assert item.page_count is None  # unverified: no detail, no count
    assert client.draw_calls == 1


def test_detail_404_is_never_served():
    client = FakeClient(draws=[1, 2], details={1: NOT_FOUND})
    picker = make_picker(client)
    assert picker.next().id == 2


def test_all_transient_failures_serve_the_first_unverified_once():
    client = FakeClient(draws=[1, 2] * 4, details={1: TRANSIENT, 2: TRANSIENT})
    picker = make_picker(client)
    item = picker.next()
    assert item.id == 1  # the first candidate, served immediately
    assert item.page_count is None  # unverified: no detail, no count
    assert client.draw_calls == 1  # no re-rolls were spent


def test_all_404_raises_502_and_remembers_nothing():
    recent = RecentServedStore()
    client = FakeClient(draws=[1, 2] * 4, details={1: NOT_FOUND, 2: NOT_FOUND})
    picker = make_picker(client, recent=recent)
    with pytest.raises(HTTPException) as excinfo:
        picker.next()
    assert excinfo.value.status_code == 502
    assert 1 not in recent
    assert 2 not in recent


def test_batch_happy_path():
    picker = make_picker(FakeClient(draws=[1, 2, 3]))
    result = picker.batch(3)
    assert result.errors == 0
    assert sorted(item.id for item in result.items) == [1, 2, 3]


def test_batch_partial_failure_accounting():
    client = FakeClient(draws=[10, RuntimeError("draw boom"), 11])
    picker = make_picker(client)
    result = picker.batch(3)
    assert result.errors == 1
    assert sorted(item.id for item in result.items) == [10, 11]


def test_batch_with_nothing_served_raises_502():
    client = FakeClient(draws=[1, 2] * 8, details={1: NOT_FOUND, 2: NOT_FOUND})
    picker = make_picker(client)
    with pytest.raises(HTTPException) as excinfo:
        picker.batch(2)
    assert excinfo.value.status_code == 502


def test_pages_happy_path():
    picker = make_picker(FakeClient())
    result = picker.pages(5)
    assert result.id == 5
    assert result.count == 2
    assert result.images == [
        "https://cdn.example/galleries/5/1.jpg",
        "https://cdn.example/galleries/5/2.jpg",
    ]


def test_pages_404_maps_to_404():
    picker = make_picker(FakeClient(details={5: NOT_FOUND}))
    with pytest.raises(HTTPException) as excinfo:
        picker.pages(5)
    assert excinfo.value.status_code == 404


def test_pages_url_build_failure_is_all_or_nothing_502():
    picker = make_picker(FakeClient(media_fail_paths={"galleries/5/2.jpg"}))
    with pytest.raises(HTTPException) as excinfo:
        picker.pages(5)
    assert excinfo.value.status_code == 502


# --- Concurrency: check-and-reserve + parallel batches -------------------


def test_verdict_candidates_keep_their_reservations():
    # A non-English candidate earns a verdict: its reservation is
    # kept even though another gallery was served, so the window
    # doesn't hand it out again on the next pick.
    recent = RecentServedStore()
    client = FakeClient(
        draws=[1, 2],
        details={1: make_detail(1, languages=("japanese",))},
    )
    picker = make_picker(client, recent=recent)
    assert picker.next().id == 2
    assert 1 in recent
    assert 2 in recent


def test_parallel_batch_of_ten_is_unique_and_faster_than_sequential():
    client = FakeClient(draws=list(range(1, 11)), detail_delay=0.25)
    picker = make_picker(client)
    started = time.monotonic()
    result = picker.batch(10)
    elapsed = time.monotonic() - started
    assert result.errors == 0
    assert sorted(item.id for item in result.items) == list(range(1, 11))
    # Sequential would take >= 10 x 0.25s = 2.5s of detail latency.
    assert elapsed < 1.5


def test_concurrent_batches_never_serve_a_duplicate():
    recent = RecentServedStore()
    client = FakeClient(draws=list(range(1, 400)))
    # The global batch cap (§1.4, default 3) would 503 most of these
    # 8 threads on purpose; this test pins duplicate-freedom under
    # concurrency, so its picker admits all 8. Assertions unchanged.
    picker = make_picker(
        client, recent=recent, settings=Settings(max_concurrent_batches=8)
    )
    served: list[int] = []
    failures: list[Exception] = []

    def run_batch():
        try:
            result = picker.batch(10)
            served.extend(item.id for item in result.items)
        except Exception as error:  # pragma: no cover - failure path
            failures.append(error)

    threads = [threading.Thread(target=run_batch) for _ in range(8)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    assert failures == []
    assert len(served) == 80
    assert len(set(served)) == 80  # zero duplicates across all batches
    assert set(recent._ids) == recent._set


def test_batch_deadline_cut_submits_nothing():
    client = FakeClient(draws=[1, 2, 3])
    picker = make_picker(client, settings=Settings(batch_budget_seconds=0.0))
    with pytest.raises(HTTPException) as excinfo:
        picker.batch(3)
    assert excinfo.value.status_code == 502
    assert client.draw_calls == 0


# --- Batch hardening: non-HTTP failures + the wall-clock bound -----------


class _UrlBoomClient(FakeClient):
    """Gallery-URL building blows up for one gallery: a RuntimeError
    escaping _serve, which next() never maps to an HTTPException."""

    def build_gallery_url(self, gallery):
        if getattr(gallery, "id", gallery) == 2:
            raise RuntimeError("url build boom")
        return super().build_gallery_url(gallery)


def test_batch_non_http_exception_is_a_counted_error_not_a_500():
    picker = make_picker(_UrlBoomClient(draws=[1, 2, 3]))
    result = picker.batch(3)
    assert result.errors == 1
    assert sorted(item.id for item in result.items) == [1, 3]


def test_non_http_pick_failure_releases_its_reservation():
    # MD §1.2b: a pick that fails with a NON-HTTP exception (here a
    # RuntimeError from URL building inside _serve) must release its
    # reservation just like a mapped HTTP failure does.
    recent = RecentServedStore()
    picker = make_picker(_UrlBoomClient(draws=[2]), recent=recent)
    with pytest.raises(RuntimeError):
        picker.next()
    assert 2 not in recent


# --- 502-MD delta: blocked upstream (503), batch cap, pick cap -----------


def test_blocked_draw_maps_to_503_with_retry_after():
    client = FakeClient(draws=[UpstreamBlocked(42.0)])
    picker = make_picker(client)
    with pytest.raises(HTTPException) as excinfo:
        picker.next()
    assert excinfo.value.status_code == 503
    assert excinfo.value.headers["Retry-After"] == "42"
    # Blocked is not a draw failure: no retry was spent on it.
    assert client.draw_calls == 1


def test_blocked_detail_is_served_unverified():
    # MD §2.2 via §1.1: the pool handed us a candidate, so a blocked
    # detail fetch serves it unverified instead of failing the pick.
    client = FakeClient(draws=[1], details={1: UpstreamBlocked(5.0)})
    picker = make_picker(client)
    item = picker.next()
    assert item.id == 1
    assert item.page_count is None


def test_blocked_pages_maps_to_503_with_retry_after():
    picker = make_picker(FakeClient(details={5: UpstreamBlocked(9.0)}))
    with pytest.raises(HTTPException) as excinfo:
        picker.pages(5)
    assert excinfo.value.status_code == 503
    assert excinfo.value.headers["Retry-After"] == "9"


def test_batch_of_blocked_picks_reraises_the_503():
    blocked = UpstreamBlocked(3.0)
    picker = make_picker(FakeClient(draws=[blocked, blocked]))
    with pytest.raises(HTTPException) as excinfo:
        picker.batch(2)
    # Not the generic 502: the last pick's 503, header intact.
    assert excinfo.value.status_code == 503
    assert excinfo.value.headers["Retry-After"] == "3"


class _BlockingDrawClient(FakeClient):
    """Draws pause at a gate, so a test can hold one batch inside
    its pick while a second batch arrives."""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.entered = threading.Event()
        self.release = threading.Event()

    def get_random_english_gallery(self, deadline=None, mode=None):
        self.entered.set()
        self.release.wait(timeout=10)
        return super().get_random_english_gallery(deadline=deadline, mode=mode)


def test_batch_cap_rejects_extra_batches_with_a_fast_503():
    client = _BlockingDrawClient(draws=[1])
    picker = make_picker(client, settings=Settings(max_concurrent_batches=1))
    results: list = []
    errors: list = []
    thread = threading.Thread(
        target=_call_in_thread,
        args=(lambda: picker.batch(1), results, errors),
    )
    thread.start()
    assert client.entered.wait(timeout=5)  # first batch holds the slot

    with pytest.raises(HTTPException) as excinfo:
        picker.batch(1)
    assert excinfo.value.status_code == 503
    assert excinfo.value.headers["Retry-After"] == "3"

    client.release.set()
    thread.join(timeout=5)
    assert errors == []
    assert [item.id for item in results[0].items] == [1]


# --- Prefetch plan: single-pick admission (next_single) -------------------


class _DetailGateClient(FakeClient):
    """Detail fetches for gated gallery IDs pause at a gate, so a
    test can hold one admitted call inside its pick while another
    call arrives. Ungated galleries flow through instantly."""

    def __init__(self, *args, gated_ids=(), **kwargs):
        super().__init__(*args, **kwargs)
        self._gated_ids = set(gated_ids)
        self.entered = threading.Event()
        self.release = threading.Event()

    def get_gallery_details(self, gallery_id, deadline=None):
        if gallery_id in self._gated_ids:
            self.entered.set()
            self.release.wait(timeout=10)
        return super().get_gallery_details(gallery_id, deadline=deadline)


def test_pick_cap_rejects_extra_single_picks_with_a_fast_503():
    client = _BlockingDrawClient(draws=[1])
    picker = make_picker(client, settings=Settings(max_concurrent_picks=1))
    results: list = []
    errors: list = []
    thread = threading.Thread(
        target=_call_in_thread,
        args=(lambda: picker.next_single(), results, errors),
    )
    thread.start()
    assert client.entered.wait(timeout=5)  # first pick holds the slot

    with pytest.raises(HTTPException) as excinfo:
        picker.next_single()
    assert excinfo.value.status_code == 503
    assert excinfo.value.headers["Retry-After"] == "3"

    client.release.set()
    thread.join(timeout=5)
    assert errors == []
    assert results[0].id == 1


def test_pick_slots_are_released_however_a_pick_ends():
    settings = Settings(max_concurrent_picks=1)
    # Success: a second call is admitted right after the first.
    picker = make_picker(FakeClient(draws=[1, 2]), settings=settings)
    assert picker.next_single().id == 1
    assert picker.next_single().id == 2

    # Mapped HTTP failure (draw failures -> 502): still released —
    # a leaked slot would surface as the cap's 503 instead.
    failing = make_picker(
        FakeClient(draws=[RuntimeError("down")] * 4),
        settings=settings,
    )
    for _ in range(2):
        with pytest.raises(HTTPException) as excinfo:
            failing.next_single()
        assert excinfo.value.status_code == 502

    # Non-HTTP failure (URL build inside _serve): still released.
    boom = make_picker(_UrlBoomClient(draws=[2, 2]), settings=settings)
    for _ in range(2):
        with pytest.raises(RuntimeError):
            boom.next_single()


def test_saturated_pick_slots_do_not_block_batches():
    client = _DetailGateClient(draws=[1, 2], gated_ids={1})
    picker = make_picker(
        client,
        settings=Settings(max_concurrent_picks=1, max_concurrent_batches=1),
    )
    results: list = []
    errors: list = []
    thread = threading.Thread(
        target=_call_in_thread,
        args=(lambda: picker.next_single(), results, errors),
    )
    thread.start()
    assert client.entered.wait(timeout=5)  # the pick slot is held

    # The batch semaphore is independent: this batch is admitted
    # and serves (its pick draws gallery 2, whose detail is ungated).
    result = picker.batch(1)
    assert [item.id for item in result.items] == [2]

    client.release.set()
    thread.join(timeout=5)
    assert errors == []
    assert results[0].id == 1


def test_saturated_batch_slots_do_not_block_single_picks():
    client = _DetailGateClient(draws=[1, 2], gated_ids={1})
    picker = make_picker(
        client,
        settings=Settings(max_concurrent_picks=1, max_concurrent_batches=1),
    )
    results: list = []
    errors: list = []
    thread = threading.Thread(
        target=_call_in_thread,
        args=(lambda: picker.batch(1), results, errors),
    )
    thread.start()
    assert client.entered.wait(timeout=5)  # the batch slot is held

    # A single pick is admitted on its own semaphore and serves.
    assert picker.next_single().id == 2

    client.release.set()
    thread.join(timeout=5)
    assert errors == []
    assert [item.id for item in results[0].items] == [1]


def test_direct_next_is_never_pick_capped():
    # next() is the batch's unit of work: with every pick slot held,
    # a direct call (what _batch submits) still serves.
    client = _DetailGateClient(draws=[1, 2], gated_ids={1})
    picker = make_picker(client, settings=Settings(max_concurrent_picks=1))
    results: list = []
    errors: list = []
    thread = threading.Thread(
        target=_call_in_thread,
        args=(lambda: picker.next_single(), results, errors),
    )
    thread.start()
    assert client.entered.wait(timeout=5)  # the one pick slot is held

    assert picker.next().id == 2

    client.release.set()
    thread.join(timeout=5)
    assert errors == []
    assert results[0].id == 1


class _DeadlineRecordingClient(FakeClient):
    """Records the deadline each draw is handed."""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.draw_budgets: list[float] = []

    def get_random_english_gallery(self, deadline=None, mode=None):
        if deadline is not None:
            self.draw_budgets.append(deadline - time.monotonic())
        return super().get_random_english_gallery(deadline=deadline, mode=mode)


def test_batch_pick_deadline_is_capped_at_the_pick_budget():
    # A3: inside a batch a pick's deadline is submit-time + the PICK
    # budget, not the (much longer) batch budget.
    client = _DeadlineRecordingClient(draws=[1])
    picker = make_picker(
        client,
        settings=Settings(pick_budget_seconds=0.2, batch_budget_seconds=60.0),
    )
    result = picker.batch(1)
    assert [item.id for item in result.items] == [1]
    assert len(client.draw_budgets) == 1
    assert 0 < client.draw_budgets[0] <= 0.25  # ~0.2s, nowhere near 60s


class _HangingDetailClient(FakeClient):
    """Gallery 1's detail fetch blocks until the test releases it —
    a pick that hangs outright, ignoring the deadline it was given."""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.release = threading.Event()

    def get_gallery_details(self, gallery_id, deadline=None):
        if gallery_id == 1:
            self.release.wait(timeout=30)
        return super().get_gallery_details(gallery_id, deadline=deadline)


def test_batch_returns_within_budget_when_a_pick_hangs():
    client = _HangingDetailClient(draws=[1, 2, 3])
    picker = make_picker(client, settings=Settings(batch_budget_seconds=0.5))
    started = time.monotonic()
    try:
        result = picker.batch(3)
    finally:
        client.release.set()  # let the abandoned pick thread finish
    elapsed = time.monotonic() - started
    # Acceptance bound: the batch budget (0.5s) + 2s of slack. The
    # hanging pick must cost an error, not the batch's whole wait.
    assert elapsed < 2.5
    assert result.errors >= 1
    assert sorted(item.id for item in result.items) == [2, 3]


# --- Package 2: detail single-flight --------------------------------------


class _GatedDetailClient(FakeClient):
    """Detail fetches pause at a gate, so a test can pile concurrent
    callers onto one in-flight fetch before releasing it."""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.entered = threading.Event()
        self.release = threading.Event()

    def get_gallery_details(self, gallery_id, deadline=None):
        self.entered.set()
        self.release.wait(timeout=10)
        return super().get_gallery_details(gallery_id, deadline=deadline)


def _call_in_thread(fn, results, errors):
    try:
        results.append(fn())
    except Exception as error:  # collected and asserted by the test
        errors.append(error)


def test_single_flight_eight_callers_share_one_fetch():
    client = _GatedDetailClient()
    picker = make_picker(client)
    results: list = []
    errors: list = []

    owner = threading.Thread(
        target=_call_in_thread,
        args=(lambda: picker._get_detail(7), results, errors),
    )
    owner.start()
    assert client.entered.wait(timeout=5)  # the one fetch is in flight

    waiters = [
        threading.Thread(
            target=_call_in_thread,
            args=(lambda: picker._get_detail(7), results, errors),
        )
        for _ in range(7)
    ]
    for thread in waiters:
        thread.start()
    time.sleep(0.3)  # let every waiter pile onto the flight
    client.release.set()
    owner.join(timeout=5)
    for thread in waiters:
        thread.join(timeout=5)

    assert errors == []
    assert len(results) == 8
    assert client.detail_calls == [7]  # exactly ONE upstream fetch
    assert all(result is results[0] for result in results)  # same object
    # And the completed flight populated the cache for later callers.
    assert picker._get_detail(7) is results[0]
    assert client.detail_calls == [7]


def test_single_flight_waiter_deadline_stops_waiting_fetch_continues():
    client = _GatedDetailClient()
    picker = make_picker(client)
    results: list = []
    errors: list = []

    owner = threading.Thread(
        target=_call_in_thread,
        args=(lambda: picker._get_detail(7), results, errors),
    )
    owner.start()
    assert client.entered.wait(timeout=5)

    started = time.monotonic()
    with pytest.raises(RuntimeError) as excinfo:
        picker._get_detail(7, deadline=time.monotonic() + 0.2)
    # The wait timeout is a classified transient (kind="deadline"),
    # so the pick layer may treat it as one (improvement plan C).
    assert isinstance(excinfo.value, UpstreamTransientError)
    assert excinfo.value.kind == "deadline"
    # The waiter gave up promptly; the owner's fetch is still gated.
    assert time.monotonic() - started < 2.0
    assert not results and not errors

    client.release.set()
    owner.join(timeout=5)
    assert errors == []
    assert len(results) == 1
    assert client.detail_calls == [7]  # still exactly one fetch
    # The finished fetch landed in the cache for everyone after.
    assert picker._get_detail(7) is results[0]
    assert client.detail_calls == [7]


def test_single_flight_shares_the_exception_and_cleans_up():
    client = _GatedDetailClient(details={7: NOT_FOUND})
    picker = make_picker(client)
    results: list = []
    errors: list = []

    threads = [
        threading.Thread(
            target=_call_in_thread,
            args=(lambda: picker._get_detail(7), results, errors),
        )
        for _ in range(4)
    ]
    for thread in threads:
        thread.start()
    assert client.entered.wait(timeout=5)
    time.sleep(0.3)  # all four callers are on the one flight
    client.release.set()
    for thread in threads:
        thread.join(timeout=5)

    assert results == []
    assert len(errors) == 4
    # The verdict is shared verbatim: a 404 stays a 404 for waiters.
    assert all(isinstance(e, ResourceNotFoundError) for e in errors)
    assert client.detail_calls == [7]

    # The failed flight was cleaned up: a later caller retries the
    # fetch instead of joining a dead flight or reading a cached error.
    with pytest.raises(ResourceNotFoundError):
        picker._get_detail(7)
    assert client.detail_calls == [7, 7]


# --- Repeat fix: a restart must not re-serve page 1 ------------------------
# Regression test for the "same mangas again after refresh" bug, at
# picker level: two simulated process lifetimes, each with a FRESH
# pool and a FRESH recent-served store (a restart wipes both), over
# a scripted transport whose page 1 never changes. Pre-fix, both
# lifetimes' first batches came from page 1.


def _search_payload(ids, num_pages=5):
    return {
        "num_pages": num_pages,
        "result": [
            {
                "id": i,
                "english_title": f"Gallery {i}",
                "thumbnail": f"galleries/{i}/thumb.jpg",
            }
            for i in ids
        ],
    }


class PoolBackedClient:
    """The picker client interface over a REAL SearchPool.

    Only the detail/media seams are stubbed (the FakeClient
    pattern); draws come from the pool under test, so the batch
    below exercises the genuine cold-start path.
    """

    def __init__(self, pool):
        self._pool = pool

    def get_random_english_gallery(self, deadline=None, mode=None):
        return self._pool.next(mode=mode or FeedMode.RANDOM, deadline=deadline)

    def get_gallery_details(self, gallery_id, deadline=None):
        return make_detail(gallery_id)

    def build_media_url(self, relative_media_path, deadline=None):
        return f"https://cdn.example/{relative_media_path}"

    def build_gallery_url(self, gallery):
        gallery_id = gallery.id if isinstance(gallery, GallerySummary) else gallery
        return f"https://nhentai.net/g/{gallery_id}/"


# --- Improvement plan C: only CLASSIFIED transients fall back ------------
# Availability mode, narrowed: the unverified serve is reachable only
# through UpstreamBlocked / UpstreamTransientError. Anything else the
# detail fetch raises — parse errors, shape errors, bugs — propagates
# instead of being silently downgraded to a valid-looking gallery.


def test_unclassified_detail_failure_propagates_and_releases():
    metrics = Metrics()
    recent = RecentServedStore()
    client = FakeClient(
        draws=[1],
        details={
            1: RuntimeError("The API returned data that could not be understood.")
        },
    )
    picker = make_picker(client, metrics=metrics, recent=recent)
    with pytest.raises(RuntimeError, match="could not be understood"):
        picker.next()
    assert 1 not in recent  # the failed pick released its reservation
    c = metrics.snapshot()["counters"]
    assert c["picks.fallback"] == 0  # and no fallback was counted


def test_detail_shape_error_propagates_and_releases():
    recent = RecentServedStore()
    client = FakeClient(draws=[1], details={1: TypeError("tags must be an iterable")})
    picker = make_picker(client, recent=recent)
    with pytest.raises(TypeError):
        picker.next()
    assert 1 not in recent


def test_http_5xx_detail_failure_serves_unverified_and_counts_its_class():
    metrics = Metrics()
    client = FakeClient(
        draws=[1],
        details={
            1: UpstreamTransientError(
                "Could not retrieve data from the API: HTTP 503",
                kind="http_5xx",
            )
        },
    )
    picker = make_picker(client, metrics=metrics)
    item = picker.next()
    assert item.id == 1
    assert item.page_count is None  # unverified serve
    c = metrics.snapshot()["counters"]
    assert c["picks.fallback"] == 1
    assert c["picks.fallback.http_5xx"] == 1
    assert c["picks.fallback.transport"] == 0


def test_blocked_detail_fallback_counts_under_blocked():
    metrics = Metrics()
    client = FakeClient(draws=[1], details={1: UpstreamBlocked(5.0)})
    picker = make_picker(client, metrics=metrics)
    assert picker.next().id == 1
    c = metrics.snapshot()["counters"]
    assert c["picks.fallback"] == 1
    assert c["picks.fallback.blocked"] == 1


def test_batch_counts_an_unclassified_detail_failure_as_an_error():
    # Driven through the detail path this time: gallery 2's detail
    # raises a parse-class error, which next() lets propagate; the
    # batch degrades it to a counted error and serves the rest.
    client = FakeClient(
        draws=[1, 2, 3],
        details={
            2: RuntimeError("The API returned data that could not be understood.")
        },
    )
    picker = make_picker(client)
    result = picker.batch(3)
    assert result.errors == 1
    assert sorted(item.id for item in result.items) == [1, 3]


def test_restart_lifetimes_never_open_with_page_one(fake_transport, monkeypatch):
    page_one = set(range(1, 26))  # the fixed newest/top-25 cluster
    for drawn_page, block in ((3, range(500, 525)), (4, range(600, 625))):
        monkeypatch.setattr(
            "sauce_me_up.upstream.pools.random.randint",
            lambda a, b, page=drawn_page: page,
        )
        fake_transport.push_json(_search_payload(page_one, num_pages=5))
        fake_transport.push_json(_search_payload(block, num_pages=5))
        pool = SearchPool(JsonHttpClient(), low_water_mark=0)
        picker = make_picker(PoolBackedClient(pool), recent=RecentServedStore())
        batch = picker.batch(3)
        served = {item.id for item in batch.items}
        assert batch.errors == 0
        assert served <= set(block)
        assert not served & page_one

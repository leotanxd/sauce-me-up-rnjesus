"""SearchPool: drain-before-refetch, per-mode pools, page fallback."""

import threading
import time

import pytest
from conftest import make_picker
from fastapi import HTTPException

from sauce_me_up.config import Settings
from sauce_me_up.upstream.client import NhentaiClient
from sauce_me_up.upstream.http_client import JsonHttpClient
from sauce_me_up.upstream.pools import FeedMode, SearchPool


def search_payload(ids, num_pages=5):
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


def make_pool(fake_transport):
    # low_water_mark=0: these tests pin the drain/fallback semantics;
    # background refills are covered by the dedicated tests below
    # (a background thread would race the scripted call counts here).
    return SearchPool(JsonHttpClient(), low_water_mark=0)


def test_pool_drains_a_page_before_refetching(fake_transport):
    ids = list(range(1000, 1025))  # one full 25-item page
    # num_pages=1: a single-page catalogue pools its learning fetch
    # directly, so this test pins drain/refetch only — the multi-page
    # cold start (learn, discard, random page) has its own tests below.
    fake_transport.push_json(search_payload(ids, num_pages=1))
    pool = make_pool(fake_transport)

    served = {pool.next().id for _ in range(25)}
    assert served == set(ids)
    assert len(fake_transport.calls) == 1  # one search served all 25 picks

    fake_transport.push_json(search_payload([2000]))
    assert pool.next().id == 2000
    assert len(fake_transport.calls) == 2  # refetch only once drained


def test_empty_random_page_falls_back_to_page_one(fake_transport, monkeypatch):
    # Pin the page draws: every random draw is page 2 (and the F2
    # retry draw therefore lands on page 3).
    monkeypatch.setattr("sauce_me_up.upstream.pools.random.randint", lambda a, b: 2)
    # Cold start: the learning fetch (page 1) is discarded and the
    # random page (page 2) is pooled instead.
    fake_transport.push_json(search_payload([900], num_pages=3))
    fake_transport.push_json(search_payload([1], num_pages=3))
    pool = make_pool(fake_transport)
    assert pool.next().id == 1
    assert len(fake_transport.calls) == 2

    # Refill: the random page AND the second random page both come
    # back empty — only then is page 1 the fallback.
    fake_transport.push_json({"num_pages": 3, "result": []})
    fake_transport.push_json({"num_pages": 3, "result": []})
    fake_transport.push_json(search_payload([2], num_pages=3))
    assert pool.next().id == 2
    assert len(fake_transport.calls) == 5
    assert "page=1" in fake_transport.calls[-1]


def test_modes_have_independent_pools_and_sorts(fake_transport):
    # num_pages=1 per mode: each mode's learning fetch is its pool,
    # so the two draws cost exactly one call each.
    fake_transport.push_json(search_payload([10], num_pages=1))
    fake_transport.push_json(search_payload([20], num_pages=1))
    pool = make_pool(fake_transport)

    assert pool.next(mode=FeedMode.RANDOM).id == 10
    assert pool.next(mode=FeedMode.POPULAR).id == 20
    random_url, popular_url = fake_transport.calls
    assert "sort=" not in random_url
    assert "sort=popular-week" in popular_url


# --- Repeat fix: cold start must not serve page 1 -------------------------
# Regression tests for the "same mangas again after refresh" bug: a
# fresh process pooled upstream page 1 (the newest ~25 / top ~25) on
# every start, and a restart wiped the no-repeat window at the same
# moment — so the same cluster came back after every restart.


def test_cold_start_learns_num_pages_then_pools_a_random_page(
    fake_transport, monkeypatch
):
    # The headline regression test: page 1 is IDs 1-25 and the drawn
    # random page (3) is IDs 500-524. A fresh pool must serve from
    # the random page — pre-fix it served page 1, deterministically.
    monkeypatch.setattr("sauce_me_up.upstream.pools.random.randint", lambda a, b: 3)
    fake_transport.push_json(search_payload(range(1, 26), num_pages=5))
    fake_transport.push_json(search_payload(range(500, 525), num_pages=5))
    pool = make_pool(fake_transport)

    assert pool.next().id in range(500, 525)
    assert len(fake_transport.calls) == 2  # learning fetch + random page
    assert "page=1" in fake_transport.calls[0]  # page 1 teaches num_pages
    assert "page=3" in fake_transport.calls[1]  # ...but is never pooled


def test_cold_start_single_page_catalogue_pools_page_one(fake_transport):
    fake_transport.push_json(search_payload([42], num_pages=1))
    pool = make_pool(fake_transport)
    assert pool.next().id == 42
    assert len(fake_transport.calls) == 1  # no wasteful second fetch


def test_cold_start_invalid_num_pages_serves_the_learning_page(fake_transport):
    # Missing / zero / non-integer num_pages all collapse to "one
    # page": the learning payload is served, exactly as before.
    payloads = [
        {"result": search_payload([11])["result"]},
        search_payload([12], num_pages=0),
        search_payload([13], num_pages="five"),
    ]
    for payload, expected in zip(payloads, (11, 12, 13), strict=True):
        fake_transport.push_json(payload)
        pool = make_pool(fake_transport)
        assert pool.next().id == expected
    assert len(fake_transport.calls) == 3  # one learning fetch each


def test_empty_random_page_tries_a_second_random_page_before_page_one(
    fake_transport, monkeypatch
):
    # Pin the draws: random pages are 2, then (the different retry) 3.
    monkeypatch.setattr("sauce_me_up.upstream.pools.random.randint", lambda a, b: 2)
    fake_transport.push_json(search_payload([900], num_pages=3))  # learning
    fake_transport.push_json(search_payload([1], num_pages=3))  # page 2
    pool = make_pool(fake_transport)
    assert pool.next().id == 1  # cold pool drained; mode is warm now

    fake_transport.push_json({"num_pages": 3, "result": []})  # page 2: empty
    fake_transport.push_json(search_payload([7], num_pages=3))  # page 3: served
    assert pool.next().id == 7
    assert "page=3" in fake_transport.calls[-1]
    # Page 1 was fetched exactly once — the cold-start learning call.
    assert sum("page=1" in call for call in fake_transport.calls) == 1


def test_items_with_unusable_ids_are_dropped_at_parse(fake_transport):
    payload = {
        "num_pages": 1,
        "result": [
            {"english_title": "no id at all"},
            {"id": "not-an-int", "english_title": "bad id"},
            {"id": 7, "english_title": "usable", "thumbnail": "g/7/thumb.jpg"},
        ],
    }
    fake_transport.push_json(payload)
    pool = make_pool(fake_transport)
    assert pool.next().id == 7
    assert len(fake_transport.calls) == 1


# --- Package 3: refill out of the lock + low-water background refill -------
# These use a stub get_json client (SearchPool only needs that one
# method) so fetches can be gated on events deterministically.


class StubHttp:
    """get_json stand-in: handler(url, call_number) -> payload."""

    def __init__(self, handler):
        self._handler = handler
        self.calls: list[str] = []
        self._lock = threading.Lock()

    def get_json(self, url, deadline=None):
        with self._lock:
            self.calls.append(url)
            number = len(self.calls)
        return self._handler(url, number)


def test_other_mode_draws_while_one_mode_refills():
    entered = threading.Event()
    release = threading.Event()

    def handler(url, number):
        if "sort=popular-week" in url:
            return search_payload([20], num_pages=1)
        entered.set()
        assert release.wait(timeout=5)
        return search_payload([10], num_pages=1)

    pool = SearchPool(StubHttp(handler), low_water_mark=0)
    drawn = []
    thread = threading.Thread(
        target=lambda: drawn.append(pool.next(mode=FeedMode.RANDOM).id)
    )
    thread.start()
    assert entered.wait(timeout=5)  # the RANDOM refill is in flight

    # POPULAR has its own lock and pool: its draw must not wait for
    # the RANDOM mode's network fetch.
    assert pool.next(mode=FeedMode.POPULAR).id == 20

    release.set()
    thread.join(timeout=5)
    assert drawn == [10]


def test_low_water_triggers_exactly_one_background_refill():
    gate = threading.Event()

    def handler(url, number):
        if number == 2:
            assert gate.wait(timeout=5)  # hold the background refill open
        # num_pages=1: the cold start pools call 1's payload directly,
        # keeping the call numbers aligned with the refill sequence.
        return search_payload([number * 100 + i for i in range(1, 5)], num_pages=1)

    stub = StubHttp(handler)
    pool = SearchPool(stub, low_water_mark=3)

    assert pool.next().id in range(101, 105)  # sync refill: call 1, 3 left
    pool.next()  # 2 left: below the mark -> background refill starts
    pool.next()  # 1 left: already refilling, no second fetch
    pool.next()  # 0 left: still refilling, no third fetch
    assert len(stub.calls) == 2  # exactly one background refill

    gate.set()
    # The pool is empty and the refill is in flight: this draw waits
    # for it to land, then serves from the new page (3 left after).
    assert pool.next().id in range(201, 205)
    assert len(stub.calls) == 2

    pool.next()  # 2 left: below the mark again -> one more refill
    deadline = time.monotonic() + 5
    while len(stub.calls) < 3 and time.monotonic() < deadline:
        time.sleep(0.01)
    assert len(stub.calls) == 3


def test_background_refill_failure_leaves_pool_usable():
    gate = threading.Event()

    def handler(url, number):
        if number == 2:
            assert gate.wait(timeout=5)
            raise RuntimeError("upstream down")
        return search_payload([number * 100 + i for i in range(1, 5)], num_pages=1)

    stub = StubHttp(handler)
    pool = SearchPool(stub, low_water_mark=3)

    pool.next()  # sync refill: call 1, 3 left
    pool.next()  # 2 left: background refill starts (and will fail)
    pool.next()  # drain while it is in flight
    pool.next()  # pool empty, refill still marked in flight
    gate.set()  # the background refill now fails and clears its mark

    # The next draw falls back to a synchronous refill and serves.
    assert pool.next().id in range(301, 305)
    assert len(stub.calls) == 3


# --- Improvement plan A: pool waits are bounded by the caller's deadline ---
# A draw that finds the pool empty while another thread's refill is in
# flight waits on the condition — but never past its own deadline. The
# deadline error is the project's established one (a plain RuntimeError,
# as the transport raises for its own deadline expiry).


def _drained_pool_with_refill_in_flight(handler):
    """A pool drained to empty with its background refill gate-blocked.

    Draws 1-4 consume the first page (call 1); the second draw starts
    the background refill (call 2), which the handler holds open.
    """
    stub = StubHttp(handler)
    pool = SearchPool(stub, low_water_mark=3)
    for _ in range(4):
        pool.next()
    # The background refill thread issues its call asynchronously;
    # wait until it has actually started before proceeding.
    deadline = time.monotonic() + 5
    while len(stub.calls) < 2 and time.monotonic() < deadline:
        time.sleep(0.01)
    assert len(stub.calls) == 2  # sync refill + the one background refill
    return pool, stub


def test_waiter_deadline_expires_while_a_refill_is_in_flight():
    gate = threading.Event()

    def handler(url, number):
        if number == 2:
            assert gate.wait(timeout=5)  # hold the background refill open
        return search_payload([number * 100 + i for i in range(1, 5)], num_pages=1)

    pool, stub = _drained_pool_with_refill_in_flight(handler)
    try:
        started = time.monotonic()
        with pytest.raises(RuntimeError, match="deadline exceeded"):
            pool.next(deadline=time.monotonic() + 0.3)
        elapsed = time.monotonic() - started
        assert elapsed < 2.0  # gave up at ITS deadline, not the refill's
        # The waiter never started a refill of its own.
        assert len(stub.calls) == 2
    finally:
        gate.set()


def test_waiter_is_served_when_the_refill_lands_before_its_deadline():
    gate = threading.Event()

    def handler(url, number):
        if number == 2:
            assert gate.wait(timeout=5)
        return search_payload([number * 100 + i for i in range(1, 5)], num_pages=1)

    pool, stub = _drained_pool_with_refill_in_flight(handler)
    served = []
    errors = []
    waiter = threading.Thread(
        target=lambda: _draw_into(pool, served, errors, deadline=time.monotonic() + 5)
    )
    waiter.start()
    time.sleep(0.2)  # the waiter is parked on the condition
    gate.set()  # the refill lands well inside the waiter's deadline
    waiter.join(timeout=5)
    assert errors == []
    assert served[0] in range(201, 205)  # an item from the refilled page
    assert len(stub.calls) == 2


def test_spurious_notify_neither_serves_early_nor_waits_forever():
    gate = threading.Event()

    def handler(url, number):
        if number == 2:
            assert gate.wait(timeout=5)
        return search_payload([number * 100 + i for i in range(1, 5)], num_pages=1)

    pool, _stub = _drained_pool_with_refill_in_flight(handler)
    served = []
    errors = []
    waiter = threading.Thread(
        target=lambda: _draw_into(pool, served, errors, deadline=time.monotonic() + 0.6)
    )
    waiter.start()
    time.sleep(0.2)  # the waiter is parked on the condition
    try:
        # A notify with NO state change behind it (no item, refill
        # still in flight): the waiter must re-check and keep waiting.
        state = pool._states[FeedMode.RANDOM]
        with state.condition:
            state.condition.notify_all()
        time.sleep(0.2)
        assert waiter.is_alive()  # still waiting: no early success
        assert served == [] and errors == []
        waiter.join(timeout=5)  # ...and it still ends at its deadline
        assert served == []
        assert len(errors) == 1
        assert isinstance(errors[0], RuntimeError)
    finally:
        gate.set()
        waiter.join(timeout=5)


def test_refill_failure_wakes_a_waiter_which_refills_and_serves():
    gate = threading.Event()

    def handler(url, number):
        if number == 2:
            assert gate.wait(timeout=5)
            raise RuntimeError("upstream down")
        return search_payload([number * 100 + i for i in range(1, 5)], num_pages=1)

    pool, stub = _drained_pool_with_refill_in_flight(handler)
    served = []
    errors = []
    waiter = threading.Thread(target=lambda: _draw_into(pool, served, errors))
    waiter.start()
    time.sleep(0.2)  # the waiter is parked on the condition
    gate.set()  # the in-flight refill fails, clearing its mark
    waiter.join(timeout=5)
    # The woken waiter became the refill owner itself and served from
    # its own synchronous refill (call 3) — the controlled outcome.
    assert errors == []
    assert served[0] in range(301, 305)
    assert len(stub.calls) == 3


def test_concurrent_waiters_share_one_refill_and_get_distinct_items():
    gate = threading.Event()

    def handler(url, number):
        if number == 2:
            assert gate.wait(timeout=5)
        return search_payload([number * 100 + i for i in range(1, 9)], num_pages=1)

    stub = StubHttp(handler)
    pool = SearchPool(stub, low_water_mark=3)
    for _ in range(8):
        pool.next()  # drain the 8-item first page; draw 6 starts the refill
    assert len(stub.calls) == 2

    served = []
    errors = []
    waiters = [
        threading.Thread(
            target=lambda: _draw_into(
                pool, served, errors, deadline=time.monotonic() + 10
            )
        )
        for _ in range(4)
    ]
    for waiter in waiters:
        waiter.start()
    time.sleep(0.3)  # every waiter is parked on the one refill
    gate.set()
    for waiter in waiters:
        waiter.join(timeout=5)
    assert errors == []
    assert len(served) == 4
    assert len(set(served)) == 4  # no duplicate IDs across waiters
    assert all(item_id in range(201, 209) for item_id in served)
    assert len(stub.calls) == 2  # exactly ONE refill served all four


def _draw_into(pool, served, errors, deadline=None):
    try:
        served.append(pool.next(deadline=deadline).id)
    except Exception as error:  # collected and asserted by the test
        errors.append(error)


# --- B1: the refill mark can never stick ----------------------------------
# The mark is cleared in a finally in the background body, and a
# failed thread start hands it back in next(): a mode whose refill
# machinery fails must keep serving (a later draw refills
# synchronously), never strand every later draw on the condition
# until the process restarts.


def test_background_refill_clears_its_mark_on_a_base_exception(monkeypatch):
    pool = SearchPool(
        StubHttp(lambda url, number: search_payload([1], num_pages=1)),
        low_water_mark=0,
    )
    state = pool._states[FeedMode.RANDOM]
    state.refilling = True

    def explode(mode, deadline=None):
        # A BaseException escapes _background_refill's except
        # Exception warning path entirely — the finally must still
        # clear the mark.
        raise KeyboardInterrupt

    monkeypatch.setattr(pool, "_fetch_page", explode)
    with pytest.raises(KeyboardInterrupt):
        pool._background_refill(FeedMode.RANDOM)
    assert state.refilling is False


def test_failed_refill_thread_start_hands_the_mark_back(monkeypatch):
    stub = StubHttp(
        lambda url, number: search_payload(
            [number * 100 + i for i in range(1, 5)], num_pages=1
        )
    )
    pool = SearchPool(stub, low_water_mark=3)

    class ExplodingThread:
        def __init__(self, *args, **kwargs):
            pass

        def start(self):
            raise RuntimeError("can't start new thread")

    monkeypatch.setattr("sauce_me_up.upstream.pools.threading.Thread", ExplodingThread)
    pool.next()  # sync refill (call 1): 3 left, not below the mark
    item = pool.next()  # 2 left: a background start is attempted...
    assert item.id in range(101, 105)  # ...and the draw still served
    state = pool._states[FeedMode.RANDOM]
    assert state.refilling is False  # the mark was handed back

    monkeypatch.undo()
    pool.next()  # drain page 1 (this draw restarts a real refill)
    pool.next()
    # Pool empty and unmarked: this draw is served from the refilled
    # page rather than waiting out a deadline on a mark nobody will
    # clear — the mode recovered.
    assert pool.next().id in range(201, 205)


def test_batch_stays_within_its_budget_while_a_refill_is_blocked():
    # Composition check: pool waits are bounded by pick deadlines, so
    # a batch whose refill never lands returns its 502 inside the
    # batch budget instead of hanging on the condition.
    gate = threading.Event()

    def handler(url, number):
        gate.wait(timeout=10)  # the search fetch never lands in time
        return search_payload([1], num_pages=1)

    stub = StubHttp(handler)
    pool = SearchPool(stub, low_water_mark=0)
    picker = make_picker(
        NhentaiClient(pool=pool),
        settings=Settings(batch_budget_seconds=0.5, pick_budget_seconds=0.5),
    )
    started = time.monotonic()
    try:
        with pytest.raises(HTTPException) as excinfo:
            picker.batch(2)
        assert excinfo.value.status_code == 502
        assert time.monotonic() - started < 2.0
    finally:
        gate.set()  # let the abandoned pick threads finish

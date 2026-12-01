"""JsonHttpClient: retries, status mapping, deadlines — all offline."""

import gzip
import json
import time
from email.utils import formatdate

import httpx
import pytest

from sauce_me_up.upstream.errors import (
    ResourceNotFoundError,
    TransientKind,
    UpstreamBlocked,
    UpstreamTransientError,
)
from sauce_me_up.upstream.http_client import JsonHttpClient

URL = "https://nhentai.net/api/v2/search?query=language:english&page=1"


@pytest.fixture
def client():
    return JsonHttpClient()


def test_success_returns_parsed_json(client, fake_transport):
    fake_transport.push_json({"num_pages": 3, "result": []})
    assert client.get_json(URL) == {"num_pages": 3, "result": []}
    assert fake_transport.calls == [URL]


def test_404_raises_not_found_without_retry(client, fake_transport):
    fake_transport.push_http(404)
    with pytest.raises(ResourceNotFoundError):
        client.get_json(URL)
    assert len(fake_transport.calls) == 1


@pytest.mark.parametrize("status", [401, 403])
def test_auth_statuses_raise_without_retry(client, fake_transport, status):
    fake_transport.push_http(status)
    with pytest.raises(RuntimeError):
        client.get_json(URL)
    assert len(fake_transport.calls) == 1


def test_429_raises_blocked_without_retry_and_sets_the_cooldown(client, fake_transport):
    # A 429 is never retried per-request (REDUCE_502_ERRORS.md §2.1):
    # the first one sets the shared cooldown and raises UpstreamBlocked.
    fake_transport.push_http(429, {"Retry-After": "7"})
    with pytest.raises(UpstreamBlocked) as excinfo:
        client.get_json(URL)
    assert len(fake_transport.calls) == 1  # exactly ONE upstream call
    assert fake_transport.sleeps == []  # no retry backoff was slept
    # The cooldown is the longest of Retry-After (7s), the attempt's
    # own backoff (<= 3s) and the configured floor — the default
    # floor is 30s, so the floor is what the caller is told.
    assert excinfo.value.retry_after == 30.0
    until = client.cooldown_until()
    assert until is not None
    assert time.time() + 25 < until < time.time() + 35


def test_retry_after_as_http_date_sets_the_cooldown(client, fake_transport):
    # The date form of Retry-After parses too: ~90s out is far above
    # the 30s floor, so only correct date parsing explains the window.
    fake_transport.push_http(
        429, {"Retry-After": formatdate(time.time() + 90, usegmt=True)}
    )
    with pytest.raises(UpstreamBlocked) as excinfo:
        client.get_json(URL)
    assert 80 < excinfo.value.retry_after < 100
    assert len(fake_transport.calls) == 1


def test_500_exhausts_exactly_three_attempts(client, fake_transport):
    for _ in range(3):
        fake_transport.push_http(500)
    with pytest.raises(RuntimeError):
        client.get_json(URL)
    assert len(fake_transport.calls) == 3
    assert len(fake_transport.sleeps) == 2  # no sleep after the last attempt


def test_url_error_is_retried(client, fake_transport):
    fake_transport.push_url_error()
    fake_transport.push_json({"ok": True})
    assert client.get_json(URL) == {"ok": True}
    assert len(fake_transport.calls) == 2


def test_deadline_already_passed_fails_before_any_request(client, fake_transport):
    with pytest.raises(RuntimeError):
        client.get_json(URL, deadline=time.monotonic() - 1)
    assert fake_transport.calls == []


def test_deadline_expiring_mid_backoff_raises_instead_of_sleeping(
    client, fake_transport
):
    fake_transport.push_http(429)  # backoff would be >= 2s
    fake_transport.push_json({"ok": True})
    with pytest.raises(RuntimeError):
        client.get_json(URL, deadline=time.monotonic() + 0.5)
    assert fake_transport.sleeps == []  # never slept past the deadline


def test_malformed_json_raises(client, fake_transport):
    fake_transport.push_raw(b"this is not json{")
    with pytest.raises(RuntimeError):
        client.get_json(URL)


# --- Improvement plan C: transient failures are classified at the source ---
# The picker may serve unverified only for CLASSIFIED transients, so
# the transport types them: deadline / transport / http_5xx become
# UpstreamTransientError; parse and auth failures deliberately do not.


def test_deadline_expiry_is_a_typed_transient(client, fake_transport):
    with pytest.raises(UpstreamTransientError) as excinfo:
        client.get_json(URL, deadline=time.monotonic() - 1)
    assert excinfo.value.kind == "deadline"
    assert fake_transport.calls == []


def test_connect_failure_is_a_typed_transient(client, fake_transport):
    for _ in range(3):
        fake_transport.push_url_error()
    with pytest.raises(UpstreamTransientError) as excinfo:
        client.get_json(URL)
    assert excinfo.value.kind == "transport"


def test_500_exhaustion_is_a_typed_transient(client, fake_transport):
    for _ in range(3):
        fake_transport.push_http(500)
    with pytest.raises(UpstreamTransientError) as excinfo:
        client.get_json(URL)
    assert excinfo.value.kind == "http_5xx"


def test_parse_and_auth_failures_are_not_typed_transients(client, fake_transport):
    fake_transport.push_raw(b"this is not json{")
    with pytest.raises(RuntimeError) as excinfo:
        client.get_json(URL)
    assert not isinstance(excinfo.value, UpstreamTransientError)

    fake_transport.push_http(401)
    with pytest.raises(RuntimeError) as excinfo:
        client.get_json(URL)
    assert not isinstance(excinfo.value, UpstreamTransientError)


def test_last_success_at_recorded_on_success_only(client, fake_transport):
    assert client.last_success_at is None
    fake_transport.push_http(404)
    with pytest.raises(ResourceNotFoundError):
        client.get_json(URL)
    assert client.last_success_at is None  # failures don't count

    fake_transport.push_json({"ok": True})
    before = time.time()
    client.get_json(URL)
    assert client.last_success_at is not None
    assert before <= client.last_success_at <= time.time()


# --- Package 2: shared cooldown + global request budget -------------------
# The cooldown/budget clock is injectable precisely so these tests can
# advance time by hand instead of sleeping.


class _FakeClock:
    def __init__(self, start: float = 1000.0):
        self.now = start

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


def test_429_storm_sets_a_cooldown_new_calls_fail_fast_in(fake_transport):
    clock = _FakeClock()
    client = JsonHttpClient(clock=clock)
    fake_transport.push_http(429, {"Retry-After": "30"})
    with pytest.raises(UpstreamBlocked):
        client.get_json(URL)
    # No per-request retry: the storm call spent exactly 1 request.
    assert len(fake_transport.calls) == 1
    assert client.cooldown_until() is not None

    # Inside the window a new call raises blocked spending NO request.
    fake_transport.push_json({"ok": True})
    with pytest.raises(UpstreamBlocked):
        client.get_json(URL)
    assert len(fake_transport.calls) == 1

    # After the window (Retry-After was 30s) calls flow again.
    clock.advance(31)
    assert client.cooldown_until() is None
    assert client.get_json(URL) == {"ok": True}
    assert len(fake_transport.calls) == 2


def test_cooldown_uses_the_configured_floor_without_retry_after(fake_transport):
    clock = _FakeClock()
    client = JsonHttpClient(clock=clock, cooldown_default_seconds=42.0)
    fake_transport.push_http(429)  # no Retry-After header at all
    with pytest.raises(UpstreamBlocked):
        client.get_json(URL)
    assert len(fake_transport.calls) == 1  # one 429 is all it takes
    until = client.cooldown_until()
    assert until is not None
    # Floor is 42s: still cooling at +20s of clock time...
    clock.advance(20)
    assert client.cooldown_until() is not None
    # ...and clear once past it (backoff alone is < 10s, so only the
    # floor can explain the window's length).
    clock.advance(30)
    assert client.cooldown_until() is None


def test_403_sets_the_long_forbidden_cooldown(fake_transport):
    clock = _FakeClock()
    client = JsonHttpClient(clock=clock, forbidden_cooldown_seconds=300.0)
    fake_transport.push_http(403)
    with pytest.raises(UpstreamBlocked) as excinfo:
        client.get_json(URL)
    assert excinfo.value.retry_after == 300.0
    until = client.cooldown_until()
    assert until is not None
    assert time.time() + 250 < until < time.time() + 310

    fake_transport.push_json({"ok": True})
    with pytest.raises(UpstreamBlocked):
        client.get_json(URL)  # fail fast, no request spent
    assert len(fake_transport.calls) == 1

    clock.advance(301)
    assert client.get_json(URL) == {"ok": True}


def test_500_storm_does_not_set_a_cooldown(client, fake_transport):
    # 5xx is retried per-call as before, but it is not a rate-limit
    # signal: no shared cooldown follows from it.
    for _ in range(3):
        fake_transport.push_http(500)
    with pytest.raises(RuntimeError):
        client.get_json(URL)
    assert client.cooldown_until() is None
    fake_transport.push_json({"ok": True})
    assert client.get_json(URL) == {"ok": True}


def _advancing_sleep(clock, fake_transport, monkeypatch):
    """Patch time.sleep so simulated time passes while code sleeps.

    The waiting token bucket refills from the client's (fake) clock;
    with the fixture's record-only sleep that clock would never
    advance and the bucket would wait forever. In production the
    clock is real time, which sleeping genuinely advances — this
    wrapper restores that correspondence.
    """

    def sleep(seconds):
        clock.advance(seconds)
        fake_transport.sleeps.append(seconds)

    monkeypatch.setattr("time.sleep", sleep)


def test_budget_waits_for_a_token_and_refills_over_time(fake_transport, monkeypatch):
    clock = _FakeClock()
    client = JsonHttpClient(clock=clock, budget_rate_per_minute=60.0, budget_burst=2)
    _advancing_sleep(clock, fake_transport, monkeypatch)
    for n in (1, 2, 3):
        fake_transport.push_json({"n": n})
    assert client.get_json(URL) == {"n": 1}
    assert client.get_json(URL) == {"n": 2}
    # Burst spent: the third call WAITS for the next token (60/min
    # refills exactly one per second) instead of failing fast.
    assert client.get_json(URL) == {"n": 3}
    assert len(fake_transport.calls) == 3
    assert fake_transport.sleeps == [1.0]  # the single budget wait
    # A caller whose deadline cannot cover the wait is refused up
    # front as UpstreamBlocked, spending no request at all.
    with pytest.raises(UpstreamBlocked):
        client.get_json(URL, deadline=time.monotonic() + 0.5)
    assert len(fake_transport.calls) == 3

    clock.advance(1.0)  # one more token refills
    fake_transport.push_json({"n": 4})
    assert client.get_json(URL) == {"n": 4}
    assert len(fake_transport.calls) == 4


def test_budget_counts_retries_as_requests(fake_transport, monkeypatch):
    clock = _FakeClock()
    client = JsonHttpClient(clock=clock, budget_rate_per_minute=6.0, budget_burst=2)
    _advancing_sleep(clock, fake_transport, monkeypatch)
    fake_transport.push_http(500)
    fake_transport.push_http(500)
    fake_transport.push_json({"ok": True})
    # Attempts 1-2 spend the whole burst (the slow 6/min refill
    # during the backoff sleeps returns well under one token), so
    # attempt 3 must WAIT on the bucket before it can fire — proof
    # that retries spend tokens like any other request.
    assert client.get_json(URL) == {"ok": True}
    assert len(fake_transport.calls) == 3
    assert len(fake_transport.sleeps) > 2  # two backoffs + budget wait(s)


def test_budget_can_be_disabled_with_no_rate(fake_transport):
    client = JsonHttpClient(budget_rate_per_minute=None, budget_burst=1)
    for _ in range(3):
        fake_transport.push_json({"ok": True})
        assert client.get_json(URL) == {"ok": True}
    assert len(fake_transport.calls) == 3


# --- Package 3: pooled httpx transport ------------------------------------
# These exercise the REAL default transport with only the wire itself
# stubbed (httpx.Client.get), so pooling and gzip decoding are the
# production code paths, not the scripted fake's.


def _stub_wire(monkeypatch, responder):
    """Patch httpx.Client.get; record (client id, headers) per call."""
    seen = []

    def fake_get(self, url, headers=None, timeout=None):
        seen.append((id(self), headers))
        return responder(url)

    monkeypatch.setattr(httpx.Client, "get", fake_get)
    return seen


def test_default_transport_reuses_one_pooled_client(monkeypatch):
    def responder(url):
        request = httpx.Request("GET", url)
        return httpx.Response(200, json={"ok": True}, request=request)

    seen = _stub_wire(monkeypatch, responder)
    client = JsonHttpClient()
    assert client.get_json(URL) == {"ok": True}
    assert client.get_json(URL) == {"ok": True}

    # Both calls went through ONE httpx.Client instance — the pool —
    # not a fresh client (and fresh handshake) per request.
    assert len({client_id for client_id, _ in seen}) == 1
    # Compression is part of the request contract.
    assert all(h["Accept-Encoding"] == "gzip" for _, h in seen)


def test_gzipped_upstream_body_is_decoded(monkeypatch):
    def responder(url):
        request = httpx.Request("GET", url)
        body = gzip.compress(json.dumps({"ok": True}).encode("utf-8"))
        return httpx.Response(
            200,
            content=body,
            headers={"Content-Encoding": "gzip"},
            request=request,
        )

    _stub_wire(monkeypatch, responder)
    assert JsonHttpClient().get_json(URL) == {"ok": True}


# --- B4 (partial): a success clears the shared cooldown --------------------


def test_successful_in_flight_call_clears_the_cooldown(fake_transport, monkeypatch):
    # A call already inside its retry loop when a concurrent 429
    # sets the cooldown is NOT interrupted by the window; when that
    # call succeeds, the success is the recovery signal and clears
    # the window early — new calls must not keep fail-fasting
    # against an upstream that has demonstrably recovered.
    clock = _FakeClock()
    client = JsonHttpClient(clock=clock)
    client._set_cooldown(300.0)  # as a concurrent call's 429 would
    assert client.cooldown_until() is not None

    # Simulate the in-flight call: it passed the entry check before
    # the window was set, so the check is bypassed for it alone.
    monkeypatch.setattr(client, "_check_cooldown", lambda: None)
    fake_transport.push_json({"ok": True})
    assert client.get_json(URL) == {"ok": True}
    assert client.cooldown_until() is None  # cleared by the success

    # New calls flow again immediately — no window left to wait out.
    monkeypatch.undo()
    fake_transport.push_json({"ok": True})
    assert client.get_json(URL) == {"ok": True}
    assert len(fake_transport.calls) == 2


# --- B3: transient kinds are an enum, not free strings ---------------------


def test_transient_kind_is_coerced_to_the_enum_and_validated():
    # A plain string of the right value lands as the member (the
    # StrEnum value IS the metrics label); an unknown class — a
    # typo — now raises at classification time instead of silently
    # dropping its per-class metrics counter downstream.
    error = UpstreamTransientError("boom", kind="transport")
    assert error.kind is TransientKind.TRANSPORT
    assert error.kind == "transport"
    with pytest.raises(ValueError):
        UpstreamTransientError("boom", kind="transprot")


def test_classified_failures_carry_enum_kinds(fake_transport):
    # The three classification sites in get_json produce members.
    # (Budget disabled: these scenarios spend 7 attempts on one
    # client, past the default burst.)
    client = JsonHttpClient(budget_rate_per_minute=None)
    for _ in range(3):  # a 5xx that survives its retries
        fake_transport.push_http(500)
    with pytest.raises(UpstreamTransientError) as excinfo:
        client.get_json(URL)
    assert excinfo.value.kind is TransientKind.HTTP_5XX

    for _ in range(3):  # a transport failure that survives retries
        fake_transport.push_url_error()
    with pytest.raises(UpstreamTransientError) as excinfo:
        client.get_json(URL)
    assert excinfo.value.kind is TransientKind.TRANSPORT

    with pytest.raises(UpstreamTransientError) as excinfo:
        client.get_json(URL, deadline=time.monotonic() - 1)  # already past
    assert excinfo.value.kind is TransientKind.DEADLINE

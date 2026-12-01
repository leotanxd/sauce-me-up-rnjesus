"""MediaUrlBuilder: deterministic host choice + bounded config refresh."""

import threading
import time

import pytest

from sauce_me_up.upstream.cdn import REFRESH_BACKOFF_SECONDS, MediaUrlBuilder
from sauce_me_up.upstream.http_client import JsonHttpClient

CONFIG = {
    "image_servers": [
        "https://i1.example",
        "https://i2.example",
        "https://i3.example",
    ],
    "thumb_servers": ["https://t1.example", "https://t2.example"],
}

PAGE_PATH = "galleries/123/1.jpg"
THUMB_PATH = "galleries/123/thumb.jpg"


class _FakeClock:
    def __init__(self, start: float = 1000.0):
        self.now = start

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


def make_builder(fake_transport, **kwargs):
    return MediaUrlBuilder(JsonHttpClient(), **kwargs)


def test_same_path_same_host_across_100_calls(fake_transport):
    fake_transport.push_json(CONFIG)
    builder = make_builder(fake_transport)
    urls = {builder.url_for(PAGE_PATH) for _ in range(100)}
    assert len(urls) == 1  # one path -> one host, every time
    url = urls.pop()
    assert url.endswith(f"/{PAGE_PATH}")
    assert url.split("/")[2] in {"i1.example", "i2.example", "i3.example"}
    assert len(fake_transport.calls) == 1  # config fetched once


def test_config_fetched_once_within_ttl_under_load(fake_transport):
    fake_transport.push_json(CONFIG)
    builder = make_builder(fake_transport)
    for n in range(50):
        builder.url_for(f"galleries/{n}/1.jpg")
    assert len(fake_transport.calls) == 1


def test_thumbnail_paths_use_thumb_servers(fake_transport):
    fake_transport.push_json(CONFIG)
    builder = make_builder(fake_transport)
    urls = {builder.url_for(THUMB_PATH) for _ in range(20)}
    assert len(urls) == 1
    assert urls.pop().split("/")[2] in {"t1.example", "t2.example"}


def test_config_refreshes_after_ttl_and_host_stays_stable(fake_transport):
    clock = _FakeClock()
    fake_transport.push_json(CONFIG)
    fake_transport.push_json(CONFIG)  # the refresh, same server list
    builder = make_builder(fake_transport, config_ttl_seconds=100.0, clock=clock)
    before = builder.url_for(PAGE_PATH)
    assert len(fake_transport.calls) == 1

    clock.advance(99)  # still within the TTL: no refetch
    assert builder.url_for(PAGE_PATH) == before
    assert len(fake_transport.calls) == 1

    clock.advance(2)  # past the TTL: exactly one refresh...
    assert builder.url_for(PAGE_PATH) == before  # ...and the same host
    assert len(fake_transport.calls) == 2


def test_failed_refresh_serves_the_stale_config(fake_transport):
    clock = _FakeClock()
    fake_transport.push_json(CONFIG)
    builder = make_builder(fake_transport, config_ttl_seconds=100.0, clock=clock)
    before = builder.url_for(PAGE_PATH)

    clock.advance(101)  # TTL expired; the refresh attempt fails
    for _ in range(3):  # one get_json call = up to 3 transport attempts
        fake_transport.push_url_error()
    assert builder.url_for(PAGE_PATH) == before  # stale config served
    assert len(fake_transport.calls) == 4


def test_first_fetch_failure_propagates(fake_transport):
    builder = make_builder(fake_transport)
    for _ in range(3):
        fake_transport.push_url_error()
    with pytest.raises(RuntimeError):
        builder.url_for(PAGE_PATH)


# --- B6: single-flight refresh, refresh backoff, config validation --------
# The refresh no longer holds a lock across the network fetch: one
# caller owns a shared Future, waiters keep their own deadlines, a
# failed refresh is backed off instead of retried per call, and a
# config with no usable server list is a failed refresh — never a
# poisoned "fresh" cache entry.


def test_failed_refresh_is_backed_off_not_retried_on_every_call(fake_transport):
    clock = _FakeClock()
    fake_transport.push_json(CONFIG)
    builder = make_builder(fake_transport, config_ttl_seconds=100.0, clock=clock)
    before = builder.url_for(PAGE_PATH)
    assert len(fake_transport.calls) == 1

    clock.advance(101)  # TTL expired; the refresh attempt fails
    for _ in range(3):  # one get_json call = up to 3 transport attempts
        fake_transport.push_url_error()
    assert builder.url_for(PAGE_PATH) == before  # stale config served
    assert len(fake_transport.calls) == 4

    # Inside the backoff window, further calls serve stale WITHOUT
    # re-attempting the refresh: a dead endpoint is not re-taxed on
    # every pick.
    assert builder.url_for(PAGE_PATH) == before
    assert builder.url_for(THUMB_PATH).split("/")[2] in {"t1.example", "t2.example"}
    assert len(fake_transport.calls) == 4

    # After the backoff, a refresh is attempted again — and heals.
    clock.advance(REFRESH_BACKOFF_SECONDS + 1)
    fake_transport.push_json(CONFIG)
    assert builder.url_for(PAGE_PATH) == before
    assert len(fake_transport.calls) == 5


def test_config_with_no_usable_servers_is_not_cached(fake_transport):
    fake_transport.push_json({"image_servers": [], "thumb_servers": []})
    builder = make_builder(fake_transport)
    with pytest.raises(RuntimeError):
        builder.url_for(PAGE_PATH)
    # Nothing was cached: the next call fetches again (and can
    # succeed) instead of serving the poisoned config until the TTL.
    fake_transport.push_json(CONFIG)
    assert builder.url_for(PAGE_PATH).endswith(f"/{PAGE_PATH}")
    assert len(fake_transport.calls) == 2


def test_unusable_refresh_serves_stale_and_backs_off(fake_transport):
    clock = _FakeClock()
    fake_transport.push_json(CONFIG)
    builder = make_builder(fake_transport, config_ttl_seconds=100.0, clock=clock)
    before = builder.url_for(PAGE_PATH)

    clock.advance(101)  # TTL expired; the refresh is a 200 with no servers
    fake_transport.push_json({"unexpected": True})
    assert builder.url_for(PAGE_PATH) == before  # stale, not the poison
    assert len(fake_transport.calls) == 2
    # ...and the failure is backed off like any other failed refresh.
    assert builder.url_for(PAGE_PATH) == before
    assert len(fake_transport.calls) == 2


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


def test_concurrent_refresh_is_single_flight():
    gate = threading.Event()

    def handler(url, number):
        assert gate.wait(timeout=5)  # hold the one fetch open
        return CONFIG

    stub = StubHttp(handler)
    builder = MediaUrlBuilder(stub)
    urls: list[str] = []
    errors: list[Exception] = []

    def build():
        try:
            urls.append(builder.url_for(PAGE_PATH))
        except Exception as error:  # collected and asserted below
            errors.append(error)

    threads = [threading.Thread(target=build) for _ in range(3)]
    for thread in threads:
        thread.start()
    time.sleep(0.2)  # every caller is parked on the one refresh
    gate.set()
    for thread in threads:
        thread.join(timeout=5)
    assert errors == []
    assert len(set(urls)) == 1  # all served from the one fetch
    assert len(stub.calls) == 1


def test_waiter_past_its_deadline_serves_stale_instead_of_parking():
    gate = threading.Event()

    def handler(url, number):
        if number == 2:
            assert gate.wait(timeout=5)  # hold the refresh open
        return CONFIG

    stub = StubHttp(handler)
    clock = _FakeClock()
    builder = MediaUrlBuilder(stub, config_ttl_seconds=100.0, clock=clock)
    before = builder.url_for(PAGE_PATH)  # call 1: the cold fetch
    clock.advance(101)  # the cached config is stale now

    refreshed: list[str] = []
    owner = threading.Thread(
        target=lambda: refreshed.append(builder.url_for(PAGE_PATH))
    )
    owner.start()
    deadline = time.monotonic() + 5
    while len(stub.calls) < 2 and time.monotonic() < deadline:
        time.sleep(0.01)
    assert len(stub.calls) == 2  # the owner's refresh is in flight

    # A caller whose own deadline expires mid-refresh serves the
    # stale config instead of parking past its pick budget behind
    # the owner's fetch.
    started = time.monotonic()
    url = builder.url_for(PAGE_PATH, deadline=time.monotonic() + 0.3)
    assert url == before
    assert time.monotonic() - started < 2.0

    gate.set()
    owner.join(timeout=5)
    assert refreshed == [before]  # the refresh landed for the owner

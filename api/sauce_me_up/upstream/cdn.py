"""Builds absolute image URLs from API-provided CDN configuration.

Per the API v2 docs (GET /api/v2/cdn), the CDN config returns
``image_servers`` and ``thumb_servers`` — there is no ``servers`` key.
A full URL is one server + the path, used exactly as the API returned
it. Thumbnail paths live on the thumb servers; page and cover paths
live on the image servers.

Two Package 3 policies:

- The server for a path is chosen by a STABLE HASH of the path, so
  the same path always maps to the same host — across calls, across
  config refreshes, across restarts. (Was: a random host per call,
  which scattered one gallery's pages across mirrors and made the
  browser download identical bytes twice under different URLs.)
- The config is refreshed after a TTL instead of being cached
  forever, so a stale/dead server list can heal without a restart.
  A failed refresh serves the stale config.

Refresh coordination (B6): refreshes are single-flight through a
shared Future — the same pattern the picker uses for detail fetches
— NOT a lock held across the network fetch. One caller owns the
fetch; the others wait on the Future only until their OWN deadline,
then fall back to the stale config (or, with no config at all, a
classified deadline error) instead of parking past their pick
budget behind someone else's fetch. A failed refresh is backed
off: while the backoff window runs, calls serve the stale config
without re-taxing the endpoint, so a dead config endpoint costs
one fetch per backoff window rather than one per pick. And a
fetched config is only cached once it carries at least one usable
server list — a 200 response without one is treated as a failed
refresh, never as a poisoned "fresh" state that breaks every URL
build until the TTL expires.
"""

import hashlib
import threading
import time
from concurrent.futures import Future

from sauce_me_up.upstream.errors import TransientKind, UpstreamTransientError
from sauce_me_up.upstream.http_client import JsonHttpClient

CDN_URL = "https://nhentai.net/api/v2/cdn"

# sauce_me_up.config.Settings carries the same value as
# cdn_config_ttl_seconds and the composition root passes it in;
# this default keeps direct construction (CLI, tests) consistent.
DEFAULT_CDN_CONFIG_TTL_SECONDS = 3600.0

# After a failed refresh, serve the stale config for this long
# before attempting another refresh (B6 negative caching). The TTL
# is an hour; a minute of backoff bounds a dead endpoint's cost to
# one (retried, budgeted) fetch per minute instead of one per pick,
# while still healing promptly once the endpoint recovers.
REFRESH_BACKOFF_SECONDS = 60.0


def _pick_server(servers: list, relative_media_path: str) -> str:
    """The one server for this path, by stable hash of the path."""
    digest = hashlib.sha256(relative_media_path.encode("utf-8")).digest()
    index = int.from_bytes(digest[:8], "big") % len(servers)
    server = servers[index]
    if not isinstance(server, str) or not server:
        raise RuntimeError("The API returned an invalid CDN server.")
    return server


def _has_usable_servers(config: dict) -> bool:
    """A config is cacheable only if at least one server list is
    usable (url_for falls back across the two lists, so one is
    enough). Anything else is a failed refresh, not fresh state."""
    return any(
        isinstance(config.get(key), list) and config[key]
        for key in ("image_servers", "thumb_servers")
    )


class MediaUrlBuilder:
    """Turns relative media paths into absolute CDN URLs."""

    def __init__(
        self,
        http: JsonHttpClient,
        config_ttl_seconds: float = DEFAULT_CDN_CONFIG_TTL_SECONDS,
        clock=time.monotonic,
    ):
        self._http = http
        self._ttl = config_ttl_seconds
        self._clock = clock
        self._cdn_data: dict | None = None  # cached GET /api/v2/cdn response
        self._fetched_at = 0.0  # on self._clock; valid when data is set
        # On self._clock; the last FAILED refresh attempt. While a
        # backoff window from it is still running, refreshes are not
        # re-attempted — the stale config is served instead (B6).
        self._last_failed_attempt_at = 0.0
        self._lock = threading.Lock()  # guards the cache + flight registry
        # The one in-flight refresh's Future, or None. The lock is
        # held only to look up / register / clear it — never across
        # the fetch itself (B6).
        self._refresh_flight: Future | None = None

    def _config(self, deadline: float | None = None) -> dict:
        """The CDN config, fetching or refreshing it if needed.

        Within the TTL the cached copy is served; past it, one
        refresh is attempted (single-flight) and a failure falls
        back to the stale copy. With no copy at all, a failed first
        fetch propagates, as before.
        """
        with self._lock:
            if (
                self._cdn_data is not None
                and self._clock() - self._fetched_at < self._ttl
            ):
                return self._cdn_data
            if (
                self._cdn_data is not None
                and self._last_failed_attempt_at > 0.0
                and self._clock() - self._last_failed_attempt_at
                < REFRESH_BACKOFF_SECONDS
            ):
                # A refresh just failed: serve stale without
                # re-taxing the (presumably dead) endpoint on every
                # call until the backoff window passes (B6).
                return self._cdn_data
            # Join or start the one refresh for this config. The
            # fetch itself runs WITHOUT the lock, below.
            flight = self._refresh_flight
            if flight is None:
                flight = Future()
                self._refresh_flight = flight
                owner = True
            else:
                owner = False

        if owner:
            return self._refresh(flight, deadline)
        return self._await_refresh(flight, deadline)

    def _refresh(self, flight: Future, deadline: float | None) -> dict:
        """Owner path: perform the fetch this flight represents.

        Mirrors the picker's detail flights: the cache is updated
        BEFORE the flight completes (a caller arriving after the
        flight clears hits the cache instead of refetching), and
        the flight is always cleared, by identity, in a finally.
        On failure the stale config is served when one exists; with
        none, the fetch's own exception is the verdict — for this
        caller exactly as for the flight's waiters.
        """
        try:
            fresh = self._http.get_json(CDN_URL, deadline=deadline)
            if not _has_usable_servers(fresh):
                # A 200 with no usable server list would otherwise
                # be cached as "fresh" and break every URL build
                # until the TTL expired — stickier than a failure.
                # Treat it as one (B6).
                raise RuntimeError("The API did not provide an available CDN server.")
        except BaseException as error:
            # Waiters receive this same exception (and apply the
            # stale-on-error policy themselves, below).
            flight.set_exception(error)
            with self._lock:
                self._last_failed_attempt_at = self._clock()
                stale = self._cdn_data
            if stale is not None:
                return stale  # stale-on-error
            raise
        else:
            with self._lock:
                self._cdn_data = fresh
                self._fetched_at = self._clock()
                self._last_failed_attempt_at = 0.0
            flight.set_result(fresh)
            return fresh
        finally:
            with self._lock:
                if self._refresh_flight is flight:
                    self._refresh_flight = None

    def _await_refresh(self, flight: Future, deadline: float | None) -> dict:
        """Waiter path: share the owner's refresh, but only until
        OUR deadline — the fetch continues for the other callers.
        A waiter whose deadline expires, or whose owner's fetch
        failed, falls back to the stale config when one exists."""
        try:
            timeout = (
                None if deadline is None else max(0.0, deadline - time.monotonic())
            )
            return flight.result(timeout=timeout)
        except TimeoutError:
            if flight.done():
                raise  # the fetch's own outcome, not our wait
            # Our deadline expired while the refresh is still in
            # flight: serve stale if we have it; with no config at
            # all, report the classified deadline failure the way
            # the picker's flight waiters do.
            with self._lock:
                stale = self._cdn_data
            if stale is not None:
                return stale
            raise UpstreamTransientError(
                "Timed out waiting for the in-flight CDN config fetch.",
                kind=TransientKind.DEADLINE,
            ) from None
        except Exception:
            # The owner's fetch failed (its exception is the
            # flight's result): the stale-on-error policy applies
            # to waiters exactly as to the owner. With no stale
            # config, the owner's exception propagates.
            with self._lock:
                stale = self._cdn_data
            if stale is not None:
                return stale
            raise

    def fetch_config(self, deadline: float | None = None) -> None:
        """Fetch (or refresh) the CDN config now — the startup
        warm-up's seam, so the first real URL build doesn't pay the
        config fetch serially. Raises like a first fetch would."""
        self._config(deadline=deadline)

    def url_for(self, relative_media_path: str, deadline: float | None = None) -> str:
        if not relative_media_path:
            raise RuntimeError("The API did not provide a media path.")

        cdn_data = self._config(deadline=deadline)

        filename = relative_media_path.rsplit("/", 1)[-1]
        stem = filename.split(".", 1)[0]
        is_thumbnail = "thumb" in filename or (
            stem.endswith("t") and stem[:-1].isdigit()
        )

        if is_thumbnail:
            candidates = [
                cdn_data.get("thumb_servers"),
                cdn_data.get("image_servers"),
            ]
        else:
            candidates = [
                cdn_data.get("image_servers"),
                cdn_data.get("thumb_servers"),
            ]

        servers = next((s for s in candidates if isinstance(s, list) and s), None)
        if not servers:
            raise RuntimeError("The API did not provide an available CDN server.")

        server = _pick_server(servers, relative_media_path)

        # Use the API-provided path exactly as returned.
        return f"{server.rstrip('/')}/{relative_media_path.lstrip('/')}"

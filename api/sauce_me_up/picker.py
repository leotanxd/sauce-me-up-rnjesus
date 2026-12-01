"""SaucePicker: the pick orchestration service.

Owns the feed's core policy: draw from the client, skip anything
served recently, verify English against the detail's language tags
(re-rolling non-English picks), shape the feed response (first page
image + total page count only — full page lists leave only through
pages()), and map upstream failures to HTTP errors with generic
client-facing text. All state arrives by injection (client, stores,
settings), so the policy is testable without HTTP.
"""

import contextlib
import contextvars
import logging
import threading
import time
from collections import deque
from concurrent.futures import CancelledError, Future, ThreadPoolExecutor

from fastapi import HTTPException

from sauce_me_up.request_context import RequestIdLogFilter
from sauce_me_up.upstream.errors import (
    ResourceNotFoundError,
    TransientKind,
    UpstreamBlocked,
    UpstreamTransientError,
)
from sauce_me_up.upstream.models import GalleryDetail
from sauce_me_up.upstream.pools import FeedMode

from .config import Settings
from .schemas import BatchOut, PagesOut, SauceOut
from .stores import DetailCache, RecentServedStore

logger = logging.getLogger(__name__)
logger.addFilter(RequestIdLogFilter())


class SaucePicker:
    def __init__(
        self,
        client,
        recent: RecentServedStore,
        details: DetailCache,
        settings: Settings,
        metrics=None,
    ):
        self._client = client
        self._recent = recent
        self._details = details
        self._settings = settings
        # Package 4 metrics registry or None: pick outcomes, detail
        # cache hit/miss, and batch durations are counted when one
        # is wired in.
        self._metrics = metrics
        # Detail single-flight (Package 2): gallery_id -> the Future
        # of the one in-flight upstream fetch for it. Guarded by its
        # own lock, held only to look up / register / clear a flight
        # — never across the fetch itself.
        self._detail_flights: dict[int, Future] = {}
        self._detail_flights_lock = threading.Lock()
        # Global concurrent-batch cap (REDUCE_502_ERRORS.md §1.4):
        # at most this many batch() calls run at once, across all
        # modes; extra callers get a fast 503 instead of queueing
        # behind slow upstream work. Distinct from batch_concurrency
        # (threads WITHIN one batch).
        self._batch_slots = threading.BoundedSemaphore(
            max(1, settings.max_concurrent_batches)
        )
        # Global single-pick cap (prefetch plan): the same pattern
        # for /next, on its OWN semaphore. next() itself stays
        # uncapped — it is the batch's unit of work, and gating it
        # would double-gate batch picks; only the route-facing
        # next_single() acquires a pick slot.
        self._pick_slots = threading.BoundedSemaphore(
            max(1, settings.max_concurrent_picks)
        )

    def _get_detail(
        self, gallery_id: int, deadline: float | None = None
    ) -> GalleryDetail:
        hit = self._details.get(gallery_id)
        if self._metrics is not None:
            if hit is not None:
                self._metrics.detail_cache_hit()
            else:
                self._metrics.detail_cache_miss()
        if hit is not None:
            return hit

        # Join or start the one fetch for this gallery. Concurrent
        # picks (batch concurrency) and a pick racing /pages for the
        # same gallery otherwise each spend a detail call — the
        # scarcest upstream resource — on identical work.
        with self._detail_flights_lock:
            flight = self._detail_flights.get(gallery_id)
            if flight is None:
                flight = Future()
                self._detail_flights[gallery_id] = flight
                owner = True
            else:
                owner = False

        if owner:
            try:
                detail = self._client.get_gallery_details(gallery_id, deadline=deadline)
                # Cache BEFORE completing the flight: a caller who
                # arrives after the flight is cleared hits the cache
                # instead of starting a second fetch.
                self._details.put(gallery_id, detail)
                flight.set_result(detail)
                return detail
            except BaseException as error:
                # Waiters receive this same exception (a 404 stays a
                # ResourceNotFoundError, a transient failure stays
                # transient) — sharing the verdict is the point.
                flight.set_exception(error)
                raise
            finally:
                with self._detail_flights_lock:
                    if self._detail_flights.get(gallery_id) is flight:
                        del self._detail_flights[gallery_id]

        # Waiter: share the owner's fetch, but only until OUR
        # deadline — the fetch continues for the other callers, and
        # this caller treats the wait the way it treats any other
        # transient detail failure (the candidate is served
        # unverified — see next()).
        try:
            timeout = (
                None if deadline is None else max(0.0, deadline - time.monotonic())
            )
            return flight.result(timeout=timeout)
        except TimeoutError:
            if flight.done():
                raise  # the fetch's own TimeoutError, not our wait
            raise UpstreamTransientError(
                "Timed out waiting for the in-flight detail fetch "
                f"for gallery {gallery_id}.",
                kind=TransientKind.DEADLINE,
            ) from None
        except CancelledError:
            # The flight bookkeeping itself failed (the shared
            # future was cancelled): fall back to fetching directly
            # rather than failing a pick over shared-state plumbing.
            detail = self._client.get_gallery_details(gallery_id, deadline=deadline)
            self._details.put(gallery_id, detail)
            return detail

    def _serve(
        self, gallery, detail: GalleryDetail, deadline: float | None = None
    ) -> SauceOut:
        """Shape one feed item and return it.

        Shared by the normal verified serve and the unverified
        serve on a transient detail failure (which passes
        GalleryDetail.empty). The gallery's ID was remembered at
        reservation time in next() — this method does no store
        bookkeeping.
        """
        gallery_id = gallery.id
        first_path = detail.first_media_path(gallery)
        first_image_url: str | None = None
        if first_path:
            if first_path.startswith(("http://", "https://")):
                first_image_url = first_path
            else:
                try:
                    first_image_url = self._client.build_media_url(
                        first_path, deadline=deadline
                    )
                except Exception:
                    first_image_url = None

        return SauceOut(
            id=gallery_id,
            # Title priority lives on the models: search
            # english_title, then detail title.english, then
            # title.pretty (last resort), then "Untitled".
            title=detail.display_title(gallery),
            url=self._client.build_gallery_url(gallery),
            # ONLY the first retrieval item. No pages[] here.
            first_image_url=first_image_url,
            # Total page count comes free from the detail
            # already fetched for verification — the feed
            # shows "Page 1 of N" without page URLs ever
            # leaving the /pages endpoint.
            page_count=detail.page_count,
        )

    def next(
        self, mode: FeedMode = FeedMode.RANDOM, deadline: float | None = None
    ) -> SauceOut:
        # The search already filters language:english; still, verify
        # each pick against its detail tags and re-roll a non-English
        # result, so what the API returns — and the frontend displays —
        # is English sauce. Picks also skip anything served recently.
        #
        # Locking: the only atomic step is check-and-reserve — "not in
        # the recent set" + remember, in one hold of the store's lock,
        # so concurrent picks can never reserve the same ID. The draw,
        # the detail fetch, and the media-URL build all run outside
        # the lock (the pool, detail cache, and CDN builder lock
        # themselves). A candidate that earns a verdict (non-English,
        # detail 404) keeps its reservation, as does one served
        # unverified after a transient detail failure (it WAS served);
        # if the pick raises outright, every reservation it made is
        # released, leaving the window as it found it.
        if deadline is None:
            deadline = time.monotonic() + self._settings.pick_budget_seconds

        reserved: list[int] = []
        draw_failures = 0

        try:
            for _attempt in range(8):
                if time.monotonic() > deadline:
                    break
                try:
                    gallery = self._client.get_random_english_gallery(
                        deadline=deadline, mode=mode
                    )
                    gallery_id = gallery.id
                except UpstreamBlocked as blocked:
                    # The upstream is rate-limiting or refusing us:
                    # surface a 503 with the cooldown as Retry-After
                    # instead of a 502, and never count it as a draw
                    # failure or retry into the storm.
                    raise HTTPException(
                        status_code=503,
                        detail="The upstream source is busy. Please retry shortly.",
                        headers={"Retry-After": str(max(1, int(blocked.retry_after)))},
                    ) from blocked
                except Exception as error:  # upstream failure / bad payload
                    # A failed draw counts as one attempt and the
                    # loop continues; only the SECOND failed draw
                    # fails the pick (REDUCE_502_ERRORS.md §1.2a).
                    draw_failures += 1
                    logger.warning("Pick draw failed (%s/2): %s", draw_failures, error)
                    if draw_failures >= 2:
                        raise HTTPException(
                            status_code=502,
                            detail=self._settings.upstream_502_text,
                        ) from error
                    continue

                # Check-and-reserve: the one atomic unit.
                with self._recent.lock:
                    if gallery_id in self._recent:
                        continue  # served or reserved — pick another
                    self._recent.remember(gallery_id)
                    reserved.append(gallery_id)

                try:
                    detail = self._get_detail(gallery_id, deadline=deadline)
                except ResourceNotFoundError:
                    # Detail 404: not transient, and never served.
                    logger.warning(
                        "Detail for gallery %s returned 404; re-rolling.",
                        gallery_id,
                    )
                    if self._metrics is not None:
                        self._metrics.pick_rerolled()
                    continue
                except (UpstreamBlocked, UpstreamTransientError) as error:
                    # Classified transient detail failure
                    # (Availability mode): the upstream is blocking
                    # us, or the fetch hit its deadline, dropped the
                    # connection, or 5xx'd through its retries. The
                    # search already filtered language:english, so
                    # serve this candidate unverified (page_count
                    # unknown) instead of re-rolling: re-rolls cost
                    # more upstream calls exactly when the upstream
                    # is struggling, and end in a 502. An
                    # UpstreamBlocked lands here deliberately too —
                    # the pool still handed us a candidate, so
                    # serving it unverified beats failing the pick
                    # (MD §2.2).
                    #
                    # This branch IS the pick's
                    # unverified_transient_detail_failure state: it
                    # is reachable ONLY through the two typed classes
                    # above, never through an unclassified error, and
                    # it is counted per failure class so the
                    # availability/correctness tradeoff stays
                    # observable.
                    failure_class = (
                        "blocked" if isinstance(error, UpstreamBlocked) else error.kind
                    )
                    logger.warning(
                        "Detail fetch for gallery %s failed [%s] (%s); "
                        "serving without verification.",
                        gallery_id,
                        failure_class,
                        error,
                    )
                    if self._metrics is not None:
                        self._metrics.pick_fallback(failure_class)
                    # NOTE: this path serves a candidate with NO
                    # detail. Any future tag blocklist or other
                    # safety filter must run BEFORE this path,
                    # because nothing here has seen the gallery's
                    # tags. (No such filter exists today.)
                    return self._serve(
                        gallery,
                        GalleryDetail.empty(gallery_id),
                        deadline=deadline,
                    )
                except Exception:
                    # NOT a classified transient: a parse/shape
                    # error, a programming error — anything the
                    # transport did not deliberately type. Never
                    # silently downgrade it to an unverified serve:
                    # log it loudly and let it propagate. (The outer
                    # handler releases this pick's reservations; the
                    # failure surfaces as a 500 on /next and a
                    # counted error in a batch.)
                    logger.exception(
                        "Unexpected detail failure for gallery %s; "
                        "not serving unverified.",
                        gallery_id,
                    )
                    raise

                if detail.is_english is False:
                    if self._metrics is not None:
                        self._metrics.pick_rerolled()
                    continue  # not English — pick another gallery

                if self._metrics is not None:
                    self._metrics.pick_served()
                return self._serve(gallery, detail, deadline=deadline)

            raise HTTPException(
                status_code=502,
                detail="Could not find a new English-language gallery in time. Please retry.",
            )
        except Exception as error:
            # The pick_error metric keeps its HTTP-only semantics
            # (today only mapped failures count); the reservation
            # release below covers ANY exception (MD §1.2b) — a
            # failed pick remembers nothing, even when the failure
            # is a non-HTTP error escaping _serve.
            if isinstance(error, HTTPException) and self._metrics is not None:
                self._metrics.pick_error()
            for gallery_id in reserved:
                self._recent.forget(gallery_id)
            raise

    def next_single(self, mode: FeedMode = FeedMode.RANDOM) -> SauceOut:
        """The /next route's entry: one pick under the pick cap.

        Mirrors the batch cap's pattern (batch()): a non-blocking
        acquire, so a saturated service sheds the call with a fast
        503 + Retry-After: "3" instead of queueing it behind slow
        upstream work — the same detail text and brief Retry-After
        as the batch cap's capacity rejection, deliberately distinct
        from an upstream-cooldown 503, whose Retry-After carries the
        real cooldown. The slot is released in finally, so no
        exception, timeout, or dead route thread can leak it (picks
        are synchronous; there is no async cancellation path here).
        Admission is counted either way, and an admitted pick's wall
        time is observed however the pick ends — served, failed, or
        raised — so the duration summary describes admitted work,
        while rejected picks show up in the admission counter.
        """
        if not self._pick_slots.acquire(blocking=False):
            if self._metrics is not None:
                self._metrics.pick_admission_rejected()
            raise HTTPException(
                status_code=503,
                detail="The service is busy. Please retry shortly.",
                headers={"Retry-After": "3"},
            )
        if self._metrics is not None:
            self._metrics.pick_admission_accepted()
        started = time.monotonic()
        try:
            return self.next(mode=mode)
        finally:
            self._pick_slots.release()
            if self._metrics is not None:
                self._metrics.observe_pick_duration(time.monotonic() - started)

    def batch(self, n: int, mode: FeedMode = FeedMode.RANDOM) -> BatchOut:
        # Global batch cap (§1.4): a rejected batch raises BEFORE the
        # timed section, so the duration metric observes admitted
        # batches only and the 503 is genuinely fast.
        if not self._batch_slots.acquire(blocking=False):
            raise HTTPException(
                status_code=503,
                detail="The service is busy. Please retry shortly.",
                headers={"Retry-After": "3"},
            )
        # Package 4: every admitted batch's wall time lands in the
        # metrics duration summary, however the batch ends (served,
        # partial, or the all-failed error below).
        started = time.monotonic()
        try:
            return self._batch(n, mode)
        finally:
            self._batch_slots.release()
            if self._metrics is not None:
                self._metrics.observe_batch_duration(time.monotonic() - started)

    def _batch(self, n: int, mode: FeedMode = FeedMode.RANDOM) -> BatchOut:
        # One overall deadline for the batch: return what was
        # generated in time rather than hanging. (The default n at the
        # route mirrors the frontend's BATCH_SIZE in
        # web/src/lib/config.ts — keep them in step.)
        #
        # Picks run concurrently (up to Settings.batch_concurrency in
        # flight) on a per-call executor — no long-lived pool to leak.
        # Submission is lazy, mirroring the old sequential accounting:
        # the deadline is checked before each new submission, and a
        # cut adds one error and stops submitting; results are
        # collected in submission order, each pick's failure adding an
        # error. Each pick's deadline is the batch deadline CAPPED at
        # submit-time + the pick budget (plan-502-reduction A3), so a
        # pick inside a batch gets the same 20s bound as a /next —
        # the batch deadline alone no longer overrides it.
        #
        # Collection is hardened two ways. Each future is awaited
        # with at most the time left in the batch budget, so one
        # hanging pick costs an error, not the whole batch's wait;
        # and ANY exception escaping a pick — not just the
        # HTTPExceptions next() maps deliberately, but e.g. a
        # RuntimeError from URL building inside _serve — degrades to
        # a counted error instead of 500ing the batch. The executor
        # is shut down without waiting: a pick still running past
        # the deadline finishes (or fails) in the background with
        # its result discarded, and queued picks are cancelled.
        deadline = time.monotonic() + self._settings.batch_budget_seconds
        cap = max(1, self._settings.batch_concurrency)
        items: list[SauceOut] = []
        errors = 0
        last_http_error: HTTPException | None = None
        executor = ThreadPoolExecutor(max_workers=cap)
        try:
            in_flight: deque[Future] = deque()
            submitted = 0
            while submitted < n or in_flight:
                while submitted < n and len(in_flight) < cap:
                    if time.monotonic() > deadline:
                        errors += 1
                        submitted = n  # deadline cut: stop submitting
                        break
                    # Picks run on raw executor threads, which do
                    # NOT inherit contextvars: copy the request
                    # context in so the picks' log lines carry this
                    # request's ID (Package 4).
                    context = contextvars.copy_context()
                    pick_deadline = min(
                        deadline,
                        time.monotonic() + self._settings.pick_budget_seconds,
                    )
                    in_flight.append(
                        executor.submit(
                            context.run,
                            self.next,
                            deadline=pick_deadline,
                            mode=mode,
                        )
                    )
                    submitted += 1
                if not in_flight:
                    break
                future = in_flight.popleft()
                try:
                    remaining = max(0.0, deadline - time.monotonic())
                    items.append(future.result(timeout=remaining))
                except HTTPException as error:
                    errors += 1
                    last_http_error = error
                except Exception as error:
                    # Bounded-wait timeout, or a non-HTTP failure
                    # next() didn't map: a counted error either way.
                    errors += 1
                    logger.warning("Batch pick failed: %s", error)
        finally:
            executor.shutdown(wait=False, cancel_futures=True)
        if not items:
            # If the picks failed because the upstream is blocked,
            # surface the last pick's 503 (with its Retry-After)
            # rather than masking it as a generic 502.
            if last_http_error is not None and last_http_error.status_code == 503:
                raise last_http_error
            raise HTTPException(
                status_code=502, detail="Upstream returned no galleries."
            )
        return BatchOut(items=items, errors=errors)

    def pages(self, gallery_id: int) -> PagesOut:
        """All page image URLs for one gallery, in page order.

        The feed itself only ever receives the first page (see next /
        batch). This exists for explicit in-sauce browsing: the
        frontend calls it only when the user starts paging through a
        sauce. URLs are built exactly as the API v2 docs prescribe: a
        CDN image server + the page's path, used verbatim.
        """
        deadline = time.monotonic() + self._settings.pick_budget_seconds
        try:
            detail = self._get_detail(gallery_id, deadline=deadline)
        except ResourceNotFoundError as error:
            raise HTTPException(status_code=404, detail="Gallery not found.") from error
        except UpstreamBlocked as blocked:
            raise HTTPException(
                status_code=503,
                detail="The upstream source is busy. Please retry shortly.",
                headers={"Retry-After": str(max(1, int(blocked.retry_after)))},
            ) from blocked
        except Exception as error:
            logger.warning("Detail fetch for %s failed: %s", gallery_id, error)
            raise HTTPException(
                status_code=502, detail=self._settings.upstream_502_text
            ) from error

        # Page paths arrive pre-sorted from the model (by page number,
        # number-less pages last) — the one ordering definition.
        urls: list[str] = []
        for path in detail.page_paths:
            try:
                urls.append(self._client.build_media_url(path, deadline=deadline))
            except Exception as error:
                # All-or-nothing: a silently dropped middle page would
                # shift every later "Page X of Y" label off the truth.
                logger.warning(
                    "Page URL build failed for gallery %s: %s", gallery_id, error
                )
                raise HTTPException(
                    status_code=502, detail=self._settings.upstream_502_text
                ) from error

        if not urls:
            # Fallback: at least the first page/cover, as the feed gets.
            first_path = detail.first_media_path()
            if first_path:
                with contextlib.suppress(Exception):
                    urls.append(
                        self._client.build_media_url(first_path, deadline=deadline)
                    )
        if not urls:
            raise HTTPException(status_code=502, detail="No page images available.")
        return PagesOut(id=gallery_id, count=len(urls), images=urls)

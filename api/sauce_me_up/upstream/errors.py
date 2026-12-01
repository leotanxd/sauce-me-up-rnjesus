"""Shared exception types for the upstream API client."""

from enum import StrEnum


class ResourceNotFoundError(RuntimeError):
    """The upstream API returned 404 for the requested resource."""


class UpstreamBlocked(RuntimeError):
    """The upstream is rate-limiting or refusing us; try again later."""

    def __init__(self, retry_after: float):
        super().__init__(f"Upstream unavailable; retry in ~{int(retry_after)}s.")
        self.retry_after = retry_after


class TransientKind(StrEnum):
    """The classified transient failure classes (B3).

    The value is the metrics label: Metrics' per-class fallback
    counters are derived from these members, so a kind that metrics
    cannot count is unrepresentable. Mirrors FeedMode's convention
    (a StrEnum whose value is the wire spelling).
    """

    DEADLINE = "deadline"
    TRANSPORT = "transport"
    HTTP_5XX = "http_5xx"


class UpstreamTransientError(RuntimeError):
    """A classified transient upstream failure: deadline, transport,
    or a 5xx that survived retries. Safe to treat as 'the upstream
    is struggling' (serve unverified / re-roll), unlike unclassified
    RuntimeErrors, which may be parse or programming errors."""

    def __init__(self, message: str, *, kind: TransientKind):
        super().__init__(message)
        # Coerced through the enum: a plain string of the same value
        # lands as the member, and an unknown class raises ValueError
        # here, at classification time, instead of silently
        # miscounting downstream in metrics.
        self.kind = TransientKind(kind)

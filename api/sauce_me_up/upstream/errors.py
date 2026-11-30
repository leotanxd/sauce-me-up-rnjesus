"""Shared exception types for the upstream API client."""


class ResourceNotFoundError(RuntimeError):
    """The upstream API returned 404 for the requested resource."""


class UpstreamBlocked(RuntimeError):
    """The upstream is rate-limiting or refusing us; try again later."""

    def __init__(self, retry_after: float):
        super().__init__(f"Upstream unavailable; retry in ~{int(retry_after)}s.")
        self.retry_after = retry_after


class UpstreamTransientError(RuntimeError):
    """A classified transient upstream failure: deadline, transport,
    or a 5xx that survived retries. Safe to treat as 'the upstream
    is struggling' (serve unverified / re-roll), unlike unclassified
    RuntimeErrors, which may be parse or programming errors."""

    def __init__(self, message: str, *, kind: str):
        super().__init__(message)
        self.kind = kind  # "deadline" | "transport" | "http_5xx"

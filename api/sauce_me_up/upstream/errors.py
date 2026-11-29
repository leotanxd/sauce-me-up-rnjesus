"""Shared exception types for the upstream API client."""


class ResourceNotFoundError(RuntimeError):
    """The upstream API returned 404 for the requested resource."""


class UpstreamBlocked(RuntimeError):
    """The upstream is rate-limiting or refusing us; try again later."""

    def __init__(self, retry_after: float):
        super().__init__(f"Upstream unavailable; retry in ~{int(retry_after)}s.")
        self.retry_after = retry_after

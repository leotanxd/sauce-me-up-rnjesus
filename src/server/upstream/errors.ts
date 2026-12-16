/** Shared exception types for the upstream API client. */

export class ResourceNotFoundError extends Error {
  constructor(message = "The requested API resource could not be found.") {
    super(message);
    this.name = "ResourceNotFoundError";
  }
}

export class UpstreamBlocked extends Error {
  readonly retryAfter: number;

  constructor(retryAfter: number) {
    super(`Upstream unavailable; retry in ~${Math.trunc(retryAfter)}s.`);
    this.name = "UpstreamBlocked";
    this.retryAfter = retryAfter;
  }
}

export const TRANSIENT_KINDS = ["deadline", "transport", "http_5xx"] as const;
export type TransientKind = (typeof TRANSIENT_KINDS)[number];

export function isTransientKind(value: unknown): value is TransientKind {
  return (
    value === "deadline" || value === "transport" || value === "http_5xx"
  );
}

export class UpstreamTransientError extends Error {
  readonly kind: TransientKind;

  constructor(message: string, kind: TransientKind) {
    super(message);
    this.name = "UpstreamTransientError";
    if (!isTransientKind(kind)) {
      throw new RangeError(`Unknown transient kind: ${String(kind)}`);
    }
    this.kind = kind;
  }
}

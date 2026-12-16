/** HTTP errors carrying the API's `{detail: ...}` body shape. */

export class HttpError extends Error {
  readonly statusCode: number;
  readonly detail: unknown;
  readonly headers: Record<string, string>;

  constructor(
    statusCode: number,
    detail: unknown,
    headers: Record<string, string> = {},
  ) {
    super(typeof detail === "string" ? detail : `HTTP ${statusCode}`);
    this.name = "HttpError";
    this.statusCode = statusCode;
    this.detail = detail;
    this.headers = headers;
  }
}

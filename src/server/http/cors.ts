/** CORS policy matching the Python/FastAPI behaviour. */

import type { IncomingMessage, ServerResponse } from "node:http";

export function applyCorsHeaders(
  req: IncomingMessage,
  res: ServerResponse,
  allowedOrigins: readonly string[],
): void {
  res.setHeader("Vary", "Origin");
  const origin = req.headers.origin;
  if (origin && allowedOrigins.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Expose-Headers", "Retry-After");
  }
}

/** Returns true when the request was a CORS preflight and has been answered. */
export function handleCorsPreflight(
  req: IncomingMessage,
  res: ServerResponse,
  allowedOrigins: readonly string[],
): boolean {
  const origin = req.headers.origin;
  const requestMethod = req.headers["access-control-request-method"];
  if (req.method !== "OPTIONS" || !origin || !requestMethod) return false;

  res.setHeader(
    "Vary",
    "Origin, Access-Control-Request-Method, Access-Control-Request-Headers, Access-Control-Request-Private-Network",
  );
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE");
  res.setHeader("Access-Control-Max-Age", "600");
  const originAllowed = allowedOrigins.includes(origin);
  if (originAllowed) {
    res.setHeader("Access-Control-Allow-Origin", origin);
  }

  let failure: string | null = null;
  if (!originAllowed) failure = "Disallowed CORS origin";
  else if (!["GET", "POST", "DELETE"].includes(requestMethod)) failure = "Disallowed CORS method";
  else if (req.headers["access-control-request-private-network"] === "true") {
    failure = "Disallowed CORS private-network";
  }

  if (failure) {
    const body = Buffer.from(failure);
    res.writeHead(400, {
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Length": String(body.length),
    });
    res.end(body);
    return true;
  }

  const requestHeaders = req.headers["access-control-request-headers"];
  if (requestHeaders) {
    res.setHeader("Access-Control-Allow-Headers", requestHeaders);
  }
  const body = Buffer.from("OK");
  res.writeHead(200, {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": String(body.length),
  });
  res.end(body);
  return true;
}

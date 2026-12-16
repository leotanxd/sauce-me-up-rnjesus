/** Small explicit router for the five API routes. */

export type RouteMatch =
  | { kind: "health" }
  | { kind: "metrics" }
  | { kind: "next" }
  | { kind: "batch" }
  | { kind: "pages"; galleryId: string }
  | { kind: "api-not-found" }
  | { kind: "static" };

const API_METHODS = new Set([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
]);

export function matchRoute(method: string, pathname: string): RouteMatch {
  if (method === "GET" && pathname === "/api/health") return { kind: "health" };
  if (method === "GET" && pathname === "/api/metrics") return { kind: "metrics" };
  if (method === "GET" && pathname === "/api/sauce/next") return { kind: "next" };
  if (method === "GET" && pathname === "/api/sauce/batch") return { kind: "batch" };
  const pages = /^\/api\/sauce\/([^/]+)\/pages$/.exec(pathname);
  if (method === "GET" && pages) {
    let galleryId = pages[1];
    try {
      galleryId = decodeURIComponent(galleryId);
    } catch {
      // Validation will reject the raw value.
    }
    return { kind: "pages", galleryId };
  }
  if (pathname.startsWith("/api/") && API_METHODS.has(method)) {
    return { kind: "api-not-found" };
  }
  return { kind: "static" };
}

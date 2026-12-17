/** Small explicit router for the five API routes. */

export type RouteMatch =
  | { kind: "health" }
  | { kind: "metrics" }
  | { kind: "visitors" }
  | { kind: "next" }
  | { kind: "batch" }
  | { kind: "pages"; galleryId: string }
  | { kind: "feed-create" }
  | { kind: "feed-cards"; feedId: string }
  | { kind: "feed-delete"; feedId: string }
  | { kind: "img"; variant: string; sig: string; encoded: string }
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

function decodeSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    // Validation will reject the raw value.
    return raw;
  }
}

export function matchRoute(method: string, pathname: string): RouteMatch {
  if (method === "GET" && pathname === "/api/health") return { kind: "health" };
  if (method === "GET" && pathname === "/api/metrics") return { kind: "metrics" };
  if (method === "GET" && pathname === "/api/visitors") return { kind: "visitors" };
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
  if (method === "POST" && pathname === "/api/feed") {
    return { kind: "feed-create" };
  }
  const feedCards = /^\/api\/feed\/([^/]+)\/cards$/.exec(pathname);
  if (method === "GET" && feedCards) {
    return { kind: "feed-cards", feedId: decodeSegment(feedCards[1]) };
  }
  const feedDelete = /^\/api\/feed\/([^/]+)$/.exec(pathname);
  if (method === "DELETE" && feedDelete) {
    return { kind: "feed-delete", feedId: decodeSegment(feedDelete[1]) };
  }
  const img = /^\/api\/img\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(pathname);
  if ((method === "GET" || method === "HEAD") && img) {
    return { kind: "img", variant: img[1], sig: img[2], encoded: img[3] };
  }
  if (pathname.startsWith("/api/") && API_METHODS.has(method)) {
    return { kind: "api-not-found" };
  }
  return { kind: "static" };
}

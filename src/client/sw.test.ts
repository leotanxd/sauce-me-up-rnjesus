import { describe, expect, it } from "vitest"
import {
  IMG_CACHE,
  IMG_CACHE_CAP,
  isAppShellHtml,
  isHanimePosterHost,
  routeRequest,
  shellCacheName,
  shellCachesToDelete,
  staleCachesToDelete,
  trimExcessKeys,
} from "./sw"

const ORIGIN = "https://sauce.example"

function route(
  url: string,
  extra: Partial<Parameters<typeof routeRequest>[0]> = {},
) {
  return routeRequest({ url, origin: ORIGIN, ...extra })
}

describe("SW strategy router", () => {
  it("navigations are network-first with shell fallback", () => {
    expect(route(`${ORIGIN}/`, { mode: "navigate" })).toBe("navigation")
    expect(route(`${ORIGIN}/?nosw=1`, { mode: "navigate" })).toBe(
      "navigation",
    )
  })

  it("hashed assets and poster are cache-first shell", () => {
    expect(route(`${ORIGIN}/assets/index-abc.js`)).toBe("cache-first-shell")
    expect(route(`${ORIGIN}/assets/index-abc.css`)).toBe("cache-first-shell")
    expect(route(`${ORIGIN}/loading-girl-poster.jpg`)).toBe(
      "cache-first-shell",
    )
  })

  it("signed img variants are cache-first runtime", () => {
    expect(route(`${ORIGIN}/api/img/blur/sig/encoded`)).toBe(
      "cache-first-img",
    )
    expect(route(`${ORIGIN}/api/img/card/sig/encoded`)).toBe(
      "cache-first-img",
    )
  })

  it("feed/health/metrics/sauce APIs are never intercepted", () => {
    for (const path of [
      "/api/feed",
      "/api/sauce/next?mode=random",
      "/api/sauce/batch?n=5",
      "/api/health",
      "/api/metrics",
    ]) {
      expect(route(`${ORIGIN}${path}`)).toBe("passthrough")
      expect(route(`${ORIGIN}${path}`, { method: "POST" })).toBe(
        "passthrough",
      )
    }
  })

  it("MP4 and Range requests always pass through", () => {
    expect(
      route(`${ORIGIN}/loading-girl-v1.mp4`, { destination: "video" }),
    ).toBe("passthrough")
    expect(route(`${ORIGIN}/assets/index-abc.js`, { hasRange: true })).toBe(
      "passthrough",
    )
    expect(route(`${ORIGIN}/api/img/card/sig/x`, { hasRange: true })).toBe(
      "passthrough",
    )
  })

  it("hanime posters are SWR; full-page CDN images pass through", () => {
    expect(
      route("https://cdn.hanime.tv/poster.jpg", { destination: "image" }),
    ).toBe("swr-img")
    expect(
      route("https://images.freeanimehentai.net/p.jpg", {
        destination: "image",
      }),
    ).toBe("swr-img")
    expect(
      route("https://t3.nhentai.net/galleries/1/1.jpg", {
        destination: "image",
      }),
    ).toBe("passthrough")
    // Non-image hanime requests (pages/API) are not cached.
    expect(route("https://hanime.tv/videos/hentai/x")).toBe("passthrough")
    expect(isHanimePosterHost("evilhanime.tv")).toBe(false)
    expect(isHanimePosterHost("hanime.tv.evil.example")).toBe(false)
  })

  it("sw.js itself and non-GET pass through", () => {
    expect(route(`${ORIGIN}/sw.js`)).toBe("passthrough")
    expect(route(`${ORIGIN}/assets/a.js`, { method: "POST" })).toBe(
      "passthrough",
    )
  })
})

describe("app-shell marker (Render placeholder guard)", () => {
  const shell =
    '<!doctype html><html><head><title>Sauce Me Up, RNJesus</title>' +
    '</head><body><div id="root"></div></body></html>'

  it("accepts the real shell", () => {
    expect(isAppShellHtml(shell, "text/html; charset=utf-8")).toBe(true)
  })

  it("rejects the Render APPLICATION LOADING placeholder", () => {
    const placeholder =
      "<html><body><h1>APPLICATION LOADING</h1>" +
      '<div id="root"></div>Sauce Me Up</body></html>'
    expect(isAppShellHtml(placeholder, "text/html")).toBe(false)
    expect(isAppShellHtml("<html>application loading</html>", "text/html")).toBe(
      false,
    )
  })

  it("rejects foreign HTML and non-HTML", () => {
    expect(isAppShellHtml("<html><body>hi</body></html>", "text/html")).toBe(
      false,
    )
    expect(isAppShellHtml(shell, "application/json")).toBe(false)
  })
})

describe("cache housekeeping", () => {
  it("trim keeps the newest entries up to the cap", () => {
    const keys = Array.from({ length: IMG_CACHE_CAP + 5 }, (_, i) => i)
    expect(trimExcessKeys(keys, IMG_CACHE_CAP)).toEqual([0, 1, 2, 3, 4])
    expect(trimExcessKeys([1, 2], IMG_CACHE_CAP)).toEqual([])
  })

  it("activate keeps current + previous shell generation only", () => {
    const names = [
      "sauce-shell-old1",
      "sauce-shell-old2",
      shellCacheName("new"),
      IMG_CACHE,
    ]
    expect(shellCachesToDelete(names, shellCacheName("new"))).toEqual([
      "sauce-shell-old1",
    ])
    // First install: nothing to delete.
    expect(
      shellCachesToDelete([shellCacheName("new")], shellCacheName("new")),
    ).toEqual([])
  })

  it("stale runtime caches are dropped, img cache kept", () => {
    expect(
      staleCachesToDelete(["sauce-img-v0", IMG_CACHE, "sauce-shell-x", "other"]),
    ).toEqual(["sauce-img-v0"])
  })
})

import { afterEach, describe, expect, it, vi } from "vitest"
import { ApiError, fetchSaucePages } from "./api"
import {
  COLD_START_TIMEOUT_MS,
  FETCH_TIMEOUT_MS,
  MAX_RETRY_AFTER_MS,
  RETRY_TOTAL_BUDGET_MS,
} from "./config"

/** A fetch-response mock WITH a headers object (the older mocks in
 * this file deliberately lack one — apiFetch must fall back, not
 * throw, when Retry-After cannot be read). */
function responseWith(status: number, retryAfter?: string) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name: string) =>
        name.toLowerCase() === "retry-after" ? (retryAfter ?? null) : null,
    },
    json: async () => ({ images: ["https://img.example/1.jpg"] }),
  }
}

// fetchSaucePages is the probe: unlike the feed fetches it has no
// demo fallback, so what apiFetch does is directly observable
// through it. These are MECHANISM tests for the timeout + retry
// loop, rewritten for the 502-MD delta: the old suite pinned the
// AbortSignal.timeout feature-detect, which the MD replaced with
// an AbortController + timer (the mechanism that also merges a
// caller's signal). The module-level hasHadSuccess flag means the
// cold-start test imports a FRESH copy of the module; every other
// test is written to be independent of the flag's state.

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function hangingFetch() {
  // A fetch that hangs until its signal aborts, like a real one.
  return vi.fn(
    (_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("The operation was aborted.", "AbortError"))
        })
      }),
  )
}

describe("api fetch timeout", () => {
  it("gives the first-ever request the cold-start timeout", async () => {
    vi.resetModules()
    const { fetchSaucePages: freshFetchPages } = await import("./api")
    vi.useFakeTimers()
    const fetchMock = hangingFetch()
    vi.stubGlobal("fetch", fetchMock)

    const promise = freshFetchPages(7)
    const rejection = expect(promise).rejects.toThrowError(/aborted/i)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // Nothing before the full cold-start timeout elapses…
    await vi.advanceTimersByTimeAsync(COLD_START_TIMEOUT_MS - 1)
    const init = fetchMock.mock.calls[0][1] as RequestInit
    expect(init.signal?.aborted).toBe(false)

    // …and the timer aborts the fetch right at it.
    await vi.advanceTimersByTimeAsync(1)
    await rejection
    expect(init.signal?.aborted).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1) // a timeout is never retried
  })

  it("uses the normal timeout once any request has succeeded", async () => {
    vi.useFakeTimers()
    const okFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ images: ["https://img.example/1.jpg"] }),
    }))
    vi.stubGlobal("fetch", okFetch)
    await fetchSaucePages(7) // flips the module's hasHadSuccess

    const fetchMock = hangingFetch()
    vi.stubGlobal("fetch", fetchMock)
    const promise = fetchSaucePages(7)
    const rejection = expect(promise).rejects.toThrowError(/aborted/i)

    await vi.advanceTimersByTimeAsync(FETCH_TIMEOUT_MS - 1)
    const init = fetchMock.mock.calls[0][1] as RequestInit
    expect(init.signal?.aborted).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    await rejection
    expect(init.signal?.aborted).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe("api fetch retries", () => {
  it("retries a 502 after the first backoff delay and resolves", async () => {
    vi.useFakeTimers()
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 502, json: async () => ({}) })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ images: ["https://img.example/1.jpg"] }),
      })
    vi.stubGlobal("fetch", fetchMock)

    const promise = fetchSaucePages(7)
    await vi.advanceTimersByTimeAsync(999)
    expect(fetchMock).toHaveBeenCalledTimes(1) // still backing off
    await vi.advanceTimersByTimeAsync(1)
    await expect(promise).resolves.toEqual(["https://img.example/1.jpg"])
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it("returns the last response after two retries, and the caller throws", async () => {
    vi.useFakeTimers()
    const fetchMock = vi.fn(async () => ({
      ok: false,
      status: 502,
      json: async () => ({}),
    }))
    vi.stubGlobal("fetch", fetchMock)

    const promise = fetchSaucePages(7)
    const rejection = expect(promise).rejects.toMatchObject({
      name: "ApiError",
      status: 502,
    })
    await vi.advanceTimersByTimeAsync(1000)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(3000)
    await rejection
    expect(fetchMock).toHaveBeenCalledTimes(3) // initial + two retries
  })

  it("does not retry a non-retryable status", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: false,
      status: 404,
      json: async () => ({}),
    }))
    vi.stubGlobal("fetch", fetchMock)
    await expect(fetchSaucePages(7)).rejects.toMatchObject({ status: 404 })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("retries a network TypeError with the same backoff", async () => {
    vi.useFakeTimers()
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ images: ["https://img.example/2.jpg"] }),
      })
    vi.stubGlobal("fetch", fetchMock)

    const promise = fetchSaucePages(7)
    await vi.advanceTimersByTimeAsync(1000)
    await expect(promise).resolves.toEqual(["https://img.example/2.jpg"])
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it("never retries when the caller aborts", async () => {
    vi.useFakeTimers()
    const fetchMock = hangingFetch()
    vi.stubGlobal("fetch", fetchMock)

    const outer = new AbortController()
    const promise = fetchSaucePages(7, outer.signal)
    const rejection = expect(promise).rejects.toThrowError(/aborted/i)
    outer.abort()
    await vi.advanceTimersByTimeAsync(60_000) // far past every retry delay
    await rejection
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("does not retry a 429", async () => {
    // 429 means "slow down": it is not in RETRYABLE_STATUSES, header
    // or no header.
    const fetchMock = vi.fn(async () => responseWith(429, "30"))
    vi.stubGlobal("fetch", fetchMock)
    await expect(fetchSaucePages(7)).rejects.toMatchObject({ status: 429 })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("honours a delta-seconds Retry-After over the fixed backoff", async () => {
    vi.useFakeTimers()
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(responseWith(503, "2"))
      .mockResolvedValueOnce(responseWith(200))
    vi.stubGlobal("fetch", fetchMock)

    const promise = fetchSaucePages(7)
    await vi.advanceTimersByTimeAsync(1999)
    // The fixed first delay is 1000ms: had it applied, the retry
    // would already have fired. The server said 2s, so it has not.
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    await expect(promise).resolves.toEqual(["https://img.example/1.jpg"])
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it("honours an HTTP-date Retry-After", async () => {
    vi.useFakeTimers()
    // ~3s ahead of the (fake) clock. HTTP-dates carry one-second
    // resolution, so the effective delay lands in (2s, 3s] — either
    // way, clearly not the 1000ms fixed delay.
    const date = new Date(Date.now() + 3000).toUTCString()
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(responseWith(503, date))
      .mockResolvedValueOnce(responseWith(200))
    vi.stubGlobal("fetch", fetchMock)

    const promise = fetchSaucePages(7)
    await vi.advanceTimersByTimeAsync(1000)
    expect(fetchMock).toHaveBeenCalledTimes(1) // not the fixed delay
    await vi.advanceTimersByTimeAsync(2000)
    await expect(promise).resolves.toEqual(["https://img.example/1.jpg"])
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it("falls back to the fixed backoff for a malformed Retry-After", async () => {
    vi.useFakeTimers()
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(responseWith(503, "soon"))
      .mockResolvedValueOnce(responseWith(200))
    vi.stubGlobal("fetch", fetchMock)

    const promise = fetchSaucePages(7)
    await vi.advanceTimersByTimeAsync(999)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1) // the fixed 1000ms delay
    await expect(promise).resolves.toEqual(["https://img.example/1.jpg"])
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it("retries at once when the Retry-After date is already past", async () => {
    vi.useFakeTimers()
    const past = new Date(Date.now() - 60_000).toUTCString()
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(responseWith(503, past))
      .mockResolvedValueOnce(responseWith(200))
    vi.stubGlobal("fetch", fetchMock)

    const promise = fetchSaucePages(7)
    await vi.advanceTimersByTimeAsync(1) // a zero delay, not 1000ms
    await expect(promise).resolves.toEqual(["https://img.example/1.jpg"])
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it("clamps an excessive Retry-After to MAX_RETRY_AFTER_MS", async () => {
    vi.useFakeTimers()
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(responseWith(503, "99999"))
      .mockResolvedValueOnce(responseWith(200))
    vi.stubGlobal("fetch", fetchMock)

    const promise = fetchSaucePages(7)
    await vi.advanceTimersByTimeAsync(MAX_RETRY_AFTER_MS - 1)
    expect(fetchMock).toHaveBeenCalledTimes(1) // still waiting out the clamp
    await vi.advanceTimersByTimeAsync(1)
    await expect(promise).resolves.toEqual(["https://img.example/1.jpg"])
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it("aborts promptly when the caller aborts during a retry wait", async () => {
    vi.useFakeTimers()
    const fetchMock = vi.fn(async () => responseWith(503, "30"))
    vi.stubGlobal("fetch", fetchMock)

    const outer = new AbortController()
    const promise = fetchSaucePages(7, outer.signal)
    const rejection = expect(promise).rejects.toThrowError(/aborted/i)
    await vi.advanceTimersByTimeAsync(500) // first 503 landed; wait began
    expect(fetchMock).toHaveBeenCalledTimes(1)
    outer.abort()
    await rejection // rejected NOW, not after the 30s wait
    await vi.advanceTimersByTimeAsync(60_000)
    expect(fetchMock).toHaveBeenCalledTimes(1) // the wait never fired a retry
  })

  it("clips retry waits to the overall budget and settles with the last response", async () => {
    vi.useFakeTimers()
    // Each attempt takes 40s of clock time to answer 503 with a 60s
    // Retry-After: attempt (40s) + full wait (60s) + attempt (40s)
    // leaves only 30s of the 170s budget, so the second wait is
    // clipped to 30s and the call then settles with the last
    // response instead of starting a third attempt.
    const fetchMock = vi.fn(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve(responseWith(503, "60")), 40_000)
        }),
    )
    vi.stubGlobal("fetch", fetchMock)

    const promise = fetchSaucePages(7)
    const rejection = expect(promise).rejects.toMatchObject({
      name: "ApiError",
      status: 503,
    })
    await vi.advanceTimersByTimeAsync(RETRY_TOTAL_BUDGET_MS)
    await rejection
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})

describe("ApiError retryAfterSeconds", () => {
  it("carries the final 503 response's Retry-After, in seconds", async () => {
    vi.useFakeTimers()
    const fetchMock = vi.fn(async () => responseWith(503, "30"))
    vi.stubGlobal("fetch", fetchMock)

    const promise = fetchSaucePages(7)
    const rejection = expect(promise).rejects.toMatchObject({
      name: "ApiError",
      status: 503,
      retryAfterSeconds: 30,
    })
    // Two internal retries, each honouring the 30s header, then
    // the final response becomes the ApiError the caller sees.
    await vi.advanceTimersByTimeAsync(61_000)
    await rejection
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it("clamps an excessive Retry-After to the 60s maximum", async () => {
    vi.useFakeTimers()
    const fetchMock = vi.fn(async () => responseWith(503, "99999"))
    vi.stubGlobal("fetch", fetchMock)

    const promise = fetchSaucePages(7)
    const rejection = expect(promise).rejects.toMatchObject({
      name: "ApiError",
      status: 503,
      retryAfterSeconds: 60,
    })
    await vi.advanceTimersByTimeAsync(120_001)
    await rejection
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it("is undefined when the final response carried no usable header", async () => {
    vi.useFakeTimers()
    // Headerless mock (as the older tests use): nothing to parse.
    const fetchMock = vi.fn(async () => ({
      ok: false,
      status: 502,
      json: async () => ({}),
    }))
    vi.stubGlobal("fetch", fetchMock)

    const promise = fetchSaucePages(7)
    const captured = promise.catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(1000 + 3000)
    const error = await captured
    expect(error).toBeInstanceOf(ApiError)
    expect((error as ApiError).status).toBe(502)
    expect((error as ApiError).retryAfterSeconds).toBeUndefined()
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })
})

describe("api fetch outer-signal cleanup", () => {
  function spiedSignal() {
    const outer = new AbortController()
    const add = vi.spyOn(outer.signal, "addEventListener")
    const remove = vi.spyOn(outer.signal, "removeEventListener")
    return { outer, add, remove }
  }

  function abortHandlers(spy: ReturnType<typeof vi.spyOn>) {
    return spy.mock.calls
      .filter(([type]) => type === "abort")
      .map(([, handler]) => handler)
  }

  it("removes the outer abort listener when a request completes", async () => {
    const { outer, add, remove } = spiedSignal()
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ images: ["https://img.example/1.jpg"] }),
    }))
    vi.stubGlobal("fetch", fetchMock)

    await fetchSaucePages(7, outer.signal)
    const added = abortHandlers(add)
    expect(added).toHaveLength(1)
    // The EXACT registered function was removed on completion.
    expect(abortHandlers(remove)).toEqual(added)
  })

  it("leaves no stale handlers when a signal is reused across requests", async () => {
    const { outer, add, remove } = spiedSignal()
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ images: ["https://img.example/1.jpg"] }),
    }))
    vi.stubGlobal("fetch", fetchMock)

    await fetchSaucePages(7, outer.signal)
    await fetchSaucePages(8, outer.signal)
    expect(abortHandlers(add)).toHaveLength(2)
    expect(abortHandlers(remove)).toHaveLength(2) // both cleaned up
    outer.abort() // nothing stale is left to fire
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it("abort while pending still cancels the fetch and removes the listener", async () => {
    const { outer, add, remove } = spiedSignal()
    const fetchMock = hangingFetch()
    vi.stubGlobal("fetch", fetchMock)

    const promise = fetchSaucePages(7, outer.signal)
    const rejection = expect(promise).rejects.toThrowError(/aborted/i)
    outer.abort()
    await rejection
    const added = abortHandlers(add)
    expect(added).toHaveLength(1)
    expect(abortHandlers(remove)).toEqual(added)
  })

  it("removes the listener when the local timeout fires", async () => {
    vi.useFakeTimers()
    const { outer, add, remove } = spiedSignal()
    const fetchMock = hangingFetch()
    vi.stubGlobal("fetch", fetchMock)

    const promise = fetchSaucePages(7, outer.signal)
    const rejection = expect(promise).rejects.toThrowError(/aborted/i)
    // Whichever timeout applies (cold-start or normal), it fires
    // within this window.
    await vi.advanceTimersByTimeAsync(COLD_START_TIMEOUT_MS)
    await rejection
    const added = abortHandlers(add)
    expect(added).toHaveLength(1)
    expect(abortHandlers(remove)).toEqual(added)
  })
})

describe("feed-session client", () => {
  const item = (id: number) => ({
    id,
    title: `Sauce ${id}`,
    url: `https://nhentai.net/g/${id}/`,
    firstImageUrl: `https://img.example/${id}.jpg`,
    pageCount: 5,
  })
  const cards = (from: number, count: number) =>
    Array.from({ length: count }, (_, i) => ({
      seq: from + i,
      item: item(from + i + 1),
    }))
  const json = (status: number, body: unknown) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: async () => body,
  })

  /** Fresh module per test: the page-load legacy-fallback flag and
   * cold-start flag are module state. */
  async function freshApi() {
    vi.resetModules()
    window.sessionStorage.clear()
    return import("./api")
  }

  const args = { source: "nhentai" as const, mode: "random" as const, excludeIds: [41] }

  it("creates a session for the first card, then pages by cursor", async () => {
    const api = await freshApi()
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/feed" && init?.method === "POST") {
        return json(201, {
          feedId: "feed-abc",
          source: "nhentai",
          mode: "random",
          cards: cards(0, 1),
          nextCursor: 1,
          state: "ready",
          expiresInSeconds: 1800,
        })
      }
      if (url.startsWith("/api/feed/feed-abc/cards")) {
        return json(200, {
          cards: cards(1, 4),
          nextCursor: 5,
          state: "ready",
          expiresInSeconds: 1800,
        })
      }
      throw new Error(`unexpected fetch ${url}`)
    })
    vi.stubGlobal("fetch", fetchMock)

    const first = await api.fetchFeedFirst(args)
    expect(first).toEqual({ kind: "item", item: item(1) })
    const postBody = JSON.parse(
      (fetchMock.mock.calls[0][1] as RequestInit).body as string,
    )
    expect(postBody).toEqual({
      source: "nhentai",
      mode: "random",
      n: 1,
      excludeIds: [41],
    })
    expect(
      JSON.parse(
        window.sessionStorage.getItem("sauce-feed-session:nhentai:random") ??
          "null",
      ),
    ).toEqual({ feedId: "feed-abc", nextCursor: 1 })

    const batch = await api.fetchFeedBatch({ ...args, n: 4 })
    expect(batch.items.map((i) => i.id)).toEqual([2, 3, 4, 5])
    expect(batch.state).toBe("ready")
    expect(fetchMock.mock.calls[1][0]).toBe(
      "/api/feed/feed-abc/cards?after=0&n=4",
    )
    expect(
      JSON.parse(
        window.sessionStorage.getItem("sauce-feed-session:nhentai:random") ??
          "null",
      ),
    ).toEqual({ feedId: "feed-abc", nextCursor: 5 })
  })

  it("recreates once on 410, seeded with excludeIds, keeping the page", async () => {
    const api = await freshApi()
    window.sessionStorage.setItem(
      "sauce-feed-session:nhentai:random",
      JSON.stringify({ feedId: "stale", nextCursor: 9 }),
    )
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith("/api/feed/stale/cards")) {
        return json(410, {
          detail: "Feed session expired.",
          code: "feed_session_expired",
        })
      }
      if (url === "/api/feed" && init?.method === "POST") {
        return json(201, {
          feedId: "fresh",
          source: "nhentai",
          mode: "random",
          cards: cards(0, 2),
          nextCursor: 2,
          state: "ready",
          expiresInSeconds: 1800,
        })
      }
      throw new Error(`unexpected fetch ${url}`)
    })
    vi.stubGlobal("fetch", fetchMock)

    const batch = await api.fetchFeedBatch({
      ...args,
      excludeIds: [41, 1, 2],
      n: 2,
    })
    expect(batch.items.map((i) => i.id)).toEqual([1, 2])
    const postBody = JSON.parse(
      (fetchMock.mock.calls[1][1] as RequestInit).body as string,
    )
    expect(postBody.excludeIds).toEqual([41, 1, 2])
    expect(
      JSON.parse(
        window.sessionStorage.getItem("sauce-feed-session:nhentai:random") ??
          "null",
      ),
    ).toEqual({ feedId: "fresh", nextCursor: 2 })
  })

  it("POST 503 (kill switch) falls back to legacy for the page load", async () => {
    const api = await freshApi()
    const urls: string[] = []
    const fetchMock = vi.fn(async (url: string) => {
      urls.push(url)
      if (url === "/api/feed") return json(503, { detail: "disabled" })
      if (url.startsWith("/api/sauce/next")) return json(200, item(7))
      if (url.startsWith("/api/sauce/batch")) {
        return json(200, { items: [item(8), item(9)], errors: 0 })
      }
      throw new Error(`unexpected fetch ${url}`)
    })
    vi.stubGlobal("fetch", fetchMock)

    await expect(api.fetchFeedFirst(args)).resolves.toEqual({
      kind: "item",
      item: item(7),
    })
    const batch = await api.fetchFeedBatch({ ...args, n: 2 })
    expect(batch.items.map((i) => i.id)).toEqual([8, 9])
    expect(batch.state).toBe("ready")
    // Only one POST attempt: sessions stay disabled this page load.
    expect(urls.filter((u) => u === "/api/feed")).toHaveLength(1)
  })

  it("POST 404 (old server) falls back to legacy batch", async () => {
    const api = await freshApi()
    const fetchMock = vi.fn(async (url: string) => {
      if (url === "/api/feed") return json(404, { detail: "not found" })
      if (url.startsWith("/api/sauce/batch")) {
        return json(200, { items: [item(3)], errors: 0 })
      }
      throw new Error(`unexpected fetch ${url}`)
    })
    vi.stubGlobal("fetch", fetchMock)
    const batch = await api.fetchFeedBatch({ ...args, n: 1 })
    expect(batch.items.map((i) => i.id)).toEqual([3])
  })

  it("a network failure on create falls back once, sessions stay enabled", async () => {
    const api = await freshApi()
    let posts = 0
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/feed" && init?.method === "POST") {
        posts += 1
        if (posts === 1) throw new TypeError("fetch failed")
        return json(201, {
          feedId: "later",
          source: "nhentai",
          mode: "random",
          cards: cards(0, 1),
          nextCursor: 1,
          state: "ready",
          expiresInSeconds: 1800,
        })
      }
      if (url.startsWith("/api/sauce/next")) return json(200, item(7))
      throw new Error(`unexpected fetch ${url}`)
    })
    vi.stubGlobal("fetch", fetchMock)
    await expect(api.fetchFeedFirst(args)).resolves.toEqual({
      kind: "item",
      item: item(7),
    })
    await expect(api.fetchFeedFirst(args)).resolves.toEqual({
      kind: "item",
      item: item(1),
    })
    expect(posts).toBe(2)
  })

  it("waiting pages carry retryAfterSeconds; exhausted clears the session", async () => {
    const api = await freshApi()
    window.sessionStorage.setItem(
      "sauce-feed-session:nhentai:random",
      JSON.stringify({ feedId: "live", nextCursor: 3 }),
    )
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        json(200, {
          cards: [],
          nextCursor: 3,
          state: "waiting",
          expiresInSeconds: 1800,
          retryAfterSeconds: 9,
        }),
      )
      .mockResolvedValueOnce(
        json(200, {
          cards: [],
          nextCursor: 3,
          state: "exhausted",
          expiresInSeconds: 1800,
        }),
      )
    vi.stubGlobal("fetch", fetchMock)

    const waiting = await api.fetchFeedBatch({ ...args, n: 4 })
    expect(waiting).toEqual({ items: [], state: "waiting", retryAfterSeconds: 9 })
    const exhausted = await api.fetchFeedFirst(args)
    expect(exhausted).toEqual({ kind: "exhausted" })
    // Retry must create fresh, not re-page the drained session.
    expect(
      window.sessionStorage.getItem("sauce-feed-session:nhentai:random"),
    ).toBeNull()
  })

  it("an empty waiting first page maps to the waiting result", async () => {
    const api = await freshApi()
    const fetchMock = vi.fn(async () =>
      json(201, {
        feedId: "busy",
        source: "nhentai",
        mode: "random",
        cards: [],
        nextCursor: 0,
        state: "waiting",
        expiresInSeconds: 1800,
        retryAfterSeconds: 6,
      }),
    )
    vi.stubGlobal("fetch", fetchMock)
    await expect(api.fetchFeedFirst(args)).resolves.toEqual({
      kind: "waiting",
      seconds: 6,
    })
  })
})

describe("feed-session client narrowed channels", () => {
  const item = (id: number) => ({
    id,
    title: `Sauce ${id}`,
    url: `https://nhentai.net/g/${id}/`,
    firstImageUrl: `https://img.example/${id}.jpg`,
    pageCount: 5,
  })
  const json = (status: number, body: unknown) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: async () => body,
  })

  async function freshApi() {
    vi.resetModules()
    window.sessionStorage.clear()
    return import("./api")
  }

  const filteredArgs = {
    source: "nhentai" as const,
    mode: "popular" as const,
    excludeIds: [41],
    filters: { includeTags: ["a"], language: "japanese" },
    popularWindow: "month" as const,
  }

  it("sends filters/window in the create body and surfaces echoes", async () => {
    const api = await freshApi()
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/feed" && init?.method === "POST") {
        return json(201, {
          feedId: "filtered-1",
          source: "nhentai",
          mode: "popular",
          cards: [{ seq: 0, item: item(1) }],
          nextCursor: 1,
          state: "ready",
          expiresInSeconds: 1800,
          appliedFilters: { includeTags: ["a"], language: "japanese" },
          popularWindow: "month",
        })
      }
      throw new Error(`unexpected fetch ${url}`)
    })
    vi.stubGlobal("fetch", fetchMock)

    const first = await api.fetchFeedFirst(filteredArgs)
    expect(first).toEqual({
      kind: "item",
      item: item(1),
      appliedFilters: { includeTags: ["a"], language: "japanese" },
      popularWindow: "month",
      similarTo: undefined,
    })
    const postBody = JSON.parse(
      (fetchMock.mock.calls[0][1] as RequestInit).body as string,
    )
    expect(postBody).toEqual({
      source: "nhentai",
      mode: "popular",
      n: 1,
      excludeIds: [41],
      filters: { includeTags: ["a"], language: "japanese" },
      popularWindow: "month",
    })
    // The narrowed session is stored under its own key, not the
    // default channel's.
    expect(
      window.sessionStorage.getItem("sauce-feed-session:nhentai:popular"),
    ).toBeNull()
    const keys = Object.keys(window.sessionStorage)
    expect(keys.some((key) => key.includes("includeTags"))).toBe(true)
  })

  it("never falls back to legacy when filters are active (503)", async () => {
    const api = await freshApi()
    const urls: string[] = []
    const fetchMock = vi.fn(async (url: string) => {
      urls.push(url)
      if (url === "/api/feed") return json(503, { detail: "disabled" })
      return json(200, item(7))
    })
    vi.stubGlobal("fetch", fetchMock)

    await expect(api.fetchFeedFirst(filteredArgs)).rejects.toBeInstanceOf(
      api.FeedFiltersUnavailable,
    )
    expect(urls).toEqual(["/api/feed"])
    // Sessions now disabled: a narrowed retry errors explicitly
    // without any fetch, while the default channel may use legacy.
    await expect(api.fetchFeedFirst(filteredArgs)).rejects.toBeInstanceOf(
      api.FeedFiltersUnavailable,
    )
    expect(urls).toEqual(["/api/feed"])
    await expect(
      api.fetchFeedFirst({
        source: "nhentai",
        mode: "random",
        excludeIds: [],
      }),
    ).resolves.toEqual({ kind: "item", item: item(7) })
  })

  it("never falls back to legacy for similarTo on network failure", async () => {
    const api = await freshApi()
    const urls: string[] = []
    const fetchMock = vi.fn(async (url: string) => {
      urls.push(url)
      throw new TypeError("fetch failed")
    })
    vi.stubGlobal("fetch", fetchMock)

    await expect(
      api.fetchFeedBatch({
        source: "hanime",
        mode: "random",
        excludeIds: [],
        similarTo: { id: 9 },
        n: 2,
      }),
    ).rejects.toBeInstanceOf(api.FeedFiltersUnavailable)
    expect(urls).toEqual(["/api/feed"])
  })
})

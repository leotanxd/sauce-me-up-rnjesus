import { afterEach, describe, expect, it, vi } from "vitest"
import { fetchSaucePages } from "./api"
import { COLD_START_TIMEOUT_MS, FETCH_TIMEOUT_MS } from "./config"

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
})

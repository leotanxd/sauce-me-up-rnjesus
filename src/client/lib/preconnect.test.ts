import { afterEach, describe, expect, it } from "vitest"
import { preconnectImageOrigin, resetPreconnectForTests } from "./preconnect"

afterEach(() => {
  document.head
    .querySelectorAll('link[rel="preconnect"]')
    .forEach((link) => link.remove())
  resetPreconnectForTests()
})

describe("preconnectImageOrigin", () => {
  it("adds one preconnect per origin, capped, ignoring junk", () => {
    preconnectImageOrigin("https://cdn1.example/g/1.jpg")
    preconnectImageOrigin("https://cdn1.example/g/2.jpg")
    preconnectImageOrigin("not a url")
    preconnectImageOrigin(null)
    const links = document.head.querySelectorAll('link[rel="preconnect"]')
    expect(links).toHaveLength(1)
    expect(links[0].getAttribute("href")).toBe("https://cdn1.example")
  })
})

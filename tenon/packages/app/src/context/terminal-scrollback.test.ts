import { describe, expect, test } from "bun:test"
import { createScrollback } from "./terminal-scrollback"

describe("saved terminal scrollback", () => {
  test("drops the longest unused terminals past the total limit", () => {
    const saved = createScrollback(10)
    saved.set("a", "1234")
    saved.set("b", "5678")
    saved.set("a", "1234")
    saved.set("c", "9012")
    expect([saved.get("a"), saved.get("b"), saved.get("c")]).toEqual(["1234", undefined, "9012"])
  })

  test("keeps the newest whole lines of one oversized terminal", () => {
    const saved = createScrollback(10)
    saved.set("a", "first\nsecond\nthird")
    expect(saved.get("a")).toBe("third")
    saved.delete("a")
    expect(saved.get("a")).toBeUndefined()
  })
})

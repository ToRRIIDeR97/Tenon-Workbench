import { describe, expect, test } from "bun:test"
import { browserPartition, browserScopeKey, DEFAULT_BROWSER_SCOPE, pickEvictableScope } from "./browser-scope"

describe("browserScopeKey", () => {
  test("falls back to default for empty or missing scopes", () => {
    expect(browserScopeKey()).toBe(DEFAULT_BROWSER_SCOPE)
    expect(browserScopeKey("")).toBe(DEFAULT_BROWSER_SCOPE)
    expect(browserScopeKey("   ")).toBe(DEFAULT_BROWSER_SCOPE)
  })

  test("normalizes Windows paths regardless of slash direction, trailing slash, or case", () => {
    const a = browserScopeKey("C:\\Users\\Alice\\Darkhorse\\")
    const b = browserScopeKey("c:/users/alice/darkhorse")
    expect(a).toBe("c:/users/alice/darkhorse")
    expect(a).toBe(b)
  })

  test("normalizes POSIX paths and preserves case", () => {
    expect(browserScopeKey("/Users/Alice/Darkhorse/")).toBe("/Users/Alice/Darkhorse")
    expect(browserScopeKey("/Users/Alice/darkhorse")).toBe("/Users/Alice/darkhorse")
    expect(browserScopeKey("/")).toBe("/")
  })
})

describe("browserPartition", () => {
  test("gives each project a distinct persistent partition", () => {
    const darkhorse = browserPartition("C:\\Projects\\Darkhorse")
    const codetonomy = browserPartition("C:\\Projects\\Codetonomy")
    expect(darkhorse).toStartWith("persist:tenon-browser-")
    expect(codetonomy).toStartWith("persist:tenon-browser-")
    expect(darkhorse).not.toBe(codetonomy)
    expect(darkhorse).toBe(browserPartition("c:/projects/darkhorse/"))
    expect(browserPartition(DEFAULT_BROWSER_SCOPE)).toBe("persist:tenon-browser")
  })
})

describe("pickEvictableScope", () => {
  test("evicts the oldest hidden scope when over the limit and skips visible scopes", () => {
    const victim = pickEvictableScope(
      [
        { scope: "a", lastUsed: 1, visible: true },
        { scope: "b", lastUsed: 2, visible: false },
        { scope: "c", lastUsed: 3, visible: false },
      ],
      2,
    )
    expect(victim).toBe("b")
  })

  test("returns undefined when within limit", () => {
    expect(
      pickEvictableScope(
        [
          { scope: "a", lastUsed: 1, visible: false },
          { scope: "b", lastUsed: 2, visible: false },
        ],
        2,
      ),
    ).toBeUndefined()
  })
})

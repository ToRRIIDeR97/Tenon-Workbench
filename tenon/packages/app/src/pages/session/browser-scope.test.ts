import { describe, expect, test } from "bun:test"
import { browserScopeKey, matchesBrowserAgent, matchesBrowserState } from "./browser-scope"

describe("browser-scope", () => {
  test("matches states for the same project across Windows path variants", () => {
    expect(matchesBrowserState({ scope: "c:/projects/darkhorse" }, "C:\\Projects\\Darkhorse\\")).toBe(true)
    expect(matchesBrowserState({ scope: "c:/projects/darkhorse" }, "C:\\Projects\\Codetonomy")).toBe(false)
    expect(matchesBrowserState({}, "C:\\Projects\\Codetonomy")).toBe(true)
  })

  test("matches POSIX project paths strictly", () => {
    expect(browserScopeKey("/Users/dev/codetonomy/")).toBe("/Users/dev/codetonomy")
    expect(matchesBrowserState({ scope: "/Users/dev/darkhorse" }, "/Users/dev/codetonomy")).toBe(false)
  })

  test("rejects agent events from another project", () => {
    expect(
      matchesBrowserAgent(
        { scope: "c:/projects/darkhorse", sessionID: "ses_darkhorse" },
        { directory: "C:\\Projects\\Codetonomy", sessionID: "ses_codetonomy" },
      ),
    ).toBe(false)
  })

  test("rejects agent events from a different thread in the same project unless it is a child session", () => {
    expect(
      matchesBrowserAgent(
        { scope: "c:/projects/darkhorse", sessionID: "ses_other" },
        { directory: "C:\\Projects\\Darkhorse", sessionID: "ses_current", isChildSession: () => false },
      ),
    ).toBe(false)
    expect(
      matchesBrowserAgent(
        { scope: "c:/projects/darkhorse", sessionID: "ses_child" },
        {
          directory: "C:\\Projects\\Darkhorse",
          sessionID: "ses_current",
          isChildSession: (id) => id === "ses_child",
        },
      ),
    ).toBe(true)
  })

  test("accepts agent events for the current thread and project", () => {
    expect(
      matchesBrowserAgent(
        { scope: "c:/projects/darkhorse", sessionID: "ses_current" },
        { directory: "C:\\Projects\\Darkhorse", sessionID: "ses_current" },
      ),
    ).toBe(true)
  })
})

import { describe, expect, test } from "bun:test"
import { WikiLinks } from "../../src/knowledge/wiki-links"

describe("AC-6 wiki link keys", () => {
  test("a page is known by its title, path and file name, folded", () => {
    expect([...WikiLinks.pageKeys({ path: "Acme API/Auth Redesign.md", title: "Auth redesign" })].sort()).toEqual(
      ["acme-api/auth-redesign", "auth-redesign"].sort(),
    )
  })

  test("links match by title, path or file name with headings and aliases", () => {
    const keys = WikiLinks.pageKeys({ path: "Acme API/Auth.md", title: "Login plan" })
    expect(WikiLinks.linksTo("See [[Login Plan]].", keys)).toBe(4)
    expect(WikiLinks.linksTo("See [[acme api/auth#Steps|the plan]].", keys)).toBe(4)
    expect(WikiLinks.linksTo("See [[Auth]]", keys)).toBe(4)
    expect(WikiLinks.linksTo("See [[Other]]", keys)).toBe(-1)
  })

  test("links inside code spans and fenced blocks do not count", () => {
    const keys = WikiLinks.pageKeys({ path: "Plan.md", title: "Plan" })
    expect(WikiLinks.linksTo("`[[Plan]]`", keys)).toBe(-1)
    expect(WikiLinks.linksTo("```\n[[Plan]]\n```", keys)).toBe(-1)
    expect(WikiLinks.linksTo("```\n[[Plan]]\n```\nthen [[Plan]]", keys)).toBe(22)
  })
})

describe("AC-8 rewriteLinks", () => {
  test("rewrites matching links to the new target, keeping headings and aliases", () => {
    const keys = WikiLinks.pageKeys({ path: "Plan.md", title: "Plan" })
    const result = WikiLinks.rewriteLinks("[[Plan]], [[plan#Goals]], [[Plan|our plan]], [[Other]]", keys, "Roadmap")
    expect(result).toEqual({ body: "[[Roadmap]], [[Roadmap#Goals]], [[Roadmap|our plan]], [[Other]]", count: 3 })
  })

  test("code is left alone", () => {
    const keys = WikiLinks.pageKeys({ path: "Plan.md", title: "Plan" })
    expect(WikiLinks.rewriteLinks("`[[Plan]]` [[Plan]]", keys, "Roadmap")).toEqual({
      body: "`[[Plan]]` [[Roadmap]]",
      count: 1,
    })
  })
})

describe("snippets", () => {
  test("a snippet surrounds the hit and marks cut ends", () => {
    const text = `${"a".repeat(100)} needle ${"b".repeat(100)}`
    const snippet = WikiLinks.snippet(text, 101, 6, 20)
    expect(snippet.startsWith("…")).toBe(true)
    expect(snippet.endsWith("…")).toBe(true)
    expect(snippet).toContain("needle")
  })

  test("an escaped link is not a link", () => {
    const keys = WikiLinks.pageKeys({ path: "Plan.md", title: "Plan" })
    expect(WikiLinks.linksTo("\\[[Plan]]", keys)).toBe(-1)
  })

  test("a link to a block reference still counts", () => {
    const keys = WikiLinks.pageKeys({ path: "Plan.md", title: "Plan" })
    expect(WikiLinks.linksTo("[[Plan^abc123]]", keys)).toBe(0)
  })

  test("rewrite keeps a block reference and leaves tilde fences alone", () => {
    const keys = WikiLinks.pageKeys({ path: "Notes/Plan.md", title: "Plan" })
    expect(WikiLinks.rewriteLinks("~~~\n[[Plan]]\n~~~\n[[Notes/Plan^x]]", keys, "New Plan")).toEqual({
      body: "~~~\n[[Plan]]\n~~~\n[[New Plan^x]]",
      count: 1,
    })
  })

  test("nothing to rewrite returns the same body and zero", () => {
    const keys = WikiLinks.pageKeys({ path: "Plan.md", title: "Plan" })
    expect(WikiLinks.rewriteLinks("no links here", keys, "X")).toEqual({ body: "no links here", count: 0 })
  })

  test("a short text needs no ellipsis", () => {
    expect(WikiLinks.snippet("short needle text", 6, 6, 40)).toBe("short needle text")
  })
})

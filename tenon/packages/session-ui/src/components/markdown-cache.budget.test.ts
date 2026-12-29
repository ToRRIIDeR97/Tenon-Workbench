import { describe, expect, test } from "bun:test"
import {
  getCachedMarkdown,
  MARKDOWN_CACHE_BYTES,
  MARKDOWN_CACHE_ENTRIES,
  touchCachedMarkdown,
} from "./markdown-cache"

const entry = (size: number) => ({ raw: "r".repeat(size), hash: "h", html: "" })

describe("markdown cache budget", () => {
  test("keeps the newest entries within the entry and byte limits", () => {
    for (let index = 0; index <= MARKDOWN_CACHE_ENTRIES; index++) touchCachedMarkdown(`small-${index}`, entry(1))
    expect(getCachedMarkdown("small-0")).toBeUndefined()
    expect(getCachedMarkdown("small-1")).toBeDefined()

    const quarter = MARKDOWN_CACHE_BYTES / 8
    for (let index = 0; index < 5; index++) touchCachedMarkdown(`big-${index}`, entry(quarter))
    expect(getCachedMarkdown("big-0")).toBeUndefined()
    expect(getCachedMarkdown("big-4")).toBeDefined()
    expect(getCachedMarkdown("small-1")).toBeUndefined()

    touchCachedMarkdown("huge", entry(MARKDOWN_CACHE_BYTES))
    expect(getCachedMarkdown("huge")).toBeUndefined()
    expect(getCachedMarkdown("big-4")).toBeDefined()
  })
})

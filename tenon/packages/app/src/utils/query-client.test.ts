import { describe, expect, test } from "bun:test"
import { pickDirectoriesToEvict } from "@/context/global-sync/eviction"
import { queryClientOptions } from "./query-client"

describe("AC-7 query client", () => {
  test("never garbage-collects by time and doesn't refetch on mount, focus or reconnect", () => {
    const queries = queryClientOptions.defaultOptions?.queries
    expect(queries?.gcTime).toBe(Number.POSITIVE_INFINITY)
    expect(queries?.refetchOnMount).toBe(false)
    expect(queries?.refetchOnWindowFocus).toBe(false)
    expect(queries?.refetchOnReconnect).toBe(false)
  })
})

describe("AC-8 directory stores", () => {
  const state = new Map([
    ["a", { lastAccessAt: 1 }],
    ["b", { lastAccessAt: 2 }],
    ["c", { lastAccessAt: 3 }],
  ])

  test("idle time alone disposes nothing", () => {
    expect(pickDirectoriesToEvict({ stores: ["a", "b", "c"], state, pins: new Set(), max: 3 })).toEqual([])
  })

  test("over the cap, least recently used first, never a pinned one", () => {
    expect(pickDirectoriesToEvict({ stores: ["a", "b", "c"], state, pins: new Set(), max: 2 })).toEqual(["a"])
    expect(pickDirectoriesToEvict({ stores: ["a", "b", "c"], state, pins: new Set(["a"]), max: 1 })).toEqual([
      "b",
      "c",
    ])
  })
})

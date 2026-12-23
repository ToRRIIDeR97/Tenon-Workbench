import { expect, test } from "bun:test"
import { parseJunitTimings, parseShardCount, partitionFiles, weighByTimings } from "./run-test-shards"

test("partitionFiles spreads equal weights evenly without empty shards", () => {
  expect(partitionFiles(["a", "b", "c", "d", "e"], 2)).toEqual([
    ["a", "c", "e"],
    ["b", "d"],
  ])
  expect(partitionFiles(["a", "b"], 5)).toEqual([["a"], ["b"]])
  expect(partitionFiles([], 3)).toEqual([])
})

test("partitionFiles balances shards by weight", () => {
  const weights: Record<string, number> = { a: 10, b: 6, c: 5, d: 4, e: 1 }
  expect(partitionFiles(Object.keys(weights), 2, (file) => weights[file]!)).toEqual([
    ["a", "d"],
    ["b", "c", "e"],
  ])
})

test("parseShardCount uses the core count for auto and missing values", () => {
  expect(parseShardCount(undefined, 8)).toBe(8)
  expect(parseShardCount("auto", 4)).toBe(4)
  expect(parseShardCount("3", 8)).toBe(3)
  expect(parseShardCount("nope", 8)).toBe(1)
  expect(parseShardCount("auto", 0)).toBe(1)
  expect(parseShardCount("half", 20)).toBe(10)
  expect(parseShardCount("half", 1)).toBe(1)
})

test("parseJunitTimings reads per-file suite durations", () => {
  const xml = `<testsuites><testsuite name="test/a.test.ts" file="test/a.test.ts" tests="2" time="1.5" hostname="vm"><testsuite name="nested" file="test/a.test.ts" time="0.5"></testsuite></testsuite><testsuite name="test/b.test.ts" file="test/b.test.ts" time="0.25"></testsuite></testsuites>`
  expect(parseJunitTimings(xml)).toEqual({ "test/a.test.ts": 2, "test/b.test.ts": 0.25 })
})

test("weighByTimings falls back to the mean, then to file size", () => {
  const weigh = weighByTimings({ a: 4, b: 2 }, { c: 999 })
  expect([weigh("a"), weigh("c")]).toEqual([4, 3])
  expect(weighByTimings({}, { c: 999 })("c")).toBe(999)
})

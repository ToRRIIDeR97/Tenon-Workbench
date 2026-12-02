import { expect, test } from "bun:test"
import { partitionFiles } from "./run-test-shards"

test("partitionFiles distributes files round-robin without empty shards", () => {
  expect(partitionFiles(["a", "b", "c", "d", "e"], 2)).toEqual([
    ["a", "c", "e"],
    ["b", "d"],
  ])
  expect(partitionFiles(["a", "b"], 5)).toEqual([["a"], ["b"]])
  expect(partitionFiles([], 3)).toEqual([])
})

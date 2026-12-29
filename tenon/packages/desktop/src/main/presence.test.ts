import { expect, test } from "bun:test"
import { shared, windowsSurroundings } from "./presence"

const seen = { state: 5, covers: false, executable: "" }

test("a microphone check that failed holds messages and draws nothing", () => {
  expect(windowsSurroundings({ seen, games: new Set(), microphone: undefined })).toEqual({
    screen: "unknown",
    game: false,
    micBusy: true,
  })
})

test("no record of microphone use means nobody is using it", () => {
  expect(windowsSurroundings({ seen, games: new Set(), microphone: "" })).toEqual({
    screen: "clear",
    game: false,
    micBusy: false,
  })
})

test("probes within the freshness window share one process", async () => {
  let at = 0
  let reads = 0
  const probe = shared(
    2_000,
    async () => ++reads,
    () => at,
  )
  expect(await Promise.all([probe(), probe()])).toEqual([1, 1])
  at = 2_000
  expect(await probe()).toBe(2)
})

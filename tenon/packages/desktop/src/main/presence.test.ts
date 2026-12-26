import { expect, test } from "bun:test"
import { windowsSurroundings } from "./presence"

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

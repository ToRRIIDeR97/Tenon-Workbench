import { expect, test } from "bun:test"
import { microphoneOnly } from "./microphone-permission"

test("the renderer may use the microphone and never the camera or the screen", () => {
  expect(microphoneOnly("media", ["audio"])).toBe(true)
  for (const types of [["video"], ["audio", "video"], ["unknown"], [], undefined])
    expect(microphoneOnly("media", types)).toBe(false)
  expect(microphoneOnly("display-capture", ["audio"])).toBe(false)
})

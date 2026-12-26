import { expect, test } from "bun:test"
import { join } from "node:path"
import { createDictation } from "./dictation"
import { averagePrint, parsePrint, sameVoice } from "./voice-print"

const engine = join(import.meta.dir, "fixtures", "fake-dictation-engine.mjs")

test("a voiceprint is a bounded list of finite numbers", () => {
  expect(parsePrint([0.1, -0.2])).toEqual([0.1, -0.2])
  for (const bad of [undefined, null, {}, [], ["1"], [Number.NaN], Array(1_025).fill(0)])
    expect(parsePrint(bad)).toBeUndefined()
})

test("phrases from one voice agree and another voice is noticed", () => {
  expect(sameVoice([], [1, 0])).toBe(true)
  expect(sameVoice([[1, 0.2]], [2, 0.1])).toBe(true)
  expect(sameVoice([[1, 0]], [0, 1])).toBe(false)
  expect(
    Math.hypot(
      ...averagePrint([
        [3, 0],
        [0, 5],
      ]),
    ),
  ).toBeCloseTo(1)
})

test("learning a phrase ends the recording, and the engine is told whose voice to follow", async () => {
  const owner = { model: "voice.onnx", print: [0.6, 0.8] }
  const dictation = createDictation({
    command: process.execPath,
    args: [engine],
    log: () => {},
    model: () => "m",
    voice: () => owner,
  })
  await dictation.start({ mine: true })
  expect(await dictation.learn("voice.onnx")).toEqual([0.6, 0.8])
  expect(dictation.status()).toBe("idle")
  await expect(dictation.learn("voice.onnx")).rejects.toMatchObject({ code: "not_recording" })
  dictation.dispose()
})

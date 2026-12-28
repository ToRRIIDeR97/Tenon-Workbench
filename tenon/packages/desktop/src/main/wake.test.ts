import { afterEach, expect, test } from "bun:test"
import { join } from "node:path"
import { createDictation, type WakeHeard } from "./dictation"
import { createWake, type WakeState } from "./wake"
import { WAKE_ARCHIVE, WAKE_FILES, wakeSupported } from "./wake-assets"

const engine = join(import.meta.dir, "fixtures", "fake-dictation-engine.mjs")
const create = () => createDictation({ command: process.execPath, args: [engine], log: () => {}, model: () => "m" })

afterEach(() => {
  delete process.env.FAKE_DICTATION_WAKE_MS
  delete process.env.FAKE_DICTATION_FAIL_WAKE
})

test("hearing the name turns waiting into a recording that stop finishes", async () => {
  process.env.FAKE_DICTATION_WAKE_MS = "20"
  const dictation = create()
  const heard = new Promise<WakeHeard>((resolve) => dictation.onWake(resolve))
  expect(await dictation.waitForName({ folder: "wake", language: "en" })).toBe(true)
  expect(dictation.waiting()).toBe(true)
  expect(dictation.status()).toBe("idle")
  expect(await heard).toEqual({ quietMs: 320, more: false, voice: 0, ducked: false })
  expect(dictation.status()).toBe("recording")
  expect(dictation.waiting()).toBe(false)
  expect(await dictation.stop()).toBe("hello (en)")
  dictation.dispose()
})

test("pressing the mic while waiting records at once and says when the engine is free again", async () => {
  const dictation = create()
  let freed = 0
  dictation.onIdle(() => freed++)
  await dictation.waitForName({ folder: "wake" })
  await dictation.start()
  expect(dictation.waiting()).toBe(false)
  const before = freed
  expect(await dictation.stop()).toBe("hello from the fake engine")
  expect(freed).toBeGreaterThan(before)
  dictation.dispose()
})

test("a refused wake ends waiting with its code and dictation still works", async () => {
  process.env.FAKE_DICTATION_FAIL_WAKE = "1"
  const dictation = create()
  const ended = new Promise<string>((resolve) => dictation.onWakeEnd(resolve))
  await dictation.waitForName({ folder: "wake" })
  expect(await ended).toBe("wake_failed")
  expect(dictation.waiting()).toBe(false)
  await dictation.start()
  expect(await dictation.stop()).toBe("hello from the fake engine")
  dictation.dispose()
})

function loop() {
  const world = { taken: false, locked: false, away: false, busy: false, waiting: false, starts: 0, error: "", at: 0 }
  const states: WakeState[] = []
  const wake = createWake({
    start: async () => {
      world.starts++
      if (world.error) return { error: world.error }
      world.waiting = true
      return {}
    },
    stop: () => void (world.waiting = false),
    waiting: () => world.waiting,
    busy: () => world.busy,
    microphoneTaken: async () => world.taken,
    locked: () => world.locked,
    away: () => world.away,
    onState: (state) => states.push(state),
    now: () => world.at,
  })
  return { world, states, wake }
}

test("listening pauses for a call or a locked screen and comes back after", async () => {
  const { world, wake } = loop()
  await wake.set(true)
  expect(wake.state().state).toBe("listening")
  world.taken = true
  await wake.check()
  expect(world.waiting).toBe(false)
  expect(wake.state().state).toBe("paused")
  world.taken = false
  await wake.check()
  expect(world.waiting).toBe(true)
  world.locked = true
  await wake.check()
  expect(world.waiting).toBe(false)
  await wake.set(false)
  expect(wake.state().state).toBe("off")
})

test("listening pauses while the user is away and comes back when they return", async () => {
  const { world, wake } = loop()
  await wake.set(true)
  expect(world.waiting).toBe(true)
  expect(wake.state().state).toBe("listening")
  world.away = true
  await wake.check()
  expect(world.waiting).toBe(false)
  expect(wake.state().state).toBe("paused")
  world.away = false
  await wake.check()
  expect(world.waiting).toBe(true)
  expect(wake.state().state).toBe("listening")
  await wake.set(false)
})

test("a recording in progress is left alone", async () => {
  const { world, wake } = loop()
  world.busy = true
  await wake.set(true)
  expect(world.starts).toBe(0)
  world.busy = false
  await wake.check()
  expect(world.starts).toBe(1)
  await wake.set(false)
})

test("a failure waits a minute before the next try", async () => {
  const { world, wake } = loop()
  world.error = "wake_failed"
  await wake.set(true)
  expect(wake.state()).toEqual({ state: "paused", error: "wake_failed" })
  await wake.check()
  expect(world.starts).toBe(1)
  world.error = ""
  world.at = 60_001
  await wake.check()
  expect(wake.state()).toEqual({ state: "listening" })
  await wake.set(false)
})

test("a device that comes back lets listening retry at once", async () => {
  const { world, wake } = loop()
  await wake.set(true)
  expect(world.starts).toBe(1)
  world.waiting = false
  wake.ended("microphone_lost")
  expect(wake.state()).toEqual({ state: "paused", error: "microphone_lost" })
  await wake.check()
  expect(world.starts).toBe(1)
  wake.found()
  await wake.check()
  expect(world.starts).toBe(2)
  expect(wake.state()).toEqual({ state: "listening" })
  await wake.set(false)
})

test("turning it off while it starts leaves the microphone closed", async () => {
  const { world, wake } = loop()
  const starting = wake.set(true)
  await wake.set(false)
  await starting
  expect(world.waiting).toBe(false)
  expect(wake.state().state).toBe("off")
})

test("the download is pinned and offered only where it works", () => {
  expect(WAKE_ARCHIVE.url).toStartWith("https://github.com/k2-fsa/sherpa-onnx/releases/download/kws-models/")
  expect(WAKE_ARCHIVE.sha256).toMatch(/^[0-9a-f]{64}$/)
  expect(WAKE_ARCHIVE.size).toBe(17_626_723)
  expect(WAKE_FILES.map((file) => file.name)).toEqual(["encoder.onnx", "decoder.onnx", "joiner.onnx", "tokens.txt"])
  expect(wakeSupported("win32", "x64")).toBe(true)
  expect(wakeSupported("darwin", "arm64")).toBe(false)
})

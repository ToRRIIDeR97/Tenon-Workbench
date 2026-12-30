import { expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createDictation, dictationPermissionHelp, type DictationDeviceChange } from "./dictation"
import { dictationEngineFile, dictationModelURL, DICTATION_MODELS } from "./dictation-models"

const engine = join(import.meta.dir, "fixtures", "fake-dictation-engine.mjs")

test("stop without a recording rejects with not_recording", async () => {
  const dictation = createDictation({ command: process.execPath, args: [engine], log: () => {} })
  await expect(dictation.stop()).rejects.toMatchObject({ code: "not_recording" })
})

test("a stop that never answers times out, and the next start spawns a fresh engine", async () => {
  process.env.FAKE_DICTATION_HANG_STOP = "1"
  const dictation = createDictation({
    command: process.execPath,
    args: [engine],
    log: () => {},
    transcribeTimeout: 1_000,
  })
  try {
    await dictation.start()
    await expect(dictation.stop()).rejects.toMatchObject({ code: "transcribe_timeout" })
    expect(dictation.status()).toBe("idle")
  } finally {
    delete process.env.FAKE_DICTATION_HANG_STOP
  }
  await dictation.start()
  expect(await dictation.stop()).toBe("hello from the fake engine")
  dictation.dispose()
})

test("cancelling a transcription settles stop, and repeated cancels are not crashes", async () => {
  process.env.FAKE_DICTATION_HANG_STOP = "1"
  const dictation = createDictation({ command: process.execPath, args: [engine], log: () => {} })
  try {
    for (let round = 0; round < 6; round++) {
      await dictation.start()
      const stopped = dictation.stop()
      dictation.cancel()
      await expect(stopped).rejects.toMatchObject({ code: "cancelled" })
    }
  } finally {
    delete process.env.FAKE_DICTATION_HANG_STOP
    dictation.dispose()
  }
})

test("a recording that ends without words logs how loud it was", async () => {
  const logged: { message: string; meta?: Record<string, unknown> }[] = []
  const dictation = createDictation({
    command: process.execPath,
    args: [engine],
    log: (message, meta) => logged.push({ message, meta }),
  })
  await dictation.start()
  dictation.cancel()
  dictation.cancel()
  dictation.dispose()
  const ended = logged.filter((entry) => entry.message === "dictation ended without words")
  expect(ended).toHaveLength(1)
  expect(Object.keys(ended[0]!.meta!).sort()).toEqual(["loudest", "otherVoicePercent", "seconds"])
})

test("audio is fed to the engine only while it records", async () => {
  const dictation = createDictation({ command: process.execPath, args: [engine], log: () => {} })
  dictation.feed(new Int16Array(480))
  await dictation.start({ fed: true })
  dictation.feed(new Int16Array(480))
  dictation.feed(new Int16Array(160))
  expect(await dictation.stop()).toBe("heard 640")
  dictation.dispose()
})

test("a recording that reaches the limit stops itself and stop collects the transcript", async () => {
  const dictation = createDictation({ command: process.execPath, args: [engine], log: () => {}, maxRecording: 30 })
  const limit = new Promise<void>((resolve) => dictation.onLimit(resolve))
  await dictation.start()
  await limit
  expect(await dictation.stop()).toBe("hello from the fake engine")
  expect(dictation.status()).toBe("idle")
  dictation.dispose()
})

test("an unused engine exits after the idle timeout, and the next start respawns it", async () => {
  const messages: string[] = []
  const dictation = createDictation({
    command: process.execPath,
    args: [engine],
    log: (message) => messages.push(message),
    idleTimeout: 30,
  })
  await dictation.start()
  await dictation.stop()
  await new Promise((resolve) => setTimeout(resolve, 120))
  expect(messages).toContain("dictation engine stopped")
  await dictation.start()
  expect(await dictation.stop()).toBe("hello from the fake engine")
  dictation.dispose()
})

const spawns = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).length : 0)

const withEnv = async (values: Record<string, string>, body: () => Promise<void>) => {
  Object.assign(process.env, values)
  try {
    await body()
  } finally {
    for (const key of Object.keys(values)) delete process.env[key]
  }
}

test("warm loads the model in the background once, and a start during the load waits for it", async () => {
  const log = join(mkdtempSync(join(tmpdir(), "tenon-dictation-")), "spawns.log")
  await withEnv(
    { FAKE_DICTATION_SPAWN_LOG: log, FAKE_DICTATION_LOAD_MS: "40", FAKE_DICTATION_NEEDS_LOAD: "1" },
    async () => {
      const dictation = createDictation({
        command: process.execPath,
        args: [engine],
        log: () => {},
        model: () => "model.bin",
      })
      const warming = dictation.warm()
      await dictation.start()
      expect(await dictation.stop()).toBe("hello from the fake engine")
      await warming
      await dictation.warm()
      expect(spawns(log)).toBe(1)
      dictation.dispose()
    },
  )
})

test("warm without a model starts nothing", async () => {
  const log = join(mkdtempSync(join(tmpdir(), "tenon-dictation-")), "spawns.log")
  await withEnv({ FAKE_DICTATION_SPAWN_LOG: log }, async () => {
    const dictation = createDictation({ command: process.execPath, args: [engine], log: () => {} })
    await dictation.warm()
    expect(spawns(log)).toBe(0)
    dictation.dispose()
  })
})

test("a load failure discards the engine instead of leaving it stuck returning no_model", async () => {
  const log = join(mkdtempSync(join(tmpdir(), "tenon-dictation-")), "spawns.log")
  await withEnv(
    { FAKE_DICTATION_SPAWN_LOG: log, FAKE_DICTATION_FAIL_LOAD: "1", FAKE_DICTATION_NEEDS_LOAD: "1" },
    async () => {
      const dictation = createDictation({
        command: process.execPath,
        args: [engine],
        log: () => {},
        model: () => "model.bin",
      })
      await expect(dictation.warm()).rejects.toMatchObject({ code: "load_failed" })
      await expect(dictation.start()).rejects.toMatchObject({ code: "load_failed" })
      expect(spawns(log)).toBe(2)
      dictation.dispose()
    },
  )
})

test("without an idle timeout a warmed engine stays loaded", async () => {
  const messages: string[] = []
  const dictation = createDictation({
    command: process.execPath,
    args: [engine],
    log: (message) => messages.push(message),
    model: () => "model.bin",
  })
  await dictation.warm()
  await dictation.start()
  await dictation.stop()
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(messages).not.toContain("dictation engine stopped")
  dictation.dispose()
})

test("a microphone lost mid-recording keeps the words heard so far and the next start works", async () => {
  const errors: string[] = []
  const changes: DictationDeviceChange[] = []
  const dictation = createDictation({ command: process.execPath, args: [engine], log: () => {} })
  dictation.onError((error) => errors.push(error.code))
  dictation.onDevice((change) => changes.push(change))
  await withEnv({ FAKE_DICTATION_DROP: "1" }, async () => {
    await dictation.start()
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(changes).toContainEqual({ state: "lost", name: "USB Microphone" })
    expect(errors).toContain("microphone_lost")
    expect(dictation.status()).toBe("idle")
    expect(await dictation.stop()).toBe("words heard so far")
  })
  await dictation.start()
  expect(await dictation.stop()).toBe("hello from the fake engine")
  dictation.dispose()
})

test("a microphone that comes back is announced", async () => {
  const changes: DictationDeviceChange[] = []
  const dictation = createDictation({ command: process.execPath, args: [engine], log: () => {} })
  dictation.onDevice((change) => changes.push(change))
  await withEnv({ FAKE_DICTATION_DROP: "1", FAKE_DICTATION_BACK_MS: "10" }, async () => {
    await dictation.start()
    await new Promise((resolve) => setTimeout(resolve, 120))
  })
  expect(changes).toEqual([
    { state: "lost", name: "USB Microphone" },
    { state: "back", name: "USB Microphone" },
  ])
  dictation.dispose()
})

test("reset discards the engine and the next start spawns a fresh one", async () => {
  const log = join(mkdtempSync(join(tmpdir(), "tenon-dictation-")), "spawns.log")
  const messages: string[] = []
  await withEnv({ FAKE_DICTATION_SPAWN_LOG: log }, async () => {
    const dictation = createDictation({
      command: process.execPath,
      args: [engine],
      log: (message) => messages.push(message),
      model: () => "model.bin",
    })
    await dictation.start()
    expect(dictation.status()).toBe("recording")
    dictation.reset()
    expect(dictation.status()).toBe("idle")
    await dictation.start()
    expect(await dictation.stop()).toBe("hello from the fake engine")
    expect(spawns(log)).toBe(2)
    expect(messages).toContain("dictation engine reset")
    dictation.dispose()
  })
})

test("devices lists microphones and the test probe streams levels and stops", async () => {
  const dictation = createDictation({ command: process.execPath, args: [engine], log: () => {} })
  const levels: number[] = []
  const bands: number[][] = []
  dictation.onLevel((rms) => levels.push(rms))
  dictation.onBands((values) => bands.push(values))
  const listed = await dictation.devices()
  expect(listed.devices.map((device) => device.name)).toEqual(["USB Microphone", "Built-in Microphone"])
  expect(listed.devices[0]).toEqual({ id: "usb", name: "USB Microphone", isDefault: true })
  expect(listed.defaultName).toBe("USB Microphone")
  const started = await dictation.test()
  expect(started.name).toBe("USB Microphone")
  expect(dictation.status()).toBe("testing")
  await new Promise((resolve) => setTimeout(resolve, 60))
  expect(levels).toContain(0.4)
  expect(bands.some((values) => values.length === 24)).toBe(true)
  dictation.stopTest()
  expect(dictation.status()).toBe("idle")
  await dictation.start()
  expect(await dictation.stop()).toBe("hello from the fake engine")
  dictation.dispose()
})

test("devices reports an empty list when no microphone is connected", async () => {
  const dictation = createDictation({ command: process.execPath, args: [engine], log: () => {} })
  await withEnv({ FAKE_DICTATION_NO_DEVICES: "1" }, async () => {
    const listed = await dictation.devices()
    expect(listed.devices).toEqual([])
    expect(listed.defaultName).toBeUndefined()
  })
  dictation.dispose()
})

test("a failed microphone test returns its error and leaves the engine idle", async () => {
  const dictation = createDictation({ command: process.execPath, args: [engine], log: () => {} })
  await withEnv({ FAKE_DICTATION_FAIL_TEST: "no_microphone" }, async () => {
    await expect(dictation.test()).rejects.toMatchObject({ code: "no_microphone" })
    expect(dictation.status()).toBe("idle")
  })
  expect((await dictation.devices()).devices).toHaveLength(2)
  dictation.dispose()
})

test("the chosen microphone is sent with starts and tests", async () => {
  const log = join(mkdtempSync(join(tmpdir(), "tenon-dictation-")), "devices.log")
  await withEnv({ FAKE_DICTATION_DEVICE_LOG: log }, async () => {
    const dictation = createDictation({
      command: process.execPath,
      args: [engine],
      log: () => {},
      device: () => "builtin",
    })
    await dictation.start()
    await dictation.stop()
    await dictation.test()
    dictation.stopTest()
    dictation.dispose()
  })
  expect(spawns(log)).toBe(2)
  expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(["start:builtin", "test:builtin"])
})

test("platforms without a microphone switch get no permission help", () => {
  expect(dictationPermissionHelp("linux", "denied")).toBeUndefined()
  expect(dictationPermissionHelp("darwin", "not-determined")).toBeUndefined()
})

test("engine file names and model URLs per platform", () => {
  expect(dictationEngineFile("win32")).toBe("tenon-dictation.exe")
  expect(dictationEngineFile("darwin")).toBe("tenon-dictation")
  expect(DICTATION_MODELS.map((model) => model.name)).toEqual([
    "Whisper Small",
    "Whisper Turbo",
    "Parakeet V3",
    "Parakeet Ultra",
    "Cohere Transcribe",
    "Cohere Transcribe 2",
    "Cohere Transcribe 2 Nano",
  ])
  expect(dictationModelURL(DICTATION_MODELS[0])).toStartWith(
    "https://huggingface.co/handy-computer/whisper-small-gguf/resolve/",
  )
})

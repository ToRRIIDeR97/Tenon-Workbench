import { expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createDictation, dictationPermissionHelp } from "./dictation"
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
    transcribeTimeout: 60,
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

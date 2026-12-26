import { afterAll, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { downloadModel } from "./dictation-download"
import { createSpeechEngine, speechArguments, SPEECH_TEXT_LIMIT } from "./speech"
import { speechAssets, speechUnsupported } from "./speech-assets"

const folder = await mkdtemp(join(tmpdir(), "speech-"))
afterAll(() => rm(folder, { recursive: true, force: true }))
const fake = join(import.meta.dir, "fixtures", "fake-speech-engine.mjs")

const engine = (extra: Record<string, string> = {}) =>
  createSpeechEngine({
    command: process.execPath,
    prefix: [fake],
    model: join(folder, "model"),
    voice: join(folder, "juniper.safetensors"),
    folder,
    env: extra,
  })

describe("AC-11 pinned downloads", () => {
  test("each platform has one engine and every file is pinned by size and checksum", () => {
    for (const [platform, arch] of [
      ["win32", "x64"],
      ["darwin", "arm64"],
      ["darwin", "x64"],
    ] as const) {
      const assets = speechAssets(platform, arch)!
      expect(assets.files.map((file) => file.name).toSorted()).toEqual([
        "config.json",
        "juniper.safetensors",
        "model.q8.gguf",
        "tokenizer.json",
        "tokenizer.model",
      ])
      for (const file of [assets.engine, ...assets.files]) {
        expect(file.sha256).toMatch(/^[0-9a-f]{64}$/)
        expect(file.size).toBeGreaterThan(0)
        expect(file.url).toMatch(/^https:\/\/(github\.com\/gradium-ai\/xn-ptts|huggingface\.co\/gradium)\//)
        expect(file.url).not.toContain("/main/")
      }
    }
    expect(speechAssets("linux", "x64")).toBeUndefined()
  })

  test("a file with the wrong checksum is never kept", async () => {
    const body = Buffer.from("tampered")
    const target = join(folder, "wrong.bin")
    const code = await downloadModel({
      model: {
        url: "https://example.test/x",
        size: body.length,
        sha256: createHash("sha256").update("other").digest("hex"),
      },
      target,
      fetch: async () => new Response(body),
      signal: new AbortController().signal,
      onProgress: () => undefined,
    }).then(
      () => "kept",
      (error: { code: string }) => error.code,
    )
    expect(code).toBe("checksum")
    expect(existsSync(target)).toBe(false)
  })
})

describe("AC-12 speech stays on this computer", () => {
  test("the engine is told to stay offline and gets the text as one plain argument", async () => {
    const args = speechArguments({ model: "m", voice: "v", output: "o.wav", text: "-o evil.wav" })
    expect(args.at(-1)).toBe("-o evil.wav")
    expect(args.at(-2)).toBe("--")
    const audio = await engine().say("Dash or slide first?")
    const seen = JSON.parse(Buffer.from(audio).toString("utf8")) as { text: string; offline: string }
    expect(seen).toMatchObject({ text: "Dash or slide first?", offline: "1" })
  })

  test("the audio file is gone after reading, also after a failure", async () => {
    const wavs = async () => (await readdir(folder)).filter((name) => name.endsWith(".wav"))
    await engine().say("Hello.")
    expect(await wavs()).toEqual([])
    const failed = await engine({ FAKE_SPEECH_FAIL: "1" })
      .say("Hello.")
      .then(
        () => false,
        () => true,
      )
    expect(failed).toBe(true)
    expect(await wavs()).toEqual([])
  })

  test("text is bounded, and stop ends a running engine", async () => {
    const audio = await engine().say("a".repeat(SPEECH_TEXT_LIMIT + 50))
    expect((JSON.parse(Buffer.from(audio).toString("utf8")) as { text: string }).text).toHaveLength(SPEECH_TEXT_LIMIT)
    const slow = engine({ FAKE_SPEECH_HANG: "1" })
    const started = Date.now()
    const running = slow.say("Hello.").then(
      () => "spoke",
      () => "stopped",
    )
    setTimeout(() => slow.stop(), 200)
    expect(await running).toBe("stopped")
    expect(Date.now() - started).toBeLessThan(5_000)
  })

  test("says why Juniper can't run", () => {
    expect(speechUnsupported({ platform: "win32", arch: "x64", release: "10.0.26100" })).toBeUndefined()
    expect(speechUnsupported({ platform: "darwin", arch: "arm64", release: "24.0.0" })).toBeUndefined()
    expect(speechUnsupported({ platform: "darwin", arch: "arm64", release: "23.6.0" })).toBe("macos_version")
    expect(speechUnsupported({ platform: "win32", arch: "arm64", release: "10.0.26100" })).toBe("platform")
    expect(speechUnsupported({ platform: "linux", arch: "x64", release: "6.0" })).toBe("platform")
  })
})

test("the engine's own source never logs text", async () => {
  expect(await readFile(join(import.meta.dir, "speech.ts"), "utf8")).not.toContain("console.")
  await writeFile(join(folder, "done"), "")
})

import { afterAll, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  buildCustomHfModel,
  hfLookupURL,
  importLocalModel,
  loadCustomModels,
  lookupHfModel,
  normalizeHfRepository,
  parseCustomModels,
  parseHfLookup,
  persistCustomModels,
  sanitizeGgufFilename,
  type CustomDictationModel,
} from "./dictation-custom-models"
import { DICTATION_MODELS, dictationModelURL } from "./dictation-models"

const SHA = "a".repeat(64)
const SHA2 = "b".repeat(64)
const folder = await mkdtemp(join(tmpdir(), "dictation-custom-"))
afterAll(() => rm(folder, { recursive: true, force: true }))

test("built-in models include Cohere Transcribe 2 and Nano with pinned Hugging Face URLs", () => {
  const flagship = DICTATION_MODELS.find((model) => model.id === "cohere-transcribe-2")
  const nano = DICTATION_MODELS.find((model) => model.id === "cohere-transcribe-2-nano")
  expect(flagship).toMatchObject({
    name: "Cohere Transcribe 2",
    repository: "handy-computer/cohere-transcribe-2.0-gguf",
    revision: "c5ee570b152bafdede71a08da15a10526d889209",
    file: "cohere-transcribe-2.0-Q8_0.gguf",
    size: 2_352_361_856,
    sha256: "5541edf296d1c2eac72aa299d653ad750dc1161c8986e1a3df560c3f1507d9ca",
  })
  expect(nano).toMatchObject({
    name: "Cohere Transcribe 2 Nano",
    repository: "handy-computer/cohere-transcribe-2.0-nano-gguf",
    revision: "e964315c3683c5c767418452ccce0819f455ac11",
    file: "cohere-transcribe-2.0-nano-Q8_0.gguf",
    size: 527_797_280,
    sha256: "2afb16bce03e75f2c25aefc3dbc0eaba8734a98a6ddb3bba50147d6b6fcbcd89",
  })
  expect(flagship && dictationModelURL(flagship)).toBe(
    "https://huggingface.co/handy-computer/cohere-transcribe-2.0-gguf/resolve/c5ee570b152bafdede71a08da15a10526d889209/cohere-transcribe-2.0-Q8_0.gguf",
  )
  expect(nano && dictationModelURL(nano)).toBe(
    "https://huggingface.co/handy-computer/cohere-transcribe-2.0-nano-gguf/resolve/e964315c3683c5c767418452ccce0819f455ac11/cohere-transcribe-2.0-nano-Q8_0.gguf",
  )
})

test("Hugging Face repository slugs are normalized and invalid ones rejected", () => {
  expect(normalizeHfRepository("handy-computer/Qwen3-ASR-1.7B-gguf")).toBe("handy-computer/Qwen3-ASR-1.7B-gguf")
  expect(normalizeHfRepository("https://huggingface.co/handy-computer/Qwen3-ASR-1.7B-gguf/")).toBe(
    "handy-computer/Qwen3-ASR-1.7B-gguf",
  )
  for (const bad of [
    "",
    "noslash",
    "a/b/c",
    "../evil",
    "a/../b",
    "a b/c",
    "owner/repo?blobs=true",
    "/only",
    42,
    null,
  ]) {
    expect(() => normalizeHfRepository(bad)).toThrow()
  }
})

test("lookup parsing extracts downloadable GGUF files from a blobs response", () => {
  const lookup = parseHfLookup(
    {
      sha: "c5ee570b152bafdede71a08da15a10526d889209",
      siblings: [
        { rfilename: "model-Q8_0.gguf", lfs: { size: 123, sha256: SHA.toUpperCase() } },
        { rfilename: "README.md", size: 10 },
        { rfilename: "nested/model.gguf", lfs: { size: 5, sha256: SHA } },
        { rfilename: "unverified.gguf", size: 5 },
        { rfilename: "bad-sha.gguf", lfs: { size: 5, sha256: "xyz" } },
        { rfilename: "a-model-Q4_K_M.gguf", lfs: { size: 42, sha256: SHA2 } },
      ],
    },
    "https://huggingface.co/owner/repo/",
  )
  expect(lookup).toEqual({
    repository: "owner/repo",
    revision: "c5ee570b152bafdede71a08da15a10526d889209",
    files: [
      { file: "a-model-Q4_K_M.gguf", size: 42, sha256: SHA2 },
      { file: "model-Q8_0.gguf", size: 123, sha256: SHA },
    ],
  })
  expect(() => parseHfLookup({ siblings: [] }, "../evil")).toThrow()
})

test("lookup queries the Hugging Face blobs API", async () => {
  let url = ""
  const lookup = await lookupHfModel("owner/repo", async (requested) => {
    url = requested
    return new Response(JSON.stringify({ sha: "abc123", siblings: [] }))
  })
  expect(url).toBe("https://huggingface.co/api/models/owner/repo?blobs=true")
  expect(url).toBe(hfLookupURL("owner/repo"))
  expect(lookup.files).toEqual([])
  await expect(lookupHfModel("owner/repo", async () => new Response("no", { status: 404 }))).rejects.toThrow("404")
})

test("adding a custom Hugging Face model validates traversal, checksum, and id collisions", () => {
  const input = {
    repository: "https://huggingface.co/handy-computer/Qwen3-ASR-1.7B-gguf",
    revision: "deadbeef",
    file: "qwen3-asr-1.7b-q8_0.gguf",
    size: 1234,
    sha256: SHA.toUpperCase(),
  }
  const model = buildCustomHfModel(input, new Set(DICTATION_MODELS.map((entry) => entry.id)), new Set())
  const firstID = model.id
  expect(model).toMatchObject({
    id: expect.stringMatching(/^custom:/),
    name: "Qwen3-ASR-1.7B-gguf",
    source: "huggingface",
    custom: true,
    repository: "handy-computer/Qwen3-ASR-1.7B-gguf",
    sha256: SHA,
  })
  const again = buildCustomHfModel(input, new Set([firstID]), new Set())
  expect(again.id).toBe(`${firstID}-2`)
  for (const bad of [
    { ...input, file: "../evil.gguf" },
    { ...input, file: "sub/model.gguf" },
    { ...input, file: "model.bin" },
    { ...input, sha256: "xyz" },
    { ...input, size: 0 },
    { ...input, repository: "not-a-repo" },
  ]) {
    expect(() => buildCustomHfModel(bad, new Set(), new Set())).toThrow()
  }
  expect(() => buildCustomHfModel(input, new Set(), new Set([input.file]))).toThrow("already added")
})

test("custom models file schema is strict", () => {
  const hf = {
    id: "custom:one",
    name: "One",
    source: "huggingface",
    custom: true,
    repository: "owner/repo",
    revision: "abc123",
    file: "model.gguf",
    size: 10,
    sha256: SHA,
  }
  expect(parseCustomModels([hf])).toEqual([hf])
  for (const bad of [
    [{ ...hf, sha256: "no" }],
    [{ ...hf, file: "../model.gguf" }],
    [{ ...hf, source: "elsewhere" }],
    [{ ...hf, custom: false }],
    [hf, { ...hf, file: "other.gguf" }],
    [hf, { ...hf, id: "custom:two" }],
    [{ ...hf, repository: "bad" }],
    "not-an-array",
  ]) {
    expect(() => parseCustomModels(bad)).toThrow()
  }
})

test("custom Hugging Face and local models persist across a reload", async () => {
  const file = join(folder, "custom-models.json")
  const hf = buildCustomHfModel(
    { repository: "owner/repo", revision: "abc123", file: "model-q8.gguf", size: 10, sha256: SHA, name: "Mine" },
    new Set(),
    new Set(),
  )
  const source = join(folder, "source model.gguf")
  await writeFile(source, Buffer.from("local-bytes"))
  const local = await importLocalModel(folder, source, new Set([hf.id]), new Set([hf.file]))
  expect(local).toMatchObject({ source: "local", custom: true, local: true, size: 11 })
  expect(local.file).not.toContain(" ")
  expect(existsSync(join(folder, local.file))).toBe(true)
  expect(await readFile(join(folder, local.file))).toEqual(Buffer.from("local-bytes"))

  const models: CustomDictationModel[] = [hf, local]
  await persistCustomModels(file, models)
  expect(await loadCustomModels(file)).toEqual(models)

  // Removing a custom model drops its entry (the service also deletes the file).
  const remaining = models.filter((model) => model.id !== local.id)
  await persistCustomModels(file, remaining)
  expect((await loadCustomModels(file)).map((model) => model.id)).toEqual([hf.id])
})

test("local import sanitizes filenames and rejects non-GGUF picks", async () => {
  expect(sanitizeGgufFilename("C:\\some\\My Model (final).GGUF")).toBe("My-Model-final-.GGUF")
  const source = join(folder, "notes.txt")
  await writeFile(source, "text")
  await expect(importLocalModel(folder, source, new Set(), new Set())).rejects.toThrow()
})

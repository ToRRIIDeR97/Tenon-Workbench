import { expect, test, mock } from "bun:test"
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { electronMock } from "./electron-mock"

const bytes = Buffer.from("fake custom speech model")
const sha256 = createHash("sha256").update(bytes).digest("hex")

mock.module("electron", () =>
  electronMock({
    app: {
      getPath: () => process.env.TENON_TEST_USERDATA ?? tmpdir(),
      getAppPath: () => join(process.env.TENON_TEST_USERDATA ?? tmpdir(), "resources"),
      isPackaged: false,
      once: () => {},
      on: () => {},
    },
    net: {
      fetch: async (url: string, _init?: RequestInit) => {
        if (url.startsWith("https://huggingface.co/api/models/")) {
          return new Response(
            JSON.stringify({
              sha: "abc123",
              siblings: [{ rfilename: "custom-q8.gguf", lfs: { size: bytes.length, sha256 } }],
            }),
            { headers: { "content-type": "application/json" } },
          )
        }
        return new Response(bytes)
      },
    },
    shell: { openExternal: async () => {} },
    crashReporter: { start: () => {}, getLastCrashReport: () => null },
    systemPreferences: { getMediaAccessStatus: () => "granted", askForMediaAccess: async () => true },
  }),
)
mock.module("electron-log/main.js", () => ({
  default: {
    scope: () => ({ info: () => {}, warn: () => {}, error: () => {} }),
    transports: { file: { maxSize: 0, resolvePathFn: undefined, getFile: () => ({ path: "" }) } },
    initialize: () => {},
    errorHandler: { startCatching: () => {} },
  },
}))
mock.module("electron-log", () => ({}))

test("the chosen microphone is sanitized and persists in dictation settings", async () => {
  const userData = await mkdtemp(join(tmpdir(), "dictation-service-device-"))
  process.env.TENON_TEST_USERDATA = userData
  try {
    const { createDictationService, dictationDeviceId } = await import("./dictation-service")
    expect(dictationDeviceId("  usb  ")).toBe("usb")
    expect(dictationDeviceId("   ")).toBeUndefined()
    expect(dictationDeviceId("x".repeat(513))).toBeUndefined()
    expect(dictationDeviceId(42)).toBeUndefined()
    const service = createDictationService()
    expect(await service.setDevice("  usb  ")).toEqual({ selected: "usb" })
    const file = join(userData, "dictation", "settings.json")
    expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({ device: "usb" })
    const reloaded = createDictationService()
    expect((await reloaded.devices()).selected).toBe("usb")
    await service.setDevice("")
    expect(JSON.parse(await readFile(file, "utf8"))).not.toHaveProperty("device")
  } finally {
    delete process.env.TENON_TEST_USERDATA
    await rm(userData, { recursive: true, force: true })
  }
})

test("custom Hugging Face and local models list, download, activate, persist, and remove", async () => {
  const userData = await mkdtemp(join(tmpdir(), "dictation-service-"))
  process.env.TENON_TEST_USERDATA = userData
  try {
    const { createDictationService } = await import("./dictation-service")
    const service = createDictationService()
    const before = await service.models()
    expect(before.models.map((model) => model.id)).toContain("cohere-transcribe-2-nano")
    expect(before.models.some((model) => model.custom)).toBe(false)

    const lookup = await service.lookupHf("https://huggingface.co/owner/custom-repo/")
    expect(lookup).toEqual({
      repository: "owner/custom-repo",
      revision: "abc123",
      files: [{ file: "custom-q8.gguf", size: bytes.length, sha256 }],
    })
    const added = await service.addCustom({
      name: "My Model",
      repository: lookup.repository,
      revision: lookup.revision,
      file: lookup.files[0].file,
      size: lookup.files[0].size,
      sha256: lookup.files[0].sha256,
    })
    expect(added).toMatchObject({ name: "My Model", custom: true, downloaded: false })

    const downloaded = await service.download(added.id, () => {})
    expect(downloaded).toEqual({})
    const folder = (await service.models()).folder
    expect(existsSync(join(folder, "custom-q8.gguf"))).toBe(true)
    expect(await readFile(join(folder, "custom-q8.gguf"))).toEqual(bytes)
    expect((await service.models()).active).toBe(added.id)

    const source = join(userData, "my local model.gguf")
    await writeFile(source, Buffer.from("local speech model"))
    const local = await service.importLocal(source)
    expect(local).toMatchObject({ custom: true, local: true, downloaded: true })
    await service.setActive(local.id)
    expect((await service.models()).active).toBe(local.id)

    const reloaded = createDictationService()
    const persisted = await reloaded.models()
    expect(persisted.active).toBe(local.id)
    expect(persisted.models).toContainEqual(
      expect.objectContaining({ id: added.id, name: "My Model", downloaded: true }),
    )
    expect(persisted.models).toContainEqual(expect.objectContaining({ id: local.id, downloaded: true }))

    await expect(reloaded.setActive("no-such-model")).rejects.toThrow("Unknown dictation model")
    await reloaded.remove(added.id)
    expect((await reloaded.models()).models.some((model) => model.id === added.id)).toBe(false)
    expect(existsSync(join(folder, "custom-q8.gguf"))).toBe(false)

    await reloaded.remove(local.id)
    const emptied = await reloaded.models()
    expect(emptied.models.some((model) => model.custom)).toBe(false)
    expect(emptied.active).toBeUndefined()
    expect(existsSync(join(folder, "my-local-model.gguf"))).toBe(false)
  } finally {
    delete process.env.TENON_TEST_USERDATA
    await rm(userData, { recursive: true, force: true })
  }
})

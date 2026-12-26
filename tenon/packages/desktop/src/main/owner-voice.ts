import { app, net, safeStorage } from "electron"
import { existsSync } from "node:fs"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { downloadModel } from "./dictation-download"
import { decryptSecret, encryptSecret } from "./secret-storage"
import { averagePrint, parsePrint, sameVoice, VOICE_MODEL } from "./voice-print"

export function createOwnerVoice() {
  const folder = join(app.getPath("userData"), "wake")
  const model = join(folder, `voice-${VOICE_MODEL.sha256.slice(0, 12)}.onnx`)
  const file = join(folder, "voice.enc")
  let print: number[] | undefined
  let samples: number[][] = []

  const loaded = readFile(file, "utf8")
    .then((saved) => decryptSecret(safeStorage, saved))
    .then((text) => {
      print = parsePrint(JSON.parse(text))
    })
    .catch(() => undefined)

  return {
    model,
    loaded,
    size: VOICE_MODEL.size,
    current: () => (print && existsSync(model) ? { model, print } : undefined),
    async prepare(signal: AbortSignal, onProgress: (received: number) => void) {
      samples = []
      if (existsSync(model)) return
      await downloadModel({
        model: VOICE_MODEL,
        target: model,
        fetch: (url, init) => net.fetch(url, init),
        signal,
        onProgress,
      })
    },
    async add(sample: number[], needed: number): Promise<{ learnt: number; error?: "different" | "not_saved" }> {
      if (!sameVoice(samples, sample)) return { learnt: samples.length, error: "different" }
      samples = [...samples, sample]
      if (samples.length < needed) return { learnt: samples.length }
      const learnt = averagePrint(samples)
      try {
        if (!(await safeStorage.isAsyncEncryptionAvailable())) throw new Error("no encryption")
        await mkdir(folder, { recursive: true })
        await writeFile(file, await encryptSecret(safeStorage, JSON.stringify(learnt)))
      } catch {
        samples = samples.slice(0, -1)
        return { learnt: samples.length, error: "not_saved" }
      }
      print = learnt
      samples = []
      return { learnt: needed }
    },
    async forget() {
      print = undefined
      samples = []
      await rm(file, { force: true })
    },
  }
}

export type OwnerVoice = ReturnType<typeof createOwnerVoice>

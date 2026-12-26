import { app, net } from "electron"
import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, readdir, rename, rm } from "node:fs/promises"
import { release } from "node:os"
import { basename, join } from "node:path"
import { promisify } from "node:util"
import type { SpeechStatus } from "@tenon/app"
import { DictationDownloadError, downloadModel } from "./dictation-download"
import { write as writeLog } from "./logging"
import { createSpeechEngine } from "./speech"
import { speechAssets, speechUnsupported } from "./speech-assets"

const run = promisify(execFile)

export function createSpeechService() {
  const root = join(app.getPath("userData"), "speech")
  const reason = speechUnsupported({ platform: process.platform, arch: process.arch, release: release() })
  const assets = reason ? undefined : speechAssets(process.platform, process.arch)
  const listeners = new Set<(status: SpeechStatus) => void>()
  let task: { controller: AbortController; done: Promise<void> } | undefined
  let received = 0
  let error: string | undefined

  const folder = join(root, assets?.version ?? "none")
  const engineFolder = join(folder, "engine")
  const command = join(engineFolder, process.platform === "win32" ? "ptts.exe" : "ptts")
  const modelFolder = join(folder, "model")
  const audio = join(root, "audio")
  const total = assets ? assets.engine.size + assets.files.reduce((sum, file) => sum + file.size, 0) : 0
  const ready = () =>
    !!assets && existsSync(command) && assets.files.every((file) => existsSync(join(modelFolder, file.name)))
  const engine = createSpeechEngine({
    command,
    model: modelFolder,
    voice: join(modelFolder, "juniper.safetensors"),
    folder: audio,
  })
  void rm(audio, { recursive: true, force: true }).catch(() => undefined)
  app.once("will-quit", () => {
    task?.controller.abort()
    engine.stop()
  })

  const status = (): SpeechStatus => ({
    supported: !reason,
    ...(reason ? { reason } : {}),
    ready: ready(),
    downloading: !!task,
    received,
    total,
    ...(error ? { error } : {}),
  })
  const changed = () => listeners.forEach((listener) => listener(status()))

  const unpack = async (archive: string) => {
    const temp = join(folder, `unpack-${randomUUID()}`)
    await mkdir(temp, { recursive: true })
    try {
      const tar =
        process.platform === "win32"
          ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe")
          : "/usr/bin/tar"
      await run(tar, ["-xf", archive, "-C", temp], { windowsHide: true, timeout: 60_000 })
      const inner = (await readdir(temp, { withFileTypes: true })).find((entry) => entry.isDirectory())
      if (!inner || !existsSync(join(temp, inner.name, basename(command)))) throw new Error("speech_engine_missing")
      await rm(engineFolder, { recursive: true, force: true, maxRetries: 3 })
      await rename(join(temp, inner.name), engineFolder)
    } finally {
      await rm(temp, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined)
    }
  }

  const fetchAll = async (signal: AbortSignal) => {
    if (!assets) return
    let done = 0
    const fetchFile = async (file: (typeof assets.files)[number], target: string) => {
      if (!existsSync(target))
        await downloadModel({
          model: file,
          target,
          fetch: (url, init) => net.fetch(url, init),
          signal,
          onProgress: (count) => {
            received = done + count
            changed()
          },
        })
      done += file.size
      received = done
      changed()
    }
    if (!existsSync(command)) {
      const archive = join(folder, assets.engine.name)
      await fetchFile(assets.engine, archive)
      await unpack(archive)
      await rm(archive, { force: true })
    } else done += assets.engine.size
    for (const file of assets.files) await fetchFile(file, join(modelFolder, file.name))
  }

  return {
    status,
    onStatus(listener: (status: SpeechStatus) => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async prepare() {
      if (!assets || ready()) return status()
      if (!task) {
        const controller = new AbortController()
        error = undefined
        received = 0
        const done = fetchAll(controller.signal)
          .catch((failure: unknown) => {
            if (controller.signal.aborted) return
            error = failure instanceof DictationDownloadError ? failure.code : "failed"
            writeLog("speech", "voice download failed", { code: error }, "warn")
          })
          .finally(() => {
            task = undefined
            changed()
          })
        task = { controller, done }
        changed()
      }
      await task.done
      return status()
    },
    async say(text: unknown): Promise<{ audio?: Uint8Array; error?: string }> {
      if (typeof text !== "string" || !text.trim()) return { error: "bad_request" }
      if (!ready()) return { error: "not_ready" }
      return engine.say(text.trim()).then(
        (audio) => ({ audio }),
        (failure: unknown) => {
          const code = failure instanceof Error && failure.message === "speech_stopped" ? "stopped" : "engine_failed"
          if (code !== "stopped") writeLog("speech", "speech failed", { code }, "warn")
          return { error: code }
        },
      )
    },
    stop: () => engine.stop(),
  }
}

export type SpeechService = ReturnType<typeof createSpeechService>

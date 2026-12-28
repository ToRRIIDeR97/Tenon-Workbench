import { app, net, type WebContents } from "electron"
import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, rename, rm } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"
import type { WakeStatus } from "@tenon/app"
import { DictationDownloadError, downloadModel } from "./dictation-download"
import type { DictationService } from "./dictation-service"
import type { OwnerVoice } from "./owner-voice"
import { PHRASES_NEEDED } from "./voice-print"
import { write as writeLog } from "./logging"
import { createWake } from "./wake"
import { WAKE_ARCHIVE, WAKE_FILES, wakeSupported } from "./wake-assets"

const run = promisify(execFile)
const TEACHING_LIMIT_MS = 90_000

export function createWakeService(input: {
  dictation: DictationService
  voice: OwnerVoice
  microphoneTaken: () => Promise<boolean>
  locked: () => boolean
  away: () => boolean
}) {
  const supported = wakeSupported(process.platform, process.arch)
  const root = join(app.getPath("userData"), "wake")
  const folder = join(root, WAKE_ARCHIVE.sha256.slice(0, 12))
  const senders = new Map<number, WebContents>()
  let owner: WebContents | undefined
  let language: unknown
  let on = false
  let received = 0
  let download: { controller: AbortController; done: Promise<void> } | undefined
  let downloadError: string | undefined
  let teaching: { controller: AbortController; timer?: ReturnType<typeof setTimeout> } | undefined
  let voiceReceived: number | undefined

  const ready = () => WAKE_FILES.every((file) => existsSync(join(folder, file.name)))
  const wake = createWake({
    start: () => input.dictation.wake.start({ folder, language }),
    stop: input.dictation.wake.stop,
    waiting: input.dictation.wake.waiting,
    busy: input.dictation.busy,
    microphoneTaken: input.microphoneTaken,
    locked: () => !!teaching || input.locked(),
    away: input.away,
    onState: (state, error) => {
      writeLog("wake", "wake word state", { state, ...(error ? { error } : {}) })
      changed()
    },
  })
  const status = (): WakeStatus => {
    const current = wake.state()
    const error = downloadError ?? current.error
    return {
      supported,
      ready: ready(),
      downloading: !!download,
      received,
      total: WAKE_ARCHIVE.size,
      state: current.state,
      voice: {
        learnt: !!input.voice.current(),
        teaching: !!teaching,
        needed: PHRASES_NEEDED,
        total: input.voice.size,
        ...(voiceReceived === undefined ? {} : { received: voiceReceived }),
      },
      ...(error ? { error } : {}),
    }
  }
  const changed = () => {
    const current = status()
    senders.forEach((sender) => sender.send("wake-status", current))
  }

  input.dictation.wake.onEnd((code) => wake.ended(code))
  input.dictation.wake.onHeard((heard) => {
    const target = owner
    if (!target || target.isDestroyed()) return input.dictation.cancel()
    const send = (channel: string, ...values: unknown[]) => !target.isDestroyed() && target.send(channel, ...values)
    input.dictation.wake.takeOver({
      onLevel: (rms, other) => send("dictation-level", rms, other),
      onLimit: () => send("dictation-limit"),
      onPartial: (text) => send("dictation-partial", text),
      onBands: (values) => send("dictation-bands", values),
    })
    send("wake-heard", heard)
  })
  input.dictation.onIdle(() => wake.released())
  input.dictation.onDevice((change) => {
    if (change.state === "back") wake.found()
  })
  app.once("will-quit", () => {
    download?.controller.abort()
    void wake.set(false)
  })

  const fetchModel = async (signal: AbortSignal) => {
    const temp = join(root, `unpack-${randomUUID()}`)
    const archive = join(root, WAKE_ARCHIVE.name)
    await downloadModel({
      model: WAKE_ARCHIVE,
      target: archive,
      fetch: (url, init) => net.fetch(url, init),
      signal,
      onProgress: (count) => {
        received = count
        changed()
      },
    })
    try {
      await mkdir(temp, { recursive: true })
      await mkdir(folder, { recursive: true })
      const tar = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe")
      await run(tar, ["-xf", archive, "-C", temp, ...WAKE_FILES.map((file) => file.from)], {
        windowsHide: true,
        timeout: 60_000,
      })
      for (const file of WAKE_FILES) await rename(join(temp, file.from), join(folder, file.name))
    } finally {
      await rm(temp, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined)
      await rm(archive, { force: true }).catch(() => undefined)
    }
  }

  const prepare = async () => {
    if (ready()) return
    if (!download) {
      const controller = new AbortController()
      received = 0
      downloadError = undefined
      const done = fetchModel(controller.signal)
        .catch((failure: unknown) => {
          if (controller.signal.aborted) return
          downloadError = failure instanceof DictationDownloadError ? failure.code : "failed"
          writeLog("wake", "wake word download failed", { code: downloadError }, "warn")
        })
        .finally(() => {
          download = undefined
          changed()
        })
      download = { controller, done }
      changed()
    }
    await download.done
  }

  const keepTeaching = () => {
    if (!teaching) return
    clearTimeout(teaching.timer)
    teaching.timer = setTimeout(stopTeaching, TEACHING_LIMIT_MS)
    teaching.timer.unref?.()
  }
  const stopTeaching = () => {
    if (!teaching) return
    clearTimeout(teaching.timer)
    teaching.controller.abort()
    teaching = undefined
    voiceReceived = undefined
    changed()
    void wake.check()
  }

  void input.voice.loaded.then(() => {
    if (!input.voice.current()) return
    input.dictation.voiceChanged()
    input.dictation.wake.stop()
    changed()
    void wake.check()
  })

  return {
    async teach(sender: WebContents): Promise<{ error?: string }> {
      if (!supported) return { error: "unsupported" }
      stopTeaching()
      const mine = { controller: new AbortController() }
      teaching = mine
      sender.once("destroyed", stopTeaching)
      changed()
      await wake.check()
      try {
        await input.voice.prepare(mine.controller.signal, (received) => {
          voiceReceived = received
          changed()
        })
      } catch (failure) {
        const code = failure instanceof DictationDownloadError ? failure.code : "failed"
        if (teaching === mine) stopTeaching()
        return { error: code }
      }
      if (teaching !== mine) return { error: "cancelled" }
      voiceReceived = undefined
      keepTeaching()
      changed()
      return {}
    },
    async phrase(): Promise<{ learnt: number; error?: string }> {
      const mine = teaching
      if (!mine) return { learnt: 0, error: "cancelled" }
      keepTeaching()
      const heard = await input.dictation.learn(input.voice.model)
      if (teaching !== mine) return { learnt: 0, error: "cancelled" }
      if (!heard.print) return { learnt: 0, error: heard.error ?? "failed" }
      const added = await input.voice.add(heard.print, PHRASES_NEEDED)
      writeLog("wake", "voice phrase", { learnt: added.learnt, ...(added.error ? { error: added.error } : {}) })
      if (added.learnt < PHRASES_NEEDED) return added
      input.dictation.voiceChanged()
      stopTeaching()
      return added
    },
    stopTeaching,
    async forget() {
      stopTeaching()
      await input.voice.forget()
      input.dictation.voiceChanged()
      input.dictation.wake.stop()
      changed()
      void wake.check()
    },
    subscribe(sender: WebContents) {
      if (!senders.has(sender.id)) {
        senders.set(sender.id, sender)
        sender.once("destroyed", () => {
          senders.delete(sender.id)
          if (owner !== sender) return
          owner = undefined
          on = false
          void wake.set(false)
        })
      }
      return status()
    },
    async set(sender: WebContents, options: unknown): Promise<WakeStatus> {
      const value = (options ?? {}) as { on?: unknown; language?: unknown }
      if (!supported) return status()
      if (value.on !== true) {
        if (owner && owner !== sender && !owner.isDestroyed()) return status()
        owner = undefined
        on = false
        download?.controller.abort()
        await wake.set(false)
        return status()
      }
      owner = sender
      on = true
      if (language !== value.language) input.dictation.wake.stop()
      language = value.language
      await prepare()
      if (on && ready()) await wake.set(true)
      return status()
    },
  }
}

export type WakeService = ReturnType<typeof createWakeService>

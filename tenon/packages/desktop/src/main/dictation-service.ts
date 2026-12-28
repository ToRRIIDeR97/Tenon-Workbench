import { tmpdir } from "node:os"
import { wavBytes } from "./wav"
import { existsSync } from "node:fs"
import { mkdir, readFile, rm, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { app, net, shell, systemPreferences } from "electron"
import {
  createDictation,
  dictationPermissionHelp,
  DictationError,
  type DictationDevice,
  type DictationDeviceChange,
  type MicrophoneAccess,
  type OwnerPrint,
  type WakeHeard,
} from "./dictation"
import { downloadModel, DictationDownloadError, type DictationDownloadCode } from "./dictation-download"
import { DICTATION_MODELS, dictationEngineFile, type DictationModel, type DictationModelID } from "./dictation-models"
import {
  buildCustomHfModel,
  importLocalModel,
  loadCustomModels,
  lookupHfModel,
  persistCustomModels,
  type AddCustomHfInput,
  type CustomDictationModel,
  type HfLookup,
} from "./dictation-custom-models"
import { write as writeLog } from "./logging"

export type DictationFailure = { code: string; help?: { key: string; url: string } }
export type DictationModelEntry = {
  id: DictationModelID
  name: string
  size: number
  downloaded: boolean
  custom?: boolean
  local?: boolean
  source?: "huggingface" | "local"
  repository?: string
}
export type DictationModelState = {
  folder: string
  active?: DictationModelID
  models: DictationModelEntry[]
}
export type DictationDownloadProgress = { id: DictationModelID; received: number; total: number }
export type DictationDownloadResult = { error?: DictationDownloadCode }
export type DictationDeviceList = {
  devices: DictationDevice[]
  defaultName?: string
  selected?: string
  error?: DictationFailure
}
export type DictationTestResult = { name?: string; error?: DictationFailure }

export function createDictationService(input: { voice?: () => OwnerPrint | undefined } = {}) {
  const folder = join(app.getPath("userData"), "dictation", "models")
  const settingsFile = join(app.getPath("userData"), "dictation", "settings.json")
  const customFile = join(folder, "custom-models.json")
  const engine = engineCommand()
  let customModels: CustomDictationModel[] = []
  const downloads = new Map<DictationModelID, { task: Promise<DictationDownloadResult>; controller: AbortController }>()
  let active: DictationModelID | undefined
  let chosenDevice: string | undefined
  let levelTarget: ((rms: number, other: boolean) => void) | undefined
  let limitTarget: (() => void) | undefined
  let partialTarget: ((text: string) => void) | undefined
  let bandsTarget: ((values: number[]) => void) | undefined
  const errorListeners = new Set<(failure: DictationFailure) => void>()
  const deviceListeners = new Set<(change: DictationDeviceChange) => void>()

  const findModel = (id: string): DictationModel | CustomDictationModel | undefined =>
    DICTATION_MODELS.find((model) => model.id === id) ?? customModels.find((model) => model.id === id)
  const modelPath = (id: DictationModelID) => {
    const model = findModel(id)
    return join(folder, model?.file ?? `${id}.gguf`)
  }
  const entry = (model: DictationModel | CustomDictationModel): DictationModelEntry => ({
    id: model.id,
    name: model.name,
    size: model.size,
    downloaded: existsSync(join(folder, model.file)),
    ...("custom" in model && model.custom
      ? {
          custom: true,
          source: model.source,
          ...(model.source === "local" ? { local: true } : { repository: model.repository }),
        }
      : {}),
  })
  const activePath = () => (active && existsSync(modelPath(active)) ? modelPath(active) : undefined)
  const dictation = createDictation({
    command: engine,
    log: (message, meta) => writeLog("dictation", message, meta),
    model: activePath,
    voice: input.voice,
    device: () => chosenDevice,
  })
  dictation.onLevel((rms, other) => levelTarget?.(rms, other))
  dictation.onPartial((text) => partialTarget?.(text))
  dictation.onBands((values) => bandsTarget?.(values))
  dictation.onLimit(() => limitTarget?.())
  dictation.onError((error) => {
    const reported = failure(error)
    errorListeners.forEach((listener) => listener(reported))
  })
  dictation.onDevice((change) => deviceListeners.forEach((listener) => listener(change)))
  app.once("will-quit", () => dictation.dispose())

  const ready = (async () => {
    try {
      customModels = await loadCustomModels(customFile)
    } catch (error) {
      writeLog("dictation", "custom models file could not be read", {
        error: error instanceof Error ? error.message : String(error),
      })
      customModels = []
    }
    try {
      const text = await readFile(settingsFile, "utf8")
      const value: unknown = JSON.parse(text)
      const saved = value as { active?: unknown; device?: unknown }
      if (typeof saved.active === "string" && findModel(saved.active)) active = saved.active
      chosenDevice = dictationDeviceId(saved.device)
    } catch {
      // No saved settings yet.
    }
  })()

  const persistSettings = async () => {
    await mkdir(join(settingsFile, ".."), { recursive: true })
    await writeFile(settingsFile, JSON.stringify({ active, ...(chosenDevice ? { device: chosenDevice } : {}) }))
  }
  const replaceCustomModels = async (next: CustomDictationModel[]) => {
    await persistCustomModels(customFile, next)
    customModels = next
  }

  const failure = (error: unknown): DictationFailure => {
    const code = error instanceof DictationError ? error.code : "engine_unavailable"
    if (code !== "permission_denied") return { code }
    return { code, help: dictationPermissionHelp(process.platform, "denied") }
  }

  const service = {
    async warm() {
      await ready
      if (!existsSync(engine) || !activePath()) return
      await dictation.warm().catch((error: unknown) =>
        writeLog("dictation", "warm failed", {
          code: error instanceof DictationError ? error.code : "unknown",
        }),
      )
    },
    async transcribe(samples: Float32Array): Promise<{ text?: string; error?: DictationFailure }> {
      await ready
      if (!existsSync(engine)) return { error: { code: "engine_unavailable" } }
      if (!activePath()) return { error: { code: "no_model" } }
      const file = join(tmpdir(), `tenon-attachment-${process.pid}-${Date.now()}.wav`)
      await writeFile(file, wavBytes(samples, 16_000))
      return dictation
        .transcribeFile(file)
        .then(
          (text) => ({ text }),
          (error: unknown) => ({ error: failure(error) }),
        )
        .finally(() => void unlink(file).catch(() => undefined))
    },
    busy: () => dictation.status() !== "idle",
    onIdle: (listener: () => void) => dictation.onIdle(listener),
    onError(listener: (failure: DictationFailure) => void) {
      errorListeners.add(listener)
      return () => void errorListeners.delete(listener)
    },
    onDevice(listener: (change: DictationDeviceChange) => void) {
      deviceListeners.add(listener)
      return () => void deviceListeners.delete(listener)
    },
    async devices(): Promise<DictationDeviceList> {
      await ready
      const selected = chosenDevice
      if (!existsSync(engine)) return { devices: [], ...(selected ? { selected } : {}) }
      return dictation.devices().then(
        (list) => ({
          devices: list.devices,
          ...(list.defaultName ? { defaultName: list.defaultName } : {}),
          ...(selected ? { selected } : {}),
        }),
        (error: unknown) => ({
          devices: [],
          ...(selected ? { selected } : {}),
          error: failure(error),
        }),
      )
    },
    async setDevice(value: unknown) {
      await ready
      chosenDevice = dictationDeviceId(value)
      await persistSettings()
      return { ...(chosenDevice ? { selected: chosenDevice } : {}) }
    },
    async test(
      onLevel: (rms: number, other: boolean) => void,
      onBands: (values: number[]) => void,
    ): Promise<DictationTestResult> {
      await ready
      if (!existsSync(engine)) return { error: { code: "engine_unavailable" } }
      const access = await microphoneAccess()
      const help = dictationPermissionHelp(process.platform, access)
      if (help) return { error: { code: "permission_denied", help } }
      levelTarget = onLevel
      limitTarget = undefined
      partialTarget = undefined
      bandsTarget = onBands
      return dictation.test().then(
        ({ name }) => ({ ...(name ? { name } : {}) }),
        (error: unknown) => {
          levelTarget = undefined
          bandsTarget = undefined
          return { error: failure(error) }
        },
      )
    },
    stopTest() {
      levelTarget = undefined
      bandsTarget = undefined
      dictation.stopTest()
    },
    reset() {
      levelTarget = undefined
      limitTarget = undefined
      partialTarget = undefined
      bandsTarget = undefined
      dictation.reset()
      return {}
    },
    wake: {
      waiting: () => dictation.waiting(),
      onHeard: (listener: (heard: WakeHeard) => void) => dictation.onWake(listener),
      onEnd: (listener: (code: string) => void) => dictation.onWakeEnd(listener),
      stop: () => dictation.stopWaiting(),
      async start(options: { folder: string; language?: unknown }): Promise<{ error?: string }> {
        await ready
        if (!existsSync(engine)) return { error: "engine_unavailable" }
        if (!activePath()) return { error: "no_model" }
        if (dictationPermissionHelp(process.platform, await microphoneAccess())) return { error: "permission_denied" }
        return dictation
          .waitForName({ folder: options.folder, language: dictationLanguageCode(options.language) })
          .then(
            () => ({}),
            (error: unknown) => ({ error: failure(error).code }),
          )
      },
      takeOver(listeners: {
        onLevel: (rms: number, other: boolean) => void
        onLimit: () => void
        onPartial: (text: string) => void
        onBands: (values: number[]) => void
      }) {
        levelTarget = listeners.onLevel
        limitTarget = listeners.onLimit
        partialTarget = listeners.onPartial
        bandsTarget = listeners.onBands
      },
    },
    async start(
      onLevel: (rms: number, other: boolean) => void,
      onLimit: () => void,
      onPartial?: (text: string) => void,
      options: { language?: string; duck?: boolean; mine?: boolean; fed?: boolean } = {},
      onBands?: (values: number[]) => void,
    ): Promise<{ error?: DictationFailure }> {
      await ready
      if (!existsSync(engine)) return { error: { code: "engine_unavailable" } }
      if (!activePath()) return { error: { code: "no_model" } }
      const access = await microphoneAccess()
      const help = dictationPermissionHelp(process.platform, access)
      if (help) return { error: { code: "permission_denied", help } }
      if (dictation.status() === "transcribing") return { error: { code: "transcribing" } }
      if (dictation.status() !== "idle") return { error: { code: "already_recording" } }
      levelTarget = onLevel
      limitTarget = onLimit
      partialTarget = onPartial
      bandsTarget = onBands
      return dictation
        .start({
          language: dictationLanguageCode(options.language),
          duck: options.duck,
          mine: options.mine,
          fed: options.fed,
        })
        .then(
          () => ({}),
          (error: unknown) => ({ error: failure(error) }),
        )
    },
    async stop(): Promise<{ text?: string; error?: DictationFailure }> {
      levelTarget = undefined
      partialTarget = undefined
      bandsTarget = undefined
      return dictation.stop().then(
        (text) => ({ text }),
        (error: unknown) => ({ error: failure(error) }),
      )
    },
    feed: (samples: Int16Array) => dictation.feed(samples),
    voiceChanged: () => dictation.voiceChanged(),
    async learn(model: string): Promise<{ print?: number[]; error?: string }> {
      levelTarget = undefined
      partialTarget = undefined
      bandsTarget = undefined
      return dictation.learn(model).then(
        (print) => (print ? { print } : { error: "too_short" }),
        (error: unknown) => ({ error: failure(error).code }),
      )
    },
    cancel() {
      levelTarget = undefined
      partialTarget = undefined
      bandsTarget = undefined
      dictation.cancel()
    },
    async models(): Promise<DictationModelState> {
      await ready
      return {
        folder,
        active: active && findModel(active) ? active : undefined,
        models: [...DICTATION_MODELS.map(entry), ...customModels.map(entry)],
      }
    },
    async setActive(id: unknown) {
      if (typeof id !== "string") throw new Error("Unknown dictation model")
      await ready
      if (!findModel(id)) throw new Error("Unknown dictation model")
      active = id
      await persistSettings()
      await dictation.reload().catch((error: unknown) =>
        writeLog("dictation", "model reload failed", {
          code: error instanceof DictationError ? error.code : "unknown",
        }),
      )
      void service.warm()
    },
    async lookupHf(input: unknown): Promise<HfLookup> {
      return lookupHfModel(input, (url) => net.fetch(url))
    },
    async addCustom(input: unknown): Promise<DictationModelEntry> {
      await ready
      if (!input || typeof input !== "object") throw new Error("Invalid custom model")
      const model = buildCustomHfModel(
        input as AddCustomHfInput,
        new Set([...DICTATION_MODELS.map((entry) => entry.id), ...customModels.map((entry) => entry.id)]),
        new Set([...DICTATION_MODELS.map((entry) => entry.file), ...customModels.map((entry) => entry.file)]),
      )
      await replaceCustomModels([...customModels, model])
      return entry(model)
    },
    async importLocal(sourcePath: unknown, name?: unknown): Promise<DictationModelEntry> {
      await ready
      const model = await importLocalModel(
        folder,
        sourcePath,
        new Set([...DICTATION_MODELS.map((entry) => entry.id), ...customModels.map((entry) => entry.id)]),
        new Set([...DICTATION_MODELS.map((entry) => entry.file), ...customModels.map((entry) => entry.file)]),
        name,
      )
      await replaceCustomModels([...customModels, model])
      return entry(model)
    },
    async download(id: unknown, onProgress: (progress: DictationDownloadProgress) => void) {
      if (typeof id !== "string") throw new Error("Unknown dictation model")
      await ready
      const found = findModel(id)
      if (!found) throw new Error("Unknown dictation model")
      if ("source" in found && found.source === "local") return {} as DictationDownloadResult
      const model: DictationModel | Extract<CustomDictationModel, { source: "huggingface" }> = found
      const running = downloads.get(id)
      if (running) return running.task
      const controller = new AbortController()
      const task = downloadModel({
        model,
        target: modelPath(id),
        fetch: (url, init) => net.fetch(url, init),
        signal: controller.signal,
        onProgress: (received) => onProgress({ id, received, total: model.size }),
      })
        .finally(() => downloads.delete(id))
        .then(
          async (): Promise<DictationDownloadResult> => {
            if (!active || !existsSync(modelPath(active))) await service.setActive(id)
            return {}
          },
          (error: unknown) => {
            if (error instanceof DictationDownloadError) return { error: error.code }
            throw error
          },
        )
      downloads.set(id, { task, controller })
      return task
    },
    async cancelDownload(id: unknown) {
      if (typeof id !== "string") throw new Error("Unknown dictation model")
      await ready
      if (!findModel(id)) throw new Error("Unknown dictation model")
      downloads.get(id)?.controller.abort()
    },
    async remove(id: unknown) {
      if (typeof id !== "string") throw new Error("Unknown dictation model")
      await ready
      const found = findModel(id)
      if (!found) throw new Error("Unknown dictation model")
      downloads.get(id)?.controller.abort()
      const target = join(folder, found.file)
      if ("custom" in found && found.custom) {
        await replaceCustomModels(customModels.filter((model) => model.id !== id))
      }
      await rm(target, { force: true })
      if (active === id) {
        active = undefined
        await persistSettings().catch((error: unknown) =>
          writeLog("dictation", "dictation settings could not be saved", {
            error: error instanceof Error ? error.message : String(error),
          }),
        )
      }
    },
    openPermissionSettings() {
      const help = dictationPermissionHelp(process.platform, "denied")
      if (help) void shell.openExternal(help.url)
    },
  }
  return service
}

export type DictationService = ReturnType<typeof createDictationService>

async function microphoneAccess(): Promise<MicrophoneAccess> {
  if (process.platform !== "darwin" && process.platform !== "win32") return "granted"
  const status = systemPreferences.getMediaAccessStatus("microphone")
  if (process.platform === "darwin" && status === "not-determined")
    return (await systemPreferences.askForMediaAccess("microphone")) ? "granted" : "denied"
  return status
}

function engineCommand() {
  const override = process.env.TENON_DICTATION_ENGINE
  if (override) return override
  const file = dictationEngineFile(process.platform)
  if (app.isPackaged) return join(process.resourcesPath, "dictation", file)
  return join(app.getAppPath(), "..", "dictation", "target", "release", file)
}

export function dictationDeviceId(value: unknown) {
  if (typeof value !== "string") return undefined
  const id = value.trim()
  if (!id || id.length > 512) return undefined
  return id
}

export function dictationLanguageCode(value: unknown) {
  if (typeof value !== "string") return undefined
  const code = value.trim().toLowerCase()
  return /^[a-z]{2,3}$/.test(code) ? code : undefined
}

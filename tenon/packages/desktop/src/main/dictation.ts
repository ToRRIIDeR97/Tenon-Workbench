import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { createInterface } from "node:readline"
import { parsePrint } from "./voice-print"

export type DictationStatus = "idle" | "starting" | "recording" | "transcribing" | "testing"
export type DictationErrorCode =
  | "engine_exited"
  | "engine_unavailable"
  | "not_recording"
  | "already_recording"
  | "no_model"
  | "permission_denied"
  | "microphone_lost"
  | (string & {})

export type DictationDevice = { id: string; name: string; isDefault: boolean }
export type DictationDeviceChange = { state: "lost" | "back"; name?: string }

export class DictationError extends Error {
  constructor(
    readonly code: DictationErrorCode,
    message: string,
  ) {
    super(message)
    this.name = "DictationError"
  }
}

type EngineEvent =
  | { type: "ready" }
  | { type: "level"; rms: number; other?: unknown }
  | { type: "bands"; values: unknown }
  | { type: "partial"; text: string }
  | { type: "not_the_name" }
  | { type: "not_the_owner" }
  | { type: "learnt"; id: string; print?: unknown }
  | { type: "woke"; quiet_ms?: unknown; more?: unknown; voice?: unknown; ducked?: unknown }
  | { type: "final"; id: string; text: string }
  | { type: "devices"; id?: string; devices?: unknown; default?: unknown }
  | { type: "test"; id?: string; name?: unknown }
  | { type: "test_stopped"; id?: string }
  | { type: "device"; state?: unknown; name?: unknown }
  | { type: "error"; id?: string; code: string; message: string }

export function dictationBands(event: unknown) {
  if (typeof event !== "object" || event === null) return undefined
  const record = event as { type?: unknown; values?: unknown }
  if (record.type !== "bands" || !Array.isArray(record.values) || record.values.length > 64) return undefined
  if (!record.values.every((value) => typeof value === "number" && Number.isFinite(value))) return undefined
  return (record.values as number[]).map((value) => Math.min(1, Math.max(0, value)))
}

type Engine = {
  child: ChildProcessWithoutNullStreams
  ready: Promise<void>
  exited: boolean
}

export type WakeHeard = { quietMs: number; more: boolean; voice?: number; ducked?: boolean }

type Pending = { resolve: (text: string) => void; reject: (error: DictationError) => void }
type Reply = { resolve: (event: EngineEvent) => void; reject: (error: DictationError) => void }

const READY_TIMEOUT = 20_000
const LOAD_TIMEOUT = 60_000
const DEVICES_TIMEOUT = 10_000
const TEST_TIMEOUT = 20_000
const MAX_RESTARTS = 5
const RESTART_WINDOW = 10 * 60_000
const MAX_RECORDING = 30 * 60_000
const TRANSCRIBE_TIMEOUT = 2 * 60_000
const TRANSCRIBE_TIMEOUT_FACTOR = 10

export type OwnerPrint = { model: string; print: number[] }

export function createDictation(input: {
  command: string
  args?: string[]
  log: (message: string, meta?: Record<string, unknown>) => void
  model?: () => string | undefined
  voice?: () => OwnerPrint | undefined
  device?: () => string | undefined
  loadTimeout?: number
  transcribeTimeout?: number
  maxRecording?: number
  idleTimeout?: number
}) {
  const levels = new Set<(rms: number, other: boolean) => void>()
  const learning = new Map<string, (print: number[] | undefined) => void>()
  const partials = new Set<(text: string) => void>()
  const bandListeners = new Set<(values: number[]) => void>()
  const limits = new Set<() => void>()
  const failures = new Set<(error: DictationError) => void>()
  const wakes = new Set<(heard: WakeHeard) => void>()
  const idles = new Set<() => void>()
  const wakeEnds = new Set<(code: DictationErrorCode) => void>()
  const deviceListeners = new Set<(change: DictationDeviceChange) => void>()
  const replies = new Map<string, Reply>()
  const pending = new Map<string, Pending>()
  let engine: Engine | undefined
  let status: DictationStatus = "idle"
  let startID: string | undefined
  let waiting = false
  let recordingError: DictationError | undefined
  let recoveredText: string | undefined
  let deviceChange: DictationDeviceChange | undefined
  let nextID = 0
  let crashes: number[] = []
  let readyWaiter: { resolve: () => void; reject: (error: DictationError) => void } | undefined
  let recordingStarted = 0
  let sound = { loudest: 0, levels: 0, other: 0 }
  let limitTimer: ReturnType<typeof setTimeout> | undefined
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  let limited: Promise<string> | undefined
  let opening: Promise<Engine> | undefined

  const id = () => String(++nextID)
  const armIdle = () => {
    clearTimeout(idleTimer)
    if (status === "idle" && !waiting) idles.forEach((listener) => listener())
    if (!engine || status !== "idle" || waiting || input.idleTimeout === undefined) return
    idleTimer = setTimeout(() => {
      if (engine && status === "idle") discard(engine, false)
    }, input.idleTimeout)
    idleTimer.unref?.()
  }
  const send = (current: Engine, request: Record<string, unknown>) => {
    if (current.exited || !current.child.stdin.writable) return
    current.child.stdin.write(JSON.stringify(request) + "\n")
  }

  const endWaiting = (code: DictationErrorCode) => {
    if (!waiting) return
    waiting = false
    wakeEnds.forEach((listener) => listener(code))
  }

  const loudness = () => ({
    seconds: Math.round((Date.now() - recordingStarted) / 1_000),
    loudest: sound.loudest,
    otherVoicePercent: Math.round((100 * sound.other) / Math.max(1, sound.levels)),
  })

  const beginRecording = (current: Engine) => {
    status = "recording"
    sound = { loudest: 0, levels: 0, other: 0 }
    recordingStarted = Date.now()
    limitTimer = setTimeout(() => {
      if (status !== "recording" || recordingError) return
      const transcript = transcribe(current)
      transcript.catch(() => undefined)
      limited = transcript
      limits.forEach((listener) => listener())
    }, input.maxRecording ?? MAX_RECORDING)
    limitTimer.unref?.()
  }

  const fail = (error: DictationError) => {
    if (error.code === "microphone_lost" && status === "recording") {
      status = "idle"
      recordingError = undefined
      recoveredText = recoveredText ?? ""
      clearTimeout(limitTimer)
      failures.forEach((listener) => listener(error))
      armIdle()
      return
    }
    if (status === "recording" || status === "starting") recordingError = error
    failures.forEach((listener) => listener(error))
  }

  const ask = (current: Engine, payload: Record<string, unknown>, timeoutMs: number) => {
    const request = String(payload.id)
    return new Promise<EngineEvent>((resolve, reject) => {
      const timer = setTimeout(() => {
        replies.delete(request)
        reject(new DictationError("engine_unavailable", "The dictation engine did not answer"))
      }, timeoutMs)
      timer.unref?.()
      replies.set(request, {
        resolve: (event) => {
          clearTimeout(timer)
          resolve(event)
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        },
      })
      send(current, payload)
    })
  }

  const onEvent = (event: EngineEvent) => {
    if (event.type === "ready") {
      readyWaiter?.resolve()
      readyWaiter = undefined
      return
    }
    if (event.type === "device") {
      if (event.state !== "lost" && event.state !== "back") return
      deviceChange = { state: event.state, ...(typeof event.name === "string" ? { name: event.name } : {}) }
      input.log(event.state === "lost" ? "microphone lost" : "microphone back", {
        ...(deviceChange.name ? { name: deviceChange.name } : {}),
      })
      deviceListeners.forEach((listener) => listener(deviceChange!))
      return
    }
    if (event.type === "devices" || event.type === "test") {
      const reply = event.id ? replies.get(event.id) : undefined
      if (!reply) return
      replies.delete(event.id!)
      reply.resolve(event)
      return
    }
    if (event.type === "test_stopped") return
    if (event.type === "level") {
      if (typeof event.rms !== "number") return
      const other = event.other === true
      if (status === "testing") return levels.forEach((listener) => listener(event.rms, other))
      if (status !== "recording") return
      sound = {
        loudest: Math.max(sound.loudest, event.rms),
        levels: sound.levels + 1,
        other: sound.other + (other ? 1 : 0),
      }
      levels.forEach((listener) => listener(event.rms, other))
      return
    }
    if (event.type === "bands") {
      const values = dictationBands(event)
      if ((status === "recording" || status === "testing") && values)
        bandListeners.forEach((listener) => listener(values))
      return
    }
    if (event.type === "partial") {
      if (status === "recording" && typeof event.text === "string") partials.forEach((listener) => listener(event.text))
      return
    }
    if (event.type === "not_the_name") return input.log("wake word not confirmed")
    if (event.type === "not_the_owner") return input.log("wake word from another voice")
    if (event.type === "learnt") {
      pending.delete(event.id)
      learning.get(event.id)?.(parsePrint(event.print))
      learning.delete(event.id)
      return
    }
    if (event.type === "woke") {
      input.log("wake word heard", { voice: typeof event.voice === "number" ? Number(event.voice.toFixed(4)) : 0 })
      if (!waiting || !engine) return
      waiting = false
      recordingError = undefined
      limited = undefined
      beginRecording(engine)
      const quietMs = typeof event.quiet_ms === "number" ? Math.max(0, event.quiet_ms) : 0
      wakes.forEach((listener) =>
        listener({
          quietMs,
          more: event.more === true,
          voice: typeof event.voice === "number" ? event.voice : 0,
          ducked: event.ducked === true,
        }),
      )
      return
    }
    if (event.type === "final") {
      const waiter = pending.get(event.id)
      const text = typeof event.text === "string" ? event.text : ""
      if (waiter) {
        pending.delete(event.id)
        input.log("dictation written", {
          characters: text.length,
          ...loudness(),
        })
        waiter.resolve(text)
        return
      }
      if (event.id && event.id === startID) {
        recoveredText = text
        status = "idle"
        clearTimeout(limitTimer)
        input.log("dictation stopped when the microphone was lost", {
          characters: text.length,
          ...loudness(),
        })
        failures.forEach((listener) =>
          listener(new DictationError("microphone_lost", "The microphone was disconnected")),
        )
        armIdle()
        return
      }
      input.log("dictation written", {
        characters: text.length,
        ...loudness(),
      })
      return
    }
    if (event.type !== "error") return
    const error = new DictationError(event.code, event.message)
    const reply = event.id ? replies.get(event.id) : undefined
    if (reply) {
      replies.delete(event.id!)
      if (status === "testing") {
        status = "idle"
        armIdle()
      }
      return reply.reject(error)
    }
    const waiter = event.id ? pending.get(event.id) : undefined
    if (waiter) {
      pending.delete(event.id!)
      return waiter.reject(error)
    }
    input.log("dictation engine error", { code: event.code })
    if (waiting) return endWaiting(event.code)
    if (event.id && event.id === startID && status === "recording") {
      recordingError = error
      status = "idle"
      clearTimeout(limitTimer)
      armIdle()
      return failures.forEach((listener) => listener(error))
    }
    fail(error)
  }

  const spawnEngine = () => {
    const child = spawn(input.command, input.args ?? [], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true })
    const current: Engine = { child, exited: false, ready: Promise.resolve() }
    current.ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new DictationError("engine_unavailable", "The dictation engine did not start")),
        READY_TIMEOUT,
      )
      readyWaiter = {
        resolve: () => {
          clearTimeout(timer)
          resolve()
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        },
      }
    })
    createInterface({ input: child.stdout }).on("line", (line) => {
      const event = parseEvent(line)
      if (event) onEvent(event)
    })
    child.stderr.resume()
    child.stdin.on("error", () => {})
    child.on("error", (error) => {
      input.log("dictation engine failed to start", { error: error.message })
      onExit(current, null)
    })
    child.on("exit", (code) => onExit(current, code))
    return current
  }

  const onExit = (current: Engine, code: number | null) => {
    if (current.exited) return
    current.exited = true
    if (engine === current) engine = undefined
    clearTimeout(limitTimer)
    endWaiting("engine_exited")
    const error = new DictationError("engine_exited", "The dictation engine stopped")
    input.log("dictation engine exited", { code })
    readyWaiter?.reject(error)
    readyWaiter = undefined
    replies.forEach((waiter) => waiter.reject(error))
    replies.clear()
    pending.forEach((waiter) => waiter.reject(error))
    pending.clear()
    if (status === "recording" || status === "starting") {
      crashes = [...crashes.filter((at) => Date.now() - at < RESTART_WINDOW), Date.now()]
      fail(error)
    }
    status = "idle"
  }

  const openEngine = async () => {
    if (crashes.filter((at) => Date.now() - at < RESTART_WINDOW).length >= MAX_RESTARTS)
      throw new DictationError("engine_unavailable", "The dictation engine keeps stopping")
    const current = spawnEngine()
    engine = current
    try {
      await current.ready
      const model = input.model?.()
      if (model) await load(current, model)
      sendVoice(current)
    } catch (error) {
      discard(current, error instanceof DictationError && error.code === "engine_unavailable")
      throw error
    }
    return current
  }

  const sendVoice = (current: Engine) => {
    const owner = input.voice?.()
    send(current, { id: id(), type: "voice", ...(owner ?? {}) })
  }

  const ensureEngine = async () => {
    if (opening) return opening
    if (engine && !engine.exited) return engine
    opening = openEngine().finally(() => {
      opening = undefined
    })
    return opening
  }

  const discard = (current: Engine, crash = true) => {
    if (current.exited) return
    current.exited = true
    if (engine === current) engine = undefined
    readyWaiter = undefined
    if (crash) crashes = [...crashes.filter((at) => Date.now() - at < RESTART_WINDOW), Date.now()]
    endWaiting("engine_exited")
    input.log(crash ? "dictation engine timed out" : "dictation engine stopped")
    current.child.kill()
  }

  const abandon = (current: Engine, error: DictationError, crash: boolean) => {
    discard(current, crash)
    replies.forEach((waiter) => waiter.reject(error))
    replies.clear()
    pending.forEach((waiter) => waiter.reject(error))
    pending.clear()
    status = "idle"
  }

  const transcribe = (current: Engine) => {
    clearTimeout(limitTimer)
    status = "transcribing"
    const request = id()
    const timer = setTimeout(
      () => abandon(current, new DictationError("transcribe_timeout", "The transcription took too long"), true),
      (input.transcribeTimeout ?? TRANSCRIBE_TIMEOUT) + (Date.now() - recordingStarted) * TRANSCRIBE_TIMEOUT_FACTOR,
    )
    return new Promise<string>((resolve, reject) => {
      pending.set(request, { resolve, reject })
      send(current, { id: request, type: "stop" })
    }).finally(() => {
      clearTimeout(timer)
      if (status === "transcribing") status = "idle"
      armIdle()
    })
  }

  const transcribeFile = async (path: string, language?: string) => {
    if (status !== "idle")
      throw new DictationError(status === "transcribing" ? "transcribing" : "already_recording", "Dictation is busy")
    const current = await ensureEngine()
    status = "transcribing"
    const request = id()
    const timer = setTimeout(
      () => abandon(current, new DictationError("transcribe_timeout", "The transcription took too long"), true),
      5 * 60_000,
    )
    return new Promise<string>((resolve, reject) => {
      pending.set(request, { resolve, reject })
      send(current, { id: request, type: "transcribe_file", path, ...(language ? { language } : {}) })
    }).finally(() => {
      clearTimeout(timer)
      if (status === "transcribing") status = "idle"
      armIdle()
    })
  }

  const load = (current: Engine, model: string) =>
    new Promise<void>((resolve, reject) => {
      const request = id()
      const timer = setTimeout(
        () => settle(new DictationError("engine_unavailable", "The dictation model did not load")),
        input.loadTimeout ?? LOAD_TIMEOUT,
      )
      const settle = (error?: DictationError) => {
        clearTimeout(timer)
        pending.delete(request)
        readyWaiter = undefined
        if (error) return reject(error)
        resolve()
      }
      readyWaiter = { resolve: () => settle(), reject: settle }
      pending.set(request, { resolve: () => settle(), reject: settle })
      send(current, { id: request, type: "load", model })
    })

  return {
    async start(options: { language?: string; duck?: boolean; mine?: boolean; fed?: boolean } = {}) {
      if (status !== "idle") throw new DictationError("already_recording", "Dictation is already running")
      status = "starting"
      recordingError = undefined
      recoveredText = undefined
      limited = undefined
      clearTimeout(idleTimer)
      const current = await ensureEngine().catch((error: unknown) => {
        status = "idle"
        armIdle()
        throw error
      })
      if (waiting) {
        waiting = false
        send(current, { id: id(), type: "cancel" })
      }
      startID = id()
      beginRecording(current)
      const device = input.device?.()
      send(current, {
        id: startID,
        type: "start",
        ...(options.language ? { language: options.language } : {}),
        ...(options.duck ? { duck: true } : {}),
        ...(options.mine ? { mine: true } : {}),
        ...(device ? { device } : {}),
        ...(options.fed ? { fed: true } : {}),
      })
    },
    feed(samples: Int16Array) {
      if (status === "recording" && engine) send(engine, { type: "audio", samples: Array.from(samples) })
    },
    async waitForName(options: { folder: string; language?: string }) {
      if (status !== "idle" || waiting) return false
      const current = await ensureEngine()
      if (status !== "idle" || waiting || current.exited) return false
      waiting = true
      recoveredText = undefined
      clearTimeout(idleTimer)
      const device = input.device?.()
      send(current, {
        id: id(),
        type: "wake",
        model: options.folder,
        ...(options.language ? { language: options.language } : {}),
        ...(device ? { device } : {}),
      })
      return true
    },
    stopWaiting() {
      if (!waiting) return
      waiting = false
      if (engine) send(engine, { id: id(), type: "cancel" })
      armIdle()
    },
    waiting: () => waiting,
    stop() {
      if (limited) {
        const transcript = limited
        limited = undefined
        return transcript
      }
      if (recoveredText !== undefined) {
        const text = recoveredText
        recoveredText = undefined
        return Promise.resolve(text)
      }
      const error = recordingError
      recordingError = undefined
      if (error) {
        if (engine && status === "recording") send(engine, { id: id(), type: "cancel" })
        clearTimeout(limitTimer)
        status = "idle"
        armIdle()
        return Promise.reject(error)
      }
      const current = engine
      if (status !== "recording" || !current)
        return Promise.reject(new DictationError("not_recording", "Dictation is not recording"))
      return transcribe(current)
    },
    learn(model: string) {
      const current = engine
      if (status !== "recording" || !current)
        return Promise.reject(new DictationError("not_recording", "Dictation is not recording"))
      clearTimeout(limitTimer)
      status = "transcribing"
      const request = id()
      const timer = setTimeout(
        () => abandon(current, new DictationError("transcribe_timeout", "Learning the voice took too long"), true),
        input.transcribeTimeout ?? TRANSCRIBE_TIMEOUT,
      )
      return new Promise<number[] | undefined>((resolve, reject) => {
        learning.set(request, resolve)
        pending.set(request, { resolve: () => resolve(undefined), reject })
        send(current, { id: request, type: "learn", model })
      }).finally(() => {
        learning.delete(request)
        clearTimeout(timer)
        if (status === "transcribing") status = "idle"
        armIdle()
      })
    },
    voiceChanged() {
      if (engine && !engine.exited) sendVoice(engine)
    },
    cancel() {
      recordingError = undefined
      recoveredText = undefined
      limited = undefined
      clearTimeout(limitTimer)
      if (status === "transcribing") {
        if (engine) abandon(engine, new DictationError("cancelled", "Dictation was cancelled"), false)
        return
      }
      if (status === "testing") {
        if (engine) send(engine, { id: id(), type: "test_stop" })
        status = "idle"
        armIdle()
        return
      }
      if (status === "recording") input.log("dictation ended without words", loudness())
      if (engine && (status === "recording" || status === "starting")) send(engine, { id: id(), type: "cancel" })
      status = "idle"
      armIdle()
    },
    async devices() {
      const current = await ensureEngine()
      const answer = await ask(current, { id: id(), type: "devices" }, DEVICES_TIMEOUT)
      const listed = answer.type === "devices" && Array.isArray(answer.devices) ? answer.devices : []
      const devices: DictationDevice[] = listed.flatMap((entry) => {
        if (typeof entry !== "object" || entry === null) return []
        const record = entry as { id?: unknown; name?: unknown; default?: unknown }
        if (typeof record.id !== "string" || typeof record.name !== "string") return []
        return [{ id: record.id, name: record.name, isDefault: record.default === true }]
      })
      const fallback =
        typeof answer === "object" && answer.type === "devices" && typeof answer.default === "string"
          ? answer.default
          : undefined
      return { devices, defaultName: devices.find((device) => device.isDefault)?.name ?? fallback }
    },
    async test(device?: string) {
      if (status !== "idle") throw new DictationError("already_recording", "Dictation is already running")
      clearTimeout(idleTimer)
      recoveredText = undefined
      if (waiting) {
        waiting = false
        if (engine) send(engine, { id: id(), type: "cancel" })
      }
      const current = await ensureEngine()
      status = "testing"
      const request = id()
      const target = device ?? input.device?.()
      try {
        const answer = await ask(
          current,
          { id: request, type: "test", ...(target ? { device: target } : {}) },
          TEST_TIMEOUT,
        )
        return { name: answer.type === "test" && typeof answer.name === "string" ? answer.name : undefined }
      } catch (error) {
        if (status === "testing") {
          status = "idle"
          armIdle()
        }
        throw error
      }
    },
    stopTest() {
      if (status !== "testing") return
      status = "idle"
      if (engine) send(engine, { id: id(), type: "test_stop" })
      armIdle()
    },
    reset() {
      const current = engine
      clearTimeout(limitTimer)
      clearTimeout(idleTimer)
      status = "idle"
      waiting = false
      recordingError = undefined
      recoveredText = undefined
      limited = undefined
      replies.forEach((waiter) => waiter.reject(new DictationError("engine_exited", "The dictation engine stopped")))
      replies.clear()
      pending.forEach((waiter) => waiter.reject(new DictationError("engine_exited", "The dictation engine stopped")))
      pending.clear()
      if (current && !current.exited) discard(current, false)
      input.log("dictation engine reset")
      armIdle()
    },
    async reload() {
      const model = input.model?.()
      const current = engine
      if (!current || current.exited || !model || status !== "idle") return
      clearTimeout(idleTimer)
      await load(current, model)
        .catch((error: unknown) => {
          if (error instanceof DictationError && error.code === "engine_unavailable") discard(current)
          throw error
        })
        .finally(armIdle)
    },
    async warm() {
      if (status !== "idle" || !input.model?.()) return
      await ensureEngine()
      armIdle()
    },
    status: () => status,
    transcribeFile,
    onLevel(listener: (rms: number, other: boolean) => void) {
      levels.add(listener)
      return () => void levels.delete(listener)
    },
    onBands(listener: (values: number[]) => void) {
      bandListeners.add(listener)
      return () => void bandListeners.delete(listener)
    },
    onPartial(listener: (text: string) => void) {
      partials.add(listener)
      return () => void partials.delete(listener)
    },
    onLimit(listener: () => void) {
      limits.add(listener)
      return () => void limits.delete(listener)
    },
    onWake(listener: (heard: WakeHeard) => void) {
      wakes.add(listener)
      return () => void wakes.delete(listener)
    },
    onWakeEnd(listener: (code: DictationErrorCode) => void) {
      wakeEnds.add(listener)
      return () => void wakeEnds.delete(listener)
    },
    onIdle(listener: () => void) {
      idles.add(listener)
      return () => void idles.delete(listener)
    },
    onError(listener: (error: DictationError) => void) {
      failures.add(listener)
      return () => void failures.delete(listener)
    },
    onDevice(listener: (change: DictationDeviceChange) => void) {
      deviceListeners.add(listener)
      if (deviceChange) listener(deviceChange)
      return () => void deviceListeners.delete(listener)
    },
    device: () => deviceChange,
    dispose() {
      clearTimeout(limitTimer)
      clearTimeout(idleTimer)
      const current = engine
      engine = undefined
      if (current && !current.exited) current.child.kill()
    },
  }
}

export type Dictation = ReturnType<typeof createDictation>

export type MicrophoneAccess = "granted" | "denied" | "restricted" | "not-determined" | "unknown"

export function dictationPermissionHelp(platform: NodeJS.Platform, state: MicrophoneAccess) {
  if (state !== "denied" && state !== "restricted") return undefined
  if (platform === "darwin")
    return {
      key: "dictation.permission.macos",
      url: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
    } as const
  if (platform === "win32")
    return { key: "dictation.permission.windows", url: "ms-settings:privacy-microphone" } as const
  return undefined
}

function parseEvent(line: string): EngineEvent | undefined {
  try {
    const value: unknown = JSON.parse(line)
    if (value && typeof value === "object" && typeof (value as { type?: unknown }).type === "string")
      return value as EngineEvent
  } catch {}
  return undefined
}

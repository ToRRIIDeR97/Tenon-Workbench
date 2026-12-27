import type { DictationPlatform, SpeechPlatform, WakeHeard, WakeVoice } from "@/context/platform"
import { stripForSpeech, speakReply, stopSpeech, ttsSupported } from "./command-tts"
import { createEndpointer, SILENT_AFTER_MS } from "./endpointer"

const CHUNK = 400
export const ASK_AFTER_NAME_MS = 1_000
const PAUSE_AFTER_NAME_MS = 1_400
const FIRST_LEVEL_MS = 2_000
export const SOUND_RETURNS_MS = 900
const LEVELS_LOST_MS = SILENT_AFTER_MS + 2_000

export function speechChunks(text: string): string[] {
  return stripForSpeech(text)
    .split(/(?<=[.!?…]["'”’)]*)\s+/)
    .flatMap((sentence) => {
      const chunks: string[] = []
      let rest = sentence.trim()
      while (rest.length > CHUNK) {
        const space = rest.lastIndexOf(" ", CHUNK)
        const at = space > 0 ? space : CHUNK
        chunks.push(rest.slice(0, at).trim())
        rest = rest.slice(at).trim()
      }
      return rest ? [...chunks, rest] : chunks
    })
}

let context: AudioContext | undefined
let generation = 0
let playing: AudioBufferSourceNode | undefined
let endSystemVoice: (() => void) | undefined
let engine: SpeechPlatform | undefined
const lines = new Map<string, Uint8Array>()

export async function rememberLine(speech: SpeechPlatform | undefined, text: string) {
  if (!speech || lines.has(text) || playing) return
  const status = await speech.status().catch(() => undefined)
  if (!status?.ready) return
  const made = await speech.say(text).catch(() => undefined)
  if (made?.audio) lines.set(text, made.audio)
}

const audio = async () => {
  context ??= new AudioContext()
  if (context.state === "suspended") await context.resume()
  return context
}

const play = async (bytes: Uint8Array) => {
  const output = await audio()
  const buffer = await output.decodeAudioData(new Uint8Array(bytes).buffer)
  await new Promise<void>((resolve) => {
    playing = output.createBufferSource()
    playing.buffer = buffer
    playing.connect(output.destination)
    playing.onended = () => {
      playing = undefined
      resolve()
    }
    playing.start()
  })
}

export async function tick(kind: "open" | "close") {
  try {
    const output = await audio()
    const tone = output.createOscillator()
    const gain = output.createGain()
    const at = output.currentTime
    tone.frequency.value = kind === "open" ? 880 : 587
    gain.gain.setValueAtTime(0.0001, at)
    gain.gain.exponentialRampToValueAtTime(0.08, at + 0.01)
    gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.09)
    tone.connect(gain).connect(output.destination)
    tone.start(at)
    tone.stop(at + 0.1)
    await new Promise<void>((resolve) => (tone.onended = () => resolve()))
  } catch {
    return
  }
}

export function stopVoice() {
  generation += 1
  stopSpeech()
  endSystemVoice?.()
  void engine?.stop().catch(() => undefined)
  try {
    playing?.stop()
  } catch {
    playing = undefined
  }
}

export async function say(
  speech: SpeechPlatform | undefined,
  text: string,
  onChunk?: (index: number) => void,
): Promise<boolean> {
  stopVoice()
  const mine = generation
  const current = () => mine === generation
  const status = await speech?.status().catch(() => undefined)
  if (!current()) return false
  if (!speech || !status?.supported) return systemVoice(text)
  engine = speech
  if (!status.ready) return false
  const known = lines.get(text)
  if (known) {
    await play(known).catch(() => undefined)
    return current()
  }
  const chunks = speechChunks(text)
  const make = (index: number) =>
    index < chunks.length
      ? speech.say(chunks[index]!).catch(() => ({ audio: undefined, error: "engine_failed" }))
      : undefined
  let next = make(0)
  for (let index = 0; index < chunks.length; index++) {
    const made = await next
    if (!current()) return false
    if (!made?.audio) return made?.error === "engine_failed" ? systemVoice(chunks.slice(index).join(" ")) : false
    next = make(index + 1)
    onChunk?.(index)
    await play(made.audio).catch(() => undefined)
    if (!current()) return false
  }
  return chunks.length > 0
}

const systemVoice = (text: string) =>
  new Promise<boolean>((resolve) => {
    if (!ttsSupported()) return resolve(false)
    const finish = () => {
      endSystemVoice = undefined
      resolve(true)
    }
    endSystemVoice = finish
    if (!speakReply(text, finish)) {
      endSystemVoice = undefined
      resolve(false)
    }
  })

export type Heard = { text: string } | { reason: "silent" | "no_model" | "busy" | "failed" | "stopped" }

export async function canListen(dictation: DictationPlatform | undefined) {
  if (!dictation) return false
  const state = await dictation.models().catch(() => undefined)
  return !!state?.models.some((model) => model.id === state.active && model.downloaded)
}

type Ended = "done" | "silent" | "stopped"

function ending() {
  let settle: (state: Ended) => void = () => undefined
  const ended = new Promise<Ended>((resolve) => (settle = resolve))
  return { ended, settle: (state: Ended) => settle(state) }
}

async function untilQuiet(
  dictation: DictationPlatform,
  end: ReturnType<typeof ending>,
  endpointer: ReturnType<typeof createEndpointer>,
) {
  let heardLevel = performance.now()
  const off = dictation.onLevel((rms, other) => {
    heardLevel = performance.now()
    const state = endpointer.level(rms, heardLevel, other)
    if (state !== "listening") end.settle(state)
  })
  const offLimit = dictation.onLimit(() => end.settle("done"))
  const lost = setInterval(() => performance.now() - heardLevel > LEVELS_LOST_MS && end.settle("silent"), 1_000)
  const outcome = await end.ended
  off()
  offLimit()
  clearInterval(lost)
  return outcome
}

async function written(dictation: DictationPlatform): Promise<Heard> {
  const [result] = await Promise.all([
    dictation.stop().catch(() => ({ text: undefined, error: { code: "failed" } })),
    tick("close"),
  ])
  const text = result.text?.trim()
  if (text) return { text }
  return { reason: result.error ? "failed" : "silent" }
}

const recording = (dictation: DictationPlatform) =>
  new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer)
      off()
      resolve()
    }
    const timer = setTimeout(finish, FIRST_LEVEL_MS)
    const off = dictation.onLevel(() => finish())
  })

type ListenOptions = { language?: string; voice?: number; mine?: boolean }

export function listenOnce(dictation: DictationPlatform, options: ListenOptions) {
  return listenUntilQuiet(dictation, { mine: true, ...options }, () => written(dictation))
}

export function learnPhrase(dictation: DictationPlatform, voice: WakeVoice) {
  return listenUntilQuiet(dictation, { mine: false }, async () => {
    const [learnt] = await Promise.all([voice.phrase().catch(() => ({ learnt: 0, error: "failed" })), tick("close")])
    return learnt
  })
}

function listenUntilQuiet<T>(dictation: DictationPlatform, options: ListenOptions, finish: () => Promise<T>) {
  const end = ending()
  const run = async (): Promise<T | Heard> => {
    if (!(await canListen(dictation))) return { reason: "no_model" }
    const open = recording(dictation)
    const started = await dictation
      .start({ language: options.language, duck: true, mine: options.mine })
      .catch(() => ({ error: { code: "failed" } }))
    if (started.error)
      return { reason: ["already_recording", "transcribing"].includes(started.error.code) ? "busy" : "failed" }
    await Promise.race([open, end.ended])
    void tick("open")
    const outcome = await untilQuiet(dictation, end, createEndpointer(performance.now(), { voice: options.voice }))
    if (outcome === "done") return finish()
    await dictation.cancel().catch(() => undefined)
    await tick("close")
    return { reason: outcome }
  }
  return { heard: run(), stop: () => end.settle("stopped") }
}

export function hearAfterName(dictation: DictationPlatform, heard: WakeHeard) {
  const end = ending()
  const run = async (): Promise<Heard> => {
    void tick("open")
    const now = performance.now()
    const endpointer = createEndpointer(now - heard.quietMs, {
      silentAfter: heard.more ? PAUSE_AFTER_NAME_MS : ASK_AFTER_NAME_MS,
      now,
      voice: heard.voice,
    })
    const outcome = await untilQuiet(dictation, end, endpointer)
    if (outcome === "done" || (outcome === "silent" && heard.more)) return written(dictation)
    await dictation.cancel().catch(() => undefined)
    return { reason: outcome }
  }
  return { heard: run(), stop: () => end.settle("stopped") }
}

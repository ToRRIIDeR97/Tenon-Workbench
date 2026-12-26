import type { DictationPlatform, SpeechPlatform } from "@/context/platform"
import { stripForSpeech, speakReply, stopSpeech, ttsSupported } from "./command-tts"
import { createEndpointer, SILENT_AFTER_MS } from "./endpointer"

const CHUNK = 400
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
    playing.onended = () => resolve()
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

export async function say(speech: SpeechPlatform | undefined, text: string): Promise<boolean> {
  stopVoice()
  const mine = generation
  const current = () => mine === generation
  const status = await speech?.status().catch(() => undefined)
  if (!current()) return false
  if (!speech || !status?.supported) return systemVoice(text)
  engine = speech
  if (!status.ready) return false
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

export function listenOnce(dictation: DictationPlatform, options: { language?: string }) {
  let settle: (state: "done" | "silent" | "stopped") => void = () => undefined
  const ended = new Promise<"done" | "silent" | "stopped">((resolve) => (settle = resolve))
  const run = async (): Promise<Heard> => {
    if (!(await canListen(dictation))) return { reason: "no_model" }
    await tick("open")
    const started = await dictation.start(options).catch(() => ({ error: { code: "failed" } }))
    if (started.error)
      return { reason: ["already_recording", "transcribing"].includes(started.error.code) ? "busy" : "failed" }
    const endpointer = createEndpointer(performance.now())
    let heardLevel = performance.now()
    const off = dictation.onLevel((rms) => {
      heardLevel = performance.now()
      const state = endpointer.level(rms, heardLevel)
      if (state !== "listening") settle(state)
    })
    const offLimit = dictation.onLimit(() => settle("done"))
    const lost = setInterval(() => performance.now() - heardLevel > LEVELS_LOST_MS && settle("silent"), 1_000)
    const outcome = await ended
    off()
    offLimit()
    clearInterval(lost)
    if (outcome !== "done") {
      await dictation.cancel().catch(() => undefined)
      await tick("close")
      return { reason: outcome }
    }
    const [result] = await Promise.all([
      dictation.stop().catch(() => ({ text: undefined, error: { code: "failed" } })),
      tick("close"),
    ])
    const text = result.text?.trim()
    if (text) return { text }
    return { reason: result.error ? "failed" : "silent" }
  }
  return { heard: run(), stop: () => settle("stopped") }
}

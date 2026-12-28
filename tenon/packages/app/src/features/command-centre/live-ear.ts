import type { DictationPlatform, MicrophonePlatform } from "@/context/platform"
import { createEndpointer } from "./endpointer"
import { CHUNK_SAMPLES } from "./microphone"

const CHUNK_MS = CHUNK_SAMPLES / 16
const LEVEL_CHUNKS = 3
const BEFORE_SPEECH_CHUNKS = 40
const FLOOR_LEVELS = 33
const OVER_FLOOR = 2.2
const SPEECH_BAR = 0.006
const SPEECH_BAR_WHILE_TALKING = 0.012
const SPEECH_LEVELS = 2
const SPEECH_LEVELS_WHILE_TALKING = 3
const START_AGAIN_MS = 60
const START_WITHIN_MS = 15_000
const LEAST_WORDS_OF_ECHO = 5
const ECHO_SHARE = 0.7

const wordsOf = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? []

export function isEcho(heard: string, spoken: string) {
  const words = wordsOf(heard)
  if (words.length < LEAST_WORDS_OF_ECHO) return false
  const pairs = (list: string[]) => list.slice(1).map((word, index) => `${list[index]} ${word}`)
  const said = new Set(pairs(wordsOf(spoken)))
  const mine = pairs(words)
  return mine.filter((pair) => said.has(pair)).length >= mine.length * ECHO_SHARE
}

export const isHush = (text: string) =>
  /^(please )?(stop|stop talking|be quiet|quiet|enough|that's enough|shut up)( please)?$/.test(wordsOf(text).join(" "))

export function createOnset() {
  let levels: number[] = []
  let loud = 0
  return (rms: number, talking: boolean) => {
    levels = [...levels.slice(1 - FLOOR_LEVELS), rms]
    const bar = Math.max(talking ? SPEECH_BAR_WHILE_TALKING : SPEECH_BAR, Math.min(...levels) * OVER_FLOOR)
    loud = rms > bar ? loud + 1 : 0
    if (loud < (talking ? SPEECH_LEVELS_WHILE_TALKING : SPEECH_LEVELS)) return false
    loud = 0
    return true
  }
}

const joined = (chunks: Int16Array[]) => {
  const all = new Int16Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0))
  chunks.reduce((at, chunk) => {
    all.set(chunk, at)
    return at + chunk.length
  }, 0)
  return all
}

type Utterance = {
  chunks: Int16Array[]
  endpointer: ReturnType<typeof createEndpointer>
  started: Promise<boolean>
  open: boolean
  dropped: boolean
}

export type LiveEar = { close(): void }

export async function openEar(input: {
  dictation: DictationPlatform
  microphone: MicrophonePlatform
  language: () => string | undefined
  talking: () => boolean
  away: () => Promise<boolean>
  onSpeech: () => void
  onHeard: (text: string | undefined) => void
  onLost: () => void
}): Promise<LiveEar> {
  const { dictation } = input
  let closed = false
  let at = 0
  let recent: Int16Array[] = []
  let squares: number[] = []
  let someoneElse = false
  let onset = createOnset()
  let current: Utterance | undefined
  let finishing: Promise<void> = Promise.resolve()

  const flush = (utterance: Utterance) => {
    if (!utterance.open || !utterance.chunks.length) return
    const samples = joined(utterance.chunks)
    utterance.chunks = []
    void dictation.feed?.(samples).catch(() => undefined)
  }

  const start = async (utterance: Utterance) => {
    await finishing
    const until = performance.now() + START_WITHIN_MS
    while (!closed && !utterance.dropped && performance.now() < until) {
      const result = await dictation
        .start({ language: input.language(), mine: true, fed: true })
        .catch(() => ({ error: { code: "failed" } }))
      if (!result.error) {
        if (closed) {
          await dictation.cancel().catch(() => undefined)
          return false
        }
        utterance.open = true
        flush(utterance)
        return true
      }
      if (!["already_recording", "transcribing"].includes(result.error.code)) return false
      await new Promise((resolve) => setTimeout(resolve, START_AGAIN_MS))
    }
    return false
  }

  const finish = (utterance: Utterance) => {
    current = undefined
    someoneElse = false
    onset = createOnset()
    finishing = (async () => {
      const started = await utterance.started
      if (closed) return
      if (!started) return input.onHeard(undefined)
      flush(utterance)
      const result = await dictation.stop().catch(() => ({ text: undefined }))
      if (closed) return
      const text = result.text?.trim()
      const heard = text && wordsOf(text).length ? text : undefined
      if (heard && (await input.away())) {
        if (closed) return
        return input.onHeard(undefined)
      }
      if (closed) return
      input.onHeard(heard)
    })()
  }

  const begin = () => {
    const utterance: Utterance = {
      chunks: [...recent],
      endpointer: createEndpointer(at, { now: at, speaking: true }),
      started: Promise.resolve(false),
      open: false,
      dropped: false,
    }
    utterance.started = start(utterance)
    current = utterance
    input.onSpeech()
  }

  const hear = (samples: Int16Array, rms: number) => {
    if (closed) return
    at += CHUNK_MS
    recent = [...recent.slice(1 - BEFORE_SPEECH_CHUNKS), samples]
    if (current) {
      current.chunks.push(samples)
      flush(current)
    }
    squares.push(rms * rms)
    if (squares.length < LEVEL_CHUNKS) return
    const level = Math.sqrt(squares.reduce((sum, value) => sum + value, 0) / squares.length)
    squares = []
    if (!current) {
      if (onset(level, input.talking())) begin()
      return
    }
    if (current.endpointer.level(level, at, someoneElse) !== "listening") finish(current)
  }

  const offLevel = dictation.onLevel((_, other) => (someoneElse = other === true))
  const close = () => {
    if (closed) return
    closed = true
    offLevel()
    opened?.close()
    const utterance = current
    current = undefined
    if (!utterance) return
    utterance.dropped = true
    if (utterance.open) void dictation.cancel().catch(() => undefined)
    input.onHeard(undefined)
  }
  let opened: { close(): void } | undefined
  try {
    opened = await input.microphone.open(hear, () => {
      close()
      input.onLost()
    })
  } catch (error) {
    close()
    throw error
  }
  return { close }
}

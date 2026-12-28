import { afterEach, expect, test } from "bun:test"
import type { MicrophoneChunk } from "@/context/platform"
import { createCommandVoice } from "./command-voice"
import { createOnset, isEcho, isHush } from "./live-ear"
import { CHUNK_SAMPLES } from "./microphone"

const timers: ReturnType<typeof setInterval>[] = []
afterEach(() => timers.splice(0).forEach(clearInterval))

const until = async (check: () => boolean, within = 6_000) => {
  const end = performance.now() + within
  while (!check() && performance.now() < end) await Bun.sleep(5)
  expect(check()).toBe(true)
}

function room(input: {
  transcripts: (string | undefined)[]
  replies?: (string | undefined)[]
  live?: boolean
  idle?: () => number
}) {
  const saved = { voice: true, live: input.live ?? true }
  const seen = { said: [] as string[], sent: [] as [string, string | undefined][], fed: 0, starts: [] as unknown[] }
  let loud = 0
  let mic: MicrophoneChunk | undefined
  let speaking: ((result: { audio: undefined; error: string }) => void) | undefined
  let recording = false
  const partials = new Set<(text: string) => void>()
  timers.push(setInterval(() => mic?.(new Int16Array(CHUNK_SAMPLES).fill(loud * 1_000), loud), 2))
  const voice = createCommandVoice({
    platform: {
      microphone: {
        open: async (onChunk: MicrophoneChunk) => {
          mic = onChunk
          return { close: () => (mic = undefined) }
        },
      },
      dictation: {
        start: async (options: unknown) => {
          seen.starts.push(options)
          recording = true
          return {}
        },
        feed: async (samples: Int16Array) => void (seen.fed += samples.length),
        stop: async () => {
          recording = false
          return { text: input.transcripts.shift() }
        },
        cancel: async () => void (recording = false),
        onLevel: () => () => undefined,
        onPartial: (listener: (text: string) => void) => {
          partials.add(listener)
          return () => void partials.delete(listener)
        },
        onLimit: () => () => undefined,
        models: async () => ({ models: [{ id: "m", downloaded: true }], active: "m" }),
      },
      speech: {
        status: async () => ({ supported: true, ready: true }),
        say: (text: string) => {
          seen.said.push(text)
          return new Promise((resolve) => (speaking = resolve))
        },
        stop: async () => speaking?.({ audio: undefined, error: "stopped" }),
      },
      ...(input.idle ? { reach: { idle: async () => input.idle!() } } : {}),
    } as never,
    language: { t: (key: string) => key, intl: () => "en" } as never,
    settings: {
      dictation: { language: () => "auto" },
      commandCentre: { current: () => saved, set: (patch: object) => Object.assign(saved, patch) },
    } as never,
    send: async (text, sessionID) => {
      seen.sent.push([text, sessionID])
      return sessionID ?? "ses_new"
    },
    reply: async (_session, _after, waiting) => {
      const next = input.replies?.shift()
      if (next) return next
      while (waiting()) await Bun.sleep(5)
      return undefined
    },
    lastReplyID: () => undefined,
    thread: () => "ses_1",
  })
  const utter = async () => {
    await Bun.sleep(30)
    loud = 0.05
    await until(() => recording)
    await Bun.sleep(40)
    loud = 0
  }
  return {
    voice,
    seen,
    saved,
    utter,
    level: (value: number) => (loud = value),
    partial: (text: string) => partials.forEach((listener) => listener(text)),
    listening: () => !!mic,
    recording: () => recording,
  }
}

test("Live hears one question after another without a name or a click", async () => {
  const { voice, seen, utter } = room({ transcripts: ["what is on today", "and tomorrow"] })
  await voice.openLive()
  expect(voice.ear()).toBe("open")
  await utter()
  await until(() => seen.sent.length === 1)
  await utter()
  await until(() => seen.sent.length === 2)
  expect(seen.sent).toEqual([
    ["(spoken) what is on today", "ses_1"],
    ["(spoken) and tomorrow", "ses_1"],
  ])
  expect(seen.starts[0]).toMatchObject({ fed: true })
  expect(seen.fed).toBeGreaterThan(CHUNK_SAMPLES * 10)
})

test("talking over a reply cuts it at once and what was said becomes the next question", async () => {
  const { voice, seen, utter, level, recording } = room({
    transcripts: ["read my notes", "no, the other ones"],
    replies: ["Here is a long answer about your notes."],
  })
  await voice.openLive()
  await utter()
  await until(() => seen.said.length === 1)
  expect(voice.phase()).toBe("speaking")
  await Bun.sleep(50)
  await Bun.sleep(30)
  level(0.05)
  await until(() => voice.phase() === "listening", 500)
  expect(recording()).toBe(true)
  expect(seen.sent).toHaveLength(1)
  level(0)
  await until(() => seen.sent.length === 2)
  expect(seen.sent[1]![0]).toBe("(spoken) no, the other ones")
  await Bun.sleep(50)
  expect(seen.said).toHaveLength(1)
})

test("a cough only pauses the reply, and Tenon's own words are not an answer", async () => {
  const reply = "Here is a long answer about your notes."
  const { voice, seen, utter } = room({ transcripts: ["read my notes", undefined, reply], replies: [reply] })
  await voice.openLive()
  await utter()
  await until(() => seen.said.length === 1)
  await Bun.sleep(50)
  await utter()
  await until(() => seen.said.length === 2)
  await Bun.sleep(50)
  await utter()
  await until(() => seen.said.length === 3)
  expect(seen.said).toEqual([reply, reply, reply])
  expect(seen.sent).toHaveLength(1)
})

test("stop ends the reply without asking anything", async () => {
  const { voice, seen, utter } = room({ transcripts: ["read my notes", "Stop."], replies: ["A long answer."] })
  await voice.openLive()
  await utter()
  await until(() => seen.said.length === 1)
  await Bun.sleep(50)
  await utter()
  await until(() => voice.phase() === "idle")
  expect(seen.sent).toHaveLength(1)
  expect(voice.ear()).toBe("open")
})

test("words show while they are spoken and switching Live off closes the microphone", async () => {
  const { voice, level, partial, listening, recording } = room({ transcripts: [] })
  await voice.openLive()
  await Bun.sleep(30)
  level(0.05)
  await until(recording)
  partial("move the")
  expect(voice.heard()).toBe("move the")
  partial("move the meeting")
  expect(voice.heard()).toBe("move the meeting")
  voice.setLive(false)
  expect(listening()).toBe(false)
  expect(voice.phase()).toBe("idle")
  expect(voice.heard()).toBe("")
})

test("Live can be closed while the microphone is still opening", async () => {
  const { voice, listening } = room({ transcripts: [] })
  const opening = voice.openLive()
  voice.closeLive()
  await opening
  expect(listening()).toBe(false)
  await voice.openLive()
  expect(listening()).toBe(true)
})

test("Live does not open the microphone while the user is away", async () => {
  const { voice, listening } = room({ transcripts: [], idle: () => 600 })
  await voice.openLive()
  expect(voice.ear()).toBe("paused")
  expect(listening()).toBe(false)
})

test("an utterance that finishes while the user is away is dropped", async () => {
  let idle = 0
  const { voice, seen, level, recording } = room({
    transcripts: ["what is on today"],
    idle: () => idle,
  })
  await voice.openLive()
  expect(voice.ear()).toBe("open")
  await Bun.sleep(30)
  level(0.05)
  await until(recording)
  idle = 600
  await Bun.sleep(40)
  level(0)
  await until(() => !recording())
  await Bun.sleep(200)
  expect(seen.sent).toEqual([])
  expect(seen.said).toEqual([])
  expect(voice.talking()).toBe(false)
})

test("an echo is most of what was just said, and a short answer never is", () => {
  const said = "Do you want the dash or the slide? I can also move the meeting to Friday."
  expect(isEcho("I can also move the meeting", said)).toBe(true)
  expect(isEcho("the slide", said)).toBe(false)
  expect(isEcho("move the lunch with my sister to Monday", said)).toBe(false)
  expect(["Stop.", "please stop", "That's enough"].every(isHush)).toBe(true)
  expect(isHush("stop the dev server")).toBe(false)
})

test("a steady fan is not speech, and an echo while talking needs more than a whisper", () => {
  const hears = (level: number, talking: boolean) => {
    const onset = createOnset()
    Array.from({ length: 20 }, () => onset(0.0005, talking))
    return Array.from({ length: 5 }, () => onset(level, talking)).some(Boolean)
  }
  expect(hears(0.02, false)).toBe(true)
  expect(hears(0.008, true)).toBe(false)
  const fan = createOnset()
  expect(Array.from({ length: 60 }, () => fan(0.02, false)).some(Boolean)).toBe(false)
})

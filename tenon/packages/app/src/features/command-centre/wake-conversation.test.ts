import { afterEach, expect, test } from "bun:test"
import { createCommandVoice } from "./command-voice"
import { createEndpointer } from "./endpointer"

const timers: ReturnType<typeof setInterval>[] = []
afterEach(() => timers.splice(0).forEach(clearInterval))

function room(input: {
  updates?: (string | undefined)[]
  replies: (string | undefined)[]
  transcripts: string[]
  voice?: boolean
  live?: boolean
  idle?: () => number
  onSend?: (text: string) => void
}) {
  let level = 0
  let video = 0
  const saved = { voice: input.voice, live: input.live } as { voice?: boolean; live?: boolean }
  const seen = { said: [] as string[], sent: [] as string[], started: 0, cancelled: 0, ducked: [] as unknown[] }
  const listeners = new Set<(rms: number) => void>()
  timers.push(
    setInterval(
      () => listeners.forEach((listener) => listener(Math.max(level, video * (0.6 + Math.random() * 0.8)))),
      20,
    ),
  )
  const dictation = {
    start: async (options?: { duck?: boolean }) => {
      seen.started++
      seen.ducked.push(options?.duck)
      talkFor(500)
      return {}
    },
    stop: async () => ({ text: input.transcripts.shift() }),
    cancel: async () => void seen.cancelled++,
    onLevel: (listener: (rms: number) => void) => {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    onLimit: () => () => undefined,
    models: async () => ({ models: [{ id: "whisper-small", downloaded: true }], active: "whisper-small" }),
  }
  const talkFor = (duration: number) => {
    level = 0
    setTimeout(() => (level = 0.3), 100)
    setTimeout(() => (level = 0), 100 + duration)
  }
  const voice = createCommandVoice({
    platform: {
      dictation,
      speech: {
        status: async () => ({ supported: true, ready: true }),
        say: async (text: string) => {
          seen.said.push(text)
          return { audio: undefined, error: "stopped" }
        },
        stop: async () => undefined,
      },
      ...(input.idle ? { reach: { idle: async () => input.idle!() } } : {}),
    } as never,
    language: { t: (key: string) => key, intl: () => "en" } as never,
    settings: {
      dictation: { language: () => "auto" },
      commandCentre: { current: () => saved, set: (patch: object) => Object.assign(saved, patch) },
    } as never,
    send: async (text) => {
      seen.sent.push(text)
      input.onSend?.(text)
      return "ses_1"
    },
    reply: async (_session, _after, _waiting, say) => {
      for (const update of input.updates?.splice(0) ?? []) await say(update)
      return input.replies.shift()
    },
    lastReplyID: () => undefined,
    thread: () => "ses_1",
  })
  return { voice, seen, saved, talkFor, play: (loudness: number) => (video = loudness) }
}

const prompt = "secondBrain.commandCentre.wake.prompt"

test("carrying on after the name is sent without a prompt, and a question back is listened to", async () => {
  const { voice, seen, talkFor } = room({
    transcripts: ["what is on today", "the slide"],
    replies: ["Dash or slide first?", "Done."],
  })
  talkFor(500)
  expect(await voice.converse({ quietMs: 100, more: false }, undefined)).toBe("answered")
  expect(seen.sent).toEqual(["(spoken) what is on today", "(spoken) the slide"])
  expect(seen.said).toEqual(["Dash or slide first?", "Done."])
  expect(voice.phase()).toBe("idle")
  expect(voice.talking()).toBe(false)
}, 15_000)

test("about a second of silence after the name asks what is needed", async () => {
  const { voice, seen } = room({ transcripts: ["open my notes"], replies: ["Opened."] })
  const began = performance.now()
  const running = voice.converse({ quietMs: 0, more: false }, "ses_1")
  while (!seen.said.length && performance.now() - began < 5_000) await Bun.sleep(10)
  const waited = performance.now() - began
  expect(seen.said).toEqual([prompt])
  expect(waited).toBeGreaterThan(900)
  expect(waited).toBeLessThan(1_600)
  expect(await running).toBe("answered")
  expect(seen.sent).toEqual(["(spoken) open my notes"])
}, 15_000)

test("silence already spent confirming the name counts toward the second", async () => {
  const { voice, seen } = room({ transcripts: ["hi"], replies: [undefined] })
  const began = performance.now()
  const running = voice.converse({ quietMs: 1_200, more: false }, "ses_1")
  while (!seen.said.length && performance.now() - began < 5_000) await Bun.sleep(10)
  expect(performance.now() - began).toBeLessThan(400)
  voice.stop()
  expect(await running).toBe("stopped")
}, 15_000)

test("a video quieter than the user neither starts nor holds up a turn", async () => {
  const { voice, seen, play } = room({ transcripts: ["what is on today"], replies: [undefined] })
  play(0.0025)
  const began = performance.now()
  expect(await voice.converse({ quietMs: 0, more: false, voice: 0.05, ducked: true }, "ses_1")).toBe("answered")
  expect(seen.said).toEqual([prompt])
  expect(seen.ducked).toEqual([true])
  expect(seen.sent).toEqual(["(spoken) what is on today"])
  expect(performance.now() - began).toBeLessThan(6_000)
}, 15_000)

test("a question asked far more softly than the name is still heard to its end", () => {
  for (const voice of [0.03, 0.06, 0.12, 0.3]) {
    const endpointer = createEndpointer(0, { voice })
    const softer = voice / 8
    let ended = ""
    let at = 0
    for (; at < 10_000 && !ended; at += 90) {
      const speaking = at > 500 && at < 4_000 && at % 540 !== 0
      const state = endpointer.level(speaking ? Math.max(softer, 0.005) : 0.001, at)
      if (state !== "listening") ended = state
    }
    expect({ voice, ended, late: at > 4_000 }).toEqual({ voice, ended: "done", late: true })
  }
})

test("a question on a quiet microphone is heard, and the quiet room is not", () => {
  for (const voice of [0.0012, 0.0024, 0.006, undefined]) {
    const hear = (speech: number) => {
      const endpointer = createEndpointer(0, { voice })
      for (let at = 90; at < 10_000; at += 90) {
        const speaking = at > 500 && at < 4_000 && at % 540 !== 0
        const state = endpointer.level(speaking ? speech : 0.0002, at)
        if (state !== "listening") return state
      }
    }
    expect({ voice, asked: hear(voice ?? 0.002), room: hear(0.0003) }).toEqual({ voice, asked: "done", room: "silent" })
  }
})

test("a phone talking nearby does not hold the turn open", () => {
  const endpointer = createEndpointer(0)
  let ended: string | undefined
  for (let at = 90; at < 20_000 && !ended; at += 90) {
    const state = endpointer.level(at % 900 === 0 ? 0.002 : 0.05, at, at > 2_000)
    if (state !== "listening") ended = `${state} ${at < 4_000}`
  }
  expect(ended).toBe("done true")
})

test("words spoken in the same breath are written out, not asked for again", async () => {
  const { voice, seen } = room({ transcripts: ["stop the music"], replies: [undefined] })
  expect(await voice.converse({ quietMs: 900, more: true }, "ses_1")).toBe("answered")
  expect(seen.said).toEqual([])
  expect(seen.sent).toEqual(["(spoken) stop the music"])
}, 15_000)

test("what it is about to do is said first, and never twice", async () => {
  const { voice, seen } = room({
    transcripts: ["check my projects", "thanks"],
    updates: ["Checking your projects now. Then the calendar."],
    replies: ["Nothing is running. Anything else?", "Done."],
  })
  expect(await voice.converse({ quietMs: 900, more: true }, "ses_1")).toBe("answered")
  expect(seen.said).toEqual(["Checking your projects now.", "Nothing is running.", "Done."])
  const same = room({ transcripts: ["hi"], updates: ["On it."], replies: ["On it."] })
  await same.voice.converse({ quietMs: 900, more: true }, "ses_1")
  expect(same.seen.said).toEqual(["On it."])
  const silent = room({ transcripts: ["hi"], updates: [undefined], replies: ["Done."] })
  await silent.voice.converse({ quietMs: 900, more: true }, "ses_1")
  expect(silent.seen.said).toEqual(["secondBrain.commandCentre.voice.working", "Done."])
}, 15_000)

test("answering a question carries the conversation on without repeating what was heard", async () => {
  const { voice, seen } = room({ transcripts: ["the slide"], replies: ["Moved it."] })
  expect(await voice.carryOn("ses_1")).toBe("answered")
  expect(seen.sent).toEqual(["(spoken) the slide"])
  expect(seen.said).toEqual(["Moved it."])
}, 15_000)

test("a wake conversation does not start while the user is away", async () => {
  const { voice, seen } = room({
    transcripts: ["what is on today"],
    replies: [undefined],
    idle: () => 600,
  })
  expect(await voice.converse({ quietMs: 100, more: false }, "ses_1")).toBe("unanswered")
  expect(seen.sent).toEqual([])
  expect(seen.started).toBe(0)
  expect(seen.said).toEqual([])
  expect(seen.cancelled).toBe(1)
}, 15_000)

test("a question back is not listened to once the user is away", async () => {
  let idle = 0
  const { voice, seen, talkFor } = room({
    transcripts: ["what is on today", "the slide"],
    replies: ["Dash or slide first?", "Done."],
    idle: () => idle,
    onSend: () => (idle = 600),
  })
  talkFor(500)
  expect(await voice.converse({ quietMs: 100, more: false }, "ses_1")).toBe("answered")
  expect(seen.sent).toEqual(["(spoken) what is on today"])
  expect(seen.started).toBe(0)
}, 15_000)

test("an answer is not listened for while the user is away", async () => {
  const { voice, seen } = room({
    transcripts: ["the slide"],
    replies: [undefined],
    idle: () => 600,
  })
  expect(await voice.listen("ses_1")).toBe("unanswered")
  expect(seen.sent).toEqual([])
  expect(seen.started).toBe(0)
}, 15_000)

test("Live opens the microphone only once it is switched on, and only Live changes", () => {
  const { voice, saved } = room({ transcripts: [], replies: [], voice: true })
  expect(voice.live()).toBe(false)
  voice.setLive(true)
  expect(voice.live()).toBe(true)
  expect(saved).toEqual({ voice: true, live: true })
  voice.setLive(false)
  expect(saved).toEqual({ voice: true, live: false })
  const quiet = room({ transcripts: [], replies: [] })
  expect(quiet.voice.live()).toBe(false)
  quiet.voice.setLive(true)
  expect(quiet.saved).toEqual({ voice: true, live: true })
})

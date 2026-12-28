import { describe, expect, test } from "bun:test"
import {
  commandMessages,
  lastAskAt,
  lastAskText,
  lastReplyText,
  parseCommandNudge,
  type CommandTranscript,
} from "./command-centre"
import { createEndpointer } from "./endpointer"
import { setupName } from "./lead-setups"
import { quietRows } from "./quiet"
import { canCarryOn, combineHeld, decideReach, isAway, rhythmDue, tidyDue, type Presence } from "./reach-policy"
import { TimelineRow } from "@/pages/session/timeline/timeline-row"

const transcript = (items: Array<["user" | "assistant", string, string]>): CommandTranscript =>
  ({
    message: {
      ses: items.map(([role, id]) => ({
        id,
        role,
        sessionID: "ses",
        time: role === "user" ? { created: 1 } : { created: 1, completed: 2 },
      })),
    },
    part: Object.fromEntries(
      items.map(([, id, text]) => [id, [{ id: `${id}_p`, messageID: id, sessionID: "ses", type: "text", text }]]),
    ),
    part_text_accum_delta: {},
  }) as unknown as CommandTranscript

describe("AC-5 and AC-6 quiet conversation", () => {
  const data = transcript([
    ["user", "m1", "Plan the day"],
    ["assistant", "m2", "Player first, then the HUD."],
    ["user", "m3", '[Tenon] Your delegated task "Player" (task_id ses_1) has finished.'],
    ["assistant", "m4", "[quiet]"],
  ])

  test("notices and quiet replies leave the transcript", () => {
    expect(commandMessages(data, "ses").map((message) => message.id)).toEqual(["m1", "m2"])
    expect(lastAskText(data, "ses")).toBe("Plan the day")
    expect(lastReplyText(data, "ses")).toBe("Player first, then the HUD.")
  })

  test("Tenon's own compact request is not something the user asked", () => {
    const tidied = transcript([
      ["user", "m1", "Plan the day"],
      ["assistant", "m2", "Player first."],
      ["user", "m3", "[Tenon] Tidy up. The user is away."],
      ["assistant", "m4", "[quiet]"],
      ["user", "m5", "/compact"],
      ["assistant", "m6", "Compacted."],
    ])
    tidied.message.ses!.forEach((message, index) => (message.time.created = index + 1))
    expect(lastAskAt(tidied, "ses")).toBe(1)
    expect(lastAskText(tidied, "ses")).toBe("Plan the day")
  })

  test("what she tells the user after a notice stays", () => {
    const told = transcript([
      ["user", "m1", "[Tenon] Check-in on task_id ses_1"],
      ["assistant", "m2", "The build broke; I restarted it."],
    ])
    expect(commandMessages(told, "ses").map((message) => message.text)).toEqual(["The build broke; I restarted it."])
  })

  const part = (partID: string, step?: true) =>
    new TimelineRow.AssistantPart({
      userMessageID: "m3",
      group: { type: "part", key: partID, ref: { messageID: "m4", partID } },
      previousAssistantPart: false,
      ...(step ? { step } : {}),
    } as never)
  const rows = () => [
    new TimelineRow.TurnGap({ userMessageID: "m3" }),
    new TimelineRow.UserMessage({ userMessageID: "m3", anchor: true }),
    part("tool", true),
    part("text"),
    new TimelineRow.Thinking({ userMessageID: "m3" }),
  ]

  test("a notice turn keeps only her words", () => {
    const shown = quietRows(rows(), { notice: true, text: () => "The build broke; I restarted it." })
    expect(shown.map((row) => row._tag)).toEqual(["TurnGap", "AssistantPart"])
  })

  test("a notice turn with nothing to say disappears", () => {
    expect(quietRows(rows(), { notice: true, text: () => "[quiet]" })).toEqual([])
  })

  test("the user's own turns keep everything", () => {
    expect(quietRows(rows(), { notice: false, text: () => "Sure." })).toHaveLength(5)
  })
})

describe("AC-2 setup names", () => {
  test("an empty name reads as its models", () => {
    const models = { "gemini-4-neon": "Gemini 4 Neon", "sonnet-5.6": "Sonnet 5.6" } as Record<string, string>
    const name = (id: string | undefined, agent: string) => (id ? models[id]! : agent)
    const setup = {
      id: "a",
      name: " ",
      lead: { agent: "antigravity", model: "gemini-4-neon" },
      workers: [{ agent: "claude-code", model: "sonnet-5.6" }],
    }
    expect(setupName(setup, (member) => name(member.model, member.agent))).toBe("Gemini 4 Neon + Sonnet 5.6")
    expect(setupName({ ...setup, name: "Fast team" }, () => "")).toBe("Fast team")
  })
})

const present = (value: Partial<Presence> = {}): Presence => ({
  idleSeconds: 0,
  screen: "clear",
  game: false,
  micBusy: false,
  focused: false,
  ...value,
})
const reach = (
  presence: Partial<Presence>,
  message: Partial<Parameters<typeof decideReach>[0]["message"]> = {},
  extra: Partial<Parameters<typeof decideReach>[0]> = {},
) =>
  decideReach({
    message: { urgency: "attention", asks: true, brief: false, ...message },
    presence: present(presence),
    hour: 14,
    sentToday: 0,
    voice: true,
    ...extra,
  })

describe("AC-14 how a message reaches the user", () => {
  const badge = { when: "now", surface: "badge", sound: false, speak: false, listen: "no" } as const

  test("night and the daily limit are silent", () => {
    for (const hour of [21, 23, 0, 7]) expect(reach({}, {}, { hour })).toEqual(badge)
    expect(reach({}, { urgency: "error" }, { sentToday: 6 })).toEqual(badge)
    expect(reach({}, {}, { hour: 8 })).not.toEqual(badge)
    expect(reach({}, {}, { hour: 20 })).not.toEqual(badge)
  })

  test("away and calls hold the message", () => {
    expect(reach({ idleSeconds: 300 }).when).toBe("held")
    expect(reach({ micBusy: true }).when).toBe("held")
    expect(reach({ micBusy: true, focused: true }).when).toBe("held")
    expect(reach({ micBusy: true, screen: "full" }).when).toBe("held")
  })

  test("a game with voice chat only pings, and waits for the key", () => {
    expect(reach({ micBusy: true, screen: "full", game: true })).toEqual({
      when: "now",
      surface: "badge",
      sound: true,
      speak: false,
      listen: "key",
    })
  })

  test("a full-screen app gets a ping and a sentence, never a card", () => {
    for (const screen of ["full", "unknown"] as const) {
      const question = { when: "now", surface: "badge", sound: true, speak: true, listen: "auto" }
      expect(reach({ screen }) as object).toEqual(question)
      expect(reach({ screen }, { asks: false, urgency: "info" })).toMatchObject({
        surface: "badge",
        speak: true,
        listen: "no",
      })
    }
  })

  test("in the app, news is silent and questions are spoken", () => {
    expect(reach({ focused: true })).toEqual({
      when: "now",
      surface: "app",
      sound: true,
      speak: true,
      listen: "auto",
    })
    expect(reach({ focused: true }, { asks: false, urgency: "info" })).toMatchObject({ sound: false, speak: false })
    expect(reach({ focused: true }, { asks: false, urgency: "info", brief: true })).toMatchObject({ speak: true })
  })

  test("elsewhere a corner card shows, with a ping", () => {
    expect(reach({})).toMatchObject({ surface: "card", sound: true, speak: true, listen: "auto" })
    expect(reach({}, { asks: false, urgency: "info" })).toMatchObject({ surface: "card", sound: true, speak: false })
  })

  test("with voice off nothing is spoken and the mic stays closed", () => {
    for (const presence of [{}, { focused: true }, { screen: "full" as const }])
      expect(reach(presence, {}, { voice: false })).toMatchObject({ speak: false, listen: "no" })
  })
})

test("the microphone is not opened by itself while the user is away", () => {
  expect(isAway({ idleSeconds: 300 })).toBe(true)
  expect(isAway({ idleSeconds: 299 })).toBe(false)
  expect(canCarryOn(present({ focused: true }))).toBe(true)
  expect(canCarryOn(present({ focused: true, idleSeconds: 300 }))).toBe(false)
  expect(canCarryOn(present({ focused: false }))).toBe(false)
  expect(canCarryOn(present({ focused: true, micBusy: true }))).toBe(false)
})

test("AC-16 held messages arrive as one, the most important first", () => {
  const nudge = (id: string, urgency: "info" | "attention" | "error", at: number) => ({
    id,
    sessionID: "ses",
    summary: id,
    urgency,
    at,
  })
  expect(combineHeld([nudge("a", "info", 1), nudge("b", "attention", 2), nudge("c", "error", 3)])).toMatchObject({
    first: { id: "b" },
    rest: 2,
  })
  expect(combineHeld([])).toBeUndefined()
})

describe("AC-13 the mic closes by itself", () => {
  const feed = (levels: number[], step = 100) => {
    const endpointer = createEndpointer(0)
    return levels.reduce<{ state: string; at: number }>(
      (found, level, index) => {
        if (found.state !== "listening") return found
        const at = (index + 1) * step
        return { state: endpointer.level(level, at), at }
      },
      { state: "listening", at: 0 },
    )
  }
  const quiet = (seconds: number) => Array.from({ length: seconds * 10 }, () => 0.002)
  const speech = (seconds: number) =>
    Array.from({ length: seconds * 10 }, (_, index) => (index % 4 === 3 ? 0.02 : 0.09))

  test("after the user stops talking", () => {
    const result = feed([...quiet(1), ...speech(2), ...quiet(5)])
    expect(result.state).toBe("done")
    expect(result.at).toBeGreaterThan(3_800)
    expect(result.at).toBeLessThan(5_000)
  })

  test("after about eight seconds without speech", () => {
    const result = feed(quiet(12))
    expect(result.state).toBe("silent")
    expect(result.at).toBeGreaterThanOrEqual(8_000)
    expect(result.at).toBeLessThan(8_500)
  })

  test("a short pause doesn't end the answer", () => {
    expect(feed([...speech(1), ...quiet(1), ...speech(1), ...quiet(3)]).at).toBeGreaterThan(4_000)
  })
})

describe("AC-17 morning brief and evening wrap-up", () => {
  const at = (hour: number) => new Date(2026, 11, 28, hour, 5).getTime()
  const base = { usedAt: at(8) - 3_600_000, idleSeconds: 0 }

  test("once each, inside their hours", () => {
    expect(rhythmDue({ ...base, now: at(7) })).toBeUndefined()
    expect(rhythmDue({ ...base, now: at(9) })).toBe("brief")
    expect(rhythmDue({ ...base, now: at(9), briefedOn: "2026-12-28" })).toBeUndefined()
    expect(rhythmDue({ ...base, now: at(9), briefedOn: "2026-12-27" })).toBe("brief")
    expect(rhythmDue({ ...base, now: at(17) })).toBeUndefined()
    expect(rhythmDue({ ...base, now: at(18), briefedOn: "2026-12-28" })).toBe("wrap")
    expect(rhythmDue({ ...base, now: at(18), wrappedOn: "2026-12-28" })).toBeUndefined()
    expect(rhythmDue({ ...base, now: at(21) })).toBeUndefined()
  })

  test("not while away, and not for an unused Command Centre", () => {
    expect(rhythmDue({ ...base, now: at(9), idleSeconds: 400 })).toBeUndefined()
    expect(rhythmDue({ now: at(9), idleSeconds: 0 })).toBeUndefined()
    expect(rhythmDue({ now: at(9), idleSeconds: 0, usedAt: at(9) - 15 * 86_400_000 })).toBeUndefined()
  })
})

test("AC-7 a conversation is tidied once per time away", () => {
  const base = { now: 10_000_000, idleSeconds: 1_800, askedAt: 2_000, working: false }
  expect(tidyDue(base)).toBe(true)
  expect(tidyDue({ ...base, tidiedAt: 1_000 })).toBe(true)
  expect(tidyDue({ ...base, tidiedAt: 3_000 })).toBe(false)
  expect(tidyDue({ ...base, idleSeconds: 1_799 })).toBe(false)
  expect(tidyDue({ ...base, working: true })).toBe(false)
  expect(tidyDue({ ...base, askedAt: undefined })).toBe(false)
  expect(tidyDue({ ...base, lastTidyAt: base.now - 60_000 })).toBe(false)
  expect(tidyDue({ ...base, lastTidyAt: base.now - 1_801_000 })).toBe(true)
})

test("a nudge carries its spoken line and whether it is the brief", () => {
  const nudge = parseCommandNudge({
    type: "command.nudge",
    properties: { id: "n", sessionID: "s", summary: "Dash or slide?", spoken: "Dash, or slide?", brief: true, at: 1 },
  })
  expect(nudge).toMatchObject({ spoken: "Dash, or slide?", brief: true })
})

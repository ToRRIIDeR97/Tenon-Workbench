import { expect, test } from "bun:test"
import { createRhythm, wrapPrompt } from "./rhythm"

const memory = () => {
  const values = new Map<string, string>()
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  }
}

test("the day's count is shared through storage and starts again tomorrow", () => {
  const storage = memory()
  const now = new Date(2026, 11, 26, 9).getTime()
  createRhythm(storage).countSent(now)
  createRhythm(storage).countSent(now)
  expect(createRhythm(storage).sentToday(now)).toBe(2)
  expect(createRhythm(storage).sentToday(now + 86_400_000)).toBe(0)
})

test("a broken record counts as empty", () => {
  const storage = memory()
  storage.setItem("tenon.command.rhythm", "{nope")
  expect(createRhythm(storage).read()).toEqual({})
})

test("tidied conversations are remembered up to a limit, newest kept", () => {
  const rhythm = createRhythm(memory())
  for (let index = 1; index <= 30; index++) rhythm.markTidied(`s${index}`, index, index)
  expect(Object.keys(rhythm.read().tidied ?? {})).toHaveLength(20)
  expect(rhythm.read().tidied?.s30).toBe(30)
})

test("the wrap-up lists only answered questions, as one line of data each", () => {
  const base = { id: "a", at: 1, sessionID: "s", title: "Lead", by: "me" }
  const prompt = wrapPrompt([
    { ...base, kind: "start", text: "go" },
    { ...base, kind: "answer", question: "Dash\n\nor slide?", text: "Dash", reason: "You said so", project: "Game" },
  ])
  expect(prompt.startsWith("[Tenon] ")).toBe(true)
  expect(prompt).toContain('{"project":"Game","question":"Dash or slide?","answer":"Dash","reason":"You said so"}')
  expect(prompt).not.toContain('"go"')
  expect(wrapPrompt([])).toContain("no agent questions")
})

test("the wrap-up keeps the day's latest answers and counts the rest", () => {
  const answers = Array.from({ length: 21 }, (_, index) => ({
    id: `a${index}`,
    at: 21 - index,
    kind: "answer" as const,
    sessionID: "s",
    title: "Lead",
    by: "me",
    question: `Question ${21 - index}?`,
  }))
  const prompt = wrapPrompt(answers)
  expect(prompt).toContain("Question 21?")
  expect(prompt).not.toContain('"Question 1?"')
  expect(prompt).toContain("1 earlier answers")
})

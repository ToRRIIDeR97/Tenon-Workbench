import { expect, test } from "bun:test"
import type { CommandTranscript } from "./command-centre"
import { followTurn, spokenAnswer, spokenTurn, type SpokenTurn } from "./spoken-turn"

const text = (id: string, value: string) => ({ id, type: "text", text: value })
const tool = { id: "tool", type: "tool" }
const reasoning = { id: "why", type: "reasoning", text: "thinking it over" }
const transcript = (parts: object[], completed?: number) =>
  ({
    message: {
      ses: [
        { id: "a0", role: "assistant", time: { created: 1, completed: 1 } },
        { id: "u1", role: "user", time: { created: 2 } },
        { id: "a1", role: "assistant", time: { created: 3, completed } },
      ],
    },
    part: { a0: [text("old", "Old reply")], u1: [text("ask", "(spoken) check my projects")], a1: parts },
    part_text_accum_delta: {},
  }) as unknown as CommandTranscript

test("text becomes an update once a tool follows it, and the answer leaves it out", () => {
  expect(spokenTurn(transcript([text("t1", "Checking")]), "ses", "a0").update).toBeUndefined()
  expect(spokenTurn(transcript([text("t1", "Checking."), reasoning, tool]), "ses", "a0")).toEqual({
    update: { id: "t1", text: "Checking." },
    answer: "Checking.",
    done: false,
  })
  const finished = transcript([text("t1", "Checking."), tool, reasoning, text("t2", "All idle.")], 4)
  expect(spokenTurn(finished, "ses", "a0")).toMatchObject({ answer: "All idle.", done: true })
  expect(spokenAnswer(finished, "a1")).toBe("All idle.")
})

test("earlier replies are never read again", () => {
  expect(spokenTurn(transcript([tool]), "ses", "a0")).toEqual({ update: undefined, answer: "", done: false })
  expect(spokenTurn(transcript([text("t1", "Hi.")], 4), "ses", "gone").answer).toBe("Hi.")
})

test("each update is said once, before the answer", async () => {
  const steps: SpokenTurn[] = [
    { answer: "", done: false },
    { update: { id: "t1", text: "Checking." }, answer: "Checking.", done: false },
    { update: { id: "t1", text: "Checking." }, answer: "", done: false },
    { update: { id: "t1", text: "Checking." }, answer: "All idle.", done: true },
  ]
  const said: (string | undefined)[] = []
  const answer = await followTurn({
    turn: () => (steps.length > 1 ? steps.shift()! : steps[0]!),
    working: () => false,
    waiting: () => true,
    say: async (update) => void said.push(update),
  })
  expect(said).toEqual(["Checking."])
  expect(answer).toBe("All idle.")
})

test("a silent agent is covered once, and stopping ends the wait", async () => {
  const said: (string | undefined)[] = []
  const until = Date.now() + 1_000
  const answer = await followTurn({
    turn: () => ({ answer: "", done: false }),
    working: () => true,
    waiting: () => Date.now() < until,
    say: async (update) => void said.push(update),
    quietWorkMs: 200,
  })
  expect(said).toEqual([undefined])
  expect(answer).toBeUndefined()
})

test("a reply that says nothing ends the wait", async () => {
  const began = Date.now()
  const answer = await followTurn({
    turn: () => ({ answer: "", done: true }),
    working: () => false,
    waiting: () => Date.now() - began < 4_000,
    say: async () => undefined,
  })
  expect(answer).toBeUndefined()
  expect(Date.now() - began).toBeLessThan(3_000)
})

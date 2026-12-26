import { expect, test } from "bun:test"
import { createEndpointer } from "./endpointer"
import { isAgentNotice, isQuietReply } from "./quiet"
import { asksQuestion, decideReach, type Presence } from "./reach-policy"
import { speechChunks } from "./voice"

test("a quiet reply is hidden while it streams, and real words that start the same are not", () => {
  for (const text of ["[", "[qui", "[quiet]", " [quiet]\n", "[Quiet].", ""]) expect(isQuietReply(text)).toBe(true)
  for (const text of ["[quiet] The build broke.", "Quiet day.", "[quietly]"]) expect(isQuietReply(text)).toBe(false)
})

test("only text that starts with the prefix is a notice", () => {
  expect(isAgentNotice("[Tenon] Check-in on task_id x")).toBe(true)
  expect(isAgentNotice("What does [Tenon] mean?")).toBe(false)
  expect(isAgentNotice("[Tenon]is odd")).toBe(false)
})

test("a question is a question mark at the end", () => {
  expect(asksQuestion("Dash or slide first?")).toBe(true)
  expect(asksQuestion('Ship it? "Yes" is my pick.')).toBe(false)
  expect(asksQuestion("Which one? ")).toBe(true)
  expect(asksQuestion("Ready?”")).toBe(true)
})

test("no situation draws over a full-screen app", () => {
  const flags = [false, true]
  for (const screen of ["full", "unknown"] as const)
    for (const game of flags)
      for (const micBusy of flags)
        for (const focused of flags)
          for (const voice of flags)
            for (const urgency of ["info", "attention", "error"] as const)
              for (const asks of flags) {
                const presence: Presence = { idleSeconds: 0, screen, game, micBusy, focused }
                const reach = decideReach({
                  message: { urgency, asks, brief: false },
                  presence,
                  hour: 14,
                  sentToday: 0,
                  voice,
                })
                expect(reach.surface).not.toBe("card")
              }
})

test("a noisy room still ends the answer, and one click of noise doesn't start it", () => {
  const noisy = createEndpointer(0)
  let state = "listening"
  let at = 0
  const push = (level: number, count: number) => {
    for (let index = 0; index < count && state === "listening"; index++) state = noisy.level(level, (at += 100))
  }
  push(0.03, 10)
  push(0.2, 15)
  push(0.03, 40)
  expect(state).toBe("done")

  const click = createEndpointer(0)
  let result = "listening"
  for (let index = 1; index <= 90 && result === "listening"; index++)
    result = click.level(index === 20 ? 0.3 : 0.002, index * 100)
  expect(result).toBe("silent")
})

test("the answer can't run for ever", () => {
  const endpointer = createEndpointer(0)
  let state = "listening"
  let at = 0
  while (state === "listening" && at < 300_000) state = endpointer.level(at % 400 === 0 ? 0.02 : 0.1, (at += 100))
  expect(state).toBe("done")
  expect(at).toBeLessThanOrEqual(61_000)
})

test("spoken text is split at sentences and bounded", () => {
  expect(speechChunks("The build is fixed. Dash or slide first?")).toEqual([
    "The build is fixed.",
    "Dash or slide first?",
  ])
  expect(speechChunks("Version 5.6 is out.")).toEqual(["Version 5.6 is out."])
  expect(speechChunks(`${"word ".repeat(400)}end.`).every((chunk) => chunk.length <= 400)).toBe(true)
  expect(speechChunks("```code only```")).toEqual([])
})

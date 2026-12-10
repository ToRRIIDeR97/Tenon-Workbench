import { describe, expect, test } from "bun:test"
import { needsYou } from "@/pages/activity-runs"
import { lastAskText } from "@/features/command-centre/command-centre"

const transcript = (messages: Array<{ id: string; role: "user" | "assistant"; text: string }>) =>
  ({
    message: {
      s1: messages.map((message) => ({
        id: message.id,
        role: message.role,
        sessionID: "s1",
        time: { created: 1, completed: 2 },
      })),
    },
    part: Object.fromEntries(
      messages.map((message) => [
        message.id,
        [{ id: `${message.id}p`, type: "text", text: message.text, messageID: message.id }],
      ]),
    ),
    part_text_accum_delta: {},
  }) as never

describe("needs you", () => {
  test("approvals and questions both count", () => {
    expect(needsYou({ permission: {}, question: {} } as never, "s1")).toBe(0)
    expect(needsYou({ permission: { s1: [{}] }, question: {} } as never, "s1")).toBe(1)
    expect(needsYou({ permission: {}, question: { s1: [{}, {}] } } as never, "s1")).toBe(2)
    expect(needsYou({ permission: { s1: [{}] }, question: { s1: [{}] } } as never, "s1")).toBe(2)
  })
})

describe("the card shows the exchange", () => {
  test("lastAskText is the thread's last user message on one line", () => {
    const data = transcript([
      { id: "m1", role: "user", text: "first" },
      { id: "m2", role: "assistant", text: "ok" },
      { id: "m3", role: "user", text: "Move the\nstandup to 9:30" },
      { id: "m4", role: "assistant", text: "Done" },
    ])
    expect(lastAskText(data, "s1")).toBe("Move the standup to 9:30")
    expect(lastAskText(data, undefined)).toBe("")
  })
})

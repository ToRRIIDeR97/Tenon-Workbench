import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as DateTime from "effect/DateTime"
import { EventV2 } from "@tenon/core/event"
import { SessionEvent } from "@tenon/core/session/event"
import { SessionMessageUpdater } from "@tenon/core/session/message-updater"
import { SessionMessage } from "@tenon/core/session/message"
import { SessionV2 } from "@tenon/core/session"

const sessionID = SessionV2.ID.make("ses_tool_background")

const run = () => {
  const state: SessionMessageUpdater.MemoryState = { messages: [] }
  const assistantMessageID = SessionMessage.ID.create()
  let clock = 0
  const send = (type: string, data: Record<string, unknown>) =>
    Effect.runSync(
      SessionMessageUpdater.update(SessionMessageUpdater.memory(state), {
        id: EventV2.ID.create(),
        type,
        data: { sessionID, timestamp: DateTime.makeUnsafe(++clock), assistantMessageID, ...data },
      } as unknown as SessionEvent.Event),
    )
  const tool = () => {
    const assistant = state.messages.find((message) => message.type === "assistant")
    const found = assistant?.type === "assistant" ? assistant.content.find((item) => item.type === "tool") : undefined
    return found?.type === "tool" ? found : undefined
  }
  send("session.next.step.started", { agent: "build", model: { id: "claude", providerID: "harness" } })
  send("session.next.tool.input.started", { callID: "toolu_1", name: "acp_execute" })
  send("session.next.tool.called", {
    callID: "toolu_1",
    tool: "acp_execute",
    input: { command: "bun test" },
    provider: { executed: true },
  })
  const success = () =>
    send("session.next.tool.success", {
      callID: "toolu_1",
      structured: {},
      content: [{ type: "text", text: "Command running in background" }],
      provider: { executed: true, metadata: { background: { state: "running" }, acp: { steps: [] } } },
    })
  const background = (state: string, exit?: number) =>
    send("session.next.tool.background", { callID: "toolu_1", state, ...(exit === undefined ? {} : { exit }) })
  return { tool, success, background }
}

describe("session.next.tool.background", () => {
  test("AC-5 is a durable session event", () => {
    expect(SessionEvent.Tool.Background.type).toBe("session.next.tool.background")
    expect(SessionEvent.DurableDefinitions.some((item) => item.type === "session.next.tool.background")).toBe(true)
  })

  test("AC-5 records the end of a background command on its completed tool", () => {
    const session = run()
    session.success()
    expect(session.tool()?.provider?.resultMetadata).toMatchObject({ background: { state: "running" } })
    session.background("failed", 2)
    expect(session.tool()?.state.status).toBe("completed")
    expect(session.tool()?.provider?.resultMetadata).toEqual({
      background: { state: "failed", exit: 2 },
      acp: { steps: [] },
    })
  })

  test("AC-5 keeps an end that arrived before the tool's success", () => {
    const session = run()
    session.background("completed", 0)
    session.success()
    expect(session.tool()?.state.status).toBe("completed")
    expect(session.tool()?.provider?.resultMetadata).toMatchObject({ background: { state: "completed", exit: 0 } })
  })
})

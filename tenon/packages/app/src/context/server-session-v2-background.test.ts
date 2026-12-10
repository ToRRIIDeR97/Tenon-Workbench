import { describe, expect, test } from "bun:test"
import type { OpenCodeEvent, SessionMessageInfo } from "@opencode-ai/client/promise"
import { createV2SessionReducer } from "./server-session-v2-reducer"
import { normalizeSessionMessages } from "@/utils/session-message"

const base = { created: 1, location: { directory: "/repo" }, durable: { aggregateID: "ses_1", seq: 1, version: 1 } }
const assistantMessageID = "msg_assistant"

const session = () => {
  const reducer = createV2SessionReducer()
  let messages: SessionMessageInfo[] = []
  const send = (type: string, data: object) => {
    const result = reducer.reduce(messages, {
      ...base,
      id: `evt_${type}`,
      type,
      data: { sessionID: "ses_1", timestamp: 10, assistantMessageID, ...data },
    } as OpenCodeEvent)
    if (result) messages = result.messages
  }
  const tool = () => {
    const part = (normalizeSessionMessages("ses_1", messages).parts.get(assistantMessageID) ?? []).find(
      (item) => item.type === "tool",
    )
    return part?.type === "tool" ? part : undefined
  }
  send("session.next.prompted", { messageID: "msg_user", prompt: { text: "run the tests" } })
  send("session.next.step.started", { agent: "build", model: { id: "claude", providerID: "harness" } })
  send("session.next.tool.input.started", { callID: "toolu_1", name: "acp_execute" })
  send("session.next.tool.called", {
    callID: "toolu_1",
    tool: "acp_execute",
    input: { command: "bun test" },
    provider: { executed: true },
  })
  const success = (metadata: object) =>
    send("session.next.tool.success", {
      callID: "toolu_1",
      structured: {},
      content: [{ type: "text", text: "Command running in background" }],
      provider: { executed: true, metadata },
    })
  const background = (state: string, exit?: number) =>
    send("session.next.tool.background", { callID: "toolu_1", state, ...(exit === undefined ? {} : { exit }) })
  return { tool, success, background }
}

describe("v2 session reducer: background commands", () => {
  test("AC-5 shows a backgrounded command as running, then ended with its exit code", () => {
    const thread = session()
    thread.success({ background: { state: "running" } })
    expect(thread.tool()?.state).toMatchObject({ status: "completed", metadata: { background: { state: "running" } } })
    thread.background("failed", 1)
    expect(thread.tool()?.state).toMatchObject({
      status: "completed",
      metadata: { background: { state: "failed", exit: 1 }, exit: 1 },
    })
  })

  test("AC-5 keeps an end that arrived before the tool's success", () => {
    const thread = session()
    thread.background("completed", 0)
    thread.success({ background: { state: "running" } })
    expect(thread.tool()?.state).toMatchObject({ metadata: { background: { state: "completed", exit: 0 }, exit: 0 } })
  })

  test("AC-7 exposes a foreground command's exit code", () => {
    const thread = session()
    thread.success({ acp: { exit: 4 } })
    expect(thread.tool()?.state).toMatchObject({ status: "completed", metadata: { exit: 4 } })
    const state = thread.tool()?.state
    expect(state?.status === "completed" ? state.metadata : undefined).not.toHaveProperty("background")
  })
})

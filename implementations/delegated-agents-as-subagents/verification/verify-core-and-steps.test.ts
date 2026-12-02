import { describe, expect, test } from "bun:test"
import type { ToolPart } from "@opencode-ai/sdk/v2"
import { AcpHarness } from "../../../tenon/packages/core/src/harness/acp"
import { delegationOf, stepOf, tenonCall } from "../../../tenon/packages/session-ui/src/components/step-kind"

const update = (value: Record<string, unknown>) => ({ method: "session/update", params: { sessionId: "s1", update: value } })

const part = (tool: string, input: Record<string, unknown>, status = "running", output = "") =>
  ({
    id: "p",
    sessionID: "ses_lead",
    messageID: "m",
    type: "tool",
    callID: "c",
    tool,
    state:
      status === "error"
        ? { status, input, error: "boom", time: { start: 1, end: 2 } }
        : { status, input, output, title: "", metadata: {}, time: { start: 1, end: 2 } },
  }) as unknown as ToolPart

describe("V-1 ACP naming boundaries (AC-1)", () => {
  test("the pre-rename server name is still recognised", () => {
    const state = AcpHarness.acpState()
    const events = [
      update({ sessionUpdate: "tool_call", toolCallId: "x", title: "mcp__second_brain_os__notes_write", kind: "other", status: "in_progress", rawInput: { path: "a.md" } }),
    ].flatMap((n) => AcpHarness.parseAcpNotification(n, "s1", state))
    expect(events.find((e) => e.type === "tool-call")).toMatchObject({ name: "tenon_notes_write" })
  })

  test("a native subagent is still acp_subagent", () => {
    const state = AcpHarness.acpState()
    const events = [
      update({ sessionUpdate: "tool_call", toolCallId: "y", name: "task", kind: "think", status: "in_progress", rawInput: { description: "Map" } }),
    ].flatMap((n) => AcpHarness.parseAcpNotification(n, "s1", state))
    expect(events.find((e) => e.type === "tool-call")).toMatchObject({ name: "acp_subagent" })
  })
})

describe("V-2 classification boundaries (AC-2..AC-5)", () => {
  test("ask_user with questions stays a question", () => {
    const input = { questions: [{ question: "Which DB?", header: "DB", options: [] }] }
    expect(stepOf(part("tenon_ask_user", input))).toEqual({ kind: "question", target: "Which DB?" })
  })

  test("the legacy Codex server name and a blank title", () => {
    expect(tenonCall("mcp_tool_call", { server: "second_brain_os", tool: "project_lead", arguments: { project_id: "p", goal: "g" } })?.name).toBe("project_lead")
    expect(stepOf(part("delegate_task", { agent: "codex", task: "  Do it  ", title: "  " }))).toEqual({ kind: "subagent", target: "Do it" })
  })

  test("Codex arguments may be missing", () => {
    expect(stepOf(part("mcp_tool_call", { server: "tenon", tool: "delegate_task" }))).toEqual({ kind: "subagent" })
  })
})

describe("V-3 delegation output boundaries (AC-6)", () => {
  test("a failed call has no child; output with text around the JSON still parses", () => {
    expect(delegationOf(part("delegate_task", { agent: "codex", task: "x" }, "error"))?.sessionID).toBeUndefined()
    const wrapped = `Result:\n${JSON.stringify({ taskID: "ses_w", status: "completed" }, null, 2)}\n`
    expect(delegationOf(part("tenon_delegate_task", { agent: "codex", task: "x" }, "completed", wrapped))?.sessionID).toBe("ses_w")
    expect(delegationOf(part("delegate_task", { agent: "codex", task: "x" }, "completed", "not json"))?.sessionID).toBeUndefined()
  })

  test("project calls are threads with their project", () => {
    expect(delegationOf(part("delegate_to_project", { project_id: "p9", agent: "codex", task: "x" }))).toEqual({
      via: "thread",
      tool: "delegate_to_project",
      title: "x",
      agent: "codex",
      project: "p9",
    })
  })
})

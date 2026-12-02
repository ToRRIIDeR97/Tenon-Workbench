import { describe, expect, test } from "bun:test"
import { AcpHarness } from "../../../tenon/packages/core/src/harness/acp"

const update = (value: Record<string, unknown>) => ({
  method: "session/update",
  params: { sessionId: "s1", update: value },
})

const callName = (first: Record<string, unknown>) => {
  const state = AcpHarness.acpState()
  const events = [
    update({ sessionUpdate: "tool_call", toolCallId: "t1", status: "pending", ...first }),
    update({
      sessionUpdate: "tool_call_update",
      toolCallId: "t1",
      status: "in_progress",
      rawInput: { agent: "codex", task: "Fix the tests", title: "Fix flaky tests" },
    }),
  ].flatMap((notification) => AcpHarness.parseAcpNotification(notification, "s1", state))
  const call = events.find((event) => event.type === "tool-call") as { name: string; input: Record<string, unknown> }
  return call
}

describe("AC-1 ACP calls to Tenon tools keep a Tenon tool name", () => {
  test("Claude Code's mcp__tenon__ name", () => {
    const call = callName({
      title: "mcp__tenon__delegate_task",
      kind: "other",
      _meta: { claudeCode: { toolName: "mcp__tenon__delegate_task" } },
    })
    expect(call.name).toBe("tenon_delegate_task")
    expect(call.input.title).toBe("Fix flaky tests")
  })

  test("OpenCode's tenon_ title", () => {
    expect(callName({ title: "tenon_project_lead", kind: "other" }).name).toBe("tenon_project_lead")
  })

  test("a title that names the tenon MCP server", () => {
    expect(callName({ title: "delegate_task (tenon MCP Server)", kind: "other" }).name).toBe("tenon_delegate_task")
  })

  test("other MCP servers keep the ACP kind name", () => {
    expect(callName({ title: "mcp__github__delegate_task", kind: "other" }).name).toBe("acp_other")
  })
})

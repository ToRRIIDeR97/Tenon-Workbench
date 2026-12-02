import { describe, expect, test } from "bun:test"
import type { ToolPart } from "@opencode-ai/sdk/v2"
import { delegationOf, stepOf, tenonCall } from "../../../tenon/packages/session-ui/src/components/step-kind"

const part = (tool: string, input: Record<string, unknown>, status = "running", output = "") =>
  ({
    id: `prt_${tool}`,
    sessionID: "ses_lead",
    messageID: "msg",
    type: "tool",
    callID: "call",
    tool,
    state: { status, input, output, title: "", metadata: {}, time: { start: 1_000, end: 2_000 } },
  }) as unknown as ToolPart

const delegate = { agent: "codex", task: "Fix the flaky tests\nThey fail on CI", title: "Fix flaky tests" }

describe("AC-2 a Tenon call is recognised in every harness's form", () => {
  test("native, tenon_, mcp__tenon__ and Codex forms", () => {
    expect(tenonCall("delegate_task", delegate)).toEqual({ name: "delegate_task", args: delegate })
    expect(tenonCall("tenon_delegate_task", delegate)).toEqual({ name: "delegate_task", args: delegate })
    expect(tenonCall("acp_other", { ...delegate, title: "mcp__tenon__delegate_task" })?.name).toBe("delegate_task")
    expect(tenonCall("mcp_tool_call", { server: "tenon", tool: "delegate_task", arguments: delegate })).toEqual({
      name: "delegate_task",
      args: delegate,
    })
  })

  test("other tools are not Tenon calls", () => {
    expect(tenonCall("bash", { command: "ls" })).toBeUndefined()
    expect(tenonCall("mcp_tool_call", { server: "github", tool: "delegate_task", arguments: {} })).toBeUndefined()
  })
})

describe("AC-3 delegate_task is a subagent named by its title", () => {
  test("in each harness form", () => {
    const expected = { kind: "subagent", target: "Fix flaky tests" }
    expect(stepOf(part("delegate_task", delegate))).toEqual(expected)
    expect(stepOf(part("tenon_delegate_task", delegate))).toEqual(expected)
    expect(stepOf(part("mcp_tool_call", { server: "tenon", tool: "delegate_task", arguments: delegate }))).toEqual(
      expected,
    )
  })

  test("without a title it is named by the task's first line", () => {
    expect(stepOf(part("delegate_task", { agent: "codex", task: "Fix the flaky tests\nmore" }))).toEqual({
      kind: "subagent",
      target: "Fix the flaky tests",
    })
  })
})

describe("AC-4 Command Centre thread tools start threads", () => {
  test("project_lead, delegate_to_project and thread_start", () => {
    expect(stepOf(part("tenon_project_lead", { project_id: "p1", goal: "Ship sync", title: "Ship sync" }))).toEqual({
      kind: "thread",
      target: "Ship sync",
    })
    expect(stepOf(part("delegate_to_project", { project_id: "p1", ...delegate })).kind).toBe("thread")
    expect(stepOf(part("thread_start", { project: "p1", prompt: "Plan it", title: "Plan" })).kind).toBe("thread")
  })
})

describe("AC-5 other Tenon tools read as Tenon", () => {
  test("notes_write", () => {
    expect(stepOf(part("tenon_notes_write", {}))).toEqual({ kind: "mcp", target: "Tenon · notes_write" })
  })
})

describe("AC-6 a delegation names its child thread once the tool reports it", () => {
  test("delegate_task output's taskID", () => {
    const output = JSON.stringify({ taskID: "ses_child", agent: "codex", status: "running" }, null, 2)
    expect(delegationOf(part("delegate_task", delegate, "completed", output))).toEqual({
      via: "agent",
      tool: "delegate_task",
      title: "Fix flaky tests",
      agent: "codex",
      sessionID: "ses_child",
    })
  })

  test("thread_start output's threadId and a call still running", () => {
    const output = JSON.stringify({ threadId: "ses_new", title: "Plan", project: "Sync" })
    expect(delegationOf(part("thread_start", { prompt: "Plan it" }, "completed", output))?.sessionID).toBe("ses_new")
    expect(delegationOf(part("tenon_project_lead", { project_id: "p1", goal: "Go" }))?.sessionID).toBeUndefined()
    expect(delegationOf(part("bash", { command: "ls" }))).toBeUndefined()
  })
})

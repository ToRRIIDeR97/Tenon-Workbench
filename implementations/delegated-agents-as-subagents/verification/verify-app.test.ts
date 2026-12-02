import { describe, expect, test } from "bun:test"
import type { ToolPart } from "@opencode-ai/sdk/v2"
import { laneHarness, subagentLanes, taskSessionID, visibleLanes } from "../../../tenon/packages/app/src/components/session/subagent-lane"
import { threadCards } from "../../../tenon/packages/app/src/components/session/delegated-threads"
import { harnessBrandColor, harnessLogo } from "../../../tenon/packages/app/src/components/harness-logo"
import { isTerminalTask } from "../../../tenon/packages/app/src/components/session/background-tasks"

const part = (id: string, tool: string, input: Record<string, unknown>, status = "completed", output = "") =>
  ({
    id,
    sessionID: "ses_lead",
    messageID: "m",
    type: "tool",
    callID: id,
    tool,
    state:
      status === "error"
        ? { status, input, error: "boom", time: { start: 5, end: 6 } }
        : { status, input, output, title: "", metadata: {}, time: { start: 5, end: 6 } },
  }) as unknown as ToolPart

describe("V-4 lane boundaries (AC-7..AC-9)", () => {
  test("a native subagent ignores child status lookups", () => {
    const [lane] = subagentLanes([part("n", "task", { description: "Map" }, "completed")], undefined, () => "busy")
    expect(lane?.running).toBe(false)
  })

  test("a failed delegation is not running and not kept after the turn", () => {
    const lanes = subagentLanes([part("f", "delegate_task", { agent: "codex", task: "x" }, "error")], undefined, () => undefined)
    expect(lanes[0]?.running).toBe(false)
    expect(lanes[0]?.failed).toBe(true)
    expect(visibleLanes(lanes, false)).toEqual([])
  })

  test("a delegation still being called counts as running with no child yet", () => {
    const [lane] = subagentLanes([part("r", "delegate_task", { agent: "codex", task: "x" }, "running")], undefined, () => undefined)
    expect(lane?.running).toBe(true)
    expect(laneHarness(lane!.part)).toBe("codex")
  })

  test("title matching ignores other threads' children and archived ones", () => {
    const sessions = [
      { id: "ses_a", parentID: "ses_other", title: "Fix" },
      { id: "ses_b", parentID: "ses_lead", title: "Fix", time: { archived: 9 } },
    ]
    expect(taskSessionID(part("q", "delegate_task", { agent: "codex", task: "x", title: "Fix" }, "running"), sessions)).toBeUndefined()
  })
})

describe("V-5 thread card boundaries (AC-10, AC-11)", () => {
  test("a reported thread not yet synced uses the call's title and its live state", () => {
    const cards = threadCards(
      [part("a", "delegate_to_project", { project_id: "p1", agent: "codex", task: "Write docs", title: "Docs" }, "completed", JSON.stringify({ taskID: "ses_z" }))],
      { session: () => undefined, state: () => "running" },
    )
    expect(cards).toEqual([{ partID: "a", sessionID: "ses_z", title: "Docs", verb: "started", state: "running" }])
  })

  test("an idle thread is done; the Codex form is a thread too", () => {
    const cards = threadCards(
      [part("b", "mcp_tool_call", { server: "tenon", tool: "project_lead", arguments: { project_id: "p1", goal: "Go" } }, "completed", JSON.stringify({ taskID: "ses_y" }))],
      { session: () => ({ title: "Lead", directory: "/w/projects/Alpha/", time: { created: 5 } }), state: () => "idle" },
    )
    expect(cards[0]).toMatchObject({ sessionID: "ses_y", project: "Alpha", verb: "started", state: "done" })
  })
})

describe("V-6 adjacent consumers and colours (AC-1, AC-12)", () => {
  test("an ACP terminal_start named tenon_terminal_start is still a terminal task", () => {
    expect(isTerminalTask(part("t", "tenon_terminal_start", { command: "bun dev" }))).toBe(true)
  })

  test("Gemini has a colour; Tenon, OpenCode and letters do not", () => {
    expect(harnessBrandColor(harnessLogo({ id: "gemini", name: "Gemini CLI" }))).toBeDefined()
    expect(harnessBrandColor(harnessLogo({ id: "opencode", name: "Tenon" }))).toBeUndefined()
    expect(harnessBrandColor(harnessLogo({ id: "x", name: "Zed" }))).toBeUndefined()
  })
})

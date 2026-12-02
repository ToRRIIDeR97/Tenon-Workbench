import { describe, expect, test } from "bun:test"
import type { ToolPart } from "@opencode-ai/sdk/v2"
import {
  laneHarness,
  subagentLanes,
  taskSessionID,
  visibleLanes,
} from "../../../tenon/packages/app/src/components/session/subagent-lane"

const part = (tool: string, input: Record<string, unknown>, status = "running", output = "") =>
  ({
    id: `prt_${tool}_${status}`,
    sessionID: "ses_lead",
    messageID: "msg",
    type: "tool",
    callID: "call",
    tool,
    state: { status, input, output, title: "", metadata: {}, time: { start: 1_000, end: 2_000 } },
  }) as unknown as ToolPart

const delegate = { agent: "codex", task: "Fix the flaky tests", title: "Fix flaky tests" }
const reported = JSON.stringify({ taskID: "ses_child", agent: "codex", status: "running" })

describe("AC-7 a delegated task is a subagent lane that follows its child thread", () => {
  test("it is listed with native subagents", () => {
    const lanes = subagentLanes([part("task", { description: "Map auth" }), part("tenon_delegate_task", delegate)])
    expect(lanes.map((lane) => lane.part.tool)).toEqual(["task", "tenon_delegate_task"])
  })

  test("it stays running while the child thread is busy after the tool returned", () => {
    const done = part("delegate_task", delegate, "completed", reported)
    const [busy] = subagentLanes([done], undefined, (id) => (id === "ses_child" ? "busy" : undefined))
    expect(busy?.running).toBe(true)
    const [idle] = subagentLanes([done], undefined, () => "idle")
    expect(idle?.running).toBe(false)
  })

  test("its steps come from the child thread", () => {
    const steps = [{ tool: "bash", title: "bun test", status: "completed" }]
    const [lane] = subagentLanes([part("delegate_task", delegate, "completed", reported)], (item) =>
      taskSessionID(item) === "ses_child" ? steps : undefined,
    )
    expect(lane?.steps).toEqual(steps)
  })

  test("its harness is the delegate's, not the thread's", () => {
    expect(laneHarness(part("delegate_task", delegate))).toBe("codex")
    expect(laneHarness(part("task", { description: "Map auth" }))).toBeUndefined()
  })
})

describe("AC-8 a running delegated lane stays visible after the turn ends", () => {
  test("only delegated lanes still running are kept once the turn is over", () => {
    const lanes = subagentLanes(
      [
        part("task", { description: "Map auth" }, "completed"),
        part("delegate_task", delegate, "completed", reported),
        part("delegate_task", { ...delegate, title: "Done one" }, "completed", JSON.stringify({ taskID: "ses_x" })),
      ],
      undefined,
      (id) => (id === "ses_child" ? "busy" : "idle"),
    )
    expect(visibleLanes(lanes, true).length).toBe(3)
    expect(visibleLanes(lanes, false).map((lane) => taskSessionID(lane.part))).toEqual(["ses_child"])
  })
})

describe("AC-9 the delegated child opens in the Agents panel", () => {
  test("taskSessionID finds the child from the output, or by title while the call runs", () => {
    expect(taskSessionID(part("delegate_task", delegate, "completed", reported))).toBe("ses_child")
    const sessions = [
      { id: "ses_other", parentID: "ses_lead", title: "Something else" },
      { id: "ses_match", parentID: "ses_lead", title: "Fix flaky tests" },
    ]
    expect(taskSessionID(part("delegate_task", delegate), sessions)).toBe("ses_match")
    expect(taskSessionID(part("task", { description: "x" }, "completed"))).toBeUndefined()
  })
})

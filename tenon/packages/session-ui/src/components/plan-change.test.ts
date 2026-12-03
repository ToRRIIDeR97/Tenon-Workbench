import { describe, expect, test } from "bun:test"
import type { ToolPart } from "@opencode-ai/sdk/v2"
import { planChange, planOf, samePlan, stepOf, type PlanTask } from "./step-kind"

const tool = (name: string, input: Record<string, unknown>) =>
  ({
    id: "p1",
    sessionID: "s",
    messageID: "m",
    type: "tool",
    callID: "c",
    tool: name,
    state: { status: "completed", input, output: "", title: "", metadata: {}, time: { start: 0, end: 1 } },
  }) as ToolPart

const plan = (...tasks: [string, PlanTask["status"]][]) => tasks.map(([content, status]) => ({ content, status }))

describe("task updates in the thread", () => {
  test("reads a plan from todowrite and from an ACP plan tool named by its title", () => {
    expect(planOf(tool("todowrite", { todos: [{ content: "Build", status: "in_progress" }] }))).toEqual(
      plan(["Build", "in_progress"]),
    )
    const steps = tool("acp_other", {
      title: "Run update_steps",
      steps: [
        { step: "Freeze", status: "done" },
        { title: "Wave 1", status: "inprogress" },
      ],
    })
    expect(planOf(steps)).toEqual(plan(["Freeze", "completed"], ["Wave 1", "in_progress"]))
    expect(stepOf(steps).kind).toBe("todo")
    expect(planOf(tool("acp_other", { title: "Run mcp_tenon_threads_list", todos: [] }))).toBeUndefined()
    expect(planOf(tool("bash", { command: "ls" }))).toBeUndefined()
  })

  test("names what just finished, with the count", () => {
    const first = plan(["A", "in_progress"], ["B", "pending"], ["C", "pending"])
    expect(planChange(undefined, first)).toEqual({ kind: "planned", tasks: [], done: 0, total: 3 })
    expect(planChange(first, plan(["A", "completed"], ["B", "in_progress"], ["C", "pending"]))).toEqual({
      kind: "completed",
      tasks: ["A"],
      done: 1,
      total: 3,
    })
    expect(planChange(first, plan(["A", "completed"], ["B", "completed"], ["C", "in_progress"])).tasks).toEqual([
      "A",
      "B",
    ])
    expect(planChange(plan(["A", "pending"]), plan(["A", "in_progress"])).kind).toBe("started")
    expect(planChange(first, plan(["X", "pending"])).kind).toBe("planned")
    expect(planChange(first, plan(["A", "in_progress"], ["B", "pending"])).kind).toBe("updated")
  })

  test("a repeated plan is the same plan", () => {
    expect(samePlan(plan(["A", "pending"]), plan(["A", "pending"]))).toBe(true)
    expect(samePlan(plan(["A", "pending"]), plan(["A", "completed"]))).toBe(false)
    expect(samePlan(undefined, plan(["A", "pending"]))).toBe(false)
  })
})

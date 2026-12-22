import { describe, expect, test } from "bun:test"
import type { Message, Part, ToolPart } from "@opencode-ai/sdk/v2"
import { runningOverview, taskStatus, threadBackgroundTasks } from "./background-tasks"
import { BACKGROUND_LIMIT_MS, subagentRunning, workingInBackground } from "./subagent-lane"

const user = (id: string) => ({ id, role: "user", time: { created: 1 } }) as unknown as Message
const assistant = (id: string, parentID: string) =>
  ({ id, role: "assistant", parentID, modelID: "model-a", time: { created: 2 } }) as unknown as Message
const tool = (id: string, name: string, state: Record<string, unknown>) =>
  ({ id, type: "tool", tool: name, state: { input: {}, ...state } }) as unknown as ToolPart

const tasksOf = (parts: Part[]) =>
  threadBackgroundTasks([user("u1"), assistant("a1", "u1")], (id) => (id === "a1" ? parts : undefined))

describe("runningOverview", () => {
  test("an empty thread has nothing running", () => {
    expect(runningOverview([])).toEqual({ total: 0, running: 0, done: 0, commands: [] })
  })

  test("ignores ordinary bash tool calls and counts terminal_start and subagent tasks", () => {
    const overview = runningOverview(
      tasksOf([
        tool("cmd-done", "bash", {
          status: "completed",
          output: "",
          time: { start: Date.now(), end: Date.now() },
          input: { command: "bun run lint" },
          metadata: { exit: 0 },
        }),
        tool("cmd-live", "bash", { status: "running", time: { start: 3 }, input: { command: "bun run dev" } }),
        tool("term-done", "terminal_start", {
          status: "completed",
          output: "started pty_done",
          time: { start: 1, end: 2 },
          input: { command: "bun run watch" },
          metadata: { terminalId: "pty_done" },
        }),
        tool("term-live", "terminal_start", {
          status: "completed",
          output: "started pty_live",
          time: { start: 3, end: 4 },
          input: { command: "bun run dev" },
          metadata: { terminalId: "pty_live" },
        }),
        tool("agent-live", "task", { status: "running", time: { start: 4 }, input: { description: "Explore" } }),
      ]),
      new Set(["pty_live"]),
    )
    expect(overview.total).toBe(3)
    expect(overview.running).toBe(2)
    expect(overview.done).toBe(1)
    expect(overview.commands.map((task) => task.part.id)).toEqual(["term-live"])
  })

  test("a terminal command counts as running only while its terminal is open", () => {
    const tasks = tasksOf([
      tool("term", "terminal_start", {
        status: "completed",
        output: "started pty_abc123",
        time: { start: 1, end: 2 },
        input: { command: "bun run dev" },
        metadata: { terminalId: "pty_abc123" },
      }),
    ])
    expect(runningOverview(tasks, new Set(["pty_abc123"])).commands.map((task) => task.part.id)).toEqual(["term"])
    expect(runningOverview(tasks, new Set()).commands).toEqual([])
    expect(runningOverview(tasks, new Set()).done).toBe(1)
  })
})

describe("a subagent sent to work in the background", () => {
  const launchedAt = Date.now()
  const launched = (background: Record<string, unknown>) =>
    tool("p1", "acp_subagent", {
      status: "completed",
      input: { description: "Stress the US-fade candidate", background: true },
      output: "The subagent is working in the background (sessionID: ses_bg1).",
      metadata: { background },
      time: { start: launchedAt, end: launchedAt + 1 },
    })

  test("runs until its child ends, not when the launch call returns", () => {
    expect(subagentRunning(launched({ state: "running" }))).toBe(true)
    expect(taskStatus(launched({ state: "running" }))).toBe("running")
    expect(subagentRunning(launched({ state: "completed" }))).toBe(false)
    expect(taskStatus(launched({ state: "completed" }))).toBe("done")
    expect(taskStatus(launched({ state: "stopped" }))).toBe("stopped")
  })

  test("stops counting as running at the one-hour limit, so a lost end can't run forever", () => {
    const part = launched({ state: "running" })
    expect(workingInBackground(part, launchedAt + BACKGROUND_LIMIT_MS - 1)).toBe(true)
    expect(workingInBackground(part, launchedAt + BACKGROUND_LIMIT_MS)).toBe(false)
  })
})

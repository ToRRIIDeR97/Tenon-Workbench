import { describe, expect, test } from "bun:test"
import type { ToolPart } from "@opencode-ai/sdk/v2"
import { commandExit, stopTarget, taskElapsed, taskStatus } from "./background-tasks"

const harnessCommand = (metadata: Record<string, unknown>, input: Record<string, unknown> = {}) =>
  ({
    id: "toolu_1",
    type: "tool",
    tool: "acp_execute",
    state: {
      status: "completed",
      input: { command: "bun test", ...input },
      output: "Command running in background",
      metadata,
      time: { start: 1_000, end: 1_100 },
    },
  }) as unknown as ToolPart

describe("background commands from ACP harnesses", () => {
  test("AC-7 a command still running in the background shows as running with no stop target", () => {
    const part = harnessCommand({ background: { state: "running" } })
    expect(taskStatus(part)).toBe("running")
    expect(taskElapsed(part, 5_000)).toBe(4_000)
    expect(stopTarget({ kind: "command", part }, "ses_1")).toBeUndefined()
  })

  test("AC-7 an ended background command shows its outcome and exit code", () => {
    expect(taskStatus(harnessCommand({ background: { state: "completed", exit: 0 }, exit: 0 }))).toBe("done")
    expect(taskStatus(harnessCommand({ background: { state: "completed" } }))).toBe("done")
    expect(taskStatus(harnessCommand({ background: { state: "failed", exit: 2 }, exit: 2 }))).toBe("failed")
    expect(taskStatus(harnessCommand({ background: { state: "stopped" } }))).toBe("stopped")
    expect(commandExit(harnessCommand({ background: { state: "failed", exit: 2 } }))).toBe(2)
  })

  test("AC-7 a harness command whose Tenon terminal is still live shows as running", () => {
    const part = harnessCommand({}, { terminalId: "pty_acp_1" })
    expect(taskStatus(part)).toBe("done")
    expect(taskStatus(part, new Set(["pty_acp_1"]))).toBe("running")
    expect(stopTarget({ kind: "command", part }, "ses_1", new Set(["pty_acp_1"]))).toEqual({
      terminalID: "pty_acp_1",
      scope: "terminal",
    })
  })
})

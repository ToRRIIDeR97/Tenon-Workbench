import { describe, expect, test } from "bun:test"
import type { Part, ToolPart } from "@opencode-ai/sdk/v2"
import { threadCards } from "../../../tenon/packages/app/src/components/session/delegated-threads"
import { harnessBrandColor, harnessLogo } from "../../../tenon/packages/app/src/components/harness-logo"

const part = (id: string, tool: string, input: Record<string, unknown>, status = "completed", output = "") =>
  ({
    id,
    sessionID: "ses_cc",
    messageID: "msg",
    type: "tool",
    callID: id,
    tool,
    state: { status, input, output, title: "", metadata: {}, time: { start: 10_000, end: 12_000 } },
  }) as unknown as ToolPart

const sessions: Record<string, { title: string; directory: string; harnessInstanceID?: string; time: { created: number } }> = {
  ses_new: { title: "Sync lead", directory: "C:\\work\\projects\\Mobile Sync", harnessInstanceID: "codex", time: { created: 10_500 } },
  ses_old: { title: "Docs lead", directory: "/work/projects/Docs", harnessInstanceID: "claude-code", time: { created: 1_000 } },
}

const lookup = {
  session: (id: string) => sessions[id],
  state: (id: string) => (id === "ses_new" ? ("running" as const) : id === "ses_old" ? ("approval" as const) : ("idle" as const)),
}

describe("AC-10 Command Centre thread tools become thread cards", () => {
  test("a new lead is started, a reused lead is sent to, with project and harness", () => {
    const parts: Part[] = [
      part("a", "tenon_project_lead", { project_id: "p1", goal: "Ship" }, "completed", JSON.stringify({ taskID: "ses_new" })),
      part("b", "project_lead", { project_id: "p2", goal: "Docs" }, "completed", JSON.stringify({ taskID: "ses_old" })),
      part("c", "bash", { command: "ls" }),
      part("d", "delegate_task", { agent: "codex", task: "x" }, "completed", JSON.stringify({ taskID: "ses_child" })),
    ]
    expect(threadCards(parts, lookup)).toEqual([
      { partID: "a", sessionID: "ses_new", title: "Sync lead", project: "Mobile Sync", harness: "codex", verb: "started", state: "running" },
      { partID: "b", sessionID: "ses_old", title: "Docs lead", project: "Docs", harness: "claude-code", verb: "sent", state: "needs" },
    ])
  })

  test("delegate_to_project and thread_start always start a thread", () => {
    const cards = threadCards(
      [part("e", "thread_start", { prompt: "Plan", title: "Plan" }, "completed", JSON.stringify({ threadId: "ses_old" }))],
      lookup,
    )
    expect(cards[0]?.verb).toBe("started")
  })
})

describe("AC-11 a thread card shows the call's state before the thread exists", () => {
  test("pending while the call runs, failed when it errors", () => {
    const running = part("f", "project_lead", { project_id: "p1", goal: "Go", title: "Go lead" }, "running")
    const failed = { ...part("g", "project_lead", { project_id: "p1", goal: "Go" }), state: { status: "error", input: { project_id: "p1", goal: "Go" }, error: "No Project p1", time: { start: 1, end: 2 } } } as unknown as ToolPart
    expect(threadCards([running, failed], lookup)).toEqual([
      { partID: "f", title: "Go lead", verb: "started", state: "pending" },
      { partID: "g", title: "p1", verb: "started", state: "failed" },
    ])
  })
})

describe("AC-12 harness logos keep their brand colour", () => {
  test("Claude is orange, OpenAI stays monochrome", () => {
    expect(harnessBrandColor(harnessLogo({ id: "claude-code", name: "Claude Code" }))).toBe("#D97757")
    expect(harnessBrandColor(harnessLogo({ id: "codex", name: "Codex" }))).toBeUndefined()
    expect(harnessLogo({ id: "antigravity", name: "Antigravity" })).toEqual({ kind: "brand", id: "antigravity" })
  })
})

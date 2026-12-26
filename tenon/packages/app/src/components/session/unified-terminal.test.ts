import { describe, expect, test } from "bun:test"
import type { ToolPart } from "@opencode-ai/sdk/v2"
import { commandOutput, stopTarget, terminalID, type BackgroundTask } from "./background-tasks"
import {
  commandSource,
  resolveSelectedCommand,
  terminalOpenTarget,
  terminalSections,
  unifiedCommands,
} from "./unified-terminal"

function makePart(id: string, tool: string, state: ToolPart["state"]): ToolPart {
  return {
    id,
    sessionID: "ses_1",
    messageID: "msg_1",
    type: "tool",
    callID: `call_${id}`,
    tool,
    state,
  }
}

describe("unified terminal model", () => {
  test("links terminal IDs across terminal_start and ACP execute parts", () => {
    const started = makePart("p1", "tenon_terminal_start", {
      status: "completed",
      input: { command: "bun run dev" },
      output: '{"terminalId":"pty_1"}',
      title: "terminal_start",
      metadata: { terminalId: "pty_1" },
      time: { start: 100, end: 110 },
    })
    const acp = makePart("p2", "acp_execute", {
      status: "completed",
      input: { command: "bun test" },
      output: "ok",
      title: "bun test",
      metadata: { acp: { terminalId: "pty_2" } },
      time: { start: 200, end: 250 },
    })
    const acpRunning = makePart("p3", "acp_execute", {
      status: "running",
      input: { command: "bun run build", terminalId: "pty_3" },
      time: { start: 300 },
    })

    expect(terminalID(started)).toBe("pty_1")
    expect(terminalID(acp)).toBe("pty_2")
    expect(terminalID(acpRunning)).toBe("pty_3")
  })

  test("commandOutput prefers live PTY scrollback when available", () => {
    const started = makePart("p1", "terminal_start", {
      status: "completed",
      input: { command: "bun run dev" },
      output: '{"terminalId":"pty_1"}',
      title: "terminal_start",
      metadata: { terminalId: "pty_1" },
      time: { start: 100, end: 110 },
    })
    expect(commandOutput(started, (id) => (id === "pty_1" ? "\u001b[32mready on :3000\u001b[0m" : undefined))).toBe(
      "ready on :3000",
    )
  })

  test("unifiedCommands merges Tenon PTYs and harness commands with sources and open targets", () => {
    const devServer: BackgroundTask = {
      kind: "command",
      turn: 1,
      harness: "claude-code",
      part: makePart("p_pty", "tenon_terminal_start", {
        status: "completed",
        input: { command: "bun run dev" },
        output: '{"terminalId":"pty_live"}',
        title: "terminal_start",
        metadata: { terminalId: "pty_live" },
        time: { start: 100, end: 105 },
      }),
    }
    const codexCmd: BackgroundTask = {
      kind: "command",
      turn: 1,
      harness: "codex",
      part: makePart("p_codex", "command_execution", {
        status: "running",
        input: { command: "bun run typecheck" },
        metadata: { output: "checking packages..." },
        time: { start: 200 },
      }),
    }
    const defaultBash: BackgroundTask = {
      kind: "command",
      turn: 1,
      part: makePart("p_bash", "bash", {
        status: "completed",
        input: { command: "git status" },
        output: "On branch feat/unified-terminal-layer",
        title: "git status",
        metadata: { exit: 0 },
        time: { start: 50, end: 80 },
      }),
    }

    const live = new Set(["pty_live"])
    const items = unifiedCommands([defaultBash, devServer, codexCmd], live, {
      harnessName: (id) => (id === "codex" ? "Codex" : undefined),
      ptyOutput: (id) => (id === "pty_live" ? "Server listening" : undefined),
    })

    expect(items.map((item) => item.id)).toEqual(["p_codex", "p_pty", "p_bash"])
    expect(items[0]).toMatchObject({
      source: "harness",
      sourceLabel: "Codex",
      status: "running",
      livePty: false,
      output: "checking packages...",
    })
    expect(items[1]).toMatchObject({
      source: "tenon",
      sourceLabel: "Tenon",
      status: "running",
      ptyID: "pty_live",
      livePty: true,
      output: "Server listening",
    })
    expect(items[2]).toMatchObject({
      source: "tenon",
      sourceLabel: "Tenon",
      status: "done",
      exitCode: 0,
      livePty: false,
    })

    const sections = terminalSections(
      [
        { id: "pty_shell", label: "Terminal 1" },
        { id: "pty_live", label: "Dev server" },
      ],
      items,
    )
    expect(sections.shells.map((item) => item.key)).toEqual(["pty:pty_shell"])
    expect(sections.running.map((item) => item.key)).toEqual(["cmd:p_codex", "cmd:p_pty"])
    expect(sections.running[1]?.ptyID).toBe("pty_live")
    expect(sections.finished.map((item) => item.key)).toEqual(["cmd:p_bash"])

    expect(terminalOpenTarget(devServer.part, live)).toEqual({ kind: "pty", ptyID: "pty_live" })
    expect(terminalOpenTarget(codexCmd.part, live)).toEqual({ kind: "command", partID: "p_codex" })
    expect(resolveSelectedCommand(items, undefined)?.id).toBe("p_codex")
    expect(resolveSelectedCommand(items, "p_bash")?.id).toBe("p_bash")
    expect(commandSource({ part: defaultBash.part })).toEqual({ kind: "tenon", label: "Tenon" })
    expect(stopTarget(devServer, "ses_1", live)).toEqual({ terminalID: "pty_live", scope: "terminal" })
  })
})

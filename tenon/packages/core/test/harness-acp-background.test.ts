import { describe, expect, test } from "bun:test"
import { AcpHarness } from "../src/harness/acp"
import { AcpBackground } from "../src/harness/acp-background"

const notify = (update: Record<string, unknown>) => ({
  method: "session/update",
  params: { sessionId: "s1", update },
})

const parse = (state: AcpHarness.AcpState, updates: ReadonlyArray<Record<string, unknown>>) =>
  updates.flatMap((update) => AcpHarness.parseAcpNotification(notify(update), "s1", state))

const started = {
  sessionUpdate: "tool_call",
  toolCallId: "toolu_1",
  kind: "execute",
  title: "bun test",
  status: "pending",
  rawInput: { command: "bun test", run_in_background: true },
  content: [{ type: "terminal", terminalId: "toolu_1" }],
  _meta: { terminal_info: { terminal_id: "toolu_1" } },
}

const output = (data: string) => ({
  sessionUpdate: "tool_call_update",
  toolCallId: "toolu_1",
  _meta: { terminal_output: { terminal_id: "toolu_1", data } },
})

const completed = (meta: Record<string, unknown> = {}) => ({
  sessionUpdate: "tool_call_update",
  toolCallId: "toolu_1",
  status: "completed",
  content: [{ type: "terminal", terminalId: "toolu_1" }],
  _meta: { terminal_info: { terminal_id: "toolu_1" }, ...meta },
})

const exited = (exitCode: number | null, signal: string | null = null) => ({
  sessionUpdate: "tool_call_update",
  toolCallId: "toolu_1",
  _meta: { terminal_exit: { terminal_id: "toolu_1", exit_code: exitCode, signal } },
})

describe("ACP client capabilities", () => {
  test("AC-1 declares the upstream terminal output extension", () => {
    expect(AcpHarness.clientCapabilities({ terminal: true, elicitation: true })).toEqual({
      fs: { readTextFile: false, writeTextFile: false },
      terminal: true,
      elicitation: { form: {} },
      _meta: { terminal_output: true },
    })
    expect(AcpHarness.clientCapabilities({})).toEqual({
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
      _meta: { terminal_output: true },
    })
  })
})

describe("ACP display terminals", () => {
  test("AC-2 reads command output from terminal_output and keeps the display terminal out of Tenon PTYs", () => {
    const state = AcpHarness.acpState()
    const events = parse(state, [
      started,
      output("ok 12 tests\n"),
      completed({ terminal_exit: { terminal_id: "toolu_1", exit_code: 0, signal: null } }),
    ])
    const call = events.find((event) => event.type === "tool-call")
    const result = events.find((event) => event.type === "tool-result")
    expect(call?.type === "tool-call" ? call.input : undefined).not.toHaveProperty("terminalId")
    expect(result).toMatchObject({ type: "tool-result", result: { type: "text", value: "ok 12 tests\n" } })
    const metadata = result?.type === "tool-result" ? result.providerMetadata : undefined
    expect(metadata?.acp).toMatchObject({ exit: 0 })
    expect(metadata?.acp).not.toHaveProperty("terminalId")
    expect(metadata).not.toHaveProperty("background")
  })

  test("AC-2 appends terminal_output_delta chunks and records a non-zero foreground exit", () => {
    const state = AcpHarness.acpState()
    const events = parse(state, [
      started,
      { ...output(""), _meta: { terminal_output_delta: { terminal_id: "toolu_1", data: "a" } } },
      { ...output(""), _meta: { terminal_output_delta: { terminal_id: "toolu_1", data: "b" } } },
      completed({ terminal_exit: { terminal_id: "toolu_1", exit_code: 3, signal: null } }),
    ])
    const result = events.find((event) => event.type === "tool-result")
    expect(result).toMatchObject({ result: { value: "ab" }, providerMetadata: { acp: { exit: 3 } } })
  })

  test("AC-3 marks a command whose terminal outlives its tool call as running in the background", () => {
    const state = AcpHarness.acpState()
    const events = parse(state, [started, output("Command running in background with ID: b1"), completed()])
    const result = events.find((event) => event.type === "tool-result")
    expect(result).toMatchObject({
      type: "tool-result",
      result: { type: "text", value: "Command running in background with ID: b1" },
      providerMetadata: { background: { state: "running" } },
    })
  })

  test("AC-3 leaves a Tenon-hosted terminal and a plain command unmarked", () => {
    const state = AcpHarness.acpState()
    const events = parse(state, [
      { sessionUpdate: "tool_call", toolCallId: "tc_2", kind: "execute", title: "ls", status: "in_progress" },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc_2",
        status: "completed",
        content: [{ type: "terminal", terminalId: "pty_acp_1" }],
      },
    ])
    const result = events.find((event) => event.type === "tool-result")
    expect(result).toMatchObject({ providerMetadata: { acp: { terminalId: "pty_acp_1" } } })
    expect(result?.type === "tool-result" ? result.providerMetadata : undefined).not.toHaveProperty("background")
  })
})

describe("AcpBackground tracker", () => {
  test("AC-4 maps an exit to an outcome", () => {
    expect(AcpBackground.outcome({ exitCode: 0, signal: null })).toEqual({ state: "completed", exit: 0 })
    expect(AcpBackground.outcome({ exitCode: null, signal: null })).toEqual({ state: "completed" })
    expect(AcpBackground.outcome({ exitCode: 2, signal: null })).toEqual({ state: "failed", exit: 2 })
    expect(AcpBackground.outcome({ exitCode: null, signal: "SIGTERM" })).toEqual({ state: "stopped" })
  })

  test("AC-4 ends a claimed command when its exit arrives later", () => {
    const tracker = AcpBackground.make()
    expect(tracker.observe(completed())).toEqual([])
    expect(tracker.claim("toolu_1")).toBeUndefined()
    expect(tracker.observe(output("still going"))).toEqual([])
    expect(tracker.observe(exited(1))).toEqual([{ callID: "toolu_1", outcome: { state: "failed", exit: 1 } }])
    expect(tracker.observe(exited(1))).toEqual([])
    expect(tracker.close()).toEqual([])
  })

  test("AC-4 returns the outcome at claim time when the exit came first", () => {
    const tracker = AcpBackground.make()
    expect(tracker.observe(exited(0))).toEqual([])
    expect(tracker.claim("toolu_1")).toEqual({ state: "completed", exit: 0 })
    expect(tracker.close()).toEqual([])
  })

  test("AC-4 stops every claimed command that is still running when the harness closes", () => {
    const tracker = AcpBackground.make()
    expect(tracker.active()).toBe(false)
    tracker.claim("toolu_1")
    tracker.claim("toolu_2")
    expect(tracker.active()).toBe(true)
    tracker.observe({ ...exited(0), toolCallId: "toolu_2" })
    expect(tracker.active()).toBe(true)
    expect(tracker.close()).toEqual([{ callID: "toolu_1", outcome: { state: "stopped" } }])
    expect(tracker.active()).toBe(false)
    expect(tracker.close()).toEqual([])
  })
})

describe("AcpBackground owners", () => {
  const ended = { callID: "toolu_1", outcome: { state: "completed" as const, exit: 0 } }

  test("AC-6 pairs an end with an owner registered earlier", () => {
    const owners = AcpBackground.owners<string>()
    expect(owners.own("toolu_1", "msg_1")).toBeUndefined()
    expect(owners.end(ended)).toEqual({ owner: "msg_1", ended })
    expect(owners.end(ended)).toBeUndefined()
  })

  test("AC-6 holds an end until its owner is registered", () => {
    const owners = AcpBackground.owners<string>()
    expect(owners.end(ended)).toBeUndefined()
    expect(owners.own("toolu_1", "msg_1")).toEqual(ended)
    expect(owners.end(ended)).toBeUndefined()
  })
})

describe("a background subagent's end", () => {
  test("is reported once for a claimed call and never again at close", () => {
    const tracker = AcpBackground.make()
    expect(tracker.claim("call_1")).toBeUndefined()
    expect(tracker.finish("call_1", { state: "completed" })).toEqual([
      { callID: "call_1", outcome: { state: "completed" } },
    ])
    expect(tracker.finish("call_1", { state: "failed" })).toEqual([])
    expect(tracker.close()).toEqual([])
  })
})

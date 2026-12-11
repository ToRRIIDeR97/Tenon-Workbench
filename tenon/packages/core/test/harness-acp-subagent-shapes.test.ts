import { describe, expect, test } from "bun:test"
import { Effect, Exit } from "effect"
import { AcpHarness } from "@tenon/core/harness/acp"

const notify = (update: Record<string, unknown>) => ({
  method: "session/update",
  params: { sessionId: "s1", update },
})

const run = (state: AcpHarness.AcpState, updates: ReadonlyArray<Record<string, unknown>>) =>
  updates.flatMap((update) => AcpHarness.parseAcpNotification(notify(update), "s1", state))

describe("ACP subagent shapes", () => {
  test("a Claude Code subagent's result is the report it handed back, not the placeholder", () => {
    const state = AcpHarness.acpState()
    const report = "Found 3 files. notes.txt says: hello."
    const events = run(state, [
      {
        sessionUpdate: "tool_call",
        toolCallId: "toolu_agent",
        title: "List files",
        status: "in_progress",
        rawInput: { description: "List files", prompt: "List files" },
        _meta: { claudeCode: { toolName: "Agent" } },
      },
      {
        sessionUpdate: "tool_call",
        toolCallId: "toolu_013handback",
        name: "SubagentHandback",
        status: "pending",
        rawInput: { message: report },
        _meta: { claudeCode: { toolName: "SubagentHandback", parentToolUseId: "toolu_agent" } },
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "toolu_agent",
        status: "completed",
        rawOutput:
          'This agent\'s report was delivered to you as a message from "a9abe405452eadd05" (its SubagentHandback call). Read it there; it is not repeated here.\n\nagentId: a9abe405452eadd05',
        _meta: {
          claudeCode: { toolName: "Agent", toolResponse: { usage: { input_tokens: 10, output_tokens: 5 } } },
        },
      },
    ])
    const result = events.find((event) => event.type === "tool-result")
    expect(result).toMatchObject({ name: "acp_subagent", result: { type: "text", value: report } })
    expect(state.tools.get("toolu_agent")?.steps.size).toBe(0)
  })

  test("a Command Code agent call is a subagent whose progress lines become steps", () => {
    const state = AcpHarness.acpState()
    const line = (text: string) => ({
      sessionUpdate: "tool_call_update",
      toolCallId: "call_req_1_0",
      content: [{ type: "content", content: { type: "text", text } }],
    })
    const events = run(state, [
      {
        sessionUpdate: "tool_call",
        toolCallId: "call_req_1_0",
        title: "agent",
        kind: "other",
        status: "pending",
        rawInput: { description: "List files and read notes.txt", subagent_type: "general", prompt: "List files" },
      },
      { ...line("read_directory(w-cc)"), status: "in_progress" },
      line("read_file(notes.txt)"),
      { ...line("The folder has notes.txt, which says hello."), status: "completed" },
    ])
    expect(events[0]).toMatchObject({
      type: "tool-call",
      name: "acp_subagent",
      input: { description: "List files and read notes.txt", subagent_type: "general" },
    })
    expect(events.filter((event) => event.type === "tool-progress")).not.toHaveLength(0)
    expect([...state.tools.get("call_req_1_0")!.steps.values()]).toEqual([
      { tool: "read_directory", title: "w-cc", status: "completed" },
      { tool: "read_file", title: "notes.txt", status: "completed" },
    ])
    expect(events.at(-1)).toMatchObject({
      type: "tool-result",
      result: { type: "text", value: "The folder has notes.txt, which says hello." },
    })
  })

  test("an Antigravity subagent keeps its child tools in its lane and ends with the turn", () => {
    const state = AcpHarness.acpState()
    const child = "bbfa67a2-3fea-441b-a8a0-6b2a69c840fe:call_14483403102775527544"
    const events = run(state, [
      {
        sessionUpdate: "tool_call",
        toolCallId: "call_4391772647626091077",
        name: "invoke_subagent",
        kind: "other",
        title: "Run invoke_subagent",
        status: "in_progress",
        rawInput: {
          Model: "inherit",
          Prompt: "List files and read notes.txt",
          Role: "File Lister and Reader",
          TypeName: "self",
          Workspace: "inherit",
        },
      },
      { sessionUpdate: "tool_call_update", toolCallId: "call_4391772647626091077", status: "completed" },
      {
        sessionUpdate: "tool_call",
        toolCallId: child,
        name: "run_command",
        kind: "execute",
        title: "ls",
        status: "in_progress",
        rawInput: { command: "ls" },
      },
      { sessionUpdate: "tool_call_update", toolCallId: child, status: "completed" },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "The subagent found notes.txt." } },
    ])
    expect(events[0]).toMatchObject({
      type: "tool-call",
      name: "acp_subagent",
      input: { description: "File Lister and Reader", prompt: "List files and read notes.txt", subagent_type: "self" },
    })
    expect(events.filter((event) => event.type === "tool-call")).toHaveLength(1)
    expect(events.filter((event) => event.type === "tool-result")).toHaveLength(0)
    expect(events.filter((event) => event.type === "tool-progress")).not.toHaveLength(0)
    expect([...state.tools.get("call_4391772647626091077")!.steps.values()]).toEqual([
      { tool: "acp_execute", title: "ls", status: "completed" },
    ])
    const finish = AcpHarness.finishAcpTurn(Exit.succeed({ stopReason: "end_turn" }), state)
    expect(finish.map((event) => event.type)).toEqual(["text-end", "tool-result", "step-finish", "finish"])
    expect(finish[1]).toMatchObject({
      id: "call_4391772647626091077",
      providerMetadata: { acp: { steps: [{ tool: "acp_execute", title: "ls", status: "completed" }] } },
    })
  })

  test("a permission request for an Antigravity child tool reaches approval with its own call ID", async () => {
    const asked: Array<string | undefined> = []
    const answer = await Effect.runPromise(
      AcpHarness.handleRequest(
        {
          id: 1,
          method: "session/request_permission",
          params: {
            sessionId: "s1",
            toolCall: {
              toolCallId: "bbfa67a2-3fea-441b-a8a0-6b2a69c840fe:call_1",
              kind: "execute",
              title: "ls",
              rawInput: { command: "ls" },
            },
            options: [{ optionId: "allow", kind: "allow_once" }],
          },
        },
        (request) =>
          Effect.sync(() => {
            asked.push(request.callID)
            return true
          }),
      ),
    )
    expect(asked).toEqual(["bbfa67a2-3fea-441b-a8a0-6b2a69c840fe:call_1"])
    expect(answer).toEqual({ outcome: { outcome: "selected", optionId: "allow" } })
  })

  test("a CodeTonomy subagent card becomes acp_subagent, nests child tools, and maps _meta.usage", () => {
    const state = AcpHarness.acpState()
    const card = "agent-delegate1-child1"
    const childTool = "agent-delegate1-child1-read1"
    const events = run(state, [
      {
        sessionUpdate: "tool_call",
        toolCallId: card,
        title: "Agent: child1",
        kind: "think",
        status: "in_progress",
        _meta: { parentToolCallId: "delegate1", childId: "child1" },
      },
      {
        sessionUpdate: "tool_call",
        toolCallId: childTool,
        title: "notes.txt",
        kind: "read",
        status: "in_progress",
        rawInput: { path: "notes.txt" },
        _meta: { parentToolCallId: card, childId: "child1" },
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: childTool,
        status: "completed",
        _meta: { parentToolCallId: card, childId: "child1" },
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: card,
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: "notes.txt says hello." } }],
        _meta: {
          parentToolCallId: "delegate1",
          childId: "child1",
          usage: {
            inputTokens: 100,
            outputTokens: 40,
            cacheReadTokens: 10,
            cacheWriteTokens: 5,
            reasoningTokens: 7,
            totalCostUsd: 0.02,
          },
        },
      },
    ])
    expect(events[0]).toMatchObject({
      type: "tool-call",
      id: card,
      name: "acp_subagent",
      input: { description: "child1", subagent_type: "child1" },
    })
    // The child tool never surfaces as a top-level call; it nests under the card.
    expect(events.filter((event) => event.type === "tool-call")).toHaveLength(1)
    expect([...state.tools.get(card)!.steps.values()]).toEqual([
      { tool: "acp_read", title: "notes.txt", status: "completed" },
    ])
    expect(events.filter((event) => event.type === "tool-progress")).not.toHaveLength(0)
    const result = events.find((event) => event.type === "tool-result")
    expect(result).toMatchObject({
      id: card,
      name: "acp_subagent",
      result: { type: "text", value: "notes.txt says hello." },
      providerMetadata: {
        acp: {
          usage: {
            used: 115,
            inputTokens: 100,
            outputTokens: 40,
            thoughtTokens: 7,
            cachedReadTokens: 10,
            cachedWriteTokens: 5,
            cost: 0.02,
          },
        },
      },
    })
    expect(state.tools.get(card)?.usage).toEqual({
      used: 115,
      inputTokens: 100,
      outputTokens: 40,
      thoughtTokens: 7,
      cachedReadTokens: 10,
      cachedWriteTokens: 5,
      cost: 0.02,
    })
  })

  test("CodeTonomy _meta.usage maps onto AcpUsage without touching the Claude parser", () => {
    expect(
      AcpHarness.codetonomySubagentUsage({
        _meta: {
          childId: "child1",
          usage: { inputTokens: 3, outputTokens: 2, cacheReadTokens: 1, totalCostUsd: 0.5 },
        },
      }),
    ).toEqual({ used: 4, inputTokens: 3, outputTokens: 2, cachedReadTokens: 1, cost: 0.5 })
    // No childId / no usage: not a CodeTonomy card usage.
    expect(AcpHarness.codetonomySubagentUsage({ _meta: { usage: { inputTokens: 3 } } })).toBeUndefined()
    expect(AcpHarness.codetonomySubagentUsage({ _meta: { childId: "child1" } })).toBeUndefined()
    // Claude's parser is unchanged.
    expect(
      AcpHarness.claudeSubagentUsage({
        _meta: { claudeCode: { toolResponse: { usage: { input_tokens: 10, output_tokens: 5 } } } },
      }),
    ).toEqual({ used: 10, inputTokens: 10, outputTokens: 5 })
  })
})

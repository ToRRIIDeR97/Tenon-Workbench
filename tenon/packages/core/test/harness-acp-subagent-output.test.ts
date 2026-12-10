import { expect, test } from "bun:test"
import { AcpHarness } from "../src/harness/acp"

const notify = (update: Record<string, unknown>) => ({
  method: "session/update",
  params: { sessionId: "s1", update },
})

test("a subagent's command keeps its display-terminal output in the transcript", () => {
  const state = AcpHarness.acpState()
  const child = { claudeCode: { parentToolUseId: "task_1" } }
  ;[
    {
      sessionUpdate: "tool_call",
      toolCallId: "task_1",
      title: "Explore",
      status: "in_progress",
      rawInput: { description: "Explore" },
      _meta: { claudeCode: { toolName: "Task" } },
    },
    {
      sessionUpdate: "tool_call",
      toolCallId: "toolu_child",
      kind: "execute",
      status: "pending",
      rawInput: { command: "ls" },
      content: [{ type: "terminal", terminalId: "toolu_child" }],
      _meta: { ...child, terminal_info: { terminal_id: "toolu_child" } },
    },
    {
      sessionUpdate: "tool_call_update",
      toolCallId: "toolu_child",
      _meta: { ...child, terminal_output: { terminal_id: "toolu_child", data: "README.md\n" } },
    },
    {
      sessionUpdate: "tool_call_update",
      toolCallId: "toolu_child",
      status: "completed",
      content: [{ type: "terminal", terminalId: "toolu_child" }],
      _meta: { ...child, terminal_exit: { terminal_id: "toolu_child", exit_code: 0, signal: null } },
    },
  ].forEach((update) => AcpHarness.parseAcpNotification(notify(update), "s1", state))
  expect(state.tools.get("task_1")?.transcript).toContainEqual(
    expect.objectContaining({ type: "tool", title: "ls", status: "completed", output: "README.md\n" }),
  )
})

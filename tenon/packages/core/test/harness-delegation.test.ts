import { describe, expect, test } from "bun:test"
import { Effect, Exit, Scope } from "effect"
import { HarnessAskUser } from "@tenon/core/harness/ask-user"
import { HarnessDelegation } from "@tenon/core/harness/delegation"
import { QuestionV2 } from "@tenon/core/question"
import { SessionV2 } from "@tenon/core/session"

const calls: Array<{ readonly sessionID: string; readonly input: HarnessDelegation.DelegateInput }> = []
const leads: Array<{ readonly sessionID: string; readonly input: HarnessDelegation.LeadInput }> = []
const results: Array<{ readonly sessionID: string; readonly taskID: string; readonly waitSeconds: number }> = []
const handler: HarnessDelegation.Handler = {
  listAgents: async () => [{ id: "codex", name: "Codex", status: "available", current: false, models: [] }],
  delegate: async (sessionID, input) => {
    calls.push({ sessionID, input })
    return { taskID: "ses_child", agent: input.agent, status: "completed", output: `done: ${input.task}` }
  },
  result: async (sessionID, taskID, waitSeconds) => {
    results.push({ sessionID, taskID, waitSeconds })
    return { taskID, agent: "codex", status: "running" }
  },
  cancel: async () => Promise.reject(new Error("No delegated task ses_x belongs to this thread.")),
  message: async (_sessionID, taskID) => ({ taskID, sent: true }),
  ask: async () => ({ answered: false, note: "No answer yet." }),
  lead: async (sessionID, input) => {
    leads.push({ sessionID, input })
    return { taskID: "ses_lead", agent: input.agent ?? "claude-code", status: "running" }
  },
}

const parent = { sessionID: "ses_parent" }
const call = (name: string, args: Record<string, unknown>, caller: HarnessDelegation.Caller = parent) =>
  HarnessDelegation.handleMessage(
    { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } },
    caller,
    handler,
  )
const toolNames = (answer: unknown) =>
  (answer as { result: { tools: { name: string }[] } }).result.tools.map((tool) => tool.name)
const text = (answer: unknown) => (answer as { result: { content: { text: string }[] } }).result.content[0].text

const asked: Array<{ readonly questions: ReadonlyArray<QuestionV2.Prompt>; readonly waitSeconds: number }> = []
const asking = (next: HarnessAskUser.Outcome): HarnessDelegation.Caller => ({
  sessionID: "ses_parent",
  ask: async (questions, waitSeconds) => {
    asked.push({ questions, waitSeconds })
    return next
  },
})
const question = {
  question: "Ship it?",
  header: "Ship",
  options: [
    { label: "Yes", description: "Merge now" },
    { label: "No", description: "Wait" },
  ],
}

describe("list_agents", () => {
  const model = (id: string, extra: object = {}) => ({ id, name: id, isDefault: false, reasoningEfforts: [], ...extra })
  const many = Array.from({ length: 700 }, (_, index) =>
    model(`provider/model-${index}`, { reasoningEfforts: ["low", "medium", "high"], isDefault: index === 650 }),
  )
  const agents: HarnessDelegation.Agent[] = [
    { id: "opencode-acp", name: "OpenCode", status: "available", current: true, models: many },
    { id: "codex", name: "Codex", status: "available", current: false, models: [model("gpt", { name: "GPT" })] },
  ]

  test("stays small with hundreds of models and leads with the default", () => {
    const listed = HarnessDelegation.describeAgents(agents)
    expect(JSON.stringify(listed, null, 2).length).toBeLessThan(4_000)
    expect(listed.map((agent) => [agent.id, agent.modelCount])).toEqual([
      ["opencode-acp", 700],
      ["codex", 1],
    ])
    expect(listed[0].models[0]).toMatchObject({ id: "provider/model-650", isDefault: true })
    expect(listed[0]).toHaveProperty("more")
    expect(listed[1]).toEqual({
      id: "codex",
      name: "Codex",
      status: "available",
      current: false,
      modelCount: 1,
      models: [{ id: "gpt", name: "GPT" }],
    })
  })

  test("lists one agent's models and searches them", () => {
    const [agent, ...others] = HarnessDelegation.describeAgents(agents, { agent: "opencode-acp" })
    expect(others).toEqual([])
    expect(agent.models).toHaveLength(60)
    expect(agent).toHaveProperty("more")
    const [found] = HarnessDelegation.describeAgents(agents, { agent: "opencode-acp", query: "MODEL-699" })
    expect(found.models.map((item) => item.id)).toEqual(["provider/model-699"])
    expect(found).not.toHaveProperty("more")
    expect(() => HarnessDelegation.describeAgents(agents, { agent: "nope" })).toThrow("opencode-acp, codex")
  })
})

describe("harness delegation MCP protocol", () => {
  test("negotiates a supported protocol version and lists the tools", async () => {
    const init = await HarnessDelegation.handleMessage(
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } },
      parent,
      handler,
    )
    expect(init).toMatchObject({ id: 1, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } } })
    const unknown = await HarnessDelegation.handleMessage(
      { jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } },
      parent,
      handler,
    )
    expect(unknown).toMatchObject({ result: { protocolVersion: "2025-06-18" } })
    const tools = await HarnessDelegation.handleMessage(
      { jsonrpc: "2.0", id: 3, method: "tools/list" },
      parent,
      handler,
    )
    expect(toolNames(tools)).toEqual([
      "list_agents",
      "list_tasks",
      "delegate_task",
      "delegate_to_project",
      "project_lead",
      "task_result",
      "cancel_task",
      "ask_orchestrator",
      "message_task",
    ])
  })

  test("defaults delegate_task to 30s and task_result to 0s", async () => {
    calls.length = 0
    await call("delegate_task", { agent: "codex", task: "Check status" })
    expect(calls[0]).toMatchObject({
      sessionID: "ses_parent",
      input: { waitSeconds: HarnessDelegation.DEFAULT_DELEGATE_WAIT_SECONDS },
    })
    results.length = 0
    await call("task_result", { task_id: "ses_child" })
    expect(results[0]).toEqual({
      sessionID: "ses_parent",
      taskID: "ses_child",
      waitSeconds: 0,
    })
  })

  test("ignores notifications and rejects unknown methods", async () => {
    expect(
      await HarnessDelegation.handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" }, parent, handler),
    ).toBeUndefined()
    expect(
      await HarnessDelegation.handleMessage({ jsonrpc: "2.0", id: 4, method: "resources/list" }, parent, handler),
    ).toMatchObject({ error: { code: -32601 } })
  })

  test("passes the calling Run and clamped wait to delegate_task", async () => {
    calls.length = 0
    const answer = await call("delegate_task", { agent: "codex", task: " Click the button ", wait_seconds: 99_999 })
    expect(calls).toEqual([
      {
        sessionID: "ses_parent",
        input: {
          agent: "codex",
          task: "Click the button",
          model: undefined,
          reasoningEffort: undefined,
          title: undefined,
          waitSeconds: HarnessDelegation.MAX_WAIT_SECONDS,
        },
      },
    ])
    expect(answer).toMatchObject({ result: { isError: false } })
    expect(JSON.parse(text(answer))).toMatchObject({
      status: "completed",
      output: "done: Click the button",
    })
  })

  test("delegate_to_project needs a Project; delegate_task still passes one from an older copy of its schema", async () => {
    calls.length = 0
    expect(await call("delegate_to_project", { agent: "codex", task: "Build" })).toMatchObject({
      result: {
        isError: true,
        content: [{ text: "delegate_to_project needs a project_id from threads_overview's projects." }],
      },
    })
    await call("delegate_to_project", { project_id: "project_alpha", agent: "codex", task: "Build" })
    await call("delegate_task", { project_id: "project_alpha", agent: "codex", task: "Build" })
    expect(calls.map((entry) => (entry.input as { projectId?: string }).projectId)).toEqual([
      "project_alpha",
      "project_alpha",
    ])
  })

  test("project_lead sends a goal to the Project's lead and needs a project and a goal", async () => {
    expect(await call("project_lead", { goal: "Ship M6" })).toMatchObject({
      result: { isError: true, content: [{ text: "project_lead needs a project_id and a goal." }] },
    })
    await call("project_lead", { project_id: "project_alpha", goal: "Ship M6", model: "opus", wait_seconds: 5 })
    expect(leads.at(-1)).toEqual({
      sessionID: "ses_parent",
      input: {
        projectId: "project_alpha",
        goal: "Ship M6",
        agent: undefined,
        model: "opus",
        reasoningEffort: undefined,
        title: undefined,
        waitSeconds: 5,
      },
    })
  })

  test("reports missing arguments and handler failures as tool errors", async () => {
    expect(await call("delegate_task", { agent: "codex" })).toMatchObject({
      result: { isError: true, content: [{ text: "delegate_task needs an agent and a task." }] },
    })
    expect(await call("cancel_task", { task_id: "ses_x" })).toMatchObject({
      result: { isError: true, content: [{ text: "No delegated task ses_x belongs to this thread." }] },
    })
  })

  test("offers ask_user to a runtime that can ask, and the delegation tools only with a handler", async () => {
    const list = (caller: HarnessDelegation.Caller, current?: HarnessDelegation.Handler) =>
      HarnessDelegation.handleMessage({ jsonrpc: "2.0", id: 5, method: "tools/list" }, caller, current).then(toolNames)
    expect(await list(asking({ type: "open" }), handler)).toEqual([
      "ask_user",
      "list_agents",
      "list_tasks",
      "delegate_task",
      "delegate_to_project",
      "project_lead",
      "task_result",
      "cancel_task",
      "ask_orchestrator",
      "message_task",
    ])
    expect(await list(asking({ type: "open" }))).toEqual(["ask_user"])
    const disabled = await HarnessDelegation.handleMessage(
      { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "list_agents", arguments: {} } },
      asking({ type: "open" }),
      undefined,
    )
    expect(disabled).toMatchObject({ result: { isError: true } })
    expect(text(disabled)).toContain("delegation is turned off")
  })

  test("ask_user waits on the asker and answers in the native question tool's wording", async () => {
    asked.length = 0
    const answered = await call("ask_user", { questions: [question] }, asking({ type: "answered", answers: [["Yes"]] }))
    expect(asked).toEqual([{ questions: [question], waitSeconds: HarnessAskUser.WAIT_SECONDS }])
    expect(answered).toMatchObject({ result: { isError: false } })
    expect(text(answered)).toBe(
      'User has answered your questions: "Ship it?"="Yes". You can now continue with the user\'s answers in mind.',
    )
    expect(text(await call("ask_user", { questions: [question] }, asking({ type: "declined" })))).toContain(
      "declined to answer",
    )
    const open = await call("ask_user", { questions: [question] }, asking({ type: "open" }))
    expect(open).toMatchObject({ result: { isError: false } })
    expect(text(open)).toContain("Call ask_user again with the same questions")
  })

  test("ask_user rejects malformed questions and runtimes that cannot ask", async () => {
    asked.length = 0
    for (const args of [{}, { questions: [] }, { questions: [{ question: "Ship it?" }] }])
      expect(await call("ask_user", args, asking({ type: "open" }))).toMatchObject({ result: { isError: true } })
    expect(asked).toEqual([])
    expect(text(await call("ask_user", { questions: [question] }))).toBe("ask_user is not available for this agent.")
  })

  test("registers the endpoint with Codex through config overrides and an env token", () => {
    expect(HarnessDelegation.codexArgs({ url: "http://127.0.0.1:1/mcp", token: "secret" })).toEqual([
      "-c",
      'mcp_servers.tenon.url="http://127.0.0.1:1/mcp"',
      "-c",
      'mcp_servers.tenon.bearer_token_env_var="TENON_DELEGATION_TOKEN"',
      "-c",
      `mcp_servers.tenon.tool_timeout_sec=${HarnessDelegation.MAX_WAIT_SECONDS + 60}`,
    ])
  })
})

const sessionID = SessionV2.ID.make("ses_parent")

describe("harness delegation endpoint", () => {
  test("offers no endpoint until a handler is installed", async () => {
    const value = await Effect.runPromise(Effect.scoped(HarnessDelegation.endpoint(sessionID)))
    expect(value).toBeUndefined()
  })

  test("offers ask_user over loopback without a delegation handler", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const value = yield* HarnessDelegation.endpoint(sessionID, asking({ type: "open" }).ask)
          const response = yield* Effect.promise(() =>
            fetch(value!.url, {
              method: "POST",
              headers: { Authorization: `Bearer ${value!.token}` },
              body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
            }).then((item) => item.json()),
          )
          expect(toolNames(response)).toEqual(["ask_user"])
        }),
      ),
    )
  })

  test("serves MCP over loopback for a runtime's token until its scope closes", async () => {
    const uninstall = HarnessDelegation.install(handler)
    const scope = Scope.makeUnsafe()
    try {
      const value = await Effect.runPromise(HarnessDelegation.endpoint(sessionID).pipe(Scope.provide(scope)))
      expect(value?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
      const post = (token: string, headers: Record<string, string> = {}) =>
        fetch(value!.url, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, ...headers },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_agents" } }),
        })

      const ok = await post(value!.token)
      expect(ok.status).toBe(200)
      expect(await ok.json()).toMatchObject({ id: 1, result: { isError: false } })
      expect((await post("wrong")).status).toBe(401)
      expect((await post(value!.token, { Origin: "https://example.com" })).status).toBe(403)
      const notification = await fetch(value!.url, {
        method: "POST",
        headers: { Authorization: `Bearer ${value!.token}` },
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      })
      expect(notification.status).toBe(202)

      await Effect.runPromise(Scope.close(scope, Exit.void))
      expect((await post(value!.token)).status).toBe(401)
    } finally {
      uninstall()
    }
  })

  test("exposes skill_load lazily when a skill loader is attached", async () => {
    const loaded: string[] = []
    const withSkills: HarnessDelegation.Caller = {
      sessionID: "ses_parent",
      loadSkill: async (name) => {
        loaded.push(name)
        return `<skill_content name="${name}">Full body</skill_content>`
      },
    }
    const listed = await HarnessDelegation.handleMessage(
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      withSkills,
      undefined,
    )
    expect(toolNames(listed)).toEqual(["skill_load"])

    const result = await call("skill_load", { name: "customize-tenon" }, withSkills)
    expect(loaded).toEqual(["customize-tenon"])
    expect(text(result)).toContain('<skill_content name="customize-tenon">Full body</skill_content>')
  })
})

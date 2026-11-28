import { describe, expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { HarnessRuntime } from "@tenon/core/harness"
import { HarnessDelegation } from "@tenon/core/harness/delegation"
import { HarnessDelegationTasks } from "@tenon/core/harness/delegation-tasks"
import { LocationServiceMap } from "@tenon/core/location-service-map"
import { SessionV2 } from "@tenon/core/session"

const parent = { id: "ses_lead", title: "Lead", location: { directory: "/work" }, harnessInstanceID: "opencode" }

const fixture = () => {
  const prompts: Array<{ sessionID: string; text: string; delivery?: string }> = []
  let created = 0
  const sessions = Layer.succeed(SessionV2.Service, {
    get: (id: string) =>
      Effect.succeed(id === parent.id ? parent : { ...parent, id, title: "Child", parentID: parent.id }),
    create: (input: { parentID: string; title?: string }) =>
      Effect.succeed({
        ...parent,
        id: `ses_child_${++created}`,
        title: input.title ?? "Child",
        parentID: input.parentID,
      }),
    prompt: (input: { sessionID: string; prompt: { text: string }; delivery?: string }) =>
      Effect.sync(
        () => void prompts.push({ sessionID: input.sessionID, text: input.prompt.text, delivery: input.delivery }),
      ),
    resume: () => Effect.never,
    interrupt: () => Effect.void,
    messages: () => Effect.succeed([]),
    queued: () => Effect.succeed([]),
    wakeQueued: () => Effect.void,
    active: Effect.succeed(new Set()),
  } as unknown as SessionV2.Interface)
  const runtime = Layer.succeed(HarnessRuntime.Service, {
    list: () => Effect.succeed([{ id: "codex", name: "Codex", status: "available", models: [] }]),
  } as unknown as HarnessRuntime.Interface)
  const locations = Layer.succeed(LocationServiceMap.Service, {
    get: () => runtime,
  } as unknown as LocationServiceMap.Service["Service"])
  const layer = HarnessDelegationTasks.layerWith({ checkInMs: 3_600_000, wakeDelayMs: 3_600_000 }).pipe(
    Layer.provide(Layer.mergeAll(sessions, locations)),
  )
  return { prompts, layer }
}

const within = <A>(layer: Layer.Layer<never>, body: () => Promise<A>) =>
  Effect.runPromise(Effect.scoped(Layer.build(layer).pipe(Effect.andThen(Effect.promise(body)))))

const delegate = () =>
  HarnessDelegation.invoke(
    "delegate_task",
    { agent: "codex", task: "Build it", wait_seconds: 0 },
    parent.id,
  ) as Promise<HarnessDelegation.TaskResult>

describe("AC-22 the tool", () => {
  test("ask_orchestrator takes a question and an optional wait", () => {
    const tool = HarnessDelegation.TOOLS.find((item) => item.name === "ask_orchestrator")
    expect(tool).toBeDefined()
    expect(tool?.inputSchema.required).toEqual(["question"])
    expect(Object.keys(tool?.inputSchema.properties ?? {}).toSorted()).toEqual(["question", "wait_seconds"])
  })
})

describe("AC-23 a delegate asks its orchestrator", () => {
  test("the orchestrator gets a notice and its message_task answers the question", async () => {
    const { prompts, layer } = fixture()
    await within(layer, async () => {
      const task = await delegate()
      const asked = HarnessDelegation.invoke(
        "ask_orchestrator",
        { question: "Postgres or SQLite?", wait_seconds: 30 },
        task.taskID,
      )
      await new Promise((resolve) => setTimeout(resolve, 10))
      const notice = prompts.find((item) => item.sessionID === parent.id && item.text.includes("Postgres or SQLite?"))
      expect(notice?.text).toStartWith("[Tenon] ")
      expect(notice?.text).toContain(task.taskID)
      const reply = await HarnessDelegation.invoke("message_task", { task_id: task.taskID, text: "SQLite" }, parent.id)
      expect(reply).toMatchObject({ taskID: task.taskID, sent: true, answered: true })
      expect(await asked).toMatchObject({ answered: true, answer: "SQLite" })
      expect(prompts.some((item) => item.sessionID === task.taskID && item.text.includes("SQLite"))).toBe(false)
    })
  })

  test("a task_result already waiting returns the question instead of a notice", async () => {
    const { prompts, layer } = fixture()
    await within(layer, async () => {
      const task = await delegate()
      const waiting = HarnessDelegation.invoke("task_result", { task_id: task.taskID, wait_seconds: 30 }, parent.id)
      await new Promise((resolve) => setTimeout(resolve, 10))
      const asked = HarnessDelegation.invoke(
        "ask_orchestrator",
        { question: "Which port?", wait_seconds: 30 },
        task.taskID,
      )
      expect(await waiting).toMatchObject({ taskID: task.taskID, status: "running", question: "Which port?" })
      expect(prompts.some((item) => item.sessionID === parent.id && item.text.includes("Which port?"))).toBe(false)
      await HarnessDelegation.invoke("message_task", { task_id: task.taskID, text: "4096" }, parent.id)
      expect(await asked).toMatchObject({ answered: true, answer: "4096" })
    })
  })

  test("with no answer in time the call says so and a later message steers as before", async () => {
    const { prompts, layer } = fixture()
    await within(layer, async () => {
      const task = await delegate()
      const result = await HarnessDelegation.invoke(
        "ask_orchestrator",
        { question: "Anyone?", wait_seconds: 1 },
        task.taskID,
      )
      expect(result).toMatchObject({ answered: false })
      const reply = await HarnessDelegation.invoke(
        "message_task",
        { task_id: task.taskID, text: "Carry on" },
        parent.id,
      )
      expect(reply).not.toHaveProperty("answered")
      expect(prompts.some((item) => item.sessionID === task.taskID && item.text.includes("Carry on"))).toBe(true)
    })
  })

  test("a thread that isn't a running delegate is pointed to ask_user", async () => {
    const { layer } = fixture()
    await within(layer, async () => {
      const error = await HarnessDelegation.invoke("ask_orchestrator", { question: "Hello?" }, parent.id).catch(
        (cause: Error) => cause,
      )
      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).toContain("ask_user")
    })
  })
})

describe("AC-24 briefs", () => {
  test("delegate and lead briefs say to ask when stuck", () => {
    expect(HarnessDelegationTasks.framedTask("Codex", "Do it")).toContain("ask_orchestrator")
    expect(HarnessDelegationTasks.leadBrief("Ship")).toContain("ask_orchestrator")
  })
})

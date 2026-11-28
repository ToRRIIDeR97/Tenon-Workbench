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

describe("AC-23 cancelling a task with an open question", () => {
  test("clears the question and lets the delegate's call return", async () => {
    const { layer } = fixture()
    await within(layer, async () => {
      const task = await delegate()
      const asked = HarnessDelegation.invoke(
        "ask_orchestrator",
        { question: "Which port?", wait_seconds: 60 },
        task.taskID,
      )
      await new Promise((resolve) => setTimeout(resolve, 10))
      void HarnessDelegation.invoke("cancel_task", { task_id: task.taskID }, parent.id).catch(() => undefined)
      expect(await asked).toMatchObject({ answered: false })
      const status = await HarnessDelegation.invoke("task_result", { task_id: task.taskID, wait_seconds: 0 }, parent.id)
      expect(status).not.toHaveProperty("question")
    })
  })
})

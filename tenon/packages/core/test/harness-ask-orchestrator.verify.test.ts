import { expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { HarnessRuntime } from "@tenon/core/harness"
import { HarnessDelegation } from "@tenon/core/harness/delegation"
import { HarnessDelegationTasks } from "@tenon/core/harness/delegation-tasks"
import { LocationServiceMap } from "@tenon/core/location-service-map"
import { SessionV2 } from "@tenon/core/session"

const lead = { id: "ses_owner", title: "Owner", location: { directory: "/repo" }, harnessInstanceID: "opencode" }
const stranger = { ...lead, id: "ses_stranger" }

const build = (finishFast: boolean) => {
  const prompts: Array<{ sessionID: string; text: string }> = []
  let created = 0
  const sessions = Layer.succeed(SessionV2.Service, {
    get: (id: string) =>
      Effect.succeed(
        id === lead.id || id === stranger.id ? (id === lead.id ? lead : stranger) : { ...lead, id, parentID: lead.id },
      ),
    create: (input: { parentID: string }) =>
      Effect.succeed({ ...lead, id: `ses_worker_${++created}`, title: "Worker", parentID: input.parentID }),
    prompt: (input: { sessionID: string; prompt: { text: string } }) =>
      Effect.sync(() => void prompts.push({ sessionID: input.sessionID, text: input.prompt.text })),
    resume: () => (finishFast ? Effect.void : Effect.never),
    interrupt: () => Effect.void,
    messages: () => Effect.succeed([]),
    queued: () => Effect.succeed([]),
    wakeQueued: () => Effect.void,
    active: Effect.succeed(new Set()),
  } as unknown as SessionV2.Interface)
  const runtime = Layer.succeed(HarnessRuntime.Service, {
    list: () => Effect.succeed([{ id: "claude", name: "Claude", status: "available", models: [] }]),
  } as unknown as HarnessRuntime.Interface)
  const locations = Layer.succeed(LocationServiceMap.Service, {
    get: () => runtime,
  } as unknown as LocationServiceMap.Service["Service"])
  return {
    prompts,
    layer: HarnessDelegationTasks.layerWith({ checkInMs: 3_600_000, wakeDelayMs: 3_600_000 }).pipe(
      Layer.provide(Layer.mergeAll(sessions, locations)),
    ),
  }
}

const within = (layer: Layer.Layer<never>, body: () => Promise<void>) =>
  Effect.runPromise(Effect.scoped(Layer.build(layer).pipe(Effect.andThen(Effect.promise(body)))))

const start = () =>
  HarnessDelegation.invoke(
    "delegate_task",
    { agent: "claude", task: "Refactor", wait_seconds: 0 },
    lead.id,
  ) as Promise<HarnessDelegation.TaskResult>

test("AC-23 the notice tells the orchestrator how to answer, and only the owner can answer", async () => {
  const { prompts, layer } = build(false)
  await within(layer, async () => {
    const task = await start()
    const asked = HarnessDelegation.invoke(
      "ask_orchestrator",
      { question: "Keep the old API?", wait_seconds: 30 },
      task.taskID,
    )
    await new Promise((resolve) => setTimeout(resolve, 10))
    const notice = prompts.find((item) => item.sessionID === lead.id && item.text.includes("Keep the old API?"))
    expect(notice?.text).toContain("message_task")
    const refused = await HarnessDelegation.invoke(
      "message_task",
      { task_id: task.taskID, text: "no" },
      stranger.id,
    ).catch((cause: Error) => cause)
    expect(refused).toBeInstanceOf(Error)
    await HarnessDelegation.invoke("message_task", { task_id: task.taskID, text: "Yes, keep it" }, lead.id)
    expect(await asked).toMatchObject({ answered: true, answer: "Yes, keep it" })
  })
})

test("AC-23 a delegate whose task already finished can't ask", async () => {
  const { layer } = build(true)
  await within(layer, async () => {
    const task = await start()
    await new Promise((resolve) => setTimeout(resolve, 20))
    const error = await HarnessDelegation.invoke("ask_orchestrator", { question: "Still there?" }, task.taskID).catch(
      (cause: Error) => cause,
    )
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain("ask_user")
  })
})

test("AC-22 ask_orchestrator without a question is refused", async () => {
  const { layer } = build(false)
  await within(layer, async () => {
    const task = await start()
    const error = await HarnessDelegation.invoke("ask_orchestrator", { question: "  " }, task.taskID).catch(
      (cause: Error) => cause,
    )
    expect(error).toBeInstanceOf(Error)
  })
})

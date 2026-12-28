import { afterEach, describe, expect, test } from "bun:test"
import { DateTime, Effect, Layer } from "effect"
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { HarnessRuntime } from "@tenon/core/harness"
import { HarnessAppTools } from "@tenon/core/harness/app-tools"
import { HarnessDelegation } from "@tenon/core/harness/delegation"
import { HarnessDelegationTasks } from "@tenon/core/harness/delegation-tasks"
import { HarnessLeadSetups } from "@tenon/core/harness/lead-setups"
import { LocationServiceMap } from "@tenon/core/location-service-map"
import { SessionV2 } from "@tenon/core/session"
import { SessionTodo } from "@tenon/core/session/todo"

type Model = { id: string; reasoningEffort?: string }
type Row = {
  id: string
  title: string
  location: { directory: string }
  harnessInstanceID: string
  harnessModel?: Model
  parentID?: string
  origin?: { sessionID: string; commandCentre: boolean; lead?: boolean; handOff?: boolean }
  time: { created: DateTime.Utc; archived?: DateTime.Utc }
}

const projectFolder = "/vault/projects/Alpha"
const setup = {
  id: "neon-sonnet",
  name: "",
  lead: { agent: "antigravity", model: "gemini-4-neon", effort: "high" },
  workers: [{ agent: "claude-code", model: "sonnet-5.6" }],
}

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const done of cleanups.splice(0)) await done()
})

async function world(input: { refuseSwitch?: boolean } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "lead-setups-"))
  const folder = path.join(root, HarnessAppTools.COMMAND_CENTRE_FOLDER)
  await mkdir(folder)
  const rows = new Map<string, Row>()
  const add = (row: Omit<Row, "time">) =>
    rows.set(row.id, { ...row, time: { created: DateTime.makeUnsafe(rows.size) } })
  add({
    id: "ses_cc1",
    title: "Command Centre",
    location: { directory: folder },
    harnessInstanceID: "claude-code",
    harnessModel: { id: "opus", reasoningEffort: "medium" },
  })
  const prompts: Array<{ sessionID: string; text: string }> = []
  const switched: Array<{ sessionID: string; instanceID: string; model?: Model }> = []
  const answered: unknown[] = []
  const finish = new Map<string, () => void>()
  let created = 0
  const sessions = Layer.succeed(SessionV2.Service, {
    get: (id: string) => {
      const row = rows.get(id)
      return row ? Effect.succeed(row) : Effect.fail(new Error(`missing ${id}`))
    },
    create: (row: Omit<Row, "id" | "time">) =>
      Effect.sync(() => {
        const id = `ses_new${++created}`
        add({ ...row, id })
        return rows.get(id)!
      }),
    list: (query: { directory: string; lead?: boolean }) =>
      Effect.succeed(
        [...rows.values()].filter(
          (row) => row.location.directory === query.directory && (!query.lead || row.origin?.lead === true),
        ),
      ),
    prompt: (row: { sessionID: string; prompt: { text: string } }) =>
      Effect.sync(() => void prompts.push({ sessionID: row.sessionID, text: row.prompt.text })),
    switchHarness: (row: { sessionID: string; instanceID: string; model?: Model }) =>
      input.refuseSwitch
        ? Effect.fail(new Error("busy"))
        : Effect.sync(() => {
            switched.push(row)
            const current = rows.get(row.sessionID)!
            rows.set(row.sessionID, { ...current, harnessInstanceID: row.instanceID, harnessModel: row.model })
          }),
    resume: (id: string) => Effect.promise(() => new Promise<void>((resolve) => finish.set(id, resolve))),
    interrupt: (id: string) => Effect.sync(() => finish.get(id)?.()),
    messages: () => Effect.succeed([{ type: "assistant", content: [{ type: "text", text: "Done." }] }]),
    active: Effect.succeed(new Set()),
    queued: () => Effect.succeed([]),
    pending: () => Effect.succeed([]),
    wakeQueued: () => Effect.succeed(0),
    wakePending: () => Effect.succeed(0),
  } as unknown as SessionV2.Interface)
  const model = (id: string, reasoningEfforts: string[] = []) => ({ id, name: id, isDefault: false, reasoningEfforts })
  const runtime = Layer.succeed(HarnessRuntime.Service, {
    list: () =>
      Effect.succeed([
        {
          id: "claude-code",
          name: "Claude Code",
          status: "available",
          models: [model("opus", ["medium"]), model("sonnet-5.6")],
        },
        {
          id: "antigravity",
          name: "Antigravity",
          status: "available",
          models: [model("gemini-4-neon", ["low", "high"])],
        },
        { id: "codex", name: "Codex", status: "available", models: [] },
      ]),
  } as unknown as HarnessRuntime.Interface)
  const todos = Layer.succeed(SessionTodo.Service, {
    get: () => Effect.succeed([]),
    update: () => Effect.void,
  } as unknown as SessionTodo.Interface)
  const locations = Layer.succeed(LocationServiceMap.Service, {
    get: () => Layer.mergeAll(runtime, todos),
  } as unknown as LocationServiceMap.Service["Service"])
  cleanups.push(
    HarnessAppTools.install({
      list: () => [],
      call: () => Promise.reject(new Error("unused")),
      projectFolder: async () => ({ directory: projectFolder, name: "Alpha" }),
      answered: async (_caller, answer) => void answered.push(answer),
    }),
    () => rm(root, { recursive: true, force: true }),
  )
  const layer = HarnessDelegationTasks.layerWith({ checkInMs: 60_000, wakeDelayMs: 0 }).pipe(
    Layer.provide(Layer.mergeAll(sessions, locations)),
  )
  const run = (body: Effect.Effect<void, unknown, never>) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* Layer.build(layer)
          yield* body
        }),
      ) as Effect.Effect<void>,
    )
  return { folder, rows, prompts, switched, answered, finish, run }
}

const invoke = (name: string, args: Record<string, unknown>, from = "ses_cc1") =>
  Effect.promise(() => HarnessDelegation.invoke(name, args, from) as Promise<HarnessDelegation.TaskResult>)
const lead = (goal: string, extra: Record<string, unknown> = {}) =>
  invoke("project_lead", { project_id: "project_alpha", goal, wait_seconds: 0, ...extra })
const tick = Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 20)))

describe("AC-4 the setups file", () => {
  test("round-trips, and a missing or malformed file reads as none", async () => {
    const { folder } = await world()
    expect(await HarnessLeadSetups.read(folder)).toEqual({ setups: [] })
    await HarnessLeadSetups.write(folder, { active: setup.id, setups: [setup] })
    expect(await HarnessLeadSetups.read(folder)).toEqual({ active: setup.id, setups: [setup] })
    expect(JSON.parse(await readFile(path.join(folder, "setups.json"), "utf8")).setups).toHaveLength(1)
    await writeFile(path.join(folder, "setups.json"), "{ not json")
    expect(await HarnessLeadSetups.read(folder)).toEqual({ setups: [] })
  })

  test("an active id that names no setup is dropped", async () => {
    const { folder } = await world()
    await HarnessLeadSetups.write(folder, { active: "gone", setups: [setup] })
    expect(HarnessLeadSetups.active(await HarnessLeadSetups.read(folder))).toBeUndefined()
  })
})

describe("AC-3 a chosen setup runs the Project", () => {
  test("the lead starts on the setup's orchestrator and its brief names the workers", async () => {
    const env = await world()
    await HarnessLeadSetups.write(env.folder, { active: setup.id, setups: [setup] })
    await env.run(
      Effect.gen(function* () {
        const result = yield* lead("Ship M6")
        const row = env.rows.get(result.taskID)!
        expect(row.harnessInstanceID).toBe("antigravity")
        expect(row.harnessModel).toEqual({ id: "gemini-4-neon", reasoningEffort: "high" })
        const brief = env.prompts.find((prompt) => prompt.sessionID === row.id)!.text
        expect(brief).toContain("claude-code")
        expect(brief).toContain("sonnet-5.6")
        expect(brief.endsWith("Ship M6")).toBe(true)
      }),
    )
  })

  test("an explicit orchestrator from the Command Centre switches an existing lead off the chosen setup", async () => {
    const env = await world()
    await HarnessLeadSetups.write(env.folder, { active: setup.id, setups: [setup] })
    await env.run(
      Effect.gen(function* () {
        const first = yield* lead("Ship M6")
        expect(env.rows.get(first.taskID)!.harnessInstanceID).toBe("antigravity")
        env.finish.get(first.taskID)?.()
        yield* tick
        const second = yield* lead("Polish the HUD", {
          agent: "claude-code",
          model: "opus",
          reasoning_effort: "medium",
        })
        expect(second.taskID).toBe(first.taskID)
        expect(env.rows.get(first.taskID)).toMatchObject({
          harnessInstanceID: "claude-code",
          harnessModel: { id: "opus", reasoningEffort: "medium" },
        })
        expect(env.switched).toEqual([
          {
            sessionID: first.taskID,
            instanceID: "claude-code",
            model: { id: "opus", reasoningEffort: "medium" },
          },
        ])
        const goal = env.prompts.at(-1)!.text
        expect(goal).toContain("Polish the HUD")
        expect(goal).not.toContain("sonnet-5.6")
      }),
    )
  })

  test("a chosen setup whose orchestrator uses the same agent's default model still switches the lead", async () => {
    const env = await world()
    await HarnessLeadSetups.write(env.folder, { active: setup.id, setups: [setup] })
    await env.run(
      Effect.gen(function* () {
        const first = yield* lead("Ship M6")
        env.finish.get(first.taskID)?.()
        yield* tick
        const defaultModel = { id: "neon-default", name: "", lead: { agent: "antigravity" }, workers: [] }
        yield* Effect.promise(() =>
          HarnessLeadSetups.write(env.folder, { active: defaultModel.id, setups: [defaultModel] }),
        )
        yield* lead("Polish the HUD")
        expect(env.switched).toEqual([{ sessionID: first.taskID, instanceID: "antigravity" }])
        expect(env.rows.get(first.taskID)!.harnessModel).toBeUndefined()
      }),
    )
  })

  test("an explicit agent and model still win", async () => {
    const env = await world()
    await HarnessLeadSetups.write(env.folder, { active: setup.id, setups: [setup] })
    await env.run(
      Effect.gen(function* () {
        const result = yield* lead("Ship M6", { agent: "claude-code", model: "opus" })
        const row = env.rows.get(result.taskID)!
        expect(row.harnessInstanceID).toBe("claude-code")
        expect(row.harnessModel?.id).toBe("opus")
        expect(env.prompts.find((prompt) => prompt.sessionID === row.id)!.text).not.toContain("sonnet-5.6")
      }),
    )
  })

  test("an existing lead moves to the setup's model before the next goal, and hears its workers", async () => {
    const env = await world()
    await env.run(
      Effect.gen(function* () {
        const first = yield* lead("Ship M6")
        expect(env.rows.get(first.taskID)!.harnessInstanceID).toBe("claude-code")
        env.finish.get(first.taskID)?.()
        yield* tick
        yield* Effect.promise(() => HarnessLeadSetups.write(env.folder, { active: setup.id, setups: [setup] }))
        const second = yield* lead("Polish the HUD")
        expect(second.taskID).toBe(first.taskID)
        expect(env.switched).toEqual([
          {
            sessionID: first.taskID,
            instanceID: "antigravity",
            model: { id: "gemini-4-neon", reasoningEffort: "high" },
          },
        ])
        expect(env.prompts.at(-1)!.text).toContain("sonnet-5.6")
      }),
    )
  })

  test("a lead that can't switch keeps its model and still gets the goal", async () => {
    const env = await world({ refuseSwitch: true })
    await env.run(
      Effect.gen(function* () {
        const first = yield* lead("Ship M6")
        yield* Effect.promise(() => HarnessLeadSetups.write(env.folder, { active: setup.id, setups: [setup] }))
        yield* lead("Also fix the jump")
        expect(env.rows.get(first.taskID)!.harnessInstanceID).toBe("claude-code")
        expect(env.prompts.at(-1)!.text).toContain("Also fix the jump")
      }),
    )
  })

  test("an explicit orchestrator switches an existing lead when no setup is chosen", async () => {
    const env = await world()
    await env.run(
      Effect.gen(function* () {
        const first = yield* lead("Ship M6")
        expect(env.rows.get(first.taskID)!.harnessInstanceID).toBe("claude-code")
        env.finish.get(first.taskID)?.()
        yield* tick
        const second = yield* lead("Polish the HUD", {
          agent: "antigravity",
          model: "gemini-4-neon",
          reasoning_effort: "high",
        })
        expect(second.taskID).toBe(first.taskID)
        expect(env.switched).toEqual([
          {
            sessionID: first.taskID,
            instanceID: "antigravity",
            model: { id: "gemini-4-neon", reasoningEffort: "high" },
          },
        ])
        expect(env.rows.get(first.taskID)).toMatchObject({
          harnessInstanceID: "antigravity",
          harnessModel: { id: "gemini-4-neon", reasoningEffort: "high" },
        })
        expect(env.prompts.at(-1)!.text).toContain("Polish the HUD")
      }),
    )
  })

  test("an unknown explicit agent fails instead of keeping the existing lead", async () => {
    const env = await world()
    await env.run(
      Effect.gen(function* () {
        const first = yield* lead("Ship M6")
        env.finish.get(first.taskID)?.()
        yield* tick
        const error = yield* Effect.promise(() =>
          HarnessDelegation.invoke(
            "project_lead",
            { project_id: "project_alpha", goal: "Polish the HUD", wait_seconds: 0, agent: "missing-agent" },
            "ses_cc1",
          ).then(
            () => "started",
            (error: Error) => error.message,
          ),
        )
        expect(error).toContain("Unknown agent missing-agent")
        expect(env.switched).toEqual([])
        expect(env.rows.get(first.taskID)!.harnessInstanceID).toBe("claude-code")
        expect(env.prompts.some((prompt) => prompt.text.includes("Polish the HUD"))).toBe(false)
      }),
    )
  })

  test("without a setup nothing changes", async () => {
    const env = await world()
    await env.run(
      Effect.gen(function* () {
        const result = yield* lead("Ship M6")
        const row = env.rows.get(result.taskID)!
        expect(row.harnessInstanceID).toBe("claude-code")
        expect(row.harnessModel).toEqual({ id: "opus", reasoningEffort: "medium" })
      }),
    )
  })
})

describe("AC-10 answers she gives are logged", () => {
  const answerOne = (extra: Record<string, unknown>) =>
    world().then(async (env) => {
      await env.run(
        Effect.gen(function* () {
          const started = yield* lead("Ship M6")
          const asked = HarnessDelegation.invoke(
            "ask_orchestrator",
            { question: "Dash or slide first?", wait_seconds: 5 },
            started.taskID,
          )
          yield* tick
          yield* invoke("message_task", { task_id: started.taskID, text: "Dash first.", ...extra })
          yield* Effect.promise(() => asked)
          yield* tick
        }),
      )
      return env.answered
    })

  test("with the question, the answer and the reason", async () => {
    expect(await answerOne({ reason: "The user picked dash on Tuesday." })).toEqual([
      expect.objectContaining({
        title: "Project lead",
        question: "Dash or slide first?",
        answer: "Dash first.",
        reason: "The user picked dash on Tuesday.",
      }),
    ])
  })

  test("but not when the user decided", async () => {
    expect(await answerOne({ decided_by: "user" })).toEqual([])
  })
})

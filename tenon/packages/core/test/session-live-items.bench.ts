import { mkdtempSync, rmSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { DateTime, Effect } from "effect"
import { Database } from "@tenon/core/database/database"
import { LayerNode } from "@tenon/core/effect/layer-node"
import { makeGlobalNode } from "@tenon/core/effect/app-node"
import { EventV2 } from "@tenon/core/event"
import { ModelV2 } from "@tenon/core/model"
import { Project } from "@tenon/core/project"
import { ProjectTable } from "@tenon/core/project/sql"
import { ProviderV2 } from "@tenon/core/provider"
import { AbsolutePath } from "@tenon/core/schema"
import { SessionV2 } from "@tenon/core/session"
import { SessionEvent } from "@tenon/core/session/event"
import { SessionMessage } from "@tenon/core/session/message"
import { SessionProjector } from "@tenon/core/session/projector"
import { SessionTable } from "@tenon/core/session/sql"

const directory = mkdtempSync(join(tmpdir(), "tenon-live-items-"))
const databaseNode = makeGlobalNode({
  service: Database.Service,
  layer: Database.layerFromPath(join(directory, "bench.db")),
  deps: [],
})
const layer = LayerNode.compile(LayerNode.group([Database.node, EventV2.node, SessionProjector.node]), [
  [Database.node, databaseNode],
])
const sessionID = SessionV2.ID.make("ses_live_items_bench")
const timestamp = DateTime.makeUnsafe(1)
const model = { id: ModelV2.ID.make("model"), providerID: ProviderV2.ID.make("provider") }
const sizes = [0.05, 1, 4, 16]
const samples = 8

const text = (length: number) =>
  "const value = compute(input) // line\n".repeat(Math.ceil(length / 37)).slice(0, length)

const program = Effect.gen(function* () {
  const { db } = yield* Database.Service
  const events = yield* EventV2.Service
  yield* db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
    .onConflictDoNothing()
    .run()
  yield* db
    .insert(SessionTable)
    .values({
      id: sessionID,
      project_id: Project.ID.global,
      slug: "bench",
      directory: "/project",
      title: "bench",
      version: "test",
    })
    .run()

  const tool = (assistantMessageID: SessionMessage.ID, callID: string, output: string) =>
    Effect.gen(function* () {
      const base = { sessionID, assistantMessageID, timestamp, callID }
      const content = [{ type: "text" as const, text: output }]
      yield* events.publish(SessionEvent.Tool.Input.Started, { ...base, name: "read" })
      yield* events.publish(SessionEvent.Tool.Input.Ended, { ...base, text: "{}" })
      yield* events.publish(SessionEvent.Tool.Called, {
        ...base,
        tool: "read",
        input: { path: "a.ts" },
        provider: { executed: true },
      })
      yield* events.publish(SessionEvent.Tool.Progress, { ...base, structured: {}, content })
      yield* events.publish(SessionEvent.Tool.Success, {
        ...base,
        structured: {},
        content,
        provider: { executed: true },
      })
    })

  for (const megabytes of sizes) {
    const assistantMessageID = SessionMessage.ID.create()
    yield* events.publish(SessionEvent.Step.Started, {
      sessionID,
      assistantMessageID,
      timestamp,
      agent: "build",
      model,
    })
    const chunks = megabytes < 1 ? 1 : 4
    for (let index = 0; index < chunks; index++)
      yield* tool(assistantMessageID, `seed_${index}`, text((megabytes * 1e6) / chunks))
    const durations: number[] = []
    for (let index = 0; index < samples; index++) {
      const start = performance.now()
      yield* tool(assistantMessageID, `call_${index}`, text(2_000))
      durations.push((performance.now() - start) / 5)
    }
    const start = performance.now()
    yield* events.publish(SessionEvent.Step.Ended, {
      sessionID,
      assistantMessageID,
      timestamp,
      finish: "stop",
      cost: 0,
      tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    })
    const settle = performance.now() - start
    const median = durations.toSorted((left, right) => left - right)[Math.floor(samples / 2)]!
    console.log(`message=${megabytes}MB event_median_ms=${median.toFixed(2)} step_end_ms=${settle.toFixed(1)}`)
  }
})

await Effect.runPromise(program.pipe(Effect.scoped, Effect.provide(layer)) as Effect.Effect<void>).finally(() =>
  rmSync(directory, { recursive: true, force: true, maxRetries: 5 }),
)

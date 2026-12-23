import { afterAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { sql } from "drizzle-orm"
import { DateTime, Effect, Exit, Schema } from "effect"
import { Database } from "@tenon/core/database/database"
import { makeGlobalNode } from "@tenon/core/effect/app-node"
import { LayerNode } from "@tenon/core/effect/layer-node"
import { EventV2 } from "@tenon/core/event"
import { ModelV2 } from "@tenon/core/model"
import { Project } from "@tenon/core/project"
import { ProjectTable } from "@tenon/core/project/sql"
import { ProviderV2 } from "@tenon/core/provider"
import { AbsolutePath } from "@tenon/core/schema"
import { SessionV2 } from "@tenon/core/session"
import { SessionEvent } from "@tenon/core/session/event"
import { SessionHistory } from "@tenon/core/session/history"
import { SessionMessage } from "@tenon/core/session/message"
import { SessionMessageUpdater } from "@tenon/core/session/message-updater"
import { SessionProjector } from "@tenon/core/session/projector"
import { SessionTable } from "@tenon/core/session/sql"
import { SessionStore } from "@tenon/core/session/store"
import { ThreadSearch } from "@tenon/core/thread-search"

const directory = mkdtempSync(join(tmpdir(), "tenon-live-verify-"))
afterAll(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }))
let files = 0
const layerFor = (file: string) =>
  LayerNode.compile(LayerNode.group([Database.node, EventV2.node, SessionProjector.node, SessionStore.node]), [
    [Database.node, makeGlobalNode({ service: Database.Service, layer: Database.layerFromPath(file), deps: [] })],
  ])
type Services = Database.Service | EventV2.Service | SessionStore.Service
const open = <A, E>(file: string, body: Effect.Effect<A, E, Services>) =>
  Effect.runPromise(body.pipe(Effect.scoped, Effect.provide(layerFor(file))) as Effect.Effect<A, E>)
const fresh = () => join(directory, `verify-${files++}.db`)

const sessionID = SessionV2.ID.make("ses_live_verify")
const at = (millis: number) => DateTime.makeUnsafe(millis)
const model = { id: ModelV2.ID.make("model"), providerID: ProviderV2.ID.make("provider") }
const encode = Schema.encodeSync(SessionMessage.Message)
const plain = (messages: readonly SessionMessage.Message[]) =>
  JSON.parse(JSON.stringify(messages.map((message) => encode(message)))) as any[]
const step = (id: SessionMessage.ID, time = 1) => ({ sessionID, assistantMessageID: id, timestamp: at(time) })
const text = (value: string) => [{ type: "text" as const, text: value }]

const seed = Effect.gen(function* () {
  const { db } = yield* Database.Service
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
      slug: "v",
      directory: "/project",
      title: "v",
      version: "t",
    })
    .run()
})
const count = Effect.gen(function* () {
  const { db } = yield* Database.Service
  return (yield* db.get<{ n: number }>(sql`SELECT count(*) AS n FROM session_message_item`))!.n
})
const context = Effect.flatMap(SessionStore.Service, (store) => store.context(sessionID)).pipe(Effect.map(plain))

const tracked = Effect.gen(function* () {
  const events = yield* EventV2.Service
  const state: SessionMessageUpdater.MemoryState = { messages: [] }
  const memory = SessionMessageUpdater.memory(state)
  return {
    state,
    publish: <D extends EventV2.Definition>(definition: D, data: EventV2.Data<D>) =>
      Effect.gen(function* () {
        const event = yield* events.publish(definition, data)
        yield* SessionMessageUpdater.update(memory, event as unknown as SessionEvent.Event)
        expect(yield* context).toEqual(plain(state.messages))
      }),
  }
})

describe("live message items (verification)", () => {
  test("AC-1: interleaved items, shared ids, repeated ids and unknown ids match the oracle", () =>
    open(
      fresh(),
      Effect.gen(function* () {
        yield* seed
        const { publish } = yield* tracked
        const id = SessionMessage.ID.create()
        yield* publish(SessionEvent.Step.Started, { ...step(id), agent: "build", model })
        yield* publish(SessionEvent.Text.Started, { ...step(id), textID: "same" })
        yield* publish(SessionEvent.Reasoning.Started, { ...step(id), reasoningID: "same" })
        yield* publish(SessionEvent.Tool.Input.Started, { ...step(id), callID: "same", name: "bash" })
        yield* publish(SessionEvent.Tool.Input.Started, { ...step(id), callID: "other", name: "bash" })
        yield* publish(SessionEvent.Tool.Called, {
          ...step(id, 2),
          callID: "same",
          tool: "bash",
          input: { command: 'é "quoted" 🎉' },
          provider: { executed: false, metadata: { acp: { a: 1 } } },
        })
        yield* publish(SessionEvent.Text.Ended, { ...step(id), textID: "same", text: "first" })
        yield* publish(SessionEvent.Text.Started, { ...step(id), textID: "same" })
        yield* publish(SessionEvent.Text.Ended, { ...step(id), textID: "same", text: "second" })
        yield* publish(SessionEvent.Reasoning.Ended, { ...step(id, 3), reasoningID: "same", text: "why" })
        yield* publish(SessionEvent.Tool.Failed, {
          ...step(id, 4),
          callID: "other",
          error: { type: "unknown", message: "no" },
          provider: { executed: false },
        })
        yield* publish(SessionEvent.Tool.Background, { ...step(id), callID: "same", state: "running" })
        yield* publish(SessionEvent.Tool.Success, {
          ...step(id, 5),
          callID: "same",
          structured: { ok: true },
          content: text("out"),
          outputPaths: ["/tmp/out"],
          result: { type: "text", value: "out" },
          provider: { executed: true },
        })
        yield* publish(SessionEvent.Text.Ended, { ...step(id), textID: "missing", text: "ignored" })
        yield* publish(SessionEvent.Tool.Progress, { ...step(id), callID: "missing", structured: {}, content: [] })
        expect(yield* count).toBe(5)
      }),
    ))

  test("AC-3: starting the next step settles an abandoned live step", () =>
    open(
      fresh(),
      Effect.gen(function* () {
        yield* seed
        const { publish } = yield* tracked
        const first = SessionMessage.ID.create()
        const second = SessionMessage.ID.create()
        yield* publish(SessionEvent.Step.Started, { ...step(first), agent: "build", model })
        yield* publish(SessionEvent.Tool.Input.Started, { ...step(first), callID: "a", name: "read" })
        yield* publish(SessionEvent.Step.Started, { ...step(second, 9), agent: "build", model })
        expect(yield* count).toBe(0)
        yield* publish(SessionEvent.Tool.Input.Started, { ...step(second), callID: "a", name: "read" })
        yield* publish(SessionEvent.Tool.Called, {
          ...step(first, 10),
          callID: "a",
          tool: "read",
          input: {},
          provider: { executed: false },
        })
        const { db } = yield* Database.Service
        expect(
          (yield* db.all<{ live: number }>(sql`SELECT live FROM session_message ORDER BY seq`)).map((row) => row.live),
        ).toEqual([0, 1])
      }),
    ))

  test("AC-3: a live step survives closing and reopening the database", async () => {
    const file = fresh()
    const id = SessionMessage.ID.create()
    const before = await open(
      file,
      Effect.gen(function* () {
        yield* seed
        const { publish } = yield* tracked
        yield* publish(SessionEvent.Step.Started, { ...step(id), agent: "build", model })
        yield* publish(SessionEvent.Tool.Input.Started, { ...step(id), callID: "a", name: "read" })
        yield* publish(SessionEvent.Text.Started, { ...step(id), textID: "t" })
        yield* publish(SessionEvent.Text.Ended, { ...step(id), textID: "t", text: "kept" })
        return yield* context
      }),
    )
    await open(
      file,
      Effect.gen(function* () {
        expect(yield* context).toEqual(before)
        const events = yield* EventV2.Service
        yield* events.publish(SessionEvent.Tool.Called, {
          ...step(id),
          callID: "a",
          tool: "read",
          input: {},
          provider: { executed: false },
        })
        yield* events.publish(SessionEvent.Step.Failed, { ...step(id), error: { type: "unknown", message: "x" } })
        const [message] = yield* context
        expect(message.content.map((item: any) => item.id)).toEqual(["a", "t"])
        expect(message.content[0].state.status).toBe("running")
        expect(yield* count).toBe(0)
      }),
    )
  })

  test("AC-3: an event whose commit fails leaves items and row unchanged", () =>
    open(
      fresh(),
      Effect.gen(function* () {
        yield* seed
        const events = yield* EventV2.Service
        const id = SessionMessage.ID.create()
        yield* events.publish(SessionEvent.Step.Started, { ...step(id), agent: "build", model })
        yield* events.publish(SessionEvent.Tool.Input.Started, { ...step(id), callID: "a", name: "read" })
        const before = yield* context
        const failing = { commit: () => Effect.die("rollback") }
        const called = yield* events
          .publish(
            SessionEvent.Tool.Called,
            { ...step(id), callID: "a", tool: "read", input: {}, provider: { executed: false } },
            failing,
          )
          .pipe(Effect.exit)
        const settled = yield* events
          .publish(SessionEvent.Step.Failed, { ...step(id), error: { type: "unknown", message: "x" } }, failing)
          .pipe(Effect.exit)
        expect([Exit.isFailure(called), Exit.isFailure(settled)]).toEqual([true, true])
        expect(yield* context).toEqual(before)
        expect(yield* count).toBe(1)
      }),
    ))

  test("AC-5: an open step written by an older build keeps working inline", () =>
    open(
      fresh(),
      Effect.gen(function* () {
        yield* seed
        const { db } = yield* Database.Service
        const events = yield* EventV2.Service
        const id = SessionMessage.ID.create()
        const data = JSON.stringify({
          agent: "build",
          model,
          time: { created: 1 },
          content: [
            { type: "tool", id: "a", name: "read", time: { created: 1 }, state: { status: "pending", input: "" } },
          ],
        })
        yield* db.run(
          sql`INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (${id}, ${sessionID}, 'assistant', 0, 1, 1, ${data})`,
        )
        yield* events.publish(SessionEvent.Tool.Called, {
          ...step(id),
          callID: "a",
          tool: "read",
          input: {},
          provider: { executed: false },
        })
        yield* events.publish(SessionEvent.Text.Started, { ...step(id), textID: "t" })
        const [message] = yield* context
        expect(message.content.map((item: any) => item.id)).toEqual(["a", "t"])
        expect(message.content[0].state.status).toBe("running")
        expect(yield* count).toBe(0)
      }),
    ))

  test("AC-6: live search handles quotes, wildcards and ignores tool output and reasoning", () =>
    open(
      fresh(),
      Effect.gen(function* () {
        yield* seed
        const { publish } = yield* tracked
        const id = SessionMessage.ID.create()
        yield* publish(SessionEvent.Step.Started, { ...step(id), agent: "build", model })
        yield* publish(SessionEvent.Text.Started, { ...step(id), textID: "t" })
        yield* publish(SessionEvent.Text.Ended, { ...step(id), textID: "t", text: 'say "hello" at 50%\nnext' })
        yield* publish(SessionEvent.Reasoning.Started, { ...step(id), reasoningID: "r" })
        yield* publish(SessionEvent.Reasoning.Ended, { ...step(id), reasoningID: "r", text: "hiddenword" })
        const find = (query: string) => ThreadSearch.search(query, 5).pipe(Effect.map((hits) => hits.length))
        expect(yield* find('"hello"')).toBe(1)
        expect(yield* find("50%")).toBe(1)
        expect(yield* find("0%")).toBe(1)
        expect(yield* find("5_%")).toBe(0)
        expect(yield* find("hiddenword")).toBe(0)
      }),
    ))

  test("AC-7: committing a revert drops the live step and its items", () =>
    open(
      fresh(),
      Effect.gen(function* () {
        yield* seed
        const { db } = yield* Database.Service
        const events = yield* EventV2.Service
        const id = SessionMessage.ID.create()
        yield* events.publish(SessionEvent.Step.Started, { ...step(id), agent: "build", model })
        yield* events.publish(SessionEvent.Tool.Input.Started, { ...step(id), callID: "a", name: "read" })
        yield* events.publish(SessionEvent.RevertEvent.Committed, { sessionID, messageID: id, timestamp: at(2) })
        expect(yield* count).toBe(0)
        expect(yield* SessionHistory.load(db, sessionID)).toEqual([])
      }),
    ))
})

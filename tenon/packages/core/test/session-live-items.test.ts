import { describe, expect } from "bun:test"
import { eq, sql } from "drizzle-orm"
import { DateTime, Effect, Schema } from "effect"
import { Database } from "@tenon/core/database/database"
import { LayerNode } from "@tenon/core/effect/layer-node"
import { EventV2 } from "@tenon/core/event"
import { GithubThreads } from "@tenon/core/github/threads"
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
import { testEffect } from "./lib/effect"

const it = testEffect(
  LayerNode.compile(LayerNode.group([Database.node, EventV2.node, SessionProjector.node, SessionStore.node])),
)
const sessionID = SessionV2.ID.make("ses_live_items")
const timestamp = DateTime.makeUnsafe(1)
const model = { id: ModelV2.ID.make("model"), providerID: ProviderV2.ID.make("provider") }
const encode = Schema.encodeSync(SessionMessage.Message)
const plain = (messages: readonly SessionMessage.Message[]) =>
  JSON.parse(JSON.stringify(messages.map((message) => encode(message)))) as unknown

const setup = Effect.gen(function* () {
  const { db } = yield* Database.Service
  const events = yield* EventV2.Service
  const store = yield* SessionStore.Service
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
      slug: "live",
      directory: "/project",
      title: "Untitled",
      version: "test",
    })
    .run()
  const expected: SessionMessageUpdater.MemoryState = { messages: [] }
  const memory = SessionMessageUpdater.memory(expected)
  const publish = <D extends EventV2.Definition>(definition: D, data: EventV2.Data<D>) =>
    Effect.gen(function* () {
      const event = yield* events.publish(definition, data)
      yield* SessionMessageUpdater.update(memory, event as unknown as SessionEvent.Event)
      expect(plain(yield* store.context(sessionID))).toEqual(plain(expected.messages))
    })
  const items = db.all<{ message_id: string; ordinal: number; type: string; item_id: string }>(
    sql.raw("SELECT message_id, ordinal, type, item_id FROM session_message_item ORDER BY message_id, ordinal"),
  )
  const row = (id: string) =>
    db.get<{ live: number; data: string }>(sql`SELECT live, data FROM session_message WHERE id = ${id}`)
  return { db, events, store, expected, publish, items, row }
})

const base = (assistantMessageID: SessionMessage.ID) => ({ sessionID, assistantMessageID, timestamp })
const started = (assistantMessageID: SessionMessage.ID) => ({ ...base(assistantMessageID), agent: "build", model })
const ended = (assistantMessageID: SessionMessage.ID) => ({
  ...base(assistantMessageID),
  finish: "stop",
  cost: 1,
  tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
})
const content = (text: string) => [{ type: "text" as const, text }]

type Publish = Effect.Success<typeof setup>["publish"]

const runTool = (publish: Publish, assistantMessageID: SessionMessage.ID, callID: string, output: string) =>
  Effect.gen(function* () {
    const tool = { ...base(assistantMessageID), callID }
    yield* publish(SessionEvent.Tool.Input.Started, { ...tool, name: "read" })
    yield* publish(SessionEvent.Tool.Input.Ended, { ...tool, text: "{}" })
    yield* publish(SessionEvent.Tool.Called, {
      ...tool,
      tool: "read",
      input: { path: "a.ts" },
      provider: { executed: true },
    })
    yield* publish(SessionEvent.Tool.Progress, { ...tool, structured: { step: 1 }, content: content("partial") })
    yield* publish(SessionEvent.Tool.Success, {
      ...tool,
      structured: {},
      content: content(output),
      provider: { executed: true, metadata: { acp: { note: output } } },
    })
  })

describe("live message items", () => {
  it.effect("AC-1 and AC-3: every read matches the in-memory updater and settling folds the content", () =>
    Effect.gen(function* () {
      const { publish, items, row, store, expected } = yield* setup
      const id = SessionMessage.ID.create()
      yield* publish(SessionEvent.Step.Started, started(id))
      expect((yield* row(id))?.live).toBe(1)
      yield* publish(SessionEvent.Reasoning.Started, { ...base(id), reasoningID: "r1" })
      yield* publish(SessionEvent.Reasoning.Ended, { ...base(id), reasoningID: "r1", text: "thinking" })
      yield* publish(SessionEvent.Text.Started, { ...base(id), textID: "t1" })
      yield* publish(SessionEvent.Text.Ended, { ...base(id), textID: "t1", text: "hello" })
      yield* runTool(publish, id, "c1", "file body")
      expect((yield* items).map((item) => [item.type, item.item_id])).toEqual([
        ["reasoning", "r1"],
        ["text", "t1"],
        ["tool", "c1"],
      ])
      const single = yield* store.message(id)
      expect(plain([single!.message])).toEqual(plain(expected.messages))
      yield* publish(SessionEvent.Step.Ended, ended(id))
      expect(yield* items).toEqual([])
      const settled = yield* row(id)
      expect(settled?.live).toBe(0)
      expect(JSON.parse(settled!.data).content).toHaveLength(3)
    }),
  )

  it.effect("AC-2: item events leave the message row untouched while the step is live", () =>
    Effect.gen(function* () {
      const { db, publish, row } = yield* setup
      const id = SessionMessage.ID.create()
      yield* publish(SessionEvent.Step.Started, started(id))
      yield* db.run("CREATE TABLE row_writes (id TEXT)")
      yield* db.run(
        "CREATE TRIGGER row_writes_au AFTER UPDATE ON session_message BEGIN INSERT INTO row_writes VALUES (old.id); END",
      )
      yield* runTool(publish, id, "c1", "x".repeat(50_000))
      yield* runTool(publish, id, "c2", "y".repeat(50_000))
      expect(yield* db.all(sql`SELECT id FROM row_writes`)).toEqual([])
      expect((yield* row(id))!.data.length).toBeLessThan(1_000)
      yield* publish(SessionEvent.Step.Ended, ended(id))
      expect(yield* db.all(sql`SELECT id FROM row_writes`)).toHaveLength(1)
    }),
  )

  it.effect("AC-3: a failed step folds its content too", () =>
    Effect.gen(function* () {
      const { publish, items, row } = yield* setup
      const id = SessionMessage.ID.create()
      yield* publish(SessionEvent.Step.Started, started(id))
      yield* runTool(publish, id, "c1", "done")
      yield* publish(SessionEvent.Step.Failed, { ...base(id), error: { type: "unknown", message: "boom" } })
      expect(yield* items).toEqual([])
      expect((yield* row(id))?.live).toBe(0)
    }),
  )

  it.effect("AC-4: a background update after settlement still lands", () =>
    Effect.gen(function* () {
      const { publish, items } = yield* setup
      const id = SessionMessage.ID.create()
      yield* publish(SessionEvent.Step.Started, started(id))
      yield* runTool(publish, id, "c1", "running in background")
      yield* publish(SessionEvent.Step.Ended, ended(id))
      yield* publish(SessionEvent.Tool.Background, { ...base(id), callID: "c1", state: "completed", exit: 0 })
      expect(yield* items).toEqual([])
    }),
  )

  it.effect("AC-6: search and GitHub mentions see a live step", () =>
    Effect.gen(function* () {
      const { publish } = yield* setup
      const id = SessionMessage.ID.create()
      yield* publish(SessionEvent.Step.Started, started(id))
      yield* publish(SessionEvent.Text.Started, { ...base(id), textID: "t1" })
      yield* publish(SessionEvent.Text.Ended, { ...base(id), textID: "t1", text: "Rotate the signing qz key" })
      yield* runTool(publish, id, "c1", "opened https://github.com/acme/app/pull/42")
      for (const query of ["signing", "qz"])
        expect((yield* ThreadSearch.search(query, 10)).map((hit) => hit.id)).toEqual([sessionID])
      const live = yield* GithubThreads.mentions("/project", "acme/app")
      expect(live).toHaveLength(1)
      expect(live[0]!.text).toContain("github.com/acme/app/pull/42")
      yield* publish(SessionEvent.Step.Ended, ended(id))
      for (const query of ["signing", "qz"])
        expect((yield* ThreadSearch.search(query, 10)).map((hit) => hit.id)).toEqual([sessionID])
      expect(yield* GithubThreads.mentions("/project", "acme/app")).toHaveLength(1)
    }),
  )

  it.effect("AC-7: deleting a session removes its live items", () =>
    Effect.gen(function* () {
      const { db, publish, items } = yield* setup
      const id = SessionMessage.ID.create()
      yield* publish(SessionEvent.Step.Started, started(id))
      yield* runTool(publish, id, "c1", "done")
      expect(yield* items).toHaveLength(1)
      yield* db.delete(SessionTable).where(eq(SessionTable.id, sessionID)).run()
      expect(yield* items).toEqual([])
      expect(yield* SessionHistory.load(db, sessionID)).toEqual([])
    }),
  )
})

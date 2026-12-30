import { describe, expect } from "bun:test"
import { constants, zstdCompressSync } from "node:zlib"
import { eq, sql } from "drizzle-orm"
import { DateTime, Effect } from "effect"
import { Database } from "@tenon/core/database/database"
import { OlderVersion } from "@tenon/core/database/older-version"
import { ThreadPackCodec } from "@tenon/core/database/thread-pack-codec"
import { ThreadSearchIndex } from "@tenon/core/database/thread-search-index"
import { AppNodeBuilder } from "@tenon/core/effect/app-node-builder"
import { LayerNode } from "@tenon/core/effect/layer-node"
import { EventV2 } from "@tenon/core/event"
import { EventTable, ThreadPackTable } from "@tenon/core/event/sql"
import { EventStore } from "@tenon/core/event/store"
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
import { SessionProjector } from "@tenon/core/session/projector"
import { PartTable, SessionMessageTable, SessionTable } from "@tenon/core/session/sql"
import { ThreadSearch } from "@tenon/core/thread-search"
import { SessionV1 } from "@tenon/core/v1/session"
import { testEffect } from "./lib/effect"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([Database.node, EventV2.node, SessionProjector.node]), []))
const sessionID = SessionV2.ID.make("ses_pack")
const timestamp = DateTime.makeUnsafe(1)
const model = { id: ModelV2.ID.make("model"), providerID: ProviderV2.ID.make("provider") }
const output = "const żółw = compute(🐢) // line\n".repeat(200)

const seed = Effect.gen(function* () {
  const { db } = yield* Database.Service
  yield* db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
    .run()
  yield* db
    .insert(SessionTable)
    .values({
      id: sessionID,
      project_id: Project.ID.global,
      slug: "pack",
      directory: "/project",
      title: "Untitled",
      version: "test",
    })
    .run()
  return db
})

const turn = (index: number, finished = true) =>
  Effect.gen(function* () {
    const events = yield* EventV2.Service
    const messageID = SessionMessage.ID.create()
    const prompt = { text: `Prompt number ${index} about the lighthouse ${"padding ".repeat(60)}` }
    yield* events.publish(SessionEvent.PromptAdmitted, { sessionID, messageID, timestamp, prompt, delivery: "steer" })
    yield* events.publish(SessionEvent.Prompted, { sessionID, messageID, timestamp, prompt, delivery: "steer" })
    const assistantMessageID = SessionMessage.ID.create()
    const base = { sessionID, assistantMessageID, timestamp }
    yield* events.publish(SessionEvent.Step.Started, { ...base, agent: "build", model })
    const callID = `call-${index}`
    yield* events.publish(SessionEvent.Tool.Input.Started, { ...base, callID, name: "bash" })
    yield* events.publish(SessionEvent.Tool.Input.Ended, { ...base, callID, text: "{}" })
    yield* events.publish(SessionEvent.Tool.Called, {
      ...base,
      callID,
      tool: "bash",
      input: { command: "ls" },
      provider: { executed: true },
    })
    yield* events.publish(SessionEvent.Tool.Success, {
      ...base,
      callID,
      structured: {},
      content: [{ type: "text", text: `${output}https://github.com/acme/app/pull/${index + 40}` }],
      result: { type: "text", value: output },
      provider: { executed: true },
    })
    yield* events.publish(SessionEvent.Text.Started, { ...base, textID: "text" })
    yield* events.publish(SessionEvent.Text.Ended, { ...base, textID: "text", text: `Answered with quokka ${index}` })
    if (!finished) return assistantMessageID
    yield* events.publish(SessionEvent.Step.Ended, {
      ...base,
      finish: "stop",
      cost: 1,
      tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
    })
    return assistantMessageID
  })

const legacyPart = (text: string) =>
  Effect.gen(function* () {
    const events = yield* EventV2.Service
    yield* events.publish(SessionV1.Event.PartUpdated, {
      sessionID,
      time: 1,
      part: SessionV1.TextPart.make({
        id: SessionV1.PartID.make("prt_pack"),
        messageID: SessionV1.MessageID.make("msg_legacy"),
        sessionID,
        type: "text",
        text,
      }),
    })
  })

const packAll = Effect.gen(function* () {
  const { db } = yield* Database.Service
  let packs = 0
  while (yield* EventStore.packNext(db, sessionID)) packs++
  return packs
})

const observe = Effect.gen(function* () {
  const { db } = yield* Database.Service
  return {
    events: yield* EventStore.read(db, { aggregateID: sessionID }),
    window: yield* EventStore.read(db, { aggregateID: sessionID, after: 3, limit: 7 }),
    typed: yield* EventStore.read(db, { aggregateID: sessionID, types: ["session.next.tool.success.1"], limit: 2 }),
    history: yield* SessionHistory.load(db, sessionID),
    messages: yield* db.select().from(SessionMessageTable).orderBy(SessionMessageTable.seq).all(),
    parts: yield* db.select().from(PartTable).all(),
    usage: yield* db.all(sql`SELECT * FROM token_usage_entry ORDER BY id`),
    long: yield* ThreadSearch.search("quokka", 5),
    short: yield* ThreadSearch.search("qu", 5),
    hidden: yield* ThreadSearch.search("compute", 5),
    mentions: yield* GithubThreads.mentions("/project", "acme/app"),
    otherRepo: yield* GithubThreads.mentions("/project", "acme/other"),
    bytes: yield* EventStore.usage(db),
  }
})

const stored = (kind: "text" | "blob") =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    return (yield* db.get<{ total: number }>(
      sql`SELECT count(*) AS total FROM session_message WHERE typeof(data) = ${kind}`,
    ))!.total
  })

describe("thread packs", () => {
  it.effect("reads the same events, messages, usage and search results after packing", () =>
    Effect.gen(function* () {
      const db = yield* seed
      yield* db.run(
        `INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES ('msg_legacy', '${sessionID}', 1, 1, '{}')`,
      )
      for (let index = 0; index < 4; index++) yield* turn(index)
      yield* legacyPart(`legacy ${"words ".repeat(100)}`)
      const before = yield* observe
      expect(yield* packAll).toBe(1)
      expect((yield* db.select().from(EventTable).all()).length).toBe(0)
      expect(yield* stored("blob")).toBe(8)
      expect(yield* observe).toEqual({ ...before, short: [] })
      expect(before.short).toHaveLength(1)
      expect(before.long).toHaveLength(1)
      expect(before.mentions.length).toBeGreaterThan(0)
      expect(before.otherRepo).toEqual([])
    }),
  )

  it.effect("continues, replays and updates a packed thread", () =>
    Effect.gen(function* () {
      const db = yield* seed
      const events = yield* EventV2.Service
      yield* db.run(
        `INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES ('msg_legacy', '${sessionID}', 1, 1, '{}')`,
      )
      yield* turn(0)
      yield* legacyPart(`first ${"words ".repeat(100)}`)
      yield* packAll
      yield* legacyPart("second")
      expect((yield* db.select().from(PartTable).get())!.data).toMatchObject({ text: "second" })
      yield* turn(1)
      const all = yield* EventStore.read(db, { aggregateID: sessionID })
      expect(all.map((event) => event.seq)).toEqual(all.map((_, index) => index))
      const first = { ...all[2]!, aggregateID: sessionID }
      yield* events.replay(first)
      const diverged = yield* events.replay({ ...first, data: { ...first.data, agent: "other" } }).pipe(Effect.exit)
      expect(diverged._tag).toBe("Failure")
      const reused = yield* events.replay({ ...first, seq: all.length }).pipe(Effect.exit)
      expect(String(reused)).toContain("already exists")
    }),
  )

  it.effect("leaves a running message and its events alone", () =>
    Effect.gen(function* () {
      const db = yield* seed
      yield* turn(0)
      const running = yield* turn(1, false)
      yield* packAll
      const row = (yield* db.select().from(SessionMessageTable).where(eq(SessionMessageTable.id, running)).get())!
      const live = yield* db.select().from(EventTable).orderBy(EventTable.seq).all()
      expect(row.live).toBe(1)
      expect(live[0]!.seq).toBe(row.seq)
      expect(yield* packAll).toBe(0)
    }),
  )

  it.effect("restores message text when only the events are removed, and drops packs with them", () =>
    Effect.gen(function* () {
      const db = yield* seed
      const events = yield* EventV2.Service
      yield* turn(0)
      const before = yield* SessionHistory.load(db, sessionID)
      yield* packAll
      yield* events.remove(sessionID)
      expect(yield* db.select().from(ThreadPackTable).all()).toEqual([])
      expect(yield* stored("blob")).toBe(0)
      expect(yield* SessionHistory.load(db, sessionID)).toEqual(before)
    }),
  )

  it.effect("rebuilds the search index from packed rows", () =>
    Effect.gen(function* () {
      const db = yield* seed
      yield* turn(0)
      yield* packAll
      yield* db.run(`DROP TRIGGER ${ThreadSearchIndex.PREFIX}_part_ai`)
      expect(yield* ThreadSearchIndex.ensure(db)).toBe(true)
      expect(yield* ThreadSearch.search("lighthouse", 5)).toHaveLength(1)
      expect(yield* ThreadSearch.search("quokka", 5)).toHaveLength(1)
    }),
  )

  it.effect("splits large threads at message boundaries", () =>
    Effect.gen(function* () {
      const db = yield* seed
      for (let index = 0; index < 80; index++) yield* turn(index)
      const before = yield* EventStore.read(db, { aggregateID: sessionID })
      expect(yield* packAll).toBeGreaterThan(1)
      const packs = yield* db.select().from(ThreadPackTable).orderBy(ThreadPackTable.first_seq).all()
      const starts = new Set((yield* db.select().from(SessionMessageTable).all()).map((row) => row.seq))
      expect(packs.slice(1).every((pack) => starts.has(pack.first_seq!))).toBe(true)
      expect(yield* EventStore.read(db, { aggregateID: sessionID })).toEqual(before)
    }),
  )

  it.effect("prepares the database for a version that knows no packs", () =>
    Effect.gen(function* () {
      const db = yield* seed
      yield* db.run(
        `INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES ('msg_legacy', '${sessionID}', 1, 1, '{}')`,
      )
      for (let index = 0; index < 80; index++) yield* turn(index)
      yield* legacyPart(`legacy ${"words ".repeat(100)}`)
      const raw = Effect.gen(function* () {
        return {
          events: yield* db.all(sql`SELECT * FROM event ORDER BY seq`),
          messages: yield* db.all(sql`SELECT id, seq, type, live, data FROM session_message ORDER BY seq`),
          parts: yield* db.all(sql`SELECT * FROM part`),
          legacy: yield* db.all(sql`SELECT * FROM message`),
        }
      })
      const before = yield* raw
      const seen = yield* observe
      expect(yield* packAll).toBeGreaterThan(1)

      expect(yield* OlderVersion.prepare()).toBe(1)
      expect(yield* raw).toEqual(before)
      expect(yield* stored("blob")).toBe(0)
      expect(yield* db.select().from(ThreadPackTable).all()).toEqual([])
      expect(yield* db.all(sql`SELECT name FROM sqlite_master WHERE name LIKE 'thread_search%'`)).toEqual([])
      expect(yield* OlderVersion.prepare()).toBe(0)

      expect(yield* ThreadSearchIndex.ensure(db)).toBe(true)
      expect((yield* observe).long.length).toBe(seen.long.length)
      expect(yield* packAll).toBeGreaterThan(1)
    }),
  )

  it.effect("expands only its own pointers", () =>
    Effect.gen(function* () {
      const encoded = yield* Effect.promise(() => ThreadPackCodec.encode({ events: [], rows: ["one", "żółw"] }))
      const packs = ThreadPackCodec.expander(() => encoded.data)
      const other = Buffer.from("TNPK-not-a-pointer")
      const rows: Record<string, unknown>[] = [{ a: ThreadPackCodec.pointer(1, 1, ""), b: other }]
      expect(packs.rows(rows)).toEqual([{ a: "żółw", b: other }])
    }),
  )

  it.live("forgets opened packs after an idle period and reads a level 19 pack", () =>
    Effect.gen(function* () {
      const encoded = yield* Effect.promise(() => ThreadPackCodec.encode({ events: [], rows: ["kept"] }))
      let loads = 0
      const packs = ThreadPackCodec.expander(() => {
        loads++
        return encoded.data
      }, 20)
      const read = () => packs.rows([{ a: ThreadPackCodec.pointer(1, 0, "") as unknown }])[0]!.a
      expect([read(), read()]).toEqual(["kept", "kept"])
      expect(loads).toBe(1)
      yield* Effect.sleep("60 millis")
      expect(read()).toBe("kept")
      expect(loads).toBe(2)

      const header = Buffer.from("[4]")
      const size = Buffer.alloc(4)
      size.writeUInt32LE(header.byteLength)
      const old = zstdCompressSync(Buffer.concat([size, header, Buffer.from("kept")]), {
        params: { [constants.ZSTD_c_compressionLevel]: 19 },
      })
      expect(ThreadPackCodec.decodeRows(old)(0)).toBe("kept")
    }),
  )

  it.effect("measures only threads that changed since the last sweep", () =>
    Effect.gen(function* () {
      const db = yield* seed
      for (let index = 0; index < 4; index++) yield* turn(index)
      expect((yield* EventStore.sequences(db)).map((item) => item.aggregateID)).toEqual([sessionID])
      expect(yield* EventStore.pendingBytes(db, sessionID)).toBeGreaterThan(4_000)
      expect(yield* EventStore.pendingBytes(db, "ses_missing")).toBe(0)
    }),
  )

  it.effect("uses the thread indexes for part and item lookups", () =>
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      const plan = (query: ReturnType<typeof sql>) =>
        db
          .all<{ detail: string }>(sql`EXPLAIN QUERY PLAN ${query}`)
          .pipe(Effect.map((rows) => rows.map((row) => row.detail).join("; ")))
      expect(yield* plan(sql`SELECT data FROM part WHERE session_id = 'a' ORDER BY time_created, id`)).toContain(
        "part_session_time_created_id_idx",
      )
      expect(yield* plan(sql`SELECT message_id FROM session_message_item WHERE type = 'text'`)).toContain(
        "session_message_item_type_message_idx",
      )
    }),
  )
})

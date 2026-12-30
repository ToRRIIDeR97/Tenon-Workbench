import { describe, expect } from "bun:test"
import { sql } from "drizzle-orm"
import { Effect, Fiber } from "effect"
import { Database } from "@tenon/core/database/database"
import { ThreadSearchIndex } from "@tenon/core/database/thread-search-index"
import { AppNodeBuilder } from "@tenon/core/effect/app-node-builder"
import { LayerNode } from "@tenon/core/effect/layer-node"
import { ThreadSearch } from "@tenon/core/thread-search"
import { testEffect } from "./lib/effect"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([Database.node]), []))

const setup = Effect.gen(function* () {
  const db = (yield* Database.Service).db
  yield* db.run(
    `INSERT INTO project (id, worktree, sandboxes, time_created, time_updated) VALUES ('global', '/work', '[]', 1, 1)`,
  )
  for (const id of ["ses_a", "ses_b"])
    yield* db.run(
      `INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated) VALUES ('${id}', 'global', '${id}', '/work', 'Untitled', 'test', 1, 1)`,
    )
  yield* db.run(
    `INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES ('msg_v1', 'ses_b', 1, 1, '{}')`,
  )
  return db
})

const message = (id: string, type: string, seq: number, data: string) =>
  `INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ('${id}', 'ses_a', '${type}', ${seq}, ${seq}, ${seq}, '${data}')`

const part = (id: string, data: string) =>
  `INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES ('${id}', 'msg_v1', 'ses_b', 1, 1, '${data}') ON CONFLICT(id) DO UPDATE SET data = excluded.data`

const matching = (db: Database.Interface["db"], query: string) =>
  Effect.gen(function* () {
    const ids = (fts: string) =>
      db.all<{ source_id: string }>(ThreadSearchIndex.candidates(fts, query)).pipe(Effect.orDie)
    const found = [
      ...(yield* ids(ThreadSearchIndex.MESSAGE_TEXT_TABLE)),
      ...(yield* ids(ThreadSearchIndex.PART_TEXT_TABLE)),
    ]
    return found.map((row) => row.source_id).toSorted()
  })

const untilFilling = (db: Database.Interface["db"]) =>
  Effect.promise(() => new Promise((resolve) => setImmediate(resolve))).pipe(
    Effect.andThen(documents(db)),
    Effect.repeat({ until: (ids) => ids.length > 1, times: 100 }),
  )

const documents = (db: Database.Interface["db"]) =>
  db
    .all<{ source_id: string }>(sql.raw(`SELECT source_id FROM ${ThreadSearchIndex.DOC_TABLE} ORDER BY source_id`))
    .pipe(
      Effect.map((rows) => rows.map((row) => row.source_id)),
      Effect.orDie,
    )

describe("ThreadSearchIndex", () => {
  it.effect("triggers keep only user and assistant text in the index", () =>
    Effect.gen(function* () {
      const db = yield* setup
      yield* db.run(message("msg_1", "user", 1, JSON.stringify({ text: "Rotate the signing key" })))
      yield* db.run(
        message(
          "msg_2",
          "assistant",
          2,
          JSON.stringify({ content: [{ type: "text", text: "Rotated" }, { type: "tool", text: "hidden" }, "loose"] }),
        ),
      )
      yield* db.run(message("msg_3", "shell", 3, JSON.stringify({ text: "shell output" })))
      yield* db.run(message("msg_4", "user", 4, "not json"))
      yield* db.run(part("prt_1", JSON.stringify({ type: "text", text: "legacy words" })))
      yield* db.run(part("prt_2", JSON.stringify({ type: "text", text: "synthetic words", synthetic: true })))
      expect(yield* documents(db)).toEqual(["msg_1", "msg_2", "prt_1"])
      expect(yield* matching(db, "rotate")).toEqual(["msg_1", "msg_2"])
      expect(yield* matching(db, "legacy")).toEqual(["prt_1"])
      expect(yield* matching(db, "hidden")).toEqual([])
      expect(yield* matching(db, "shell")).toEqual([])
      expect(yield* matching(db, "synthetic")).toEqual([])

      yield* db.run(part("prt_1", JSON.stringify({ type: "text", text: "rewritten words" })))
      yield* db.run(`UPDATE session_message SET data = '${JSON.stringify({ text: "Renew it" })}' WHERE id = 'msg_1'`)
      yield* db.run(`DELETE FROM session_message WHERE id = 'msg_2'`)
      expect(yield* documents(db)).toEqual(["msg_1", "prt_1"])
      expect(yield* matching(db, "rotate")).toEqual([])
      expect(yield* matching(db, "legacy")).toEqual([])
      expect(yield* matching(db, "renew")).toEqual(["msg_1"])
      expect(yield* matching(db, "rewritten")).toEqual(["prt_1"])

      yield* db.run(`DELETE FROM session WHERE id = 'ses_b'`)
      expect(yield* documents(db)).toEqual(["msg_1"])
      expect(yield* matching(db, "words")).toEqual([])
    }),
  )

  it.effect("search uses the index for substrings and the scan for two-letter queries", () =>
    Effect.gen(function* () {
      const db = yield* setup
      yield* db.run(message("msg_1", "user", 1, JSON.stringify({ text: "Why does the deploy fail?" })))
      yield* db.run(part("prt_1", JSON.stringify({ type: "text", text: "Ship the release notes" })))
      expect((yield* ThreadSearch.search("EPLO", 8)).map((hit) => hit.id)).toEqual(["ses_a"])
      expect((yield* ThreadSearch.search("release", 8)).map((hit) => hit.id)).toEqual(["ses_b"])
      expect((yield* ThreadSearch.search('say "hi"', 8)).map((hit) => hit.id)).toEqual([])
      expect((yield* ThreadSearch.search("ip", 8)).map((hit) => hit.id)).toEqual(["ses_b"])
    }),
  )

  it.effect("ensure rebuilds a stale index and backfills existing rows", () =>
    Effect.gen(function* () {
      const db = yield* setup
      yield* db.run(`DROP TRIGGER ${ThreadSearchIndex.PREFIX}_session_message_ai`)
      yield* db.run(message("msg_1", "user", 1, JSON.stringify({ text: "written while stale" })))
      expect(yield* documents(db)).toEqual([])
      expect(yield* ThreadSearchIndex.ensure(db)).toBe(true)
      expect(yield* matching(db, "while stale")).toEqual(["msg_1"])
      expect((yield* ThreadSearch.search("stale", 8)).map((hit) => hit.id)).toEqual(["ses_a"])
    }),
  )

  it.effect("search scans while part of the index is missing", () =>
    Effect.gen(function* () {
      const db = yield* setup
      yield* db.run(`DROP TRIGGER ${ThreadSearchIndex.PREFIX}_session_message_ai`)
      yield* db.run(message("msg_1", "user", 1, JSON.stringify({ text: "written while stale" })))
      expect((yield* ThreadSearch.search("stale", 8)).map((hit) => hit.id)).toEqual(["ses_a"])
    }),
  )

  it.effect("fills an old index in pages while requests keep writing", () =>
    Effect.gen(function* () {
      const db = yield* setup
      yield* db.run(`DROP TRIGGER ${ThreadSearchIndex.PREFIX}_session_message_ai`)
      for (let seq = 1; seq <= 130; seq++)
        yield* db.run(message(`msg_${seq}`, "user", seq, JSON.stringify({ text: `lantern ${seq}` })))
      const filling = yield* ThreadSearchIndex.ensure(db).pipe(Effect.forkChild)
      yield* untilFilling(db)
      expect(yield* ThreadSearchIndex.available(db)).toBe(false)
      expect((yield* ThreadSearch.search("lantern 130", 8)).map((hit) => hit.id)).toEqual(["ses_a"])
      yield* db.run(message("msg_131", "user", 131, JSON.stringify({ text: "lantern live" })))
      yield* db.run(`DELETE FROM session_message WHERE id = 'msg_129'`)
      yield* db.run(`UPDATE session_message SET data = '${JSON.stringify({ text: "candle" })}' WHERE id = 'msg_128'`)
      expect(yield* Fiber.join(filling)).toBe(true)

      expect(yield* ThreadSearchIndex.available(db)).toBe(true)
      expect(yield* documents(db)).toHaveLength(130)
      expect(yield* matching(db, "lantern")).toHaveLength(129)
      expect(yield* matching(db, "candle")).toEqual(["msg_128"])
      const newest = yield* db.get<{ source_id: string }>(
        ThreadSearchIndex.candidates(ThreadSearchIndex.MESSAGE_TEXT_TABLE, "lantern"),
      )
      expect(newest?.source_id).toBe("msg_131")
    }),
  )

  it.effect("continues an interrupted fill where it stopped", () =>
    Effect.gen(function* () {
      const db = yield* setup
      yield* db.run(`DROP TRIGGER ${ThreadSearchIndex.PREFIX}_session_message_ai`)
      for (let seq = 1; seq <= 130; seq++)
        yield* db.run(message(`msg_${seq}`, "user", seq, JSON.stringify({ text: `lantern ${seq}` })))
      const filling = yield* ThreadSearchIndex.ensure(db).pipe(Effect.forkChild)
      yield* untilFilling(db)
      yield* Fiber.interrupt(filling)
      const partial = (yield* documents(db)).length
      expect(partial).toBeGreaterThan(1)
      expect(partial).toBeLessThan(130)
      expect(yield* ThreadSearchIndex.ensure(db)).toBe(true)
      expect(yield* documents(db)).toHaveLength(130)
      expect(yield* matching(db, "lantern")).toHaveLength(130)
    }),
  )
})

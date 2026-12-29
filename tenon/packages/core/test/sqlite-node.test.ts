import { describe, expect, test } from "bun:test"
import path from "path"
import { sql } from "drizzle-orm"
import { integer, sqliteTable } from "drizzle-orm/sqlite-core"
import { Effect } from "effect"
import { EffectDrizzleSqlite } from "@tenon/effect-drizzle-sqlite"
import { layer as bunLayer } from "@tenon/core/database/sqlite.bun"
import { tmpdir } from "./fixture/tmpdir"

const supported = await import("node:sqlite").then(
  () => true,
  () => false,
)
const { layer } = supported ? await import("@tenon/core/database/sqlite.node") : { layer: undefined }

const firstRows = Effect.gen(function* () {
  const db = yield* EffectDrizzleSqlite.makeWithDefaults()
  const item = sqliteTable("item", { id: integer().primaryKey() })
  yield* db.run(sql`CREATE TABLE item (id integer PRIMARY KEY)`)
  yield* db.get(sql`INSERT INTO item (id) VALUES (1), (2) RETURNING id`)
  const broken = sql`SELECT json('1') AS value UNION ALL SELECT json('broken') AS value`
  return [
    yield* db.get(broken),
    yield* db.select({ id: item.id }).from(item).orderBy(item.id).get(),
    (yield* db.select().from(item).all()).length,
    yield* db.get(sql`SELECT id FROM item WHERE id = 9`),
  ] as const
})

describe.skipIf(!supported)("node:sqlite driver", () => {
  test("sets the busy timeout and WAL mode when the connection opens", async () => {
    await using tmp = await tmpdir()
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* EffectDrizzleSqlite.makeWithDefaults()
        return [yield* db.get(sql`PRAGMA busy_timeout`), yield* db.get(sql`PRAGMA journal_mode`)]
      }).pipe(Effect.provide(layer!({ filename: path.join(tmp.path, "node.db"), timeout: 1234 })), Effect.scoped),
    )
    expect(result).toEqual([{ timeout: 1234 }, { journal_mode: "wal" }])
  })

  test("reuses cached statements for row objects and value arrays past the cache size", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* EffectDrizzleSqlite.makeWithDefaults()
        yield* db.run(sql`CREATE TABLE item (id integer PRIMARY KEY, name text NOT NULL)`)
        yield* db.run(sql`INSERT INTO item (name) VALUES ('a'), ('b')`)
        const query = sql`SELECT id, name FROM item ORDER BY id`
        const values = yield* db.values(query)
        const rows = yield* db.all(query)
        yield* Effect.forEach(
          Array.from({ length: 250 }, (_, i) => i),
          (i) => db.get(sql.raw(`SELECT ${i} AS n`)),
        )
        return { values, rows, again: yield* db.all(query) }
      }).pipe(Effect.provide(layer!({ filename: ":memory:" })), Effect.scoped),
    )
    expect(result.values).toEqual([
      [1, "a"],
      [2, "b"],
    ])
    expect(result.rows).toEqual([
      { id: 1, name: "a" },
      { id: 2, name: "b" },
    ])
    expect(result.again).toEqual(result.rows)
  })

  test("get reads one row and leaves the rest unread", async () => {
    const [object, selected, inserted, missing] = await Effect.runPromise(
      firstRows.pipe(Effect.provide(layer!({ filename: ":memory:" })), Effect.scoped),
    )
    expect(object).toEqual({ value: "1" })
    expect(selected).toEqual({ id: 1 })
    expect(inserted).toBe(2)
    expect(missing).toBeUndefined()
  })
})

test("bun:sqlite get reads one row and leaves the rest unread", async () => {
  const [object, , inserted, missing] = await Effect.runPromise(
    firstRows.pipe(Effect.provide(bunLayer({ filename: ":memory:" })), Effect.scoped),
  )
  expect(object).toEqual({ value: "1" })
  expect(inserted).toBe(2)
  expect(missing).toBeUndefined()
})

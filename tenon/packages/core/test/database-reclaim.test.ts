import { Database as Sqlite } from "bun:sqlite"
import { expect, test } from "bun:test"
import { statSync } from "fs"
import path from "path"
import { Effect } from "effect"
import { Database } from "@tenon/core/database/database"
import { tmpdir } from "./fixture/tmpdir"

const FREED_BYTES = 24_000_000

const pragma = (db: Database.Interface["db"], name: string) =>
  db.get<Record<string, number>>(`PRAGMA ${name}`).pipe(Effect.map((row) => row?.[name]))

const freeSpace = Effect.fnUntraced(function* (db: Database.Interface["db"]) {
  yield* db.run("CREATE TABLE filler (id INTEGER PRIMARY KEY, data BLOB)")
  yield* db.run(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${FREED_BYTES / 4000})
      INSERT INTO filler SELECT i, zeroblob(4000) FROM n`,
  )
  yield* db.run("DELETE FROM filler")
})

const open = <A, E>(file: string, use: (db: Database.Interface["db"]) => Effect.Effect<A, E>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* use((yield* Database.Service).db)
    }).pipe(Effect.provide(Database.layerFromPath(file)), Effect.scoped),
  )

test("a new database gives space back in steps", async () => {
  await using tmp = await tmpdir()
  const file = path.join(tmp.path, "new.db")
  await open(file, (db) =>
    Effect.gen(function* () {
      expect(yield* pragma(db, "auto_vacuum")).toBe(2)
      yield* freeSpace(db)
      let turns = 0
      const timer = setInterval(() => turns++, 0)
      expect(yield* Database.reclaim(db)).toBe(true)
      clearInterval(timer)
      expect(turns).toBeGreaterThan(1)
      expect(yield* pragma(db, "freelist_count")).toBe(0)
    }),
  )
  expect(statSync(file).size).toBeLessThan(FREED_BYTES / 4)
})

test("an older database moves to stepwise reclaiming with its next full vacuum", async () => {
  await using tmp = await tmpdir()
  const file = path.join(tmp.path, "old.db")
  await open(file, () => Effect.void)
  const older = new Sqlite(file)
  older.run("PRAGMA auto_vacuum = NONE")
  older.run("VACUUM")
  older.close()
  await open(file, (db) =>
    Effect.gen(function* () {
      expect(yield* pragma(db, "auto_vacuum")).toBe(0)
      yield* freeSpace(db)
      expect(yield* Database.reclaim(db)).toBe(true)
    }),
  )
  expect(statSync(file).size).toBeLessThan(FREED_BYTES / 4)
  await open(file, (db) => Effect.map(pragma(db, "auto_vacuum"), (mode) => expect(mode).toBe(2)))
})

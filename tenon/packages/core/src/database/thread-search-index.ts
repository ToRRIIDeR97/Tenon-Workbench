export * as ThreadSearchIndex from "./thread-search-index"

import { sql } from "drizzle-orm"
import { Effect, Semaphore } from "effect"
import type { EffectDrizzleSqlite } from "@tenon/effect-drizzle-sqlite"
import { rowText } from "../session/row-text"
import { yieldToRequests } from "./yield"

type Database = EffectDrizzleSqlite.EffectSQLiteDatabase

export const PREFIX = "thread_search_v2"
const RETIRED_PREFIX = "thread_search_v1"
export const DOC_TABLE = `${PREFIX}_doc`
export const MESSAGE_TEXT_TABLE = `${PREFIX}_session_message`
export const PART_TEXT_TABLE = `${PREFIX}_part`
const BACKFILL_TABLE = `${PREFIX}_backfill`
export const MIN_INDEXED_QUERY = 3
export const CANDIDATE_LIMIT = 2_000

const sources = [
  { table: "session_message", fts: MESSAGE_TEXT_TABLE, text: messageText },
  { table: "part", fts: PART_TEXT_TABLE, text: partText },
] as const

function messageText(row: string) {
  return `CASE WHEN json_valid(${row}.data) THEN CASE ${row}.type
    WHEN 'user' THEN CASE WHEN json_type(${row}.data, '$.text') = 'text' THEN json_extract(${row}.data, '$.text') END
    WHEN 'assistant' THEN (
      SELECT group_concat(json_extract(item.value, '$.text'), char(10))
      FROM json_each(${row}.data, '$.content') AS item
      WHERE CASE WHEN item.type = 'object' THEN json_extract(item.value, '$.type') = 'text' AND json_type(item.value, '$.text') = 'text' ELSE 0 END
    )
  END END`
}

function partText(row: string) {
  return `CASE WHEN json_valid(${row}.data) THEN CASE
    WHEN json_extract(${row}.data, '$.type') = 'text'
      AND json_type(${row}.data, '$.text') = 'text'
      AND json_extract(${row}.data, '$.synthetic') IS NOT 1
      AND json_extract(${row}.data, '$.ignored') IS NOT 1
    THEN json_extract(${row}.data, '$.text')
  END END`
}

function triggerNames(table: string, prefix = PREFIX) {
  return ["ai", "au", "ad"].map((suffix) => `${prefix}_${table}_${suffix}`)
}

const RESERVED = ""

const lock = Semaphore.makeUnsafe(1)

const expected = [DOC_TABLE, ...sources.flatMap((source) => [source.fts, ...triggerNames(source.table)])]

function forget(fts: string, id: string) {
  return `DELETE FROM ${fts} WHERE rowid = (SELECT docid FROM ${DOC_TABLE} WHERE source_id = ${id});
    DELETE FROM ${DOC_TABLE} WHERE source_id = ${id};`
}

function remember(fts: string, text: string) {
  return `INSERT INTO ${DOC_TABLE} (source_id) SELECT new.id WHERE coalesce(${text}, '') <> '';
    INSERT INTO ${fts} (rowid, text)
      SELECT docid, ${text} FROM ${DOC_TABLE} WHERE source_id = new.id AND coalesce(${text}, '') <> '';`
}

export function statements() {
  const drop = [RETIRED_PREFIX, PREFIX].flatMap((prefix) => [
    ...sources.flatMap((source) => triggerNames(source.table, prefix).map((name) => `DROP TRIGGER IF EXISTS ${name}`)),
    ...sources.map((source) => `DROP TABLE IF EXISTS ${prefix}_${source.table}`),
    `DROP TABLE IF EXISTS ${prefix}_doc`,
    `DROP TABLE IF EXISTS ${prefix}_backfill`,
  ])
  const create = [
    `CREATE TABLE ${DOC_TABLE} (docid INTEGER PRIMARY KEY, source_id TEXT NOT NULL UNIQUE)`,
    ...sources.flatMap((source) => {
      const [insert, update, remove] = triggerNames(source.table)
      const text = source.text("new")
      return [
        `CREATE VIRTUAL TABLE ${source.fts} USING fts5(text, content = '', contentless_delete = 1, detail = none, tokenize = 'trigram')`,
        `CREATE TRIGGER ${insert} AFTER INSERT ON ${source.table} BEGIN ${forget(source.fts, "new.id")} ${remember(source.fts, text)} END`,
        `CREATE TRIGGER ${update} AFTER UPDATE ON ${source.table} WHEN typeof(new.data) = 'text' BEGIN ${forget(source.fts, "old.id")} ${forget(source.fts, "new.id")} ${remember(source.fts, text)} END`,
        `CREATE TRIGGER ${remove} AFTER DELETE ON ${source.table} BEGIN ${forget(source.fts, "old.id")} END`,
      ]
    }),
  ]
  const existing = sources.map((source) => `(SELECT count(*) FROM ${source.table})`).join(" + ")
  const begin = [
    `CREATE TABLE ${BACKFILL_TABLE} (source TEXT PRIMARY KEY, after INTEGER NOT NULL, next_docid INTEGER NOT NULL)`,
    `INSERT INTO ${BACKFILL_TABLE} (source, after, next_docid) VALUES ('${sources[0].table}', 0, 1)`,
    `INSERT INTO ${DOC_TABLE} (docid, source_id) VALUES (${existing} + 1, '${RESERVED}')`,
  ]
  return { drop, create, begin }
}

export function candidates(fts: string, query: string) {
  return sql`SELECT ${sql.identifier(DOC_TABLE)}.source_id FROM ${sql.identifier(fts)} JOIN ${sql.identifier(DOC_TABLE)} ON ${sql.identifier(DOC_TABLE)}.docid = ${sql.identifier(fts)}.rowid WHERE ${sql.identifier(fts)} MATCH ${matchQuery(query)} ORDER BY ${sql.identifier(fts)}.rowid DESC LIMIT ${CANDIDATE_LIMIT}`
}

export function ensure(db: Database) {
  return lock
    .withPermit(build(db))
    .pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("thread search index unavailable", { cause: String(cause) }).pipe(Effect.as(false)),
      ),
    )
}

export const remove = (db: Database) =>
  lock.withPermit(
    db.transaction(
      (tx) =>
        Effect.gen(function* () {
          for (const statement of statements().drop) yield* tx.run(statement)
        }),
      { behavior: "immediate" },
    ),
  )

function state(db: Pick<Database, "all">) {
  return db.all<{ name: string }>(sql`SELECT name FROM sqlite_master WHERE name LIKE ${`${PREFIX}%`}`).pipe(
    Effect.map((rows) => {
      const names = new Set(rows.map((row) => row.name))
      if (!expected.every((name) => names.has(name))) return "missing" as const
      return names.has(BACKFILL_TABLE) ? ("filling" as const) : ("complete" as const)
    }),
  )
}

function build(db: Database) {
  return Effect.gen(function* () {
    if ((yield* state(db)) === "missing") yield* begin(db)
    while (yield* fillPage(db)) yield* yieldToRequests
    return (yield* state(db)) === "complete"
  })
}

function begin(db: Database) {
  return db.transaction(
    (tx) =>
      Effect.gen(function* () {
        if ((yield* state(tx)) !== "missing") return
        const { drop, create, begin } = statements()
        for (const statement of [...drop, ...create, ...begin]) yield* tx.run(statement)
      }),
    { behavior: "immediate" },
  )
}

const BACKFILL_PAGE = 50

function fillPage(db: Database) {
  return db.transaction(
    (tx) =>
      Effect.gen(function* () {
        if ((yield* state(tx)) !== "filling") return false
        const progress = yield* tx.get<{ source: string; after: number; next_docid: number }>(
          sql`SELECT source, after, next_docid FROM ${sql.identifier(BACKFILL_TABLE)}`,
        )
        const index = sources.findIndex((item) => item.table === progress?.source)
        const source = sources[index]
        if (!progress || !source) return yield* finish(tx)
        const type = source.table === "session_message" ? "row.type" : "NULL"
        const rows = yield* tx.all<BackfillRow>(
          sql`SELECT row.rowid AS position, row.id AS id, ${sql.raw(type)} AS type,
              CASE WHEN typeof(row.data) = 'text' THEN ${sql.raw(source.text("row"))} END AS text,
              CASE WHEN typeof(row.data) = 'blob' THEN row.data END AS packed,
              EXISTS (SELECT 1 FROM ${sql.identifier(DOC_TABLE)} WHERE source_id = row.id) AS known
            FROM ${sql.identifier(source.table)} AS row
            WHERE row.rowid > ${progress.after} ORDER BY row.rowid LIMIT ${BACKFILL_PAGE}`,
        )
        let docid = progress.next_docid
        for (const row of rows) {
          const text = row.known ? undefined : backfillText(row)
          if (!text) continue
          yield* tx.run(sql`INSERT INTO ${sql.identifier(DOC_TABLE)} (docid, source_id) VALUES (${docid}, ${row.id})`)
          yield* tx.run(sql`INSERT INTO ${sql.identifier(source.fts)} (rowid, text) VALUES (${docid}, ${text})`)
          docid++
        }
        const last = rows.at(-1)
        const next = last ? source.table : sources[index + 1]?.table
        if (!next) return yield* finish(tx)
        yield* tx.run(
          sql`UPDATE ${sql.identifier(BACKFILL_TABLE)} SET source = ${next}, after = ${last?.position ?? 0}, next_docid = ${docid}`,
        )
        return true
      }),
    { behavior: "immediate" },
  )
}

type BackfillRow = {
  position: number
  id: string
  type: string | null
  text: string | null
  packed: string | null
  known: number
}

function backfillText(row: BackfillRow) {
  if (row.packed === null) return row.text
  const data: unknown = JSON.parse(row.packed)
  return rowText(row.type === null ? { store: "v1", data } : { store: "v2", type: row.type, data })
}

function finish(tx: Pick<Database, "run">) {
  return Effect.gen(function* () {
    yield* tx.run(sql`DELETE FROM ${sql.identifier(DOC_TABLE)} WHERE source_id = ${RESERVED}`)
    yield* tx.run(sql`DROP TABLE ${sql.identifier(BACKFILL_TABLE)}`)
    return false
  })
}

export function available(db: Database) {
  return state(db).pipe(
    Effect.map((current) => current === "complete"),
    Effect.orElseSucceed(() => false),
  )
}

function matchQuery(query: string) {
  const characters = [...query]
  const trigrams = characters.slice(2).map((_, index) => characters.slice(index, index + 3).join(""))
  return [...new Set(trigrams)].map((trigram) => `"${trigram.replaceAll('"', '""')}"`).join(" AND ")
}

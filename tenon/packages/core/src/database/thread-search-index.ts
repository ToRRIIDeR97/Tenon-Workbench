export * as ThreadSearchIndex from "./thread-search-index"

import { sql } from "drizzle-orm"
import { Effect, Semaphore } from "effect"
import type { EffectDrizzleSqlite } from "@tenon/effect-drizzle-sqlite"

type Database = EffectDrizzleSqlite.EffectSQLiteDatabase

export const PREFIX = "thread_search_v1"
export const DOC_TABLE = `${PREFIX}_doc`
export const MESSAGE_TEXT_TABLE = `${PREFIX}_session_message`
export const PART_TEXT_TABLE = `${PREFIX}_part`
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

function triggerNames(table: string) {
  return ["ai", "au", "ad"].map((suffix) => `${PREFIX}_${table}_${suffix}`)
}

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
  const drop = [
    ...sources.flatMap((source) => triggerNames(source.table).map((name) => `DROP TRIGGER IF EXISTS ${name}`)),
    ...sources.map((source) => `DROP TABLE IF EXISTS ${source.fts}`),
    `DROP TABLE IF EXISTS ${DOC_TABLE}`,
  ]
  const create = [
    `CREATE TABLE ${DOC_TABLE} (docid INTEGER PRIMARY KEY, source_id TEXT NOT NULL UNIQUE)`,
    ...sources.flatMap((source) => {
      const [insert, update, remove] = triggerNames(source.table)
      const text = source.text("new")
      return [
        `CREATE VIRTUAL TABLE ${source.fts} USING fts5(text, content = '', contentless_delete = 1, tokenize = 'trigram')`,
        `CREATE TRIGGER ${insert} AFTER INSERT ON ${source.table} BEGIN ${forget(source.fts, "new.id")} ${remember(source.fts, text)} END`,
        `CREATE TRIGGER ${update} AFTER UPDATE ON ${source.table} BEGIN ${forget(source.fts, "old.id")} ${forget(source.fts, "new.id")} ${remember(source.fts, text)} END`,
        `CREATE TRIGGER ${remove} AFTER DELETE ON ${source.table} BEGIN ${forget(source.fts, "old.id")} END`,
      ]
    }),
  ]
  const backfill = sources.flatMap((source) => {
    const text = source.text("row")
    return [
      `INSERT INTO ${DOC_TABLE} (source_id) SELECT row.id FROM ${source.table} AS row WHERE coalesce(${text}, '') <> '' ORDER BY row.rowid`,
      `INSERT INTO ${source.fts} (rowid, text) SELECT doc.docid, ${text} FROM ${DOC_TABLE} AS doc JOIN ${source.table} AS row ON row.id = doc.source_id`,
    ]
  })
  return { drop, create, backfill }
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

function complete(db: Pick<Database, "all">) {
  return db
    .all<{ name: string }>(sql`SELECT name FROM sqlite_master WHERE name LIKE ${`${PREFIX}%`}`)
    .pipe(Effect.map((rows) => expected.every((name) => rows.some((row) => row.name === name))))
}

function build(db: Database) {
  return Effect.gen(function* () {
    if (yield* complete(db)) return true
    const { drop, create, backfill } = statements()
    yield* db.transaction(
      (tx) =>
        Effect.gen(function* () {
          if (yield* complete(tx)) return
          for (const statement of [...drop, ...create, ...backfill]) yield* tx.run(statement)
        }),
      { behavior: "immediate" },
    )
    return true
  })
}

export function available(db: Database) {
  return db
    .all<{
      name: string
    }>(sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${MESSAGE_TEXT_TABLE}, ${PART_TEXT_TABLE})`)
    .pipe(
      Effect.map((rows) => rows.length === 2),
      Effect.orElseSucceed(() => false),
    )
}

function matchQuery(query: string) {
  return `"${query.replaceAll('"', '""')}"`
}

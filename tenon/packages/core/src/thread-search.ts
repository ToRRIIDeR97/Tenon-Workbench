export * as ThreadSearch from "./thread-search"

import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm"
import { Effect } from "effect"
import { Database } from "./database/database"
import { ThreadSearchIndex } from "./database/thread-search-index"
import { MessageItems } from "./session/message-items"
import { rowText } from "./session/row-text"
import { PartTable, SessionMessageItemTable, SessionMessageTable, SessionTable } from "./session/sql"

export { rowText } from "./session/row-text"
export type { Row } from "./session/row-text"

export type Hit = { id: string; title: string; directory: string; snippet: string; updated: number }

const ROW_LIMIT = 400
const MIN_QUERY = 2

export function validQuery(query: string) {
  return query.trim().length >= MIN_QUERY
}

export function snippet(text: string, index: number, length: number, radius = 60) {
  const start = Math.max(0, index - radius)
  const end = Math.min(text.length, index + length + radius)
  const middle = text.slice(start, end).replace(/\s+/g, " ").trim()
  return `${start > 0 ? "…" : ""}${middle}${end < text.length ? "…" : ""}`
}

const collect = Effect.fnUntraced(function* <Row, E, R>(
  page: (offset: number) => Effect.Effect<readonly Row[], E, R>,
  matches: (row: Row) => boolean,
) {
  const found: Row[] = []
  for (let offset = 0; found.length < ROW_LIMIT; offset += ROW_LIMIT) {
    const rows = yield* page(offset)
    found.push(...rows.filter(matches))
    if (rows.length < ROW_LIMIT) break
  }
  return found.slice(0, ROW_LIMIT)
})

const likePattern = (query: string) => `%${query.replace(/[\\%_]/g, (char) => `\\${char}`)}%`

export const search = Effect.fn("ThreadSearch.search")(function* (query: string, limit: number) {
  if (!validQuery(query)) return [] as Hit[]
  const needle = query.trim()
  const lower = needle.toLowerCase()
  const pattern = likePattern(needle)
  const db = (yield* Database.Service).db
  const live = isNull(SessionTable.time_archived)
  const sessionFields = {
    id: SessionTable.id,
    title: SessionTable.title,
    directory: SessionTable.directory,
    updated: SessionTable.time_updated,
  }
  const titled = yield* db
    .select(sessionFields)
    .from(SessionTable)
    .where(and(live, sql`${SessionTable.title} LIKE ${pattern} ESCAPE '\\'`))
    .orderBy(desc(SessionTable.time_updated))
    .limit(ROW_LIMIT)
    .all()
  const long = [...needle].length >= ThreadSearchIndex.MIN_INDEXED_QUERY
  const indexed = long && (yield* ThreadSearchIndex.available(db))
  const scan = (data: typeof SessionMessageTable.data | typeof PartTable.data) =>
    long
      ? sql`(typeof(${data}) = 'blob' OR ${data} LIKE ${pattern} ESCAPE '\\')`
      : sql`(typeof(${data}) = 'text' AND ${data} LIKE ${pattern} ESCAPE '\\')`
  const liveText = db
    .select({ id: SessionMessageItemTable.message_id })
    .from(SessionMessageItemTable)
    .where(
      and(
        eq(SessionMessageItemTable.type, "text"),
        sql`json_extract(${SessionMessageItemTable.data}, '$.text') LIKE ${pattern} ESCAPE '\\'`,
      ),
    )
  const contains = (text: string) => text.toLowerCase().includes(lower)
  const v2Page = (offset: number) =>
    db
      .select({
        ...sessionFields,
        messageID: SessionMessageTable.id,
        type: SessionMessageTable.type,
        live: SessionMessageTable.live,
        data: SessionMessageTable.data,
      })
      .from(SessionMessageTable)
      .innerJoin(SessionTable, eq(SessionTable.id, SessionMessageTable.session_id))
      .where(
        and(
          live,
          inArray(SessionMessageTable.type, ["user", "assistant"] as never[]),
          or(
            indexed
              ? sql`${SessionMessageTable.id} IN (${ThreadSearchIndex.candidates(ThreadSearchIndex.MESSAGE_TEXT_TABLE, needle)})`
              : scan(SessionMessageTable.data),
            inArray(SessionMessageTable.id, liveText),
          ),
        ),
      )
      .orderBy(desc(SessionMessageTable.time_created), desc(SessionMessageTable.id))
      .limit(ROW_LIMIT)
      .offset(offset)
      .all()
      .pipe(Effect.flatMap((rows) => MessageItems.hydrate(db, rows, (row) => row.messageID)))
  const v2 = yield* collect(v2Page, (row) => contains(rowText({ store: "v2", type: row.type, data: row.data })))
  const v1Page = (offset: number) =>
    db
      .select({ ...sessionFields, data: PartTable.data })
      .from(PartTable)
      .innerJoin(SessionTable, eq(SessionTable.id, PartTable.session_id))
      .where(
        and(
          live,
          indexed
            ? sql`${PartTable.id} IN (${ThreadSearchIndex.candidates(ThreadSearchIndex.PART_TEXT_TABLE, needle)})`
            : scan(PartTable.data),
        ),
      )
      .orderBy(desc(PartTable.time_created), desc(PartTable.id))
      .limit(ROW_LIMIT)
      .offset(offset)
      .all()
  const v1 = yield* collect(v1Page, (row) => contains(rowText({ store: "v1", data: row.data })))
  const hits = new Map<string, Hit>()
  const take = (row: { id: string; title: string; directory: string; updated: number }, text: string) => {
    if (hits.has(row.id)) return
    const index = text.toLowerCase().indexOf(lower)
    if (index < 0) return
    hits.set(row.id, {
      id: row.id,
      title: row.title,
      directory: row.directory,
      snippet: snippet(text, index, needle.length),
      updated: row.updated,
    })
  }
  for (const row of v2) take(row, rowText({ store: "v2", type: row.type, data: row.data }))
  for (const row of v1) take(row, rowText({ store: "v1", data: row.data }))
  for (const row of titled) take(row, row.title)
  return [...hits.values()].sort((left, right) => right.updated - left.updated).slice(0, Math.max(0, limit))
})

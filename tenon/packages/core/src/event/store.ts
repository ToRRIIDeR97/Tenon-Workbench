export * as EventStore from "./store"

import { and, asc, eq, gt, gte, inArray, lte, sql } from "drizzle-orm"
import { Effect } from "effect"
import type { Database } from "../database/database"
import { ThreadPackCodec } from "../database/thread-pack-codec"
import { SessionV1 } from "../v1/session"
import type { ID } from "../event"
import { EventTable, ThreadPackTable } from "./sql"

type DatabaseService = Database.Interface["db"]

export type Row = typeof EventTable.$inferSelect

export const PACK_BYTES = 1_000_000
const EVENTS_PER_PACK = 4_000
const MIN_ROW_LENGTH = 256
const PACKED_ROW_TABLES = ["session_message", "part", "message"] as const

type PackedRowTable = (typeof PACKED_ROW_TABLES)[number]
type RawEvent = { id: string; seq: number; type: string; data: string }
type RawRow = { id: string; data: string }

const isType = (type: string, name: string) => type === name || type.startsWith(`${name}.`)

const parse = (aggregateID: string, event: ThreadPackCodec.PackedEvent): Row => ({
  id: event.id as ID,
  aggregate_id: aggregateID,
  seq: event.seq,
  type: event.type,
  data: JSON.parse(event.data) as Record<string, unknown>,
})

export const read = Effect.fnUntraced(function* (
  db: DatabaseService,
  input: {
    readonly aggregateID: string
    readonly after?: number
    readonly limit?: number
    readonly types?: readonly string[]
  },
) {
  const after = input.after ?? -1
  const query = db
    .select()
    .from(EventTable)
    .where(
      and(
        eq(EventTable.aggregate_id, input.aggregateID),
        gt(EventTable.seq, after),
        input.types ? inArray(EventTable.type, [...input.types]) : undefined,
      ),
    )
    .orderBy(asc(EventTable.seq))
  const live = yield* (input.limit === undefined ? query.all() : query.limit(input.limit).all()).pipe(Effect.orDie)
  const packs = yield* db
    .select({ id: ThreadPackTable.id })
    .from(ThreadPackTable)
    .where(and(eq(ThreadPackTable.aggregate_id, input.aggregateID), gt(ThreadPackTable.last_seq, after)))
    .orderBy(asc(ThreadPackTable.last_seq))
    .all()
    .pipe(Effect.orDie)
  if (packs.length === 0) return live
  const types = input.types ? new Set(input.types) : undefined
  const packed: Row[] = []
  for (const pack of packs) {
    if (input.limit !== undefined && packed.length >= input.limit) break
    const events = yield* open(db, pack.id)
    for (const event of events)
      if (event.seq > after && (!types || types.has(event.type))) packed.push(parse(input.aggregateID, event))
  }
  const seen = new Set(packed.map((event) => event.seq))
  const all = [...packed, ...live.filter((event) => !seen.has(event.seq))].sort((left, right) => left.seq - right.seq)
  return input.limit === undefined ? all : all.slice(0, input.limit)
})

export const at = Effect.fnUntraced(function* (db: DatabaseService, aggregateID: string, seq: number) {
  const live = yield* db
    .select()
    .from(EventTable)
    .where(and(eq(EventTable.aggregate_id, aggregateID), eq(EventTable.seq, seq)))
    .get()
    .pipe(Effect.orDie)
  if (live) return live
  const pack = yield* db
    .select({ id: ThreadPackTable.id })
    .from(ThreadPackTable)
    .where(
      and(
        eq(ThreadPackTable.aggregate_id, aggregateID),
        gte(ThreadPackTable.last_seq, seq),
        lte(ThreadPackTable.first_seq, seq),
      ),
    )
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  if (!pack) return
  const event = (yield* open(db, pack.id)).find((event) => event.seq === seq)
  return event && parse(aggregateID, event)
})

export const locate = Effect.fnUntraced(function* (db: DatabaseService, id: ID) {
  const candidates = yield* db
    .all<{ aggregateID: string; seq: number | null; pack: number | null }>(
      sql`SELECT aggregate_id AS aggregateID, seq, NULL AS pack FROM event WHERE id = ${id}
        UNION ALL
        SELECT aggregate_id, NULL, id FROM thread_pack WHERE last_event_id >= ${id} AND first_event_id <= ${id}`,
    )
    .pipe(Effect.orDie)
  for (const { aggregateID, seq, pack } of candidates) {
    if (seq !== null) return { aggregateID, seq }
    const event = pack === null ? undefined : (yield* open(db, pack)).find((event) => event.id === id)
    if (event) return { aggregateID, seq: event.seq }
  }
})

export const aggregates = (db: DatabaseService) =>
  db.all<{ id: string }>(sql`SELECT aggregate_id AS id FROM event_sequence`).pipe(
    Effect.orDie,
    Effect.map((rows) => rows.map((row) => row.id)),
  )

export const usage = Effect.fnUntraced(function* (db: DatabaseService) {
  const totals = new Map<string, { type: string; rows: number; bytes: number }>()
  const add = (type: string, rows: number, bytes: number) => {
    const total = totals.get(type) ?? { type, rows: 0, bytes: 0 }
    totals.set(type, { type, rows: total.rows + rows, bytes: total.bytes + bytes })
  }
  const live = yield* db
    .all<{
      type: string
      rows: number
      bytes: number
    }>(sql`SELECT type, count(*) AS rows, sum(octet_length(data)) AS bytes FROM event GROUP BY type`)
    .pipe(Effect.orDie)
  for (const row of live) add(row.type, row.rows, row.bytes)
  const packs = yield* db.select({ id: ThreadPackTable.id }).from(ThreadPackTable).all().pipe(Effect.orDie)
  for (const pack of packs)
    for (const event of yield* open(db, pack.id)) add(event.type, 1, Buffer.byteLength(event.data))
  return [...totals.values()].sort((left, right) => right.bytes - left.bytes)
})

function open(db: DatabaseService, id: number) {
  return db
    .select({ data: ThreadPackTable.data, events: ThreadPackTable.events })
    .from(ThreadPackTable)
    .where(eq(ThreadPackTable.id, id))
    .get()
    .pipe(
      Effect.orDie,
      Effect.map((pack) => (pack ? ThreadPackCodec.decodeEvents(pack) : [])),
    )
}

export const sequences = (db: DatabaseService) =>
  db
    .all<{ aggregateID: string; seq: number }>(sql`SELECT aggregate_id AS aggregateID, seq FROM event_sequence`)
    .pipe(Effect.orDie)

export const pendingBytes = (db: DatabaseService, aggregateID: string) =>
  db
    .get<{
      bytes: number | null
    }>(sql`SELECT sum(octet_length(data)) AS bytes FROM event WHERE aggregate_id = ${aggregateID}`)
    .pipe(
      Effect.orDie,
      Effect.map((row) => row?.bytes ?? 0),
    )

export const packNext = Effect.fn("EventStore.packNext")(function* (db: DatabaseService, aggregateID: string) {
  const events = yield* nextEvents(db, aggregateID)
  if (events.length === 0) return false
  const rows = yield* settledRows(db, aggregateID, events)
  const encoded = yield* Effect.promise(() => ThreadPackCodec.encode({ events, rows: rows.map((row) => row.data) }))
  const first = events[0]!.seq
  const last = events.at(-1)!.seq
  const ids = events.map((event) => event.id).sort()
  return yield* db.transaction(
    () =>
      Effect.gen(function* () {
        const current = yield* db.get<{ total: number }>(
          sql`SELECT count(*) AS total FROM event WHERE aggregate_id = ${aggregateID} AND seq BETWEEN ${first} AND ${last}`,
        )
        if (current?.total !== events.length) return false
        const pack = yield* db
          .insert(ThreadPackTable)
          .values({
            aggregate_id: aggregateID,
            first_seq: first,
            last_seq: last,
            first_event_id: ids[0],
            last_event_id: ids.at(-1),
            ...encoded,
          })
          .returning({ id: ThreadPackTable.id })
          .get()
        for (const [index, row] of rows.entries())
          yield* db.run(
            sql`UPDATE ${sql.identifier(row.table)} SET data = ${ThreadPackCodec.pointer(pack.id, index, row.data)} WHERE id = ${row.id} AND data = ${row.data}`,
          )
        yield* db.run(sql`DELETE FROM event WHERE aggregate_id = ${aggregateID} AND seq BETWEEN ${first} AND ${last}`)
        return true
      }),
    { behavior: "immediate" },
  )
}, Effect.orDie)

const nextEvents = Effect.fnUntraced(function* (db: DatabaseService, aggregateID: string) {
  const sizes = yield* db.all<{ seq: number; bytes: number }>(
    sql`SELECT seq, octet_length(data) AS bytes FROM event WHERE aggregate_id = ${aggregateID} ORDER BY seq LIMIT ${EVENTS_PER_PACK}`,
  )
  if (sizes.length === 0) return [] as RawEvent[]
  const starts = yield* db.all<{ seq: number; live: number }>(
    sql`SELECT seq, live FROM session_message WHERE session_id = ${aggregateID} AND seq >= ${sizes[0]!.seq} ORDER BY seq LIMIT ${EVENTS_PER_PACK}`,
  )
  const boundaries = new Set(starts.map((row) => row.seq).filter((seq) => seq > sizes[0]!.seq))
  const running = starts.find((row) => row.live === 1)?.seq ?? Number.POSITIVE_INFINITY
  if (running <= sizes[0]!.seq) return [] as RawEvent[]
  let bytes = 0
  let end = sizes.at(-1)!.seq
  let boundary: number | undefined
  for (const row of sizes) {
    if (row.seq >= running) {
      end = row.seq - 1
      break
    }
    if (boundaries.has(row.seq)) boundary = row.seq - 1
    if (bytes >= PACK_BYTES) {
      end = boundary ?? row.seq - 1
      break
    }
    bytes += row.bytes
  }
  return yield* db.all<RawEvent>(
    sql`SELECT id, seq, type, data FROM event WHERE aggregate_id = ${aggregateID} AND seq <= ${end} ORDER BY seq LIMIT ${EVENTS_PER_PACK}`,
  )
})

const settledRows = Effect.fnUntraced(function* (
  db: DatabaseService,
  aggregateID: string,
  events: readonly RawEvent[],
) {
  const rows: (RawRow & { table: PackedRowTable })[] = []
  const messages = yield* db.all<RawRow>(
    sql`SELECT id, data FROM session_message
      WHERE session_id = ${aggregateID} AND seq <= ${events.at(-1)!.seq} AND live = 0 AND type <> 'shell'
        AND typeof(data) = 'text' AND octet_length(data) >= ${MIN_ROW_LENGTH}
      ORDER BY seq`,
  )
  rows.push(...messages.map((row) => ({ ...row, table: "session_message" as const })))
  const legacy = [
    { table: "part", name: SessionV1.Event.PartUpdated.type, id: (data: any) => data.part?.id },
    { table: "message", name: SessionV1.Event.MessageUpdated.type, id: (data: any) => data.info?.id },
  ] as const
  for (const source of legacy) {
    const ids = new Set(
      events
        .filter((event) => isType(event.type, source.name))
        .map((event) => source.id(JSON.parse(event.data)) as unknown)
        .filter((id): id is string => typeof id === "string"),
    )
    if (ids.size === 0) continue
    const found = yield* db.all<RawRow>(
      sql`SELECT id, data FROM ${sql.identifier(source.table)}
        WHERE id IN (SELECT value FROM json_each(${JSON.stringify([...ids])}))
          AND session_id = ${aggregateID} AND typeof(data) = 'text' AND octet_length(data) >= ${MIN_ROW_LENGTH}
        ORDER BY id`,
    )
    rows.push(...found.map((row) => ({ ...row, table: source.table })))
  }
  return rows
})

export const unpackAll = Effect.fn("EventStore.unpackAll")(function* (db: DatabaseService) {
  const threads = yield* db.all<{ id: string }>(sql`SELECT DISTINCT aggregate_id AS id FROM thread_pack`)
  for (const thread of threads) yield* db.transaction(() => unpack(db, thread.id), { behavior: "immediate" })
  return threads.length
}, Effect.orDie)

const unpack = Effect.fnUntraced(function* (db: DatabaseService, aggregateID: string) {
  const packs = yield* db
    .select({ id: ThreadPackTable.id })
    .from(ThreadPackTable)
    .where(eq(ThreadPackTable.aggregate_id, aggregateID))
    .all()
  for (const pack of packs)
    for (const event of yield* open(db, pack.id))
      yield* db.run(
        sql`INSERT OR IGNORE INTO event (id, aggregate_id, seq, type, data) VALUES (${event.id}, ${aggregateID}, ${event.seq}, ${event.type}, ${event.data})`,
      )
  yield* discard(db, aggregateID)
})

export const discard = Effect.fnUntraced(function* (db: DatabaseService, aggregateID: string) {
  for (const table of PACKED_ROW_TABLES) {
    const packed = yield* db.all<{ id: string }>(
      sql`SELECT id FROM ${sql.identifier(table)} WHERE session_id = ${aggregateID} AND typeof(data) = 'blob' ORDER BY rowid`,
    )
    for (const { id } of packed) {
      const row = yield* db.get<RawRow>(sql`SELECT id, data FROM ${sql.identifier(table)} WHERE id = ${id}`)
      if (row) yield* db.run(sql`UPDATE ${sql.identifier(table)} SET data = ${row.data} WHERE id = ${id}`)
    }
  }
  yield* db.delete(ThreadPackTable).where(eq(ThreadPackTable.aggregate_id, aggregateID)).run()
})

import { blob, index, sqliteTable, text, integer, uniqueIndex } from "drizzle-orm/sqlite-core"
import type { EventV2 } from "../event"

export const EventSequenceTable = sqliteTable("event_sequence", {
  aggregate_id: text().notNull().primaryKey(),
  seq: integer().notNull(),
  owner_id: text(),
})

export const EventTable = sqliteTable(
  "event",
  {
    id: text().$type<EventV2.ID>().primaryKey(),
    aggregate_id: text()
      .notNull()
      .references(() => EventSequenceTable.aggregate_id, { onDelete: "cascade" }),
    seq: integer().notNull(),
    type: text().notNull(),
    data: text({ mode: "json" }).$type<Record<string, unknown>>().notNull(),
  },
  (table) => [uniqueIndex("event_aggregate_seq_idx").on(table.aggregate_id, table.seq)],
)

export const ThreadPackTable = sqliteTable(
  "thread_pack",
  {
    id: integer().primaryKey({ autoIncrement: true }),
    aggregate_id: text()
      .notNull()
      .references(() => EventSequenceTable.aggregate_id, { onDelete: "cascade" }),
    first_seq: integer(),
    last_seq: integer(),
    first_event_id: text(),
    last_event_id: text(),
    data: blob({ mode: "buffer" }).notNull(),
    events: blob({ mode: "buffer" }).notNull(),
  },
  (table) => [
    index("thread_pack_aggregate_seq_idx").on(table.aggregate_id, table.last_seq),
    index("thread_pack_event_id_idx").on(table.last_event_id, table.first_event_id),
  ],
)

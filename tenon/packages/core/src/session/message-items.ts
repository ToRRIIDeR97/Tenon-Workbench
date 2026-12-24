export * as MessageItems from "./message-items"

import { and, asc, desc, eq, inArray } from "drizzle-orm"
import { Effect } from "effect"
import { Database } from "../database/database"
import type { SessionMessage } from "./message"
import type { SessionMessageUpdater } from "./message-updater"
import { SessionMessageItemTable, type SessionMessageTable } from "./sql"

type DatabaseService = Database.Interface["db"]

export type Hydrated = Pick<typeof SessionMessageTable.$inferSelect, "id" | "session_id" | "type" | "seq"> & {
  readonly data: object
}

export const hydrate = Effect.fnUntraced(function* <Row extends { readonly live: number; readonly data: object }>(
  db: DatabaseService,
  rows: readonly Row[],
  messageID: (row: Row) => SessionMessage.ID,
) {
  const live = rows.filter((row) => row.live === 1).map(messageID)
  if (live.length === 0) return rows
  const items = yield* db
    .select({ messageID: SessionMessageItemTable.message_id, data: SessionMessageItemTable.data })
    .from(SessionMessageItemTable)
    .where(inArray(SessionMessageItemTable.message_id, live))
    .orderBy(asc(SessionMessageItemTable.message_id), asc(SessionMessageItemTable.ordinal))
    .all()
    .pipe(Effect.orDie)
  const contents = Map.groupBy(items, (item) => item.messageID)
  return rows.map((row) =>
    row.live === 1
      ? { ...row, data: { ...row.data, content: (contents.get(messageID(row)) ?? []).map((item) => item.data) } }
      : row,
  )
})

export const latest = (db: DatabaseService, messageID: SessionMessage.ID, focus?: SessionMessageUpdater.Focus) =>
  db
    .select({ ordinal: SessionMessageItemTable.ordinal, data: SessionMessageItemTable.data })
    .from(SessionMessageItemTable)
    .where(
      and(
        eq(SessionMessageItemTable.message_id, messageID),
        focus ? eq(SessionMessageItemTable.item_id, focus.id) : undefined,
        focus ? eq(SessionMessageItemTable.type, focus.type) : undefined,
      ),
    )
    .orderBy(desc(SessionMessageItemTable.ordinal))
    .limit(1)
    .get()
    .pipe(Effect.orDie)

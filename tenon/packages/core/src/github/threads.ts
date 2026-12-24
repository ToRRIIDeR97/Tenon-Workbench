export * as GithubThreads from "./threads"

import { and, asc, eq, inArray, or, sql } from "drizzle-orm"
import { Effect } from "effect"
import { Database } from "../database/database"
import { ThreadPackCodec } from "../database/thread-pack-codec"
import { MessageItems } from "../session/message-items"
import { PartTable, SessionMessageItemTable, SessionMessageTable, SessionTable } from "../session/sql"

export type Mention = { sessionID: string; title: string; time: number; text: string }
export type Thread = { id: string; title: string }

const ROW_LIMIT = 2_000

const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

export function pullThreads(mentions: ReadonlyArray<Mention>, repo: string) {
  const pattern = new RegExp(`https?://(?:www\\.)?github\\.com/${escape(repo)}/pull/(\\d+)(?!\\d)`, "gi")
  const threads = new Map<number, Thread>()
  for (const mention of mentions.toSorted((a, b) => a.time - b.time)) {
    for (const match of mention.text.matchAll(pattern)) {
      const number = Number(match[1])
      if (!threads.has(number)) threads.set(number, { id: mention.sessionID, title: mention.title })
    }
  }
  return threads
}

export function attach<P extends { number: number }>(
  pulls: ReadonlyArray<P>,
  threads: ReadonlyMap<number, Thread>,
): Array<P & { thread?: Thread }> {
  return pulls.map((pull) => {
    const thread = threads.get(pull.number)
    return thread ? { ...pull, thread } : pull
  })
}

export const mentions = Effect.fn("GithubThreads.mentions")(function* (directory: string, repo: string) {
  const db = (yield* Database.Service).db
  const needle = `%github.com/${repo}/pull/%`
  const packed = (data: typeof SessionMessageTable.data | typeof PartTable.data) =>
    sql`(typeof(${data}) = 'blob' AND ${ThreadPackCodec.linked(data)})`
  const v2 = yield* db
    .select({
      sessionID: SessionTable.id,
      title: SessionTable.title,
      messageID: SessionMessageTable.id,
      live: SessionMessageTable.live,
      time: SessionMessageTable.time_created,
      data: SessionMessageTable.data,
    })
    .from(SessionMessageTable)
    .innerJoin(SessionTable, eq(SessionTable.id, SessionMessageTable.session_id))
    .where(
      and(
        eq(SessionTable.directory, directory),
        or(
          packed(SessionMessageTable.data),
          sql`${SessionMessageTable.data} LIKE ${needle}`,
          inArray(
            SessionMessageTable.id,
            db
              .select({ id: SessionMessageItemTable.message_id })
              .from(SessionMessageItemTable)
              .where(sql`${SessionMessageItemTable.data} LIKE ${needle}`),
          ),
        ),
      ),
    )
    .orderBy(asc(SessionMessageTable.time_created))
    .limit(ROW_LIMIT)
    .all()
  const v1 = yield* db
    .select({
      sessionID: SessionTable.id,
      title: SessionTable.title,
      time: PartTable.time_created,
      data: PartTable.data,
    })
    .from(PartTable)
    .innerJoin(SessionTable, eq(SessionTable.id, PartTable.session_id))
    .where(
      and(eq(SessionTable.directory, directory), or(packed(PartTable.data), sql`${PartTable.data} LIKE ${needle}`)),
    )
    .orderBy(asc(PartTable.time_created))
    .limit(ROW_LIMIT)
    .all()
  const link = `github.com/${repo}/pull/`.toLowerCase()
  return [...(yield* MessageItems.hydrate(db, v2, (row) => row.messageID)), ...v1]
    .map(
      (row): Mention => ({
        sessionID: row.sessionID,
        title: row.title,
        time: row.time,
        text: typeof row.data === "string" ? row.data : JSON.stringify(row.data),
      }),
    )
    .filter((mention) => mention.text.toLowerCase().includes(link))
})

export * as OlderVersion from "./older-version"

import { Effect } from "effect"
import { EventStore } from "../event/store"
import { Database } from "./database"
import { ThreadSearchIndex } from "./thread-search-index"

export const prepare = Effect.fn("OlderVersion.prepare")(function* () {
  const { db } = yield* Database.Service
  yield* ThreadSearchIndex.remove(db)
  const threads = yield* EventStore.unpackAll(db)
  yield* db.run("PRAGMA wal_checkpoint(TRUNCATE)")
  return threads
}, Effect.orDie)

export const prepareFile = (filename: string) =>
  Effect.runPromise(prepare().pipe(Effect.provide(Database.layerFromPath(filename)), Effect.scoped))

export const prepareDefault = () => prepareFile(Database.path())

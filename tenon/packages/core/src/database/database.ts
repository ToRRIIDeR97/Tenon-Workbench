export * as Database from "./database"

import { EffectDrizzleSqlite } from "@tenon/effect-drizzle-sqlite"
import { layer as sqliteLayer } from "#sqlite"
import { Context, Effect, Layer } from "effect"
import { Global } from "../global"
import { Flag } from "../flag/flag"
import { existsSync, renameSync } from "fs"
import { chmod } from "fs/promises"
import { restrictToCurrentUser } from "../util/windows-acl"
import { basename, dirname, isAbsolute, join } from "path"
import { DatabaseMigration } from "./migration"
import { ThreadSearchIndex } from "./thread-search-index"
import { yieldToRequests } from "./yield"
import { InstallationChannel } from "../installation/version"
import { makeGlobalNode } from "../effect/app-node"

const makeDatabase = EffectDrizzleSqlite.makeWithDefaults()
type DatabaseShape = Effect.Success<typeof makeDatabase>

export interface Interface {
  db: DatabaseShape
}

export const MAINTENANCE_DELAY = "2 seconds"

let maintenanceDeferred = false

export const deferMaintenance = () => {
  maintenanceDeferred = true
}

export class Service extends Context.Service<Service, Interface>()("@tenon/v2/storage/Database") {}

const maintain = (db: DatabaseShape) =>
  ThreadSearchIndex.ensure(db).pipe(Effect.flatMap((ready) => (ready ? reclaim(db) : Effect.succeed(false))))

const layer = (filename: string) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const db = yield* makeDatabase

      yield* db.run("PRAGMA synchronous = NORMAL")
      yield* db.run("PRAGMA cache_size = -16000")
      yield* db.run("PRAGMA temp_store = DEFAULT")
      yield* db.run("PRAGMA mmap_size = 67108864")
      yield* db.run("PRAGMA foreign_keys = ON")
      yield* db.run("PRAGMA journal_size_limit = 67108864")
      yield* db.run("PRAGMA wal_checkpoint(PASSIVE)")
      yield* restrictPermissions(filename)
      yield* DatabaseMigration.apply(db)
      if (maintenanceDeferred)
        yield* Effect.sleep(MAINTENANCE_DELAY).pipe(Effect.andThen(maintain(db)), Effect.forkScoped)
      else yield* maintain(db)
      yield* db.run("PRAGMA analysis_limit = 1000")
      yield* db.run("PRAGMA optimize = 0x10002").pipe(Effect.ignore)

      return { db }
    }).pipe(Effect.orDie),
  )

export function layerFromPath(filename: string) {
  return layer(filename).pipe(
    Layer.provide(
      Layer.unwrap(
        Effect.sync(() => {
          adoptLegacyFile(filename)
          return sqliteLayer({ filename, timeout: 5000 })
        }),
      ),
    ),
  )
}

export function adoptLegacyFile(filename: string) {
  const name = basename(filename)
  if (filename === ":memory:" || !name.startsWith("tenon") || existsSync(filename)) return
  const legacy = join(dirname(filename), `opencode${name.slice("tenon".length)}`)
  if (!existsSync(legacy)) return
  for (const suffix of ["-wal", "-shm"]) {
    if (existsSync(legacy + suffix) && !existsSync(filename + suffix)) renameSync(legacy + suffix, filename + suffix)
  }
  renameSync(legacy, filename)
}

const RECLAIM_BYTES = 16_000_000
const RECLAIM_FRACTION = 0.25
const RECLAIM_STEP_PAGES = 256
const INCREMENTAL = 2

export const reclaim = Effect.fnUntraced(
  function* (db: DatabaseShape) {
    const pageSize = (yield* db.get<{ page_size: number }>("PRAGMA page_size"))?.page_size ?? 0
    const pages = (yield* db.get<{ page_count: number }>("PRAGMA page_count"))?.page_count ?? 0
    const free = (yield* db.get<{ freelist_count: number }>("PRAGMA freelist_count"))?.freelist_count ?? 0
    if (free * pageSize < RECLAIM_BYTES || free < pages * RECLAIM_FRACTION) return false
    const mode = (yield* db.get<{ auto_vacuum: number }>("PRAGMA auto_vacuum"))?.auto_vacuum
    if (mode === INCREMENTAL) yield* reclaimInSteps(db, free)
    else {
      yield* db.run("PRAGMA auto_vacuum = INCREMENTAL")
      yield* db.run("VACUUM")
    }
    yield* db.run("PRAGMA wal_checkpoint(TRUNCATE)")
    return true
  },
  Effect.catchCause((cause) =>
    Effect.logWarning("database space not reclaimed", { cause: String(cause) }).pipe(Effect.as(false)),
  ),
)

const reclaimInSteps = Effect.fnUntraced(function* (db: DatabaseShape, free: number) {
  let left = free
  while (left > 0) {
    yield* db.run(`PRAGMA incremental_vacuum(${RECLAIM_STEP_PAGES})`)
    const now = (yield* db.get<{ freelist_count: number }>("PRAGMA freelist_count"))?.freelist_count ?? 0
    if (now >= left) return
    left = now
    yield* yieldToRequests
  }
})

function restrictPermissions(filename: string) {
  if (filename === ":memory:") return Effect.void
  return Effect.promise(() =>
    Promise.all(
      ["", "-wal", "-shm"].map((suffix) =>
        (process.platform === "win32"
          ? restrictToCurrentUser(filename + suffix)
          : chmod(filename + suffix, 0o600)
        ).catch(() => undefined),
      ),
    ),
  )
}

export function path() {
  if (Flag.TENON_DB) {
    if (Flag.TENON_DB === ":memory:" || isAbsolute(Flag.TENON_DB)) return Flag.TENON_DB
    return join(Global.Path.data, Flag.TENON_DB)
  }
  if (
    ["latest", "beta", "prod"].includes(InstallationChannel) ||
    process.env.TENON_DISABLE_CHANNEL_DB === "1" ||
    process.env.TENON_DISABLE_CHANNEL_DB === "true"
  )
    return join(Global.Path.data, "tenon.db")
  return join(Global.Path.data, `tenon-${InstallationChannel.replace(/[^a-zA-Z0-9._-]/g, "-")}.db`)
}

export const node = makeGlobalNode({ service: Service, layer: layerFromPath(path()), deps: [] })

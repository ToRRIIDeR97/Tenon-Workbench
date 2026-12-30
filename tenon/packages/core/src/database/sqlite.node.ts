import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite"
import { drizzle } from "drizzle-orm/node-sqlite"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import type * as Fiber from "effect/Fiber"
import { identity } from "effect/Function"
import * as Layer from "effect/Layer"
import * as Semaphore from "effect/Semaphore"
import * as Stream from "effect/Stream"
import * as Reactivity from "effect/reactivity/Reactivity"
import * as Client from "effect/sql/SqlClient"
import type { Connection } from "effect/sql/SqlConnection"
import { classifySqliteError, SqlError } from "effect/sql/SqlError"
import * as Statement from "effect/sql/Statement"
import { FirstRowOnly } from "@tenon/effect-drizzle-sqlite"
import { Sqlite } from "./sqlite"
import { ThreadPackCodec } from "./thread-pack-codec"

const ATTR_DB_SYSTEM_NAME = "db.system.name"
const STATEMENT_CACHE_SIZE = 200

const TypeId = "~@tenon/core/database/SqliteNode" as const
type TypeId = typeof TypeId

interface SqliteClient extends Client.SqlClient {
  readonly [TypeId]: TypeId
  readonly config: Config
  readonly loadExtension: (path: string) => Effect.Effect<void, SqlError>
  readonly updateValues: never
}

interface Config {
  readonly filename: string
  readonly readonly?: boolean
  readonly create?: boolean
  readonly readwrite?: boolean
  readonly disableWAL?: boolean
  readonly timeout?: number
  readonly allowExtension?: boolean
  readonly spanAttributes?: Record<string, unknown>
  readonly transformResultNames?: (str: string) => string
  readonly transformQueryNames?: (str: string) => string
}

interface SqliteConnection extends Connection {
  readonly loadExtension: (path: string) => Effect.Effect<void, SqlError>
}

const read = (fiber: Fiber.Fiber<unknown, unknown>, statement: StatementSync, params: ReadonlyArray<unknown>) => {
  const values = params as SQLInputValue[]
  if (!Context.get(fiber.context, FirstRowOnly)) return statement.all(...values)
  const row = statement.get(...values)
  return row === undefined ? [] : [row]
}

const make = (options: Config) =>
  Effect.gen(function* () {
    const native = (yield* Sqlite.Native) as DatabaseSync

    const compiler = Statement.makeCompilerSqlite(options.transformQueryNames)
    const transformRows = options.transformResultNames
      ? Statement.defaultTransforms(options.transformResultNames).array
      : undefined

    const statements = new Map<string, StatementSync>()
    const prepare = (query: string) => {
      const cached = statements.get(query)
      if (cached) {
        statements.delete(query)
        statements.set(query, cached)
        return cached
      }
      const statement = native.prepare(query)
      statements.set(query, statement)
      if (statements.size > STATEMENT_CACHE_SIZE) statements.delete(statements.keys().next().value!)
      return statement
    }

    const packs = ThreadPackCodec.expander((id) => {
      const statement = prepare("SELECT data FROM thread_pack WHERE id = ?")
      statement.setReadBigInts(false)
      statement.setReturnArrays(false)
      return statement.get(id)?.data as Uint8Array | undefined
    })

    const run = (query: string, params: ReadonlyArray<unknown> = []) =>
      Effect.withFiber<Array<Record<string, unknown>>, SqlError>((fiber) => {
        const statement = prepare(query)
        statement.setReadBigInts(Context.get(fiber.context, Client.SafeIntegers))
        statement.setReturnArrays(false)
        try {
          const rows = read(fiber, statement, params) as Array<Record<string, unknown>>
          return Effect.succeed(ThreadPackCodec.readsPackedRows(query) ? packs.rows(rows) : rows)
        } catch (cause) {
          return Effect.fail(
            new SqlError({
              reason: classifySqliteError(withErrno(cause), {
                message: "Failed to execute statement",
                operation: "execute",
              }),
            }),
          )
        }
      })

    const runValues = (query: string, params: ReadonlyArray<unknown> = []) =>
      Effect.withFiber<ReadonlyArray<ReadonlyArray<unknown>>, SqlError>((fiber) => {
        const statement = prepare(query)
        statement.setReadBigInts(Context.get(fiber.context, Client.SafeIntegers))
        statement.setReturnArrays(true)
        try {
          const rows = read(fiber, statement, params) as unknown as unknown[][]
          return Effect.succeed(ThreadPackCodec.readsPackedRows(query) ? packs.rows(rows) : rows)
        } catch (cause) {
          return Effect.fail(
            new SqlError({
              reason: classifySqliteError(withErrno(cause), {
                message: "Failed to execute statement",
                operation: "execute",
              }),
            }),
          )
        }
      })

    const connection = identity<SqliteConnection>({
      execute(query, params, transformRows) {
        return transformRows ? Effect.map(run(query, params), transformRows) : run(query, params)
      },
      executeRaw(query, params) {
        return run(query, params)
      },
      executeValues(query, params) {
        return runValues(query, params)
      },
      executeValuesUnprepared(query, params) {
        return runValues(query, params)
      },
      executeUnprepared(query, params, transformRows) {
        return this.execute(query, params, transformRows)
      },
      executeStream() {
        return Stream.die("executeStream not implemented")
      },
      loadExtension: (path) =>
        Effect.try({
          try: () => native.loadExtension(path),
          catch: (cause) =>
            new SqlError({
              reason: classifySqliteError(withErrno(cause), {
                message: "Failed to load extension",
                operation: "loadExtension",
              }),
            }),
        }),
    })

    const { acquirer, borrower, isTransaction, onCommitFailure, transactionAcquirer } = Client.makeSqliteAcquirers({
      connection: Effect.succeed(connection),
      semaphore: yield* Semaphore.make(1),
      isTransaction: () => native.isTransaction,
    })

    const client: SqliteClient = Object.assign(
      (yield* Client.make({
        driver: "sqlite-node",
        acquirer,
        borrower,
        compiler,
        transactionAcquirer,
        onCommitFailure,
        isTransaction,
        releaseSavepoint: (name) => `RELEASE SAVEPOINT ${name}`,
        beginTransaction: options.readonly === true ? "BEGIN" : "BEGIN IMMEDIATE",
        spanAttributes: [
          ...(options.spanAttributes ? Object.entries(options.spanAttributes) : []),
          [ATTR_DB_SYSTEM_NAME, "sqlite"],
        ],
        transformRows,
      })) as SqliteClient,
      {
        [TypeId]: TypeId,
        config: options,
        loadExtension: (path: string) => Effect.scoped(Effect.flatMap(acquirer, (_) => _.loadExtension(path))),
      },
    )

    return client
  })

const nativeLayer = (config: Config) =>
  Layer.effect(
    Sqlite.Native,
    Effect.gen(function* () {
      const native = new DatabaseSync(config.filename, {
        readOnly: config.readonly,
        timeout: config.timeout,
        allowExtension: config.allowExtension,
        enableForeignKeyConstraints: true,
        open: true,
      })
      yield* Effect.addFinalizer(() => Effect.sync(() => native.close()))
      if (config.disableWAL !== true && config.readonly !== true)
        native.exec("PRAGMA auto_vacuum = INCREMENTAL; PRAGMA journal_mode = WAL;")
      return native
    }),
  )

const sqliteLayer = (config: Config) => Layer.effect(Client.SqlClient, make(config))

const drizzleLayer = Layer.effect(
  Sqlite.Drizzle,
  Effect.gen(function* () {
    return drizzle({ client: (yield* Sqlite.Native) as DatabaseSync }) as unknown as Sqlite.DrizzleClient
  }),
)

export function withErrno(cause: unknown): unknown {
  if (typeof cause !== "object" || cause === null || "errno" in cause) return cause
  if (!("errcode" in cause) || typeof cause.errcode !== "number") return cause
  return Object.assign(cause, { errno: cause.errcode })
}
export const layer = (config: Config) => {
  const native = nativeLayer(config)
  return Layer.merge(native, Layer.merge(sqliteLayer(config), drizzleLayer).pipe(Layer.provide(native))).pipe(
    Layer.provide(Reactivity.layer),
  )
}

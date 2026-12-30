import path from "path"
import { fileURLToPath } from "url"
import { isDeepStrictEqual } from "util"
import { zstdDecompressSync } from "zlib"
import { Context, Duration, Effect, Layer, Option, Schedule, Schema } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { ModelsDev } from "@tenon/schema/models-dev"
import { Global } from "./global"
import { Flag } from "./flag/flag"
import { Flock } from "./util/flock"
import { Hash } from "./util/hash"
import { sharedValues } from "./util/shared-values"
import { FSUtil } from "./fs-util"
import { InstallationChannel, InstallationVersion } from "./installation/version"
import { EventV2 } from "./event"
import { makeGlobalNode } from "./effect/app-node"
import { httpClient } from "./effect/app-node-platform"

export const CatalogModelStatus = Schema.Literals(["alpha", "beta", "deprecated"])
export type CatalogModelStatus = typeof CatalogModelStatus.Type

const InterleavedField = Schema.Union([
  Schema.Literals(["reasoning", "reasoning_content", "reasoning_text"]),
  Schema.String,
])

const USER_AGENT = `tenon/${InstallationChannel}/${InstallationVersion}/${Flag.TENON_CLIENT}`

const CostTier = Schema.Struct({
  input: Schema.Finite,
  output: Schema.Finite,
  cache_read: Schema.optional(Schema.Finite),
  cache_write: Schema.optional(Schema.Finite),
  tier: Schema.Struct({
    type: Schema.Literal("context"),
    size: Schema.Finite,
  }),
})

const Cost = Schema.Struct({
  input: Schema.Finite,
  output: Schema.Finite,
  cache_read: Schema.optional(Schema.Finite),
  cache_write: Schema.optional(Schema.Finite),
  tiers: Schema.optional(Schema.Array(CostTier)),
  context_over_200k: Schema.optional(
    Schema.Struct({
      input: Schema.Finite,
      output: Schema.Finite,
      cache_read: Schema.optional(Schema.Finite),
      cache_write: Schema.optional(Schema.Finite),
    }),
  ),
})

const ReasoningOption = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("effort"),
    values: Schema.Array(Schema.NullOr(Schema.String)),
  }),
  Schema.Struct({
    type: Schema.Literal("toggle"),
  }),
  Schema.Struct({
    type: Schema.Literal("budget_tokens"),
    min: Schema.optional(Schema.Finite),
    max: Schema.optional(Schema.Finite),
  }),
])

export const Model = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  family: Schema.optional(Schema.String),
  release_date: Schema.String,
  attachment: Schema.Boolean,
  reasoning: Schema.Boolean,
  temperature: Schema.Boolean,
  tool_call: Schema.Boolean,
  reasoning_options: Schema.optional(Schema.Array(ReasoningOption)),
  interleaved: Schema.optional(
    Schema.Union([
      Schema.Boolean,
      InterleavedField,
      Schema.Struct({
        field: InterleavedField,
      }),
    ]),
  ),
  cost: Schema.optional(Cost),
  limit: Schema.Struct({
    context: Schema.Finite,
    input: Schema.optional(Schema.Finite),
    output: Schema.Finite,
  }),
  modalities: Schema.optional(
    Schema.Struct({
      input: Schema.Array(Schema.Literals(["text", "audio", "image", "video", "pdf"])),
      output: Schema.Array(Schema.Literals(["text", "audio", "image", "video", "pdf"])),
    }),
  ),
  experimental: Schema.optional(
    Schema.Struct({
      modes: Schema.optional(
        Schema.Record(
          Schema.String,
          Schema.Struct({
            cost: Schema.optional(Cost),
            provider: Schema.optional(
              Schema.Struct({
                body: Schema.optional(Schema.Record(Schema.String, Schema.MutableJson)),
                headers: Schema.optional(Schema.Record(Schema.String, Schema.String)),
              }),
            ),
          }),
        ),
      ),
    }),
  ),
  status: Schema.optional(CatalogModelStatus),
  provider: Schema.optional(
    Schema.Struct({ npm: Schema.optional(Schema.String), api: Schema.optional(Schema.String) }),
  ),
})
export type Model = Schema.Schema.Type<typeof Model>

export const Provider = Schema.Struct({
  api: Schema.optional(Schema.String),
  name: Schema.String,
  env: Schema.Array(Schema.String),
  id: Schema.String,
  npm: Schema.optional(Schema.String),
  models: Schema.Record(Schema.String, Model),
})

export type Provider = Schema.Schema.Type<typeof Provider>

export const Event = ModelsDev.Event

declare const TENON_MODELS_DEV_FILE: string | undefined

const REMOVED_PACKAGES = new Set(["gitlab-ai-provider"])

type Providers = Record<string, Provider>

const MODEL_FIELDS = Object.keys(Model.fields)
const OWN_MODEL_FIELDS = new Set(["id", "name"])

export function compact(providers: Providers, previous: Providers = {}): Providers {
  const share = sharedValues()
  const matched = new Map<unknown, unknown>()
  const keepEqual = (before: unknown, value: unknown) => {
    if (before === value || typeof value !== "object" || typeof before !== "object") return value
    if (matched.get(value) === before) return before
    if (!isDeepStrictEqual(before, value)) return value
    matched.set(value, before)
    return before
  }
  const compactModel = (model: Model, before: Model | undefined) => {
    const source = model as unknown as Record<string, unknown>
    const known = before as unknown as Record<string, unknown> | undefined
    const next: Record<string, unknown> = {}
    for (const field of MODEL_FIELDS) {
      const value = source[field]
      if (value === undefined) continue
      const shared = OWN_MODEL_FIELDS.has(field) ? value : share(field, value)
      next[field] = known ? keepEqual(known[field], shared) : shared
    }
    return known && sameEntries(known, next) ? before! : (next as unknown as Model)
  }
  const next = Object.fromEntries(
    Object.entries(providers).map(([id, provider]) => {
      const before = previous[id]
      const models = Object.fromEntries(
        Object.entries(provider.models).map(([key, model]) => [key, compactModel(model, before?.models[key])]),
      )
      return [id, before && sameProvider(before, { ...provider, models }) ? before : { ...provider, models }]
    }),
  )
  return sameEntries(previous, next) ? previous : next
}

function sameProvider(before: Provider, next: Provider) {
  const { models: beforeModels, ...beforeInfo } = before
  const { models, ...info } = next
  return isDeepStrictEqual(beforeInfo, info) && sameEntries(beforeModels, models)
}

function sameEntries<T>(before: Readonly<Record<string, T>>, next: Readonly<Record<string, T>>) {
  const keys = Object.keys(next)
  const beforeKeys = Object.keys(before)
  return keys.length === beforeKeys.length && keys.every((key, i) => key === beforeKeys[i] && next[key] === before[key])
}

let latest: Providers | undefined

const adopt = (providers: Providers) => (latest = compact(supported(providers), latest))

let diskCatalog: { readonly key: string; readonly providers: Record<string, Provider> } | undefined

export function supported(providers: Record<string, Provider>) {
  return Object.fromEntries(
    Object.entries(providers).filter(([, provider]) => !provider.npm || !REMOVED_PACKAGES.has(provider.npm)),
  )
}

export interface Interface {
  readonly get: () => Effect.Effect<Record<string, Provider>>
  readonly refresh: (force?: boolean) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@tenon/ModelsDev") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const events = yield* EventV2.Service
    const http = HttpClient.filterStatusOk(
      (yield* HttpClient.HttpClient).pipe(
        HttpClient.retryTransient({
          retryOn: "errors-and-responses",
          times: 2,
          schedule: Schedule.exponential(200).pipe(Schedule.jittered),
        }),
      ),
    )

    const source = Flag.TENON_MODELS_URL || "https://models.opencode.ai"
    const filepath = path.join(
      Global.Path.cache,
      source === "https://models.opencode.ai" ? "models.json" : `models-${Hash.fast(source)}.json`,
    )
    const ttl = Duration.minutes(5)
    const lockKey = `models-dev:${filepath}`

    const fresh = Effect.fnUntraced(function* () {
      const stat = yield* fs.stat(filepath).pipe(Effect.catch(() => Effect.succeed(undefined)))
      if (!stat) return false
      const mtime = Option.getOrElse(stat.mtime, () => new Date(0)).getTime()
      return Date.now() - mtime < Duration.toMillis(ttl)
    })

    const fetchApi = Effect.fn("ModelsDev.fetchApi")(function* () {
      return yield* HttpClientRequest.get(`${source}/api.json`).pipe(
        HttpClientRequest.setHeader("User-Agent", USER_AGENT),
        http.execute,
        Effect.flatMap((res) => res.text),
        Effect.timeout("10 seconds"),
      )
    })

    const readFromDisk = (file: string) =>
      fs.readJson(file).pipe(
        Effect.catch((error) => {
          if (Flag.TENON_MODELS_PATH === undefined && error._tag === "FileSystemError" && error.method === "readJson") {
            return fs.remove(filepath, { force: true }).pipe(Effect.ignore, Effect.as(undefined))
          }
          return Effect.succeed(undefined)
        }),
        Effect.map((v) => (v === undefined ? undefined : adopt(v as Providers))),
      )

    const loadFromDisk = Effect.gen(function* () {
      const file = Flag.TENON_MODELS_PATH ?? filepath
      const stat = yield* fs.stat(file).pipe(Effect.catch(() => Effect.succeed(undefined)))
      const key = stat ? `${file}:${Option.getOrElse(stat.mtime, () => new Date(0)).getTime()}:${stat.size}` : undefined
      if (key !== undefined && diskCatalog?.key === key) return diskCatalog.providers
      const providers = yield* readFromDisk(file)
      if (key !== undefined && providers) diskCatalog = { key, providers }
      return providers
    })

    const loadSnapshot =
      typeof TENON_MODELS_DEV_FILE === "undefined"
        ? Effect.succeed(undefined)
        : fs.readFile(path.join(path.dirname(fileURLToPath(import.meta.url)), TENON_MODELS_DEV_FILE)).pipe(
            Effect.map((data) => JSON.parse(zstdDecompressSync(data).toString()) as Record<string, Provider>),
            Effect.orElseSucceed(() => undefined),
          )

    const fetchAndWrite = Effect.fn("ModelsDev.fetchAndWrite")(function* () {
      const text = yield* fetchApi()
      const tempfile = `${filepath}.${process.pid}.${Date.now()}.tmp`
      yield* fs.writeWithDirs(tempfile, text).pipe(
        Effect.andThen(fs.rename(tempfile, filepath)),
        Effect.catch((error) =>
          Effect.gen(function* () {
            yield* fs.remove(tempfile, { force: true }).pipe(Effect.ignore)
            return yield* Effect.fail(error)
          }),
        ),
      )
      return text
    })

    const populate = Effect.gen(function* () {
      const fromDisk = yield* loadFromDisk
      if (fromDisk) return fromDisk
      const snapshot = yield* loadSnapshot
      if (snapshot) return adopt(snapshot)
      if (Flag.TENON_DISABLE_MODELS_FETCH) return {}
      const text = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Flock.effect(lockKey)
          return yield* fetchAndWrite()
        }),
      )
      return adopt(JSON.parse(text) as Providers)
    }).pipe(Effect.withSpan("ModelsDev.populate"), Effect.orDie)

    const [cachedGet, invalidate] = yield* Effect.cachedInvalidateWithTTL(populate, Duration.infinity)

    const get = (): Effect.Effect<Record<string, Provider>> => cachedGet

    const refresh = Effect.fn("ModelsDev.refresh")(function* (force = false) {
      if (!force && (yield* fresh())) return
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Flock.effect(lockKey)
          if (!force && (yield* fresh())) return
          yield* fetchAndWrite()
          yield* invalidate
          yield* events.publish(Event.Refreshed, {})
        }),
      ).pipe(
        Effect.tapCause((cause) => Effect.logError("Failed to fetch models.dev", { cause: cause })),
        Effect.ignore,
      )
    })

    if (!Flag.TENON_DISABLE_MODELS_FETCH && !process.argv.includes("--get-yargs-completions")) {
      yield* Effect.forkScoped(refresh().pipe(Effect.repeat(Schedule.spaced("60 minutes")), Effect.ignore))
    }

    return Service.of({ get, refresh })
  }),
)

export const node = makeGlobalNode({ service: Service, layer: layer, deps: [FSUtil.node, EventV2.node, httpClient] })

export * as ModelsDev from "./models-dev"

export * as Catalog from "./catalog"

import { makeLocationNode } from "./effect/app-node"
import { Array, Context, Deferred, Effect, Layer, Option, Order, pipe, Schema } from "effect"
import { Catalog } from "@tenon/schema/catalog"
import { ModelV2 } from "./model"
import { ProviderV2 } from "./provider"
import { EventV2 } from "./event"
import { Policy } from "./policy"
import { State } from "./state"
import { Integration } from "./integration"

export type ProviderRecord = {
  provider: ProviderV2.MutableInfo
  models: Map<ModelV2.ID, ModelV2.MutableInfo>
}

export type DefaultModel = { providerID: ProviderV2.ID; modelID: ModelV2.ID }

export const PolicyActions = Schema.Literals(["provider.use"])

export const Event = Catalog.Event

type Data = {
  providers: Map<ProviderV2.ID, ProviderRecord>
  defaultModel?: DefaultModel
}

export type Draft = {
  provider: {
    list: () => readonly ProviderRecord[]
    get: (providerID: ProviderV2.ID) => ProviderRecord | undefined
    adopt: (record: ProviderRecord) => boolean
    update: (providerID: ProviderV2.ID, fn: (provider: ProviderV2.MutableInfo) => void) => void
    remove: (providerID: ProviderV2.ID) => void
  }
  model: {
    get: (providerID: ProviderV2.ID, modelID: ModelV2.ID) => ModelV2.Info | undefined
    update: (providerID: ProviderV2.ID, modelID: ModelV2.ID, fn: (model: ModelV2.MutableInfo) => void) => void
    remove: (providerID: ProviderV2.ID, modelID: ModelV2.ID) => void
    default: {
      get: () => DefaultModel | undefined
      set: (providerID: ProviderV2.ID, modelID: ModelV2.ID) => void
    }
  }
}

export interface Interface extends State.Transformable<Draft> {
  readonly booting: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  readonly provider: {
    readonly get: (providerID: ProviderV2.ID) => Effect.Effect<ProviderV2.Info | undefined>
    readonly all: () => Effect.Effect<ProviderV2.Info[]>
    readonly available: () => Effect.Effect<ProviderV2.Info[]>
  }
  readonly model: {
    readonly get: (providerID: ProviderV2.ID, modelID: ModelV2.ID) => Effect.Effect<ModelV2.Info | undefined>
    readonly all: () => Effect.Effect<ModelV2.Info[]>
    readonly available: () => Effect.Effect<ModelV2.Info[]>
    readonly getAvailable: (providerID: ProviderV2.ID, modelID: ModelV2.ID) => Effect.Effect<ModelV2.Info | undefined>
    readonly default: () => Effect.Effect<ModelV2.Info | undefined>
    readonly small: (providerID: ProviderV2.ID) => Effect.Effect<ModelV2.Info | undefined>
  }
}

export class Service extends Context.Service<Service, Interface>()("@tenon/v2/Catalog") {}

const shared = new WeakSet<object>()

export function baseRecords(build: (draft: Draft) => void): readonly ProviderRecord[] {
  const data: Data = { providers: new Map() }
  build(makeDraft(data))
  const records = [...data.providers.values()]
  for (const record of records) {
    shared.add(record)
    for (const model of record.models.values()) shared.add(model)
  }
  return records
}

function normalizeApi(item: ProviderV2.MutableInfo | ModelV2.MutableInfo) {
  if (typeof item.request.body.baseURL !== "string") return
  item.api.url = item.request.body.baseURL
  delete item.request.body.baseURL
}

function makeDraft(draft: Data): Draft {
  const owned = (providerID: ProviderV2.ID) => {
    const current = draft.providers.get(providerID)
    if (current && !shared.has(current)) return current
    const next: ProviderRecord = current
      ? { provider: structuredClone(current.provider), models: new Map(current.models) }
      : {
          provider: ProviderV2.Info.empty(providerID) as ProviderV2.MutableInfo,
          models: new Map<ModelV2.ID, ModelV2.MutableInfo>(),
        }
    draft.providers.set(providerID, next)
    return next
  }
  return {
    provider: {
      list: () => Array.fromIterable(draft.providers.values()) as ProviderRecord[],
      get: (providerID) => draft.providers.get(providerID),
      adopt: (record) => {
        if (draft.providers.has(record.provider.id)) return false
        draft.providers.set(record.provider.id, record)
        return true
      },
      update: (providerID, fn) => {
        const current = owned(providerID)
        fn(current.provider)
        normalizeApi(current.provider)
      },
      remove: (providerID) => {
        draft.providers.delete(providerID)
      },
    },
    model: {
      get: (providerID, modelID) => draft.providers.get(providerID)?.models.get(modelID),
      update: (providerID, modelID, fn) => {
        const record = owned(providerID)
        const current = record.models.get(modelID)
        const model =
          current && !shared.has(current)
            ? current
            : current
              ? structuredClone(current)
              : (ModelV2.Info.empty(providerID, modelID) as ModelV2.MutableInfo)
        if (model !== current) record.models.set(modelID, model)
        fn(model)
        model.id = modelID
        model.providerID = providerID
        normalizeApi(model)
      },
      remove: (providerID, modelID) => {
        if (!draft.providers.get(providerID)?.models.has(modelID)) return
        owned(providerID).models.delete(modelID)
      },
      default: {
        get: () => draft.defaultModel,
        set: (providerID, modelID) => {
          draft.defaultModel = { providerID, modelID }
        },
      },
    },
  }
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const events = yield* EventV2.Service
    const policy = yield* Policy.Service
    const integrations = yield* Integration.Service

    const available = (provider: ProviderV2.Info, integration: Integration.Info | undefined) => {
      if (provider.disabled) return false
      if (typeof provider.request.body.apiKey === "string") return true
      if (integration?.connections.length) return true
      return provider.integrationID === undefined && !integration
    }

    const projectModel = (model: ModelV2.Info, provider: ProviderV2.Info) => {
      const api =
        model.api.type === "native" && !model.api.url && Object.keys(model.api.settings).length === 0
          ? { ...provider.api, id: model.api.id }
          : model.api.type === "aisdk" && provider.api.type === "aisdk" && !model.api.url
            ? { ...model.api, url: provider.api.url, settings: { ...provider.api.settings, ...model.api.settings } }
            : model.api.type === "aisdk" && provider.api.type === "aisdk"
              ? { ...model.api, settings: { ...provider.api.settings, ...model.api.settings } }
              : model.api
      const request = {
        headers: { ...provider.request.headers, ...model.request.headers },
        body: { ...provider.request.body, ...model.request.body },
        variant: model.request.variant,
      }
      return ModelV2.Info.make({
        ...model,
        api,
        request,
      })
    }

    const state = State.create<Data, Draft>({
      initial: () => ({ providers: new Map() }),
      draft: makeDraft,
      finalize: Effect.fn("CatalogV2.finalize")(function* (catalog) {
        if (policy.hasStatements()) {
          for (const record of [...catalog.provider.list()]) {
            if ((yield* policy.evaluate("provider.use", record.provider.id, "allow")) === "deny") {
              catalog.provider.remove(record.provider.id)
            }
          }
        }
        yield* events.publish(Event.Updated, {})
      }),
    })
    const projectModels = (include: (providerID: ProviderV2.ID, model: ModelV2.MutableInfo) => boolean) =>
      pipe(
        Array.fromIterable(state.get().providers),
        Array.flatMap(([providerID, record]) =>
          Array.fromIterable(record.models.values())
            .filter((model) => include(providerID, model))
            .map((model) => projectModel(model, record.provider)),
        ),
        Array.sortWith((item) => item.time.released, Order.flip(Order.Number)),
      )

    let boot: Deferred.Deferred<void> | undefined
    const settled = Effect.suspend(() => (boot ? Deferred.await(boot) : Effect.void))

    const result: Interface = {
      transform: state.transform,
      reload: state.reload,
      booting: (effect) =>
        Effect.suspend(() => {
          const gate = Deferred.makeUnsafe<void>()
          boot = gate
          return effect.pipe(
            Effect.ensuring(
              Effect.suspend(() => {
                if (boot === gate) boot = undefined
                return Deferred.succeed(gate, undefined)
              }),
            ),
          )
        }),

      provider: {
        get: Effect.fn("CatalogV2.provider.get")(function* (providerID) {
          yield* settled
          return state.get().providers.get(providerID)?.provider
        }),

        all: Effect.fn("CatalogV2.provider.all")(function* () {
          yield* settled
          return Array.fromIterable(state.get().providers.values()).map((record) => record.provider)
        }),

        available: Effect.fn("CatalogV2.provider.available")(function* () {
          yield* settled
          const active = new Map((yield* integrations.list()).map((integration) => [integration.id, integration]))
          return (yield* result.provider.all()).filter((provider) =>
            available(provider, active.get(provider.integrationID ?? Integration.ID.make(provider.id))),
          )
        }),
      },

      model: {
        get: Effect.fn("CatalogV2.model.get")(function* (providerID, modelID) {
          yield* settled
          const record = state.get().providers.get(providerID)
          if (!record) return
          const model = record.models.get(modelID)
          return model && projectModel(model, record.provider)
        }),

        all: Effect.fn("CatalogV2.model.all")(function* () {
          yield* settled
          return projectModels(() => true)
        }),

        available: Effect.fn("CatalogV2.model.available")(function* () {
          yield* settled
          const providers = new Set((yield* result.provider.available()).map((provider) => provider.id))
          return projectModels((providerID, model) => providers.has(providerID) && model.enabled)
        }),

        getAvailable: Effect.fn("CatalogV2.model.getAvailable")(function* (providerID, modelID) {
          yield* settled
          const record = state.get().providers.get(providerID)
          const model = record?.models.get(modelID)
          if (!record || !model?.enabled) return
          const integration = yield* integrations.get(record.provider.integrationID ?? Integration.ID.make(providerID))
          if (!available(record.provider, integration)) return
          return projectModel(model, record.provider)
        }),

        default: Effect.fn("CatalogV2.model.default")(function* () {
          yield* settled
          const defaultModel = state.get().defaultModel
          if (defaultModel) {
            const model = yield* result.model.getAvailable(defaultModel.providerID, defaultModel.modelID)
            if (model) return model
          }

          return Option.getOrUndefined(
            pipe(
              yield* result.model.available(),
              Array.filter((item) => item.status !== "deprecated"),
              Array.sortWith((item) => item.time.released, Order.flip(Order.Number)),
              Array.head,
            ),
          )
        }),

        small: Effect.fn("CatalogV2.model.small")(function* (providerID) {
          yield* settled
          const record = state.get().providers.get(providerID)
          if (!record) return
          const provider = record.provider

          if (providerID === ProviderV2.ID.azure || providerID === ProviderV2.ID.make("azure-cognitive-services")) {
            return
          }

          if (providerID === ProviderV2.ID.opencode) {
            const gpt5Nano = record.models.get(ModelV2.ID.make("gpt-5-nano"))
            if (gpt5Nano?.enabled && gpt5Nano.status === "active") return projectModel(gpt5Nano, provider)
          }

          const candidates = pipe(
            Array.fromIterable(record.models.values()),
            Array.filter(
              (model) =>
                model.providerID === providerID &&
                model.enabled &&
                model.status === "active" &&
                model.capabilities.input.some((item) => item.startsWith("text")) &&
                model.capabilities.output.some((item) => item.startsWith("text")),
            ),
            Array.map((model) => ({
              model,
              cost: model.cost[0] ? model.cost[0].input + model.cost[0].output : 999,
              age: (Date.now() - model.time.released) / (1000 * 60 * 60 * 24 * 30),
              small: SMALL_MODEL_RE.test(`${model.id} ${model.family ?? ""} ${model.name}`.toLowerCase()),
            })),
            Array.filter((item) => item.cost > 0 && item.age <= 18),
          )

          const pick = (items: typeof candidates) => {
            const maxCost = Math.max(...items.map((item) => item.cost), 0.01)
            const maxAge = Math.max(...items.map((item) => item.age), 0.01)
            return pipe(
              items,
              Array.sortWith((item) => (item.cost / maxCost) * 0.8 + (item.age / maxAge) * 0.2, Order.Number),
              Array.map((item) => projectModel(item.model, provider)),
              Array.head,
            )
          }

          return Option.getOrUndefined(
            pipe(
              candidates,
              Array.filter((item) => item.small),
              (items) => (items.length > 0 ? pick(items) : pick(candidates)),
            ),
          )
        }),
      },
    }

    return Service.of(result)
  }),
)

const SMALL_MODEL_RE = /\b(nano|flash|lite|mini|haiku|small|fast)\b/

export const locationLayer = layer.pipe(
  Layer.provideMerge(Integration.locationLayer),
  Layer.provideMerge(Policy.locationLayer),
)

export const node = makeLocationNode({ service: Service, layer, deps: [EventV2.node, Policy.node, Integration.node] })

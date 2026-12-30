import { define } from "./define"
import { Catalog } from "../catalog"
import type { ModelV2Info } from "@opencode-ai/sdk/v2/types"
import { Effect, Stream } from "effect"
import { EventV2 } from "../event"
import { ModelsDev } from "../models-dev"
import { ModelV2 } from "../model"
import { ProviderV2 } from "../provider"
import { sharedValues } from "../util/shared-values"

function released(date: string) {
  const time = Date.parse(date)
  return Number.isFinite(time) ? time : 0
}

function cost(input: ModelsDev.Model["cost"]): ModelV2Info["cost"] {
  const base = {
    input: input?.input ?? 0,
    output: input?.output ?? 0,
    cache: {
      read: input?.cache_read ?? 0,
      write: input?.cache_write ?? 0,
    },
  }
  return [
    base,
    ...(input?.tiers?.map((item) => ({
      tier: item.tier,
      input: item.input,
      output: item.output,
      cache: {
        read: item.cache_read ?? 0,
        write: item.cache_write ?? 0,
      },
    })) ?? []),
    ...(input?.context_over_200k
      ? [
          {
            tier: {
              type: "context" as const,
              size: 200_000,
            },
            input: input.context_over_200k.input,
            output: input.context_over_200k.output,
            cache: {
              read: input.context_over_200k.cache_read ?? 0,
              write: input.context_over_200k.cache_write ?? 0,
            },
          },
        ]
      : []),
  ]
}

function mergeCost(base: ModelV2Info["cost"], override: ModelsDev.Model["cost"] | undefined) {
  if (!override) return base
  const next = cost(override)
  const [baseDefault, ...baseTiers] = base
  const [nextDefault, ...nextTiers] = next
  const tierKey = (item: ModelV2Info["cost"][number]) => `${item.tier?.type ?? "base"}:${item.tier?.size ?? 0}`
  const merge = (left: ModelV2Info["cost"][number], right: ModelV2Info["cost"][number]) => ({
    ...left,
    ...right,
    tier: right.tier ?? left.tier,
    cache: { ...left.cache, ...right.cache },
  })
  const tiers = new Map(baseTiers.map((item) => [tierKey(item), item]))
  for (const item of nextTiers) {
    const current = tiers.get(tierKey(item))
    tiers.set(tierKey(item), current ? merge(current, item) : item)
  }
  return [merge(baseDefault ?? { input: 0, output: 0, cache: { read: 0, write: 0 } }, nextDefault), ...tiers.values()]
}

function modeName(model: ModelsDev.Model, mode: string) {
  return `${model.name} ${mode.charAt(0).toUpperCase()}${mode.slice(1)}`
}

function applyModel(
  draft: ModelV2Info,
  model: ModelsDev.Model,
  input: {
    readonly name?: string
    readonly cost?: ModelV2Info["cost"]
    readonly request?: NonNullable<NonNullable<ModelsDev.Model["experimental"]>["modes"]>[string]["provider"]
    readonly npm?: string
  } = {},
) {
  draft.name = input.name ?? model.name
  draft.family = model.family
  const npm = model.provider?.npm ?? (model.provider?.api ? input.npm : undefined)
  draft.api = npm
    ? {
        id: model.id,
        type: "aisdk",
        package: npm,
        url: model.provider?.api,
      }
    : {
        id: model.id,
        type: "native",
        url: model.provider?.api,
        settings: {},
      }
  draft.capabilities = {
    tools: model.tool_call,
    input: [...(model.modalities?.input ?? [])],
    output: [...(model.modalities?.output ?? [])],
  }
  draft.variants = []
  draft.time.released = released(model.release_date)
  draft.cost = input.cost ?? cost(model.cost)
  draft.status = model.status ?? "active"
  draft.enabled = true
  draft.limit = {
    context: model.limit.context,
    input: model.limit.input,
    output: model.limit.output,
  }
  Object.assign(draft.request.headers, input.request?.headers ?? {})
  Object.assign(draft.request.body, input.request?.body ?? {})
}

function applyProvider(catalog: Catalog.Draft, item: ModelsDev.Provider) {
  const providerID = ProviderV2.ID.make(item.id)
  catalog.provider.update(providerID, (provider) => {
    provider.name = item.name
    provider.api = item.npm
      ? {
          type: "aisdk",
          package: item.npm,
          url: item.api,
        }
      : {
          type: "native",
          url: item.api,
          settings: {},
        }
  })

  for (const model of Object.values(item.models)) {
    const baseCost = cost(model.cost)
    catalog.model.update(providerID, ModelV2.ID.make(model.id), (draft) =>
      applyModel(draft, model, { cost: baseCost, npm: item.npm }),
    )
    for (const [mode, options] of Object.entries(model.experimental?.modes ?? {})) {
      catalog.model.update(providerID, ModelV2.ID.make(`${model.id}-${mode}`), (draft) =>
        applyModel(draft, model, {
          name: modeName(model, mode),
          cost: mergeCost(baseCost, options.cost),
          request: options.provider,
          npm: item.npm,
        }),
      )
    }
  }
}

const sharedCatalogs = new WeakMap<Record<string, ModelsDev.Provider>, ReturnType<typeof buildCatalog>>()

const providerCatalogs = new WeakMap<ModelsDev.Provider, ReturnType<typeof buildProvider>>()

function buildProvider(item: ModelsDev.Provider, share: ReturnType<typeof sharedValues>) {
  const records = Catalog.baseRecords((draft) => applyProvider(draft, item))
  for (const model of records.flatMap((record) => [...record.models.values()])) {
    model.capabilities = share("capabilities", model.capabilities)
    model.request = share("request", model.request)
    model.variants = share("variants", model.variants)
    model.time = share("time", model.time)
    model.cost = share("cost", model.cost)
    model.limit = share("limit", model.limit)
  }
  return records.map((record) => ({ item, record }))
}

function buildCatalog(data: Record<string, ModelsDev.Provider>) {
  const share = sharedValues()
  return Object.values(data).flatMap((item) => {
    const existing = providerCatalogs.get(item)
    if (existing) return existing
    const built = buildProvider(item, share)
    providerCatalogs.set(item, built)
    return built
  })
}

export function sharedCatalog(data: Record<string, ModelsDev.Provider>) {
  const existing = sharedCatalogs.get(data)
  if (existing) return existing
  const built = buildCatalog(data)
  sharedCatalogs.set(data, built)
  return built
}

export const ModelsDevPlugin = define({
  id: "models-dev",
  effect: Effect.fn(function* (ctx) {
    const modelsDev = yield* ModelsDev.Service
    const events = yield* EventV2.Service
    yield* ctx.integration.transform(
      Effect.fn(function* (integrations) {
        const data = yield* modelsDev.get()
        for (const item of Object.values(data)) {
          if (item.env.length === 0) continue
          const integrationID = item.id
          integrations.update(integrationID, (integration) => (integration.name = item.name))
          integrations.method.update({
            integrationID,
            method: { type: "key" },
          })
          integrations.method.update({
            integrationID,
            method: { type: "env", names: [...item.env] },
          })
        }
      }),
    )
    const catalogs = yield* Catalog.Service
    yield* catalogs.transform(
      Effect.fn(function* (catalog) {
        for (const { item, record } of sharedCatalog(yield* modelsDev.get())) {
          if (!catalog.provider.adopt(record)) applyProvider(catalog, item)
        }
      }),
    )
    yield* events.subscribe(ModelsDev.Event.Refreshed).pipe(
      Stream.runForEach(() => ctx.integration.reload().pipe(Effect.andThen(ctx.catalog.reload()))),
      Effect.forkScoped({ startImmediately: true }),
    )
  }),
})

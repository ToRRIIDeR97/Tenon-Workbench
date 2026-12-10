import fs from "fs/promises"
import path from "path"
import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { Catalog } from "@tenon/core/catalog"
import { Integration } from "@tenon/core/integration"
import { AppNodeBuilder } from "@tenon/core/effect/app-node-builder"
import { LayerNode } from "@tenon/core/effect/layer-node"
import { EventV2 } from "@tenon/core/event"
import { Flag } from "@tenon/core/flag/flag"
import { Location } from "@tenon/core/location"
import { ModelV2 } from "@tenon/core/model"
import { ModelsDev } from "@tenon/core/models-dev"
import { ModelsDevPlugin } from "@tenon/core/plugin/models-dev"
import { ProviderV2 } from "@tenon/core/provider"
import { SessionRunnerModel } from "@tenon/core/session/runner/model"
import { AbsolutePath } from "@tenon/core/schema"
import { location } from "../fixture/location"
import { tmpdir } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { catalogHost, host, integrationHost } from "./host"

const locationLayer = Layer.succeed(
  Location.Service,
  Location.Service.of(location({ directory: AbsolutePath.make(import.meta.dir) })),
)
const layer = AppNodeBuilder.build(LayerNode.group([Catalog.node, Integration.node, EventV2.node]), [
  [Location.node, locationLayer],
])
const it = testEffect(layer)

describe("ModelsDevPlugin", () => {
  it.effect("projects models.dev modes as separate models instead of variants", () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      const catalog = yield* Catalog.Service
      const models = ModelsDev.Service.of({
        get: () =>
          Effect.succeed({
            acme: {
              id: "acme",
              name: "Acme",
              env: [],
              npm: "@ai-sdk/openai-compatible",
              api: "https://api.acme.test/v1",
              models: {
                "gpt-5.4": {
                  id: "gpt-5.4",
                  name: "GPT-5.4",
                  family: "gpt",
                  release_date: "2026-01-01",
                  attachment: false,
                  reasoning: true,
                  temperature: true,
                  tool_call: true,
                  cost: {
                    input: 2.5,
                    output: 15,
                    tiers: [
                      {
                        tier: { type: "context", size: 272_000 },
                        input: 3,
                        output: 18,
                        cache_read: 0.25,
                      },
                    ],
                    context_over_200k: { input: 5, output: 22.5, cache_read: 0.5 },
                  },
                  limit: { context: 1_050_000, input: 922_000, output: 128_000 },
                  experimental: {
                    modes: {
                      fast: {
                        cost: { input: 5, output: 30, cache_read: 0.5 },
                        provider: {
                          headers: { "x-mode": "fast" },
                          body: { service_tier: "priority" },
                        },
                      },
                    },
                  },
                },
              },
            },
          } satisfies Record<string, ModelsDev.Provider>),
        refresh: () => Effect.void,
      })

      yield* ModelsDevPlugin.effect(
        host({
          catalog: catalogHost(catalog),
          integration: integrationHost(integrations),
        }),
      ).pipe(Effect.provideService(ModelsDev.Service, models))

      const providerID = ProviderV2.ID.make("acme")
      const base = yield* catalog.model.get(providerID, ModelV2.ID.make("gpt-5.4"))
      const fast = yield* catalog.model.get(providerID, ModelV2.ID.make("gpt-5.4-fast"))

      expect(base?.variants).toEqual([])
      expect(base?.request.body).toEqual({})
      expect(fast).toMatchObject({
        id: "gpt-5.4-fast",
        providerID: "acme",
        name: "GPT-5.4 Fast",
        api: { id: "gpt-5.4" },
        request: {
          headers: { "x-mode": "fast" },
          body: { service_tier: "priority" },
        },
        variants: [],
      })
      expect(fast?.cost).toEqual([
        { input: 5, output: 30, cache: { read: 0.5, write: 0 } },
        {
          tier: { type: "context", size: 272_000 },
          input: 3,
          output: 18,
          cache: { read: 0.25, write: 0 },
        },
        {
          tier: { type: "context", size: 200_000 },
          input: 5,
          output: 22.5,
          cache: { read: 0.5, write: 0 },
        },
      ])
    }),
  )

  it.effect("keeps the provider SDK package for models that only override the endpoint", () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      const catalog = yield* Catalog.Service
      const models = ModelsDev.Service.of({
        get: () =>
          Effect.succeed({
            opencode: {
              id: "opencode",
              name: "OpenCode",
              env: [],
              npm: "@ai-sdk/openai-compatible",
              api: "https://opencode.test/inference/openai/v1",
              models: {
                "flash-free": {
                  id: "flash-free",
                  name: "Flash Free",
                  release_date: "2026-01-01",
                  attachment: false,
                  reasoning: true,
                  temperature: true,
                  tool_call: true,
                  limit: { context: 200_000, output: 32_000 },
                  provider: { api: "https://opencode.test/zen/v1" },
                },
              },
            },
          } satisfies Record<string, ModelsDev.Provider>),
        refresh: () => Effect.void,
      })

      yield* ModelsDevPlugin.effect(
        host({
          catalog: catalogHost(catalog),
          integration: integrationHost(integrations),
        }),
      ).pipe(Effect.provideService(ModelsDev.Service, models))

      const model = yield* catalog.model.get(ProviderV2.ID.make("opencode"), ModelV2.ID.make("flash-free"))
      if (!model) throw new Error("model missing")
      expect(model.api).toMatchObject({
        type: "aisdk",
        package: "@ai-sdk/openai-compatible",
        url: "https://opencode.test/zen/v1",
      })
      expect(SessionRunnerModel.supported(model)).toBe(true)
      const resolved = yield* SessionRunnerModel.fromCatalogModel(model)
      expect(resolved.route).toMatchObject({ endpoint: { baseURL: "https://opencode.test/zen/v1" } })
    }),
  )

  it.effect("registers key methods for providers with environment variables", () =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const previous = {
          path: Flag.TENON_MODELS_PATH,
          disabled: Flag.TENON_DISABLE_MODELS_FETCH,
        }
        Flag.TENON_MODELS_PATH = path.join(import.meta.dir, "fixtures", "models-dev.json")
        Flag.TENON_DISABLE_MODELS_FETCH = true
        return previous
      }),
      () =>
        Effect.gen(function* () {
          const integrations = yield* Integration.Service
          const catalog = yield* Catalog.Service
          yield* ModelsDevPlugin.effect(
            host({
              catalog: catalogHost(catalog),
              integration: integrationHost(integrations),
            }),
          )
          expect(yield* integrations.list()).toEqual([
            new Integration.Info({
              id: Integration.ID.make("acme"),
              name: "Acme",
              methods: [
                { type: "key" },
                {
                  type: "env",
                  names: ["ACME_API_KEY"],
                },
              ],
              connections: [],
            }),
          ])
        }).pipe(Effect.provide(AppNodeBuilder.build(ModelsDev.node))),
      (previous) =>
        Effect.sync(() => {
          Flag.TENON_MODELS_PATH = previous.path
          Flag.TENON_DISABLE_MODELS_FETCH = previous.disabled
        }),
    ),
  )
  it.effect("reuses the parsed catalog across services until the file changes", () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.promise(() => tmpdir()),
        (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
      )
      const file = path.join(dir.path, "models.json")
      const write = (name: string) =>
        Effect.promise(() => fs.writeFile(file, JSON.stringify({ acme: { id: "acme", name, env: [], models: {} } })))
      const read = ModelsDev.Service.use((models) => models.get()).pipe(
        Effect.provide(AppNodeBuilder.build(ModelsDev.node)),
      )
      const previous = { path: Flag.TENON_MODELS_PATH, disabled: Flag.TENON_DISABLE_MODELS_FETCH }
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          Flag.TENON_MODELS_PATH = previous.path
          Flag.TENON_DISABLE_MODELS_FETCH = previous.disabled
        }),
      )
      Flag.TENON_MODELS_PATH = file
      Flag.TENON_DISABLE_MODELS_FETCH = true

      yield* write("Acme")
      const first = yield* read
      expect(yield* read).toBe(first)

      yield* write("Acme Renamed")
      const changed = yield* read
      expect(changed).not.toBe(first)
      expect(changed.acme?.name).toBe("Acme Renamed")
    }).pipe(Effect.scoped),
  )
})

import { ProviderAuth } from "@/provider/auth"
import { Config } from "@/config/config"
import { ModelsDev } from "@tenon/core/models-dev"
import { Provider } from "@/provider/provider"
import { Auth } from "@/auth"

import { Effect, Schema } from "effect"
import { mapValues } from "remeda"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import { InstanceHttpApi } from "../api"
import { ProviderAuthApiError } from "../groups/provider"
import { ProviderV2 } from "@tenon/core/provider"

function mapProviderAuthError<A, R>(self: Effect.Effect<A, ProviderAuth.Error, R>) {
  return self.pipe(
    Effect.mapError((error) => {
      if (error instanceof ProviderAuth.OauthMissing) {
        return new ProviderAuthApiError({ name: error._tag, data: { providerID: error.providerID } })
      }
      if (error instanceof ProviderAuth.OauthCodeMissing) {
        return new ProviderAuthApiError({ name: error._tag, data: { providerID: error.providerID } })
      }
      if (error instanceof ProviderAuth.OauthCallbackFailed) {
        return new ProviderAuthApiError({ name: error._tag, data: {} })
      }
      if (error instanceof ProviderAuth.ValidationFailed) {
        return new ProviderAuthApiError({ name: error._tag, data: { field: error.field, message: error.message } })
      }
      return new ProviderAuthApiError({ name: "BadRequest", data: {} })
    }),
  )
}

const listEtagBoot = crypto.randomUUID()
const encodeListResult = Schema.encodeSync(Provider.ListResult)
const encodeInfo = Schema.encodeSync(Provider.Info)
const encodedShared = new WeakMap<Provider.Info, unknown>()
function encodeShared(info: Provider.Info) {
  const cached = encodedShared.get(info)
  if (cached) return cached
  const encoded = encodeInfo(info)
  encodedShared.set(info, encoded)
  return encoded
}

const encodedWithoutModels = new WeakMap<Provider.Info, unknown>()
function encodeWithoutModels(info: Provider.Info) {
  const cached = encodedWithoutModels.get(info)
  if (cached) return cached
  const encoded = encodeInfo(Provider.toPublicInfoWithoutModels(info))
  encodedWithoutModels.set(info, encoded)
  return encoded
}

export const PROVIDER_MODELS_HEADER = "x-tenon-provider-models"
type ProviderModelScope = "all" | "connected"
export function providerModelScope(header: string | undefined): ProviderModelScope {
  return header?.trim().toLowerCase() === "connected" ? "connected" : "all"
}

function matchesEtag(header: string | undefined, etag: string) {
  if (!header) return false
  return header.split(",").some((value) => value.trim() === "*" || value.trim() === etag)
}

export const providerHandlers = HttpApiBuilder.group(InstanceHttpApi, "provider", (handlers) =>
  Effect.gen(function* () {
    const cfg = yield* Config.Service
    const provider = yield* Provider.Service
    const svc = yield* ProviderAuth.Service
    const authStore = yield* Auth.Service

    let cached:
      | {
          readonly all: unknown
          readonly config: unknown
          readonly connected: unknown
          readonly credentials: string
          readonly etagPrefix: string
          readonly render: (scope: ProviderModelScope) => string
          readonly bodies: Map<ProviderModelScope, string>
        }
      | undefined
    let version = 0

    const listRaw = Effect.fn("ProviderHttpApi.list")(function* (ctx: {
      request: HttpServerRequest.HttpServerRequest
    }) {
      const config = yield* cfg.get()
      const all = yield* ModelsDev.Service.use((s) => s.get())
      const connected = yield* provider.list()
      const credentials = yield* authStore.all().pipe(Effect.orDie)
      const credentialIDs = Object.keys(credentials).sort().join(",")
      if (
        cached?.all !== all ||
        cached.config !== config ||
        cached.connected !== connected ||
        cached.credentials !== credentialIDs
      ) {
        const disabled = new Set(config.disabled_providers ?? [])
        const enabled = config.enabled_providers ? new Set(config.enabled_providers) : undefined
        const shared = Provider.fromModelsDev(all)
        const filtered: Record<string, Provider.Info> = {}
        for (const [key, value] of Object.entries(shared.catalog)) {
          if ((enabled ? enabled.has(key) : true) && !disabled.has(key)) filtered[key] = value
        }
        const providers: Record<string, Provider.Info> = { ...filtered, ...connected }
        const head = encodeListResult({
          all: [],
          default: {
            ...mapValues(filtered, (_, id) => (id in connected ? "" : shared.defaultModelID(id))),
            ...Provider.defaultModelIDs(connected),
          },
          connected: Object.keys(providers).filter((id) => id in connected || credentials[id]),
        })
        const usable = new Set(head.connected)
        const entries = Object.entries(providers)
        const render = (scope: ProviderModelScope) =>
          JSON.stringify({
            all: entries.map(([id, item]) => {
              if (id in connected) return encodeInfo(Provider.toRendererInfo(item))
              if (scope === "connected" && !usable.has(id)) return encodeWithoutModels(shared.database[id])
              return encodeShared(shared.database[id])
            }),
            default: head.default,
            connected: head.connected,
          })
        version += 1
        cached = {
          all,
          config,
          connected,
          credentials: credentialIDs,
          etagPrefix: `W/"${listEtagBoot}-${version}`,
          render,
          bodies: new Map(),
        }
      }
      const scope = providerModelScope(ctx.request.headers[PROVIDER_MODELS_HEADER])
      const etag = `${cached.etagPrefix}-${scope}"`
      const headers = { etag, vary: PROVIDER_MODELS_HEADER }
      if (matchesEtag(ctx.request.headers["if-none-match"], etag))
        return HttpServerResponse.empty({ status: 304, headers })
      const body = cached.bodies.get(scope) ?? cached.render(scope)
      cached.bodies.set(scope, body)
      return HttpServerResponse.text(body, { contentType: "application/json", headers })
    })

    const auth = Effect.fn("ProviderHttpApi.auth")(function* () {
      return yield* svc.methods()
    })

    const authorize = Effect.fn("ProviderHttpApi.authorize")(function* (ctx: {
      params: { providerID: ProviderV2.ID }
      payload: ProviderAuth.AuthorizeInput
    }) {
      return yield* mapProviderAuthError(
        svc.authorize({
          providerID: ctx.params.providerID,
          method: ctx.payload.method,
          inputs: ctx.payload.inputs,
        }),
      )
    })

    const authorizeRaw = Effect.fn("ProviderHttpApi.authorizeRaw")(function* (ctx: {
      params: { providerID: ProviderV2.ID }
      request: HttpServerRequest.HttpServerRequest
    }) {
      const body = yield* Effect.orDie(ctx.request.text)
      const payload = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ProviderAuth.AuthorizeInput))(body).pipe(
        Effect.mapError(() => new ProviderAuthApiError({ name: "BadRequest", data: {} })),
      )
      const result = yield* authorize({ params: ctx.params, payload })
      return HttpServerResponse.jsonUnsafe(result ?? null)
    })

    const callback = Effect.fn("ProviderHttpApi.callback")(function* (ctx: {
      params: { providerID: ProviderV2.ID }
      payload: ProviderAuth.CallbackInput
    }) {
      yield* mapProviderAuthError(
        svc.callback({
          providerID: ctx.params.providerID,
          method: ctx.payload.method,
          code: ctx.payload.code,
        }),
      )
      return true
    })

    return handlers
      .handleRaw("list", listRaw)
      .handle("auth", auth)
      .handleRaw("authorize", authorizeRaw)
      .handle("callback", callback)
  }),
)

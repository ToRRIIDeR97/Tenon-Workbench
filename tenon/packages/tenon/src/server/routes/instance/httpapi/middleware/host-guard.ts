import { Effect } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import { isAllowedRequestOrigin, type CorsOptions } from "@tenon/server/cors"
import { ServerNetworkGuard } from "@/server/network-guard"

const forbidden = (message: string) =>
  HttpServerResponse.jsonUnsafe({ name: "Forbidden", data: { message } }, { status: 403 })

export const hostGuard = (hostname: string | undefined, corsOptions?: CorsOptions) =>
  hostname
    ? HttpRouter.middleware(
        (effect) =>
          Effect.gen(function* () {
            const request = yield* HttpServerRequest.HttpServerRequest
            const host = request.headers.host
            if (!(ServerNetworkGuard.isLoopback(hostname) ? ServerNetworkGuard.isAllowedHost(host, hostname) : host))
              return forbidden("Host is not allowed")
            if (!isAllowedRequestOrigin(request.headers.origin, host, corsOptions))
              return forbidden("Origin is not allowed")
            return yield* effect
          }),
        { global: true },
      )
    : HttpRouter.middleware((effect) => effect, { global: true })

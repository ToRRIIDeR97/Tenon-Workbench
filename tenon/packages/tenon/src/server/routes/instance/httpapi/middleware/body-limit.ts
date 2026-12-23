import { ByteSize, Effect, Stream } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"

export const MAX_BODY_BYTES = 32 * 1024 * 1024

const MAX_DISCARDED_BYTES = 4 * MAX_BODY_BYTES
const DISCARD_TIMEOUT = "10 seconds"

const discardBody = (request: HttpServerRequest.HttpServerRequest) =>
  request.stream.pipe(
    Stream.runDrain,
    Effect.provideService(HttpServerRequest.MaxBodySize, ByteSize.bytes(MAX_DISCARDED_BYTES)),
    Effect.timeout(DISCARD_TIMEOUT),
    Effect.ignore,
  )

export const bodyLimitLayer = HttpRouter.middleware(
  (effect) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      const declared = Number(request.headers["content-length"])
      if (declared > MAX_BODY_BYTES) {
        if (declared <= MAX_DISCARDED_BYTES) yield* discardBody(request)
        return HttpServerResponse.empty({ status: 413 })
      }
      return yield* effect.pipe(Effect.provideService(HttpServerRequest.MaxBodySize, ByteSize.bytes(MAX_BODY_BYTES)))
    }),
  { global: true },
)

import { HarnessComputerProxy } from "@tenon/core/harness/computer-proxy"
import { HarnessComputerUse } from "@tenon/core/harness/computer-use"
import { Location } from "@tenon/core/location"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"
import { response } from "../location"

const state = Effect.fn("ComputerUse.state")(function* () {
  const location = yield* Location.Service
  return yield* Effect.promise(async () => ({
    ...(await HarnessComputerUse.status({ driver: HarnessComputerUse.findDriver(), platform: process.platform })),
    platform: process.platform,
    stopped: HarnessComputerProxy.shared.stoppedIn(location.directory),
  }))
})

export const ComputerUseHandler = HttpApiBuilder.group(Api, "server.computerUse", (handlers) =>
  handlers.handle("computerUse.get", () => response(state())),
)

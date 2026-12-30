import { Effect } from "effect"
import { effectCmd } from "../effect-cmd"
import { withNetworkOptions, resolveNetworkOptions } from "../network"
import { Flag } from "@tenon/core/flag/flag"
import { InstallationLocal } from "@tenon/core/installation/version"
import { randomBytes } from "node:crypto"
import { ServerNetworkGuard } from "../../server/network-guard"

const DEV_WEB_ORIGINS = ["http://localhost:3000", "http://127.0.0.1:3000"]

export const ServeCommand = effectCmd({
  command: "serve",
  builder: (yargs) => withNetworkOptions(yargs),
  describe: "starts a headless Tenon server",
  instance: false,
  handler: Effect.fn("Cli.serve")(function* (args) {
    const { Server } = yield* Effect.promise(() => import("../../server/server"))
    const opts = yield* resolveNetworkOptions(args)
    const generated =
      !Flag.TENON_SERVER_PASSWORD && ServerNetworkGuard.isLoopback(opts.hostname)
        ? randomBytes(24).toString("base64url")
        : undefined
    if (generated) process.env.TENON_SERVER_PASSWORD = Flag.TENON_SERVER_PASSWORD = generated
    const server = yield* Effect.promise(() =>
      Server.listen({ ...opts, cors: [...opts.cors, ...(InstallationLocal ? DEV_WEB_ORIGINS : [])] }),
    )
    if (generated) {
      console.log(`TENON_SERVER_PASSWORD is not set, so this run uses a generated one (user "opencode"): ${generated}`)
    }
    console.log(`Tenon server listening on http://${server.hostname}:${server.port}`)

    yield* Effect.never
  }),
})

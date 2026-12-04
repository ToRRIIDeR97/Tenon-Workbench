export * as ConfigLiveReload from "./live-reload"

import { watch } from "node:fs"
import path from "node:path"
import { ConfigNames } from "@tenon/core/config/names"
import { Global } from "@tenon/core/global"
import { Effect, Layer, Queue } from "effect"
import * as Stream from "effect/Stream"
import { Config } from "@/config/config"
import { InstanceStore } from "@/project/instance-store"
import { disposeAllInstancesAndEmitGlobalDisposed } from "@/server/global-lifecycle"

const WATCHED = new Set(["config.json", ...ConfigNames.files.flatMap((name) => [`${name}.json`, `${name}.jsonc`])])

export function watched(filename: string | null | undefined) {
  return !!filename && WATCHED.has(path.basename(filename))
}

export const refresh = Effect.fn("ConfigLiveReload.refresh")(function* () {
  const config = yield* Config.Service
  const before = fingerprint(yield* config.getGlobal())
  yield* config.invalidate()
  return fingerprint(yield* config.getGlobal()) !== before
})

function fingerprint(info: object) {
  return JSON.stringify({ ...info, $schema: undefined })
}

export const reload = Effect.fn("ConfigLiveReload.reload")(function* () {
  if (!(yield* refresh())) return false
  yield* Effect.logInfo("global config changed on disk, reloading")
  yield* disposeAllInstancesAndEmitGlobalDisposed({ swallowErrors: true })
  return true
})

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const config = yield* Config.Service
    const store = yield* InstanceStore.Service
    const changes = Stream.callback<void, unknown>((queue) =>
      Effect.acquireRelease(
        Effect.try(() =>
          watch(Global.Path.config, (_, filename) => {
            if (watched(filename)) Queue.offerUnsafe(queue, undefined)
          }),
        ),
        (watcher) => Effect.sync(() => watcher.close()),
      ),
    )
    yield* changes.pipe(
      Stream.debounce("300 millis"),
      Stream.runForEach(() =>
        reload().pipe(
          Effect.provideService(Config.Service, config),
          Effect.provideService(InstanceStore.Service, store),
          Effect.catchCause((cause) => Effect.logWarning("config reload failed", { cause })),
        ),
      ),
      Effect.catchCause((cause) => Effect.logWarning("config watcher stopped", { cause })),
      Effect.forkScoped,
    )
  }),
)

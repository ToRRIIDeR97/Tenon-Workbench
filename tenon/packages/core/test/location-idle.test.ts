import { describe, expect } from "bun:test"
import { Context, Effect } from "effect"
import * as TestClock from "effect/testing/TestClock"
import { Catalog } from "@tenon/core/catalog"
import { Config } from "@tenon/core/config"
import { AppNodeBuilder } from "@tenon/core/effect/app-node-builder"
import { LayerNode } from "@tenon/core/effect/layer-node"
import { FileSystem } from "@tenon/core/filesystem"
import { Watcher } from "@tenon/core/filesystem/watcher"
import { Location } from "@tenon/core/location"
import { LocationHold } from "@tenon/core/location-hold"
import { LocationServiceMap } from "@tenon/core/location-services"
import { Pty } from "@tenon/core/pty"
import { AbsolutePath } from "@tenon/core/schema"
import { Database } from "../src/database/database"
import { EventV2 } from "../src/event"
import { tmpdir } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([Database.node, EventV2.node, LocationServiceMap.node])))

const step = TestClock.adjust("16 minutes").pipe(Effect.andThen(Effect.promise(() => Bun.sleep(100))))
const elapse = step.pipe(Effect.andThen(step))

describe("LocationServiceMap idle eviction", () => {
  it.effect("drops an idle location but keeps one with a running terminal", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const locations = yield* LocationServiceMap.Service
          const ref = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const terminals = <A, E>(use: (pty: Pty.Interface) => Effect.Effect<A, E>) =>
            Effect.scoped(Pty.Service.use(use).pipe(Effect.provide(locations.get(ref))))

          const idle = yield* terminals(Effect.succeed)
          yield* elapse
          expect(yield* terminals(Effect.succeed)).not.toBe(idle)

          const created = yield* terminals((pty) => pty.create({ command: "/bin/cat" }))
          expect(LocationHold.held(dir.path)).toBe(true)
          const service = yield* terminals(Effect.succeed)
          yield* elapse
          expect(yield* terminals(Effect.succeed)).toBe(service)

          yield* terminals((pty) => pty.remove(created.id))
          expect(LocationHold.held(dir.path)).toBe(false)
          yield* elapse
          expect(yield* terminals(Effect.succeed)).not.toBe(service)

          yield* terminals((pty) => pty.create({ command: "/bin/cat" }))
          const running = yield* terminals(Effect.succeed)
          yield* locations.invalidate(ref)
          yield* Effect.promise(() => Bun.sleep(200))
          expect(LocationHold.held(dir.path)).toBe(false)
          expect(yield* terminals(Effect.succeed)).not.toBe(running)
          expect(yield* running.list()).toEqual([])
        }),
      ),
    ),
  )
})

describe("LocationServiceMap tiers", () => {
  it.live("serves files without booting agent services and shares terminals and watchers with them", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const locations = yield* LocationServiceMap.Service
          const ref = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const light = yield* Effect.context<never>().pipe(Effect.provide(locations.files(ref)))
          expect(Context.getOption(light, Catalog.Service)._tag).toBe("None")
          const full = yield* locations.contextEffect(ref)
          expect(Context.get(full, Pty.Service)).toBe(Context.getUnsafe(light, Pty.Service))
          expect(Context.get(full, Config.Service)).toBe(Context.getUnsafe(light, Config.Service))
          expect(Context.get(full, Watcher.Service)).toBe(Context.getUnsafe(light, Watcher.Service))
          expect(Context.get(full, FileSystem.Service)).toBe(Context.getUnsafe(light, FileSystem.Service))
        }),
      ),
    ),
  )
})

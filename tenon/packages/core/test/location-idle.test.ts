import { describe, expect } from "bun:test"
import { Effect } from "effect"
import * as TestClock from "effect/testing/TestClock"
import { AppNodeBuilder } from "@tenon/core/effect/app-node-builder"
import { LayerNode } from "@tenon/core/effect/layer-node"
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

const elapse = TestClock.adjust("16 minutes").pipe(Effect.andThen(Effect.promise(() => Bun.sleep(100))))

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

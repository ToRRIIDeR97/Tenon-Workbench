export * as EventArchive from "./archive"

import { SessionStatusEvent } from "@tenon/schema/session-status-event"
import { Context, Duration, Effect, Layer } from "effect"
import { Database } from "../database/database"
import { makeGlobalNode } from "../effect/app-node"
import { EventV2 } from "../event"
import { EventStore } from "./store"

export const QUIET = Duration.minutes(1)
export const FIRST_SWEEP_DELAY = Duration.seconds(30)
export const SWEEP_INTERVAL = Duration.minutes(2)
const BREATHER = Duration.millis(40)
const FIRST_SWEEP_BYTES = 4_000
const SWEEP_BYTES = 64_000

export interface Interface {
  readonly sweep: (input: { readonly minimumBytes: number }) => Effect.Effect<number>
}

export class Service extends Context.Service<Service, Interface>()("@tenon/EventArchive") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    const events = yield* EventV2.Service
    const touched = new Map<string, number>()
    const busy = new Set<string>()

    const unsubscribe = yield* events.listen((event) =>
      Effect.sync(() => {
        if (event.type === SessionStatusEvent.Status.type) {
          const status = event.data as { sessionID: string; status: { type: string } }
          if (status.status.type === "idle") busy.delete(status.sessionID)
          else busy.add(status.sessionID)
        }
        if (event.durable) touched.set(event.durable.aggregateID, Date.now())
      }),
    )
    yield* Effect.addFinalizer(() => unsubscribe)

    const measured = new Map<string, { seq: number; bytes: number }>()

    const measure = Effect.fnUntraced(function* () {
      const current = new Map((yield* EventStore.sequences(db)).map((item) => [item.aggregateID, item.seq]))
      for (const id of measured.keys()) if (!current.has(id)) measured.delete(id)
      for (const [id, seq] of current) {
        if (measured.get(id)?.seq === seq) continue
        measured.set(id, { seq, bytes: yield* EventStore.pendingBytes(db, id) })
      }
    })

    const quiet = (aggregateID: string) =>
      !busy.has(aggregateID) && Date.now() - (touched.get(aggregateID) ?? 0) >= Duration.toMillis(QUIET)

    const sweep = Effect.fn("EventArchive.sweep")(function* (input: { readonly minimumBytes: number }) {
      let packs = 0
      for (const [id, time] of touched)
        if (Date.now() - time >= Duration.toMillis(SWEEP_INTERVAL) * 2) touched.delete(id)
      yield* measure()
      for (const [aggregateID, item] of measured) {
        if (item.bytes < input.minimumBytes) continue
        while (quiet(aggregateID) && (yield* EventStore.packNext(db, aggregateID))) {
          packs++
          measured.delete(aggregateID)
          yield* Effect.sleep(BREATHER)
        }
      }
      return packs
    })

    const attempt = (minimumBytes: number) =>
      sweep({ minimumBytes }).pipe(
        Effect.catchDefect((defect) => Effect.logWarning("thread packing skipped", { cause: String(defect) })),
      )

    yield* Effect.sleep(FIRST_SWEEP_DELAY).pipe(
      Effect.andThen(attempt(FIRST_SWEEP_BYTES)),
      Effect.andThen(Effect.sleep(SWEEP_INTERVAL).pipe(Effect.andThen(attempt(SWEEP_BYTES)), Effect.forever)),
      Effect.forkScoped,
    )

    return Service.of({ sweep })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [Database.node, EventV2.node] })

export * as PlannerCalendarStore from "./calendar-store"

import { FSUtil } from "@tenon/core/fs-util"
import { Location } from "@tenon/core/location"
import { LocationMutation } from "@tenon/core/location-mutation"
import { Native } from "@tenon/core/native"
import { Effect, Schema } from "effect"
import { ulid } from "ulid"
import { BrainProject } from "../project/brain"
import { PlannerCalendar } from "./calendar"

export const CALENDAR_PATH = ".tenon/calendar-v1.json"

export class ConflictError extends Schema.TaggedError<ConflictError>()("PlannerCalendarStore.ConflictError", {
  reason: Schema.String,
}) {}

type StoreError = PlannerCalendar.InvalidError | ConflictError | LocationMutation.PathError | FSUtil.FileSystemError

function storeError(code: string): StoreError {
  const [kind = "", reason = "", detail] = code.split(":")
  if (kind === "invalid") return new PlannerCalendar.InvalidError({ reason })
  if (kind === "conflict") return new ConflictError({ reason })
  if (kind === "path")
    return new LocationMutation.PathError({
      path: CALENDAR_PATH,
      reason: reason as LocationMutation.PathError["reason"],
    })
  return new FSUtil.FileSystemError({ method: reason || "unknown", cause: detail })
}

const engineCall = <A>(call: (engine: Native.NativeEngine) => A) =>
  Effect.suspend(() => {
    const engine = Native.engine()
    try {
      return Effect.succeed(call(engine))
    } catch (error) {
      const code = Native.engineReason(error)
      return code ? Effect.fail(storeError(code)) : Effect.die(error)
    }
  })

const report = Effect.fnUntraced(function* (result: Native.NativeCalendarRead) {
  if (result.migrated) yield* Effect.logInfo("Moved the Second Brain calendar into .tenon")
  if (result.movedAside)
    yield* Effect.logWarning("Moved an undecodable Second Brain calendar aside", {
      path: CALENDAR_PATH,
      reason: result.movedAside,
    })
})

export const read = Effect.fn("PlannerCalendarStore.read")(function* () {
  const location = yield* Location.Service
  const result = yield* engineCall((engine) => engine.plannerCalendarRead(location.directory))
  yield* report(result)
  return JSON.parse(result.snapshot) as PlannerCalendar.Snapshot
})

export const save = Effect.fn("PlannerCalendarStore.save")(function* (input: PlannerCalendar.WriteInput) {
  const location = yield* Location.Service
  const result = yield* engineCall((engine) =>
    engine.plannerCalendarSave(
      location.directory,
      JSON.stringify(input.events),
      JSON.stringify(input.tasks),
      input.expectedRevision,
      ulid(),
    ),
  )
  yield* report(result)
  const snapshot = JSON.parse(result.snapshot) as PlannerCalendar.Snapshot
  yield* syncTimelines(snapshot, result.touched ?? undefined)
  return snapshot
})

export const syncTimelines = Effect.fn("PlannerCalendarStore.syncTimelines")(function* (
  snapshot: PlannerCalendar.Snapshot,
  touched: ReadonlyArray<string> | undefined,
) {
  yield* BrainProject.syncTouched(snapshot, touched && new Set(touched)).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Second Brain project timeline sync failed; project timelines may be stale", {
        error: error._tag,
      }),
    ),
  )
})

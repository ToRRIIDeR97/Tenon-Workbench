export * as PlannerCalendarStore from "./calendar-store"

import { FSUtil } from "@tenon/core/fs-util"
import { Location } from "@tenon/core/location"
import { LocationMutation } from "@tenon/core/location-mutation"
import { Native } from "@tenon/core/native"
import { Effect, Schema } from "effect"
import { ulid } from "ulid"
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

function timelineError(code: string) {
  const [kind = ""] = code.split(":")
  if (kind === "invalid") return { _tag: "BrainProject.InvalidError" }
  if (kind === "path") return { _tag: "LocationMutation.PathError" }
  return { _tag: "PlatformError" }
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

const report = Effect.fnUntraced(function* (result: { migrated: boolean; movedAside?: string | null }) {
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

export const search = Effect.fn("PlannerCalendarStore.search")(function* (query: string, limit: number) {
  const location = yield* Location.Service
  const result = yield* engineCall((engine) =>
    engine.plannerCalendarSearch(location.directory, query.trim().toLowerCase(), limit),
  )
  yield* report(result)
  return JSON.parse(result.result) as {
    events: { id: string; title: string; date: string; snippet: string }[]
    tasks: { id: string; title: string; snippet: string }[]
  }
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
  yield* syncTimelines(result.touched ?? undefined)
  return snapshot
})

export const syncTimelines = Effect.fn("PlannerCalendarStore.syncTimelines")(function* (
  touched: ReadonlyArray<string> | undefined,
) {
  if (touched !== undefined && touched.length === 0) return
  const location = yield* Location.Service
  yield* Effect.tryPromise({
    try: () => Native.engine().plannerTimelinesSync(location.directory, touched && [...touched]),
    catch: (error) => error,
  }).pipe(
    Effect.catch((error) => {
      const code = Native.engineReason(error)
      return code === undefined ? Effect.die(error) : Effect.fail(storeError(code))
    }),
    Effect.flatMap((json) =>
      Effect.gen(function* () {
        const synced = JSON.parse(json) as {
          migrated: boolean
          movedAside: string | null
          skipped: { path: string; error: string | null }[]
          failure: string | null
        }
        yield* report({ migrated: synced.migrated, movedAside: synced.movedAside ?? undefined })
        for (const card of synced.skipped) {
          if (card.error === null)
            yield* Effect.logWarning("Skipping Project card whose id does not match its path", { path: card.path })
          else yield* Effect.logWarning("Skipping unreadable Project card", { path: card.path, error: card.error })
        }
        if (synced.failure !== null) yield* Effect.fail(timelineError(synced.failure))
      }),
    ),
    Effect.catch((error) =>
      Effect.logWarning("Second Brain project timeline sync failed; project timelines may be stale", {
        error: error._tag,
      }),
    ),
  )
})

export * as PlannerCalendar from "./calendar"

import { Native } from "@tenon/core/native"
import { Schema } from "effect"
import { ulid } from "ulid"

export const Source = Schema.Literals(["local", "google"])
export type Source = typeof Source.Type

export const SyncState = Schema.Literals(["local", "pending", "synced", "offline", "stale", "conflict", "failed"])
export type SyncState = typeof SyncState.Type

export const Event = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  date: Schema.String,
  endDate: Schema.optional(Schema.String),
  start: Schema.optional(Schema.String),
  end: Schema.optional(Schema.String),
  details: Schema.optional(Schema.String),
  projectId: Schema.optional(Schema.String),
  accountId: Schema.optional(Schema.String),
  providerId: Schema.optional(Schema.String),
  calendarId: Schema.optional(Schema.String),
  etag: Schema.optional(Schema.String),
  timezone: Schema.optional(Schema.String),
  allDay: Schema.optional(Schema.Boolean),
  recurringSeriesId: Schema.optional(Schema.String),
  participantCount: Schema.optional(Schema.Number),
  outboxKind: Schema.optional(Schema.Literals(["create", "update", "delete"])),
  outboxKey: Schema.optional(Schema.String),
  source: Source,
  syncState: SyncState,
})
export type Event = typeof Event.Type

export const Task = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  notes: Schema.optional(Schema.String),
  projectId: Schema.optional(Schema.String),
  dueDate: Schema.optional(Schema.String),
  scheduledDate: Schema.optional(Schema.String),
  start: Schema.optional(Schema.String),
  end: Schema.optional(Schema.String),
  completedAt: Schema.optional(Schema.String),
  accountId: Schema.optional(Schema.String),
  providerId: Schema.optional(Schema.String),
  taskListId: Schema.optional(Schema.String),
  taskListTitle: Schema.optional(Schema.String),
  etag: Schema.optional(Schema.String),
  outboxKind: Schema.optional(Schema.Literals(["create", "update", "delete"])),
  outboxKey: Schema.optional(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  source: Source,
  syncState: SyncState,
})
export type Task = typeof Task.Type

export const Snapshot = Schema.Struct({
  version: Schema.Literal(2),
  revision: Schema.String,
  events: Schema.Array(Event),
  tasks: Schema.Array(Task),
})
export type Snapshot = typeof Snapshot.Type

export const WriteInput = Schema.Struct({
  expectedRevision: Schema.optional(Schema.String),
  events: Schema.Array(Event),
  tasks: Schema.Array(Task),
})
export type WriteInput = typeof WriteInput.Type

export class InvalidError extends Schema.TaggedError<InvalidError>()("PlannerCalendar.InvalidError", {
  reason: Schema.String,
}) {}

function run<T>(call: (engine: Native.NativeEngine) => T): T {
  const engine = Native.engine()
  try {
    return call(engine)
  } catch (error) {
    const reason = Native.engineReason(error)
    if (reason) throw new InvalidError({ reason })
    throw error
  }
}

export function realDate(value: string) {
  return Native.engine().plannerCalendarRealDate(value)
}

export function decode(source: string | undefined): Snapshot {
  return JSON.parse(run((engine) => engine.plannerCalendarDecode(source ?? ""))) as Snapshot
}

export function encode(events: ReadonlyArray<Event>, tasks: ReadonlyArray<Task> = []): Snapshot & { source: string } {
  const source = run((engine) => engine.plannerCalendarEncode(JSON.stringify(events), JSON.stringify(tasks), ulid()))
  return { ...(JSON.parse(source) as Snapshot), source }
}

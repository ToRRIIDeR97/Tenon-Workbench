export * as SessionTodo from "./todo"

import { asc, eq } from "drizzle-orm"
import { Context, Effect, Layer } from "effect"
import { SessionTodo } from "@tenon/schema/session-todo"
import { Database } from "../database/database"
import { makeLocationNode } from "../effect/app-node"
import { EventV2 } from "../event"
import { SessionSchema } from "./schema"
import { TodoTable } from "./sql"

export const Info = SessionTodo.Info
export type Info = typeof Info.Type
export const Event = SessionTodo.Event

const statuses = new Set(["pending", "in_progress", "completed", "cancelled"])

const planTools = new Set(["todowrite", "update_steps", "write_todos", "update_plan"])

const normalizeStatus = (raw: unknown): string => {
  if (typeof raw !== "string") return "pending"
  if (statuses.has(raw)) return raw
  const lower = raw.toLowerCase()
  if (lower === "done" || lower === "complete") return "completed"
  if (lower === "inprogress" || lower === "in-progress" || lower === "doing") return "in_progress"
  if (lower === "skipped" || lower === "failed" || lower === "canceled") return "cancelled"
  return "pending"
}

export const fromPlan = (input: unknown): Info[] | undefined => {
  if (typeof input !== "object" || input === null) return undefined
  const record = input as Record<string, unknown>
  const list = Array.isArray(record.todos)
    ? record.todos
    : Array.isArray(record.steps)
      ? record.steps
      : Array.isArray(record.plan)
        ? record.plan
        : undefined
  if (!list) return undefined
  return list.flatMap((todo: unknown) => {
    if (typeof todo !== "object" || todo === null) return []
    const item = todo as Record<string, unknown>
    const content =
      typeof item.content === "string" && item.content
        ? item.content
        : typeof item.title === "string" && item.title
          ? item.title
          : typeof item.description === "string" && item.description
            ? item.description
            : typeof item.step === "string" && item.step
              ? item.step
              : undefined
    if (!content) return []
    const status = normalizeStatus(item.status)
    const priority = typeof item.priority === "string" && item.priority ? item.priority : "medium"
    return [{ content, status, priority }]
  })
}

const isPlanTool = (raw: string) => {
  const name = raw
    .trim()
    .toLowerCase()
    .replace(/^run\s+/, "")
  return planTools.has(name) || planTools.has(name.split("__").at(-1) ?? name)
}

export const planFromToolCall = (name: string, input: unknown): Info[] | undefined => {
  if (isPlanTool(name)) return fromPlan(input)
  if (typeof input !== "object" || input === null || !("title" in input) || typeof input.title !== "string")
    return undefined
  if (!isPlanTool(input.title)) return undefined
  return fromPlan(input)
}

export interface Interface {
  readonly update: (input: {
    readonly sessionID: SessionSchema.ID
    readonly todos: ReadonlyArray<Info>
  }) => Effect.Effect<void>
  readonly get: (sessionID: SessionSchema.ID) => Effect.Effect<ReadonlyArray<Info>>
}

export class Service extends Context.Service<Service, Interface>()("@tenon/v2/SessionTodo") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    const events = yield* EventV2.Service

    const update = Effect.fn("SessionTodo.update")(function* (input: {
      readonly sessionID: SessionSchema.ID
      readonly todos: ReadonlyArray<Info>
    }) {
      yield* db
        .transaction((tx) =>
          Effect.gen(function* () {
            yield* tx.delete(TodoTable).where(eq(TodoTable.session_id, input.sessionID)).run()
            if (input.todos.length === 0) return
            yield* tx
              .insert(TodoTable)
              .values(
                input.todos.map((todo, position) => ({
                  session_id: input.sessionID,
                  content: todo.content,
                  status: todo.status,
                  priority: todo.priority,
                  position,
                })),
              )
              .run()
          }),
        )
        .pipe(Effect.orDie)
      yield* events.publish(Event.Updated, input)
    })

    const get = Effect.fn("SessionTodo.get")(function* (sessionID: SessionSchema.ID) {
      const rows = yield* db
        .select()
        .from(TodoTable)
        .where(eq(TodoTable.session_id, sessionID))
        .orderBy(asc(TodoTable.position))
        .all()
        .pipe(Effect.orDie)
      return rows.map((row) => ({
        content: row.content,
        status: row.status,
        priority: row.priority,
      }))
    })

    return Service.of({ update, get })
  }),
)

export const node = makeLocationNode({ service: Service, layer, deps: [EventV2.node, Database.node] })

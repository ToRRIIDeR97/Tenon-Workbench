export * as KnowledgeSearch from "./search"

import { Schema } from "effect"
import { KnowledgeVault } from "./vault"

export const DEFAULT_LIMIT = 8
export const MAX_LIMIT = 50

export const TaskHit = Schema.Struct({ id: Schema.String, title: Schema.String, snippet: Schema.String })
export const EventHit = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  date: Schema.String,
  snippet: Schema.String,
})
export const ThreadHit = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  directory: Schema.String,
  snippet: Schema.String,
  updated: Schema.Number,
})
export const Result = Schema.Struct({
  pages: Schema.Array(KnowledgeVault.PageSearchHit),
  tasks: Schema.Array(TaskHit),
  events: Schema.Array(EventHit),
  threads: Schema.Array(ThreadHit),
})
export type Result = typeof Result.Type

export const empty: Result = { pages: [], tasks: [], events: [], threads: [] }

export function validQuery(query: string) {
  return query.trim().length >= 2
}

export function limitOf(value: string | undefined) {
  const number = Number(value)
  return Number.isInteger(number) && number > 0 ? Math.min(number, MAX_LIMIT) : DEFAULT_LIMIT
}

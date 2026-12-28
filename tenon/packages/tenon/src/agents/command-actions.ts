export * as CommandActions from "./command-actions"

import { Schema } from "effect"

export const Action = Schema.Struct({
  id: Schema.String,
  at: Schema.Number,
  kind: Schema.Literals(["message", "stop", "start", "answer", "permission"]),
  sessionID: Schema.String,
  title: Schema.String,
  project: Schema.optional(Schema.String),
  text: Schema.optional(Schema.String),
  question: Schema.optional(Schema.String),
  reason: Schema.optional(Schema.String),
  reply: Schema.optional(Schema.Literals(["once", "always", "reject"])),
  by: Schema.String,
})
export type Action = typeof Action.Type

export const LIMIT = 200
export const TEXT_LIMIT = 500

export function append(log: ReadonlyArray<Action>, action: Action): Action[] {
  const short = (key: "text" | "question" | "reason") => {
    const value = action[key]
    return value === undefined ? {} : { [key]: value.slice(0, TEXT_LIMIT) }
  }
  return [{ ...action, ...short("text"), ...short("question"), ...short("reason") }, ...log].slice(0, LIMIT)
}

export function since(log: ReadonlyArray<Action>, from: number): Action[] {
  return log.filter((action) => action.at >= from)
}

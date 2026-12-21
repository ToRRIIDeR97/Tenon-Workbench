export * as TokenUsage from "./token-usage"

import { Database } from "@tenon/core/database/database"
import { Global } from "@tenon/core/global"
import { Native } from "@tenon/core/native"
import { HarnessSubagentTrace } from "@tenon/core/harness/subagent-trace"
import { sql } from "drizzle-orm"
import { Cause, Effect, Schema } from "effect"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"

export const BUILT_IN = "opencode"
export const THREAD_LIMIT = 12
export const SUBAGENT_LIMIT = 12
export const TRACE_TIMEOUT = "20 seconds"
export const TRACE_RETRY_MS = 10 * 60 * 1000

export const Tokens = Schema.Struct({
  input: Schema.Number,
  output: Schema.Number,
  reasoning: Schema.Number,
  cacheRead: Schema.Number,
  cacheWrite: Schema.Number,
})
export type Tokens = typeof Tokens.Type

export const Day = Schema.Struct({ day: Schema.String, fresh: Schema.Number, cached: Schema.Number })

export const HarnessTotal = Schema.Struct({
  harness: Schema.String,
  models: Schema.Array(Schema.String),
  total: Schema.Number,
  subagents: Schema.Number,
  unreported: Schema.Number,
  cost: Schema.Number,
})

export const Subagent = Schema.Struct({
  name: Schema.String,
  description: Schema.optional(Schema.String),
  total: Schema.optional(Schema.Number),
  source: Schema.Literals(["harness", "opencode-session", "claude-transcript", "thread"]),
  sessionID: Schema.optional(Schema.String),
})
export type Subagent = typeof Subagent.Type

export const Thread = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  directory: Schema.String,
  harness: Schema.String,
  model: Schema.optional(Schema.String),
  total: Schema.Number,
  main: Schema.Number,
  cost: Schema.Number,
  at: Schema.Number,
  subagents: Schema.Array(Subagent),
  subagentCount: Schema.Number,
  unreported: Schema.Number,
})
export type Thread = typeof Thread.Type

export const Option = Schema.Struct({ harness: Schema.String, models: Schema.Array(Schema.String) })

export const SORTS = ["tokens", "cost", "recent"] as const
export const Sort = Schema.Literals(SORTS)
export type Sort = typeof Sort.Type

export const Summary = Schema.Struct({
  since: Schema.Number,
  totals: Tokens,
  cost: Schema.Number,
  threads: Schema.Number,
  days: Schema.Array(Day),
  harnesses: Schema.Array(HarnessTotal),
  heaviest: Schema.Array(Thread),
  available: Schema.Array(Option),
})
export type Summary = typeof Summary.Type

export type Filter = { harness?: string; model?: string }

export type TracedSource = "opencode-session" | "claude-transcript"

export type SubagentCall = {
  name?: string
  description?: string
  usage?: Tokens
  source?: TracedSource
  output?: string
}

export type Trace = (refs: ReadonlyArray<HarnessSubagentTrace.Ref>) => Effect.Effect<ReadonlyMap<string, unknown>>

export type Row = {
  session: string
  at: number
  harness: string
  model?: string
  tokens?: Tokens
  cost: number
  subagents: ReadonlyArray<SubagentCall>
}

export type SessionRow = { id: string; title: string; directory: string; parent?: string }

export const sum = (tokens: Tokens) =>
  tokens.input + tokens.output + tokens.reasoning + tokens.cacheRead + tokens.cacheWrite

const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0)

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const parse = (value: unknown): unknown => {
  if (typeof value !== "string") return value
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}

export function messageTokens(value: unknown): Tokens | undefined {
  const tokens = parse(value)
  if (!record(tokens)) return undefined
  const cache = record(tokens.cache) ? tokens.cache : {}
  return {
    input: count(tokens.input),
    output: count(tokens.output),
    reasoning: count(tokens.reasoning),
    cacheRead: count(cache.read),
    cacheWrite: count(cache.write),
  }
}

export function subagentTokens(value: unknown): Tokens | undefined {
  const usage = parse(value)
  if (!record(usage)) return undefined
  const tokens = {
    input: count(usage.inputTokens),
    output: count(usage.outputTokens),
    reasoning: count(usage.thoughtTokens),
    cacheRead: count(usage.cachedReadTokens),
    cacheWrite: count(usage.cachedWriteTokens),
  }
  return sum(tokens) > 0 ? tokens : undefined
}

export function subagentCalls(value: unknown): SubagentCall[] {
  const list = parse(value)
  if (!Array.isArray(list)) return []
  return list.filter(record).map((call) => ({
    ...(typeof call.name === "string" && call.name ? { name: call.name } : {}),
    ...(typeof call.description === "string" && call.description ? { description: call.description } : {}),
    ...(subagentTokens(call.usage) ? { usage: subagentTokens(call.usage) } : {}),
    ...(typeof call.output === "string" && call.output && !subagentTokens(call.usage) ? { output: call.output } : {}),
  }))
}

export function dayOf(at: number, offsetMinutes: number) {
  return new Date(at - offsetMinutes * 60_000).toISOString().slice(0, 10)
}

export function availableOptions(rows: ReadonlyArray<Row>) {
  const found = new Map<string, Set<string>>()
  rows.forEach((row) => {
    const models = found.get(row.harness) ?? found.set(row.harness, new Set()).get(row.harness)!
    if (row.model) models.add(row.model)
  })
  return [...found]
    .map(([harness, models]) => ({ harness, models: [...models].sort() }))
    .sort((a, b) => a.harness.localeCompare(b.harness))
}

export function filterRows(rows: ReadonlyArray<Row>, filter: Filter) {
  return rows.filter(
    (row) => (!filter.harness || row.harness === filter.harness) && (!filter.model || row.model === filter.model),
  )
}

export function summarize(input: {
  rows: ReadonlyArray<Row>
  sessions: ReadonlyArray<SessionRow>
  since: number
  offsetMinutes: number
  limit?: number
  sort?: Sort
  available?: ReadonlyArray<typeof Option.Type>
}): Summary {
  return JSON.parse(Native.engine().usageSummarize(JSON.stringify(input)))
}

type UsageEntryRow = {
  source: string
  session: string
  at: number
  harness: string | null
  model: string | null
  hasTokens: number
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
  cost: number | null
  subagents: string | null
}

type MatchedSessionRow = {
  id: string
  title: string
  directory: string
  parent: string | null
}

export const read = Effect.fn("TokenUsage.read")(function* (input: {
  since: number
  until?: number
  filter?: Filter
  sort?: Sort
  offsetMinutes: number
  trace?: Trace
  cacheFile?: string
}) {
  const { db } = yield* Database.Service
  const entries =
    input.until === undefined
      ? yield* db.all<UsageEntryRow>(sql`
          SELECT
            source,
            session_id AS session,
            time_created AS at,
            harness,
            model,
            has_tokens AS hasTokens,
            tokens_input AS input,
            tokens_output AS output,
            tokens_reasoning AS reasoning,
            tokens_cache_read AS cacheRead,
            tokens_cache_write AS cacheWrite,
            cost,
            subagents
          FROM token_usage_entry
          WHERE time_created >= ${input.since}
        `)
      : yield* db.all<UsageEntryRow>(sql`
          SELECT
            source,
            session_id AS session,
            time_created AS at,
            harness,
            model,
            has_tokens AS hasTokens,
            tokens_input AS input,
            tokens_output AS output,
            tokens_reasoning AS reasoning,
            tokens_cache_read AS cacheRead,
            tokens_cache_write AS cacheWrite,
            cost,
            subagents
          FROM token_usage_entry
          WHERE time_created >= ${input.since} AND time_created < ${input.until}
        `)

  const all: Row[] = entries.map((row) => ({
    session: row.session,
    at: row.at,
    harness: row.source === "v2" ? row.harness || BUILT_IN : BUILT_IN,
    ...(row.model ? { model: row.model } : {}),
    ...(row.hasTokens
      ? {
          tokens: {
            input: count(row.input),
            output: count(row.output),
            reasoning: count(row.reasoning),
            cacheRead: count(row.cacheRead),
            cacheWrite: count(row.cacheWrite),
          },
        }
      : {}),
    cost: count(row.cost),
    subagents: row.source === "v2" && row.subagents ? subagentCalls(row.subagents) : [],
  }))

  const sessionIds = [...new Set(all.map((row) => row.session))]
  const sessions =
    sessionIds.length === 0
      ? ([] as MatchedSessionRow[])
      : yield* db.all<MatchedSessionRow>(sql`
          WITH RECURSIVE needed(id) AS (
            SELECT value FROM json_each(${JSON.stringify(sessionIds)})
            UNION
            SELECT s.parent_id
            FROM session s
            INNER JOIN needed n ON s.id = n.id
            WHERE s.parent_id IS NOT NULL
          )
          SELECT
            s.id AS id,
            s.title AS title,
            s.directory AS directory,
            s.parent_id AS parent
          FROM session s
          WHERE s.id IN (SELECT id FROM needed)
        `)
  const rows = filterRows(all, input.filter ?? {})
  const directories = new Map(sessions.map((session) => [session.id, session.directory]))
  const traced = input.trace
    ? yield* traceUnreported({
        rows,
        directories,
        trace: input.trace,
        cacheFile: input.cacheFile ?? path.join(Global.make().data, CACHE_FILE),
      })
    : rows
  return summarize({
    rows: traced,
    sessions: sessions.map((session) => ({
      id: session.id,
      title: session.title,
      directory: session.directory,
      ...(session.parent ? { parent: session.parent } : {}),
    })),
    since: input.since,
    offsetMinutes: input.offsetMinutes,
    sort: input.sort,
    available: availableOptions(all),
  })
})

export const CACHE_FILE = "subagent-usage.json"

const misses = new Map<string, number>()

const tracedSource = (kind: HarnessSubagentTrace.Kind): TracedSource =>
  kind === "opencode-session" ? "opencode-session" : "claude-transcript"

export const traceUnreported = Effect.fnUntraced(function* (input: {
  rows: ReadonlyArray<Row>
  directories: ReadonlyMap<string, string>
  trace: Trace
  cacheFile: string
  claudeConfigDir?: string
  now?: number
}) {
  const now = input.now ?? Date.now()
  const refFor = (row: Row, call: SubagentCall) =>
    call.usage || !call.output
      ? undefined
      : HarnessSubagentTrace.ref(row.harness, call.output, input.directories.get(row.session) ?? "")
  const refs = new Map(
    input.rows.flatMap((row) =>
      row.subagents.flatMap((call) => {
        const found = refFor(row, call)
        return found ? [[HarnessSubagentTrace.key(found), found] as const] : []
      }),
    ),
  )
  if (refs.size === 0) return input.rows
  const cached = yield* Effect.promise(() => readCache(input.cacheFile))
  const missing = [...refs].filter(
    ([key, item]) => !cached[key] && item.directory && now - (misses.get(key) ?? -Infinity) > TRACE_RETRY_MS,
  )
  const groups = [
    { kind: "claude-agent" as const, read: claudeTrace(input.claudeConfigDir) },
    { kind: "opencode-session" as const, read: input.trace },
  ]
  const results = yield* Effect.forEach(
    groups,
    (group) => {
      const items = missing.filter(([, item]) => item.kind === group.kind).map(([, item]) => item)
      if (items.length === 0) return Effect.succeed({ items, found: new Map<string, unknown>() })
      return group.read(items).pipe(
        Effect.map((found): ReadonlyMap<string, unknown> | undefined => found),
        Effect.timeoutOrElse({
          duration: TRACE_TIMEOUT,
          orElse: () =>
            Effect.logWarning("Subagent usage trace timed out", { kind: group.kind, count: items.length }).pipe(
              Effect.as(undefined),
            ),
        }),
        Effect.catchCause((cause) =>
          Effect.logWarning("Subagent usage trace failed", {
            kind: group.kind,
            cause: Cause.pretty(cause).split("\n")[0],
          }).pipe(Effect.as(undefined)),
        ),
        Effect.map((found) => ({ items, found })),
      )
    },
    { concurrency: "unbounded" },
  )
  const fresh = Object.fromEntries(
    results.flatMap((result) =>
      result.items.flatMap((item) => {
        const key = HarnessSubagentTrace.key(item)
        const tokens = subagentTokens(result.found?.get(key))
        if (tokens) return [[key, tokens] as const]
        if (result.found) misses.set(key, now)
        return []
      }),
    ),
  )
  if (Object.keys(fresh).length > 0) yield* Effect.promise(() => writeCache(input.cacheFile, { ...cached, ...fresh }))
  const known: Record<string, Tokens> = { ...cached, ...fresh }
  return input.rows.map((row) => ({
    ...row,
    subagents: row.subagents.map((call) => {
      const item = refFor(row, call)
      const tokens = item ? known[HarnessSubagentTrace.key(item)] : undefined
      if (!item || !tokens) return call
      return { ...call, usage: tokens, source: tracedSource(item.kind) }
    }),
  }))
})

const claudeTrace =
  (configDir = HarnessSubagentTrace.claudeConfigDir(process.env)): Trace =>
  (refs) =>
    Effect.forEach(
      refs,
      (item) =>
        HarnessSubagentTrace.claudeAgentUsage({ configDir, directory: item.directory, agentId: item.id }).pipe(
          Effect.map((usage) => [HarnessSubagentTrace.key(item), usage] as const),
        ),
      { concurrency: 6 },
    ).pipe(Effect.map((found) => new Map(found)))

async function readCache(file: string): Promise<Record<string, Tokens>> {
  const parsed = parse(await readFile(file, "utf8").catch(() => ""))
  if (!record(parsed)) return {}
  return Object.fromEntries(
    Object.entries(parsed).flatMap(([key, value]) => {
      const tokens = record(value) ? toTokens(value) : undefined
      return tokens ? [[key, tokens] as const] : []
    }),
  )
}

function toTokens(value: Record<string, unknown>): Tokens | undefined {
  const tokens = {
    input: count(value.input),
    output: count(value.output),
    reasoning: count(value.reasoning),
    cacheRead: count(value.cacheRead),
    cacheWrite: count(value.cacheWrite),
  }
  return sum(tokens) > 0 ? tokens : undefined
}

async function writeCache(file: string, value: Record<string, Tokens>) {
  await mkdir(path.dirname(file), { recursive: true }).catch(() => undefined)
  await writeFile(file, JSON.stringify(value), "utf8").catch(() => undefined)
}

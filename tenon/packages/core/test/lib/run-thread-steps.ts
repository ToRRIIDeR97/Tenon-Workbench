import { Cause, Effect, Exit, Schema } from "effect"
import { sql } from "drizzle-orm"
import { Durable } from "@tenon/schema/durable-event-manifest"
import { Database } from "@tenon/core/database/database"
import { AppNodeBuilder } from "@tenon/core/effect/app-node-builder"
import { LayerNode } from "@tenon/core/effect/layer-node"
import { EventV2 } from "@tenon/core/event"
import { SessionHistory } from "@tenon/core/session/history"
import { SessionInput } from "@tenon/core/session/input"
import { SessionMessage } from "@tenon/core/session/message"
import { SessionAlreadyProjected, SessionProjector } from "@tenon/core/session/projector"
import { Prompt } from "@tenon/core/session/prompt"
import { SessionSchema } from "@tenon/core/session/schema"
import { generator, scripted, type Json, type Step, type StoredEvent } from "./generate-thread-steps"

export type ThreadCase = { steps: Step[]; results: Json[]; tables: Record<string, string> }
export type Setup = { schema: string[]; dumps: Record<string, string> }

const tables = [
  "project",
  "workspace",
  "event_sequence",
  "event",
  "session",
  "message",
  "part",
  "session_message",
  "session_input",
  "session_context_epoch",
]
const dumped = tables.slice(1, -1)
const seeds = [
  `INSERT INTO project (id, worktree, sandboxes, time_created, time_updated) VALUES ('project', '/work', '[]', 1, 1)`,
  `INSERT INTO workspace (id, type, project_id, time_used) VALUES ('wrk_one', 'local', 'project', 1)`,
]

const encodeMessage = Schema.encodeSync(SessionMessage.Message)
const encodePrompt = Schema.encodeSync(Prompt)
const latest = new Map([...Durable.values()].map((definition) => [definition.type as string, definition]))

function reason(cause: Cause.Cause<unknown>): string {
  const error = Cause.squash(cause)
  if (error instanceof EventV2.InvalidDurableEventError) return `event ${error.type}: ${error.message}`
  if (error instanceof SessionInput.LifecycleConflict) return `conflict ${error.id}`
  if (error instanceof SessionAlreadyProjected) return "exists"
  return "failed"
}

const program = Effect.gen(function* () {
  const { db } = yield* Database.Service
  const events = yield* EventV2.Service

  const stored = (aggregateID: string, after = -1) =>
    db
      .all<{
        id: string
        type: string
        seq: number
        data: string
      }>(sql`SELECT id, type, seq, data FROM event WHERE aggregate_id = ${aggregateID} AND seq > ${after} ORDER BY seq`)
      .pipe(
        Effect.map((rows) =>
          rows.map((row): StoredEvent => ({ ...row, aggregateID, data: JSON.parse(row.data) as Json })),
        ),
      )

  const perform = Effect.fnUntraced(function* (step: Step) {
    const sessionID = step.sessionID as SessionSchema.ID
    const id = step.id as SessionMessage.ID
    const input = { sessionID, id }
    switch (step.op) {
      case "publish": {
        const definition = latest.get(step.type as string)!
        const event = yield* events.publish(
          definition,
          Schema.decodeUnknownSync(definition.data as unknown as Schema.Codec<never>)(step.data),
          {
            id: step.id as EventV2.ID,
            ...(step.metadata ? { metadata: step.metadata as Record<string, unknown> } : {}),
          },
        )
        return event.durable?.seq ?? null
      }
      case "replay":
        yield* events.replayAll(step.events as EventV2.SerializedEvent[], {
          ownerID: step.ownerID as string | undefined,
          strictOwner: step.strictOwner as boolean | undefined,
        })
        return null
      case "admit": {
        const admitted = yield* SessionInput.admit(db, events, {
          ...input,
          prompt: Schema.decodeUnknownSync(Prompt)(step.prompt),
          delivery: step.delivery as SessionInput.Delivery,
        })
        return describe(admitted)
      }
      case "promoteSteers":
        return yield* SessionInput.promoteSteers(db, events, sessionID, step.cutoff as number)
      case "promoteNextQueued":
        return yield* SessionInput.promoteNextQueued(db, events, sessionID)
      case "withdraw":
        return yield* SessionInput.withdraw(db, events, input)
      case "steer":
        return yield* SessionInput.steer(db, events, input)
      case "state":
        return yield* SessionInput.pendingState(db, sessionID, id)
      case "pending":
        return {
          steers: (yield* SessionInput.listPendingSteers(db, sessionID)).map(describe),
          queued: (yield* SessionInput.listQueued(db, sessionID)).map(describe),
          has: [
            yield* SessionInput.hasPending(db, sessionID, "steer"),
            yield* SessionInput.hasPending(db, sessionID, "queue"),
          ],
          threads: (yield* SessionInput.queuedSessions(db)).toSorted(),
        }
      case "context": {
        const messages =
          step.baseline === undefined
            ? yield* SessionHistory.load(db, sessionID)
            : yield* SessionHistory.loadForRunner(db, sessionID, step.baseline as number)
        return messages.map((message) => JSON.stringify(encodeMessage(message)))
      }
      case "read":
        return (yield* stored(sessionID, step.after as number)).map((event) => [
          event.id.startsWith("evt_case") ? event.id : "evt",
          event.type,
          event.seq,
          JSON.stringify(event.data),
        ])
      case "claim":
        yield* events.claim(sessionID, step.ownerID as string)
        return null
      default:
        yield* events.remove(sessionID)
        return null
    }
  })

  const statements = yield* db.all<{ name: string; sql: string | null }>(
    sql.raw(
      `SELECT name, sql FROM sqlite_master WHERE type IN ('table', 'index') AND tbl_name IN (${tables.map((name) => `'${name}'`).join(", ")}) ORDER BY type DESC, rowid`,
    ),
  )
  const dumps: Record<string, string> = {}
  for (const table of dumped) {
    const columns = yield* db.all<{ name: string; pk: number }>(sql.raw(`PRAGMA table_info(${table})`))
    const cells = columns.map(({ name }) =>
      table === "event" && name === "id"
        ? `CASE WHEN id LIKE 'evt_case%' THEN quote(id) ELSE '*' END`
        : `CASE typeof("${name}") WHEN 'real' THEN 'real ' || printf('%!.15g', "${name}") ELSE quote("${name}") END`,
    )
    const order = table === "event" ? "aggregate_id, seq" : columns.find((column) => column.pk === 1)!.name
    dumps[table] = `SELECT ${cells.join(" || '|' || ")} AS line FROM "${table}" ORDER BY ${order}`
  }
  const setup: Setup = {
    schema: [...statements.flatMap((statement) => (statement.sql ? [statement.sql] : [])), ...seeds],
    dumps,
  }

  const runCase = Effect.fnUntraced(function* (seed: number | undefined, length: number) {
    for (const table of ["event_sequence", "event", "workspace", "project"])
      yield* db.run(sql.raw(`DELETE FROM ${table}`))
    for (const statement of seeds) yield* db.run(sql.raw(statement))
    const generate = generator(seed ?? 0)
    const script = seed === undefined ? scripted() : []
    const steps: Step[] = []
    const results: Json[] = []
    const known = new Map<string, StoredEvent[]>()
    const realNow = Date.now
    for (let index = 0; index < (seed === undefined ? script.length : length); index++) {
      for (const thread of generate.threads) known.set(thread, yield* stored(thread))
      const step =
        script[index] ??
        (index < generate.threads.length
          ? generate.start(generate.threads[index]!)
          : generate.step((aggregateID) => known.get(aggregateID) ?? []))
      steps.push(JSON.parse(JSON.stringify(step)) as Step)
      Date.now = () => step.now
      const exit = yield* Effect.exit(Effect.suspend(() => perform(step)))
      Date.now = realNow
      results.push(Exit.isSuccess(exit) ? { ok: exit.value as Json } : { error: reason(exit.cause) })
    }
    const contents: Record<string, string> = {}
    for (const [table, statement] of Object.entries(dumps)) {
      const rows = yield* db.all<{ line: string }>(sql.raw(statement))
      contents[table] = rows.map((row) => row.line).join("\n")
    }
    return { steps, results, tables: contents } satisfies ThreadCase
  })

  return { setup, runCase }
})

function describe(input: SessionInput.Admitted): Json {
  return [
    input.id,
    input.sessionID,
    JSON.stringify(encodePrompt(input.prompt)),
    input.delivery,
    input.admittedSeq,
    input.promotedSeq ?? null,
    input.timeCreated.epochMilliseconds,
  ]
}

export async function threadCases(seed: number, count: number, length: number, write: (line: string) => void) {
  const layer = AppNodeBuilder.build(LayerNode.group([Database.node, EventV2.node, SessionProjector.node]))
  await Effect.gen(function* () {
    const { setup, runCase } = yield* program
    write(JSON.stringify(setup))
    write(JSON.stringify(yield* runCase(undefined, 0)))
    for (let index = 0; index < count; index++) write(JSON.stringify(yield* runCase(seed + index, length)))
  }).pipe(Effect.scoped, Effect.provide(layer), Effect.runPromise)
}

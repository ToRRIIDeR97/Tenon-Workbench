import { describe, expect } from "bun:test"
import { DateTime, Effect, Layer, Schema } from "effect"
import { asc, eq, sql } from "drizzle-orm"
import { Database } from "@tenon/core/database/database"
import { LayerNode } from "@tenon/core/effect/layer-node"
import { AppNodeBuilder } from "@tenon/core/effect/app-node-builder"
import { EventV2 } from "@tenon/core/event"
import { EventTable } from "@tenon/core/event/sql"
import { ModelV2 } from "@tenon/core/model"
import { Project } from "@tenon/core/project"
import { ProjectTable } from "@tenon/core/project/sql"
import { ProviderV2 } from "@tenon/core/provider"
import { AbsolutePath } from "@tenon/core/schema"
import { SessionV2 } from "@tenon/core/session"
import { SessionEvent } from "@tenon/core/session/event"
import { SessionMessage } from "@tenon/core/session/message"
import { Prompt } from "@tenon/core/session/prompt"
import { SessionMessageUpdater } from "@tenon/core/session/message-updater"
import { SessionProjector } from "@tenon/core/session/projector"
import { SessionExecution } from "@tenon/core/session/execution"
import { SessionInput } from "@tenon/core/session/input"
import { SessionInputTable, SessionMessageTable, SessionTable } from "@tenon/core/session/sql"
import { testEffect } from "./lib/effect"
import { Snapshot } from "@tenon/core/snapshot"
import { Location } from "@tenon/core/location"
import { SessionRevert } from "@tenon/core/session/revert"
import { RelativePath } from "@tenon/core/schema"
import { SessionV1 } from "@tenon/core/v1/session"
import { HarnessRuntime } from "@tenon/core/harness"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([Database.node, EventV2.node, SessionProjector.node])))
const sessionsLayer = AppNodeBuilder.build(SessionV2.node, [[SessionExecution.node, SessionExecution.noopLayer]])
const sessionID = SessionV2.ID.make("ses_projector_test")
const created = DateTime.makeUnsafe(0)
const model = { id: ModelV2.ID.make("model"), providerID: ProviderV2.ID.make("provider") }
const encodeMessage = Schema.encodeSync(SessionMessage.Message)

const assistantRow = (
  id: SessionMessage.ID,
  seq: number,
  time: { created: DateTime.Utc; completed?: DateTime.Utc } = { created },
) => {
  const {
    id: _,
    type,
    ...data
  } = encodeMessage(SessionMessage.Assistant.make({ id, type: "assistant", agent: "build", model, content: [], time }))
  return { id, session_id: sessionID, type, seq, time_created: DateTime.toEpochMillis(time.created), data }
}

const seedSession = Effect.gen(function* () {
  const { db } = yield* Database.Service
  yield* db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
    .run()
    .pipe(Effect.orDie)
  yield* db
    .insert(SessionTable)
    .values({
      id: sessionID,
      project_id: Project.ID.global,
      slug: "test",
      directory: "/project",
      title: "test",
      version: "test",
    })
    .run()
    .pipe(Effect.orDie)
})

const stepFinish = (id: string, messageID: string, cost: number) =>
  SessionV1.StepFinishPart.make({
    id: SessionV1.PartID.make(id),
    sessionID,
    messageID: SessionV1.MessageID.make(messageID),
    type: "step-finish",
    reason: "stop",
    cost,
    tokens: { input: cost * 10, output: cost, reasoning: 0, cache: { read: 0, write: 0 } },
  })

describe("SessionProjector", () => {
  it.effect("keeps projected usage when a stale session snapshot is updated", () =>
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      const events = yield* EventV2.Service
      yield* seedSession
      yield* db
        .run(
          sql`INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES ('msg_usage', ${sessionID}, 1, 1, '{}')`,
        )
        .pipe(Effect.orDie)

      yield* events.publish(SessionV1.Event.PartUpdated, {
        sessionID,
        part: stepFinish("prt_usage", "msg_usage", 2),
        time: 1,
      })
      yield* events.publish(SessionV1.Event.Updated, {
        sessionID,
        info: SessionV1.SessionInfo.make({
          id: sessionID,
          slug: "test",
          version: "test",
          projectID: Project.ID.global,
          directory: "/project",
          title: "renamed",
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: 0, updated: 2 },
        }),
      })
      const usage = () =>
        db
          .select({ title: SessionTable.title, cost: SessionTable.cost, input: SessionTable.tokens_input })
          .from(SessionTable)
          .get()
          .pipe(Effect.orDie)
      expect(yield* usage()).toEqual({ title: "renamed", cost: 2, input: 20 })

      yield* events.publish(SessionV1.Event.PartUpdated, {
        sessionID,
        part: stepFinish("prt_usage", "msg_usage", 3),
        time: 3,
      })
      expect(yield* usage()).toEqual({ title: "renamed", cost: 3, input: 30 })
      yield* events.publish(SessionV1.Event.PartUpdated, {
        sessionID,
        part: SessionV1.TextPart.make({
          id: SessionV1.PartID.make("prt_usage"),
          sessionID,
          messageID: SessionV1.MessageID.make("msg_usage"),
          type: "text",
          text: "replaced",
        }),
        time: 4,
      })
      expect(yield* usage()).toEqual({ title: "renamed", cost: 0, input: 0 })
    }),
  )

  it.effect("ends the shell projection with the matching call ID", () =>
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      const events = yield* EventV2.Service
      yield* seedSession
      for (const callID of ["shell-a", "shell-b"])
        yield* events.publish(SessionEvent.Shell.Started, {
          sessionID,
          messageID: SessionMessage.ID.create(),
          timestamp: created,
          callID,
          command: callID,
        })
      yield* events.publish(SessionEvent.Shell.Ended, {
        sessionID,
        timestamp: DateTime.makeUnsafe(1),
        callID: "shell-a",
        output: "a done",
      })
      yield* events.publish(SessionEvent.Shell.Ended, {
        sessionID,
        timestamp: DateTime.makeUnsafe(1),
        callID: "shell-missing",
        output: "ignored",
      })

      const rows = yield* db
        .select()
        .from(SessionMessageTable)
        .where(eq(SessionMessageTable.type, "shell"))
        .orderBy(asc(SessionMessageTable.seq))
        .all()
        .pipe(Effect.orDie)
      expect(
        rows
          .map((row) => Schema.decodeUnknownSync(SessionMessage.Message)({ ...row.data, id: row.id, type: row.type }))
          .map((message) => (message.type === "shell" ? [message.callID, message.output] : [])),
      ).toEqual([
        ["shell-a", "a done"],
        ["shell-b", ""],
      ])
    }),
  )

  it.effect("projects moved sessions without the transitional context epoch table", () =>
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      const events = yield* EventV2.Service
      yield* db
        .insert(ProjectTable)
        .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
        .run()
      yield* db
        .insert(SessionTable)
        .values({
          id: sessionID,
          project_id: Project.ID.global,
          slug: "test",
          directory: "/project",
          title: "test",
          version: "test",
        })
        .run()
      yield* db.run(sql`DROP TABLE session_context_epoch`)

      yield* events.publish(SessionEvent.Moved, {
        sessionID,
        timestamp: DateTime.makeUnsafe(1),
        location: Location.Ref.make({ directory: AbsolutePath.make("/project/subdir") }),
      })

      expect(yield* db.select({ directory: SessionTable.directory }).from(SessionTable).get()).toEqual({
        directory: "/project/subdir",
      })
    }),
  )

  it.effect("projects staged, cleared, and committed reverts", () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      yield* db
        .insert(ProjectTable)
        .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
        .run()
      yield* db
        .insert(SessionTable)
        .values({
          id: sessionID,
          project_id: Project.ID.global,
          slug: "test",
          directory: "/project",
          title: "test",
          version: "test",
        })
        .run()
      const boundary = SessionMessage.ID.make("msg_boundary")
      yield* db
        .insert(SessionMessageTable)
        .values([assistantRow(boundary, 1), assistantRow(SessionMessage.ID.make("msg_later"), 2)])
        .run()
      const events = yield* EventV2.Service
      yield* events.publish(SessionEvent.RevertEvent.Staged, {
        sessionID,
        timestamp: DateTime.makeUnsafe(1),
        revert: { messageID: boundary, snapshot: Snapshot.ID.make("tree"), diff: "patch", files: [] },
      })
      expect((yield* db.select({ revert: SessionTable.revert }).from(SessionTable).get())?.revert).toMatchObject({
        messageID: boundary,
        snapshot: "tree",
        files: [],
      })
      yield* events.publish(SessionEvent.RevertEvent.Cleared, { sessionID, timestamp: DateTime.makeUnsafe(2) })
      expect((yield* db.select({ revert: SessionTable.revert }).from(SessionTable).get())?.revert).toBeNull()
      yield* events.publish(SessionEvent.RevertEvent.Staged, {
        sessionID,
        timestamp: DateTime.makeUnsafe(3),
        revert: { messageID: boundary, files: [] },
      })
      yield* events.publish(SessionEvent.RevertEvent.Committed, {
        sessionID,
        messageID: boundary,
        timestamp: DateTime.makeUnsafe(4),
      })
      expect(
        (yield* db.select({ id: SessionMessageTable.id }).from(SessionMessageTable).all()).map((row) => row.id),
      ).toEqual([])
    }),
  )

  it.effect("commits a staged revert when the next prompt is sent", () =>
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      yield* seedSession
      yield* db
        .update(SessionTable)
        .set({
          metadata: {
            harnessInstanceID: "codex",
            harnessModel: { id: "gpt-5.5" },
            harnessRevision: 1,
            harnessContinuations: { codex: { nativeID: "thread_1", lastSeenMessageID: "msg_third" } },
            harnessContinuation: { instanceID: "codex", value: "thread_0" },
          },
        })
        .where(eq(SessionTable.id, sessionID))
        .run()
        .pipe(Effect.orDie)
      const events = yield* EventV2.Service
      for (const text of ["first", "second", "third"])
        yield* events.publish(SessionEvent.Prompted, {
          sessionID,
          messageID: SessionMessage.ID.make(`msg_${text}`),
          timestamp: created,
          prompt: Prompt.make({ text }),
          delivery: "steer",
        })
      yield* events.publish(SessionEvent.RevertEvent.Staged, {
        sessionID,
        timestamp: DateTime.makeUnsafe(1),
        revert: { messageID: SessionMessage.ID.make("msg_second"), files: [] },
      })

      const sessions = yield* SessionV2.Service
      yield* sessions.prompt({
        id: SessionMessage.ID.make("msg_replacement"),
        sessionID,
        prompt: { text: "replacement" },
        resume: false,
      })

      expect(
        (yield* sessions.messages({ sessionID, order: "asc" })).map((message) =>
          message.type === "user" ? message.text : message.type,
        ),
      ).toEqual(["first"])
      expect(
        (yield* db
          .select({ id: SessionInputTable.id })
          .from(SessionInputTable)
          .orderBy(asc(SessionInputTable.admitted_seq))
          .all()).map((row) => row.id),
      ).toEqual([SessionMessage.ID.make("msg_first"), SessionMessage.ID.make("msg_replacement")])
      const row = yield* db.select().from(SessionTable).where(eq(SessionTable.id, sessionID)).get().pipe(Effect.orDie)
      expect(row?.revert).toBeNull()
      expect(row?.metadata).toEqual({ harnessInstanceID: "codex", harnessModel: { id: "gpt-5.5" }, harnessRevision: 1 })
    }).pipe(Effect.provide(sessionsLayer)),
  )

  it.effect("closes the session's harness runtimes inside the commit, before the prompt is admitted", () =>
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      yield* seedSession
      const events = yield* EventV2.Service
      for (const text of ["first", "second"])
        yield* events.publish(SessionEvent.Prompted, {
          sessionID,
          messageID: SessionMessage.ID.make(`msg_${text}`),
          timestamp: created,
          prompt: Prompt.make({ text }),
          delivery: "steer",
        })
      yield* events.publish(SessionEvent.RevertEvent.Staged, {
        sessionID,
        timestamp: DateTime.makeUnsafe(1),
        revert: { messageID: SessionMessage.ID.make("msg_second"), files: [] },
      })
      const closed: { sessionID: string; admitted: boolean }[] = []
      yield* HarnessRuntime.closeOnRevertCommit(events, (id) =>
        db
          .select({ id: SessionInputTable.id })
          .from(SessionInputTable)
          .where(eq(SessionInputTable.id, SessionMessage.ID.make("msg_replacement")))
          .get()
          .pipe(
            Effect.orDie,
            Effect.map((row) => void closed.push({ sessionID: id, admitted: !!row })),
          ),
      )

      const sessions = yield* SessionV2.Service
      yield* sessions.prompt({
        id: SessionMessage.ID.make("msg_replacement"),
        sessionID,
        prompt: { text: "replacement" },
        resume: false,
      })

      expect(closed).toEqual([{ sessionID, admitted: false }])
    }).pipe(Effect.provide(sessionsLayer)),
  )

  it.effect("treats a second commit of the same revert as already committed", () =>
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      yield* seedSession
      const boundary = SessionMessage.ID.make("msg_boundary")
      yield* db
        .insert(SessionMessageTable)
        .values([assistantRow(SessionMessage.ID.make("msg_earlier"), 1), assistantRow(boundary, 2)])
        .run()
      const events = yield* EventV2.Service
      yield* events.publish(SessionEvent.RevertEvent.Staged, {
        sessionID,
        timestamp: DateTime.makeUnsafe(1),
        revert: { messageID: boundary, files: [] },
      })
      const commit = { sessionID, messageID: boundary, timestamp: DateTime.makeUnsafe(2) }
      yield* events.publish(SessionEvent.RevertEvent.Committed, commit)
      yield* events.publish(SessionEvent.RevertEvent.Committed, { ...commit, timestamp: DateTime.makeUnsafe(3) })

      expect(
        (yield* db.select({ id: SessionMessageTable.id }).from(SessionMessageTable).all()).map((row) => row.id),
      ).toEqual([SessionMessage.ID.make("msg_earlier")])
      expect((yield* db.select({ revert: SessionTable.revert }).from(SessionTable).get())?.revert).toBeNull()

      const newer = { messageID: SessionMessage.ID.make("msg_earlier"), files: [] }
      yield* events.publish(SessionEvent.RevertEvent.Staged, {
        sessionID,
        timestamp: DateTime.makeUnsafe(4),
        revert: newer,
      })
      yield* events.publish(SessionEvent.RevertEvent.Committed, { ...commit, timestamp: DateTime.makeUnsafe(5) })
      expect((yield* db.select({ revert: SessionTable.revert }).from(SessionTable).get())?.revert).toMatchObject(newer)
    }),
  )

  it.effect("stages a messages-only revert without restoring files", () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      yield* db
        .insert(ProjectTable)
        .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
        .run()
      yield* db
        .insert(SessionTable)
        .values({
          id: sessionID,
          project_id: Project.ID.global,
          slug: "test",
          directory: "/project",
          title: "test",
          version: "test",
        })
        .run()
      const boundary = SessionMessage.ID.make("msg_boundary")
      const later = assistantRow(SessionMessage.ID.make("msg_later"), 2)
      yield* db
        .insert(SessionMessageTable)
        .values([
          assistantRow(boundary, 1),
          { ...later, data: { ...later.data, snapshot: { start: "tree_before", files: [RelativePath.make("a.ts")] } } },
        ])
        .run()
      const restored: string[][] = []
      const snapshot = Layer.succeed(
        Snapshot.Service,
        Snapshot.Service.of({
          capture: () => Effect.succeed(Snapshot.ID.make("tree_now")),
          files: () => Effect.succeed([]),
          diff: (input) =>
            Effect.succeed(
              (input.paths ?? []).map((path) => ({
                path,
                status: "modified" as const,
                additions: 1,
                deletions: 1,
                patch: `patch ${path}\n`,
              })),
            ),
          preview: () => Effect.succeed([]),
          restore: (input) => Effect.sync(() => void restored.push(Array.from(input.files.keys()))),
          checkout: () => Effect.void,
        }),
      )
      const session = { id: sessionID } as SessionV2.Info

      const messagesOnly = yield* SessionRevert.stage({ session, messageID: boundary, files: false }).pipe(
        Effect.provide(snapshot),
      )
      expect(restored).toEqual([])
      expect(messagesOnly).toMatchObject({ messageID: boundary, files: [], diff: "" })

      const withFiles = yield* SessionRevert.stage({ session, messageID: boundary }).pipe(Effect.provide(snapshot))
      expect(restored).toEqual([[RelativePath.make("a.ts")]])
      expect(withFiles.files.map((file) => String(file.path))).toEqual(["a.ts"])
    }),
  )

  it.effect("orders projected messages and context by durable aggregate sequence", () =>
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      yield* db
        .insert(ProjectTable)
        .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
        .run()
        .pipe(Effect.orDie)
      yield* db
        .insert(SessionTable)
        .values({
          id: sessionID,
          project_id: Project.ID.global,
          slug: "test",
          directory: "/project",
          title: "test",
          version: "test",
        })
        .run()
        .pipe(Effect.orDie)
      const events = yield* EventV2.Service

      yield* events.publish(
        SessionEvent.Prompted,
        {
          sessionID,
          messageID: SessionMessage.ID.make("msg_first"),
          timestamp: created,
          prompt: Prompt.make({ text: "first" }),
          delivery: "steer",
        },
        { id: EventV2.ID.make("evt_z") },
      )
      yield* events.publish(
        SessionEvent.Prompted,
        {
          sessionID,
          messageID: SessionMessage.ID.make("msg_second"),
          timestamp: created,
          prompt: Prompt.make({ text: "second" }),
          delivery: "steer",
        },
        { id: EventV2.ID.make("evt_a") },
      )

      const sessions = yield* SessionV2.Service
      const firstPage = yield* sessions.messages({ sessionID, limit: 1, order: "asc" })
      expect(firstPage.map((message) => (message.type === "user" ? message.text : message.type))).toEqual(["first"])
      const secondPage = yield* sessions.messages({
        sessionID,
        limit: 1,
        order: "asc",
        cursor: { id: firstPage[0]!.id, direction: "next" },
      })
      expect(secondPage.map((message) => (message.type === "user" ? message.text : message.type))).toEqual(["second"])
      expect(
        (yield* sessions.messages({
          sessionID,
          limit: 1,
          order: "asc",
          cursor: { id: secondPage[0]!.id, direction: "previous" },
        })).map((message) => (message.type === "user" ? message.text : message.type)),
      ).toEqual(["first"])
      expect(
        (yield* sessions.context(sessionID)).map((message) => (message.type === "user" ? message.text : message.type)),
      ).toEqual(["first", "second"])
    }).pipe(Effect.provide(sessionsLayer)),
  )

  it.effect("marks an inbox row promoted with the Prompted event sequence", () =>
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      yield* db
        .insert(ProjectTable)
        .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
        .run()
        .pipe(Effect.orDie)
      yield* db
        .insert(SessionTable)
        .values({
          id: sessionID,
          project_id: Project.ID.global,
          slug: "test",
          directory: "/project",
          title: "test",
          version: "test",
        })
        .run()
        .pipe(Effect.orDie)
      const events = yield* EventV2.Service
      const id = SessionMessage.ID.make("msg_admitted")
      const admitted = yield* SessionInput.admit(db, events, {
        id,
        sessionID,
        prompt: Prompt.make({ text: "promote me" }),
        delivery: "steer",
      })
      if (!admitted) return yield* Effect.die("Prompt admission failed")

      const event = yield* events.publish(SessionEvent.Prompted, {
        sessionID,
        timestamp: admitted.timeCreated,
        messageID: id,
        prompt: Prompt.make({ text: "promote me" }),
        delivery: "steer",
      })

      expect(
        yield* db.select().from(SessionInputTable).where(eq(SessionInputTable.id, id)).get().pipe(Effect.orDie),
      ).toMatchObject({ promoted_seq: event.durable?.seq })
    }),
  )

  it.effect("projects durable context messages supported by the updater", () =>
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      yield* db
        .insert(ProjectTable)
        .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
        .run()
        .pipe(Effect.orDie)
      yield* db
        .insert(SessionTable)
        .values({
          id: sessionID,
          project_id: Project.ID.global,
          slug: "test",
          directory: "/project",
          title: "test",
          version: "test",
        })
        .run()
        .pipe(Effect.orDie)
      const events = yield* EventV2.Service

      yield* events.publish(SessionEvent.AgentSwitched, {
        sessionID,
        messageID: SessionMessage.ID.create(),
        timestamp: created,
        agent: "build",
      })
      yield* events.publish(SessionEvent.ModelSwitched, {
        sessionID,
        messageID: SessionMessage.ID.create(),
        timestamp: created,
        model,
      })
      yield* events.publish(SessionEvent.Synthetic, {
        sessionID,
        messageID: SessionMessage.ID.create(),
        timestamp: created,
        text: "synthetic context",
      })
      yield* events.publish(SessionEvent.Shell.Started, {
        sessionID,
        messageID: SessionMessage.ID.create(),
        timestamp: created,
        callID: "shell-1",
        command: "pwd",
      })
      yield* events.publish(SessionEvent.Shell.Ended, {
        sessionID,
        timestamp: DateTime.makeUnsafe(1),
        callID: "shell-1",
        output: "/project",
      })
      const compactionID = SessionMessage.ID.create()
      yield* events.publish(SessionEvent.Compaction.Started, {
        sessionID,
        messageID: compactionID,
        timestamp: created,
        reason: "manual",
      })
      yield* events.publish(SessionEvent.Compaction.Delta, {
        sessionID,
        messageID: compactionID,
        timestamp: created,
        text: "partial",
      })
      expect(
        yield* db
          .select({ id: EventTable.id })
          .from(EventTable)
          .where(eq(EventTable.type, SessionEvent.Compaction.Delta.type))
          .all()
          .pipe(Effect.orDie),
      ).toEqual([])
      expect(
        yield* db
          .select({ id: SessionMessageTable.id })
          .from(SessionMessageTable)
          .where(eq(SessionMessageTable.type, "compaction"))
          .all()
          .pipe(Effect.orDie),
      ).toEqual([])
      yield* events.publish(SessionEvent.Compaction.Ended, {
        sessionID,
        messageID: compactionID,
        timestamp: DateTime.makeUnsafe(1),
        reason: "manual",
        text: "summary",
        recent: "recent context",
      })

      const rows = yield* db
        .select()
        .from(SessionMessageTable)
        .where(eq(SessionMessageTable.session_id, sessionID))
        .orderBy(asc(SessionMessageTable.seq))
        .all()
        .pipe(Effect.orDie)
      const messages = rows.map((row) =>
        Schema.decodeUnknownSync(SessionMessage.Message)({ ...row.data, id: row.id, type: row.type }),
      )

      expect(messages.map((message) => message.type)).toEqual([
        "agent-switched",
        "model-switched",
        "synthetic",
        "shell",
        "compaction",
      ])
      expect(messages.find((message) => message.type === "shell")).toMatchObject({
        output: "/project",
        time: { completed: DateTime.makeUnsafe(1) },
      })
      expect(messages.find((message) => message.type === "compaction")).toMatchObject({
        summary: "summary",
        recent: "recent context",
      })
      expect(
        yield* db.select().from(SessionTable).where(eq(SessionTable.id, sessionID)).get().pipe(Effect.orDie),
      ).toMatchObject({
        agent: "build",
        model,
      })
      const updated = () =>
        db
          .select({ time: SessionTable.time_updated })
          .from(SessionTable)
          .where(eq(SessionTable.id, sessionID))
          .get()
          .pipe(Effect.orDie)
      expect((yield* updated())?.time).not.toBe(DateTime.toEpochMillis(created))
      const prompted = DateTime.makeUnsafe(DateTime.toEpochMillis(created) + 60_000)
      yield* events.publish(SessionEvent.Prompted, {
        sessionID,
        messageID: SessionMessage.ID.make("msg_touch"),
        timestamp: prompted,
        prompt: Prompt.make({ text: "later" }),
        delivery: "steer",
      })
      expect((yield* updated())?.time).toBe(DateTime.toEpochMillis(prompted))
    }),
  )

  it.effect("rejects distinct creator events that reuse one projected message ID", () =>
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      yield* db
        .insert(ProjectTable)
        .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
        .run()
        .pipe(Effect.orDie)
      yield* db
        .insert(SessionTable)
        .values({
          id: sessionID,
          project_id: Project.ID.global,
          slug: "test",
          directory: "/project",
          title: "test",
          version: "test",
        })
        .run()
        .pipe(Effect.orDie)
      const events = yield* EventV2.Service
      const id = SessionMessage.ID.make("msg_creator_collision")

      yield* events.publish(SessionEvent.Synthetic, { sessionID, messageID: id, timestamp: created, text: "keep me" })
      const exit = yield* events
        .publish(SessionEvent.Step.Started, {
          sessionID,
          assistantMessageID: id,
          timestamp: created,
          agent: "build",
          model,
        })
        .pipe(Effect.exit)

      expect(exit._tag).toBe("Failure")
      expect(
        yield* db.select().from(SessionMessageTable).where(eq(SessionMessageTable.id, id)).get().pipe(Effect.orDie),
      ).toMatchObject({ type: "synthetic" })
    }),
  )

  it.effect("does not revive a stale incomplete in-memory assistant projection", () =>
    Effect.gen(function* () {
      const stale = SessionMessage.Assistant.make({
        id: SessionMessage.ID.make("msg_assistant_stale"),
        type: "assistant",
        agent: "build",
        model,
        content: [],
        time: { created },
      })
      const completed = SessionMessage.Assistant.make({
        id: SessionMessage.ID.make("msg_assistant_completed"),
        type: "assistant",
        agent: "build",
        model,
        content: [],
        time: { created: DateTime.makeUnsafe(1), completed: DateTime.makeUnsafe(2) },
      })

      expect(
        yield* SessionMessageUpdater.memory({ messages: [stale, completed] }).getCurrentAssistant(),
      ).toBeUndefined()
    }),
  )

  it.effect("saves the end of a background tool on its projected call", () =>
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      const events = yield* EventV2.Service
      yield* seedSession
      const assistantMessageID = SessionMessage.ID.make("msg_background")
      yield* db.insert(SessionMessageTable).values(assistantRow(assistantMessageID, 0)).run().pipe(Effect.orDie)
      const at = (ms: number) => ({ sessionID, assistantMessageID, timestamp: DateTime.makeUnsafe(ms) })
      yield* events.publish(SessionEvent.Tool.Input.Started, { ...at(1), callID: "call_bg", name: "acp_subagent" })
      yield* events.publish(SessionEvent.Tool.Called, {
        ...at(2),
        callID: "call_bg",
        tool: "acp_subagent",
        input: { description: "Count to sixty", background: true },
        provider: { executed: true },
      })
      yield* events.publish(SessionEvent.Tool.Success, {
        ...at(3),
        callID: "call_bg",
        structured: {},
        content: [{ type: "text", text: "The subagent is working in the background (sessionID: ses_child)." }],
        provider: { executed: true, metadata: { background: { state: "running" } } },
      })
      yield* events.publish(SessionEvent.Tool.Background, { ...at(4), callID: "call_bg", state: "completed" })

      const row = yield* db
        .select()
        .from(SessionMessageTable)
        .where(eq(SessionMessageTable.id, assistantMessageID))
        .get()
        .pipe(Effect.orDie)
      const message = Schema.decodeUnknownSync(SessionMessage.Message)({ ...row!.data, id: row!.id, type: row!.type })
      const tool = message.type === "assistant" ? message.content.find((item) => item.type === "tool") : undefined
      expect(tool?.type === "tool" ? tool.provider?.resultMetadata : undefined).toEqual({
        background: { state: "completed" },
      })
    }),
  )

  it.effect("updates only the newest incomplete assistant projection", () =>
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      yield* db
        .insert(ProjectTable)
        .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
        .run()
        .pipe(Effect.orDie)
      yield* db
        .insert(SessionTable)
        .values({
          id: sessionID,
          project_id: Project.ID.global,
          slug: "test",
          directory: "/project",
          title: "test",
          version: "test",
        })
        .run()
        .pipe(Effect.orDie)
      yield* db
        .insert(SessionMessageTable)
        .values([
          assistantRow(SessionMessage.ID.make("msg_assistant_1"), 0),
          assistantRow(SessionMessage.ID.make("msg_assistant_2"), 1),
        ])
        .run()
        .pipe(Effect.orDie)

      const service = yield* EventV2.Service
      yield* service.publish(SessionEvent.Step.Ended, {
        sessionID,
        timestamp: DateTime.makeUnsafe(1),
        assistantMessageID: SessionMessage.ID.make("msg_assistant_2"),
        finish: "stop",
        cost: 0,
        contextWindow: 200000,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      })

      const rows = yield* db
        .select()
        .from(SessionMessageTable)
        .where(eq(SessionMessageTable.session_id, sessionID))
        .orderBy(asc(SessionMessageTable.id))
        .all()
        .pipe(Effect.orDie)
      const messages = rows.map((row) =>
        Schema.decodeUnknownSync(SessionMessage.Message)({ ...row.data, id: row.id, type: row.type }),
      )
      expect(messages[0]).not.toHaveProperty("time.completed")
      expect(messages[1]).toMatchObject({
        type: "assistant",
        finish: "stop",
        contextWindow: 200000,
        time: { completed: DateTime.makeUnsafe(1) },
      })
      expect(
        (yield* db
          .select({ time: SessionTable.time_updated })
          .from(SessionTable)
          .where(eq(SessionTable.id, sessionID))
          .get()
          .pipe(Effect.orDie))?.time,
      ).toBe(1)
    }),
  )

  it.effect("does not revive a stale incomplete assistant projection", () =>
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      yield* db
        .insert(ProjectTable)
        .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
        .run()
        .pipe(Effect.orDie)
      yield* db
        .insert(SessionTable)
        .values({
          id: sessionID,
          project_id: Project.ID.global,
          slug: "test",
          directory: "/project",
          title: "test",
          version: "test",
        })
        .run()
        .pipe(Effect.orDie)
      yield* db
        .insert(SessionMessageTable)
        .values([
          assistantRow(SessionMessage.ID.make("msg_assistant_stale"), 0),
          assistantRow(SessionMessage.ID.make("msg_assistant_completed"), 1, {
            created: DateTime.makeUnsafe(1),
            completed: DateTime.makeUnsafe(2),
          }),
        ])
        .run()
        .pipe(Effect.orDie)

      const service = yield* EventV2.Service
      yield* service.publish(SessionEvent.Text.Started, {
        sessionID,
        assistantMessageID: SessionMessage.ID.make("msg_assistant_completed"),
        timestamp: DateTime.makeUnsafe(3),
        textID: "text-stale",
      })

      const rows = yield* db
        .select()
        .from(SessionMessageTable)
        .where(eq(SessionMessageTable.session_id, sessionID))
        .orderBy(asc(SessionMessageTable.id))
        .all()
        .pipe(Effect.orDie)
      const messages = rows.map((row) =>
        Schema.decodeUnknownSync(SessionMessage.Message)({ ...row.data, id: row.id, type: row.type }),
      )
      expect(messages).toEqual([
        SessionMessage.Assistant.make({
          id: SessionMessage.ID.make("msg_assistant_completed"),
          type: "assistant",
          agent: "build",
          model,
          content: [SessionMessage.AssistantText.make({ type: "text", id: "text-stale", text: "" })],
          time: { created: DateTime.makeUnsafe(1), completed: DateTime.makeUnsafe(2) },
        }),
        SessionMessage.Assistant.make({
          id: SessionMessage.ID.make("msg_assistant_stale"),
          type: "assistant",
          agent: "build",
          model,
          content: [],
          time: { created },
        }),
      ])
    }),
  )
})

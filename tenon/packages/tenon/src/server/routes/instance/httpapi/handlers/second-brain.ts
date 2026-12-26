import { CommandActionLog } from "@/agents/command-action-log"
import { CommandMemory } from "@/agents/command-memory"
import { CommandThreads } from "@/agents/command-threads"
import { Routines } from "@/agents/routines"
import { TokenUsage } from "@/agents/token-usage"
import { RoutinesScheduler } from "@/agents/routines-scheduler"
import { InstanceState } from "@/effect/instance-state"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Permission } from "@/permission"
import { InstanceStore } from "@/project/instance-store"
import { Provider } from "@/provider/provider"
import { LLM } from "@/session/llm"
import { SessionPrompt } from "@/session/prompt"
import { Session } from "@/session/session"
import { KnowledgeVault } from "@/knowledge/vault"
import { KnowledgeSearch } from "@/knowledge/search"
import { ThreadSearch } from "@tenon/core/thread-search"
import { AgentAppTools } from "@/agents/app-tools"
import { PlannerCalendar } from "@/planner/calendar"
import { PlannerCalendarStore } from "@/planner/calendar-store"
import { BrainProject } from "@/project/brain"
import { Trash } from "@/util/trash"
import { Project } from "@/project/project"
import { Database } from "@tenon/core/database/database"
import { HarnessRuntime } from "@tenon/core/harness"
import { HarnessLeadSetups } from "@tenon/core/harness/lead-setups"
import { KeyedMutex } from "@tenon/core/effect/keyed-mutex"
import { FSUtil } from "@tenon/core/fs-util"
import { Global } from "@tenon/core/global"
import { Location } from "@tenon/core/location"
import { LocationMutation } from "@tenon/core/location-mutation"
import { LocationServiceMap, locationServiceMapLayer } from "@tenon/core/location-services"
import { AbsolutePath } from "@tenon/core/schema"
import { ProjectV2 } from "@tenon/core/project"
import { SessionV2 } from "@tenon/core/session"
import { SessionTable } from "@tenon/core/session/sql"
import { isNull } from "drizzle-orm"
import { Effect, Layer } from "effect"
import { PlatformError } from "effect/PlatformError"
import path from "node:path"
import { HttpApiBuilder, HttpApiError } from "effect/http-api"
import { InstanceHttpApi } from "../api"
import { SecondBrainConflictError, SecondBrainInvalidError } from "../groups/second-brain"

const CALENDAR_PATH = PlannerCalendarStore.CALENDAR_PATH

type ApiFailure =
  | SecondBrainInvalidError
  | HttpApiError.NotFound
  | SecondBrainConflictError
  | HttpApiError.InternalServerError

export const secondBrainHandlers = HttpApiBuilder.group(InstanceHttpApi, "secondBrain", (handlers) =>
  Effect.gen(function* () {
    const locations = yield* LocationServiceMap.Service
    const projectService = yield* Project.Service
    const database = yield* Database.Service
    const sessions = yield* Session.Service
    const execution = yield* SessionV2.Service
    const prompts = yield* SessionPrompt.Service
    const instances = yield* InstanceStore.Service
    const llm = yield* LLM.Service
    const provider = yield* Provider.Service
    const events = yield* EventV2Bridge.Service
    const permission = yield* Permission.Service
    const brainLocks = KeyedMutex.makeUnsafe<string>()
    const filesystem = Effect.fnUntraced(function* <A, E, R>(effect: Effect.Effect<A, E, R>) {
      return yield* effect.pipe(
        Effect.provide(
          locations.get(Location.Ref.make({ directory: AbsolutePath.make((yield* InstanceState.context).directory) })),
        ),
      )
    })
    const serialized = Effect.fnUntraced(function* <A, E, R>(effect: Effect.Effect<A, E, R>) {
      return yield* brainLocks.withLock((yield* InstanceState.context).directory)(effect)
    })

    const readCalendar = Effect.fn("SecondBrain.readCalendar")(function* () {
      return yield* filesystem(PlannerCalendarStore.read()).pipe(failure("readCalendar", CALENDAR_PATH))
    })

    const writeCalendar = Effect.fn("SecondBrain.writeCalendar")(function* (ctx: {
      payload: PlannerCalendar.WriteInput
    }) {
      return yield* serialized(filesystem(PlannerCalendarStore.save(ctx.payload))).pipe(
        failure("writeCalendar", CALENDAR_PATH),
      )
    })

    const listProjects = Effect.fn("SecondBrain.listProjects")(function* () {
      return yield* filesystem(BrainProject.list()).pipe(failure("listProjects"))
    })

    const createProject = Effect.fn("SecondBrain.createProject")(function* (ctx: {
      payload: BrainProject.CreateInput
    }) {
      return yield* serialized(filesystem(BrainProject.create(ctx.payload))).pipe(failure("createProject"))
    })

    const workspaces = Effect.fn("SecondBrain.workspaces")(function* () {
      return (yield* projectService.list()).map(
        (project): BrainProject.Workspace => ({
          id: project.id,
          worktree: project.worktree,
          ...(project.name ? { name: project.name } : {}),
        }),
      )
    })

    const listProjectThreads = Effect.fn("SecondBrain.listProjectThreads")(function* () {
      const known = yield* workspaces()
      return yield* filesystem(
        Effect.gen(function* () {
          const projects = yield* BrainProject.list()
          const linked = yield* BrainProject.linkedFolders().pipe(Effect.provideService(Global.Service, Global.make()))
          const resolved = yield* Effect.forEach(
            projects,
            (project) =>
              Effect.gen(function* () {
                const thread = yield* BrainProject.threadDirectory(project, known, linked)
                const folderMissing = yield* BrainProject.isFolderMissing(project, thread)
                return { project, thread, folderMissing }
              }),
            { concurrency: 8 },
          )
          const stats = yield* BrainProject.threadStats(resolved.map((item) => item.thread.directory)).pipe(
            Effect.provideService(Database.Service, database),
          )
          return resolved.map(({ project, thread, folderMissing }): BrainProject.ThreadSummary => {
            const stat = stats.get(thread.directory)
            return {
              project,
              threadDirectory: thread.directory,
              threadDirectoryKind: thread.kind,
              workspace: thread.workspace ?? null,
              rootSessionCount: stat?.count ?? 0,
              lastActivityAt: stat?.lastActivityAt ?? null,
              folderMissing,
            }
          })
        }),
      ).pipe(failure("listProjectThreads"))
    })

    const ensureWorkspaceProject = Effect.fn("SecondBrain.ensureWorkspaceProject")(function* (ctx: {
      payload: BrainProject.EnsureWorkspaceInput
    }) {
      const id = ctx.payload.workspaceId.trim()
      if (!id || id === "global") return yield* invalid("invalid_workspace")
      const workspace = yield* projectService.get(ProjectV2.ID.make(id))
      if (!workspace) return yield* new HttpApiError.NotFound({})
      const brainDirectory = (yield* InstanceState.context).directory
      if (path.resolve(workspace.worktree) === path.resolve(brainDirectory)) return yield* invalid("invalid_workspace")
      const result = yield* serialized(
        filesystem(BrainProject.ensureForWorkspace({ id: workspace.id, worktree: workspace.worktree })),
      ).pipe(failure("ensureWorkspaceProject"))
      return result.project
    })

    const scanProjects = Effect.fn("SecondBrain.scanProjects")(function* () {
      return yield* serialized(
        filesystem(BrainProject.scan().pipe(Effect.provideService(Global.Service, Global.make()))),
      ).pipe(failure("scanProjects"))
    })

    const adoptProjectFolders = Effect.fn("SecondBrain.adoptProjectFolders")(function* (ctx: {
      payload: BrainProject.FoldersInput
    }) {
      return yield* serialized(
        filesystem(BrainProject.adopt(ctx.payload).pipe(Effect.provideService(Global.Service, Global.make()))),
      ).pipe(failure("adoptProjectFolders"))
    })

    const ignoreProjectFolders = Effect.fn("SecondBrain.ignoreProjectFolders")(function* (ctx: {
      payload: BrainProject.FoldersInput
    }) {
      return yield* serialized(
        filesystem(BrainProject.ignore(ctx.payload).pipe(Effect.provideService(Global.Service, Global.make()))),
      ).pipe(failure("ignoreProjectFolders"))
    })

    const linkProjectFolder = Effect.fn("SecondBrain.linkProjectFolder")(function* (ctx: {
      payload: BrainProject.LinkInput
    }) {
      return yield* serialized(
        filesystem(BrainProject.link(ctx.payload).pipe(Effect.provideService(Global.Service, Global.make()))),
      ).pipe(failure("linkProjectFolder"))
    })

    const unlinkProjectFolder = Effect.fn("SecondBrain.unlinkProjectFolder")(function* (ctx: {
      payload: BrainProject.LinkInput
    }) {
      return yield* serialized(
        filesystem(BrainProject.unlink(ctx.payload).pipe(Effect.provideService(Global.Service, Global.make()))),
      ).pipe(failure("unlinkProjectFolder"))
    })

    const readInstructions = Effect.fn("SecondBrain.readInstructions")(function* () {
      return yield* filesystem(BrainProject.readInstructions()).pipe(failure("readInstructions", "AGENTS.md"))
    })

    const writeInstructions = Effect.fn("SecondBrain.writeInstructions")(function* (ctx: {
      payload: BrainProject.InstructionsInput
    }) {
      return yield* serialized(filesystem(BrainProject.writeInstructions(ctx.payload))).pipe(
        failure("writeInstructions", "AGENTS.md"),
      )
    })

    const removeInstructions = Effect.fn("SecondBrain.removeInstructions")(function* () {
      return yield* serialized(filesystem(BrainProject.removeInstructions())).pipe(
        failure("removeInstructions", "AGENTS.md"),
      )
    })

    const readProject = Effect.fn("SecondBrain.readProject")(function* (ctx: { query: { id: string } }) {
      return yield* filesystem(BrainProject.get(ctx.query.id)).pipe(failure("readProject", ctx.query.id))
    })

    const updateProject = Effect.fn("SecondBrain.updateProject")(function* (ctx: {
      query: { id: string }
      payload: BrainProject.UpdateInput
    }) {
      return yield* serialized(filesystem(BrainProject.update(ctx.query.id, ctx.payload))).pipe(
        failure("updateProject", ctx.query.id),
      )
    })

    const threadsWithin = Effect.fn("SecondBrain.threadsWithin")(function* (targets: ReadonlyArray<string>) {
      const rows = yield* database.db
        .select({ id: SessionTable.id, directory: SessionTable.directory })
        .from(SessionTable)
        .where(isNull(SessionTable.time_archived))
        .all()
        .pipe(Effect.orDie)
      return rows.filter((row) => targets.some((target) => BrainProject.isWithin(target, row.directory)))
    })

    const removeProject = Effect.fn("SecondBrain.removeProject")(function* (ctx: {
      query: { id: string; files?: "true" | "false" }
    }) {
      const known = yield* workspaces()
      return yield* serialized(
        Effect.gen(function* () {
          const affected: Array<{ id: Session.Info["id"]; directory: string }> = []
          const removed = yield* filesystem(
            BrainProject.remove(ctx.query.id, {
              files: ctx.query.files === "true",
              workspaces: known,
              prepare: (targets) =>
                Effect.gen(function* () {
                  affected.push(...(yield* threadsWithin(targets)))
                  const active = yield* execution.active
                  if (affected.some((thread) => active.has(thread.id)))
                    return yield* new BrainProject.InvalidError({ reason: "threads_running" })
                  yield* Effect.forEach(
                    new Set([...targets, ...affected.map((thread) => thread.directory)]),
                    (directory) =>
                      instances
                        .disposeDirectory(directory)
                        .pipe(
                          Effect.andThen(
                            locations.invalidate(Location.Ref.make({ directory: AbsolutePath.make(directory) })),
                          ),
                        ),
                    { discard: true },
                  )
                }),
              trash: (target) =>
                Effect.tryPromise({
                  try: () => Trash.move(target),
                  catch: () => new BrainProject.InvalidError({ reason: "trash_failed" }),
                }),
            }).pipe(Effect.provideService(Global.Service, Global.make())),
          )
          const archived = Date.now()
          yield* Effect.forEach(affected, (thread) => sessions.setArchived({ sessionID: thread.id, time: archived }), {
            discard: true,
          })
          return removed
        }),
      ).pipe(failure("removeProject", ctx.query.id))
    })

    const readProjectCover = Effect.fn("SecondBrain.readProjectCover")(function* (ctx: { query: { id: string } }) {
      return yield* filesystem(BrainProject.readCover(ctx.query.id)).pipe(failure("readProjectCover", ctx.query.id))
    })

    const writeProjectCover = Effect.fn("SecondBrain.writeProjectCover")(function* (ctx: {
      query: { id: string }
      payload: BrainProject.CoverInput
    }) {
      return yield* serialized(filesystem(BrainProject.writeCover(ctx.query.id, ctx.payload))).pipe(
        failure("writeProjectCover", ctx.query.id),
      )
    })

    const readProjectIcon = Effect.fn("SecondBrain.readProjectIcon")(function* (ctx: { query: { id: string } }) {
      return yield* filesystem(BrainProject.readIcon(ctx.query.id)).pipe(failure("readProjectIcon", ctx.query.id))
    })

    const writeProjectIcon = Effect.fn("SecondBrain.writeProjectIcon")(function* (ctx: {
      query: { id: string }
      payload: BrainProject.CoverInput
    }) {
      return yield* serialized(filesystem(BrainProject.writeIcon(ctx.query.id, ctx.payload))).pipe(
        failure("writeProjectIcon", ctx.query.id),
      )
    })

    const removeProjectIcon = Effect.fn("SecondBrain.removeProjectIcon")(function* (ctx: { query: { id: string } }) {
      return yield* serialized(filesystem(BrainProject.removeIcon(ctx.query.id))).pipe(
        failure("removeProjectIcon", ctx.query.id),
      )
    })

    const removeProjectCover = Effect.fn("SecondBrain.removeProjectCover")(function* (ctx: { query: { id: string } }) {
      return yield* serialized(filesystem(BrainProject.removeCover(ctx.query.id))).pipe(
        failure("removeProjectCover", ctx.query.id),
      )
    })

    const migrated = new Set<string>()
    const migrateFirst = (directory: string) => (opened: KnowledgeVault.Vault) => {
      const key = `${opened.directory}\n${directory}`
      if (migrated.has(key)) return Effect.void
      return KnowledgeVault.migrate(opened).pipe(
        Effect.tap(() => Effect.sync(() => migrated.add(key))),
        Effect.catch((error) =>
          Effect.logWarning("Moving workspace notes into the vault failed", { error: String(error) }),
        ),
        Effect.asVoid,
      )
    }

    const vault = Effect.fnUntraced(function* <A, E, R>(
      operation: string,
      run: (vault: KnowledgeVault.Vault) => Effect.Effect<A, E, R>,
      relative?: string,
      moveNotes = true,
    ) {
      const context = yield* InstanceState.context
      const workspace = KnowledgeVault.workspaceFor(context)
      return yield* filesystem(
        KnowledgeVault.open(workspace).pipe(
          Effect.tap(moveNotes ? migrateFirst(context.directory) : () => Effect.void),
          Effect.flatMap(run),
          Effect.provideService(Global.Service, Global.make()),
        ),
      ).pipe(failure(operation, relative))
    })

    const undoWrite = Effect.fn("SecondBrain.undoWrite")(function* (ctx: { params: { undo: string } }) {
      const result = yield* AgentAppTools.undo(ctx.params.undo)
      if (result === "missing") return yield* new HttpApiError.NotFound({})
      if (result !== "undone") return yield* conflict(result)
      return { undone: true as const }
    })

    const commandServices = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provideService(Session.Service, sessions),
        Effect.provideService(Database.Service, database),
        Effect.provideService(SessionPrompt.Service, prompts),
        Effect.provideService(InstanceStore.Service, instances),
        Effect.provideService(LLM.Service, llm),
        Effect.provideService(Provider.Service, provider),
        Effect.provideService(LocationServiceMap.Service, locations),
        Effect.provideService(EventV2Bridge.Service, events),
        Effect.provideService(Permission.Service, permission),
      )

    const startRoutine = (model?: CommandThreads.ModelChoice) => (routine: Routines.Routine) =>
      Routines.rememberDefaultModel(model).pipe(
        Effect.andThen(
          commandServices(
            CommandThreads.start({
              prompt: routine.prompt,
              title: routine.name,
              model: RoutinesScheduler.modelChoice(routine.model) ?? model,
            }),
          ),
        ),
        Effect.map((started) => ({ threadId: started.threadId, reply: commandServices(started.reply) })),
      )

    return handlers
      .handle("undoWrite", undoWrite)
      .handle("listRoutines", () => commandServices(Routines.list()).pipe(failure("listRoutines")))
      .handle("runRoutine", (ctx) =>
        commandServices(Routines.runNow({ id: ctx.params.id, start: startRoutine(ctx.payload.model) })).pipe(
          failure("runRoutine", ctx.params.id),
        ),
      )
      .handle("approveRoutine", (ctx) =>
        commandServices(Routines.approve({ id: ctx.params.id, hash: ctx.payload.hash })).pipe(
          Effect.as({ approved: true as const }),
          failure("approveRoutine", ctx.params.id),
        ),
      )
      .handle("commandDirectory", () =>
        CommandMemory.directory().pipe(
          Effect.map((directory) => ({ directory })),
          failure("commandDirectory"),
        ),
      )
      .handle("commandFolders", () => Effect.sync(() => ({ folders: CommandMemory.folders() })))
      .handle("listCommandActions", (ctx) =>
        (ctx.query.since === undefined ? CommandActionLog.read : CommandActionLog.readSince(ctx.query.since)).pipe(
          failure("listCommandActions"),
        ),
      )
      .handle("readCommandSetups", () =>
        CommandMemory.directory().pipe(
          Effect.flatMap((folder) => Effect.promise(() => HarnessLeadSetups.read(folder))),
          failure("readCommandSetups"),
        ),
      )
      .handle("writeCommandSetups", (ctx) =>
        CommandMemory.directory().pipe(
          Effect.flatMap((folder) =>
            Effect.tryPromise({
              try: () => HarnessLeadSetups.write(folder, ctx.payload),
              catch: (error) => error,
            }),
          ),
          Effect.catch((error) =>
            error instanceof HarnessLeadSetups.InvalidSetupsError
              ? Effect.fail(
                  new SecondBrainInvalidError({
                    name: "SecondBrainInvalidError",
                    data: { message: error.message },
                  }),
                )
              : Effect.die(error),
          ),
          failure("writeCommandSetups"),
        ),
      )
      .handle("readUsage", (ctx) =>
        commandServices(
          TokenUsage.read({
            since: Math.max(0, ctx.query.since ?? 0),
            until: ctx.query.until,
            filter: { harness: ctx.query.harness || undefined, model: ctx.query.model || undefined },
            sort: ctx.query.sort,
            offsetMinutes: ctx.query.offset ?? 0,
            trace: (refs) =>
              filesystem(
                Effect.gen(function* () {
                  const harness = yield* HarnessRuntime.Service
                  return yield* harness.subagentUsage(refs)
                }).pipe(Effect.provideService(Global.Service, Global.make())),
              ),
          }),
        ).pipe(failure("readUsage")),
      )
      .handle("searchCommandMemory", (ctx) =>
        commandServices(CommandMemory.search(ctx.query.search ?? "")).pipe(failure("searchCommandMemory")),
      )
      .handle("compactCommandMemory", (ctx) =>
        commandServices(
          Effect.gen(function* () {
            let summarize: ((thread: CommandMemory.Thread) => Effect.Effect<string, unknown>) | undefined
            yield* Routines.rememberDefaultModel(ctx.payload.model)
            return yield* CommandMemory.compact({
              days: ctx.payload.days,
              summarize: (thread) =>
                Effect.gen(function* () {
                  summarize ??= yield* commandServices(CommandThreads.summarizer(ctx.payload.model))
                  return yield* summarize(thread)
                }),
            })
          }),
        ).pipe(failure("compactCommandMemory")),
      )
      .handle("readVault", () => vault("readVault", (opened) => Effect.succeed(KnowledgeVault.info(opened))))
      .handle("listVaultPages", (ctx) =>
        vault("listVaultPages", (opened) =>
          KnowledgeVault.listPages(opened, { project: ctx.query.project, search: ctx.query.search }),
        ),
      )
      .handle("moveVaultPage", (ctx) =>
        vault("moveVaultPage", (opened) => KnowledgeVault.movePage(opened, ctx.payload), ctx.payload.path),
      )
      .handle("readVaultBacklinks", (ctx) =>
        vault("readVaultBacklinks", (opened) => KnowledgeVault.backlinks(opened, ctx.query.path), ctx.query.path),
      )
      .handle("searchEverywhere", (ctx) => {
        const query = ctx.query.q
        if (!KnowledgeSearch.validQuery(query)) return Effect.succeed(KnowledgeSearch.empty)
        const limit = KnowledgeSearch.limitOf(ctx.query.limit)
        return Effect.all(
          [
            vault("searchEverywhere", (opened) => KnowledgeVault.searchPages(opened, query, limit)),
            filesystem(PlannerCalendarStore.read()).pipe(Effect.orElseSucceed(() => ({ events: [], tasks: [] }))),
            ThreadSearch.search(query, limit).pipe(
              Effect.provideService(Database.Service, database),
              Effect.catch(() => Effect.succeed([] as ThreadSearch.Hit[])),
            ),
          ],
          { concurrency: "unbounded" },
        ).pipe(
          Effect.map(([pages, snapshot, threads]) => ({
            pages,
            ...KnowledgeSearch.calendar(snapshot, query, limit),
            threads,
          })),
        )
      })
      .handle("readVaultPage", (ctx) =>
        vault("readVaultPage", (opened) => KnowledgeVault.readPage(opened, ctx.query.path), ctx.query.path),
      )
      .handle("writeVaultPage", (ctx) =>
        vault(
          "writeVaultPage",
          (opened) => KnowledgeVault.writePage(opened, ctx.query.path, ctx.payload),
          ctx.query.path,
        ),
      )
      .handle("removeVaultPage", (ctx) =>
        vault(
          "removeVaultPage",
          (opened) =>
            KnowledgeVault.removePage(opened, ctx.query.path, ctx.query.expectedRevision).pipe(
              Effect.as({ removed: true as const }),
            ),
          ctx.query.path,
        ),
      )
      .handle("readVaultPageHistory", (ctx) =>
        vault(
          "readVaultPageHistory",
          (opened) => KnowledgeVault.history(opened, ctx.query.path, ctx.query.revision),
          ctx.query.path,
        ),
      )
      .handle("readVaultTimeline", (ctx) =>
        vault("readVaultTimeline", (opened) => KnowledgeVault.readTimeline(opened, ctx.query.project)),
      )
      .handle("writeVaultTimeline", (ctx) =>
        vault("writeVaultTimeline", (opened) => KnowledgeVault.writeTimeline(opened, ctx.query.project, ctx.payload)),
      )
      .handle("readVaultLog", (ctx) =>
        vault("readVaultLog", (opened) => KnowledgeVault.readLog(opened, ctx.query.project)),
      )
      .handle("appendVaultLog", (ctx) =>
        vault("appendVaultLog", (opened) => KnowledgeVault.appendLog(opened, ctx.query.project, ctx.payload)),
      )
      .handle("listVaultConflicts", () => vault("listVaultConflicts", KnowledgeVault.conflicts))
      .handle("migrateVault", () =>
        serialized(
          Effect.gen(function* () {
            const directory = (yield* InstanceState.context).directory
            return yield* vault(
              "migrateVault",
              (opened) =>
                KnowledgeVault.migrate(opened).pipe(
                  Effect.tap(() => Effect.sync(() => migrated.add(`${opened.directory}\n${directory}`))),
                ),
              undefined,
              false,
            )
          }),
        ),
      )
      .handle("readCalendar", readCalendar)
      .handle("writeCalendar", writeCalendar)
      .handle("listProjects", listProjects)
      .handle("createProject", createProject)
      .handle("listProjectThreads", listProjectThreads)
      .handle("ensureWorkspaceProject", ensureWorkspaceProject)
      .handle("scanProjects", scanProjects)
      .handle("adoptProjectFolders", adoptProjectFolders)
      .handle("ignoreProjectFolders", ignoreProjectFolders)
      .handle("linkProjectFolder", linkProjectFolder)
      .handle("unlinkProjectFolder", unlinkProjectFolder)
      .handle("readInstructions", readInstructions)
      .handle("writeInstructions", writeInstructions)
      .handle("removeInstructions", removeInstructions)
      .handle("readProject", readProject)
      .handle("updateProject", updateProject)
      .handle("removeProject", removeProject)
      .handle("readProjectCover", readProjectCover)
      .handle("writeProjectCover", writeProjectCover)
      .handle("removeProjectCover", removeProjectCover)
      .handle("readProjectIcon", readProjectIcon)
      .handle("writeProjectIcon", writeProjectIcon)
      .handle("removeProjectIcon", removeProjectIcon)
  }),
).pipe(Layer.provide(locationServiceMapLayer))

function failure(operation: string, path?: string) {
  return <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, ApiFailure, R> =>
    effect.pipe(Effect.catch((error) => toApiFailure(operation, path, error)))
}

function toApiFailure(operation: string, path: string | undefined, error: unknown): Effect.Effect<never, ApiFailure> {
  if (
    error instanceof SecondBrainInvalidError ||
    error instanceof HttpApiError.NotFound ||
    error instanceof SecondBrainConflictError ||
    error instanceof HttpApiError.InternalServerError
  ) {
    return Effect.fail(error)
  }
  if (
    error instanceof Routines.NotFoundError ||
    error instanceof KnowledgeVault.NotFoundError ||
    error instanceof BrainProject.NotFoundError
  ) {
    return Effect.fail(new HttpApiError.NotFound({}))
  }
  if (error instanceof Routines.ApprovalError) return Effect.fail(conflict("routine_needs_approval"))
  if (error instanceof Routines.ConflictError) return Effect.fail(conflict("routine_running"))
  if (
    error instanceof KnowledgeVault.ConflictError ||
    error instanceof PlannerCalendarStore.ConflictError ||
    error instanceof BrainProject.ConflictError
  ) {
    return Effect.fail(conflict(error.reason))
  }
  if (
    error instanceof KnowledgeVault.InvalidError ||
    error instanceof BrainProject.InvalidError ||
    error instanceof PlannerCalendar.InvalidError ||
    error instanceof LocationMutation.PathError
  ) {
    return Effect.logWarning("Second Brain request rejected", {
      operation,
      path,
      error: error._tag,
      reason: error.reason,
    }).pipe(Effect.andThen(Effect.fail(invalid(error.reason))))
  }
  return Effect.logError("Second Brain request failed", {
    operation,
    path,
    error: error instanceof PlatformError || error instanceof FSUtil.FileSystemError ? error._tag : "Unknown",
    reason:
      error instanceof PlatformError
        ? error.reason._tag
        : error instanceof FSUtil.FileSystemError
          ? error.method
          : undefined,
  }).pipe(Effect.andThen(Effect.fail(new HttpApiError.InternalServerError({}))))
}

function invalid(reason: string) {
  return new SecondBrainInvalidError({ name: "SecondBrainInvalidError", data: { message: reason } })
}

function conflict(reason: string) {
  return new SecondBrainConflictError({ name: "SecondBrainConflictError", data: { message: reason } })
}

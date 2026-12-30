export * as RoutinesScheduler from "./routines-scheduler"

import { EventV2Bridge } from "@/event-v2-bridge"
import { KnowledgeVault } from "@/knowledge/vault"
import { Permission } from "@/permission"
import { InstanceStore } from "@/project/instance-store"
import { SessionPrompt } from "@/session/prompt"
import { Session } from "@/session/session"
import { AppNodeBuilder } from "@tenon/core/effect/app-node-builder"
import { LayerNode } from "@tenon/core/effect/layer-node"
import { FileMutation } from "@tenon/core/file-mutation"
import { FSUtil } from "@tenon/core/fs-util"
import { Global } from "@tenon/core/global"
import { Location } from "@tenon/core/location"
import { LocationServiceMap } from "@tenon/core/location-services"
import { ProjectV2 } from "@tenon/core/project"
import { AbsolutePath } from "@tenon/core/schema"
import { Effect, Layer, Schedule, Scope } from "effect"
import { stat } from "node:fs/promises"
import path from "node:path"
import { CommandThreads } from "./command-threads"
import { Routines } from "./routines"

const workspaces = Effect.promise(async () => {
  const global = Global.make()
  const root = KnowledgeVault.rootFor(process.env, global.home)
  const withRoutines = await KnowledgeVault.workspacesWithFolder(root, Routines.folder)
  const directories = [
    ...new Set(
      Object.values(KnowledgeVault.machineRoots(global.data)).flatMap((mapped) =>
        Object.entries(mapped)
          .filter(([, id]) => withRoutines.has(id))
          .map(([directory]) => directory),
      ),
    ),
  ]
  const present = await Promise.all(
    directories.map((directory) =>
      stat(directory)
        .then((info) => info.isDirectory())
        .catch(() => false),
    ),
  )
  return directories.filter((_, index) => present[index])
})

export const needsVisit = (directory: string, now: Date) =>
  KnowledgeVault.open({ directory, name: path.basename(directory) }).pipe(
    Effect.flatMap((vault) => Routines.needsVisit(vault, now)),
    Effect.provideService(Global.Service, Global.make()),
    Effect.provideService(Location.Service, {
      directory: AbsolutePath.make(directory),
      project: { id: ProjectV2.ID.global, directory: AbsolutePath.make(directory) },
    }),
    Effect.provide(AppNodeBuilder.build(LayerNode.group([FSUtil.node, FileMutation.node]))),
    Effect.catchCause((cause) => Effect.logWarning("Routines lookup failed", { cause }).pipe(Effect.as(true))),
  )

export function modelChoice(value: string | undefined): CommandThreads.ModelChoice | undefined {
  const index = value?.indexOf("/") ?? -1
  if (!value || index <= 0 || index === value.length - 1) return undefined
  return { providerID: value.slice(0, index), modelID: value.slice(index + 1) }
}

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const store = yield* InstanceStore.Service
    const sessions = yield* Session.Service
    const prompts = yield* SessionPrompt.Service
    const locations = yield* LocationServiceMap.Service
    const events = yield* EventV2Bridge.Service
    const permission = yield* Permission.Service
    const scope = yield* Scope.Scope
    const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provideService(InstanceStore.Service, store),
        Effect.provideService(Session.Service, sessions),
        Effect.provideService(SessionPrompt.Service, prompts),
        Effect.provideService(LocationServiceMap.Service, locations),
        Effect.provideService(EventV2Bridge.Service, events),
        Effect.provideService(Permission.Service, permission),
      )
    const run: Routines.Run<unknown> = (routine) =>
      Effect.gen(function* () {
        const model = modelChoice(routine.model) ?? (yield* Routines.defaultModel)
        const started = yield* provide(CommandThreads.start({ prompt: routine.prompt, title: routine.name, model }))
        return { threadId: started.threadId, ...(yield* provide(started.reply)) }
      })
    yield* Routines.recoverInterrupted.pipe(
      Effect.catchCause((cause) => Effect.logWarning("Routines recovery failed", { cause })),
    )
    const tick = Effect.gen(function* () {
      const now = new Date()
      for (const directory of yield* workspaces) {
        if (!(yield* needsVisit(directory, now))) continue
        yield* store.provide({ directory }, provide(Routines.runDue({ now, run }))).pipe(
          Effect.catchCause((cause) => Effect.logWarning("Routines check failed", { cause })),
          Effect.forkIn(scope),
        )
      }
    })
    yield* tick.pipe(
      Effect.catchCause((cause) => Effect.logWarning("Routines scheduler tick failed", { cause })),
      Effect.repeat(Schedule.spaced("1 minute")),
      Effect.forkScoped,
    )
  }),
)

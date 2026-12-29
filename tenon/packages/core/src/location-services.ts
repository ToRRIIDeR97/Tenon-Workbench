import { Context, Effect, Fiber, Layer, LayerMap } from "effect"
import { AgentV2 } from "./agent"
import { AISDK } from "./aisdk"
import { Catalog } from "./catalog"
import { CommandV2 } from "./command"
import { Config } from "./config"
import { LayerNode } from "./effect/layer-node"
import { Node } from "./effect/app-node"
import { FileMutation } from "./file-mutation"
import { FileSystem } from "./filesystem"
import { FileSystemSearch } from "./filesystem/search"
import { Watcher } from "./filesystem/watcher"
import { Image } from "./image"
import { HarnessRuntime } from "./harness"
import { Integration } from "./integration"
import { Location } from "./location"
import { LocationHold } from "./location-hold"
import { LocationMutation } from "./location-mutation"
import { LocationServiceMap } from "./location-service-map"
import { PermissionV2 } from "./permission"
import { PluginV2 } from "./plugin"
import { PluginInternal } from "./plugin/internal"
import { Policy } from "./policy"
import { ProjectCopy } from "./project/copy"
import { Pty } from "./pty"
import { QuestionV2 } from "./question"
import { Reference } from "./reference"
import { ReferenceGuidance } from "./reference/guidance"
import * as SessionRunnerLLM from "./session/runner/llm"
import { SessionRunnerModel } from "./session/runner/model"
import { SessionTodo } from "./session/todo"
import { SkillV2 } from "./skill"
import { SkillGuidance } from "./skill/guidance"
import { Snapshot } from "./snapshot"
import { SystemContextBuiltIns } from "./system-context/builtins"
import { SystemContextRegistry } from "./system-context/registry"
import { BuiltInTools } from "./tool/builtins"
import { ReadToolFileSystem } from "./tool/read-filesystem"
import { ToolRegistry } from "./tool/registry"
import { ToolOutputStore } from "./tool-output-store"
import { AbsolutePath } from "./schema"
import { canonicalDirectory } from "./util/directory"

export { LocationServiceMap } from "./location-service-map"

export const LOCATION_IDLE_TTL = "15 minutes"

export const fileServices = LayerNode.group([
  Location.node,
  Policy.node,
  Config.node,
  FileSystemSearch.node,
  FileSystem.node,
  FileMutation.node,
  Watcher.node,
  Pty.node,
])

export const locationServices = LayerNode.group([
  fileServices,
  AgentV2.node,
  CommandV2.node,
  Reference.node,
  Integration.node,
  Catalog.node,
  AISDK.node,
  PluginV2.node,
  PluginInternal.node,
  ProjectCopy.node,
  ProjectCopy.refreshNode,
  SkillV2.node,
  SystemContextRegistry.node,
  SystemContextBuiltIns.node,
  LocationMutation.node,
  PermissionV2.node,
  ToolOutputStore.node,
  ToolRegistry.node,
  ToolRegistry.toolsNode,
  Image.node,
  SkillGuidance.node,
  ReferenceGuidance.node,
  SessionTodo.node,
  QuestionV2.node,
  HarnessRuntime.node,
  ReadToolFileSystem.node,
  BuiltInTools.node,
  SessionRunnerModel.node,
  Snapshot.node,
  SessionRunnerLLM.node,
])

export type LocationServices = LayerNode.Output<typeof locationServices>
export type LocationError = LayerNode.Error<typeof locationServices>
export type FileServices = LayerNode.Output<typeof fileServices>
export type FileError = LayerNode.Error<typeof fileServices>

const sharedMaps = new Map<string, Layer.Layer<LocationServiceMap.Service>>()
const targetIDs = new WeakMap<object, number>()
let nextTargetID = 0
const targetID = (target: object) => targetIDs.get(target) ?? targetIDs.set(target, ++nextTargetID).get(target)!

export function buildLocationServiceMap(
  replacements: LayerNode.Replacements = [],
): Layer.Layer<LocationServiceMap.Service> {
  const relevant = replacements.filter(([source]) => LayerNode.contains(locationServices, source))
  const key = relevant.map(([source, target]) => `${source.name}>${targetID(target)}`).join("|")
  const shared = sharedMaps.get(key)
  if (shared) return shared
  const built = makeLocationServiceMap(relevant)
  sharedMaps.set(key, built)
  return built
}

function makeLocationServiceMap(replacements: LayerNode.Replacements): Layer.Layer<LocationServiceMap.Service> {
  const fileReplacements = replacements.filter(([source]) => LayerNode.contains(fileServices, source))
  const agentReplacements = replacements.filter(([source]) => !LayerNode.contains(fileServices, source))

  const boot = <A, E>(
    node: LayerNode.Node<A, E, (typeof Node.tags.values)["location"] | undefined>,
    applied: LayerNode.Replacements,
    ref: Location.Ref,
    lease: LocationHold.Service["Service"],
  ) => {
    const location = LayerNode.hoist(node, Node.tags.values.global, applied)
    return LayerNode.compile(location.node).pipe(
      Layer.fresh,
      Layer.provide(LayerNode.compile(location.hoisted)),
      Layer.provide(Layer.succeed(LocationHold.Service, lease)),
    )
  }

  const announce = (message: string, ref: Location.Ref) =>
    Effect.logInfo(message, { directory: ref.directory, workspaceID: ref.workspaceID })

  const holding = <A, E>(map: LayerMap.LayerMap<Location.Ref, A, E>, ref: Location.Ref) => ({
    hold: () => {
      const fiber = Effect.runFork(Effect.scoped(map.contextEffect(ref).pipe(Effect.andThen(Effect.never))))
      return LocationHold.add(ref.directory, holdKey(ref), () => Effect.runFork(Fiber.interrupt(fiber)))
    },
  })

  return Layer.effect(
    LocationServiceMap.Service,
    Effect.gen(function* () {
      const files: LayerMap.LayerMap<Location.Ref, FileServices, FileError> = yield* LayerMap.make(
        (ref: Location.Ref) =>
          boot(
            fileServices,
            fileReplacements.concat([[Location.node, Location.boundNode(ref)]]),
            ref,
            holding(files, ref),
          ).pipe(Layer.tap(() => announce("booting location file services", ref))),
        { idleTimeToLive: LOCATION_IDLE_TTL },
      )
      const map: LayerMap.LayerMap<Location.Ref, LocationServices, LocationError> = yield* LayerMap.make(
        (ref: Location.Ref) =>
          Layer.unwrap(
            Effect.map(canonicalKeys(files).contextEffect(ref), (context) =>
              boot(
                locationServices,
                agentReplacements.concat([
                  [Location.node, Layer.succeed(Location.Service, Context.get(context, Location.Service))],
                  [Policy.node, Layer.succeed(Policy.Service, Context.get(context, Policy.Service))],
                  [Config.node, Layer.succeed(Config.Service, Context.get(context, Config.Service))],
                  [
                    FileSystemSearch.node,
                    Layer.succeed(FileSystemSearch.Service, Context.get(context, FileSystemSearch.Service)),
                  ],
                  [FileSystem.node, Layer.succeed(FileSystem.Service, Context.get(context, FileSystem.Service))],
                  [FileMutation.node, Layer.succeed(FileMutation.Service, Context.get(context, FileMutation.Service))],
                  [Watcher.node, Layer.succeed(Watcher.Service, Context.get(context, Watcher.Service))],
                  [Pty.node, Layer.succeed(Pty.Service, Context.get(context, Pty.Service))],
                ]),
                ref,
                holding(map, ref),
              ),
            ),
          ).pipe(Layer.tap(() => announce("booting location services", ref))),
        { idleTimeToLive: LOCATION_IDLE_TTL },
      )
      const full = canonicalKeys(map)
      const light = canonicalKeys(files)
      return Object.assign(Object.create(full), {
        files: (ref: Location.Ref) => light.get(ref),
        invalidate: (ref: Location.Ref) => full.invalidate(ref).pipe(Effect.ensuring(light.invalidate(ref))),
      })
    }),
  )
}

const holdKey = (ref: Location.Ref) => ref.workspaceID ?? ""

function canonicalKeys<I, E>(map: LayerMap.LayerMap<Location.Ref, I, E>): LayerMap.LayerMap<Location.Ref, I, E> {
  const key = (ref: Location.Ref): Location.Ref => {
    const directory = AbsolutePath.make(canonicalDirectory(ref.directory))
    return ref.workspaceID === undefined ? { directory } : { directory, workspaceID: ref.workspaceID }
  }
  return Object.assign(Object.create(map), {
    get: (ref: Location.Ref) => map.get(key(ref)),
    contextEffect: (ref: Location.Ref) => map.contextEffect(key(ref)),
    invalidate: (ref: Location.Ref) =>
      map
        .invalidate(key(ref))
        .pipe(Effect.ensuring(Effect.sync(() => LocationHold.drop(key(ref).directory, holdKey(ref))))),
  })
}

export const locationServiceMapLayer = buildLocationServiceMap()

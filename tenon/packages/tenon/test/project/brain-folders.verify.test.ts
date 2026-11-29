import { afterEach, describe, expect, test } from "bun:test"
import { NodeHttpServer, NodeServices } from "@effect/platform-node"
import { Config, Effect, Layer } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse, HttpRouter, HttpServer } from "effect/http"
import { layerWebSocketConstructorGlobal } from "effect/socket/Socket"
import { mkdirSync, writeFileSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { AppNodeBuilder } from "@tenon/core/effect/app-node-builder"
import { LayerNode } from "@tenon/core/effect/layer-node"
import { CrossSpawnSpawner } from "@tenon/core/cross-spawn-spawner"
import { Database } from "@tenon/core/database/database"
import { FileMutation } from "@tenon/core/file-mutation"
import { FSUtil } from "@tenon/core/fs-util"
import { Global } from "@tenon/core/global"
import { Location } from "@tenon/core/location"
import { LocationMutation } from "@tenon/core/location-mutation"
import { ProjectV2 } from "@tenon/core/project"
import { Ripgrep } from "@tenon/core/ripgrep"
import { AbsolutePath } from "@tenon/core/schema"
import { Workspace } from "../../src/control-plane/workspace"
import { InstanceBootstrap as InstanceBootstrapService } from "../../src/project/bootstrap-service"
import { InstanceStore } from "../../src/project/instance-store"
import { Project } from "../../src/project/project"
import { BrainProject } from "../../src/project/brain"
import { HttpApiApp } from "../../src/server/routes/instance/httpapi/server"
import { Session } from "@/session/session"
import { resetDatabase } from "../fixture/db"
import { disposeAllInstances, TestInstance, tmpdir } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

type Needs = Location.Service | LocationMutation.Service | FSUtil.Service | FileMutation.Service | Global.Service

const run = <A, E>(directory: string, data: string, effect: Effect.Effect<A, E, Needs>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(LocationMutation.locationLayer),
      Effect.provideService(Location.Service, {
        directory: AbsolutePath.make(directory),
        project: { id: ProjectV2.ID.global, directory: AbsolutePath.make(directory) },
      }),
      Effect.provide(LayerNode.compile(FSUtil.node)),
      Effect.provide(LayerNode.compile(FileMutation.node)),
      Effect.provide(Global.layerWith({ data })),
    ),
  )

describe("AC-11 and AC-13 with an existing manifest", () => {
  test("a manifest written before ignoredFolders existed still reads, and its new folders are pending", async () => {
    await using tmp = await tmpdir()
    const root = path.join(tmp.path, "Brain")
    const data = path.join(tmp.path, "data")
    mkdirSync(path.join(root, ".tenon"), { recursive: true })
    mkdirSync(path.join(root, "Projects", "Old"), { recursive: true })
    writeFileSync(path.join(root, ".tenon", "workspace.json"), JSON.stringify({ version: 1, linkedFolders: [] }))
    const result = await run(root, data, BrainProject.scan())
    expect(result).toEqual({ folders: 1, created: 0, missing: [], pending: ["Projects/Old"] })
  })

  test("a linked folder outside the workspace is still adopted while local ones wait", async () => {
    await using tmp = await tmpdir()
    const root = path.join(tmp.path, "Brain")
    const data = path.join(tmp.path, "data")
    const outside = path.join(tmp.path, "Outside")
    mkdirSync(path.join(root, "projects"), { recursive: true })
    mkdirSync(outside, { recursive: true })
    await run(root, data, BrainProject.scan())
    mkdirSync(path.join(root, "projects", "Waiting"), { recursive: true })
    const linked = await run(root, data, BrainProject.link({ folder: outside }))
    expect(linked.pending).toEqual(["projects/Waiting"])
    expect((await run(root, data, BrainProject.list())).map((project) => project.name)).toEqual(["Outside"])
  })

  test("ignoring the same folder twice keeps one entry; an empty adopt changes nothing", async () => {
    await using tmp = await tmpdir()
    const root = path.join(tmp.path, "Brain")
    const data = path.join(tmp.path, "data")
    mkdirSync(path.join(root, "projects"), { recursive: true })
    await run(root, data, BrainProject.scan())
    mkdirSync(path.join(root, "projects", "Temp"), { recursive: true })
    await run(root, data, BrainProject.ignore({ folders: ["projects/Temp"] }))
    const again = await run(root, data, BrainProject.ignore({ folders: ["projects/Temp"] }))
    expect(again.pending).toEqual([])
    const adopted = await run(root, data, BrainProject.adopt({ folders: [] }))
    expect(adopted.created).toBe(0)
    expect(await run(root, data, BrainProject.list())).toEqual([])
  })
})

const noopBootstrapLayer = Layer.succeed(
  InstanceBootstrapService.Service,
  InstanceBootstrapService.Service.of({ run: Effect.void }),
)
const appLayer = AppNodeBuilder.build(
  LayerNode.group([InstanceStore.node, Project.node, Session.node, Workspace.node, Database.node, Ripgrep.node]),
  [[InstanceStore.bootstrapNode, noopBootstrapLayer]],
)
const servedRoutes: Layer.Layer<never, Config.ConfigError, HttpServer.HttpServer> = HttpRouter.serve(
  HttpApiApp.routes,
  { disableListenLog: true, disableLogger: true },
)
const httpApiLayer = servedRoutes.pipe(
  Layer.provide(layerWebSocketConstructorGlobal),
  Layer.provideMerge(NodeHttpServer.layerTest),
  Layer.provideMerge(NodeServices.layer),
)
const it = testEffect(Layer.mergeAll(appLayer, httpApiLayer, AppNodeBuilder.build(CrossSpawnSpawner.node)))

const request = (route: string, init?: RequestInit) => {
  const url = new URL(route, "http://localhost")
  return HttpClientRequest.fromWeb(new Request(url, init)).pipe(
    HttpClientRequest.setUrl(url.pathname),
    HttpClient.execute,
  )
}
const json = <T>(response: HttpClientResponse.HttpClientResponse) =>
  response.status !== 200
    ? response.text.pipe(Effect.flatMap((text) => Effect.die(new Error(text))))
    : response.json.pipe(Effect.map((value) => value as T))

afterEach(async () => {
  await disposeAllInstances()
  await resetDatabase()
})

describe("AC-14 adopt and ignore over HTTP", () => {
  it.instance("offers, ignores and adopts folders through the second-brain routes", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const headers = { "x-opencode-directory": test.directory, "content-type": "application/json" }
      const post = (route: string, body?: unknown) =>
        request(route, { method: "POST", headers, ...(body ? { body: JSON.stringify(body) } : {}) })
      yield* post("/second-brain/projects/scan").pipe(Effect.flatMap(json<BrainProject.ScanResult>))
      yield* Effect.promise(() => mkdir(path.join(test.directory, "projects", "One"), { recursive: true }))
      yield* Effect.promise(() => mkdir(path.join(test.directory, "projects", "Two"), { recursive: true }))
      const scanned = yield* post("/second-brain/projects/scan").pipe(Effect.flatMap(json<BrainProject.ScanResult>))
      expect(scanned.pending).toEqual(["projects/One", "projects/Two"])
      const ignored = yield* post("/second-brain/projects/ignore", { folders: ["projects/Two"] }).pipe(
        Effect.flatMap(json<BrainProject.ScanResult>),
      )
      expect(ignored.pending).toEqual(["projects/One"])
      const adopted = yield* post("/second-brain/projects/adopt", { folders: ["projects/One"] }).pipe(
        Effect.flatMap(json<BrainProject.ScanResult>),
      )
      expect(adopted).toMatchObject({ created: 1, pending: [] })
      const refused = yield* post("/second-brain/projects/adopt", { folders: ["projects/Missing"] })
      expect(refused.status).toBe(400)
    }),
  )
})

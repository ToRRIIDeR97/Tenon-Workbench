import { describe, expect, test } from "bun:test"
import { Cause, Effect, Exit } from "effect"
import { mkdirSync, readFileSync, rmSync } from "node:fs"
import path from "node:path"
import { LayerNode } from "@tenon/core/effect/layer-node"
import { FileMutation } from "@tenon/core/file-mutation"
import { FSUtil } from "@tenon/core/fs-util"
import { Global } from "@tenon/core/global"
import { Location } from "@tenon/core/location"
import { LocationMutation } from "@tenon/core/location-mutation"
import { ProjectV2 } from "@tenon/core/project"
import { AbsolutePath } from "@tenon/core/schema"
import { tmpdir } from "../fixture/fixture"
import { BrainProject } from "../../src/project/brain"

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

const names = async (root: string, data: string) =>
  (await run(root, data, BrainProject.list())).map((project) => project.name).toSorted()

describe("AC-11 scan offers new folders instead of adopting them", () => {
  test("the first scan adopts, later folders are pending", async () => {
    await using tmp = await tmpdir()
    const root = path.join(tmp.path, "Brain")
    const data = path.join(tmp.path, "data")
    mkdirSync(path.join(root, "projects", "Alpha"), { recursive: true })
    expect(await run(root, data, BrainProject.scan())).toEqual({ folders: 1, created: 1, missing: [], pending: [] })

    mkdirSync(path.join(root, "projects", "Gamma"), { recursive: true })
    mkdirSync(path.join(root, "projects", "Beta"), { recursive: true })
    expect(await run(root, data, BrainProject.scan())).toEqual({
      folders: 3,
      created: 0,
      missing: [],
      pending: ["projects/Beta", "projects/Gamma"],
    })
    expect(await names(root, data)).toEqual(["Alpha"])
  })
})

describe("AC-12 adopt", () => {
  test("creates cards for pending folders only", async () => {
    await using tmp = await tmpdir()
    const root = path.join(tmp.path, "Brain")
    const data = path.join(tmp.path, "data")
    mkdirSync(path.join(root, "projects"), { recursive: true })
    await run(root, data, BrainProject.scan())
    mkdirSync(path.join(root, "projects", "Gamma"), { recursive: true })
    const adopted = await run(root, data, BrainProject.adopt({ folders: ["projects/Gamma"] }))
    expect(adopted).toMatchObject({ created: 1, pending: [] })
    expect(await names(root, data)).toEqual(["Gamma"])
  })

  test("refuses a folder that isn't pending and creates nothing", async () => {
    await using tmp = await tmpdir()
    const root = path.join(tmp.path, "Brain")
    const data = path.join(tmp.path, "data")
    mkdirSync(path.join(root, "projects", "Alpha"), { recursive: true })
    await run(root, data, BrainProject.scan())
    mkdirSync(path.join(root, "projects", "Gamma"), { recursive: true })
    for (const folder of ["projects/Alpha", "projects/Nope", "../elsewhere"]) {
      const exit = await run(root, data, Effect.exit(BrainProject.adopt({ folders: ["projects/Gamma", folder] })))
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        const error = Cause.squash(exit.cause)
        expect(error).toBeInstanceOf(BrainProject.InvalidError)
        expect((error as BrainProject.InvalidError).reason).toBe("not_pending")
      }
    }
    expect(await names(root, data)).toEqual(["Alpha"])
  })
})

describe("AC-13 ignore", () => {
  test("an ignored folder is never offered again and can still be adopted later", async () => {
    await using tmp = await tmpdir()
    const root = path.join(tmp.path, "Brain")
    const data = path.join(tmp.path, "data")
    mkdirSync(path.join(root, "projects"), { recursive: true })
    await run(root, data, BrainProject.scan())
    mkdirSync(path.join(root, "projects", "Scratch"), { recursive: true })
    const ignored = await run(root, data, BrainProject.ignore({ folders: ["projects/Scratch"] }))
    expect(ignored.pending).toEqual([])
    expect((await run(root, data, BrainProject.scan())).pending).toEqual([])
    const manifest = JSON.parse(readFileSync(path.join(root, ".tenon", "workspace.json"), "utf8"))
    expect(manifest.ignoredFolders).toEqual(["projects/Scratch"])

    await run(root, data, BrainProject.adopt({ folders: ["projects/Scratch"] }))
    expect(await names(root, data)).toEqual(["Scratch"])
    const after = JSON.parse(readFileSync(path.join(root, ".tenon", "workspace.json"), "utf8"))
    expect(after.ignoredFolders ?? []).toEqual([])
  })
})

describe("missing project folder detection", () => {
  test("reports missing local and linked folders without dropping the project card", async () => {
    await using tmp = await tmpdir()
    const root = path.join(tmp.path, "Brain")
    const data = path.join(tmp.path, "data")
    const localFolder = path.join(root, "projects", "Alpha")
    const externalFolder = path.join(tmp.path, "External")
    mkdirSync(localFolder, { recursive: true })
    mkdirSync(externalFolder, { recursive: true })
    await run(root, data, BrainProject.scan())
    await run(root, data, BrainProject.link({ folder: externalFolder }))

    const check = async (name: string) => {
      const projects = await run(root, data, BrainProject.list())
      const project = projects.find((item) => item.name === name)!
      const linked = await run(root, data, BrainProject.linkedFolders())
      const thread = await run(root, data, BrainProject.threadDirectory(project, [], linked))
      return await run(root, data, BrainProject.isFolderMissing(project, thread))
    }

    expect(await check("Alpha")).toBe(false)
    expect(await check("External")).toBe(false)

    rmSync(localFolder, { recursive: true, force: true })
    rmSync(externalFolder, { recursive: true, force: true })

    expect(await check("Alpha")).toBe(true)
    expect(await check("External")).toBe(true)
  })
})

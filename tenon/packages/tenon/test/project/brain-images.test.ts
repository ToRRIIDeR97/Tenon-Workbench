import { describe, expect, test } from "bun:test"
import { Effect, Exit } from "effect"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { LayerNode } from "@tenon/core/effect/layer-node"
import { FileMutation } from "@tenon/core/file-mutation"
import { FSUtil } from "@tenon/core/fs-util"
import { Location } from "@tenon/core/location"
import { LocationMutation } from "@tenon/core/location-mutation"
import { ProjectV2 } from "@tenon/core/project"
import { AbsolutePath } from "@tenon/core/schema"
import { tmpdir } from "../fixture/fixture"
import { BrainProject } from "../../src/project/brain"

const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 5, 6, 7, 8])
const dataUrl = (mime: string, bytes: Uint8Array) => `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`

const run = <A, E>(
  directory: string,
  effect: Effect.Effect<A, E, Location.Service | LocationMutation.Service | FSUtil.Service | FileMutation.Service>,
) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(LocationMutation.locationLayer),
      Effect.provideService(Location.Service, {
        directory: AbsolutePath.make(directory),
        project: { id: ProjectV2.ID.global, directory: AbsolutePath.make(directory) },
      }),
      Effect.provide(LayerNode.compile(FSUtil.node)),
      Effect.provide(LayerNode.compile(FileMutation.node)),
    ),
  )

describe("AC-26 Project picture", () => {
  test("an icon sits beside the card, round-trips, is replaced and removed cleanly", async () => {
    await using tmp = await tmpdir()
    const project = await run(tmp.path, BrainProject.create({ name: "Acme", outcome: "Ship it" }))
    expect(await run(tmp.path, BrainProject.readIcon(project.id))).toEqual({ dataUrl: null })
    const saved = await run(tmp.path, BrainProject.writeIcon(project.id, { dataUrl: dataUrl("image/png", png) }))
    const folder = path.join(tmp.path, project.folder)
    expect(saved.icon).toBe("icon.png")
    expect(new Uint8Array(readFileSync(path.join(folder, "icon.png")))).toEqual(png)
    expect(await run(tmp.path, BrainProject.readIcon(project.id))).toEqual({ dataUrl: dataUrl("image/png", png) })
    const replaced = await run(tmp.path, BrainProject.writeIcon(project.id, { dataUrl: dataUrl("image/jpeg", jpeg) }))
    expect(replaced.icon).toBe("icon.jpg")
    expect(existsSync(path.join(folder, "icon.png"))).toBe(false)
    const removed = await run(tmp.path, BrainProject.removeIcon(project.id))
    expect(removed.icon).toBeUndefined()
    expect(existsSync(path.join(folder, "icon.jpg"))).toBe(false)
  })

  test("the icon and the cover are separate files", async () => {
    await using tmp = await tmpdir()
    const project = await run(tmp.path, BrainProject.create({ name: "Acme", outcome: "Ship it" }))
    await run(tmp.path, BrainProject.writeCover(project.id, { dataUrl: dataUrl("image/png", png) }))
    const both = await run(tmp.path, BrainProject.writeIcon(project.id, { dataUrl: dataUrl("image/png", png) }))
    expect([both.cover, both.icon]).toEqual(["cover.png", "icon.png"])
    await run(tmp.path, BrainProject.removeIcon(project.id))
    expect((await run(tmp.path, BrainProject.readCover(project.id))).dataUrl).not.toBeNull()
  })
})

describe("AC-26 frames", () => {
  test("a frame saved with an image and changed by update persists in the card", async () => {
    await using tmp = await tmpdir()
    const project = await run(tmp.path, BrainProject.create({ name: "Acme", outcome: "Ship it" }))
    const framed = await run(
      tmp.path,
      BrainProject.writeCover(project.id, { dataUrl: dataUrl("image/png", png), frame: { x: 20, y: 80, zoom: 1.5 } }),
    )
    expect(framed.coverFrame).toEqual({ x: 20, y: 80, zoom: 1.5 })
    const moved = await run(tmp.path, BrainProject.update(project.id, { coverFrame: { x: 60, y: 10, zoom: 2 } }))
    expect(moved.coverFrame).toEqual({ x: 60, y: 10, zoom: 2 })
    const iconFramed = await run(tmp.path, BrainProject.update(project.id, { iconFrame: { x: 50, y: 50, zoom: 3 } }))
    expect(iconFramed.iconFrame).toEqual({ x: 50, y: 50, zoom: 3 })
    const card = readFileSync(path.join(tmp.path, project.folder, "project.md"), "utf8")
    expect(card).toContain("cover_frame")
    expect(card).toContain("icon_frame")
    const listed = (await run(tmp.path, BrainProject.list())).find((item) => item.id === project.id)
    expect(listed?.coverFrame).toEqual({ x: 60, y: 10, zoom: 2 })
  })

  test("a new cover without a frame resets the frame", async () => {
    await using tmp = await tmpdir()
    const project = await run(tmp.path, BrainProject.create({ name: "Acme", outcome: "Ship it" }))
    await run(
      tmp.path,
      BrainProject.writeCover(project.id, { dataUrl: dataUrl("image/png", png), frame: { x: 0, y: 0, zoom: 2 } }),
    )
    const fresh = await run(tmp.path, BrainProject.writeCover(project.id, { dataUrl: dataUrl("image/jpeg", jpeg) }))
    expect(fresh.coverFrame).toBeUndefined()
  })

  test("an out-of-range frame is rejected", async () => {
    await using tmp = await tmpdir()
    const project = await run(tmp.path, BrainProject.create({ name: "Acme", outcome: "Ship it" }))
    for (const frame of [
      { x: -1, y: 50, zoom: 1 },
      { x: 50, y: 101, zoom: 1 },
      { x: 50, y: 50, zoom: 0.5 },
      { x: 50, y: 50, zoom: 5 },
    ]) {
      const exit = await run(tmp.path, Effect.exit(BrainProject.update(project.id, { coverFrame: frame })))
      expect(Exit.isFailure(exit)).toBe(true)
    }
  })
})

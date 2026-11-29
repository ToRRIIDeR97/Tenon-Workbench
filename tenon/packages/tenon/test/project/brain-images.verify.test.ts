import { expect, test } from "bun:test"
import { Effect } from "effect"
import { readFileSync, writeFileSync } from "node:fs"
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
import { SecondBrainPaths } from "../../src/server/routes/instance/httpapi/groups/second-brain"

const gif = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0])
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

test("AC-26 a card naming a stray file as its icon, or carrying a broken frame, reads without them", async () => {
  await using tmp = await tmpdir()
  const project = await run(tmp.path, BrainProject.create({ name: "Acme", outcome: "Ship it" }))
  const file = path.join(tmp.path, project.folder, "project.md")
  const card = readFileSync(file, "utf8").replace(
    /^---\n/,
    "---\nicon: ../../secret.png\ncover_frame:\n  x: 900\n  y: 1\n  zoom: 1\n",
  )
  writeFileSync(file, card)
  const listed = (await run(tmp.path, BrainProject.list())).find((item) => item.id === project.id)
  expect(listed?.icon).toBeUndefined()
  expect(listed?.coverFrame).toBeUndefined()
  expect(await run(tmp.path, BrainProject.readIcon(project.id))).toEqual({ dataUrl: null })
})

test("AC-26 a GIF picture with a frame, then clearing the frame with update", async () => {
  await using tmp = await tmpdir()
  const project = await run(tmp.path, BrainProject.create({ name: "Acme", outcome: "Ship it" }))
  const saved = await run(
    tmp.path,
    BrainProject.writeIcon(project.id, { dataUrl: dataUrl("image/gif", gif), frame: { x: 10, y: 90, zoom: 4 } }),
  )
  expect(saved).toMatchObject({ icon: "icon.gif", iconFrame: { x: 10, y: 90, zoom: 4 } })
  const cleared = await run(tmp.path, BrainProject.update(project.id, { iconFrame: null }))
  expect(cleared.iconFrame).toBeUndefined()
  expect(cleared.icon).toBe("icon.gif")
})

test("AC-26 the icon route sits beside the cover route", () => {
  expect(SecondBrainPaths.projectIcon).toBe("/second-brain/project/icon")
})

import { describe, expect, test } from "bun:test"
import { Cause, Effect, Exit, Layer } from "effect"
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { LayerNode } from "@tenon/core/effect/layer-node"
import { FileMutation } from "@tenon/core/file-mutation"
import { FSUtil } from "@tenon/core/fs-util"
import { Global } from "@tenon/core/global"
import { Location } from "@tenon/core/location"
import { LocationMutation } from "@tenon/core/location-mutation"
import { ProjectV2 } from "@tenon/core/project"
import { AbsolutePath } from "@tenon/core/schema"
import { canSymlink, tmpdir } from "../fixture/fixture"
import { PlannerCalendar } from "../../src/planner/calendar"
import { BrainProject } from "../../src/project/brain"

const failingCreateLayer = Layer.succeed(
  FileMutation.Service,
  FileMutation.Service.of({
    create: (input) => Effect.fail(new FileMutation.TargetExistsError({ path: input.target.canonical })),
    write: (input) =>
      Effect.sync(() => {
        mkdirSync(path.dirname(input.target.canonical), { recursive: true })
        writeFileSync(input.target.canonical, input.content)
        return {
          operation: "write" as const,
          target: input.target.canonical,
          resource: input.target.resource,
          existed: existsSync(input.target.canonical),
        }
      }),
    writeTextPreservingBom: (input) =>
      Effect.sync(() => {
        mkdirSync(path.dirname(input.target.canonical), { recursive: true })
        writeFileSync(input.target.canonical, input.content)
        return {
          operation: "write" as const,
          target: input.target.canonical,
          resource: input.target.resource,
          existed: false,
        }
      }),
    writeIfUnchanged: (input) =>
      Effect.sync(() => {
        mkdirSync(path.dirname(input.target.canonical), { recursive: true })
        writeFileSync(input.target.canonical, input.content)
        return {
          operation: "write" as const,
          target: input.target.canonical,
          resource: input.target.resource,
          existed: true,
        }
      }),
    remove: (input) =>
      Effect.sync(() => {
        const existed = existsSync(input.target.canonical)
        if (existed) rmSync(input.target.canonical)
        return {
          operation: "remove" as const,
          target: input.target.canonical,
          resource: input.target.resource,
          existed,
        }
      }),
  }),
)

describe("BrainProject cards", () => {
  test("migrates v1 metadata while preserving unknown fields and the Markdown body", () => {
    const source = `---
version: 1
id: project_01ABC
type: project
title: Ship the desktop app
status: active
workspace_id: workspace_01ABC
workspace_path: C:/Projects/desktop
tags: [desktop]
updated: 2026-08-25T00:00:00.000Z
custom_field: keep-me
---
# Ship the desktop app

Release an installable beta.

## Notes

Keep this body intact.
`
    const card = BrainProject.decode(source, "projects/project_01ABC.md")

    expect(card.info.outcome).toBe("Release an installable beta.")
    expect(card.info.folder).toBe("projects/project_01ABC")
    expect(card.info.location).toEqual({ workspaceId: "workspace_01ABC", displayPath: "C:/Projects/desktop" })

    const encoded = BrainProject.encode(card.info, card.data, card.body)
    expect(encoded).toContain("version: 2")
    expect(encoded).toContain("custom_field: keep-me")
    expect(encoded).not.toContain("workspace_id:")
    expect(encoded).toContain("## Notes\n\nKeep this body intact.")
  })

  test("encode never evaluates a body that opens with a ---js block", () => {
    const card = BrainProject.decode(
      "---\nversion: 1\nid: project_01ABC\ntype: project\ntitle: Card\nstatus: active\nupdated: 2026-08-25T00:00:00.000Z\n---\nold",
      "projects/project_01ABC.md",
    )
    const body = "---js\nglobalThis.__tenonCardRan = true; ({ title: 'owned' })\n---\nhello"
    const encoded = BrainProject.encode(card.info, card.data, body)
    expect((globalThis as { __tenonCardRan?: boolean }).__tenonCardRan).toBeUndefined()
    expect(encoded.endsWith(`${body}\n`)).toBe(true)
    expect(encoded).not.toContain("title: owned")
  })

  test("projects the global calendar into one managed timeline", () => {
    const snapshot = {
      version: 2 as const,
      revision: "revision_1",
      events: [
        {
          id: "event_a",
          title: "A",
          date: "2026-08-30",
          projectId: "project_01ABC",
          source: "local" as const,
          syncState: "local" as const,
        },
        {
          id: "event_b",
          title: "B",
          date: "2026-08-30",
          projectId: "project_OTHER",
          source: "local" as const,
          syncState: "local" as const,
        },
      ],
      tasks: [],
    }

    expect(BrainProject.projectTimeline(snapshot, "project_01ABC").events.map((event) => event.id)).toEqual(["event_a"])
  })

  test("create rejects invalid names with a typed failure instead of a defect", async () => {
    await using tmp = await tmpdir()
    const directory = AbsolutePath.make(tmp.path)
    const outcome = await Effect.runPromise(
      BrainProject.create({ name: "x".repeat(201), outcome: "Ship it" }).pipe(
        Effect.provide(LocationMutation.locationLayer),
        Effect.provideService(Location.Service, { directory, project: { id: ProjectV2.ID.global, directory } }),
        Effect.provide(LayerNode.compile(FSUtil.node)),
        Effect.provide(LayerNode.compile(FileMutation.node)),
        Effect.catch((error) =>
          error instanceof BrainProject.InvalidError ? Effect.succeed("typed") : Effect.succeed("defect"),
        ),
      ),
    )
    expect(outcome).toBe("typed")
  })

  test("create rejects progress values outside 0-100 with a typed failure", async () => {
    await using tmp = await tmpdir()
    const directory = AbsolutePath.make(tmp.path)
    const existing = `---\nversion: 2\nid: project_01ABC\ntype: project\ntitle: Alpha\noutcome: Ship it\nstatus: active\nprogress_percent: 0\n---\n# Alpha\n`
    mkdirSync(path.join(tmp.path, "projects", "project_01ABC"), { recursive: true })
    writeFileSync(path.join(tmp.path, "projects", "project_01ABC", "project.md"), existing)
    const outcome = await Effect.runPromise(
      BrainProject.update("project_01ABC", { progressPercent: 101 }).pipe(
        Effect.provide(LocationMutation.locationLayer),
        Effect.provideService(Location.Service, { directory, project: { id: ProjectV2.ID.global, directory } }),
        Effect.provide(LayerNode.compile(FSUtil.node)),
        Effect.provide(LayerNode.compile(FileMutation.node)),
        Effect.catch((error) =>
          error instanceof BrainProject.InvalidError ? Effect.succeed("typed") : Effect.succeed("defect"),
        ),
      ),
    )
    expect(outcome).toBe("typed")
  })

  test("duplicate create fails without leaving an orphaned project folder", async () => {
    await using tmp = await tmpdir()
    const directory = AbsolutePath.make(tmp.path)
    const first = await Effect.runPromise(
      BrainProject.create({ name: "Alpha", outcome: "Ship it" }).pipe(
        Effect.provide(LocationMutation.locationLayer),
        Effect.provideService(Location.Service, { directory, project: { id: ProjectV2.ID.global, directory } }),
        Effect.provide(LayerNode.compile(FSUtil.node)),
        Effect.provide(LayerNode.compile(FileMutation.node)),
      ),
    )
    expect(first.name).toBe("Alpha")
    const second = await Effect.runPromiseExit(
      BrainProject.create({ name: "Alpha", outcome: "Again" }).pipe(
        Effect.provide(LocationMutation.locationLayer),
        Effect.provideService(Location.Service, { directory, project: { id: ProjectV2.ID.global, directory } }),
        Effect.provide(LayerNode.compile(FSUtil.node)),
        Effect.provide(LayerNode.compile(FileMutation.node)),
      ),
    )
    expect(Exit.isFailure(second)).toBe(true)
    expect(Exit.isFailure(second) ? Cause.squash(second.cause) : undefined).toBeInstanceOf(BrainProject.ConflictError)
    const cards = path.join(tmp.path, ".tenon", "projects")
    const folders = existsSync(cards) ? readdirSync(cards) : []
    expect(folders).toHaveLength(1)
  })

  test("a failed card create leaves no orphaned derived files", async () => {
    await using tmp = await tmpdir()
    const directory = AbsolutePath.make(tmp.path)
    const exit = await Effect.runPromiseExit(
      BrainProject.create({ name: "Alpha", outcome: "Ship it" }).pipe(
        Effect.provide(LocationMutation.locationLayer),
        Effect.provideService(Location.Service, { directory, project: { id: ProjectV2.ID.global, directory } }),
        Effect.provide(LayerNode.compile(FSUtil.node)),
        Effect.provide(failingCreateLayer),
      ),
    )
    expect(Exit.isFailure(exit)).toBe(true)
    expect(Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined).toBeInstanceOf(BrainProject.ConflictError)
    expect(existsSync(path.join(tmp.path, "projects"))).toBe(false)
  })
})

describe("BrainProject workspace threads", () => {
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

  test("ensureForWorkspace is idempotent and keeps generated names unique", async () => {
    await using tmp = await tmpdir()
    await run(tmp.path, BrainProject.create({ name: "repo", outcome: "Existing unlinked Project" }))
    const workspace = { id: "proj_repo", worktree: "/work/repo" }
    const first = await run(tmp.path, BrainProject.ensureForWorkspace(workspace))
    const second = await run(tmp.path, BrainProject.ensureForWorkspace(workspace))
    expect(first.created).toBe(true)
    expect(second.created).toBe(false)
    expect(second.project.id).toBe(first.project.id)
    expect(first.project).toMatchObject({
      name: "repo (2)",
      status: "active",
      location: { workspaceId: "proj_repo", displayPath: "/work/repo" },
    })
    expect(await run(tmp.path, BrainProject.list())).toHaveLength(2)
  })

  test("folderName keeps one safe path segment", () => {
    expect(BrainProject.folderName("a/b\\c")).toBe("a-b-c")
    expect(BrainProject.folderName("Notes. ")).toBe("Notes")
    expect(BrainProject.folderName("CON")).toBe("Project CON")
    expect(BrainProject.folderName(".hidden")).toBe("Project .hidden")
    expect(BrainProject.folderName("project_01ABC")).toBe("Project project_01ABC")
    expect(BrainProject.folderName("  ")).toBe("Project")
  })

  test("threadDirectory uses the linked Workspace, else the Project folder (created for flat cards)", async () => {
    await using tmp = await tmpdir()
    const linked = (await run(tmp.path, BrainProject.ensureForWorkspace({ id: "proj_a", worktree: "/work/a" }))).project
    const known = [{ id: "proj_a", worktree: "/work/a" }]
    expect(await run(tmp.path, BrainProject.threadDirectory(linked, known))).toMatchObject({
      kind: "workspace",
      directory: "/work/a",
    })
    expect(await run(tmp.path, BrainProject.threadDirectory(linked, []))).toMatchObject({
      kind: "folder",
      directory: path.join(tmp.path, linked.folder),
    })

    mkdirSync(path.join(tmp.path, "projects"), { recursive: true })
    writeFileSync(
      path.join(tmp.path, "projects", "project_01FLAT.md"),
      "---\nversion: 2\nid: project_01FLAT\ntitle: Flat\nstatus: active\n---\nFlat card outcome.\n",
    )
    const flat = await run(tmp.path, BrainProject.get("project_01FLAT"))
    const resolved = await run(tmp.path, BrainProject.threadDirectory(flat, known))
    expect(resolved).toMatchObject({ kind: "folder", directory: path.join(tmp.path, "projects", "project_01FLAT") })
    expect(existsSync(path.join(tmp.path, "projects", "project_01FLAT", "notes", ".gitkeep"))).toBe(true)
  })

  test("list skips stray and malformed cards, prefers the managed card, and ignores mismatched ids", async () => {
    await using tmp = await tmpdir()
    const created = await run(tmp.path, BrainProject.create({ name: "Valid", outcome: "Keep listing" }))
    const projects = path.join(tmp.path, "projects")
    mkdirSync(projects, { recursive: true })
    const card = (id: string, title: string) =>
      `---\nversion: 2\nid: ${id}\ntitle: ${title}\nstatus: active\n---\n${title} outcome.\n`
    writeFileSync(path.join(projects, "README.md"), "# Projects\n\nHand-written index.\n")
    writeFileSync(path.join(projects, "project_01BAD.md"), "---\ntitle: [unclosed\n---\nBroken\n")
    writeFileSync(path.join(projects, "project_01DUP.md"), card("project_01DUP", "Flat copy"))
    mkdirSync(path.join(projects, "project_01DUP"))
    writeFileSync(path.join(projects, "project_01DUP", "project.md"), card("project_01DUP", "Managed copy"))
    writeFileSync(path.join(projects, "project_01WRONG.md"), card("project_01OTHER", "Wrong id"))

    const listed = await run(tmp.path, BrainProject.list())
    expect(listed.map((project) => project.name).toSorted()).toEqual(["Managed copy", "Valid"])
    expect(listed.find((project) => project.id === created.id)?.name).toBe("Valid")
    const wrong = await Effect.runPromiseExit(
      BrainProject.get("project_01WRONG").pipe(
        Effect.provide(LocationMutation.locationLayer),
        Effect.provideService(Location.Service, {
          directory: AbsolutePath.make(tmp.path),
          project: { id: ProjectV2.ID.global, directory: AbsolutePath.make(tmp.path) },
        }),
        Effect.provide(LayerNode.compile(FSUtil.node)),
      ),
    )
    expect(Exit.isFailure(wrong) ? Cause.squash(wrong.cause) : undefined).toBeInstanceOf(BrainProject.NotFoundError)
  })

  test("list sorts every card before applying the cap", async () => {
    await using tmp = await tmpdir()
    const projects = path.join(tmp.path, "projects")
    mkdirSync(projects)
    const count = 1_001
    Array.from({ length: count }, (_, index) => {
      const id = `project_${String(index).padStart(5, "0")}`
      writeFileSync(
        path.join(projects, `${id}.md`),
        `---\nversion: 2\nid: ${id}\ntitle: Card ${index}\nstatus: active\nupdated_at: ${new Date(Date.UTC(2026, 0, 1) + index * 60_000).toISOString()}\n---\nOutcome.\n`,
      )
    })
    const listed = await run(tmp.path, BrainProject.list())
    expect(listed).toHaveLength(1_000)
    expect(listed[0]?.name).toBe(`Card ${count - 1}`)
    expect(listed.map((project) => project.name)).not.toContain("Card 0")
  })

  test("syncTimelines rewrites only timelines whose items changed", async () => {
    await using tmp = await tmpdir()
    const alpha = await run(tmp.path, BrainProject.create({ name: "Alpha", outcome: "A" }))
    const beta = await run(tmp.path, BrainProject.create({ name: "Beta", outcome: "B" }))
    const timeline = (id: string) =>
      PlannerCalendar.decode(
        readFileSync(path.join(tmp.path, ".tenon", "projects", id, "timeline", "calendar.json"), "utf8"),
      )
    const event = (title: string) => ({
      id: "event_a",
      title,
      date: "2026-08-30",
      projectId: alpha.id,
      source: "local" as const,
      syncState: "local" as const,
    })
    const sync = (revision: string, title: string) =>
      run(tmp.path, BrainProject.syncTimelines({ version: 2, revision, events: [event(title)], tasks: [] }))

    await sync("rev_1", "Kickoff")
    expect(timeline(alpha.id)).toMatchObject({ revision: "rev_1", events: [{ id: "event_a" }] })
    expect(timeline(beta.id)).toMatchObject({ revision: "", events: [] })

    await sync("rev_2", "Kickoff")
    expect(timeline(alpha.id).revision).toBe("rev_1")

    await sync("rev_3", "Renamed kickoff")
    expect(timeline(alpha.id)).toMatchObject({ revision: "rev_3", events: [{ title: "Renamed kickoff" }] })
    expect(timeline(beta.id).revision).toBe("")
  })

  test("syncTimelines with the previous calendar touches only Projects in either calendar", async () => {
    await using tmp = await tmpdir()
    const alpha = await run(tmp.path, BrainProject.create({ name: "Alpha", outcome: "A" }))
    const beta = await run(tmp.path, BrainProject.create({ name: "Beta", outcome: "B" }))
    const file = (id: string) => path.join(tmp.path, ".tenon", "projects", id, "timeline", "calendar.json")
    writeFileSync(file(beta.id), "damaged")
    const event = {
      id: "event_a",
      title: "Kickoff",
      date: "2026-08-30",
      projectId: alpha.id,
      source: "local" as const,
      syncState: "local" as const,
    }
    const previous = { version: 2 as const, revision: "rev_1", events: [], tasks: [] }
    const next = { version: 2 as const, revision: "rev_2", events: [event], tasks: [] }
    await run(tmp.path, BrainProject.syncTimelines(next, previous))
    expect(PlannerCalendar.decode(readFileSync(file(alpha.id), "utf8")).events).toHaveLength(1)
    expect(readFileSync(file(beta.id), "utf8")).toBe("damaged")
    await run(tmp.path, BrainProject.syncTimelines({ ...previous, revision: "rev_3" }, next))
    expect(PlannerCalendar.decode(readFileSync(file(alpha.id), "utf8")).events).toHaveLength(0)
    await run(tmp.path, BrainProject.syncTimelines({ ...previous, revision: "rev_4" }))
    expect(readFileSync(file(beta.id), "utf8")).not.toBe("damaged")
  })

  test("list reuses unchanged cards and syncTimelines skips listing when no Project is touched", async () => {
    await using tmp = await tmpdir()
    const alpha = await run(tmp.path, BrainProject.create({ name: "Alpha", outcome: "A" }))
    await run(tmp.path, BrainProject.create({ name: "Beta", outcome: "B" }))
    let cardReads = 0
    const counting = Layer.effect(
      FSUtil.Service,
      Effect.gen(function* () {
        const fs = yield* FSUtil.Service
        return FSUtil.Service.of({
          ...fs,
          readFile: (file) => {
            if (file.replaceAll("\\", "/").endsWith("/project.md")) cardReads++
            return fs.readFile(file)
          },
        })
      }),
    ).pipe(Layer.provide(LayerNode.compile(FSUtil.node)))
    const counted = <A, E>(
      effect: Effect.Effect<A, E, Location.Service | LocationMutation.Service | FSUtil.Service | FileMutation.Service>,
    ) =>
      Effect.runPromise(
        effect.pipe(
          Effect.provide(LocationMutation.locationLayer),
          Effect.provideService(Location.Service, {
            directory: AbsolutePath.make(tmp.path),
            project: { id: ProjectV2.ID.global, directory: AbsolutePath.make(tmp.path) },
          }),
          Effect.provide(counting),
          Effect.provide(LayerNode.compile(FileMutation.node)),
        ),
      )

    expect(await counted(BrainProject.list())).toHaveLength(2)
    const first = cardReads
    expect(await counted(BrainProject.list())).toHaveLength(2)
    expect(cardReads).toBe(first)

    await counted(BrainProject.update(alpha.id, { progressPercent: 40 }))
    expect((await counted(BrainProject.list())).find((project) => project.id === alpha.id)?.progressPercent).toBe(40)

    const before = cardReads
    const empty = { version: 2 as const, revision: "rev_1", events: [], tasks: [] }
    await counted(BrainProject.syncTimelines({ ...empty, revision: "rev_2" }, empty))
    expect(cardReads).toBe(before)
  })

  test("threadDirectory ignores a card location that escapes the workspace", async () => {
    await using tmp = await tmpdir()
    const project = await run(tmp.path, BrainProject.create({ name: "Escape", outcome: "E" }))
    for (const folder of ["../outside", "/", path.join(tmp.path, "..")]) {
      const resolved = await run(
        tmp.path,
        BrainProject.threadDirectory({ ...project, location: { displayPath: folder, path: folder } }),
      )
      expect(resolved).toMatchObject({ kind: "folder", directory: path.join(tmp.path, project.folder) })
    }
    const linked = path.join(path.dirname(tmp.path), "linked")
    expect(
      await run(
        tmp.path,
        BrainProject.threadDirectory({ ...project, location: { displayPath: linked, path: linked } }, [], [linked]),
      ),
    ).toMatchObject({ kind: "project", directory: linked })
  })

  test("a ---js card is rejected without running it", () => {
    const scope = globalThis as { __pwn?: number }
    expect(() => BrainProject.decode("---js\nglobalThis.__pwn=1\n---\n")).toThrow()
    expect(scope.__pwn).toBeUndefined()
  })
})

describe("BrainProject project folders", () => {
  const run = <A, E>(
    directory: string,
    data: string,
    effect: Effect.Effect<
      A,
      E,
      Location.Service | LocationMutation.Service | FSUtil.Service | FileMutation.Service | Global.Service
    >,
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
        Effect.provide(Global.layerWith({ data })),
      ),
    )
  const runExit = <A, E>(
    directory: string,
    data: string,
    effect: Effect.Effect<
      A,
      E,
      Location.Service | LocationMutation.Service | FSUtil.Service | FileMutation.Service | Global.Service
    >,
  ) => run(directory, data, Effect.exit(effect))

  const workspace = (root: string) => {
    for (const folder of [
      "Projects/Alpha",
      "Projects/Beta",
      "Projects/.hidden",
      "projects/project_01OLD",
      "development/X",
    ])
      mkdirSync(path.join(root, folder), { recursive: true })
    writeFileSync(path.join(root, "Projects", "notes.md"), "not a folder")
  }

  test("create without a location makes a visible projects/<name> folder that threads and scan use", async () => {
    await using tmp = await tmpdir()
    const root = tmp.path
    const data = path.join(tmp.path, ".data")
    mkdirSync(path.join(tmp.path, "Projects", "Taken"), { recursive: true })
    await run(root, data, BrainProject.scan())
    const alpha = await run(root, data, BrainProject.create({ name: "Alpha: v2?", outcome: "Ship it" }))
    expect(alpha.location).toEqual({ displayPath: "Projects/Alpha- v2-", path: "Projects/Alpha- v2-" })
    expect(existsSync(path.join(tmp.path, "Projects", "Alpha- v2-"))).toBe(true)
    expect(await run(root, data, BrainProject.threadDirectory(alpha))).toMatchObject({
      kind: "project",
      directory: path.join(tmp.path, "Projects", "Alpha- v2-"),
    })
    const scanned = (await run(root, data, BrainProject.list())).find((project) => project.name === "Taken")!
    await run(root, data, BrainProject.update(scanned.id, { name: "Old" }))
    const taken = await run(root, data, BrainProject.create({ name: "Taken", outcome: "Ship it" }))
    expect(taken.location?.path).toBe("Projects/Taken (2)")
    expect((await run(root, data, BrainProject.scan())).created).toBe(0)
    expect(await run(root, data, BrainProject.list())).toHaveLength(3)
  })

  test("scan gives each projects/ subfolder one card and is idempotent", async () => {
    await using tmp = await tmpdir()
    const root = path.join(tmp.path, "Brain")
    const data = path.join(tmp.path, "data")
    workspace(root)
    expect(await run(root, data, BrainProject.scan())).toEqual({ folders: 2, created: 2, missing: [], pending: [] })
    expect(existsSync(path.join(root, ".tenon", "workspace.json"))).toBe(true)
    expect(await run(root, data, BrainProject.scan())).toEqual({ folders: 2, created: 0, missing: [], pending: [] })
    const listed = await run(root, data, BrainProject.list())
    expect(listed.map((project) => project.name).toSorted()).toEqual(["Alpha", "Beta"])
    const alpha = listed.find((project) => project.name === "Alpha")!
    expect(await run(root, data, BrainProject.threadDirectory(alpha))).toMatchObject({
      kind: "project",
      directory: path.join(root, "Projects", "Alpha"),
    })
    expect(readdirSync(path.join(root, "Projects", "Alpha"))).toEqual([])
  })

  test("scan skips git worktrees of a Project and folders that only hold worktrees", async () => {
    await using tmp = await tmpdir()
    const root = path.join(tmp.path, "Brain")
    const data = path.join(tmp.path, "data")
    const projects = path.join(root, "projects")
    mkdirSync(path.join(projects, "Game", ".git"), { recursive: true })
    const worktree = (folder: string) => {
      mkdirSync(folder, { recursive: true })
      writeFileSync(path.join(folder, ".git"), `gitdir: ${path.join(projects, "Game", ".git", "worktrees", "x")}\n`)
    }
    worktree(path.join(projects, "game-worktrees", "netcode"))
    worktree(path.join(projects, "game-worktrees", "terrain"))
    worktree(path.join(projects, "game-hotfix"))
    mkdirSync(path.join(projects, "game-art", "arms"), { recursive: true })
    worktree(path.join(projects, "Mixed", "copy"))
    mkdirSync(path.join(projects, "Mixed", "docs"), { recursive: true })

    expect(await run(root, data, BrainProject.scan())).toEqual({ folders: 3, created: 3, missing: [], pending: [] })
    expect((await run(root, data, BrainProject.list())).map((project) => project.name).toSorted()).toEqual([
      "Game",
      "Mixed",
      "game-art",
    ])
  })

  test("link adds an outside folder, indexes it for AGENTS.md lookup, and unlink archives its card", async () => {
    await using tmp = await tmpdir()
    const root = path.join(tmp.path, "Brain")
    const data = path.join(tmp.path, "data")
    const outside = path.join(tmp.path, "repos", "tool")
    workspace(root)
    mkdirSync(outside, { recursive: true })
    expect(await run(root, data, BrainProject.link({ folder: outside }))).toEqual({
      folders: 3,
      created: 3,
      missing: [],
      pending: [],
    })
    expect(JSON.parse(readFileSync(path.join(data, "workspace-links.json"), "utf8"))).toEqual({ [outside]: root })
    const manifest = JSON.parse(readFileSync(path.join(root, ".tenon", "workspace.json"), "utf8"))
    expect(manifest).toEqual({ version: 1, linkedFolders: [outside] })

    const inside = await runExit(root, data, BrainProject.link({ folder: path.join(root, "development") }))
    expect(Exit.isFailure(inside) ? Cause.squash(inside.cause) : undefined).toMatchObject({
      reason: "overlaps_workspace",
    })
    const relative = await runExit(root, data, BrainProject.link({ folder: "repos/tool" }))
    expect(Exit.isFailure(relative) ? Cause.squash(relative.cause) : undefined).toMatchObject({
      reason: "invalid_folder",
    })

    await run(root, data, BrainProject.unlink({ folder: outside }))
    const tool = (await run(root, data, BrainProject.list())).find((project) => project.name === "tool")
    expect(tool?.status).toBe("archived")
    expect(JSON.parse(readFileSync(path.join(data, "workspace-links.json"), "utf8"))).toEqual({})
  })

  test("linking a folder again makes its archived card active", async () => {
    await using tmp = await tmpdir()
    const root = path.join(tmp.path, "Brain")
    const data = path.join(tmp.path, "data")
    const outside = path.join(tmp.path, "repos", "tool")
    workspace(root)
    mkdirSync(outside, { recursive: true })
    await run(root, data, BrainProject.link({ folder: outside }))
    await run(root, data, BrainProject.unlink({ folder: outside }))
    await run(root, data, BrainProject.link({ folder: outside }))
    const tools = (await run(root, data, BrainProject.list())).filter((project) => project.name === "tool")
    expect(tools).toHaveLength(1)
    expect(tools[0]?.status).toBe("active")
  })

  const deletion = (files: boolean) => {
    const prepared: string[] = []
    const trashed: string[] = []
    return {
      prepared,
      trashed,
      input: {
        files,
        workspaces: [],
        prepare: (targets: ReadonlyArray<string>) => Effect.sync(() => void prepared.push(...targets)),
        trash: (target: string) =>
          Effect.sync(() => {
            trashed.push(target)
            rmSync(target, { recursive: true })
          }),
      },
    }
  }
  const named = async (root: string, data: string, name: string) =>
    (await run(root, data, BrainProject.list())).find((project) => project.name === name)!

  test("deleting a Project but not its files keeps the folder and does not offer it again", async () => {
    await using tmp = await tmpdir()
    const root = path.join(tmp.path, "Brain")
    const data = path.join(tmp.path, "data")
    workspace(root)
    await run(root, data, BrainProject.scan())
    const alpha = await named(root, data, "Alpha")
    const work = deletion(false)
    await run(root, data, BrainProject.remove(alpha.id, work.input))
    expect(work.trashed).toEqual([path.join(root, ".tenon", "projects", alpha.id)])
    expect(existsSync(path.join(root, "Projects", "Alpha"))).toBe(true)
    expect((await run(root, data, BrainProject.list())).map((project) => project.name)).toEqual(["Beta"])
    expect(await run(root, data, BrainProject.scan())).toMatchObject({ created: 0, pending: [] })
  })

  test("deleting a Project with its files trashes the folder first, inside or outside the workspace", async () => {
    await using tmp = await tmpdir()
    const root = path.join(tmp.path, "Brain")
    const data = path.join(tmp.path, "data")
    const outside = path.join(tmp.path, "repos", "tool")
    workspace(root)
    mkdirSync(outside, { recursive: true })
    await run(root, data, BrainProject.link({ folder: outside }))
    for (const [name, folder] of [
      ["Alpha", path.join(root, "Projects", "Alpha")],
      ["tool", outside],
    ] as const) {
      const project = await named(root, data, name)
      const work = deletion(true)
      await run(root, data, BrainProject.remove(project.id, work.input))
      expect(work.trashed).toEqual([folder, path.join(root, ".tenon", "projects", project.id)])
      expect(work.prepared).toEqual(work.trashed)
      expect(existsSync(folder)).toBe(false)
    }
    expect((await run(root, data, BrainProject.list())).map((project) => project.name)).toEqual(["Beta"])
    const manifest = JSON.parse(readFileSync(path.join(root, ".tenon", "workspace.json"), "utf8"))
    expect(manifest.linkedFolders).toEqual([])
  })

  test("refuses to delete files outside the Project, of another Project, or before threads stop", async () => {
    await using tmp = await tmpdir()
    const root = path.join(tmp.path, "Brain")
    const data = path.join(tmp.path, "data")
    workspace(root)
    mkdirSync(path.join(root, "Projects", "Alpha", "nested"), { recursive: true })
    await run(root, data, BrainProject.scan())
    const alpha = await named(root, data, "Alpha")
    const beta = await named(root, data, "Beta")
    const refused = async (location: string, reason: string) => {
      await run(root, data, BrainProject.update(beta.id, { location: { displayPath: location, path: location } }))
      const work = deletion(true)
      const exit = await runExit(root, data, BrainProject.remove(beta.id, work.input))
      expect(Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined).toMatchObject({ reason })
      expect(work.trashed).toEqual([])
    }
    await refused(".tenon", "protected_folder")
    await refused("Projects", "protected_folder")
    await refused(".", "protected_folder")
    await refused("..", "protected_folder")
    await refused(tmp.path, "protected_folder")
    await refused("Projects/Alpha", "contains_project")
    if (canSymlink) {
      symlinkSync(path.join(root, "development"), path.join(root, "Projects", "Linked"), "junction")
      await refused("Projects/Linked", "protected_folder")
    }

    const work = deletion(true)
    const stopped = await runExit(
      root,
      data,
      BrainProject.remove(alpha.id, {
        ...work.input,
        prepare: () => Effect.fail(new BrainProject.InvalidError({ reason: "threads_running" })),
      }),
    )
    expect(Exit.isFailure(stopped)).toBe(true)
    expect(work.trashed).toEqual([])
    expect(await named(root, data, "Alpha")).toMatchObject({ id: alpha.id })
  })

  test("a manifest that cannot be read is never overwritten", async () => {
    await using tmp = await tmpdir()
    const root = path.join(tmp.path, "Brain")
    mkdirSync(path.join(root, ".tenon"), { recursive: true })
    writeFileSync(path.join(root, ".tenon", "workspace.json"), "{ hand edited")
    const exit = await runExit(root, path.join(tmp.path, "data"), BrainProject.scan())
    expect(Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined).toMatchObject({ reason: "invalid_manifest" })
    expect(readFileSync(path.join(root, ".tenon", "workspace.json"), "utf8")).toBe("{ hand edited")
  })

  test("instructions read, write and remove the folder's own AGENTS.md", async () => {
    await using tmp = await tmpdir()
    const data = path.join(tmp.path, "data")
    expect(await run(tmp.path, data, BrainProject.readInstructions())).toEqual({
      path: path.join(tmp.path, "AGENTS.md"),
      content: null,
    })
    expect((await run(tmp.path, data, BrainProject.writeInstructions({ content: "Be brief." }))).content).toBe(
      "Be brief.",
    )
    expect((await run(tmp.path, data, BrainProject.removeInstructions())).content).toBeNull()
  })

  test("a hand-edited manifest cannot claim the workspace, a root or the home folder", async () => {
    await using tmp = await tmpdir()
    const root = path.join(tmp.path, "Brain")
    const data = path.join(tmp.path, "data")
    const home = path.join(tmp.path, "home")
    mkdirSync(home, { recursive: true })
    mkdirSync(path.join(root, ".tenon"), { recursive: true })
    mkdirSync(data, { recursive: true })
    const index = path.join(data, "workspace-links.json")
    writeFileSync(index, JSON.stringify({ "/somewhere": "/other" }, null, 2) + "\n")
    for (const linkedFolders of [["."], ["/"], [home], [tmp.path], [root]]) {
      writeFileSync(path.join(root, ".tenon", "workspace.json"), JSON.stringify({ version: 1, linkedFolders }))
      const result = await run(root, data, BrainProject.scan().pipe(Effect.provide(Global.layerWith({ data, home }))))
      expect(result.created).toBe(0)
      expect(JSON.parse(readFileSync(index, "utf8"))).toEqual({ "/somewhere": "/other" })
    }
    const refused = await runExit(
      root,
      data,
      BrainProject.link({ folder: home }).pipe(Effect.provide(Global.layerWith({ data, home }))),
    )
    expect(Exit.isFailure(refused) ? Cause.squash(refused.cause) : undefined).toMatchObject({
      reason: "protected_folder",
    })
  })

  test("a folder another workspace links keeps its index entry", async () => {
    await using tmp = await tmpdir()
    const root = path.join(tmp.path, "Brain")
    const data = path.join(tmp.path, "data")
    const outside = path.join(tmp.path, "repos", "shared")
    const other = path.join(tmp.path, "Other")
    mkdirSync(path.join(root, ".tenon"), { recursive: true })
    mkdirSync(outside, { recursive: true })
    mkdirSync(data, { recursive: true })
    const index = path.join(data, "workspace-links.json")
    writeFileSync(index, JSON.stringify({ [outside]: other }))
    writeFileSync(path.join(root, ".tenon", "workspace.json"), JSON.stringify({ version: 1, linkedFolders: [outside] }))
    await run(root, data, BrainProject.scan())
    expect(JSON.parse(readFileSync(index, "utf8"))).toEqual({ [outside]: other })
  })

  test("a manifest path that cannot be read as a file is never replaced", async () => {
    await using tmp = await tmpdir()
    const root = path.join(tmp.path, "Brain")
    mkdirSync(path.join(root, ".tenon", "workspace.json"), { recursive: true })
    const exit = await runExit(root, path.join(tmp.path, "data"), BrainProject.scan())
    expect(Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined).toMatchObject({
      reason: "manifest_unreadable",
    })
    expect(readdirSync(path.join(root, ".tenon", "workspace.json"))).toEqual([])
  })

  test.skipIf(!canSymlink)("an AGENTS.md symlinked outside the folder is not read", async () => {
    await using tmp = await tmpdir()
    const root = path.join(tmp.path, "Brain")
    mkdirSync(root, { recursive: true })
    writeFileSync(path.join(tmp.path, "secret.txt"), "outside")
    symlinkSync(path.join(tmp.path, "secret.txt"), path.join(root, "AGENTS.md"))
    const exit = await runExit(root, path.join(tmp.path, "data"), BrainProject.readInstructions())
    expect(Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined).toMatchObject({
      reason: "outside_workspace",
    })
  })
})

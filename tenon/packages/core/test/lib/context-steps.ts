import fs from "node:fs/promises"
import path from "node:path"
import { sql } from "drizzle-orm"
import { DateTime, Effect, Exit, Layer, Cause } from "effect"
import { AgentV2 } from "@tenon/core/agent"
import { ChatDisplay } from "@tenon/core/chat-display"
import { Database } from "@tenon/core/database/database"
import { AppNodeBuilder } from "@tenon/core/effect/app-node-builder"
import { LayerNode } from "@tenon/core/effect/layer-node"
import { EventV2 } from "@tenon/core/event"
import { Global } from "@tenon/core/global"
import { InstructionContext } from "@tenon/core/instruction-context"
import { Location } from "@tenon/core/location"
import { Reference } from "@tenon/core/reference"
import { ReferenceGuidance } from "@tenon/core/reference/guidance"
import { AbsolutePath } from "@tenon/core/schema"
import { SessionContextEpoch } from "@tenon/core/session/context-epoch"
import { SessionEvent } from "@tenon/core/session/event"
import { SessionHistory } from "@tenon/core/session/history"
import { SessionMessage } from "@tenon/core/session/message"
import { SessionProjector } from "@tenon/core/session/projector"
import { SessionSchema } from "@tenon/core/session/schema"
import { SkillV2 } from "@tenon/core/skill"
import { SkillGuidance } from "@tenon/core/skill/guidance"
import { SystemContext } from "@tenon/core/system-context"
import { SystemContextBuiltIns } from "@tenon/core/system-context/builtins"
import { SystemContextRegistry } from "@tenon/core/system-context/registry"
import { location } from "../fixture/location"
import { tmpdir } from "../fixture/tmpdir"
import { randomFrom } from "./generate-thread-steps"

type Entry = string | null | { size: number } | { link: string } | { folder: true } | { hex: string }
type Named = { name: string; description: string }
type Step = {
  now: number
  date: string
  files: Record<string, Entry>
  directory: string
  project: string
  delegate: boolean
  projectFiles: boolean
  git: boolean
  skills: Named[] | null
  references: (Named & { path: string })[]
  compaction: boolean
  snapshot?: string
}

const sessionID = SessionSchema.ID.make("ses_one")
const folders = [
  "/work",
  "/work/app",
  "/work/app/deep",
  "/work/app/..odd",
  "/other",
  "/linked",
  "/linked/sub",
  "/missing/here",
]
const files = folders.slice(0, -1).flatMap((folder) => [`${folder}/AGENTS.md`, `${folder}/DELEGATE.md`])
const names = ["zeta", "Alpha", "alpha", "é", "10", "9", "a-b", "a_b"]
const texts = ["Be precise.", "", "two\n\nlines\n", "<b> & é 🧵", "\u{feff}marked"]
const snapshots = [
  "{}",
  '{"core/date":{"value":3}}',
  '{"core/date":{"value":"Mon Jan 01 2024"},"extra/one":{"value":[1],"removed":"One is gone."}}',
  '{"extra/two":{"value":1,"removed":"Two is gone."},"extra/one":{"value":1,"removed":"One is gone."}}',
  '{"extra/one":{"value":1}}',
  '{"Bad/key":{"value":1}}',
  '{"core/date":{"value":"x","removed":""}}',
  '{"core/skill-guidance":{"value":[{"name":"a"}],"removed":"x"}}',
  '{"core/instructions":{"value":[],"removed":"Old text."}}',
]

function generate(seed: number, length: number) {
  const random = randomFrom(seed)
  const chance = (odds: number) => random() < odds
  const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)] as T
  const some = <T>(list: readonly T[], odds: number) => list.filter(() => chance(odds))
  const text = () => `${pick(texts)}${Math.floor(random() * 3)}`
  const entry = (): Entry => {
    if (chance(0.7)) return text()
    return pick<Entry>([
      null,
      null,
      null,
      { size: 262145 },
      { link: pick(files) },
      { folder: true },
      { hex: "61ff62e282" },
    ])
  }
  const named = () => some(names, 0.3).map((name) => ({ name, description: text() }))
  const change = (odds: number) => {
    const changed: Record<string, Entry> = {}
    for (const file of [...files, "/config/AGENTS.md"]) if (chance(odds)) changed[file] = entry()
    for (const folder of ["/work", "/work/app"])
      if (chance(odds / 3)) changed[`${folder}/.tenon/workspace.json`] = pick(["{}", "{}", null])
    if (chance(odds / 2))
      changed["/data/workspace-links.json"] = pick([
        '{"$ROOT/linked":"$ROOT/work"}',
        '{"$ROOT/linked":"$ROOT/work","$ROOT/linked/sub":"$ROOT/other","$ROOT/work":3}',
        '{"$ROOT/work/app/":"$ROOT/other"}',
        "null",
        "not json",
        null,
      ])
    return changed
  }
  let now = 1_790_000_000_000
  let current = {
    directory: pick(folders),
    project: pick(folders),
    delegate: chance(0.5),
    projectFiles: chance(0.9),
    git: chance(0.5),
    skills: named() as Named[] | null,
    references: named().map((item) => ({ ...item, path: `/${item.name}` })),
  }
  return Array.from({ length }, (_, index): Step => {
    now += chance(0.15) ? 86_400_000 : 1000
    if (chance(0.12)) current = { ...current, directory: pick(folders), project: pick(["/work", "/linked", "/other"]) }
    if (chance(0.05)) current = { ...current, projectFiles: !current.projectFiles }
    if (chance(0.05)) current = { ...current, delegate: !current.delegate }
    if (chance(0.15)) current = { ...current, skills: chance(0.2) ? null : named() }
    if (chance(0.15)) current = { ...current, references: named().map((item) => ({ ...item, path: `/${item.name}` })) }
    return {
      ...current,
      now,
      date: new Date(now).toDateString(),
      files: index === 0 ? change(0.6) : chance(0.5) ? change(0.2) : {},
      compaction: index > 0 && chance(0.1),
      ...(index > 0 && chance(0.05) ? { snapshot: pick(snapshots) } : {}),
    }
  })
}

const scripted = (() => {
  const step = (directory: string, project: string, files: Step["files"], more: Partial<Step> = {}): Step => ({
    now: 1_790_000_000_000,
    date: "Mon Sep 21 2026",
    files,
    directory,
    project,
    delegate: false,
    projectFiles: true,
    git: false,
    skills: null,
    references: [],
    compaction: false,
    ...more,
  })
  const link = (target: string) => ({ link: target })
  const links = "/data/workspace-links.json"
  return [
    [
      step("/work/app", "/work", { "/work/AGENTS.md": "root", "/work/app/AGENTS.md": link("/other/secret.md") }),
      step("/work/app", "/work", { "/other/secret.md": "outside" }),
      step("/work/app", "/work", { "/work/app/AGENTS.md": link("/work/AGENTS.md") }),
      step("/other", "/work", { "/other/AGENTS.md": "not in the project" }),
    ],
    [
      step("/other", "/other", { "/config/AGENTS.md": link("/other/AGENTS.md"), "/other/AGENTS.md": "once" }),
      step(
        "/other",
        "/other",
        { "/other/DELEGATE.md": link("/work/secret.md"), "/work/secret.md": "outside" },
        {
          delegate: true,
        },
      ),
      step("/other", "/other", { "/other/DELEGATE.md": "helper" }, { delegate: true }),
    ],
    [
      step("/linked/sub", "/linked", {
        [links]: '{"$ROOT/linked":"$ROOT/work"}',
        "/linked/sub/AGENTS.md": link("/other/secret.md"),
        "/other/secret.md": "outside",
        "/linked/AGENTS.md": "linked",
        "/work/AGENTS.md": "workspace",
      }),
      step("/linked/sub", "/linked", { "/linked/AGENTS.md": link("/other/secret.md") }),
      step("/linked/sub", "/linked", { "/work/AGENTS.md": link("/other/secret.md") }),
    ],
    [
      step("/work/app/..odd", "/work/app", {
        [links]: '{"$ROOT/work/app":"$ROOT/other"}',
        "/other/AGENTS.md": "other",
      }),
      step("/work/app/deep", "/work/app", {}),
    ],
    [
      step("/other", "/other", { "/other/AGENTS.md": "first" }),
      step("/other", "/other", { "/other/AGENTS.md": { size: 262145 } }, { compaction: true }),
      step("/other", "/other", { "/other/AGENTS.md": { size: 262144 } }),
      step("/other", "/other", { "/other/AGENTS.md": "last" }),
    ],
  ]
})()

async function place(root: string, target: string, entry: Entry) {
  const file = path.join(root, target)
  await fs.rm(file, { recursive: true, force: true })
  if (entry === null) return
  await fs.mkdir(path.dirname(file), { recursive: true })
  if (typeof entry === "string") return fs.writeFile(file, entry.replaceAll("$ROOT", root))
  if ("size" in entry) return fs.writeFile(file, "x".repeat(entry.size))
  if ("hex" in entry) return fs.writeFile(file, Buffer.from(entry.hex, "hex"))
  if ("link" in entry) return fs.symlink(path.join(root, entry.link), file)
  return fs.mkdir(file)
}

const agent = AgentV2.Info.empty(AgentV2.ID.make("build"))
const chat = ChatDisplay.abilities("native")

function load(root: string, step: Step) {
  const at = (target: string) => AbsolutePath.make(path.join(root, target))
  const layer = AppNodeBuilder.build(
    LayerNode.group([
      SystemContextBuiltIns.node,
      SystemContextRegistry.node,
      InstructionContext.node,
      SkillGuidance.node,
      ReferenceGuidance.node,
    ]),
    [
      [Global.node, Global.layerWith({ config: at("/config"), data: at("/data") })],
      [
        Location.node,
        Layer.succeed(
          Location.Service,
          Location.Service.of(
            location(
              { directory: at(step.directory) },
              {
                projectDirectory: at(step.project),
                ...(step.git ? { vcs: { type: "git" as const, store: at("/.git") } } : {}),
              },
            ),
          ),
        ),
      ],
      [
        SkillV2.node,
        Layer.mock(SkillV2.Service, {
          list: () =>
            Effect.succeed(
              (step.skills ?? []).map((skill) =>
                SkillV2.Info.make({ ...skill, location: AbsolutePath.make("/skill"), content: "" }),
              ),
            ),
        }),
      ],
      [
        Reference.node,
        Layer.mock(Reference.Service, {
          list: () =>
            Effect.succeed(
              step.references.map((reference) => {
                const target = { path: AbsolutePath.make(reference.path), description: reference.description }
                return new Reference.Info({
                  name: reference.name,
                  ...target,
                  source: Reference.LocalSource.make({ type: "local", ...target }),
                })
              }),
            ),
        }),
      ],
    ],
  )
  return Effect.gen(function* () {
    const registry = yield* SystemContextRegistry.Service
    const skills = yield* SkillGuidance.Service
    const references = yield* ReferenceGuidance.Service
    return SystemContext.combine([
      yield* registry.load(),
      yield* skills.load({ id: agent.id, info: step.skills ? agent : undefined }),
      yield* references.load(),
    ])
  }).pipe(
    Effect.provideService(InstructionContext.Role, step.delegate ? "delegate" : "lead"),
    Effect.provide(layer),
    Effect.scoped,
  )
}

function plain(root: string, text: string) {
  return text
    .replaceAll(chat, "$CHAT")
    .replaceAll(JSON.stringify(chat).slice(1, -1), "$CHAT")
    .replaceAll("x".repeat(262144), "$LONG")
    .replaceAll(root, "$ROOT")
    .replaceAll(`Platform: ${process.platform}`, "Platform: $PLATFORM")
}

const runCase = Effect.fnUntraced(function* (steps: Step[]) {
  const { db } = yield* Database.Service
  const events = yield* EventV2.Service
  const tmp = yield* Effect.acquireRelease(
    Effect.promise(() => tmpdir()),
    (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
  )
  const root = tmp.path
  for (const table of ["event_sequence", "event", "project"]) yield* db.run(sql.raw(`DELETE FROM ${table}`))
  yield* db.run(
    sql`INSERT INTO project (id, worktree, sandboxes, time_created, time_updated) VALUES ('project', '/work', '[]', 1, 1)`,
  )
  yield* db.run(
    sql`INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated) VALUES ('ses_one', 'project', '', '', '', '', 1, 1)`,
  )
  yield* db.run(sql`INSERT INTO event_sequence (aggregate_id, seq) VALUES ('ses_one', 0)`)
  yield* Effect.promise(async () => {
    for (const folder of folders.slice(0, -1)) await fs.mkdir(path.join(root, folder), { recursive: true })
  })
  const results: unknown[] = []
  for (const step of steps) {
    yield* Effect.promise(async () => {
      for (const [target, entry] of Object.entries(step.files)) await place(root, target, entry)
    })
    const realNow = Date.now
    const flag = process.env.TENON_DISABLE_PROJECT_CONFIG
    Date.now = () => step.now
    if (!step.projectFiles) process.env.TENON_DISABLE_PROJECT_CONFIG = "true"
    const exit = yield* Effect.gen(function* () {
      if (step.snapshot) yield* db.run(sql`UPDATE session_context_epoch SET snapshot = ${step.snapshot}`)
      if (step.compaction)
        yield* events.publish(SessionEvent.Compaction.Ended, {
          sessionID,
          messageID: SessionMessage.ID.create(),
          timestamp: yield* DateTime.now,
          reason: "auto",
          text: "",
          recent: "",
        })
      return yield* SessionContextEpoch.prepare(db, events, load(root, step), sessionID)
    }).pipe(Effect.exit)
    Date.now = realNow
    if (flag === undefined) delete process.env.TENON_DISABLE_PROJECT_CONFIG
    const row = yield* db.get<{ snapshot: string }>(sql`SELECT snapshot FROM session_context_epoch`)
    const error = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined
    results.push({
      ...(Exit.isSuccess(exit)
        ? { baseline: plain(root, exit.value.baseline), seq: exit.value.baselineSeq }
        : { error: error instanceof SystemContext.InitializationBlocked ? error.keys.join(",") : "failed" }),
      snapshot: row ? plain(root, row.snapshot) : null,
    })
  }
  const messages = (yield* SessionHistory.load(db, sessionID)).flatMap((message) =>
    message.type === "system" ? [plain(root, message.text)] : [],
  )
  return { steps, results, messages }
}, Effect.scoped)

export async function contextCases(seed: number, count: number, length: number, write: (line: string) => void) {
  const layer = AppNodeBuilder.build(LayerNode.group([Database.node, EventV2.node, SessionProjector.node]))
  write(JSON.stringify((["harness", "native", "reply"] as const).map(ChatDisplay.abilities)))
  await Effect.gen(function* () {
    for (const steps of scripted) write(JSON.stringify(yield* runCase(steps)))
    for (let index = 0; index < count; index++) write(JSON.stringify(yield* runCase(generate(seed + index, length))))
  }).pipe(Effect.provide(layer), Effect.runPromise)
}

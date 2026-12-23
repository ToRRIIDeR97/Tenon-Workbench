import { Effect, Layer, References } from "effect"
import fs from "node:fs/promises"
import path from "node:path"
import { Agent } from "@/agent/agent"
import { Config } from "@/config/config"
import { InstanceRef } from "@/effect/instance-ref"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Permission } from "@/permission"
import { MessageID, SessionID } from "@/session/schema"
import { Skill } from "@/skill"
import { SkillTool } from "@/tool/skill"
import { Truncate } from "@/tool/truncate"
import { AppNodeBuilder } from "@tenon/core/effect/app-node-builder"
import { LayerNode } from "@tenon/core/effect/layer-node"
import { EventV2 } from "@tenon/core/event"
import { Global } from "@tenon/core/global"
import { Ripgrep } from "@tenon/core/ripgrep"
import { randomFrom } from "../../../core/test/lib/generate-thread-steps"
import { TestConfig } from "../fixture/config"

type Case = {
  files: Record<string, string>
  directory: string
  worktree: string
  external: boolean
  claude: boolean
  trusted: boolean
  configFolders: string[]
  paths: string[]
  rules: Record<string, "allow" | "ask" | "deny">
  ask: string[]
}

const roots = [
  "home/.claude/skills",
  "home/.agents/skills",
  "home/.agents/skills/.dotted",
  "work/.claude/skills",
  "work/app/.agents/skills",
  "work/app/.claude/skills/deep/er",
  "work/.agents/skills",
  ".agents/skills",
  "work/app/.tenon/skill",
  "work/app/.tenon/skills",
  "work/app/.tenon/skills/.dotted",
  "work/app/.tenon/other",
  "config/skills",
  "work/extra",
  "work/app/extra",
  "home/more",
  "store/skills",
]
const extras = ["notes.md", "scripts/run.sh", ".hidden/x", "a & b.txt", ".git/HEAD", "deep/SKILL.txt"]

function generate(seed: number): Case {
  const random = randomFrom(seed)
  const chance = (odds: number) => random() < odds
  const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)] as T
  const files: Record<string, string> = {}
  const names: string[] = []
  roots
    .filter(() => chance(0.6))
    .forEach((root, index) => {
      const folder = `${root}${chance(0.15) ? "" : `/${pick(["one", "two", "Zed", "é"])}`}`
      const name = `${pick(["a", "B", "é", "z y", "x:y", "<t>", "12"])}${index}`
      names.push(name)
      const ending = chance(0.2) ? "\r\n" : "\n"
      const title = pick([`name: ${name}`, `name: "${name}"`, `name: '${name}'`, `name : ${name}`, `name:${name}`])
      const described = pick([
        "description: Does things",
        "description: Use when: asked",
        "description: Use when: asked: twice   ",
        "description:   it's: fine",
        "description: |\n  two\n  lines",
        "description: >\n  folded: here\n  lines",
        "description: 4",
        "description:",
        'description: "a: b"',
        "description: # none",
        "description: [a: b, c: d]",
        "description: {a",
        "  description: x",
        "",
      ])
      const more = chance(0.6)
        ? ""
        : pick(["# note: this", "other: a: b", "other: [", "tags:\n  - one: 1\n  - two", "\tx: y: z", "@bad"])
      const lines = chance(0.5) ? [title, described, more] : [more, described, title]
      const block = lines.filter(Boolean).join("\n").replaceAll("\n", ending)
      const body = pick(["# Body\n", "", "\n\n  text\n---\nmore\n\n", "\u00a0spaced\ufeff\n", "<b>&amp;</b>"])
      const odd = chance(0.2)
      const open = odd ? pick(["---yaml", "--- ", "----", "", "\ufeff---", "---js", "---toml"]) : "---"
      const close = odd ? pick(["---", "--- ", "----", "..."]) : "---"
      files[`${folder}/SKILL.md`] = chance(0.03) ? "" : `${open}${ending}${block}${ending}${close}${ending}${body}`
      for (const extra of extras) if (chance(0.3)) files[`${folder}/${extra}`] = "x"
    })
  return {
    files,
    directory: pick(["$ROOT/work/app", "$ROOT/work", "$ROOT/work/app/deep"]),
    worktree: pick(["$ROOT/work", "$ROOT/work", "$ROOT/work/app", "$ROOT"]),
    external: chance(0.85),
    claude: chance(0.7),
    trusted: chance(0.6),
    configFolders: ["$ROOT/config", "$ROOT/work/app/.tenon", "$ROOT/none"].filter(() => chance(0.8)),
    paths: [
      "extra",
      "./extra",
      "~/more",
      "$ROOT/work/extra",
      "missing",
      "~",
      "../extra/",
      "linked",
      "$ROOT/work/extra/one/SKILL.md",
    ].filter(() => chance(0.3)),
    rules: Object.fromEntries(
      ["*", "a*", "customize-tenon", "*1"]
        .filter(() => chance(0.3))
        .map((rule) => [rule, pick(["allow", "ask", "deny"])]),
    ),
    ask: [...names.filter(() => chance(0.5)), "missing", "customize-tenon"],
  }
}

const run = Effect.fnUntraced(function* (input: Case) {
  const tmp = yield* Effect.acquireRelease(
    Effect.promise(() => fs.mkdtemp("/tmp/tenon-skills-")),
    (tmp) => Effect.promise(() => fs.rm(tmp, { recursive: true, force: true })),
  )
  const root = yield* Effect.promise(() => fs.realpath(tmp))
  const fill = <T>(value: T): T => JSON.parse(JSON.stringify(value).replaceAll("$ROOT", root))
  const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value).replaceAll(root, "$ROOT"))
  yield* Effect.promise(async () => {
    for (const [file, text] of Object.entries(input.files)) {
      await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true })
      await fs.writeFile(path.join(root, file), text)
    }
    for (const folder of ["home", "store/skills", "work/app", "config"])
      await fs.mkdir(path.join(root, folder), { recursive: true })
    await fs.symlink(path.join(root, "store/skills"), path.join(root, "work/app/linked"))
    await fs.symlink(path.join(root, "store/skills"), path.join(root, "home/.agents-link"))
  })
  const { directory, worktree, external, claude, trusted, configFolders, paths, rules, ask } = fill(input)
  const problems: string[] = []
  const layer = AppNodeBuilder.build(LayerNode.group([Skill.node, Ripgrep.node, Truncate.node]), [
    [
      Config.node,
      Layer.succeed(
        Config.Service,
        TestConfig.make({
          get: () => Effect.succeed({ skills: { paths } }),
          directories: () => Effect.succeed(configFolders),
          trust: () => Effect.succeed({ trusted, root: worktree } as Config.TrustStatus),
        }),
      ),
    ],
    [
      EventV2Bridge.node,
      Layer.mock(EventV2Bridge.Service, {
        publish: ((_: unknown, data: { error: { data: { message: string } } }) =>
          Effect.sync(() => void problems.push(data.error.data.message))) as unknown as EventV2.Interface["publish"],
      }),
    ],
    [Global.node, Global.layerWith({ home: path.join(root, "home") })],
    [RuntimeFlags.node, RuntimeFlags.layer({ disableExternalSkills: !external, disableClaudeCodeSkills: !claude })],
  ]).pipe(
    Layer.merge(Layer.mock(Agent.Service, { get: () => Effect.succeed({ permission: [] } as unknown as Agent.Info) })),
  )
  return yield* Effect.gen(function* () {
    const service = yield* Skill.Service
    const tool = yield* (yield* SkillTool).init()
    const list = yield* service.all()
    const allowed = yield* service.available({ permission: Permission.fromConfig({ skill: rules }) } as never)
    const loaded: unknown[] = []
    for (const name of ask) {
      const asks: unknown[] = []
      const result = yield* tool
        .execute(
          { name },
          {
            sessionID: SessionID.make("ses_one"),
            messageID: MessageID.make("msg_one"),
            agent: "build",
            abort: new AbortController().signal,
            messages: [],
            metadata: () => Effect.void,
            ask: (request) => Effect.sync(() => void asks.push(request)),
          },
        )
        .pipe(Effect.catchDefect((error) => Effect.succeed({ error: (error as Error).message })))
      loaded.push({ result: "output" in result ? { ...result, output: sorted(result.output) } : result, asks })
    }
    const builtIn = (skill: Skill.Info) => skill.location === "<built-in>"
    const results = {
      list: list
        .map((skill) => (builtIn(skill) ? { ...skill, content: skill.content.length } : skill))
        .toSorted((a, b) => (a.name < b.name ? -1 : 1)),
      folders: (yield* service.dirs()).toSorted(),
      problems: problems.toSorted(),
      allowed: allowed.map((skill) => skill.name),
      short: Skill.fmt(allowed, { verbose: false }),
      long: Skill.fmt(allowed, { verbose: true }),
      loaded,
    }
    return { ...input, results: plain(results) }
  }).pipe(
    Effect.provide(layer),
    Effect.provideService(References.MinimumLogLevel, "None"),
    Effect.provideService(InstanceRef, { directory, worktree, project: { id: "global" } as never }),
  )
}, Effect.scoped)

function sorted(output: string) {
  const [head, tail] = output.split("<skill_files>\n") as [string, string]
  if (head.includes("Base directory for this skill: .\n")) return "$BUILT_IN"
  const [files, end] = tail.split("\n</skill_files>") as [string, string]
  return `${head}<skill_files>\n${files.split("\n").toSorted().join("\n")}\n</skill_files>${end}`
}

export async function skillCases(seed: number, count: number, write: (line: string) => void) {
  for (let index = 0; index < count; index++)
    write(JSON.stringify(await Effect.runPromise(run(generate(seed + index)))))
}

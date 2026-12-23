import { Effect, Layer } from "effect"
import fs from "node:fs/promises"
import path from "node:path"
import { Config } from "@/config/config"
import { InstanceRef } from "@/effect/instance-ref"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Instruction } from "@/session/instruction"
import { MessageID } from "@/session/schema"
import { AppNodeBuilder } from "@tenon/core/effect/app-node-builder"
import { Global } from "@tenon/core/global"
import { SessionV1 } from "@tenon/core/v1/session"
import { randomFrom } from "../../../core/test/lib/generate-thread-steps"
import { TestConfig } from "../fixture/config"

type Step = {
  files: Record<string, string | null>
  read?: { file: string; message: string; loaded: unknown[] }
  clear?: string
}
type Case = {
  directory: string
  worktree: string
  claude: boolean
  project: boolean
  instructions?: string[]
  steps: Step[]
}

const folders = ["", "work", "work/app", "work/app/deep", "work/app/deep/er", "work/app-two", "linked", "linked/sub"]
const names = ["AGENTS.md", "AGENTS.md", "CLAUDE.md", "CONTEXT.md"]
const rules = [
  "work/rules/a.md",
  "work/rules/.b.md",
  "work/rules/c.txt",
  "work/rules/deep/d.md",
  "work/rules/.hidden/e.md",
  "work/app/rules/a.md",
  "work/app/rules/[x].md",
  "config/rules/a.md",
  "home/notes/a.md",
  "home/notes/.b.md",
  "home/notes/ab.md",
]
const patterns = [
  "rules/a.md",
  "./rules/a.md",
  "../rules/a.md",
  "rules/*.md",
  "rules/?.md",
  "rules/**",
  "rules/**/*.md",
  "**/a.md",
  "../work/**/a.md",
  "rules/**/a.md",
  "rules/**/to/*.md",
  "**/rules/../rules/*.md",
  "rules/{deep/,}*.md",
  "**",
  "rules/{a,c}.{md,txt}",
  "{rules,app}/a.md",
  "rules/{a}.md",
  "rules/[a-b].md",
  "rules/[!a].txt",
  "rules/[x].md",
  "rules/[",
  "rules/*/d.md",
  "rules/.*",
  "rules/to/a.md",
  "rules/*/a.md",
  "rules/",
  "rules",
  "missing/*.md",
  "rules//a.md",
  "$ROOT/work/rules/*.md",
  "$ROOT/work/rules/a.md",
  "$ROOT/home/notes/{a,ab}.md",
  "~/notes/*.md",
  "~/notes/a.md",
  "$ROOT/home/notes/.*",
  "rules/a.md/",
  "**/AGENTS.md",
  "app/AGENTS.md",
  "AGENTS.md",
  "",
]

function generate(seed: number, length: number): Case {
  const random = randomFrom(seed)
  const chance = (odds: number) => random() < odds
  const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)] as T
  const content = () => pick(["one", "\ufefftwo\r\n", "", "three é 🧵\n"])
  const file = () => path.posix.join(pick(folders), pick(names))
  const files: Step["files"] = {}
  for (const rule of rules) if (chance(0.7)) files[rule] = content()
  for (let index = 0; index < 5; index++) if (chance(0.7)) files[file()] = content()
  const focused = chance(0.5)
  const near = ["work/app/AGENTS.md", "work/app/deep/AGENTS.md", "work/app/deep/er/CONTEXT.md"]
  if (focused) for (const item of near) if (chance(0.9)) files[item] = pick(["one", "two"])
  if (chance(0.4)) files["config/AGENTS.md"] = content()
  if (chance(0.4)) files["home/.claude/CLAUDE.md"] = content()
  if (chance(0.15)) files[pick(["work/.tenon/workspace.json", "work/app/.tenon/workspace.json"])] = "{}"
  if (chance(0.3))
    files["data/workspace-links.json"] = pick([
      '{"$ROOT/linked":"$ROOT/work"}',
      '{"$ROOT/work/app":"$ROOT/linked"}',
      "{",
    ])
  const target = () =>
    focused && chance(0.7)
      ? "work/app/deep/er/file.ts"
      : path.posix.join(pick([...folders, "work/app/none"]), pick(["file.ts", "file.ts", "AGENTS.md"]))
  const report = () => ({
    type: chance(0.9) ? "tool" : "text",
    tool: chance(0.9) ? "read" : "glob",
    state: {
      status: chance(0.9) ? "completed" : "running",
      time: { start: 0, ...(chance(0.2) ? { compacted: chance(0.5) ? 5 : 0 } : {}) },
      metadata: { loaded: chance(0.1) ? "none" : [`$ROOT/${focused ? pick(near) : file()}`, 4] },
    },
  })
  const directory =
    focused && chance(0.8)
      ? "$ROOT/work"
      : pick(["$ROOT/work/app", "$ROOT/work/app", "$ROOT/work", "$ROOT/linked/sub", "$ROOT/work/none"])
  const worktree = pick(["$ROOT/work", "$ROOT/work", "$ROOT/work/app", "$ROOT/linked", "$ROOT"])
  const inside = directory === worktree || directory.startsWith(worktree + "/")
  const allowed = patterns.filter((pattern) => inside || !pattern.includes("**"))
  return {
    directory,
    worktree,
    claude: chance(0.7),
    project: chance(0.85),
    ...(chance(0.7)
      ? {
          instructions: Array.from({ length: Math.floor(random() * 3) }, () =>
            focused && chance(0.3) ? "app/AGENTS.md" : pick(allowed),
          ),
        }
      : {}),
    steps: Array.from({ length }, (_, index) => ({
      files: index === 0 ? files : chance(0.3) ? { [file()]: chance(0.4) ? null : content() } : {},
      ...(chance(0.85)
        ? {
            read: {
              file: `$ROOT/${target()}`,
              message: pick(["msg_one", "msg_one", "msg_two"]),
              loaded: chance(0.3) ? [report()] : [],
            },
          }
        : chance(0.5)
          ? { clear: "msg_one" }
          : {}),
    })),
  }
}

const run = Effect.fnUntraced(function* (input: Case) {
  const tmp = yield* Effect.acquireRelease(
    Effect.promise(() => fs.mkdtemp("/tmp/tenon-rules-")),
    (tmp) => Effect.promise(() => fs.rm(tmp, { recursive: true, force: true })),
  )
  const root = yield* Effect.promise(() => fs.realpath(tmp))
  const fill = <T>(value: T): T => JSON.parse(JSON.stringify(value).replaceAll("$ROOT", root))
  const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value).replaceAll(root, "$ROOT"))
  yield* Effect.promise(async () => {
    await fs.mkdir(path.join(root, "work/rules"), { recursive: true })
    await fs.mkdir(path.join(root, "home/notes"), { recursive: true })
    await fs.symlink(path.join(root, "home/notes"), path.join(root, "work/rules/to"))
  })
  const { directory, worktree, claude, project, instructions, steps } = fill(input)
  const layer = AppNodeBuilder.build(Instruction.node, [
    [Config.node, Layer.succeed(Config.Service, TestConfig.make({ get: () => Effect.succeed({ instructions }) }))],
    [
      Global.node,
      Global.layerWith({
        home: path.join(root, "home"),
        config: path.join(root, "config"),
        data: path.join(root, "data"),
      }),
    ],
    [RuntimeFlags.node, RuntimeFlags.layer({ disableClaudeCodePrompt: !claude })],
  ])
  const before = process.env.TENON_DISABLE_PROJECT_CONFIG
  process.env.TENON_DISABLE_PROJECT_CONFIG = project ? "false" : "true"
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      if (before === undefined) delete process.env.TENON_DISABLE_PROJECT_CONFIG
      else process.env.TENON_DISABLE_PROJECT_CONFIG = before
    }),
  )
  return yield* Effect.gen(function* () {
    const service = yield* Instruction.Service
    const results: unknown[] = []
    for (const step of steps) {
      yield* Effect.promise(async () => {
        for (const [file, text] of Object.entries(step.files)) {
          const target = path.join(root, file)
          await fs.mkdir(path.dirname(target), { recursive: true })
          if (text === null) await fs.rm(target, { force: true })
          else await fs.writeFile(target, text)
        }
      })
      if (step.clear) yield* service.clear(MessageID.make(step.clear))
      const near = step.read
        ? yield* service.resolve(
            [{ parts: step.read.loaded }] as unknown as SessionV1.WithParts[],
            step.read.file,
            MessageID.make(step.read.message),
          )
        : []
      const paths = [...(yield* service.systemPaths())]
      results.push(
        plain({
          fixed: instructions?.length ? paths.toSorted() : paths,
          system: (yield* service.system()).toSorted(),
          near: near.map((item) => item.content),
        }),
      )
    }
    return { ...input, results }
  }).pipe(Effect.provide(layer), Effect.provideService(InstanceRef, { directory, worktree, project: {} as never }))
}, Effect.scoped)

function single(pattern: string): Case {
  const files = Object.fromEntries([...rules, "work/app/AGENTS.md"].map((rule) => [rule, rule]))
  return {
    directory: "$ROOT/work",
    worktree: "$ROOT/work",
    claude: true,
    project: true,
    instructions: [pattern],
    steps: [{ files }],
  }
}

export async function instructionCases(seed: number, count: number, length: number, write: (line: string) => void) {
  for (const pattern of patterns) write(JSON.stringify(await Effect.runPromise(run(single(pattern)))))
  for (let index = 0; index < count; index++)
    write(JSON.stringify(await Effect.runPromise(run(generate(seed + index, length)))))
}

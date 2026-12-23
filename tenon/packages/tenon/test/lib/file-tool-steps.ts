import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Cause, Effect, Exit, Layer, References } from "effect"
import { AppNodeBuilder } from "@tenon/core/effect/app-node-builder"
import { LayerNode } from "@tenon/core/effect/layer-node"
import { EventV2 } from "@tenon/core/event"
import { FSUtil } from "@tenon/core/fs-util"
import { Project } from "@tenon/core/project"
import { PermissionV1 } from "@tenon/core/v1/permission"
import { Agent } from "@/agent/agent"
import { InstanceRef } from "@/effect/instance-ref"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Format } from "@/format"
import { LSP } from "@/lsp/lsp"
import { Permission } from "@/permission"
import { MessageID, SessionID } from "@/session/schema"
import { ApplyPatchTool } from "@/tool/apply_patch"
import { EditTool } from "@/tool/edit"
import { ToolJsonSchema } from "@/tool/json-schema"
import { Tool } from "@/tool/tool"
import { Truncate } from "@/tool/truncate"
import { WriteTool } from "@/tool/write"
import { randomFrom } from "../../../core/test/lib/generate-thread-steps"

type Issue = { severity?: number; message: string; line: number }
type Step = {
  tool: "write" | "edit" | "apply_patch"
  args: unknown
  refuse?: number
  feedback?: string
  issues: Record<string, Issue[]>
}

const files = [
  "work/a.txt",
  "work/app/b.ts",
  "work/app/new/c.ts",
  "work/app/d.fmt",
  "work/app/link/e.txt",
  "work/app/linked.txt",
  "other/f.txt",
  "work/app/gone/../a.ts",
]
const lines = [
  "",
  "  ",
  "\tone",
  "  two",
  "    three",
  "four",
  "-- five",
  "++ six",
  "é 🧵 seven",
  "  two",
  "\u00a0eight",
]
const folders = { work: "$ROOT/work", app: "$ROOT/work/app" }

function generate(seed: number) {
  const random = randomFrom(seed)
  const chance = (odds: number) => random() < odds
  const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)] as T
  const text = (max: number) => {
    const count = Math.floor(random() * max)
    const ending = chance(0.25) ? "\r\n" : "\n"
    const body = Array.from({ length: count }, () => pick(lines)).join(ending)
    return `${chance(0.2) ? "\ufeff" : ""}${body}${chance(0.8) ? ending : ""}`
  }
  const target = () => {
    const file = pick(files)
    if (chance(0.06)) return pick(["", "$ROOT/work/app", "$ROOT/work/a.txt/deeper", "new/", "$ROOT/loop"])
    if (chance(0.5) && file.startsWith("work/app/")) return file.slice("work/app/".length)
    return chance(0.1) ? `$ROOT//${file}` : `$ROOT/${file}`
  }
  const broken = (args: Record<string, unknown>) => {
    const key = pick(Object.keys(args))
    return pick<unknown>([
      { ...args, [key]: undefined },
      { ...args, [key]: 3 },
      { ...args, replaceAll: null },
      "text",
      [],
    ])
  }
  const read = async (root: string, file: string) => {
    const full = file.startsWith("$ROOT") ? file.replace("$ROOT", root) : path.join(root, "work/app", file)
    return fs.readFile(full, "utf8").catch(() => undefined)
  }
  const slice = (source: string) => {
    const units = source.split("\n")
    const start = Math.floor(random() * units.length)
    return units.slice(start, start + 1 + Math.floor(random() * 3))
  }
  const edit = async (root: string) => {
    const filePath = target()
    const source = (await read(root, filePath)) ?? text(4)
    const found = slice(source).join("\n")
    const oldString = chance(0.08) ? "" : chance(0.2) ? found.trim() : chance(0.1) ? text(2) : found
    const newString = chance(0.06) ? oldString : text(4)
    return { filePath, oldString, newString, ...(chance(0.3) ? { replaceAll: chance(0.6) } : {}) }
  }
  const hunk = async (root: string) => {
    const file = target()
    const kind = random()
    if (kind < 0.25)
      return [`*** Add File: ${file}`, ...Array.from({ length: Math.floor(random() * 4) }, () => `+${pick(lines)}`)]
    if (kind < 0.4) return [`*** Delete File: ${file}`]
    const found = slice((await read(root, file)) ?? text(4))
    return [
      `*** Update File: ${file}`,
      ...(chance(0.2) ? [`*** Move to: ${chance(0.25) ? file : target()}`] : []),
      chance(0.3) ? `@@ ${found[0]}` : "@@",
      ...found.map((line) => `${chance(0.6) ? "-" : " "}${chance(0.05) ? "missing" : line}`),
      ...Array.from({ length: Math.floor(random() * 3) }, () => `+${pick(lines)}`),
      ...(chance(0.1) ? ["*** End of File"] : []),
    ]
  }
  const patch = async (root: string) => {
    if (chance(0.05))
      return {
        patchText: pick(["", "nonsense", "*** Begin Patch\n*** End Patch", "\r\n*** Begin Patch\r\n*** End Patch\r\n"]),
      }
    const hunks: string[][] = []
    for (let count = 1 + Math.floor(random() * 3); count > 0; count--) hunks.push(await hunk(root))
    return { patchText: ["*** Begin Patch", ...hunks.flat(), "*** End Patch"].join("\n") }
  }
  const issues = () => {
    const result: Step["issues"] = {}
    if (!chance(0.25)) return result
    for (const file of [...files, "z1", "z2", "z3", "z4", "z5", "z6"].filter(() => chance(0.5)))
      result[`$ROOT/${path.posix.normalize(file)}`] = Array.from({ length: chance(0.1) ? 23 : 2 }, (_, line) => ({
        ...(chance(0.95) ? { severity: chance(0.9) ? 1 : 2 } : {}),
        message: chance(0.02) ? "$LONG" : pick(["bad type", 'no "x" & <y>']),
        line,
      }))
    return result
  }
  const step = async (root: string): Promise<Step> => {
    const tool = pick(["write", "edit", "edit", "apply_patch", "apply_patch"] as const)
    const args =
      tool === "write"
        ? { filePath: target(), content: text(6) }
        : tool === "edit"
          ? await edit(root)
          : await patch(root)
    return {
      tool,
      args: chance(0.04) ? broken(args) : args,
      ...(chance(0.1) ? { refuse: Math.floor(random() * 3) } : {}),
      ...(chance(0.05) ? { feedback: "try again" } : {}),
      issues: issues(),
    }
  }
  const setup = Object.fromEntries(
    files
      .slice(0, 2)
      .concat(files.slice(3, 7))
      .filter(() => chance(0.7))
      .map((file) => [file, text(9)]),
  )
  const worktree = pick(["$ROOT/work", "$ROOT/work", "$ROOT/work/app", "/"])
  return { setup, worktree, step }
}

const LONG = "x".repeat(60_000)

function fill(value: unknown, root: string): unknown {
  return JSON.parse(JSON.stringify(value).replaceAll("$ROOT", root).replaceAll("$LONG", LONG))
}

function plain(value: unknown, root: string): unknown {
  return JSON.parse(
    JSON.stringify(value)
      .replaceAll(root, "$ROOT")
      .replaceAll(root.slice(1), "$BASE")
      .replace(/x{1000,}/g, (run) => `$X${run.length}`)
      .replaceAll(Truncate.DIR, "$OUTPUT")
      .replace(/\d+ bytes truncated/g, "some bytes truncated")
      .replace(/tool_[0-9a-zA-Z]{26}/g, "$TOOL"),
  )
}

async function tree(root: string, folder = ""): Promise<Record<string, string>> {
  const found: Record<string, string> = {}
  const entries = await fs.readdir(path.join(root, folder), { withFileTypes: true })
  for (const entry of entries.toSorted((a, b) => (a.name < b.name ? -1 : 1))) {
    const name = path.join(folder, entry.name)
    if (entry.isDirectory()) Object.assign(found, await tree(root, name))
    else if (entry.isFile()) found[name] = await fs.readFile(path.join(root, name), "utf8")
  }
  return found
}

type Log = { asks: unknown[]; events: unknown[]; touched: string[]; progress: unknown[] }

const runCase = Effect.fnUntraced(function* (seed: number, length: number) {
  const { setup, worktree, step } = generate(seed)
  const tmp = yield* Effect.acquireRelease(
    Effect.promise(() => fs.mkdtemp("/tmp/tenon-tools-")),
    (tmp) => Effect.promise(() => fs.rm(tmp, { recursive: true, force: true })),
  )
  const root = yield* Effect.promise(() => fs.realpath(tmp))
  yield* Effect.promise(async () => {
    await fs.mkdir(path.join(root, "work/app"), { recursive: true })
    await fs.mkdir(path.join(root, "other"), { recursive: true })
    await fs.symlink(path.join(root, "other"), path.join(root, "work/app/link"))
    await fs.symlink(path.join(root, "work/a.txt"), path.join(root, "work/app/linked.txt"))
    await fs.symlink(path.join(root, "loop"), path.join(root, "loop"))
    for (const [file, text] of Object.entries(setup)) await fs.writeFile(path.join(root, file), text)
  })
  const log: Log = { asks: [], events: [], touched: [], progress: [] }
  const current = { issues: {} as Step["issues"] }
  const layer = AppNodeBuilder.build(LayerNode.group([Truncate.node, FSUtil.node]), []).pipe(
    Layer.merge(
      Layer.mergeAll(
        Layer.mock(LSP.Service, {
          touchFile: (file) => Effect.sync(() => void log.touched.push(file)),
          diagnostics: () =>
            Effect.sync(
              () =>
                Object.fromEntries(
                  Object.entries(fill(current.issues, root) as Step["issues"]).map(([file, issues]) => [
                    file,
                    issues.map(({ line, ...issue }) => ({
                      ...issue,
                      range: { start: { line, character: line * 2 }, end: { line, character: 9 } },
                    })),
                  ]),
                ) as any,
            ),
        }),
        Layer.mock(Format.Service, {
          file: (file) =>
            Effect.promise(async () => {
              if (!file.endsWith(".fmt")) return false
              const text = await fs.readFile(file, "utf8").catch(() => undefined)
              if (text === undefined) return false
              await fs.writeFile(file, text.replace("\ufeff", "").replaceAll(/[ \t]+$/gm, "") + "// formatted\n")
              return true
            }),
        }),
        Layer.mock(EventV2Bridge.Service, {
          publish: ((definition: { type: string }, data: unknown) =>
            Effect.sync(
              () => void log.events.push([definition.type, data]),
            )) as unknown as EventV2.Interface["publish"],
        }),
        Layer.mock(Agent.Service, {
          get: () =>
            Effect.succeed({
              permission: seed % 2 ? [] : [{ permission: "task", pattern: "*", action: "deny" }],
            } as unknown as Agent.Info),
        }),
      ),
    ),
  )
  return yield* Effect.gen(function* () {
    const tools = {
      write: yield* (yield* WriteTool).init(),
      edit: yield* (yield* EditTool).init(),
      apply_patch: yield* (yield* ApplyPatchTool).init(),
    }
    const steps: Step[] = []
    const results: unknown[] = []
    let before = yield* Effect.promise(() => tree(root))
    const initial = before
    for (let index = 0; index < length; index++) {
      const next = JSON.parse(JSON.stringify(plain(yield* Effect.promise(() => step(root)), root))) as Step
      steps.push(next)
      current.issues = next.issues
      Object.assign(log, { asks: [], events: [], touched: [], progress: [] })
      const exit = yield* (tools[next.tool] as Tool.DefWithoutID)
        .execute(fill(next.args, root), {
          sessionID: SessionID.make("ses_one"),
          messageID: MessageID.make("msg_one"),
          agent: "build",
          abort: new AbortController().signal,
          messages: [],
          metadata: (input) => Effect.sync(() => void log.progress.push(input.metadata)),
          ask: (input) =>
            Effect.suspend(() => {
              log.asks.push(input)
              if (log.asks.length - 1 !== next.refuse) return Effect.void
              return Effect.die(
                next.feedback
                  ? new PermissionV1.CorrectedError({ feedback: next.feedback })
                  : new PermissionV1.RejectedError(),
              )
            }),
        })
        .pipe(Effect.exit)
      const after = yield* Effect.promise(() => tree(root))
      const changed = Object.fromEntries(
        [...new Set([...Object.keys(before), ...Object.keys(after)])]
          .toSorted()
          .filter((file) => before[file] !== after[file])
          .map((file) => [file, after[file] ?? null]),
      )
      before = after
      const result = Exit.isSuccess(exit)
        ? { title: exit.value.title, metadata: exit.value.metadata, output: exit.value.output }
        : { error: (Cause.squash(exit.cause) as Error).message }
      results.push(plain({ result, ...log, changed }, root))
    }
    return { worktree, delegate: seed % 2 === 1, files: initial, steps, results }
  }).pipe(
    Effect.provide(layer),
    Effect.provideService(InstanceRef, {
      directory: path.join(root, "work/app"),
      worktree: worktree.replace("$ROOT", root),
      project: { id: Project.ID.global } as never,
    }),
  )
}, Effect.scoped)

const permissions = ["bash", "edit", "read", "web*", "*"]
const patterns = ["*", "git *", "git status", "~/x", "$HOME/y", "$HOMEz", "~", "src/**", "a?c"]
const actions = ["allow", "ask", "deny"] as const

function permissionScript(seed: number, length: number) {
  const random = randomFrom(seed)
  const chance = (odds: number) => random() < odds
  const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)] as T
  const config = () =>
    Object.fromEntries(
      permissions
        .filter(() => chance(0.4))
        .map((key) => [
          key,
          chance(0.4)
            ? pick(actions)
            : Object.fromEntries(patterns.filter(() => chance(0.3)).map((pattern) => [pattern, pick(actions)])),
        ]),
    )
  let asked = 0
  return Array.from({ length }, () => {
    if (asked === 0 || chance(0.6)) {
      asked++
      return {
        ask: {
          permission: pick(["bash", "edit", "read", "webfetch"]),
          patterns: ["git status", "git push", "/home/u/x", "src/a/b.ts", "abc"].filter(() => chance(0.4)),
          always: ["*", "git *", "src/**"].filter(() => chance(0.6)),
          metadata: { n: asked },
        },
        thread: pick(["ses_a", "ses_b"]),
        config: config(),
      }
    }
    return {
      to: chance(0.6) ? asked - 1 : Math.floor(random() * asked),
      reply: pick(["once", "always", "reject"] as const),
      ...(chance(0.3) ? { message: pick(["", "use tabs"]) } : {}),
    }
  })
}

const runPermissions = Effect.fnUntraced(function* (seed: number, length: number) {
  const steps = permissionScript(seed, length)
  const log: unknown[] = []
  const ids: string[] = []
  const number = (value: string) =>
    ids.reduce((text, id, index) => text.replaceAll(id, `#${index}`), value.replaceAll(os.homedir(), "/home/tester"))
  const layer = AppNodeBuilder.build(Permission.node, [
    [
      EventV2Bridge.node,
      Layer.mock(EventV2Bridge.Service, {
        publish: ((definition: { type: string }, data: { id: string }) =>
          Effect.sync(() => {
            if (definition.type === "permission.asked") ids.push(data.id)
            log.push([definition.type, data])
          })) as unknown as EventV2.Interface["publish"],
      }),
    ],
  ])
  const results = yield* Effect.gen(function* () {
    const service = yield* Permission.Service
    const results: unknown[] = []
    const settled: unknown[] = []
    let asks = 0
    for (const step of steps) {
      log.length = 0
      settled.length = 0
      let found: boolean | undefined
      if (step.ask) {
        const ask = asks++
        yield* service
          .ask({
            ...step.ask,
            sessionID: SessionID.make(step.thread),
            tool: { messageID: MessageID.make("msg_one"), callID: "call" },
            ruleset: Permission.fromConfig(step.config as never),
          })
          .pipe(
            Effect.exit,
            Effect.tap((exit) =>
              Effect.sync(() =>
                settled.push([ask, Exit.isSuccess(exit) ? null : (Cause.squash(exit.cause) as Error).message]),
              ),
            ),
            Effect.forkScoped,
          )
      } else {
        found = yield* service
          .reply({
            requestID: PermissionV1.ID.make(ids[step.to!] ?? "per_unknown"),
            reply: step.reply!,
            message: step.message,
          })
          .pipe(
            Effect.as(true),
            Effect.catch(() => Effect.succeed(false)),
          )
      }
      yield* Effect.promise(() => new Promise((resolve) => setImmediate(resolve)))
      results.push(
        JSON.parse(
          number(
            JSON.stringify({
              ...(found === undefined ? {} : { found }),
              events: log,
              settled: settled.toSorted((a, b) => (a as [number])[0] - (b as [number])[0]),
              pending: (yield* service.list()).map((item) => item.id),
            }),
          ),
        ),
      )
    }
    return results
  }).pipe(
    Effect.provide(layer),
    Effect.provideService(References.MinimumLogLevel, "None"),
    Effect.provideService(InstanceRef, { directory: "/work", worktree: "/work", project: {} as never }),
  )
  return { steps, results }
}, Effect.scoped)

export async function toolDefinitions() {
  const layer = [LSP, FSUtil, Format, EventV2Bridge, Truncate, Agent].reduce(
    (merged, item) => Layer.merge(merged, Layer.succeed(item.Service as never, {} as never)),
    Layer.empty as Layer.Layer<never>,
  )
  const definitions = await Effect.gen(function* () {
    const tools = [yield* WriteTool, yield* EditTool, yield* ApplyPatchTool]
    const found: [string, unknown][] = []
    for (const info of tools) {
      const tool = yield* (info as Tool.Info).init()
      const parameters = ToolJsonSchema.fromSchema(tool.parameters as never)
      found.push([info.id, { description: tool.description, parameters }])
    }
    return Object.fromEntries(found)
  }).pipe(Effect.provide(layer), (effect) => Effect.runPromise(effect as Effect.Effect<object>))
  return JSON.stringify(definitions, null, 2) + "\n"
}

export async function toolCases(seed: number, count: number, length: number, write: (line: string) => void) {
  for (let index = 0; index < count; index++) {
    write(JSON.stringify({ files: await Effect.runPromise(runCase(seed + index, length)) }))
    write(JSON.stringify({ permissions: await Effect.runPromise(runPermissions(seed + index, length * 2)) }))
  }
}

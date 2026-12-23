import { Effect, Layer, References } from "effect"
import fs from "node:fs/promises"
import path from "node:path"
import { Config } from "@/config/config"
import { InstanceRef } from "@/effect/instance-ref"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Format } from "@/format"
import { AppNodeBuilder } from "@tenon/core/effect/app-node-builder"
import { Global } from "@tenon/core/global"
import { randomFrom } from "../../../core/test/lib/generate-thread-steps"
import { TestConfig } from "../fixture/config"

type Case = {
  programs: Record<string, string>
  files: Record<string, string>
  directory: string
  worktree: string
  config: unknown
  experimental: boolean
  packages: string[]
  format: string[]
}

const script = (name: string, end = "") =>
  `#!/bin/sh\necho "${name} $BUN_BE_BUN $EXTRA|$PWD|$*" >> "$ROOT/log"\n${end}\n`
const found = ["gofmt", "mix", "zig", "ktlint", "rubocop", "standardrb", "htmlbeautifier", "dart", "terraform"]
const more = [
  "latexindent",
  "gleam",
  "shfmt",
  "nixfmt",
  "rustfmt",
  "ormolu",
  "cljfmt",
  "dfmt",
  "clang-format",
  "ocamlformat",
]
const names = [
  "a.go",
  "b.ts",
  "c.d.TS",
  "d.py",
  "e.R",
  "f.c",
  "g.C",
  "h.php",
  "i.ml",
  "j.html.erb",
  "k.rb",
  ".go",
  "l",
  "m.md",
]
const others = [
  "n.ex",
  "o.zig",
  "p.kt",
  "q.dart",
  "r.tf",
  "s.tex",
  "t.gleam",
  "u.sh",
  "v.nix",
  "w.rs",
  "x.hs",
  "y.edn",
  "z.d",
]
const manifests = [
  '{"dependencies":{"prettier":"3"}}',
  '{"devDependencies":{"prettier":"3","oxfmt":"1"}}',
  '{"dependencies":{"prettier":""},"name":"x"}',
  "{}",
]

function generate(seed: number): Case {
  const random = randomFrom(seed)
  const chance = (odds: number) => random() < odds
  const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)] as T
  const programs: Record<string, string> = {}
  for (const name of [...found, ...more]) if (chance(0.7)) programs[name] = script(name, chance(0.2) ? "exit 3" : "")
  if (chance(0.8)) programs.ruff = script("ruff")
  if (chance(0.8)) programs.uv = script("uv", `[ "$2" = "--help" ] && exit ${chance(0.7) ? 0 : 2}`)
  if (chance(0.8))
    programs.air = script(
      "air",
      `echo "${pick(["Air: an R language server and formatter", "Air for Go"])}"; exit ${pick([0, 0, 1])}`,
    )
  const files: Record<string, string> = {}
  const place = (name: string, contents: readonly string[], odds: number) => {
    if (chance(odds)) files[`${pick(["work/app", "work", "work/app/deep", ""])}/${name}`] = pick(contents)
  }
  place("package.json", manifests, 0.6)
  place("package.json", manifests, 0.4)
  place("composer.json", ['{"require":{"laravel/pint":"1"}}', '{"require-dev":{"laravel/pint":"1"}}', "{}"], 0.6)
  place("biome.json", ["{}"], 0.3)
  place("biome.jsonc", ["{}"], 0.2)
  place(".clang-format", [""], 0.5)
  place(".ocamlformat", [""], 0.5)
  place("pyproject.toml", ["[tool.ruff]", "ruff", "[project]"], 0.4)
  place("ruff.toml", [""], 0.15)
  place(".ruff.toml", [""], 0.15)
  place("requirements.txt", ["ruff==1", "flask"], 0.3)
  place("Pipfile", ["ruff", ""], 0.2)
  files["work/app/vendor/bin/pint"] = script("pint")
  const item = () => ({
    ...(chance(0.2) ? { disabled: chance(0.7) } : {}),
    ...(chance(0.4) ? { extensions: [".go", ".odd", ".md"].filter(() => chance(0.6)) } : {}),
    ...(chance(0.3) ? { environment: { EXTRA: "yes", ...(chance(0.3) ? { BUN_BE_BUN: "no" } : {}) } } : {}),
    ...(chance(0.4) ? { command: [`$ROOT/bin/${pick(found)}`, "x$FILE", "$FILE"] } : {}),
  })
  const keys = [
    "gofmt",
    "clang",
    "clang-format",
    "ruff",
    "uv",
    "uvformat",
    "prettier",
    "custom",
    "biome",
    "air",
    "rlang",
  ]
  return {
    programs,
    files,
    directory: pick(["$ROOT/work/app", "$ROOT/work/app", "$ROOT/work"]),
    worktree: pick(["$ROOT/work", "$ROOT/work/app"]),
    config: chance(0.5)
      ? pick([true, true, true, false])
      : Object.fromEntries(keys.filter(() => chance(0.3)).map((key) => [key, item()])),
    experimental: chance(0.4),
    packages: ["prettier", "oxfmt", "@biomejs/biome"].filter(() => chance(0.9)),
    format: [...names, ...others, "odd $&.odd"].filter(() => chance(0.5)).map((name) => `$ROOT/work/app/${name}`),
  }
}

const run = Effect.fnUntraced(function* (input: Case) {
  const tmp = yield* Effect.acquireRelease(
    Effect.promise(() => fs.mkdtemp("/tmp/tenon-format-")),
    (tmp) => Effect.promise(() => fs.rm(tmp, { recursive: true, force: true })),
  )
  const root = yield* Effect.promise(() => fs.realpath(tmp))
  const fill = <T>(value: T): T => JSON.parse(JSON.stringify(value).replaceAll("$ROOT", root))
  const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value).replaceAll(root, "$ROOT"))
  const { programs, files, directory, worktree, config, experimental, packages, format } = fill(input)
  const store = path.join(Global.Path.cache, "packages")
  const before = process.env.PATH
  yield* Effect.acquireRelease(
    Effect.promise(async () => {
      const write = async (file: string, text: string) => {
        await fs.mkdir(path.dirname(file), { recursive: true })
        await fs.writeFile(file, text, { mode: 0o755 })
      }
      await fs.mkdir(path.join(root, "bin"))
      await fs.mkdir(path.join(root, "work/app"), { recursive: true })
      for (const [name, text] of Object.entries(programs)) await write(path.join(root, "bin", name), text)
      for (const [name, text] of Object.entries(files)) await write(path.join(root, name), text)
      for (const name of packages) {
        const program = name.split("/").at(-1)!
        await write(path.join(store, name, "node_modules/.bin", program), fill(script(program)))
      }
      process.env.PATH = path.join(root, "bin")
    }),
    () =>
      Effect.promise(async () => {
        process.env.PATH = before
        await fs.rm(store, { recursive: true, force: true })
      }),
  )
  const layer = AppNodeBuilder.build(Format.node, [
    [Config.node, TestConfig.layer({ get: () => Effect.succeed({ formatter: config } as never) })],
    [RuntimeFlags.node, RuntimeFlags.layer({ experimentalOxfmt: experimental })],
  ])
  const log = async () => {
    const text = await fs.readFile(path.join(root, "log"), "utf8").catch(() => "")
    await fs.rm(path.join(root, "log"), { force: true })
    return text.split("\n").filter((line) => line && !line.endsWith("--help"))
  }
  return yield* Effect.gen(function* () {
    const service = yield* Format.Service
    const results: unknown[] = []
    for (const file of format) {
      const ran = yield* service.file(file)
      results.push([ran, yield* Effect.promise(log)])
    }
    const status = yield* service.status()
    return { ...input, results: plain({ status, format: results }) }
  }).pipe(
    Effect.provide(layer),
    Effect.provideService(References.MinimumLogLevel, "None"),
    Effect.provideService(InstanceRef, { directory, worktree, project: { id: "global" } as never }),
  )
}, Effect.scoped)

function usable({ packages, files, config, experimental }: Case) {
  const listed = Object.values(files).join("\n")
  const missing = (name: string, needed: boolean) => needed && !packages.includes(name)
  return !(
    config !== false &&
    (missing("prettier", listed.includes('"prettier":"3"')) ||
      missing("oxfmt", experimental && listed.includes("oxfmt")) ||
      missing(
        "@biomejs/biome",
        Object.keys(files).some((file) => file.includes("biome")),
      ))
  )
}

export async function formatCases(seed: number, count: number, write: (line: string) => void) {
  for (let index = 0, written = 0; written < count; index++) {
    const input = generate(seed + index)
    if (!usable(input)) continue
    written++
    write(JSON.stringify(await Effect.runPromise(run(input))))
  }
}

import { spyOn } from "bun:test"
import { Cause, Effect, Exit, Layer, References } from "effect"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { AppNodeBuilder } from "@tenon/core/effect/app-node-builder"
import { FSUtil } from "@tenon/core/fs-util"
import { Global } from "@tenon/core/global"
import { Npm } from "@tenon/core/npm"
import { Agent } from "@/agent/agent"
import { Config } from "@/config/config"
import { InstanceRef } from "@/effect/instance-ref"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { EventV2Bridge } from "@/event-v2-bridge"
import { LSP } from "@/lsp/lsp"
import * as LSPServer from "@/lsp/server"
import type { InstanceContext } from "@/project/instance-context"
import { MessageID, SessionID } from "@/session/schema"
import { LspTool } from "@/tool/lsp"
import type { Tool } from "@/tool/tool"
import { Truncate } from "@/tool/truncate"
import { randomFrom } from "../../../core/test/lib/generate-thread-steps"
import { TestConfig } from "../fixture/config"
import archives from "../fixture/lsp/archives.json"

type Files = Record<string, string>
type Reply = { json: unknown } | { hex: string }
type Search = {
  kind: "search"
  programs: Files
  files: Files
  installed: Files
  env: Files
  replies: Record<string, Reply>
  directory: string
  worktree: string
  ty: boolean
  download: boolean
  find: string[]
}
type Step = { write?: string; touch?: string; mode?: "document" | "full"; args?: unknown }
type Talk = {
  kind: "talk"
  files: Files
  scripts: Record<string, unknown>
  worktree: string
  config: unknown
  steps: Step[]
}

const TOGETHER = 16
const DELIVERY_MS = 150
const fake = path.join(import.meta.dir, "../fixture/lsp/scripted-lsp-server.js")
const quiet = "#!/bin/sh\nexit 0\n"
const logged = (name: string, end = "") =>
  `#!/bin/sh\necho "${name} $*|$GOBIN|$MIX_ENV" >> "$ROOT/log"\n${end}\nexit 0\n`
const programs = [
  "deno",
  "vue-language-server",
  "biome",
  "gopls",
  "rubocop",
  "ty",
  "pyright-langserver",
  "elixir-ls",
  "zls",
  "fsautocomplete",
  "sourcekit-lsp",
  "rust-analyzer",
  "clangd",
  "svelteserver",
  "astro-ls",
  "yaml-language-server",
  "lua-language-server",
  "intelephense",
  "prisma",
  "dart",
  "ocamllsp",
  "bash-language-server",
  "terraform-ls",
  "texlab",
  "docker-langserver",
  "gleam",
  "clojure-lsp",
  "nixd",
  "tinymist",
  "haskell-language-server-wrapper",
  "julia",
  "roslyn-language-server",
  "oxc_language_server",
  "ruby",
  "elixir",
  "zig",
]
const packages = [
  "typescript-language-server",
  "@vue/language-server",
  "biome",
  "pyright",
  "svelte-language-server",
  "@astrojs/language-server",
  "yaml-language-server",
  "intelephense",
  "bash-language-server",
  "dockerfile-language-server-nodejs",
]
const extensions = [
  ...new Set(
    Object.values(LSPServer).flatMap((server) =>
      typeof server === "object" && "id" in server ? server.extensions : [],
    ),
  ),
]
const markers = [
  "package-lock.json",
  "bun.lock",
  "package.json",
  "deno.json",
  "biome.json",
  ".oxlintrc.json",
  "go.work",
  "go.mod",
  "Gemfile",
  "pyproject.toml",
  "ty.toml",
  "mix.exs",
  "build.zig",
  "global.json",
  "Package.swift",
  "Cargo.toml",
  "Cargo.lock",
  "compile_flags.txt",
  "settings.gradle",
  "settings.gradle.kts",
  "gradlew",
  "build.gradle",
  "pom.xml",
  ".project",
  "composer.json",
  "prisma/schema.prisma",
  ".luarc.json",
  "dune-project",
  "terraform.tfstate",
  ".latexmkrc",
  "deps.edn",
  "flake.nix",
  "typst.toml",
  "stack.yaml",
  "Project.toml",
]
const contents: Record<string, string[]> = {
  "Cargo.toml": ["[package]", "[workspace]\nmembers = []"],
  "pom.xml": [
    "<project/>",
    "<modules><module>app</module></modules>",
    "<modules>\n<!-- <module>app</module> --><module> ./app/ </module><module>deep</module></modules>",
    "<modules><!-- <module>app</module><module>deep</module> --></modules>",
    "<modules><module>app\\deep</module></modules>",
    "<module>app</module>",
  ],
}
const release = (repository: string) => `https://api.github.com/repos/${repository}/releases/latest`
const asset = (name: string, url = `https://files.test/${name}`) => ({ name, browser_download_url: url })
const replies: Record<string, Reply[]> = {
  "https://github.com/microsoft/vscode-eslint/archive/refs/heads/main.zip": [{ hex: archives.eslint }],
  "https://github.com/elixir-lsp/elixir-ls/archive/refs/heads/master.zip": [{ hex: archives.elixir }],
  [release("zigtools/zls")]: [
    { json: { assets: [asset("zls-aarch64-linux.tar.xz"), asset("zls-x86_64-linux.tar.xz")] } },
    { json: { assets: [asset("zls-x86_64-linux.tar.xz", "")] } },
    { json: {} },
  ],
  "https://files.test/zls-x86_64-linux.tar.xz": [{ hex: archives.zls }],
  [release("clangd/clangd")]: [
    { json: { tag_name: "19", assets: [asset("clangd-linux-19.tar.xz"), asset("clangd-linux-19.zip")] } },
    { json: { tag_name: "18", assets: [asset("clangd-linux-19.zip"), asset("clangd-mac-18.zip")] } },
    { json: { tag_name: "", assets: [asset("clangd-linux-19.zip")] } },
  ],
  "https://files.test/clangd-linux-19.zip": [{ hex: archives.clangd }],
  "https://www.eclipse.org/downloads/download.php?file=/jdtls/snapshots/jdt-language-server-latest.tar.gz": [
    { hex: archives.java },
  ],
  [release("Kotlin/kotlin-lsp")]: [{ json: { name: "v1.2" } }, { json: { name: "1.2" } }, { json: {} }],
  "https://download-cdn.jetbrains.com/kotlin-lsp/1.2/kotlin-lsp-1.2-linux-x64.zip": [{ hex: archives.kotlin }],
  [release("LuaLS/lua-language-server")]: [
    { json: { tag_name: "3.1", assets: [asset("lua-language-server-3.1-linux-x64.tar.gz")] } },
    { json: { tag_name: "3.2", assets: [asset("lua-language-server-3.1-linux-x64.tar.gz")] } },
  ],
  "https://files.test/lua-language-server-3.1-linux-x64.tar.gz": [{ hex: archives.lua }],
  "https://api.releases.hashicorp.com/v1/releases/terraform-ls/latest": [
    { json: { builds: [{ arch: "amd64", os: "linux", url: "https://files.test/terraform.zip" }] } },
    { json: { builds: [{ arch: "arm64", os: "linux", url: "https://files.test/terraform.zip" }] } },
  ],
  "https://files.test/terraform.zip": [{ hex: archives.terraform }],
  [release("latex-lsp/texlab")]: [
    { json: { tag_name: "v5", assets: [asset("texlab-x86_64-linux.tar.gz")] } },
    { json: { tag_name: "v5", assets: [] } },
  ],
  "https://files.test/texlab-x86_64-linux.tar.gz": [{ hex: archives.texlab }],
  [release("Myriad-Dreamin/tinymist")]: [
    { json: { tag_name: "v1", assets: [asset("tinymist-x86_64-unknown-linux-gnu.tar.gz")] } },
  ],
  "https://files.test/tinymist-x86_64-unknown-linux-gnu.tar.gz": [{ hex: archives.tinymist }],
}

function chooser(seed: number) {
  const random = randomFrom(seed)
  return {
    chance: (odds: number) => random() < odds,
    pick: <T>(list: readonly T[]) => list[Math.floor(random() * list.length)] as T,
  }
}

function search(seed: number): Search {
  const { chance, pick } = chooser(seed)
  const files: Files = {}
  const folders = ["work", "work/app", "work/app/deep", "work/app/deep/er"]
  for (const name of markers)
    for (const folder of folders) if (chance(0.08)) files[`${folder}/${name}`] = pick(contents[name] ?? [""])
  if (chance(0.6)) files[`${pick(folders.slice(0, 2))}/node_modules/typescript/lib/tsserver.js`] = ""
  if (chance(0.6)) files[`${pick(folders.slice(0, 2))}/node_modules/eslint/package.json`] = '{"main":"index.js"}'
  if (chance(0.6)) files["work/app/node_modules/eslint/index.js"] = ""
  if (chance(0.5)) files["work/app/node_modules/biome/index.js"] = ""
  if (chance(0.3)) files[`${pick(folders)}/node_modules/.bin/biome`] = quiet
  const lint = `#!/bin/sh\necho "${pick(["  --lsp  start", "nothing"])}"\n`
  if (chance(0.4)) files[`${pick(folders)}/node_modules/.bin/oxlint`] = lint
  if (chance(0.4)) files[`${pick(folders)}/node_modules/.bin/oxc_language_server`] = quiet
  if (chance(0.4)) files[`${pick(folders)}/${pick([".venv", "venv"])}/bin/python`] = quiet
  if (chance(0.4)) files[`${pick(folders)}/${pick([".venv", "venv"])}/bin/ty`] = quiet
  if (chance(0.5)) {
    const razor = "home/.vscode/extensions/ms-dotnettools.csharp-2/.razorExtension"
    files[`${razor}/Microsoft.CodeAnalysis.Razor.Compiler.dll`] = ""
    files[`${razor}/Targets/Microsoft.NET.Sdk.Razor.DesignTime.targets`] = ""
    if (chance(0.8)) files[`${razor}/Microsoft.VisualStudioCode.RazorExtension.dll`] = ""
  }
  if (chance(0.3)) files["home/.dotnet/tools/roslyn-language-server"] = quiet
  const found: Files = Object.fromEntries(programs.filter(() => chance(0.35)).map((name) => [name, quiet]))
  found.node = quiet
  const ending = () => (chance(0.2) ? "exit 3" : "")
  const create = (file: string) => `printf '#!/bin/sh\\n' > ${file}; chmod 755 ${file}`
  if (chance(0.7)) found.go = logged("go", ending() || create("$GOBIN/gopls"))
  if (chance(0.7)) found.gem = logged("gem", ending() || create("$4/rubocop"))
  for (const name of ["npm", "mix"]) if (chance(0.7)) found[name] = logged(name, ending())
  if (chance(0.7)) {
    const tools = "$ROOT/home/.dotnet/tools"
    const roslyn = `mkdir -p ${tools}; ${create(`${tools}/roslyn-language-server`)}`
    const install = `if [ "$3" = --global ]; then ${roslyn}; else ${create("$5/fsautocomplete")}; fi`
    found.dotnet = logged("dotnet", ending() || install)
  }
  if (chance(0.8)) {
    const version = pick(["21.0.1", "17.0.9", "24.0.2", "1.8.0", "next"])
    found.java = `#!/bin/sh\necho 'openjdk version "${version}"' >&2\n`
  }
  if (chance(0.5)) found.xcrun = `#!/bin/sh\necho " $ROOT/npm/xcode-lsp "\nexit ${pick([0, 0, 1])}\n`
  if (chance(0.4)) found.oxlint = lint
  const installed: Files = {}
  if (chance(0.2)) installed["clangd"] = quiet
  if (chance(0.2)) installed["clangd_17/bin/clangd"] = quiet
  if (chance(0.2)) installed["elixir-ls-master/release/language_server.sh"] = quiet
  if (chance(0.2)) installed["vscode-eslint/server/out/eslintServer.js"] = ""
  if (chance(0.2)) installed["kotlin-ls/kotlin-lsp.sh"] = quiet
  if (chance(0.2)) installed["jdtls/plugins/org.eclipse.equinox.launcher_1.jar"] = ""
  if (chance(0.1)) installed["texlab"] = quiet
  return {
    kind: "search",
    programs: found,
    files,
    installed,
    env: chance(0.3) ? { VIRTUAL_ENV: `$ROOT/work/${pick(["app/.venv", "none"])}` } : {},
    replies: Object.fromEntries(
      Object.entries(replies)
        .filter(() => chance(0.85))
        .map(([url, list]) => [url, chance(0.6) ? list[0] : pick(list)]),
    ),
    directory: pick(["$ROOT/work/app", "$ROOT/work/app", "$ROOT/work"]),
    worktree: pick(["$ROOT/work", "$ROOT/work/app", "/"]),
    ty: chance(0.4),
    download: chance(0.7),
    find: [...extensions, ".md", "Dockerfile", ".TS"]
      .filter(() => chance(0.3))
      .map((name) => `$ROOT/${pick(folders)}/${pick(["a", "b.c"])}${name}`),
  }
}

const range = (line: number) => ({ start: { line, character: 1 }, end: { line, character: 4 } })
const talkFiles = ["a.ts", "b.py", "odd #1 [x]%20é.ts", "deep/c.md", "d&e+f?g.py", "h{i}|j^k`l~'.ts", "Makefile"]
const texts = ["", "one\n", "one\r\ntwo", "é🧵\rlast", "a\n\n\nb"]
const operations = [
  "goToDefinition",
  "findReferences",
  "hover",
  "documentSymbol",
  "workspaceSymbol",
  "goToImplementation",
  "prepareCallHierarchy",
  "incomingCalls",
  "outgoingCalls",
]

function talk(seed: number): Talk {
  const { chance, pick } = chooser(seed)
  const some = <T>(make: () => T) => Array.from({ length: pick([0, 1, 1, 2, 3]) }, make)
  const issue = () => ({
    range: range(pick([0, 1, 5])),
    message: pick(["Wrong", "Wrong", "Odd 🧵"]),
    ...(chance(0.8) ? { severity: pick([1, 1, 2, 3]) } : {}),
    ...(chance(0.3) ? { code: pick([1, "x"]), source: "check" } : {}),
  })
  const elsewhere = () => pick(["file:///work/x.ts", "file:///work/a%20b%23.ts", "untitled:one", "$URI"])
  const place = () => ({ uri: elsewhere(), range: range(2) })
  const symbol = () => ({
    name: pick(["one", "two"]),
    kind: pick([1, 5, 6, 7, 10, 11, 12, 13, 14, 23]),
    location: place(),
  })
  const answer = (make: () => unknown) =>
    Array.from({ length: pick([1, 1, 2]) }, () =>
      chance(0.12) ? { error: { code: 1, message: "No" } } : { result: chance(0.1) ? null : make() },
    )
  const script = () => {
    const mode = pick(["push", "push", "both", "pull", "dynamic", "dynamic"])
    const items = some(issue)
    const report = { kind: "full", items }
    const push = {
      method: "textDocument/publishDiagnostics",
      params: { uri: "$URI", ...(chance(0.6) ? { version: "$VERSION" } : {}), diagnostics: some(issue) },
    }
    const other = {
      method: "textDocument/publishDiagnostics",
      params: { uri: "file:///work/other%20file.ts", diagnostics: some(issue) },
    }
    const pushes = mode === "push" || mode === "both" ? [...(chance(0.4) ? [other] : []), push] : []
    const registrations = [
      { id: "1", method: "textDocument/diagnostic", registerOptions: { identifier: "one" } },
      ...(chance(0.4) ? [{ id: "2", method: "textDocument/diagnostic", registerOptions: {} }] : []),
      ...(chance(0.4) ? [{ id: "3", method: "textDocument/formatting" }] : []),
      ...(chance(0.6)
        ? [{ id: "4", method: "textDocument/diagnostic", registerOptions: { workspaceDiagnostics: true } }]
        : []),
    ]
    const requests = [
      { id: 100, method: "workspace/configuration", params: { items: [{ section: "a.b" }, { section: "a" }, {}] } },
      { id: 101, method: "workspace/workspaceFolders" },
      { id: 102, method: "window/workDoneProgress/create", params: { token: "t" } },
      { id: 103, method: "workspace/unknown", params: {} },
      { id: 104, method: "workspace/diagnostic/refresh" },
    ].filter(() => chance(0.3))
    const dynamic = { id: 105, method: "client/registerCapability", params: { registrations } }
    const sync = pick([1, 2, { change: 2 }, { openClose: true }])
    const isStatic = mode === "pull" || mode === "both"
    return {
      after: {
        initialized: requests,
        "textDocument/didOpen": [...pushes, ...(mode === "dynamic" ? [dynamic] : [])],
        "textDocument/didChange": pushes,
      },
      answers: {
        initialize: chance(0.08)
          ? [{ error: { code: 1, message: "No" } }]
          : [
              {
                result: {
                  capabilities: {
                    textDocumentSync: sync,
                    ...(isStatic ? { diagnosticProvider: pick([true, {}]) } : {}),
                  },
                },
              },
            ],
        "textDocument/diagnostic": [
          {
            result: {
              ...report,
              ...(chance(0.3) ? { relatedDocuments: { "file:///work/related.ts": report, "odd:x": report } } : {}),
            },
          },
        ],
        "workspace/diagnostic": [
          { result: { items: [{ uri: "file:///work/wide.ts", items }, { uri: "$URI", items }, { items }] } },
        ],
        "textDocument/definition": answer(() => pick<unknown>([place(), [place(), null, place()], []])),
        "textDocument/implementation": answer(() => pick<unknown>([place(), [place()], []])),
        "textDocument/references": answer(() => some(place)),
        "textDocument/hover": answer(() => ({ contents: pick(["`x`", "line\n\u2028next", { kind: "markdown" }]) })),
        "textDocument/documentSymbol": answer(() => some(symbol)),
        "workspace/symbol": answer(() => Array.from({ length: pick([0, 3, 30]) }, symbol)),
        "textDocument/prepareCallHierarchy": answer(() => some(symbol)),
        "callHierarchy/incomingCalls": answer(() => some(() => ({ from: symbol(), fromRanges: [range(1)] }))),
        ...(chance(0.8) ? { "callHierarchy/outgoingCalls": answer(() => some(() => ({ to: symbol() }))) } : {}),
      },
    }
  }
  const names = ["one", "two", "typescript"].filter((name) => chance(name === "typescript" ? 0.2 : 0.65))
  const config = Object.fromEntries(
    names.map((name) => [
      name,
      {
        command: ["$ROOT/bin/fake", `$ROOT/scripts/${name}.json`, `$ROOT/log-${name}`],
        ...(chance(0.85) || name === "typescript"
          ? { extensions: [".ts", ".py", ".md"].filter(() => chance(0.7)) }
          : {}),
        ...(chance(0.5) ? { initialization: { a: pick<unknown>([{ b: 1 }, null, 3]), c: "x" } } : {}),
        ...(chance(0.05) ? { disabled: true } : {}),
      },
    ]),
  )
  const others = Object.values(LSPServer).flatMap((server) =>
    typeof server === "object" && "id" in server && !names.includes(server.id) ? [server.id] : [],
  )
  const file = () => pick(talkFiles.filter(() => chance(0.5)).concat(talkFiles.slice(0, 1)))
  const step = (): Step => {
    if (chance(0.25)) return { write: file() }
    if (chance(0.3)) return { touch: `$ROOT/work/app/${file()}`, mode: pick(["document", "full", undefined]) }
    const args = {
      operation: pick(operations),
      filePath: chance(0.1) ? pick(["missing.ts", "../../outside.ts", "../up.ts"]) : file(),
      line: pick([1, 1, 7]),
      character: pick([1, 3]),
      ...(chance(0.3) ? { query: "one" } : {}),
    }
    if (chance(0.05))
      return { args: { ...args, ...pick([{ line: 0 }, { character: 1.5 }, { operation: "x" }, { line: "1" }]) } }
    return { args }
  }
  return {
    kind: "talk",
    files: Object.fromEntries(talkFiles.map((name) => [name, pick(texts)])),
    scripts: Object.fromEntries(names.map((name) => [name, script()])),
    worktree: pick(["$ROOT/work", "$ROOT/work/app", "/"]),
    config: chance(0.05)
      ? pick([false, true, undefined])
      : { ...config, ...Object.fromEntries(others.map((name) => [name, { disabled: true }])) },
    steps: Array.from({ length: 6 }, step),
  }
}

async function put(file: string, text: string) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, text, { mode: 0o755 })
}

async function runSearch(input: Search, root: string) {
  const bin = Global.Path.bin
  const replace = <T>(value: T, pairs: [string, string][]): T =>
    JSON.parse(pairs.reduce((text, [from, to]) => text.replaceAll(from, to), JSON.stringify(value)))
  const fill = <T>(value: T) => replace(value, [["$ROOT", root]])
  const plain = <T>(value: T) =>
    replace(value, [
      [bin, "$PROGRAMS"],
      [root, "$ROOT"],
    ])
  const before = { ...process.env }
  const filled = fill(input)
  await fs.rm(bin, { recursive: true, force: true })
  await fs.mkdir(bin, { recursive: true })
  for (const [name, text] of Object.entries(filled.files)) await put(path.join(root, name), text)
  for (const [name, text] of Object.entries(filled.programs)) await put(path.join(root, "bin", name), text)
  for (const [name, text] of Object.entries(filled.installed)) await put(path.join(bin, name), text)
  for (const name of [...packages, "xcode-lsp"]) await put(path.join(root, "npm", name), quiet)
  for (const name of ["tar", "unzip", "gzip", "xz", "mkdir", "chmod"])
    await fs.symlink(Bun.which(name)!, path.join(root, "bin", name))
  const asked: string[] = []
  const home = spyOn(os, "homedir").mockReturnValue(path.join(root, "home"))
  const npm = spyOn(Npm, "which").mockImplementation(async (name, program) => {
    asked.push(`${name} ${program ?? ""}`)
    return path.join(root, "npm", name)
  })
  const web = spyOn(globalThis, "fetch").mockImplementation((async (url: string) => {
    const reply = input.replies[url]
    if (!reply) return new Response("", { status: 404 })
    return "hex" in reply ? new Response(Buffer.from(reply.hex, "hex")) : Response.json(reply.json)
  }) as never)
  Object.assign(process.env, { PATH: path.join(root, "bin") }, filled.env)
  try {
    const context = { directory: filled.directory, worktree: filled.worktree } as InstanceContext
    const flags = { disableLspDownload: !input.download, experimentalLspTy: input.ty } as RuntimeFlags.Info
    const servers = Object.values(LSPServer).filter((server) => server.id !== (input.ty ? "pyright" : "ty"))
    const results: unknown[] = []
    const started = new Set<string>()
    for (const file of filled.find) {
      const extension = path.parse(file).ext || file
      const roots: [string, string][] = []
      for (const server of servers) {
        if (!server.extensions.includes(extension)) continue
        const root = await server.root(file, context)
        if (root) roots.push([server.id, root])
      }
      const plans: unknown[] = []
      for (const [id, folder] of roots) {
        if (started.has(id)) continue
        started.add(id)
        const handle = await servers
          .find((server) => server.id === id)!
          .spawn(folder, context, flags)
          .catch(() => undefined)
        if (!handle) {
          plans.push(null)
          continue
        }
        const args = handle.process.spawnargs.slice(1)
        const data = args.indexOf("-data") + 1
        if (data) {
          await fs.rm(args[data], { recursive: true, force: true })
          args[data] = "$DATA"
        }
        const program = path.basename(handle.process.spawnfile) === "node" ? "node" : handle.process.spawnfile
        plans.push([program, args, handle.initialization ?? null])
        await (handle.process as unknown as { exited: Promise<number> }).exited
      }
      results.push([roots, plans])
    }
    const log = await fs.readFile(path.join(root, "log"), "utf8").catch(() => "")
    return { ...input, results: plain({ find: results, asked, log: log.split("\n") }) }
  } finally {
    home.mockRestore()
    npm.mockRestore()
    web.mockRestore()
    for (const key of Object.keys(process.env)) if (!(key in before)) delete process.env[key]
    Object.assign(process.env, before)
    await fs.rm(bin, { recursive: true, force: true })
    await fs.mkdir(bin, { recursive: true })
  }
}

const runTalk = Effect.fnUntraced(function* (input: Talk, root: string) {
  const fill = <T>(value: T): T =>
    value === undefined ? value : JSON.parse(JSON.stringify(value).replaceAll("$ROOT", root))
  const directory = path.join(root, "work/app")
  yield* Effect.promise(async () => {
    await put(path.join(root, "bin/fake"), `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`)
    for (const [name, text] of Object.entries(input.files)) await put(path.join(directory, name), text)
    for (const name of ["outside.ts", "work/up.ts"]) await put(path.join(root, name), "x\n")
    for (const [name, script] of Object.entries(input.scripts))
      await put(path.join(root, "scripts", `${name}.json`), JSON.stringify(script))
  })
  let updates = 0
  const layer = AppNodeBuilder.build(LSP.node, [
    [Config.node, TestConfig.layer({ get: () => Effect.succeed({ lsp: fill(input.config) } as never) })],
    [RuntimeFlags.node, RuntimeFlags.layer({ disableLspDownload: true })],
    [
      EventV2Bridge.node,
      Layer.mock(EventV2Bridge.Service, { publish: (() => Effect.sync(() => void updates++)) as never }),
    ],
  ]).pipe(
    Layer.merge(
      Layer.mergeAll(
        AppNodeBuilder.build(FSUtil.node, []),
        AppNodeBuilder.build(Truncate.node, []),
        Layer.mock(Agent.Service, {
          get: () => Effect.succeed({ permission: [] } as unknown as Agent.Info),
        }),
      ),
    ),
  )
  const results = yield* Effect.gen(function* () {
    const tool = (yield* (yield* LspTool).init()) as unknown as Tool.DefWithoutID
    const lsp = yield* LSP.Service
    const results: unknown[] = []
    for (const [index, step] of input.steps.entries()) {
      const asks: unknown[] = []
      let result: unknown = null
      if (step.write) yield* Effect.promise(() => fs.writeFile(path.join(directory, step.write!), `${index}\n\nnew`))
      if (step.touch) yield* lsp.touchFile(fill(step.touch), step.mode)
      if (step.touch && !step.mode) yield* Effect.sleep(DELIVERY_MS)
      if (step.args) {
        const exit = yield* tool
          .execute(fill(step.args), {
            sessionID: SessionID.make("ses_one"),
            messageID: MessageID.make("msg_one"),
            agent: "build",
            abort: new AbortController().signal,
            messages: [],
            metadata: () => Effect.void,
            ask: (ask) => Effect.sync(() => void asks.push(ask)),
          })
          .pipe(Effect.exit)
        result = Exit.isSuccess(exit)
          ? { title: exit.value.title, output: exit.value.output, metadata: exit.value.metadata.result }
          : { error: (Cause.squash(exit.cause) as Error).message }
      }
      const settled = step.mode !== undefined || step.args !== undefined
      results.push({
        result,
        asks,
        diagnostics: settled ? Object.entries(yield* lsp.diagnostics()).toSorted(([a], [b]) => (a < b ? -1 : 1)) : null,
        status: (yield* lsp.status()).map(({ id, root }) => [id, root]),
        updates,
      })
    }
    yield* Effect.sleep(DELIVERY_MS)
    return results
  }).pipe(
    Effect.scoped,
    Effect.provide(layer),
    Effect.provideService(References.MinimumLogLevel, "None"),
    Effect.provideService(InstanceRef, {
      directory,
      worktree: fill(input.worktree),
      project: { id: "global" } as never,
    }),
  ) as Effect.Effect<unknown[]>
  const log = yield* Effect.promise(() =>
    Promise.all(
      Object.keys(input.scripts).map(async (name) => {
        const text = await fs.readFile(path.join(root, `log-${name}`), "utf8").catch(() => "")
        const messages = text.split("\n").filter(Boolean)
        const parsed = messages.map((line) => JSON.parse(line))
        return [parsed.filter((message) => message.method), parsed.filter((message) => !message.method)]
      }),
    ),
  )
  return {
    ...input,
    results: JSON.parse(
      JSON.stringify({ steps: results, log }).replaceAll(root, "$ROOT").replaceAll(root.slice(1), "$BARE"),
    ),
  }
})

export async function lspCases(seed: number, searches: number, talks: number, write: (line: string) => void) {
  const inRoot = async (run: (root: string) => Promise<unknown>) => {
    const root = await fs.realpath(await fs.mkdtemp("/tmp/tenon-lsp-"))
    try {
      return JSON.stringify(await run(root))
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  }
  for (let index = 0; index < searches; index++) write(await inRoot((root) => runSearch(search(seed + index), root)))
  for (let start = 0; start < talks; start += TOGETHER) {
    const seeds = Array.from({ length: Math.min(TOGETHER, talks - start) }, (_, index) => seed + start + index)
    const lines = seeds.map((seed) => inRoot((root) => Effect.runPromise(runTalk(talk(seed), root))))
    for (const line of await Promise.all(lines)) write(line)
  }
}

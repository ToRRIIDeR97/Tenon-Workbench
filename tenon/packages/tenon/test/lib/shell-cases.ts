import { Agent } from "@/agent/agent"
import { Config } from "@/config/config"
import { InstanceRef } from "@/effect/instance-ref"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Plugin } from "@/plugin"
import { MessageID, SessionID } from "@/session/schema"
import { ShellTool } from "@/tool/shell"
import { ShellPrompt } from "@/tool/shell/prompt"
import { Tool } from "@/tool/tool"
import { Truncate } from "@/tool/truncate"
import { CrossSpawnSpawner } from "@tenon/core/cross-spawn-spawner"
import { LayerNode } from "@tenon/core/effect/layer-node"
import { FSUtil } from "@tenon/core/fs-util"
import { Global } from "@tenon/core/global"
import { Cause, Effect, Exit, Layer, References } from "effect"
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { randomFrom } from "../../../core/test/lib/generate-thread-steps"

type Input = { shell: string; args: Record<string, unknown>; worktree?: string }
type Run = Input & { stop?: number; lines?: number; bytes?: number }

const NOT_STARTED = "the permission checks never start a process"

const parsed = {
  bash: [
    "",
    "   ",
    "ls",
    "git status --short && git diff | cat; echo done",
    "cd src && npm run test -- --watch",
    "cd ..",
    "cd /made-up; pushd /other; popd",
    "cat ../../other /made-up/hosts ./src",
    'cat "/made-up/ho sts" \'/made-up/lib\' ~/notes ~ "~/x"',
    "chmod +x /made-up/a && chmod 755 /made-up/b",
    "cat /made-up/*.conf *.md /mad?/lib [a]/b",
    "cat $HOME/x ${HOME}/y $(pwd)/z `pwd`/w /made-up/$x",
    "echo hi > /made-up/out.txt 2>&1",
    "cat < /made-up/in >> log",
    "echo $(touch /made-up/thing) `touch /made-up/x`",
    "for f in *; do mv $f /made-up/share/$f; done",
    "if true; then touch /made-up/a; else cp /made-up/b /made-up/c; fi",
    "(cd /made-up && cat hosts) & { touch /made-up/a; }",
    "FOO=bar BAZ=1 env",
    "FOO=bar",
    "sudo touch /made-up",
    "cat <<'EOF'\ntouch /made-up/a\nEOF",
    "cat <<EOF\n$(touch /made-up/a)\nEOF",
    "echo 'unclosed",
    'echo "a $(git log -1 --format="%H") b"',
    "function f() { touch /made-up/y; }; f",
    "a | b || c && ! d",
    "\\touch /made-up/a; 'touch' /made-up/b; \"touch\" /made-up/c",
    "cp -r a /made-up/ -v",
    "cat file://x http://y C:/z c:\\y",
    "[[ -f /made-up/x ]] && test -f y",
    "echo é 日本 🙂 && cat /made-up/é/日本",
    "# only a comment",
    "chmod +/../../../../made-up/a b",
    "ls # comment\ntouch /made-up/a",
    "bun x prettier --write . && npm exec tsc -- -p . && docker compose up -d",
    "constructor a b; toString; hasOwnProperty x",
    "mkdir -p /made-up/a/b/../c ./x/../../../y",
    "git\tstatus   -s",
    "cat a{b,c} /made-up/{a,b}",
    "((x=1)); let y=2; echo $((1+2))",
    "case $x in a) touch /made-up/1;; *) touch /made-up/2;; esac",
    "ls;;ls",
    ")(",
    "cat <(ls /made-up) >(tee /made-up/x)",
    "cd",
    "cd /made-up > /made-up/x",
    "cat $ROOT/outside $ROOT/outside/file $ROOT/work/app/src",
  ],
  pwsh: [
    "",
    "Get-ChildItem -Path /made-up -Recurse",
    "New-Item -Recurse -Force -LiteralPath '/made-up/a b' -Confirm x",
    "Copy-Item ./a -Destination /made-up/b -Path /made-up/c",
    "Set-Location /made-up; Get-Content hosts",
    "Set-Content -Value hi -NoNewline /made-up/x",
    "cat $HOME/x $PWD/y $PSHOME/z $HOMEX/w $home\\v",
    'cat "$HOME/x" \'$PWD/y\' "${env:TENON_SAMPLE}/a" $env:TENON_SAMPLE/b $env:TENON_MISSING/c $Env:tenon_missing',
    "cat FileSystem::/made-up/a Registry::HKLM env:PATH C:\\x variable:x",
    "cat $x/a (Get-Item /made-up/b) @(1,2) $(Get-Date)",
    'if (Test-Path "a") { New-Item /made-up/a } else { New-Item -ItemType Directory -Path /made-up/n }',
    "Get-Process | Where-Object { $_.CPU -gt 1 } | Select-Object -First 5",
    "& 'C:\\Program Files\\x.exe' --flag /made-up/a",
    '& "/made-up/git" status',
    "$x = 1; $x + 2",
    "cd ..; ls",
    "touch /made-up/a,/made-up/b",
    "cat ~ ~/x ~\\y",
    "Move-Item a b > /made-up/out 2>&1",
    "Write-Output 'unclosed",
    "foreach ($f in 1..3) { Copy-Item $f /made-up/$f }",
    "GIT status; Rename-Item -NewName b -Path /made-up/a",
    "Get-Content /made-up/* -Exclude *.x",
    "@'\ntouch /made-up/a\n'@ | cat",
    "npm run build && git push",
    "function f { touch /made-up/q }; f",
    "Get-Content (Join-Path /made-up hosts)",
    "é 日本 🙂; cat /made-up/é",
    "%{ touch /made-up/a }",
    'cat "$HOME\\v"',
    "cat env:/../../../../made-up/p",
    "cat c:/../../../../made-up/q",
  ],
  cmd: [
    "copy a.txt /made-up/b",
    "del /q /made-up/a & TYPE /made-up/x",
    "dir /s ..\\x && MD /made-up/n",
    "ren a b",
    "ren ../../../made-up/a b",
    "cd /made-up && dir",
    "type %USERPROFILE%\\x",
    "Rmdir /made-up/a",
  ],
}

const words = {
  bash: [
    ...["a", "../b", "/made-up/c", "~/d", "'/made-up/e f'", '"/made-up/g"', "$x", "$(ls /made-up)", "*.md"],
    ...["/made-up/*/x", "-r", "--", "+x", "x=1", ".", "\\ y", "é/日", "a/../../..", "2", "{a,b}", "`id`", "'", '"'],
    ...["$HOME/k", "/made-up//h/", "#n", "/"],
  ],
  pwsh: [
    ...["a", "../b", "/made-up/c", "~/d", "'/made-up/e f'", '"/made-up/g"', "$x", "(ls /made-up)", "*.md"],
    ...["/made-up/*/x", "-Path", "-Force", "-LiteralPath", "-Name", "$HOME/k", '"$PWD/../m"', "$env:TENON_SAMPLE/n"],
    ...["${env:TENON_SAMPLE}/../..", "FileSystem::/made-up/z", "a:/b", "x::y", "@(1)", "$PSHOME", "é/日"],
    ...["{ touch /made-up/q }", "'", ",", "2"],
  ],
}
const names = {
  bash: [
    ...["touch", "cat", "cd", "cp", "chmod", "git log", "npm run", "echo", "mv", "x", "env A=1", "sudo touch"],
    ...["mkdir -p", "! ls", "CAT", "rm"],
  ],
  pwsh: [
    ...["touch", "Get-Content", "cd", "Set-Location", "Copy-Item", "git log", "npm run", "Write-Output", "New-Item"],
    ...["x", "& cat", "ADD-CONTENT", "$y =", "dir", "type", "MKDIR", "Remove-Item"],
  ],
}
const joints = {
  bash: [
    "; ",
    " && ",
    " || ",
    " | ",
    "\n",
    " & ",
    " > /made-up/o ",
    " 2>&1; ",
    " < in; ",
    "; do ",
    " <<E\n",
    "\nE\n",
  ].concat([" $( ", " ) ", "; }; { "]),
  pwsh: ["; ", " && ", " | ", "\n", " > /made-up/o; ", " 2>&1; ", " | % { ", " } ", " $( ", " ) "],
}

function generate(seed: number): Input {
  const random = randomFrom(seed)
  const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)] as T
  const shell = pick(["bash", "bash", "bash", "sh", "pwsh", "pwsh", "powershell", "cmd"])
  const kind = shell === "pwsh" || shell === "powershell" ? "pwsh" : "bash"
  const parts = Array.from({ length: 1 + Math.floor(random() * 4) }, () => {
    const command = [pick(random() < 0.1 ? names.pwsh : names[kind])]
    while (random() < 0.65) command.push(pick(words[kind]))
    return command.join(random() < 0.05 ? "  " : " ")
  })
  const command = parts.reduce((text, part) => text + pick(joints[kind]) + part)
  const workdir = random() < 0.2 ? { workdir: pick(["src", "..", "/made-up", "$ROOT/work", "../../x", "~"]) } : {}
  return {
    shell: `$ROOT/bin/${shell}`,
    args: { command, ...workdir },
    worktree: pick(["$ROOT/work", "$ROOT/work/app", "/"]),
  }
}

const harmless = (command: string, more: Partial<Run> = {}, args: Record<string, unknown> = {}): Run => ({
  shell: "/bin/bash",
  args: { command, ...args },
  ...more,
})

const runs: Run[] = [
  ...["", "src", "missing", "$ROOT/outside", "../..", "$ROOT/work", "note.txt"].map((workdir) =>
    harmless("pwd", {}, { workdir }),
  ),
  ...[0, -1, 1.5, "3", null, 60_000].map((timeout) => harmless("echo x", {}, { timeout })),
  { shell: "/bin/bash", args: {} },
  { shell: "/bin/bash", args: { command: 3 } },
  harmless("echo one; echo two"),
  harmless("echo err >&2; exit 3"),
  harmless("printf ''"),
  harmless("printf 'no newline'"),
  harmless("printf '\\n\\n'"),
  harmless("printf '\\xef\\xbb\\xbfbom \\xef\\xbb\\xbf'"),
  harmless("printf 'a\\xffb\\xe2\\x82'"),
  harmless("printf '\\xe2'; sleep 0.1; printf '\\x82\\xac \\xf0\\x9f'; sleep 0.1; printf '\\x99\\x82'"),
  harmless("exec sh -c 'exit 200'"),
  harmless("no-such-command-here"),
  harmless("echo $0; echo $#"),
  harmless('echo "[$TENON_SERVER_PASSWORD][$tenon_mail_token][$SAMPLE]"'),
  harmless('read x; echo "got [$x]"'),
  harmless("echo $0", { shell: "/bin/sh" }),
  harmless("seq 1 2000"),
  harmless("seq 1 2001"),
  harmless("seq 1 1999; printf x"),
  harmless("printf '%051200d' 0"),
  harmless("printf '%051201d' 0"),
  harmless("seq 1 60000"),
  harmless("seq 1 30; printf '%090000d' 0; echo; echo end"),
  harmless("printf 'é%.0s' $(seq 1 12000)"),
  harmless("printf '%030000d' 0"),
  harmless("printf '%030001d' 0"),
  harmless("seq 1 10", { lines: 3 }),
  harmless("seq 1 10", { bytes: 8 }),
  harmless("sleep 3", {}, { timeout: 200 }),
  harmless("echo before; trap '' TERM; echo ready; sleep 0.6; echo after; exit 5", { stop: 300 }),
  harmless("echo before; sleep 3; echo never", { stop: 300 }),
  harmless("sleep 2 & echo started"),
  harmless("(sleep 0.1; echo late) & echo early"),
  harmless("(sleep 2; echo never) & echo early; exit 4"),
]

const use = Effect.fnUntraced(function* (input: Run, root: string, spawner: Layer.Layer<ChildProcessSpawner>) {
  const fill = (text: string) => text.replaceAll("$ROOT", root)
  const log = { asks: [] as unknown[], progress: [] as unknown[] }
  const layer = Layer.mergeAll(
    spawner,
    LayerNode.compile(FSUtil.node),
    RuntimeFlags.layer({}),
    Layer.mock(Config.Service, { get: () => Effect.succeed({ shell: fill(input.shell) } as never) }),
    Layer.mock(Agent.Service, { get: () => Effect.succeed({} as Agent.Info) }),
    Layer.mock(Plugin.Service, {
      trigger: ((_name: string, _input: unknown, output: { env: Record<string, string> }) => {
        Object.assign(output.env, { SAMPLE: "sample", TENON_SERVER_PASSWORD: "secret", tenon_mail_token: "secret" })
        return Effect.succeed(output)
      }) as Plugin.Interface["trigger"],
    }),
    Layer.mock(Truncate.Service, {
      limits: () =>
        Effect.succeed({ maxLines: input.lines ?? Truncate.MAX_LINES, maxBytes: input.bytes ?? Truncate.MAX_BYTES }),
      write: (text) =>
        Effect.promise(async () => {
          const file = path.join(root, `tool_${crypto.randomUUID().replaceAll("-", "")}`)
          await writeFile(file, text)
          return file
        }),
    }),
  )
  const abort = new AbortController()
  if (input.stop) setTimeout(() => abort.abort(), input.stop)
  const exit = yield* Effect.gen(function* () {
    const tool = (yield* (yield* ShellTool).init()) as unknown as Tool.DefWithoutID
    return yield* tool.execute(JSON.parse(fill(JSON.stringify(input.args))), {
      sessionID: SessionID.make("ses_one"),
      messageID: MessageID.make("msg_one"),
      agent: "build",
      abort: abort.signal,
      messages: [],
      extra: {},
      metadata: (value) => Effect.sync(() => void log.progress.push(value.metadata)),
      ask: (value) => Effect.sync(() => void log.asks.push(value)),
    })
  }).pipe(
    Effect.provide(layer),
    Effect.provideService(References.MinimumLogLevel, "None"),
    Effect.provideService(InstanceRef, {
      directory: path.join(root, "work/app"),
      worktree: fill(input.worktree ?? "$ROOT/work"),
      project: {} as never,
    }),
    Effect.exit,
  )
  const file = Exit.isSuccess(exit) ? (exit.value.metadata as { outputPath?: string }).outputPath : undefined
  const saved = file ? yield* Effect.promise(() => readFile(file, "utf8")) : null
  const result = Exit.isSuccess(exit)
    ? { title: exit.value.title, output: exit.value.output, metadata: exit.value.metadata }
    : { error: (Cause.squash(exit.cause) as Error).message }
  const tidy = (value: unknown): unknown => {
    if (typeof value === "string") {
      const text = value
        .replaceAll(root, "$ROOT")
        .replaceAll(os.homedir(), "$HOMEDIR")
        .replaceAll(/\$ROOT\/tool_\w+/g, "$FILE")
      return text.length > 1000 ? `${text.slice(0, 200)}<${text.length}>${text.slice(-200)}` : text
    }
    if (Array.isArray(value)) return value.map(tidy)
    if (!value || typeof value !== "object") return value
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, tidy(item)]))
  }
  const progress = [log.progress.at(0), log.progress.at(-1)].filter((item) => item !== undefined)
  return tidy({ ...input, asks: log.asks, result, saved, progress })
})

const nothing = Layer.mock(ChildProcessSpawner, {
  spawn: () => Effect.die(new Error(NOT_STARTED)),
  lines: () => Effect.die(new Error(NOT_STARTED)),
})

async function inFolder(work: (root: string) => Promise<void>) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "tenon-shell-")))
  process.env.TENON_SAMPLE = "/made-up/sample"
  try {
    for (const folder of ["work/app/src", "outside", "bin"]) await mkdir(path.join(root, folder), { recursive: true })
    await writeFile(path.join(root, "work/app/note.txt"), "note")
    for (const name of ["bash", "sh", "pwsh", "powershell", "cmd"]) await writeFile(path.join(root, "bin", name), "")
    await work(root)
  } finally {
    delete process.env.TENON_SAMPLE
    await rm(root, { recursive: true, force: true })
  }
}

export const shellScans = (seed: number, count: number, write: (line: string) => void) =>
  inFolder(async (root) => {
    const known = Object.entries({ ...parsed, sh: parsed.bash.slice(0, 6), powershell: parsed.pwsh.slice(0, 12) })
    const inputs = [
      ...known.flatMap(([shell, list]) =>
        list.map((command): Input => ({ shell: `$ROOT/bin/${shell}`, args: { command } })),
      ),
      ...Array.from({ length: count }, (_, index) => generate(seed + index)),
    ]
    for (const input of inputs) {
      const { result, saved, progress, ...found } = (await Effect.runPromise(use(input, root, nothing))) as Record<
        string,
        { error?: string }
      >
      if (result?.error !== NOT_STARTED) throw new Error(`Unexpected result: ${JSON.stringify([input, result])}`)
      write(JSON.stringify(found))
    }
  })

export const shellRuns = (write: (line: string) => void) =>
  inFolder(async (root) => {
    const spawner = LayerNode.compile(CrossSpawnSpawner.node)
    for (const input of runs) write(JSON.stringify(await Effect.runPromise(use(input, root, spawner))))
  })

export function shellDescriptions() {
  const limits = { maxLines: 111_111, maxBytes: 222_222 }
  const describe = (name: string, platform: NodeJS.Platform) =>
    ShellPrompt.render(name, platform, limits, 333_333)
      .description.replace(`OS: ${platform}, Shell: ${name}`, "OS: {{os}}, Shell: {{shell}}")
      .replaceAll(Global.Path.tmp, "{{tmp}}")
      .replaceAll("111111", "{{lines}}")
      .replaceAll("222222", "{{bytes}}")
      .replaceAll("333333", "{{timeout}}")
  const descriptions = {
    bash: describe("bash", "linux"),
    cmd: describe("cmd", "win32"),
    pwsh: describe("pwsh", "linux"),
    "pwsh on Windows": describe("pwsh", "win32"),
    powershell: describe("powershell", "linux"),
    "powershell on Windows": describe("powershell", "win32"),
  }
  return JSON.stringify(descriptions, null, 2) + "\n"
}

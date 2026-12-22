#!/usr/bin/env bun
import { spawn, spawnSync } from "node:child_process"
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseArgs } from "node:util"

const { values } = parseArgs({
  options: {
    app: { type: "string" },
    label: { type: "string", default: "app" },
    runs: { type: "string", default: "5" },
    settle: { type: "string", default: "20000" },
    port: { type: "string", default: "4517" },
    args: { type: "string", default: "" },
    "size-path": { type: "string" },
  },
})

if (!values.app) throw new Error("--app <executable> is required")
if (process.platform !== "linux") throw new Error("bench-startup reads /proc and runs on Linux only")

const app = values.app
const runs = Number(values.runs)
const settle = Number(values.settle)
const port = Number(values.port)
const extraArgs = values.args ? values.args.split(" ") : []

type Sample = {
  serverListening?: number
  windowReady?: number
  firstRoute?: number
  bootstrapSettled?: number
  pssTotalMiB: number
  pssHostMiB: number
  pssServerMiB: number
  processes: number
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function children(pid: number): number[] {
  const all = readdirSync("/proc").filter((entry) => /^\d+$/.test(entry))
  const parents = new Map<number, number[]>()
  for (const entry of all) {
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, "utf8")
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1])
      parents.set(ppid, [...(parents.get(ppid) ?? []), Number(entry)])
    } catch {}
  }
  const out: number[] = []
  const walk = (id: number) => {
    for (const child of parents.get(id) ?? []) {
      out.push(child)
      walk(child)
    }
  }
  walk(pid)
  return out
}

function pssKiB(pid: number) {
  try {
    const match = readFileSync(`/proc/${pid}/smaps_rollup`, "utf8").match(/^Pss:\s+(\d+)/m)
    return match ? Number(match[1]) : 0
  } catch {
    return 0
  }
}

function commandLine(pid: number) {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ")
  } catch {
    return ""
  }
}

function isServer(pid: number) {
  const cmd = commandLine(pid)
  return cmd.includes("tenon-server") || cmd.includes("--utility-sub-type=node.mojom.NodeService")
}

function milestones(home: string) {
  const files: string[] = []
  const walk = (dir: string) => {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry)
      const info = lstatSync(path)
      if (info.isDirectory()) walk(path)
      else if (entry === "main.log") files.push(path)
    }
  }
  walk(join(home, ".config"))
  const text = files.map((file) => readFileSync(file, "utf8")).join("\n")
  const find = (marker: string) => {
    const at = text.indexOf(marker)
    if (at < 0) return undefined
    const match = text.slice(at, at + 400).match(/"?sinceProcessStart"?\s*:\s*(\d+)/)
    return match ? Number(match[1]) : undefined
  }
  return {
    windowReady: find("window ready to show"),
    firstRoute: find("first-route"),
    bootstrapSettled: find("bootstrap-settled"),
  }
}

async function listening(started: number, deadline: number) {
  while (Date.now() < deadline) {
    try {
      await fetch(`http://127.0.0.1:${port}/global/health`, { signal: AbortSignal.timeout(500) })
      return Date.now() - started
    } catch {}
    await sleep(25)
  }
  return undefined
}

async function once(): Promise<Sample> {
  const home = mkdtempSync(join(tmpdir(), "tenon-bench-"))
  const started = Date.now()
  const child = spawn(app, extraArgs, {
    env: { ...process.env, HOME: home, TENON_PORT: String(port), XDG_CONFIG_HOME: join(home, ".config") },
    stdio: "ignore",
  })
  const serverListening = await listening(started, started + 60_000)
  await sleep(Math.max(0, settle - (Date.now() - started)))
  const pids = [child.pid!, ...children(child.pid!)]
  let host = 0
  let server = 0
  for (const pid of pids) {
    const kib = pssKiB(pid)
    if (isServer(pid)) server += kib
    else host += kib
  }
  const marks = milestones(home)
  const tree = [child.pid!, ...children(child.pid!)]
  child.kill("SIGTERM")
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 10_000)
    child.once("exit", () => {
      clearTimeout(timer)
      resolve(undefined)
    })
  })
  for (const pid of tree) spawnSync("kill", ["-9", String(pid)])
  while (await listening(Date.now(), Date.now() + 200)) await sleep(200)
  await sleep(500)
  rmSync(home, { recursive: true, force: true })
  return {
    serverListening,
    ...marks,
    pssTotalMiB: (host + server) / 1024,
    pssHostMiB: host / 1024,
    pssServerMiB: server / 1024,
    processes: pids.length,
  }
}

function median(values: (number | undefined)[]) {
  const sorted = values.filter((value): value is number => value !== undefined).sort((a, b) => a - b)
  if (!sorted.length) return undefined
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

function diskMiB(path: string) {
  const result = spawnSync("du", ["-sk", path], { encoding: "utf8" })
  return Number(result.stdout.split("\t")[0]) / 1024
}

const samples: Sample[] = []
await once()
for (let index = 0; index < runs; index++) samples.push(await once())

const keys = Object.keys(samples[0]) as (keyof Sample)[]
const summary = Object.fromEntries(keys.map((key) => [key, median(samples.map((sample) => sample[key]))]))
console.log(
  JSON.stringify(
    {
      label: values.label,
      runs,
      settleMs: settle,
      ...(values["size-path"] ? { installedMiB: diskMiB(values["size-path"]) } : {}),
      median: summary,
      samples,
    },
    null,
    2,
  ),
)

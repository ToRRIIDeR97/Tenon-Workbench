import os from "os"
import path from "path"
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "fs/promises"
import type { ParallelResult, ParallelTask } from "./run-parallel"

export type Weigh = (file: string) => number

export function partitionFiles(files: readonly string[], shardCount: number, weigh: Weigh = () => 1): string[][] {
  const count = Math.max(1, Math.min(shardCount, files.length))
  const shards = Array.from({ length: count }, () => ({ load: 0, files: [] as string[] }))
  const ordered = files
    .map((file, index) => ({ file, index, weight: weigh(file) }))
    .toSorted((a, b) => b.weight - a.weight || a.index - b.index)
  for (const entry of ordered) {
    const lightest = shards.reduce((best, shard) => (shard.load < best.load ? shard : best))
    lightest.files.push(entry.file)
    lightest.load += entry.weight
  }
  return shards.map((shard) => shard.files.toSorted()).filter((shard) => shard.length > 0)
}

export function parseShardCount(value: string | undefined, cores = os.availableParallelism()): number {
  if (value === undefined || value === "auto") return Math.max(1, cores)
  if (value === "half") return Math.max(1, Math.floor(cores / 2))
  return Math.max(1, Math.floor(Number(value)) || 1)
}

export type Timings = Record<string, number>

export function parseJunitTimings(xml: string): Timings {
  const timings: Timings = {}
  for (const match of xml.matchAll(/<testsuite\b[^>]*>/g)) {
    const file = /\bfile="([^"]+)"/.exec(match[0])?.[1]
    const time = Number(/\btime="([^"]+)"/.exec(match[0])?.[1])
    if (file && Number.isFinite(time)) timings[file] = (timings[file] ?? 0) + time
  }
  return timings
}

export function weighByTimings(timings: Timings, sizes: Record<string, number>): Weigh {
  const known = Object.values(timings)
  if (known.length === 0) return (file) => sizes[file] ?? 1
  const average = known.reduce((sum, time) => sum + time, 0) / known.length
  return (file) => timings[file] ?? average
}

async function readTimings(file: string): Promise<Timings> {
  return readFile(file, "utf8")
    .then((text) => JSON.parse(text) as Timings)
    .catch(() => ({}))
}

async function runShards(tasks: ParallelTask[]): Promise<ParallelResult[]> {
  return Promise.all(
    tasks.map(async (task): Promise<ParallelResult> => {
      const started = performance.now()
      const proc = Bun.spawn(task.command, {
        cwd: task.cwd ?? process.cwd(),
        stdout: "pipe",
        stderr: "pipe",
        env: process.env,
      })
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ])
      return {
        name: task.name,
        exitCode,
        durationMs: performance.now() - started,
        output: [stdout, stderr].filter(Boolean).join(""),
      }
    }),
  )
}

if (import.meta.main) {
  const raw = process.argv.slice(2)
  const sep = raw.indexOf("--")
  const configArgs = sep === -1 ? raw : raw.slice(0, sep)
  const passThrough = sep === -1 ? [] : raw.slice(sep + 1)

  let shardValue: string | undefined
  let globPattern = "test/**/*.test.{ts,tsx}"
  const bunFlags: string[] = []

  for (let i = 0; i < configArgs.length; i += 1) {
    const arg = configArgs[i]!
    if (arg === "--shards" && configArgs[i + 1]) {
      shardValue = configArgs[i + 1]
      i += 1
      continue
    }
    if (arg === "--glob" && configArgs[i + 1]) {
      globPattern = configArgs[i + 1]!
      i += 1
      continue
    }
    bunFlags.push(arg)
  }

  if (passThrough.length > 0) {
    const proc = Bun.spawn([process.execPath, "test", ...bunFlags, ...passThrough], {
      cwd: process.cwd(),
      stdout: "inherit",
      stderr: "inherit",
      env: process.env,
    })
    process.exit(await proc.exited)
  }

  const files = (
    await Array.fromAsync(new Bun.Glob(globPattern).scan({ cwd: process.cwd(), onlyFiles: true }))
  ).toSorted()
  if (files.length === 0) {
    console.error(`No test files matched ${globPattern}`)
    process.exit(1)
  }

  const timingsFile = path.join(process.cwd(), "node_modules", ".cache", "test-timings.json")
  const timings = await readTimings(timingsFile)
  const sizes = Object.fromEntries(await Promise.all(files.map(async (file) => [file, (await stat(file)).size])))
  const shards = partitionFiles(files, parseShardCount(shardValue), weighByTimings(timings, sizes))
  const reports = await mkdtemp(path.join(os.tmpdir(), "tenon-test-shards-"))
  const tasks: ParallelTask[] = shards.map((shard, index) => ({
    name: `shard-${index + 1}/${shards.length} (${shard.length} files)`,
    command: [
      process.execPath,
      "test",
      ...bunFlags,
      "--reporter=junit",
      `--reporter-outfile=${path.join(reports, `shard-${index}.xml`)}`,
      ...shard.map((file) => `./${file}`),
    ],
  }))

  const results = await runShards(tasks)
  const measured = await Promise.all(
    shards.map((_, index) =>
      readFile(path.join(reports, `shard-${index}.xml`), "utf8")
        .then(parseJunitTimings)
        .catch(() => ({})),
    ),
  )
  const merged = Object.fromEntries(
    Object.entries(Object.assign({}, timings, ...measured) as Timings).filter(([file]) => files.includes(file)),
  )
  await mkdir(path.dirname(timingsFile), { recursive: true })
  await writeFile(timingsFile, JSON.stringify(merged))
  await rm(reports, { recursive: true, force: true })

  let failed = 0
  for (const result of results) {
    const seconds = (result.durationMs / 1000).toFixed(2)
    const status = result.exitCode === 0 ? "ok" : `failed (${result.exitCode})`
    console.log(`[shards] ${result.name}: ${status} in ${seconds}s`)
    if (result.exitCode !== 0) {
      failed = result.exitCode
      if (result.output) process.stderr.write(result.output)
    }
  }
  process.exit(failed)
}

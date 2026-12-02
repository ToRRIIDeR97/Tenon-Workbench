import type { ParallelResult, ParallelTask } from "./run-parallel"

export function partitionFiles(files: readonly string[], shardCount: number): string[][] {
  const count = Math.max(1, Math.min(shardCount, files.length))
  const shards: string[][] = Array.from({ length: count }, () => [])
  for (let index = 0; index < files.length; index += 1) {
    shards[index % count]!.push(files[index]!)
  }
  return shards.filter((shard) => shard.length > 0)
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
  const separator = process.argv.indexOf("--")
  const raw = process.argv.slice(2)
  const sep = raw.indexOf("--")
  const configArgs = sep === -1 ? raw : raw.slice(0, sep)
  const passThrough = sep === -1 ? [] : raw.slice(sep + 1)

  let shardCount = 3
  let globPattern = "test/**/*.test.{ts,tsx}"
  const bunFlags: string[] = []

  for (let i = 0; i < configArgs.length; i += 1) {
    const arg = configArgs[i]!
    if (arg === "--shards" && configArgs[i + 1]) {
      shardCount = Math.max(1, Number(configArgs[i + 1]) || 1)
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

  if (separator !== -1 && passThrough.length > 0) {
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

  const shards = partitionFiles(files, shardCount)
  const tasks: ParallelTask[] = shards.map((shard, index) => ({
    name: `shard-${index + 1}/${shards.length} (${shard.length} files)`,
    command: [process.execPath, "test", ...bunFlags, ...shard],
  }))

  const results = await runShards(tasks)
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

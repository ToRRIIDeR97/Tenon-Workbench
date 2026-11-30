export interface ParallelTask {
  name: string
  command: string[]
  cwd?: string
}

export interface ParallelResult {
  name: string
  exitCode: number
  durationMs: number
  output: string
}

export async function runParallel(tasks: ParallelTask[]): Promise<ParallelResult[]> {
  if (tasks.length === 0) return []
  const procs = new Set<ReturnType<typeof Bun.spawn>>()
  let aborted = false

  const results = await Promise.all(
    tasks.map(async (task): Promise<ParallelResult> => {
      const started = performance.now()
      const proc = Bun.spawn(task.command, {
        cwd: task.cwd ?? process.cwd(),
        stdout: "pipe",
        stderr: "pipe",
        env: process.env,
      })
      procs.add(proc)
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ])
      procs.delete(proc)
      const durationMs = performance.now() - started
      const output = [stdout, stderr].filter(Boolean).join("")
      if (exitCode !== 0 && !aborted) {
        aborted = true
        for (const other of procs) other.kill()
      }
      return { name: task.name, exitCode, durationMs, output }
    }),
  )

  return results
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  if (args.length === 0) {
    console.error("Usage: bun run-parallel.ts <script1> <script2> ...")
    process.exit(1)
  }

  const tasks: ParallelTask[] = args.map((script) => ({
    name: script,
    command: [process.execPath, "run", script],
  }))

  const results = await runParallel(tasks)
  let failed = 0
  for (const result of results) {
    const seconds = (result.durationMs / 1000).toFixed(2)
    const status = result.exitCode === 0 ? "ok" : `failed (${result.exitCode})`
    console.log(`[parallel] ${result.name}: ${status} in ${seconds}s`)
    if (result.exitCode !== 0) {
      failed = result.exitCode
      if (result.output) process.stderr.write(result.output)
    }
  }
  process.exit(failed)
}

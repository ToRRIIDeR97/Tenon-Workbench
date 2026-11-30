import { describe, expect, test } from "bun:test"
import { runParallel } from "./run-parallel"

describe("runParallel", () => {
  test("runs independent commands concurrently and collects exit codes", async () => {
    const results = await runParallel([
      { name: "first", command: [process.execPath, "-e", "console.log('one')"] },
      { name: "second", command: [process.execPath, "-e", "console.log('two')"] },
    ])
    expect(results.map((item) => item.exitCode)).toEqual([0, 0])
    expect(results[0]?.output.trim()).toBe("one")
    expect(results[1]?.output.trim()).toBe("two")
  })

  test("returns non-zero exit code when a task fails", async () => {
    const results = await runParallel([
      { name: "ok", command: [process.execPath, "-e", "process.exit(0)"] },
      { name: "fail", command: [process.execPath, "-e", "console.error('boom'); process.exit(2)"] },
    ])
    const failed = results.find((item) => item.name === "fail")
    expect(failed?.exitCode).toBe(2)
    expect(failed?.output).toContain("boom")
  })
})

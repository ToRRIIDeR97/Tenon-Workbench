import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { HarnessConsole } from "../src/harness/console"
import { harnessEnvironment } from "../src/harness/env"

const noPreload = ""

function loadPreload() {
  const calls: unknown[][] = []
  const record =
    (name: string) =>
    (...args: unknown[]) => {
      calls.push([name, ...args])
      return name
    }
  const childProcess: Record<string, unknown> = { spawn: record("spawn"), execFile: record("execFile") }
  let synced = false
  const modules: Record<string, unknown> = {
    "node:child_process": childProcess,
    "node:module": { syncBuiltinESMExports: () => (synced = true) },
  }
  new Function("require", HarnessConsole.preload)((name: string) => modules[name])
  return { childProcess: childProcess as Record<string, (...args: unknown[]) => unknown>, calls, synced: () => synced }
}

describe("HarnessConsole.preload", () => {
  test("keeps detached children in the harness's hidden console", () => {
    const loaded = loadPreload()
    loaded.childProcess.spawn("powershell", ["-Command", "x"], { detached: true, windowsHide: true, shell: true })
    loaded.childProcess.spawn("npm run dev", { detached: true, cwd: "C:\\work" })
    loaded.childProcess.execFile("node", ["serve"], { detached: true }, () => undefined)
    expect(loaded.calls.map((call) => call.find((arg) => typeof arg === "object" && !Array.isArray(arg)))).toEqual([
      { detached: false, windowsHide: true, shell: true },
      { detached: false, cwd: "C:\\work" },
      { detached: false },
    ])
    expect(loaded.synced()).toBe(true)
  })

  test("leaves calls without detach untouched", () => {
    const loaded = loadPreload()
    const options = { cwd: "C:\\work" }
    loaded.childProcess.spawn("git", ["status"], options)
    loaded.childProcess.spawn("git")
    expect(loaded.calls).toEqual([
      ["spawn", "git", ["status"], options],
      ["spawn", "git"],
    ])
  })
})

describe("HarnessConsole.nodeOptions", () => {
  test("requires the preload ahead of configured options with a path Node can parse", () => {
    expect(HarnessConsole.nodeOptions("--max-old-space-size=4096", "C:\\Users\\Jo Doe\\state\\keep.cjs")).toBe(
      '--require "C:/Users/Jo Doe/state/keep.cjs" --max-old-space-size=4096',
    )
    expect(HarnessConsole.nodeOptions(undefined, "/tmp/keep.cjs")).toBe('--require "/tmp/keep.cjs"')
  })

  test("adds nothing until a preload is written", () => {
    expect(HarnessConsole.nodeOptions("--inspect", noPreload)).toBe("--inspect")
    expect(HarnessConsole.nodeOptions(undefined, noPreload)).toBeUndefined()
  })

  test("is added to the harness environment only when a preload exists", () => {
    expect(harnessEnvironment({}, { PATH: "C:\\bin" }, "C:\\state\\keep.cjs")).toEqual({
      PATH: "C:\\bin",
      NODE_OPTIONS: '--require "C:/state/keep.cjs"',
    })
    expect(harnessEnvironment({ NODE_OPTIONS: "--inspect" }, { NODE_OPTIONS: "--leak" }, noPreload)).toEqual({
      NODE_OPTIONS: "--inspect",
    })
  })
})

describe("HarnessConsole.writePreload", () => {
  test("writes no preload outside Windows", async () => {
    const directory = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "harness-console-")), "out")
    expect(await Effect.runPromise(HarnessConsole.writePreload(directory, "darwin"))).toBeUndefined()
    expect(await fs.stat(directory).catch(() => undefined)).toBeUndefined()
  })

  test("writes the preload on Windows", async () => {
    const directory = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "harness-console-")), "out")
    const file = await Effect.runPromise(HarnessConsole.writePreload(directory, "win32"))
    expect(file).toBe(path.join(directory, "keep-children-in-console.cjs"))
    expect(await fs.readFile(file!, "utf8")).toBe(HarnessConsole.preload)
  })
})

import { describe, expect, test } from "bun:test"
import { createOlderVersionPreparation, type OlderVersionSteps } from "./older-version"

function setup(overrides: Partial<OlderVersionSteps> = {}) {
  const calls: string[] = []
  const step =
    <T>(name: string, value: T) =>
    () => {
      calls.push(name)
      return value
    }
  const prepare = createOlderVersionPreparation({
    ask: step("ask", Promise.resolve(true)),
    confirmQuit: step("confirmQuit", true),
    busy: (busy) => void calls.push(`busy ${busy}`),
    stop: step("stop", Promise.resolve()),
    unpack: step("unpack", Promise.resolve(3)),
    done: step("done", Promise.resolve()),
    failed: step("failed", Promise.resolve()),
    quit: step("quit", undefined),
    relaunch: step("relaunch", undefined),
    log: () => undefined,
    ...overrides,
  })
  return { calls, prepare }
}

describe("preparing for an older version", () => {
  test("stops the server before converting, then quits", async () => {
    const { calls, prepare } = setup()
    await Promise.all([prepare(), prepare()])
    expect(calls).toEqual(["ask", "confirmQuit", "busy true", "stop", "unpack", "busy false", "done", "quit"])
  })

  test("changes nothing when the user declines or keeps unsaved edits", async () => {
    const declined = setup({ ask: () => Promise.resolve(false) })
    await declined.prepare()
    expect(declined.calls).toEqual([])
    const unsaved = setup({ confirmQuit: () => false })
    await unsaved.prepare()
    expect(unsaved.calls).toEqual(["ask"])
  })

  test("reports a failed conversion and restarts the app", async () => {
    const { calls, prepare } = setup({ unpack: () => Promise.reject(new Error("disk full")) })
    await prepare()
    expect(calls.slice(-3)).toEqual(["busy false", "failed", "relaunch"])
  })
})

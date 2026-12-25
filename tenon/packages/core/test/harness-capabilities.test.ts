import { describe, expect, test } from "bun:test"
import { Harness } from "@tenon/schema/harness"
import { HarnessCapabilities } from "@tenon/core/harness/capabilities"
import { HarnessComputerUse } from "@tenon/core/harness/computer-use"
import { resolveBridgeRuntime } from "@tenon/core/harness/mcp-stdio-bridge"
import { HarnessSkills } from "@tenon/core/harness/skills"
import { NATIVE_COMPACT } from "@tenon/core/session"

describe("HarnessCapabilities", () => {
  test("returns unified capabilities for built-in and custom harnesses", () => {
    expect(HarnessCapabilities.forInstance(Harness.Antigravity)).toEqual({
      askUserLongWait: true,
      nativeCompact: false,
      nativeComputerUse: false,
    })
    expect(HarnessCapabilities.forInstance(Harness.ClaudeCode)).toEqual({
      askUserLongWait: true,
      nativeCompact: true,
      nativeComputerUse: true,
    })
    expect(HarnessCapabilities.forInstance(Harness.OpenCodeAcp)).toEqual({
      askUserLongWait: true,
      nativeCompact: true,
      nativeComputerUse: false,
    })
    expect(HarnessCapabilities.forInstance(Harness.Codex)).toEqual({
      askUserLongWait: false,
      nativeCompact: true,
      nativeComputerUse: true,
    })
    expect(HarnessCapabilities.forInstance(Harness.CodeTonomy)).toEqual({
      askUserLongWait: true,
      nativeCompact: true,
      nativeComputerUse: false,
    })
    expect(HarnessCapabilities.forInstance("custom-acp")).toEqual({
      askUserLongWait: false,
      nativeCompact: false,
      nativeComputerUse: false,
    })
  })

  test("NATIVE_COMPACT and HarnessComputerUse.serverFor delegate to HarnessCapabilities", () => {
    expect([...NATIVE_COMPACT].sort()).toEqual(
      [Harness.ClaudeCode, Harness.Codex, Harness.OpenCodeAcp, Harness.CodeTonomy].sort(),
    )
    expect(HarnessComputerUse.serverFor(Harness.Codex, "cua-driver")).toBeUndefined()
    expect(HarnessComputerUse.serverFor(Harness.ClaudeCode, "cua-driver")).toBeUndefined()
    expect(HarnessComputerUse.serverFor(Harness.Antigravity, "cua-driver")).toBeDefined()
  })

  test("Command Code's reported /compact is dropped on Windows and POSIX, other agents keep theirs", () => {
    const commands = [{ name: "compact" }, { name: "/review" }]
    const windows = { id: "my-agent", command: String.raw`C:\Users\sense\AppData\Roaming\npm\command-code.CMD` }
    const posix = { id: "my-agent", command: "/usr/local/bin/command-code" }
    expect(HarnessCapabilities.withoutNoopCompact(windows, commands)).toEqual([{ name: "/review" }])
    expect(HarnessCapabilities.withoutNoopCompact(posix, [{ name: "/compact" }])).toEqual([])
    expect(HarnessCapabilities.withoutNoopCompact({ id: "command-code" }, commands)).toEqual([{ name: "/review" }])
    expect(HarnessCapabilities.withoutNoopCompact({ id: Harness.Antigravity, command: "agy" }, commands)).toBe(commands)
    expect(HarnessCapabilities.withoutNoopCompact({ id: Harness.CodeTonomy, command: "Codetonomy" }, commands)).toBe(
      commands,
    )
    expect(HarnessCapabilities.withoutNoopCompact({ id: "codetonomy" }, [{ name: "/compact" }])).toEqual([
      { name: "/compact" },
    ])
  })

  test("resolves Antigravity skill locations on Windows and POSIX paths", () => {
    const posix = HarnessSkills.locations({ id: Harness.Antigravity, driver: "acp", command: "/usr/local/bin/agy" })
    const win = HarnessSkills.locations({
      id: Harness.Antigravity,
      driver: "acp",
      command: "C:\\Users\\sense\\AppData\\Local\\agy\\bin\\agy.EXE",
    })
    expect(posix).toEqual(win)
    expect(posix?.global).toContain(".gemini/antigravity-cli/skills")
    expect(posix?.global).toContain(".agents/skills")
  })
})

describe("connectsHttpMcp", () => {
  test("Command Code connects over HTTP when it says it can; every other harness keeps the stdio bridge", () => {
    for (const command of [
      "command-code",
      "C:\\Users\\dev\\AppData\\Roaming\\npm\\command-code.cmd",
      "/usr/local/bin/commandcode",
    ]) {
      expect(HarnessCapabilities.connectsHttpMcp({ command }, true)).toBe(true)
      expect(HarnessCapabilities.connectsHttpMcp({ command }, false)).toBe(false)
    }
    for (const command of ["claude-agent-acp", "agy", "opencode", "Codetonomy", undefined])
      expect(HarnessCapabilities.connectsHttpMcp({ command }, true)).toBe(false)
  })
})

describe("resolveBridgeRuntime", () => {
  test("uses execPath outside Electron and prefers native node/bun binaries over Windows shims inside Electron", () => {
    expect(resolveBridgeRuntime({ execPath: "/opt/bun/bin/bun", isElectron: false, find: () => null })).toBe(
      "/opt/bun/bin/bun",
    )
    expect(
      resolveBridgeRuntime({
        execPath: "C:\\Program Files\\Tenon Workbench\\Tenon Workbench.exe",
        isElectron: true,
        find: (cmd) =>
          cmd === "bun" ? "C:\\Users\\dev\\AppData\\Roaming\\npm\\bun.CMD" : "C:\\Program Files\\nodejs\\node.EXE",
      }),
    ).toBe("C:\\Program Files\\nodejs\\node.EXE")
    expect(
      resolveBridgeRuntime({
        execPath: "/Applications/Tenon Workbench.app/Contents/MacOS/Tenon Workbench",
        isElectron: true,
        find: (cmd) => (cmd === "bun" ? "/usr/local/bin/bun" : null),
      }),
    ).toBe("/usr/local/bin/bun")
    expect(
      resolveBridgeRuntime({
        execPath: "/Applications/Tenon Workbench.app/Contents/MacOS/Tenon Workbench",
        isElectron: true,
        find: () => null,
      }),
    ).toBe("node")
  })
})

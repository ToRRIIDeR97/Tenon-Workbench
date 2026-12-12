import { afterEach, describe, expect, test } from "bun:test"
import path from "path"
import { Harness } from "@tenon/schema/harness"
import { configuredInstances } from "../src/harness"
import { turnError } from "../src/harness/acp"
import { HarnessCodeTonomyBinary as Binary } from "../src/harness/codetonomy-binary"

const resources = path.join(path.sep, "resources")
const bundledBin = (platform: NodeJS.Platform) =>
  path.join(resources, "codetonomy", platform === "win32" ? "Codetonomy.exe" : "Codetonomy")
const bundledSandbox = path.join(resources, "codetonomy", "sandbox-windows")
const existsFor =
  (...present: string[]) =>
  (candidate: string) =>
    present.includes(candidate)

const none = { env: {}, exists: () => false }

describe("CodeTonomy binary resolution", () => {
  test("explicit config command wins over env, bundled, and PATH", () => {
    const custom = path.join(path.sep, "custom", "Codetonomy")
    const resolved = Binary.resolveCodeTonomyBinary({
      command: custom,
      env: { TENON_CODETONOMY_BIN: "/from/env/Codetonomy" },
      resourcesPath: resources,
      platform: "win32",
      exists: existsFor(bundledBin("win32")),
    })
    expect(resolved.command).toBe(custom)
    expect(resolved.source).toBe("config")
  })

  test("TENON_CODETONOMY_BIN wins over the bundled binary and PATH", () => {
    const fromEnv = path.join(path.sep, "from-env", "Codetonomy.exe")
    const resolved = Binary.resolveCodeTonomyBinary({
      env: { TENON_CODETONOMY_BIN: fromEnv },
      resourcesPath: resources,
      platform: "win32",
      exists: existsFor(bundledBin("win32")),
    })
    expect(resolved.command).toBe(fromEnv)
    expect(resolved.source).toBe("env")
    expect(resolved.binaryPath).toBe(fromEnv)
  })

  test("the default command name is not an explicit override", () => {
    for (const command of ["Codetonomy", "codetonomy", " Codetonomy "]) {
      const resolved = Binary.resolveCodeTonomyBinary({
        command,
        env: { TENON_CODETONOMY_BIN: "/from/env/Codetonomy" },
        resourcesPath: resources,
        platform: "darwin",
        exists: existsFor(bundledBin("darwin")),
      })
      expect(resolved.source).toBe("env")
    }
  })

  test("bundled binary under resourcesPath wins over PATH, per platform", () => {
    for (const platform of ["win32", "darwin", "linux"] as NodeJS.Platform[]) {
      const resolved = Binary.resolveCodeTonomyBinary({
        ...none,
        resourcesPath: resources,
        platform,
        exists: existsFor(bundledBin(platform)),
      })
      expect(resolved.command).toBe(bundledBin(platform))
      expect(resolved.source).toBe("bundled")
      expect(resolved.binaryPath).toBe(bundledBin(platform))
    }
  })

  test("falls back to Codetonomy on PATH when nothing bundled exists", () => {
    const resolved = Binary.resolveCodeTonomyBinary({ ...none, resourcesPath: resources, platform: "win32" })
    expect(resolved.command).toBe("Codetonomy")
    expect(resolved.source).toBe("path")
    expect(resolved.binaryPath).toBeUndefined()
    expect(resolved.env).toEqual({})
  })

  test("blank env/command values are ignored", () => {
    const resolved = Binary.resolveCodeTonomyBinary({
      command: "  ",
      env: { TENON_CODETONOMY_BIN: " " },
      resourcesPath: resources,
      platform: "win32",
      exists: existsFor(bundledBin("win32")),
    })
    expect(resolved.source).toBe("bundled")
  })
})

describe("bundled Windows sandbox worker root", () => {
  test("sets CODETONOMY_WORKER_ROOT to the codetonomy dir when sandbox-windows is bundled", () => {
    const resolved = Binary.resolveCodeTonomyBinary({
      ...none,
      resourcesPath: resources,
      platform: "win32",
      exists: existsFor(bundledBin("win32"), bundledSandbox),
    })
    expect(resolved.workerRoot).toBe(path.join(resources, "codetonomy"))
    expect(resolved.env).toEqual({ CODETONOMY_WORKER_ROOT: path.join(resources, "codetonomy") })
    expect(resolved.env).not.toHaveProperty("CODEX_HOME")
  })

  test("TENON_CODETONOMY_WORKER_ROOT pointing at sandbox-windows normalizes to its parent", () => {
    const worker = path.join(path.sep, "worker")
    const resolved = Binary.resolveCodeTonomyBinary({
      env: { TENON_CODETONOMY_WORKER_ROOT: path.join(worker, "sandbox-windows") },
      platform: "win32",
      exists: () => false,
    })
    expect(resolved.workerRoot).toBe(worker)
    expect(resolved.env).toEqual({ CODETONOMY_WORKER_ROOT: worker })
  })

  test("TENON_CODETONOMY_WORKER_ROOT pointing at the worker root is kept as-is", () => {
    const worker = path.join(path.sep, "worker")
    const resolved = Binary.resolveCodeTonomyBinary({
      env: { TENON_CODETONOMY_WORKER_ROOT: worker },
      platform: "win32",
      exists: () => false,
    })
    expect(resolved.workerRoot).toBe(worker)
  })

  test("a sandbox staged beside an env-resolved binary is detected", () => {
    const dir = path.join(path.sep, "staged")
    const binary = path.join(dir, "Codetonomy.exe")
    const resolved = Binary.resolveCodeTonomyBinary({
      env: { TENON_CODETONOMY_BIN: binary },
      platform: "win32",
      exists: existsFor(path.join(dir, "sandbox-windows")),
    })
    expect(resolved.workerRoot).toBe(dir)
    expect(resolved.env).toEqual({ CODETONOMY_WORKER_ROOT: dir })
  })

  test("no worker-root env when the sandbox is absent, or off Windows", () => {
    const absent = Binary.resolveCodeTonomyBinary({
      ...none,
      resourcesPath: resources,
      platform: "win32",
      exists: existsFor(bundledBin("win32")),
    })
    expect(absent.workerRoot).toBeUndefined()
    expect(absent.env).toEqual({})

    for (const platform of ["darwin", "linux"] as NodeJS.Platform[]) {
      const resolved = Binary.resolveCodeTonomyBinary({
        env: { TENON_CODETONOMY_WORKER_ROOT: path.join(path.sep, "worker") },
        resourcesPath: resources,
        platform,
        exists: existsFor(bundledBin(platform), bundledSandbox),
      })
      expect(resolved.workerRoot).toBeUndefined()
      expect(resolved.env).toEqual({})
      expect(resolved.env).not.toHaveProperty("CODEX_HOME")
    }
  })
})

describe("configuredInstances wiring", () => {
  const saved = process.env.TENON_CODETONOMY_BIN
  afterEach(() => {
    if (saved === undefined) delete process.env.TENON_CODETONOMY_BIN
    else process.env.TENON_CODETONOMY_BIN = saved
  })

  test("uses TENON_CODETONOMY_BIN for the built-in CodeTonomy command", () => {
    const fromEnv = path.join(path.sep, "from-env", "Codetonomy.exe")
    process.env.TENON_CODETONOMY_BIN = fromEnv
    const instance = configuredInstances([], {}, "/nonexistent-config").find((item) => item.id === "codetonomy")
    expect(instance?.config.command).toBe(fromEnv)
    expect(instance?.config.args).toEqual([
      "acp",
      "--permission-mode",
      "auto",
      "--agents",
      "--auto-approve-mcp",
      "tenon",
    ])
  })

  test("keeps the PATH default with no scoped env when nothing is bundled", () => {
    delete process.env.TENON_CODETONOMY_BIN
    const instance = configuredInstances([], {}, "/nonexistent-config").find((item) => item.id === "codetonomy")
    expect(instance?.config).toEqual({
      command: "Codetonomy",
      args: ["acp", "--permission-mode", "auto", "--agents", "--auto-approve-mcp", "tenon"],
    })
  })

  test("promotes CodeTonomy to the Default agent, first, with no legacy entry", () => {
    const instances = configuredInstances([], {}, "/nonexistent-config")
    expect(instances[0]).toMatchObject({
      id: Harness.CodeTonomy,
      driver: Harness.AcpDriver,
      name: Harness.DefaultAgentName,
    })
    // The legacy built-in loop is no longer a configured instance, so it never
    // appears in user-facing lists; its ID stays reserved (see registry).
    expect(instances.map((item) => item.id)).toEqual([
      Harness.CodeTonomy,
      Harness.Codex,
      Harness.OpenCodeAcp,
      Harness.ClaudeCode,
      Harness.Antigravity,
    ])
    expect(instances.find((item) => item.id === Harness.OpenCode)).toBeUndefined()
  })
})

describe("CodeTonomy sandbox diagnostics", () => {
  test("explains the .env fail-closed refusal with actionable steps", () => {
    const raw =
      "Sandboxed workspace commands are blocked while 2 sensitive paths are present; use structured tools or explicitly authorized full-access mode"
    const diagnostic = Binary.diagnoseCodeTonomyError(raw)
    expect(diagnostic?.kind).toBe("sensitive-files-blocked")
    expect(diagnostic?.message).toContain(".env*")
    expect(diagnostic?.message).toContain("Move the `.env*` files out of the workspace")
    expect(diagnostic?.message).toContain("full-access")
    expect(diagnostic?.message).toContain(raw)

    const envRaw = "Refusing to run: .env.local is present in the workspace (sensitive)"
    expect(Binary.diagnoseCodeTonomyError(envRaw)?.kind).toBe("sensitive-files-blocked")
    expect(Binary.explainCodeTonomyError(envRaw)).toContain("full-access")
  })

  test("explains an unprovisioned sandbox engine", () => {
    for (const raw of [
      "The Codetonomy sandbox is not installed; run: Codetonomy install-sandbox",
      "Sandboxed commands cannot run: the sandbox engine is not installed; run: Codetonomy install-sandbox",
    ]) {
      const diagnostic = Binary.diagnoseCodeTonomyError(raw)
      expect(diagnostic?.kind).toBe("sandbox-not-installed")
      expect(diagnostic?.message).toContain("Codetonomy install-sandbox")
      expect(diagnostic?.message).toContain(raw)
    }
  })

  test("leaves normal errors untouched", () => {
    for (const message of ["provider returned 429: rate limited", ".env file not found", "", "auth required"]) {
      expect(Binary.diagnoseCodeTonomyError(message)).toBeUndefined()
      expect(Binary.explainCodeTonomyError(message)).toBe(message)
    }
  })

  test("turnError surfaces the diagnostic and passes other errors through", () => {
    const raw = "The Codetonomy sandbox is not installed; run: Codetonomy install-sandbox"
    expect(turnError(new Error(raw))).toContain("sandbox isn't installed")
    expect(turnError(new Error("provider exploded"))).toBe("provider exploded")
  })
})

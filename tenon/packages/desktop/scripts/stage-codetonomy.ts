#!/usr/bin/env bun
/**
 * Stage a built CodeTonomy binary into `resources/codetonomy/` so
 * electron-builder ships it as an extraResource for release builds
 * (PR B3: users must not need Rust/Node toolchains for the Default agent).
 *
 * Usage:
 *   bun ./scripts/stage-codetonomy.ts [<Codetonomy[.exe] file | dir containing it>] [<sandbox-windows dir>]
 *   TENON_CODETONOMY_BIN_SOURCE=... TENON_CODETONOMY_SANDBOX_WINDOWS=... bun ./scripts/stage-codetonomy.ts
 *
 * With no argument it looks for a sibling `codetonomy` checkout's release
 * build (`../codetonomy/target/release/Codetonomy[.exe]`, then `debug/`).
 * With nothing to stage it warns and exits 0, so local dev builds without a
 * staged binary never break; an explicit source that does not exist is a
 * hard error. On Windows a `sandbox-windows/` bundle found next to the
 * binary (or given explicitly) is staged beside it — CodeTonomy then finds
 * `sandbox-windows/bin/codetonomy-sandbox.exe` under the worker root that
 * the desktop main process advertises via `TENON_CODETONOMY_WORKER_ROOT`.
 */
import { existsSync } from "node:fs"
import { chmod, copyFile, cp, mkdir, stat } from "node:fs/promises"
import path from "node:path"

const packageDir = path.resolve(import.meta.dir, "..")
const destDir = path.join(packageDir, "resources", "codetonomy")
const binaryName = process.platform === "win32" ? "Codetonomy.exe" : "Codetonomy"

const positional = Bun.argv.slice(2).filter((arg) => !arg.startsWith("--"))
const requireBinary = Bun.argv.includes("--require")

function candidateDirs(): string[] {
  const repoRoot = path.resolve(packageDir, "..", "..", "..")
  return [
    path.join(repoRoot, "..", "codetonomy", "target", "release"),
    path.join(repoRoot, "..", "codetonomy", "target", "debug"),
  ]
}

async function resolveSource(): Promise<{ binary: string; explicit: boolean } | undefined> {
  const given = positional[0] ?? Bun.env.TENON_CODETONOMY_BIN_SOURCE
  if (given) {
    const resolved = path.resolve(given)
    if (!existsSync(resolved)) throw new Error(`CodeTonomy source not found: ${resolved}`)
    const info = await stat(resolved)
    return { binary: info.isDirectory() ? path.join(resolved, binaryName) : resolved, explicit: true }
  }
  for (const dir of candidateDirs()) {
    const candidate = path.join(dir, binaryName)
    if (existsSync(candidate)) return { binary: candidate, explicit: false }
  }
  return undefined
}

function resolveSandboxWindows(binary: string): string | undefined {
  const given = positional[1] ?? Bun.env.TENON_CODETONOMY_SANDBOX_WINDOWS
  if (given) {
    const resolved = path.resolve(given)
    if (!existsSync(resolved)) throw new Error(`CodeTonomy sandbox-windows source not found: ${resolved}`)
    return resolved
  }
  if (process.platform !== "win32") return undefined
  const beside = path.join(path.dirname(binary), "sandbox-windows")
  return existsSync(beside) ? beside : undefined
}

const source = await resolveSource().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
})
if (!source || !existsSync(source.binary)) {
  const message = `No Codetonomy binary to stage (${binaryName}); the desktop package will fall back to Codetonomy on PATH.`
  if (requireBinary || (source?.explicit && !existsSync(source.binary))) {
    console.error(message)
    process.exit(1)
  }
  console.warn(message)
  process.exit(0)
}

const sandboxWindows = resolveSandboxWindows(source.binary)
await mkdir(destDir, { recursive: true })
const destBinary = path.join(destDir, binaryName)
await copyFile(source.binary, destBinary)
if (process.platform !== "win32") await chmod(destBinary, 0o755)
console.log(`Staged ${source.binary} -> ${destBinary}`)

if (sandboxWindows) {
  await cp(sandboxWindows, path.join(destDir, "sandbox-windows"), { recursive: true })
  console.log(`Staged ${sandboxWindows} -> ${path.join(destDir, "sandbox-windows")}`)
} else if (process.platform === "win32") {
  console.warn("No sandbox-windows bundle staged; the Windows sandbox engine will need Codetonomy install-sandbox.")
}

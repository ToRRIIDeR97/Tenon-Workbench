export * as HarnessCodeTonomyBinary from "./codetonomy-binary"

import { existsSync } from "fs"
import path from "path"

/**
 * Bundled `Codetonomy` binary resolution + Windows sandbox diagnostics (PR B3).
 *
 * End users must not need a Rust/Node toolchain to use CodeTonomy as Tenon's
 * Default agent, so packaged desktop builds stage the platform binary (and, on
 * Windows, the prebuilt renamed sandbox engine) under
 * `<process.resourcesPath>/codetonomy/` via Electron `extraResources` (see
 * `packages/desktop/electron-builder.config.ts` and
 * `packages/desktop/scripts/stage-codetonomy.ts`).
 *
 * Resolution priority:
 * 1. An explicit harness `config.command` override (anything other than the
 *    built-in default `"Codetonomy"`).
 * 2. `TENON_CODETONOMY_BIN`, set by the Electron main process when a bundled
 *    binary is present, or by a developer pointing at a local build.
 * 3. The bundled binary at `<resourcesPath>/codetonomy/Codetonomy[.exe]`
 *    when it exists on disk.
 * 4. `"Codetonomy"` on `PATH` (dev mode / standalone install).
 *
 * On Windows, a bundled prebuilt sandbox engine is exposed to the
 * `Codetonomy acp` child as `CODETONOMY_WORKER_ROOT`: CodeTonomy resolves
 * `<worker root>/sandbox-windows/bin/codetonomy-sandbox.exe` (never the
 * upstream npm engine) and keeps its engine `CODEX_HOME` under
 * `<worker root>/sandbox-windows-home`. `TENON_CODETONOMY_WORKER_ROOT` may
 * point either at that worker root or directly at its `sandbox-windows`
 * directory; both normalize to the worker root. `CODEX_HOME` is never set
 * here, and nothing is passed on non-Windows platforms.
 */

export const defaultCommand = "Codetonomy"
export const binaryEnvVar = "TENON_CODETONOMY_BIN"
export const workerRootEnvVar = "TENON_CODETONOMY_WORKER_ROOT"
/** Env var CodeTonomy itself reads for its managed worker installs. */
export const childWorkerRootEnvVar = "CODETONOMY_WORKER_ROOT"
export const bundledDirName = "codetonomy"
export const sandboxWindowsDirName = "sandbox-windows"

export type BinarySource = "config" | "env" | "bundled" | "path"

export interface ResolveInput {
  /** Harness `config.command`; only a non-default value counts as an explicit override. */
  readonly command?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Electron `process.resourcesPath`; defaults to this process's when available. */
  readonly resourcesPath?: string
  readonly platform?: NodeJS.Platform
  /** Existence probe, injectable for tests. */
  readonly exists?: (candidate: string) => boolean
}

export interface Resolution {
  /** Command to spawn: an explicit override, the bundled path, or `"Codetonomy"`. */
  readonly command: string
  readonly source: BinarySource
  /** Absolute bundled/explicit binary path when known; otherwise undefined (PATH lookup). */
  readonly binaryPath?: string
  /** Windows worker root for the bundled sandbox engine, when detected. */
  readonly workerRoot?: string
  /** Scoped env for the `Codetonomy acp` child: only `CODETONOMY_WORKER_ROOT`, never `CODEX_HOME`. */
  readonly env: Record<string, string>
}

const defaultResourcesPath = () =>
  (globalThis.process as NodeJS.Process & { readonly resourcesPath?: string }).resourcesPath

const trimmed = (value: string | undefined) => {
  const text = value?.trim()
  return text ? text : undefined
}

/** `<resourcesPath>/codetonomy/Codetonomy[.exe]` for the current platform. */
export function bundledBinaryPath(resourcesPath: string, platform: NodeJS.Platform = process.platform) {
  return path.join(resourcesPath, bundledDirName, platform === "win32" ? "Codetonomy.exe" : "Codetonomy")
}

/** The directory holding the bundled binary and (on Windows) `sandbox-windows/`. */
export function bundledDir(resourcesPath: string) {
  return path.join(resourcesPath, bundledDirName)
}

/**
 * Normalize a worker-root candidate: `<root>/sandbox-windows` and `<root>`
 * both mean the worker root `<root>`, under which CodeTonomy looks for
 * `sandbox-windows/bin/codetonomy-sandbox.exe`.
 */
export function workerRootFor(candidate: string) {
  const root = candidate.trim()
  return path.basename(root) === sandboxWindowsDirName ? path.dirname(root) : root
}

function bundledWorkerRoot(
  input: Required<Pick<ResolveInput, "exists">> & ResolveInput,
  binaryPath: string | undefined,
) {
  if (input.platform !== "win32") return undefined

  const explicit = trimmed(input.env?.[workerRootEnvVar])
  if (explicit) return workerRootFor(explicit)

  const resourcesPath = input.resourcesPath ?? defaultResourcesPath()
  if (resourcesPath) {
    const dir = bundledDir(resourcesPath)
    if (input.exists(path.join(dir, sandboxWindowsDirName))) return dir
  }

  // A binary staged by hand (env/config) carries its sandbox beside it.
  if (binaryPath && path.isAbsolute(binaryPath)) {
    const dir = path.dirname(binaryPath)
    if (input.exists(path.join(dir, sandboxWindowsDirName))) return dir
  }
  return undefined
}

/** Resolve the `Codetonomy` command for the ACP harness; see the module doc for priority order. */
export function resolveCodeTonomyBinary(input: ResolveInput = {}): Resolution {
  const env = input.env ?? process.env
  const platform = input.platform ?? process.platform
  const exists = input.exists ?? existsSync
  const probe = { ...input, env, platform, exists }

  const finish = (source: BinarySource, command: string, binaryPath?: string): Resolution => {
    const workerRoot = bundledWorkerRoot(probe, binaryPath)
    return {
      command,
      source,
      ...(binaryPath ? { binaryPath } : {}),
      ...(workerRoot ? { workerRoot } : {}),
      env: workerRoot ? { [childWorkerRootEnvVar]: workerRoot } : {},
    }
  }

  // 1. Explicit config override: anything but the built-in default name.
  const configured = trimmed(input.command)
  if (configured && configured.toLowerCase() !== defaultCommand.toLowerCase()) {
    return finish("config", configured, path.isAbsolute(configured) ? configured : undefined)
  }

  // 2. Explicit env override (desktop main process / developer).
  const fromEnv = trimmed(env[binaryEnvVar])
  if (fromEnv) return finish("env", fromEnv, path.isAbsolute(fromEnv) ? fromEnv : undefined)

  // 3. Bundled binary shipped as an Electron extraResource.
  const resourcesPath = input.resourcesPath ?? defaultResourcesPath()
  if (resourcesPath) {
    const bundled = bundledBinaryPath(resourcesPath, platform)
    if (exists(bundled)) return finish("bundled", bundled, bundled)
  }

  // 4. PATH fallback (dev mode / standalone install).
  return finish("path", defaultCommand)
}

export type DiagnosticKind = "sensitive-files-blocked" | "sandbox-not-installed"

export interface Diagnostic {
  readonly kind: DiagnosticKind
  /** Actionable, user-facing explanation (the raw error is preserved inside it). */
  readonly message: string
}

const sandboxNotInstalled =
  /sandbox (engine )?is not installed|codetonomy install-sandbox|sandbox[^\n]{0,80}(not (installed|provisioned)|unprovisioned|no installation)|windows sandbox[^\n]{0,80}(not (installed|provisioned)|unprovisioned)/i

const sensitiveBlocked =
  /sandboxed workspace commands are blocked|sensitive[- ]path scan exceeds|workspace commands? (are )?blocked[^\n]*sensitive|sensitive paths? (are )?present[^\n]*(blocked|refus)/i

const envBlocked = /\.env(\*|\.\*)?/i

/**
 * Recognize CodeTonomy's Windows sandbox refusals and explain them.
 * Returns `undefined` for errors that are not CodeTonomy sandbox failures,
 * so callers can leave every other message untouched.
 */
export function diagnoseCodeTonomyError(message: string): Diagnostic | undefined {
  if (!message.trim()) return undefined

  if (sandboxNotInstalled.test(message)) {
    return {
      kind: "sandbox-not-installed",
      message:
        `CodeTonomy's command sandbox isn't installed yet, so sandboxed commands can't run (${message}). ` +
        `Run \`Codetonomy install-sandbox\` once to provision it — with the bundled desktop build, ` +
        `reinstalling or updating Tenon Workbench also restores it — then send again. ` +
        `Until then, use the structured file tools, or switch CodeTonomy to a full-access permission mode.`,
    }
  }

  if (
    sensitiveBlocked.test(message) ||
    (envBlocked.test(message) && /(blocked|refus|fail[- ]closed|sensitive|present)/i.test(message))
  ) {
    return {
      kind: "sensitive-files-blocked",
      message:
        `CodeTonomy refused this sandboxed command because sensitive files such as \`.env*\` are present in the workspace (${message}). ` +
        `On Windows the sandbox can't hide those files by pattern, so it fails closed rather than risk leaking a secret to a command. ` +
        `Move the \`.env*\` files out of the workspace (or into an excluded folder) and try again, ` +
        `use the structured file tools instead of a shell command, ` +
        `or switch CodeTonomy to a full-access permission mode / approve running outside the sandbox.`,
    }
  }

  return undefined
}

/** Map a recognized CodeTonomy sandbox failure to its explanation; pass anything else through unchanged. */
export function explainCodeTonomyError(message: string): string {
  return diagnoseCodeTonomyError(message)?.message ?? message
}

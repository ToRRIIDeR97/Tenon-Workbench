export * as HarnessCodeTonomyBinary from "./codetonomy-binary"

import { existsSync } from "fs"
import path from "path"

export const defaultCommand = "Codetonomy"
export const binaryEnvVar = "TENON_CODETONOMY_BIN"
export const workerRootEnvVar = "TENON_CODETONOMY_WORKER_ROOT"
export const childWorkerRootEnvVar = "CODETONOMY_WORKER_ROOT"
export const bundledDirName = "codetonomy"
export const sandboxWindowsDirName = "sandbox-windows"

export type BinarySource = "config" | "env" | "bundled" | "path"

export interface ResolveInput {
  readonly command?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly resourcesPath?: string
  readonly platform?: NodeJS.Platform
  readonly exists?: (candidate: string) => boolean
}

export interface Resolution {
  readonly command: string
  readonly source: BinarySource
  readonly binaryPath?: string
  readonly workerRoot?: string
  readonly env: Record<string, string>
}

const defaultResourcesPath = () =>
  (globalThis.process as NodeJS.Process & { readonly resourcesPath?: string }).resourcesPath

const trimmed = (value: string | undefined) => {
  const text = value?.trim()
  return text ? text : undefined
}

export function bundledBinaryPath(resourcesPath: string, platform: NodeJS.Platform = process.platform) {
  return path.join(resourcesPath, bundledDirName, platform === "win32" ? "Codetonomy.exe" : "Codetonomy")
}

export function bundledDir(resourcesPath: string) {
  return path.join(resourcesPath, bundledDirName)
}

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

  if (binaryPath && path.isAbsolute(binaryPath)) {
    const dir = path.dirname(binaryPath)
    if (input.exists(path.join(dir, sandboxWindowsDirName))) return dir
  }
  return undefined
}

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

  const configured = trimmed(input.command)
  if (configured && configured.toLowerCase() !== defaultCommand.toLowerCase()) {
    return finish("config", configured, path.isAbsolute(configured) ? configured : undefined)
  }

  const fromEnv = trimmed(env[binaryEnvVar])
  if (fromEnv) return finish("env", fromEnv, path.isAbsolute(fromEnv) ? fromEnv : undefined)

  const resourcesPath = input.resourcesPath ?? defaultResourcesPath()
  if (resourcesPath) {
    const bundled = bundledBinaryPath(resourcesPath, platform)
    if (exists(bundled)) return finish("bundled", bundled, bundled)
  }

  return finish("path", defaultCommand)
}

export type DiagnosticKind = "sensitive-files-blocked" | "sandbox-not-installed"

export interface Diagnostic {
  readonly kind: DiagnosticKind
  readonly message: string
}

const sandboxNotInstalled =
  /sandbox (engine )?is not installed|codetonomy install-sandbox|sandbox[^\n]{0,80}(not (installed|provisioned)|unprovisioned|no installation)|windows sandbox[^\n]{0,80}(not (installed|provisioned)|unprovisioned)/i

const sensitiveBlocked =
  /sandboxed workspace commands are blocked|sensitive[- ]path scan exceeds|workspace commands? (are )?blocked[^\n]*sensitive|sensitive paths? (are )?present[^\n]*(blocked|refus)/i

const envBlocked = /\.env(\*|\.\*)?/i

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

export function explainCodeTonomyError(message: string): string {
  return diagnoseCodeTonomyError(message)?.message ?? message
}

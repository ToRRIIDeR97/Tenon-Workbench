import { spawn } from "node:child_process"
import { readFile, rm, writeFile } from "node:fs/promises"
import { userInfo } from "node:os"
import { basename, join } from "node:path"

const TIMEOUT = 5_000

type Probe = { type: "Loaded"; value: Record<string, string> } | { type: "Timeout" } | { type: "Unavailable" }
type ShellEnvLogger = {
  log: (message: string) => void
}

export function resolveUserShell(envShell: string | undefined, loginShell: string | null | undefined) {
  const resolvedLoginShell = loginShell && loginShell !== "unknown" ? loginShell : undefined
  return envShell || resolvedLoginShell || "/bin/sh"
}

export function getUserShell() {
  try {
    return resolveUserShell(process.env.SHELL, userInfo().shell)
  } catch {
    return resolveUserShell(process.env.SHELL, undefined)
  }
}

export function parseShellEnv(out: Buffer) {
  const env: Record<string, string> = {}
  for (const line of out.toString("utf8").split("\0")) {
    if (!line) continue
    const ix = line.indexOf("=")
    if (ix <= 0) continue
    env[line.slice(0, ix)] = line.slice(ix + 1)
  }
  return env
}

function probe(shell: string, mode: "-il" | "-l", timeout: number) {
  return new Promise<Probe>((resolve) => {
    const chunks: Buffer[] = []
    let settled = false
    const settle = (result: Probe) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const child = spawn(shell, [mode, "-c", "env -0"], {
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    })
    const timer = setTimeout(() => {
      settle({ type: "Timeout" })
      child.kill("SIGKILL")
    }, timeout)

    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk))
    child.once("error", (err) => {
      if (!settled) console.log(`[server] Shell env probe failed for ${shell} ${mode}: ${err.message}`)
      settle({ type: "Unavailable" })
    })
    child.once("close", (code) => {
      if (settled) return
      if (code !== 0) {
        console.log(`[server] Shell env probe exited with non-zero status for ${shell} ${mode}`)
        settle({ type: "Unavailable" })
        return
      }
      const env = parseShellEnv(Buffer.concat(chunks))
      if (Object.keys(env).length === 0) {
        console.log(`[server] Shell env probe returned empty env for ${shell} ${mode}`)
        settle({ type: "Unavailable" })
        return
      }
      settle({ type: "Loaded", value: env })
    })
  })
}

export function isNushell(shell: string) {
  const name = basename(shell).toLowerCase()
  const raw = shell.toLowerCase()
  return name === "nu" || name === "nu.exe" || raw.endsWith("\\nu.exe")
}

export async function loadShellEnv(shell: string, logger: ShellEnvLogger, timeout = TIMEOUT) {
  if (isNushell(shell)) {
    logger.log(`[server] Skipping shell env probe for nushell: ${shell}`)
    return null
  }

  const interactive = await probe(shell, "-il", timeout)
  if (interactive.type === "Loaded") {
    logger.log(`[server] Loaded shell environment with -il (${Object.keys(interactive.value).length} vars)`)
    return interactive.value
  }
  if (interactive.type === "Timeout") logger.log(`[server] Interactive shell env probe timed out: ${shell}`)

  const login = await probe(shell, "-l", timeout)
  if (login.type === "Loaded") {
    logger.log(`[server] Loaded shell environment with -l (${Object.keys(login.value).length} vars)`)
    return login.value
  }

  logger.log(`[server] Falling back to app environment: ${shell}`)
  return null
}

export function fallbackPath(path: string, home: string) {
  const entries = path.split(":").filter(Boolean)
  const extra = [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    `${home}/.local/bin`,
    `${home}/.bun/bin`,
    `${home}/.opencode/bin`,
  ]
  return [...entries, ...extra.filter((dir) => !entries.includes(dir))].join(":")
}

export function mergeShellEnv(shell: Record<string, string> | null, env: Record<string, string>) {
  return {
    ...shell,
    ...env,
  }
}

export function windowsPath(path: string, registry: ReadonlyArray<string>, env: Record<string, string | undefined>) {
  const expand = (value: string) => value.replace(/%([^%]+)%/g, (whole, name: string) => env[name] ?? whole)
  const entries = path.split(";").filter(Boolean)
  const seen = new Set(entries.map((entry) => entry.replace(/[\\/]+$/, "").toLowerCase()))
  const home = env.USERPROFILE ?? ""
  const extra = [
    ...registry.flatMap((value) => value.split(";")).map(expand),
    `${env.APPDATA}\\npm`,
    `${env.LOCALAPPDATA}\\pnpm`,
    `${home}\\.bun\\bin`,
    `${home}\\scoop\\shims`,
    `${env.LOCALAPPDATA}\\Microsoft\\WinGet\\Links`,
    `${home}\\.local\\bin`,
    `${home}\\.opencode\\bin`,
    `${env.LOCALAPPDATA}\\agy\\bin`,
  ]
  const added = extra.filter((entry) => {
    const key = entry
      .trim()
      .replace(/[\\/]+$/, "")
      .toLowerCase()
    if (!key || key.startsWith("\\") || key.includes("undefined") || key.includes("%") || seen.has(key)) return false
    seen.add(key)
    return true
  })
  return [...entries, ...added.map((entry) => entry.trim())].join(";")
}

export async function readRegistryPaths() {
  if (process.platform !== "win32") return []
  const keys = ["HKCU\\Environment", "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment"]
  const values = await Promise.all(
    keys.map(
      (key) =>
        new Promise<string | undefined>((resolve) => {
          const child = spawn("reg", ["query", key, "/v", "Path"], { windowsHide: true })
          let out = ""
          child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()))
          child.on("error", () => resolve(undefined))
          child.on("close", () => resolve(out.match(/^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.*)$/im)?.[1]?.trim()))
          setTimeout(() => {
            child.kill()
            resolve(undefined)
          }, TIMEOUT).unref()
        }),
    ),
  )
  return values.filter((value): value is string => !!value)
}

const CACHED_VARIABLES = new Set([
  "PATH",
  "MANPATH",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "HOMEBREW_PREFIX",
  "HOMEBREW_CELLAR",
  "HOMEBREW_REPOSITORY",
  "NVM_DIR",
  "NVM_BIN",
  "FNM_DIR",
  "VOLTA_HOME",
  "ASDF_DIR",
  "ASDF_DATA_DIR",
  "MISE_DATA_DIR",
  "PYENV_ROOT",
  "RBENV_ROOT",
  "PNPM_HOME",
  "BUN_INSTALL",
  "DENO_INSTALL",
  "NPM_CONFIG_PREFIX",
  "CARGO_HOME",
  "RUSTUP_HOME",
  "GOPATH",
  "GOROOT",
  "JAVA_HOME",
  "ANDROID_HOME",
  "ANDROID_SDK_ROOT",
  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
])

const SHELL_BOOKKEEPING = new Set(["SHLVL", "PWD", "OLDPWD", "_", "TERM", "COLUMNS", "LINES"])

export function cacheableEnv(env: Record<string, string>) {
  return Object.fromEntries(Object.entries(env).filter(([name]) => CACHED_VARIABLES.has(name)))
}

function needsLiveProbe(shellEnv: Record<string, string>, appEnv: NodeJS.ProcessEnv) {
  return Object.entries(shellEnv).some(
    ([name, value]) => !CACHED_VARIABLES.has(name) && !SHELL_BOOKKEEPING.has(name) && appEnv[name] !== value,
  )
}

type EnvCache = {
  version: 2
  platform: NodeJS.Platform
  shell: string | null
  shellEnv?: Record<string, string>
  registryPaths?: string[]
  partial?: boolean
}

const ENV_CACHE_FILE = "tenon-env-cache.json"

async function readEnvCache(userDataPath: string, platform: NodeJS.Platform, shell: string | null) {
  if (!userDataPath) return undefined
  const file = join(userDataPath, ENV_CACHE_FILE)
  const raw = await readFile(file, "utf8").catch(() => undefined)
  if (!raw) return undefined
  const parsed = parseEnvCache(raw)
  if (parsed?.version === 2 && parsed.platform === platform && parsed.shell === shell) return parsed as EnvCache
  await rm(file, { force: true }).catch(() => undefined)
  return undefined
}

function parseEnvCache(raw: string) {
  try {
    return JSON.parse(raw) as Partial<EnvCache>
  } catch {
    return undefined
  }
}

async function writeEnvCache(userDataPath: string, cache: EnvCache) {
  if (!userDataPath) return
  await writeFile(join(userDataPath, ENV_CACHE_FILE), JSON.stringify(cache), {
    encoding: "utf8",
    mode: 0o600,
  }).catch(() => undefined)
}

export async function loadCachedStartupEnv(input: {
  userDataPath: string
  platform?: NodeJS.Platform
  shell: string | null
  probeShell: (shell: string) => Promise<Record<string, string> | null>
  probeRegistry: () => Promise<string[]>
  onRefresh?: (fresh: { shellEnv: Record<string, string> | null; registryPaths: string[] }) => void
  appEnv?: NodeJS.ProcessEnv
}) {
  const appEnv = { ...(input.appEnv ?? process.env) }
  const platform = input.platform ?? process.platform
  const cached = await readEnvCache(input.userDataPath, platform, input.shell)
  const refresh = async () => {
    const shellEnv = input.shell ? await input.probeShell(input.shell) : null
    const registryPaths = platform === "win32" ? await input.probeRegistry() : []
    await writeEnvCache(input.userDataPath, {
      version: 2,
      platform,
      shell: input.shell,
      ...(shellEnv ? { shellEnv: cacheableEnv(shellEnv), partial: needsLiveProbe(shellEnv, appEnv) } : {}),
      ...(registryPaths.length > 0 ? { registryPaths } : {}),
    })
    return { shellEnv, registryPaths }
  }
  if (cached) {
    if (cached.partial) {
      const live = await refresh()
      if (live.shellEnv) return { ...live, fromCache: false }
      return { shellEnv: cached.shellEnv ?? null, registryPaths: live.registryPaths, fromCache: true }
    }
    void refresh()
      .then((fresh) => input.onRefresh?.(fresh))
      .catch(() => undefined)
    return {
      shellEnv: cached.shellEnv ?? null,
      registryPaths: cached.registryPaths ?? [],
      fromCache: true,
    }
  }
  const fresh = await refresh()
  return { ...fresh, fromCache: false }
}

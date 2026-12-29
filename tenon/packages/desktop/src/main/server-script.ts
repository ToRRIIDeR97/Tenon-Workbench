import { existsSync, readFileSync } from "node:fs"
import { mkdir, readdir, rename, rm, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import { constants, Script } from "node:vm"
import { crc32 } from "node:zlib"

type Registration = {
  setters: Array<((dependency: unknown) => void) | undefined>
  execute?: () => unknown
}

type ScriptModule = {
  meta: { url: string; filename: string; dirname: string; resolve: (specifier: string) => string }
  import: (specifier: string) => Promise<unknown>
}

type Declare = (publish: (name: string | object, value?: unknown) => unknown, module: ScriptModule) => Registration

type Registered = { dependencies: string[]; declare: Declare }

export type LoadedScript<T> = {
  readonly exports: T
  readonly reusedCode: boolean
  readonly saveCode: () => Promise<void>
}

export async function loadServerScript<T>(file: string, cacheDirectory: string): Promise<LoadedScript<T>> {
  const { source, checksum } = readSource(file)
  const cacheName = `server-${process.arch}-${checksum}.bin`
  const cacheFile = join(cacheDirectory, cacheName)
  const cachedData = existsSync(cacheFile) ? readFileSync(cacheFile) : undefined
  const script = new Script(source, {
    filename: file,
    cachedData,
    importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
  })
  const reusedCode = cachedData !== undefined && script.cachedDataRejected !== true

  return {
    exports: await evaluate<T>(register(script, file), file),
    reusedCode,
    saveCode: async () => {
      if (reusedCode) return
      const data = script.createCachedData()
      await mkdir(cacheDirectory, { recursive: true })
      const temporary = `${cacheFile}.${process.pid}.tmp`
      await writeFile(temporary, data, { mode: 0o600 })
      await rename(temporary, cacheFile)
      const stale = (await readdir(cacheDirectory)).filter((name) => name !== cacheName)
      await Promise.all(stale.map((name) => rm(join(cacheDirectory, name), { recursive: true, force: true })))
    },
  }
}

function readSource(file: string) {
  const bytes = readFileSync(file)
  return { source: bytes.toString("latin1"), checksum: crc32(bytes).toString(16) }
}

function register(script: Script, file: string): Registered {
  const scope = globalThis as { System?: unknown }
  const calls: Registered[] = []
  scope.System = { register: (dependencies: string[], declare: Declare) => calls.push({ dependencies, declare }) }
  try {
    script.runInThisContext()
  } finally {
    delete scope.System
  }
  const registered = calls[0]
  if (!registered) throw new Error(`Server script did not register: ${file}`)
  return registered
}

async function evaluate<T>(registered: Registered, file: string) {
  const exports: Record<string, unknown> = {}
  const publish = (name: string | object, value?: unknown) => {
    if (typeof name === "string") return (exports[name] = value)
    return Object.assign(exports, name)
  }
  const load = (specifier: string) => import(specifier)
  const url = pathToFileURL(file).href
  const { resolve } = createRequire(file)
  const registration = registered.declare(publish, {
    meta: {
      url,
      filename: file,
      dirname: dirname(file),
      resolve: (specifier) => pathToFileURL(resolve(specifier)).href,
    },
    import: load,
  })
  const dependencies = await Promise.all(registered.dependencies.map(load))
  dependencies.forEach((dependency, index) => registration.setters[index]?.(dependency))
  await registration.execute?.()
  return exports as T
}

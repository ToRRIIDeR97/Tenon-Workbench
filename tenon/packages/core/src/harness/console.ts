export * as HarnessConsole from "./console"

import { Effect } from "effect"
import fs from "fs/promises"
import path from "path"

export const preload = `const childProcess = require("node:child_process")
for (const name of ["spawn", "execFile"]) {
  const original = childProcess[name]
  childProcess[name] = function (...args) {
    const at = args.findIndex((arg, index) => index > 0 && arg && typeof arg === "object" && !Array.isArray(arg))
    if (at > 0 && args[at].detached) args[at] = { ...args[at], detached: false }
    return original.apply(this, args)
  }
}
require("node:module").syncBuiltinESMExports()
`

let preloadFile: string | undefined

export const configure = (directory: string) =>
  writePreload(directory).pipe(
    Effect.tap((file) => Effect.sync(() => (preloadFile = file))),
    Effect.ignore,
  )

export const writePreload = (directory: string, platform: NodeJS.Platform = process.platform) =>
  Effect.tryPromise(async () => {
    if (platform !== "win32") return undefined
    const file = path.join(directory, "keep-children-in-console.cjs")
    await fs.mkdir(directory, { recursive: true })
    await fs.writeFile(file, preload)
    return file
  })

export function nodeOptions(existing: string | undefined, file: string | undefined = preloadFile) {
  if (!file) return existing
  const flag = `--require "${file.replaceAll("\\", "/").replaceAll('"', '\\"')}"`
  return existing ? `${flag} ${existing}` : flag
}

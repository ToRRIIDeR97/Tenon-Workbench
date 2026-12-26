import { app } from "electron"
import { createRequire } from "node:module"
import { join } from "node:path"
import type { ForegroundWindow } from "./presence"

type Addon = { foregroundWindow?(): ForegroundWindow | null }

const load = (): Addon | undefined => {
  if (process.platform !== "win32" || process.env.TENON_DISABLE_NATIVE === "true") return undefined
  const folder = app.isPackaged ? process.resourcesPath : join(app.getAppPath(), "..")
  try {
    return createRequire(import.meta.url)(join(folder, "native", "tenon_native.node")) as Addon
  } catch {
    return undefined
  }
}

let addon: Addon | null | undefined

export function foregroundWindow(): ForegroundWindow | undefined {
  if (addon === undefined) addon = load() ?? null
  try {
    return addon?.foregroundWindow?.() ?? undefined
  } catch {
    return undefined
  }
}

import { base64Encode } from "@tenon/core/util/encode"

export function acceptKey(sessionID: string, directory?: string) {
  if (!directory) return sessionID
  return `${base64Encode(directory)}/${sessionID}`
}

export function directoryAcceptKey(directory: string) {
  return `${base64Encode(directory)}/*`
}

function accepted(autoAccept: Record<string, boolean>, sessionID: string, directory?: string) {
  const key = acceptKey(sessionID, directory)
  return autoAccept[key] ?? autoAccept[sessionID]
}

export function isDirectoryAutoAccepting(autoAccept: Record<string, boolean>, directory: string) {
  const key = directoryAcceptKey(directory)
  return autoAccept[key] ?? false
}

function sessionLineage(session: { id: string; parentID?: string }[], sessionID: string) {
  const parent = session.reduce((acc, item) => {
    if (item.parentID) acc.set(item.id, item.parentID)
    return acc
  }, new Map<string, string>())
  const seen = new Set([sessionID])
  const ids = [sessionID]

  for (const id of ids) {
    const parentID = parent.get(id)
    if (!parentID || seen.has(parentID)) continue
    seen.add(parentID)
    ids.push(parentID)
  }

  return ids
}

export function autoRespondsPermission(
  autoAccept: Record<string, boolean>,
  session: { id: string; parentID?: string }[],
  permission: { sessionID: string },
  directory?: string,
) {
  return resolvedAutoAccept(autoAccept, session, permission, directory) ?? false
}

function resolvedAutoAccept(
  autoAccept: Record<string, boolean>,
  session: { id: string; parentID?: string }[],
  permission: { sessionID: string },
  directory?: string,
) {
  const value = sessionAutoAccept(autoAccept, session, permission, directory)
  if (value !== undefined) return value
  if (!directory) return undefined
  return autoAccept[directoryAcceptKey(directory)]
}

export function sessionAutoAccept(
  autoAccept: Record<string, boolean>,
  session: { id: string; parentID?: string }[],
  permission: { sessionID: string },
  directory?: string,
) {
  return sessionLineage(session, permission.sessionID)
    .map((id) => accepted(autoAccept, id, directory))
    .find((item): item is boolean => item !== undefined)
}

export type PermissionMode = "ask" | "edit" | "full"

export const permissionModes = ["ask", "edit", "full"] as const satisfies readonly PermissionMode[]

export function normalizePermissionMode(value: unknown): PermissionMode {
  return value === "edit" || value === "full" ? value : "ask"
}

export function permissionMode(
  stores: { full: Record<string, boolean>; edit: Record<string, boolean> },
  session: { id: string; parentID?: string }[],
  sessionID: string,
  directory?: string,
  fallback: PermissionMode = "ask",
): PermissionMode {
  return modeFromStores(
    {
      full: resolvedAutoAccept(stores.full, session, { sessionID }, directory),
      edit: resolvedAutoAccept(stores.edit, session, { sessionID }, directory),
    },
    fallback,
  )
}

export function directoryPermissionMode(
  stores: { full: Record<string, boolean>; edit: Record<string, boolean> },
  directory: string,
  fallback: PermissionMode = "ask",
): PermissionMode {
  const key = directoryAcceptKey(directory)
  return modeFromStores({ full: stores.full[key], edit: stores.edit[key] }, fallback)
}

function modeFromStores(
  resolved: { full: boolean | undefined; edit: boolean | undefined },
  fallback: PermissionMode,
): PermissionMode {
  if (resolved.full === true) return "full"
  if (resolved.edit === true) return "edit"
  if (resolved.full !== undefined || resolved.edit !== undefined) return "ask"
  return fallback
}

export function modeAllows(mode: PermissionMode, permission: { permission: string }) {
  if (permission.permission === "external_directory") return false
  if (mode === "full") return true
  return mode === "edit" && permission.permission === "edit"
}

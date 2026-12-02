const WINDOWS_ROOT = /^([a-zA-Z]:[\\/]|\\\\)/

export function isAbsoluteFolder(folder: string | undefined): boolean {
  if (!folder) return false
  return WINDOWS_ROOT.test(folder) || folder.startsWith("/")
}

function trimTrailing(folder: string) {
  const trimmed = folder.trim()
  if (/^[a-zA-Z]:[\\/]+$/.test(trimmed)) return trimmed.slice(0, 3)
  if (/^\/+$/.test(trimmed)) return "/"
  return trimmed.replace(/[\\/]+$/, "")
}

function segments(folder: string) {
  return trimTrailing(folder)
    .replaceAll("\\", "/")
    .split("/")
    .filter((part) => part.length > 0)
}

export function relocatedLocation(
  workspaceDirectory: string,
  targetFolder: string,
): { displayPath: string; path: string; external: boolean } | undefined {
  const trimmed = trimTrailing(targetFolder)
  if (!trimmed) return undefined
  if (!isAbsoluteFolder(trimmed)) {
    const normalized = trimmed.replaceAll("\\", "/").replace(/^\.\//, "")
    if (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../")) return undefined
    return { displayPath: normalized, path: normalized, external: false }
  }
  const win = WINDOWS_ROOT.test(workspaceDirectory) || WINDOWS_ROOT.test(trimmed)
  const rootParts = segments(workspaceDirectory)
  const targetParts = segments(trimmed)
  const fold = (value: string) => (win ? value.toLowerCase() : value)
  const within =
    rootParts.length > 0 &&
    targetParts.length > rootParts.length &&
    rootParts.every((part, index) => fold(part) === fold(targetParts[index] ?? ""))
  if (within) {
    const relative = targetParts.slice(rootParts.length).join("/")
    return { displayPath: relative, path: relative, external: false }
  }
  return { displayPath: trimmed, path: trimmed, external: true }
}

export const DEFAULT_BROWSER_SCOPE = "default"

export function browserScopeKey(input?: string): string {
  const trimmed = typeof input === "string" ? input.trim() : ""
  if (!trimmed) return DEFAULT_BROWSER_SCOPE
  const slashes = trimmed.replaceAll("\\", "/")
  const isWindows = /^[a-zA-Z]:\//.test(slashes) || slashes.startsWith("//")
  const normalized = isWindows
    ? slashes.length > 3
      ? slashes.replace(/\/+$/, "")
      : slashes
    : slashes.length > 1
      ? slashes.replace(/\/+$/, "")
      : slashes
  return isWindows ? normalized.toLowerCase() : normalized
}

export function matchesBrowserState(state: { scope?: string }, directory?: string): boolean {
  if (!state.scope) return true
  return browserScopeKey(state.scope) === browserScopeKey(directory)
}

export function matchesBrowserAgent(
  event: { scope?: string; sessionID?: string },
  current: {
    directory?: string
    sessionID?: string
    isChildSession?: (sessionID: string) => boolean
  },
): boolean {
  if (event.scope && browserScopeKey(event.scope) !== browserScopeKey(current.directory)) return false
  if (event.sessionID && current.sessionID) {
    if (event.sessionID === current.sessionID) return true
    if (current.isChildSession?.(event.sessionID)) return true
    return false
  }
  return true
}

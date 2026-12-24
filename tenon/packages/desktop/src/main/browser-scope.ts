import { createHash } from "node:crypto"

export const DEFAULT_BROWSER_SCOPE = "default"
const BASE_PARTITION = "persist:tenon-browser"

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

export function browserPartition(scope: string): string {
  const key = browserScopeKey(scope)
  if (key === DEFAULT_BROWSER_SCOPE) return BASE_PARTITION
  const digest = createHash("sha256").update(key).digest("hex").slice(0, 16)
  return `${BASE_PARTITION}-${digest}`
}

export function pickEvictableScope(
  entries: ReadonlyArray<{ readonly scope: string; readonly lastUsed: number; readonly visible: boolean }>,
  limit: number,
): string | undefined {
  if (entries.length <= limit) return undefined
  let oldest: { readonly scope: string; readonly lastUsed: number } | undefined
  for (const entry of entries) {
    if (entry.visible) continue
    if (!oldest || entry.lastUsed < oldest.lastUsed) oldest = entry
  }
  return oldest?.scope
}

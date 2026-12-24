import type { AutoCompactLimit } from "@/context/auto-compact"
import { pathKey } from "@/utils/path-key"

export function applyAutoCompactLimit<
  T extends {
    total: number
    limit: number | undefined
    usage: number | null
    reported: boolean
  },
>(context: T, threshold: number | undefined): T {
  if (!threshold || !context.reported) return context
  return { ...context, limit: threshold, usage: Math.round((context.total / threshold) * 100) }
}

export function formatAutoCompactPoint(
  limit: AutoCompactLimit | undefined,
  threshold: number | undefined,
  number: (value: number) => string,
  off: string,
) {
  if (!limit) return undefined
  if ("off" in limit) return off
  if ("percent" in limit)
    return threshold === undefined ? `${limit.percent}%` : `${number(threshold)} (${limit.percent}%)`
  return number(threshold ?? limit.tokens)
}

export function threadWorktree(input: {
  directory: string | undefined
  project: { worktree: string; sandboxes?: readonly string[] } | undefined
}) {
  const directory = input.directory
  if (!directory) return undefined
  const key = pathKey(directory)
  const linked =
    !!input.project &&
    pathKey(input.project.worktree) !== key &&
    !!input.project.sandboxes?.some((sandbox) => pathKey(sandbox) === key)
  return { name: folderName(directory), linked }
}

export function threadUsage<T extends { instanceID: string; status: string }>(
  reports: ReadonlyArray<T>,
  current: string | undefined,
) {
  return reports.find((item) => item.instanceID === current && item.status !== "unsupported")
}

export function formatResetIn(resetsAt: number, now: number, locale: string) {
  const minutes = Math.max(1, Math.round((resetsAt - now) / 60_000))
  const format = new Intl.RelativeTimeFormat(locale, { numeric: "always" })
  if (minutes < 60) return format.format(minutes, "minute")
  if (minutes < 48 * 60) return format.format(Math.round(minutes / 60), "hour")
  return format.format(Math.round(minutes / (24 * 60)), "day")
}

const folderName = (directory: string) => directory.split(/[\\/]/).filter(Boolean).pop() || directory

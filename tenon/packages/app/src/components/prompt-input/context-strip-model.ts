import { Harness } from "@tenon/schema/harness"
import {
  autoCompactModelID,
  autoCompactThreshold,
  effectiveAutoCompactLimit,
  type AutoCompactSetting,
} from "@/context/auto-compact"
import { pathKey } from "@/utils/path-key"

export function contextCompactAt(
  context:
    | {
        message: { harnessInstanceID?: string; providerID?: string; modelID?: string }
        limit: number | undefined
      }
    | undefined,
  settingFor: (harness: string) => AutoCompactSetting | undefined,
) {
  if (!context) return undefined
  const harness = context.message.harnessInstanceID ?? Harness.OpenCode
  const effective = effectiveAutoCompactLimit(settingFor(harness), autoCompactModelID(harness, context.message))
  return autoCompactThreshold(effective?.limit, context.limit)
}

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

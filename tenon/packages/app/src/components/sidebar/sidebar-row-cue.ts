import type { ThreadState } from "@/features/second-brain/sidebar-grouping"
import type { FinishMark } from "@/features/second-brain/thread-finish"

export type CompactTimePart =
  | { unit: "now" }
  | { unit: "minutes"; count: number }
  | { unit: "hours"; count: number }
  | { unit: "days"; count: number }
  | { unit: "weeks"; count: number }

export type SidebarRowCue =
  | { kind: "approval" }
  | { kind: "reply" }
  | { kind: "done" }
  | { kind: "failed" }
  | { kind: "project"; label: string }
  | { kind: "time"; value: CompactTimePart }

const MINUTE = 60_000
const HOUR = 3_600_000
const DAY = 86_400_000
const WEEK = 7 * DAY

export function compactRelativeTime(timestamp: number, now: number): CompactTimePart {
  const elapsed = Math.max(0, now - timestamp)
  if (elapsed < MINUTE) return { unit: "now" }
  if (elapsed < HOUR) return { unit: "minutes", count: Math.floor(elapsed / MINUTE) }
  if (elapsed < DAY) return { unit: "hours", count: Math.floor(elapsed / HOUR) }
  if (elapsed < WEEK) return { unit: "days", count: Math.floor(elapsed / DAY) }
  return { unit: "weeks", count: Math.floor(elapsed / WEEK) }
}

export function sidebarRowCue(input: {
  state: ThreadState
  finish: FinishMark | undefined
  active: boolean
  showProject: boolean
  projectLabel?: string
  updatedAt: number
  now: number
}): SidebarRowCue {
  if (input.state === "approval") return { kind: "approval" }
  if (input.state === "idle" && !input.active && input.finish) return { kind: input.finish }
  if (input.showProject && input.projectLabel) return { kind: "project", label: input.projectLabel }
  return { kind: "time", value: compactRelativeTime(input.updatedAt, input.now) }
}

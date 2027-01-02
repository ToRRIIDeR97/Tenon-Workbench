import { describe, expect, test } from "bun:test"
import { compactRelativeTime, sidebarRowCue } from "./sidebar-row-cue"

describe("compactRelativeTime", () => {
  const now = 1_770_000_000_000

  test("formats sub-minute and future timestamps as now", () => {
    expect(compactRelativeTime(now, now)).toEqual({ unit: "now" })
    expect(compactRelativeTime(now - 59_000, now)).toEqual({ unit: "now" })
    expect(compactRelativeTime(now + 10_000, now)).toEqual({ unit: "now" })
  })

  test("formats minutes, hours, days, and weeks", () => {
    expect(compactRelativeTime(now - 60_000, now)).toEqual({ unit: "minutes", count: 1 })
    expect(compactRelativeTime(now - 45 * 60_000, now)).toEqual({ unit: "minutes", count: 45 })
    expect(compactRelativeTime(now - 59 * 60_000, now)).toEqual({ unit: "minutes", count: 59 })
    expect(compactRelativeTime(now - 3_600_000, now)).toEqual({ unit: "hours", count: 1 })
    expect(compactRelativeTime(now - 3 * 3_600_000, now)).toEqual({ unit: "hours", count: 3 })
    expect(compactRelativeTime(now - 23 * 3_600_000, now)).toEqual({ unit: "hours", count: 23 })
    expect(compactRelativeTime(now - 86_400_000, now)).toEqual({ unit: "days", count: 1 })
    expect(compactRelativeTime(now - 2 * 86_400_000, now)).toEqual({ unit: "days", count: 2 })
    expect(compactRelativeTime(now - 6 * 86_400_000, now)).toEqual({ unit: "days", count: 6 })
    expect(compactRelativeTime(now - 7 * 86_400_000, now)).toEqual({ unit: "weeks", count: 1 })
    expect(compactRelativeTime(now - 14 * 86_400_000, now)).toEqual({ unit: "weeks", count: 2 })
  })
})

describe("sidebarRowCue", () => {
  const now = 1_770_000_000_000
  const base = {
    state: "idle" as const,
    finish: undefined,
    active: false,
    showProject: false,
    projectLabel: "Tenon Core",
    updatedAt: now - 5 * 60_000,
    now,
  }

  test("prioritizes approval above finish mark, project, and time", () => {
    expect(sidebarRowCue({ ...base, state: "approval", finish: "reply", showProject: true })).toEqual({
      kind: "approval",
    })
  })

  test("shows finish cues only when idle and not active", () => {
    expect(sidebarRowCue({ ...base, finish: "reply", showProject: true })).toEqual({ kind: "reply" })
    expect(sidebarRowCue({ ...base, finish: "done" })).toEqual({ kind: "done" })
    expect(sidebarRowCue({ ...base, finish: "failed" })).toEqual({ kind: "failed" })
    expect(sidebarRowCue({ ...base, finish: "done", active: true })).toEqual({
      kind: "time",
      value: { unit: "minutes", count: 5 },
    })
    expect(sidebarRowCue({ ...base, state: "running", finish: "done" })).toEqual({
      kind: "time",
      value: { unit: "minutes", count: 5 },
    })
  })

  test("falls back to project label in grouped views and compact time in project view", () => {
    expect(sidebarRowCue({ ...base, showProject: true })).toEqual({ kind: "project", label: "Tenon Core" })
    expect(sidebarRowCue({ ...base, showProject: true, projectLabel: undefined })).toEqual({
      kind: "time",
      value: { unit: "minutes", count: 5 },
    })
    expect(sidebarRowCue(base)).toEqual({ kind: "time", value: { unit: "minutes", count: 5 } })
  })
})

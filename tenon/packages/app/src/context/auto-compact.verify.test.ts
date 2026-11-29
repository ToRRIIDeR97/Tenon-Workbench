import { expect, test } from "bun:test"
import {
  autoCompactDue,
  createAutoCompactTracker,
  effectiveAutoCompactLimit,
  formatAutoCompactLimit,
  parseAutoCompactLimit,
  withAutoCompactLimit,
} from "./auto-compact"

const step = (type: "started" | "ended", sessionID: string, properties: Record<string, unknown> = {}) => ({
  type: `session.next.step.${type}`,
  properties: {
    sessionID,
    ...(type === "started" ? { model: { providerID: "openai", modelID: "gpt" } } : {}),
    ...(type === "ended"
      ? { finish: "stop", tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } }
      : {}),
    ...properties,
  },
})

test("AC-1 boundaries: 1% and 99%, 1k tokens, whole millions", () => {
  expect(parseAutoCompactLimit("1%")).toEqual({ percent: 1 })
  expect(parseAutoCompactLimit("99%")).toEqual({ percent: 99 })
  expect(parseAutoCompactLimit("1k")).toEqual({ tokens: 1_000 })
  expect(parseAutoCompactLimit("999")).toBeNull()
  expect(parseAutoCompactLimit("OFF")).toEqual({ off: true })
  expect(formatAutoCompactLimit({ tokens: 1_000_000 })).toBe("1m")
  expect(parseAutoCompactLimit("1m")).toEqual({ tokens: 1_000_000 })
})

test("AC-2 an empty models map and an unknown model fall back to the default", () => {
  expect(effectiveAutoCompactLimit({ default: { tokens: 90_000 }, models: {} }, "x")).toEqual({
    limit: { tokens: 90_000 },
    source: "harness",
  })
  expect(effectiveAutoCompactLimit({}, "x")).toBeUndefined()
})

test("AC-3 a token limit ignores the window, a percent limit is exact at the line", () => {
  expect(autoCompactDue({ tokens: 50_000 }, { used: 50_000, window: 40_000 })).toBe(true)
  expect(autoCompactDue({ percent: 50 }, { used: 100, window: 200 })).toBe(true)
  expect(autoCompactDue({ percent: 50 }, { used: 99, window: 200 })).toBe(false)
  expect(autoCompactDue({ percent: 50 }, { used: 100, window: 0 })).toBe(false)
})

test("AC-4 sessions are tracked separately and an ending with no start is ignored", () => {
  const compacted: string[] = []
  const tracker = createAutoCompactTracker({
    limitFor: (harness) => (harness === "codex" ? { tokens: 10_000 } : undefined),
    compact: async (sessionID) => void compacted.push(sessionID),
  })
  tracker.observe(step("ended", "ses_orphan", { contextUsed: 99_999 }))
  tracker.observe(step("started", "ses_x", { harnessInstanceID: "codex", harnessModel: { id: "gpt-5" } }))
  tracker.observe(step("started", "ses_y"))
  tracker.observe(step("ended", "ses_y", { contextUsed: 99_999 }))
  tracker.observe(step("ended", "ses_x", { contextUsed: 20_000 }))
  tracker.observe({ type: "session.status", properties: { sessionID: "ses_x", status: { type: "idle" } } })
  expect(compacted).toEqual(["ses_x"])
})

test("AC-4 the limit is looked up when the turn ends, so a settings change applies to the next turn", () => {
  let limit: { tokens: number } | undefined
  const compacted: string[] = []
  const tracker = createAutoCompactTracker({
    limitFor: () => limit,
    compact: async (sessionID) => void compacted.push(sessionID),
  })
  tracker.observe(step("started", "ses_z"))
  limit = { tokens: 1_000 }
  tracker.observe(step("ended", "ses_z", { contextUsed: 2_000 }))
  expect(compacted).toEqual(["ses_z"])
})

test("AC-5 setting a model to off is kept, clearing the default keeps the models", () => {
  const off = withAutoCompactLimit({ default: { percent: 70 } }, "mini", { off: true })
  expect(off).toEqual({ default: { percent: 70 }, models: { mini: { off: true } } })
  expect(withAutoCompactLimit(off, "mini", undefined)).toEqual({ default: { percent: 70 } })
})

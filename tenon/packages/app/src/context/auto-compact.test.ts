import { describe, expect, test } from "bun:test"
import {
  autoCompactDue,
  autoCompactModelID,
  autoCompactThreshold,
  createAutoCompactTracker,
  effectiveAutoCompactLimit,
  formatAutoCompactLimit,
  parseAutoCompactLimit,
  withAutoCompactLimit,
  type AutoCompactLimit,
} from "./auto-compact"

describe("AC-1 parse and format", () => {
  test("reads percentages, token counts, off and blank", () => {
    expect(parseAutoCompactLimit("80%")).toEqual({ percent: 80 })
    expect(parseAutoCompactLimit(" 80 % ")).toEqual({ percent: 80 })
    expect(parseAutoCompactLimit("150k")).toEqual({ tokens: 150_000 })
    expect(parseAutoCompactLimit("150K")).toEqual({ tokens: 150_000 })
    expect(parseAutoCompactLimit("1.5m")).toEqual({ tokens: 1_500_000 })
    expect(parseAutoCompactLimit("200000")).toEqual({ tokens: 200_000 })
    expect(parseAutoCompactLimit("200,000")).toEqual({ tokens: 200_000 })
    expect(parseAutoCompactLimit("off")).toEqual({ off: true })
    expect(parseAutoCompactLimit("  ")).toBeUndefined()
  })

  test("rejects values outside the ranges", () => {
    for (const text of ["abc", "0%", "100%", "120%", "500", "-5k", "80%%", "k"])
      expect(parseAutoCompactLimit(text)).toBeNull()
  })

  test("formats each limit and round-trips", () => {
    const limits: AutoCompactLimit[] = [
      { percent: 80 },
      { tokens: 150_000 },
      { tokens: 1_500_000 },
      { tokens: 123_456 },
      { off: true },
    ]
    expect(limits.map(formatAutoCompactLimit)).toEqual(["80%", "150k", "1.5m", "123456", "off"])
    for (const limit of limits) expect(parseAutoCompactLimit(formatAutoCompactLimit(limit))).toEqual(limit)
    expect(formatAutoCompactLimit(undefined)).toBe("")
  })
})

describe("AC-2 model overrides the harness default", () => {
  const setting = { default: { percent: 80 }, models: { opus: { tokens: 150_000 }, haiku: { off: true as const } } }

  test("model, then harness, then nothing", () => {
    expect(effectiveAutoCompactLimit(setting, "opus")).toEqual({ limit: { tokens: 150_000 }, source: "model" })
    expect(effectiveAutoCompactLimit(setting, "sonnet")).toEqual({ limit: { percent: 80 }, source: "harness" })
    expect(effectiveAutoCompactLimit(setting, undefined)).toEqual({ limit: { percent: 80 }, source: "harness" })
    expect(effectiveAutoCompactLimit({ models: { opus: { percent: 70 } } }, "sonnet")).toBeUndefined()
    expect(effectiveAutoCompactLimit(undefined, "opus")).toBeUndefined()
  })

  test("a model set to off wins over the harness default", () => {
    expect(effectiveAutoCompactLimit(setting, "haiku")).toEqual({ limit: { off: true }, source: "model" })
  })
})

describe("AC-3 due", () => {
  test("percent compares against the window, tokens against the count", () => {
    expect(autoCompactDue({ percent: 80 }, { used: 160_000, window: 200_000 })).toBe(true)
    expect(autoCompactDue({ percent: 80 }, { used: 159_999, window: 200_000 })).toBe(false)
    expect(autoCompactDue({ tokens: 150_000 }, { used: 150_000 })).toBe(true)
    expect(autoCompactDue({ tokens: 150_000 }, { used: 149_000, window: 1_000_000 })).toBe(false)
  })

  test("percent without a window, off and empty usage are never due", () => {
    expect(autoCompactDue({ percent: 10 }, { used: 999_999 })).toBe(false)
    expect(autoCompactDue({ off: true }, { used: 999_999, window: 1_000 })).toBe(false)
    expect(autoCompactDue({ tokens: 1_000 }, { used: 0, window: 1_000 })).toBe(false)
  })

  test("resolves thresholds and model keys for settings and the composer", () => {
    expect(autoCompactThreshold({ percent: 80 }, 200_000)).toBe(160_000)
    expect(autoCompactThreshold({ tokens: 150_000 }, 1_000_000)).toBe(150_000)
    expect(autoCompactThreshold({ off: true }, 200_000)).toBeUndefined()
    expect(autoCompactThreshold({ percent: 80 }, undefined)).toBeUndefined()
    expect(autoCompactModelID("opencode", { providerID: "openai", modelID: "gpt-6" })).toBe("openai/gpt-6")
    expect(autoCompactModelID("claude-code", { providerID: "claude-code", modelID: "opus" })).toBe("opus")
    expect(autoCompactModelID("codex", { providerID: "codex", modelID: undefined })).toBeUndefined()
  })
})

const started = (sessionID: string, extra: Record<string, unknown> = {}) => ({
  type: "session.next.step.started",
  properties: { sessionID, model: { providerID: "anthropic", modelID: "claude" }, ...extra },
})
const ended = (sessionID: string, extra: Record<string, unknown> = {}) => ({
  type: "session.next.step.ended",
  properties: {
    sessionID,
    finish: "stop",
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    ...extra,
  },
})

describe("AC-4 tracker", () => {
  test("a due turn compacts once with the step's harness and model", async () => {
    const asked: Array<[string, string | undefined]> = []
    const compacted: string[] = []
    const tracker = createAutoCompactTracker({
      limitFor: (harness, model) => {
        asked.push([harness, model])
        return { percent: 80 }
      },
      compact: async (sessionID) => void compacted.push(sessionID),
    })
    tracker.observe(started("ses_a", { harnessInstanceID: "claude-code", harnessModel: { id: "opus" } }))
    tracker.observe(ended("ses_a", { contextUsed: 170_000, contextWindow: 200_000 }))
    expect(asked).toEqual([["claude-code", "opus"]])
    expect(compacted).toEqual(["ses_a"])
  })

  test("the Default agent is keyed by provider/model and the token sum counts without a report", () => {
    const asked: Array<[string, string | undefined]> = []
    const compacted: string[] = []
    const tracker = createAutoCompactTracker({
      limitFor: (harness, model) => {
        asked.push([harness, model])
        return { tokens: 100_000 }
      },
      compact: async (sessionID) => void compacted.push(sessionID),
    })
    tracker.observe(started("ses_b", { model: { providerID: "anthropic", id: "claude" } }))
    tracker.observe(
      ended("ses_b", { tokens: { input: 90_000, output: 5_000, reasoning: 0, cache: { read: 6_000, write: 0 } } }),
    )
    expect(asked).toEqual([["opencode", "anthropic/claude"]])
    expect(compacted).toEqual(["ses_b"])
  })

  test("tool-call endings and turns under the limit don't compact", () => {
    const compacted: string[] = []
    const tracker = createAutoCompactTracker({
      limitFor: () => ({ percent: 80 }),
      compact: async (sessionID) => void compacted.push(sessionID),
    })
    tracker.observe(started("ses_c"))
    tracker.observe(ended("ses_c", { finish: "tool-calls", contextUsed: 190_000, contextWindow: 200_000 }))
    tracker.observe(ended("ses_c", { finish: "steer", contextUsed: 190_000, contextWindow: 200_000 }))
    tracker.observe(ended("ses_c", { contextUsed: 100_000, contextWindow: 200_000 }))
    expect(compacted).toEqual([])
  })

  test("no second compaction until a step starts after the first settles", async () => {
    const compacted: string[] = []
    const gate = Promise.withResolvers<void>()
    const tracker = createAutoCompactTracker({
      limitFor: () => ({ percent: 50 }),
      compact: (sessionID) => {
        compacted.push(sessionID)
        return gate.promise
      },
    })
    const due = ended("ses_d", { contextUsed: 150_000, contextWindow: 200_000 })
    tracker.observe(started("ses_d"))
    tracker.observe(due)
    tracker.observe(started("ses_d"))
    tracker.observe(due)
    gate.resolve()
    await gate.promise
    await Promise.resolve()
    tracker.observe(due)
    expect(compacted).toEqual(["ses_d"])
    tracker.observe(started("ses_d"))
    tracker.observe(due)
    expect(compacted).toEqual(["ses_d", "ses_d"])
  })

  test("a compaction turn never triggers another, even when its events arrive after the reply", async () => {
    const compacted: string[] = []
    const tracker = createAutoCompactTracker({
      limitFor: () => ({ tokens: 20_000 }),
      compact: async (sessionID) => void compacted.push(sessionID),
    })
    const prompted = (text: string) => ({
      type: "session.next.prompted",
      properties: { sessionID: "ses_g", prompt: { text } },
    })
    tracker.observe(prompted("Do the work"))
    tracker.observe(started("ses_g"))
    tracker.observe(ended("ses_g", { contextUsed: 61_793 }))
    expect(compacted).toEqual(["ses_g"])
    tracker.observe(prompted("/compact"))
    await new Promise((resolve) => setTimeout(resolve, 0))
    tracker.observe(started("ses_g"))
    tracker.observe(ended("ses_g", { contextUsed: 65_006 }))
    expect(compacted).toEqual(["ses_g"])
    tracker.observe(prompted("Carry on"))
    tracker.observe(started("ses_g"))
    tracker.observe(ended("ses_g", { contextUsed: 30_000 }))
    expect(compacted).toEqual(["ses_g", "ses_g"])
  })

  test("a failed compaction is reported and later turns still compact", async () => {
    const errors: unknown[] = []
    let calls = 0
    const tracker = createAutoCompactTracker({
      limitFor: () => ({ tokens: 1_000 }),
      compact: async () => {
        calls += 1
        if (calls === 1) throw new Error("busy")
      },
      onError: (_sessionID, error) => errors.push(error),
    })
    const due = ended("ses_e", { contextUsed: 5_000 })
    tracker.observe(started("ses_e"))
    tracker.observe(due)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(errors).toHaveLength(1)
    tracker.observe(started("ses_e"))
    tracker.observe(due)
    expect(calls).toBe(2)
  })

  test("a harness without a limit never compacts", () => {
    const compacted: string[] = []
    const tracker = createAutoCompactTracker({
      limitFor: () => undefined,
      compact: async (sessionID) => void compacted.push(sessionID),
    })
    tracker.observe(started("ses_f"))
    tracker.observe(ended("ses_f", { contextUsed: 999_999, contextWindow: 1_000_000 }))
    expect(compacted).toEqual([])
  })
})

describe("AC-5 settings entry", () => {
  test("sets and clears harness and model limits", () => {
    const a = withAutoCompactLimit(undefined, undefined, { percent: 80 })
    expect(a).toEqual({ default: { percent: 80 } })
    const b = withAutoCompactLimit(a, "opus", { tokens: 150_000 })
    expect(b).toEqual({ default: { percent: 80 }, models: { opus: { tokens: 150_000 } } })
    const c = withAutoCompactLimit(b, undefined, undefined)
    expect(c).toEqual({ models: { opus: { tokens: 150_000 } } })
    expect(withAutoCompactLimit(c, "opus", undefined)).toBeUndefined()
  })
})

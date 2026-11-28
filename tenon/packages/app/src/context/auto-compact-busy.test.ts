import { describe, expect, test } from "bun:test"
import {
  AUTO_COMPACT_CLAIM_MS,
  AUTO_COMPACT_MAX_RETRIES,
  claimAutoCompact,
  CompactBusyError,
  createAutoCompactTracker,
  releaseAutoCompact,
} from "./auto-compact"

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))
const started = (sessionID: string) => ({ type: "session.next.step.started", properties: { sessionID } })
const due = (sessionID: string) => ({
  type: "session.next.step.ended",
  properties: { sessionID, contextUsed: 190_000, contextWindow: 200_000 },
})

describe("AC-4 a busy session is not an error", () => {
  test("a busy refusal shows no error and compacts again once the session is idle", async () => {
    const errors: unknown[] = []
    const calls: string[] = []
    const tracker = createAutoCompactTracker({
      limitFor: () => ({ percent: 80 }),
      retryMs: 60_000,
      compact: async (sessionID) => {
        calls.push(sessionID)
        if (calls.length === 1) throw new CompactBusyError("the thread is running")
      },
      onError: (_sessionID, error) => errors.push(error),
    })
    tracker.observe(started("ses_a"))
    tracker.observe(due("ses_a"))
    await tick()
    expect(errors).toEqual([])
    expect(calls).toEqual(["ses_a"])
    tracker.observe({ type: "session.idle", properties: { sessionID: "ses_a" } })
    await tick()
    expect(calls).toEqual(["ses_a", "ses_a"])
    tracker.observe({ type: "session.idle", properties: { sessionID: "ses_a" } })
    await tick()
    expect(calls).toEqual(["ses_a", "ses_a"])
    expect(errors).toEqual([])
  })

  test("without an idle event the busy session is retried on a timer, a bounded number of times", async () => {
    const errors: unknown[] = []
    let calls = 0
    const tracker = createAutoCompactTracker({
      limitFor: () => ({ percent: 80 }),
      retryMs: 1,
      compact: async () => {
        calls += 1
        throw new CompactBusyError("busy")
      },
      onError: (_sessionID, error) => errors.push(error),
    })
    tracker.observe(started("ses_b"))
    tracker.observe(due("ses_b"))
    for (const _ of Array.from({ length: AUTO_COMPACT_MAX_RETRIES + 4 })) await tick(40)
    expect(calls).toBe(AUTO_COMPACT_MAX_RETRIES + 1)
    expect(errors).toEqual([])
  })

  test("a status change to idle retries too, and a compaction another window started stops the retry", async () => {
    let calls = 0
    const tracker = createAutoCompactTracker({
      limitFor: () => ({ percent: 80 }),
      retryMs: 60_000,
      compact: async () => {
        calls += 1
        throw new CompactBusyError("busy")
      },
    })
    tracker.observe(started("ses_c"))
    tracker.observe(due("ses_c"))
    await tick()
    tracker.observe({ type: "session.status", properties: { sessionID: "ses_c", status: { type: "idle" } } })
    await tick()
    expect(calls).toBe(2)
    tracker.observe({ type: "session.next.compaction.started", properties: { sessionID: "ses_c" } })
    tracker.observe({ type: "session.idle", properties: { sessionID: "ses_c" } })
    await tick()
    expect(calls).toBe(2)
  })

  test("a window that loses the claim leaves the compaction to the other window", async () => {
    const storage = new Map<string, string>()
    const shared = {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => void storage.set(key, value),
    }
    const calls: string[] = []
    const window = (owner: string) =>
      createAutoCompactTracker({
        limitFor: () => ({ percent: 80 }),
        claim: (sessionID) => claimAutoCompact(shared, owner, sessionID, 1_000),
        compact: async () => void calls.push(owner),
      })
    const first = window("one")
    const second = window("two")
    for (const tracker of [first, second]) {
      tracker.observe(started("ses_d"))
      tracker.observe(due("ses_d"))
    }
    await tick()
    expect(calls).toEqual(["one"])
  })

  test("a claim expires, and an unreadable store never blocks", () => {
    const storage = new Map<string, string>()
    const shared = {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => void storage.set(key, value),
    }
    expect(claimAutoCompact(shared, "one", "ses_e", 0)).toBe(true)
    expect(claimAutoCompact(shared, "two", "ses_e", 1)).toBe(false)
    expect(claimAutoCompact(shared, "one", "ses_e", 2)).toBe(true)
    expect(claimAutoCompact(shared, "two", "ses_e", AUTO_COMPACT_CLAIM_MS + 10)).toBe(true)
    const broken = {
      getItem: () => {
        throw new Error("denied")
      },
      setItem: () => undefined,
    }
    expect(claimAutoCompact(broken, "one", "ses_e", 0)).toBe(true)
    expect(claimAutoCompact(undefined, "one", "ses_e", 0)).toBe(true)
  })

  test("a settled compaction releases its claim and only the owner's claim is removed", async () => {
    const storage = new Map<string, string>()
    const shared = {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => void storage.set(key, value),
      removeItem: (key: string) => void storage.delete(key),
    }
    const tracker = createAutoCompactTracker({
      limitFor: () => ({ percent: 80 }),
      claim: (sessionID) => claimAutoCompact(shared, "one", sessionID, 1_000),
      release: (sessionID) => releaseAutoCompact(shared, "one", sessionID),
      compact: async () => undefined,
    })
    tracker.observe(started("ses_f"))
    tracker.observe(due("ses_f"))
    expect(storage.size).toBe(1)
    await tick()
    expect(storage.size).toBe(0)
    claimAutoCompact(shared, "two", "ses_g", 0)
    releaseAutoCompact(shared, "one", "ses_g")
    expect(storage.size).toBe(1)
  })

  test("dispose stops pending retries", async () => {
    let calls = 0
    const tracker = createAutoCompactTracker({
      limitFor: () => ({ percent: 80 }),
      retryMs: 1,
      compact: async () => {
        calls += 1
        throw new CompactBusyError("busy")
      },
    })
    tracker.observe(started("ses_h"))
    tracker.observe(due("ses_h"))
    await tick()
    tracker.dispose()
    await tick(60)
    expect(calls).toBe(1)
  })
})

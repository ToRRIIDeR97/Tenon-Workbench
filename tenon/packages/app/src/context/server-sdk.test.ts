import { describe, expect, test } from "bun:test"
import {
  adaptLegacyServerEvent,
  adaptServerEvent,
  coalesceServerEvents,
  createInterruptibleWait,
  enqueueServerEvent,
  reconnectDelay,
  resumeStreamAfterPageShow,
  scheduleFrameFlush,
  type QueuedServerEvent,
} from "./server-sdk"
import type { OpenCodeEvent } from "@opencode-ai/client/promise"
import type { Event } from "@opencode-ai/sdk/v2/client"

describe("scheduleFrameFlush", () => {
  test("uses requestAnimationFrame when visible and cancels pending frames", () => {
    const originalRaf = globalThis.requestAnimationFrame
    const originalCancel = globalThis.cancelAnimationFrame
    let queued: FrameRequestCallback | undefined
    let cancelled: number | undefined
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      queued = cb
      return 42
    }) as typeof requestAnimationFrame
    globalThis.cancelAnimationFrame = ((id: number) => {
      cancelled = id
    }) as typeof cancelAnimationFrame

    try {
      let runs = 0
      const cancel = scheduleFrameFlush(() => {
        runs += 1
      })
      expect(queued).toBeDefined()
      queued?.(16)
      expect(runs).toBe(1)

      const cancelPending = scheduleFrameFlush(() => {
        runs += 1
      })
      cancelPending()
      expect(cancelled).toBe(42)
      cancel()
    } finally {
      globalThis.requestAnimationFrame = originalRaf
      globalThis.cancelAnimationFrame = originalCancel
    }
  })

  test("falls back to unthrottled task when requestAnimationFrame is unavailable", async () => {
    const originalRaf = globalThis.requestAnimationFrame
    globalThis.requestAnimationFrame = undefined as unknown as typeof requestAnimationFrame
    try {
      let ran = false
      await new Promise<void>((resolve) => {
        scheduleFrameFlush(() => {
          ran = true
          resolve()
        })
      })
      expect(ran).toBe(true)
    } finally {
      globalThis.requestAnimationFrame = originalRaf
    }
  })
})

describe("resumeStreamAfterPageShow", () => {
  test("restarts a stream only after a back-forward cache restore", () => {
    let starts = 0
    const start = () => starts++

    resumeStreamAfterPageShow({ persisted: false } as PageTransitionEvent, start)
    resumeStreamAfterPageShow({ persisted: true } as PageTransitionEvent, start)

    expect(starts).toBe(1)
  })
})

describe("reconnectDelay", () => {
  test("backs off exponentially with jitter up to a cap", () => {
    expect(reconnectDelay(0, () => 0)).toBe(125)
    expect(reconnectDelay(0, () => 1)).toBe(250)
    expect(reconnectDelay(3, () => 0)).toBe(1_000)
    expect(reconnectDelay(3, () => 1)).toBe(2_000)
    expect(reconnectDelay(20, () => 0)).toBe(10_000)
    expect(reconnectDelay(20, () => 1)).toBe(20_000)
  })
})

describe("createInterruptibleWait", () => {
  test("interrupt ends a pending wait early", async () => {
    const backoff = createInterruptibleWait()
    const startedAt = Date.now()
    const pending = backoff.wait(20_000)
    backoff.interrupt()
    await pending
    expect(Date.now() - startedAt).toBeLessThan(1_000)
    backoff.interrupt()
    await backoff.wait(1)
  })
})

describe("adaptServerEvent", () => {
  test("preserves V2 events while adapting permission requests for existing consumers", () => {
    const current = {
      id: "evt_1",
      created: 1,
      type: "permission.v2.asked",
      data: { id: "perm_1", sessionID: "ses_1", action: "read", resources: ["src/**"] },
    } as OpenCodeEvent

    expect(adaptServerEvent(current)).toMatchObject({
      type: "permission.asked",
      properties: { id: "perm_1", sessionID: "ses_1", permission: "read", patterns: ["src/**"] },
      current,
    })
  })
})

describe("adaptLegacyServerEvent", () => {
  test("preserves current session events carried by the legacy global stream", () => {
    const event = {
      id: "evt_1",
      type: "session.text.delta",
      properties: { sessionID: "ses_1", assistantMessageID: "msg_1", ordinal: 0, delta: "hello" },
    }

    expect(adaptLegacyServerEvent(event, "/repo").current).toMatchObject({
      id: "evt_1",
      type: "session.text.delta",
      data: event.properties,
      location: { directory: "/repo" },
    })
  })

  test("renames V2 question and permission requests so the docks see them live", () => {
    const asked = { id: "que_1", sessionID: "ses_1", questions: [] }
    expect(
      adaptLegacyServerEvent({ id: "evt_2", type: "question.v2.asked", properties: asked }, "/repo"),
    ).toMatchObject({ type: "question.asked", properties: asked })
    expect(
      adaptLegacyServerEvent(
        { id: "evt_3", type: "question.v2.rejected", properties: { sessionID: "ses_1", requestID: "que_1" } },
        "/repo",
      ),
    ).toMatchObject({ type: "question.rejected" })
    expect(
      adaptLegacyServerEvent(
        {
          id: "evt_4",
          type: "permission.v2.asked",
          properties: { id: "per_1", sessionID: "ses_1", action: "bash", resources: ["ls"] },
        },
        "/repo",
      ),
    ).toMatchObject({ type: "permission.asked", properties: { permission: "bash", patterns: ["ls"] } })
  })
})

describe("coalesceServerEvents", () => {
  const delta = (value: string, field = "text", partID = "part") => ({
    directory: "/repo",
    payload: {
      type: "message.part.delta",
      properties: { messageID: "msg", partID, field, delta: value },
    } as Event,
  })

  test("merges adjacent deltas for the same field", () => {
    const first = delta("hello ")
    const second = delta("world")
    first.payload.id = "first"
    second.payload.id = "second"
    const result = coalesceServerEvents([first, second])

    expect(result).toHaveLength(1)
    expect(result[0]?.payload).toMatchObject({ id: "second", properties: { delta: "hello world" } })
  })

  test("merges adjacent current text deltas", () => {
    const current = (id: string, value: string) =>
      adaptServerEvent({
        id,
        created: 1,
        type: "session.text.delta",
        location: { directory: "/repo" },
        data: { sessionID: "ses", assistantMessageID: "msg", ordinal: 0, delta: value },
      } as OpenCodeEvent)
    const result = coalesceServerEvents([
      { directory: "/repo", payload: current("evt_1", "hello ") },
      { directory: "/repo", payload: current("evt_2", "world") },
    ])

    expect(result).toHaveLength(1)
    expect(result[0]?.payload.current).toMatchObject({ id: "evt_2", data: { delta: "hello world" } })
  })

  test("merges adjacent next-generation text deltas", () => {
    const current = (id: string, value: string) =>
      adaptServerEvent({
        id,
        type: "session.next.text.delta",
        location: { directory: "/repo" },
        data: {
          timestamp: 1,
          sessionID: "ses",
          assistantMessageID: "msg_1",
          textID: "text_1",
          delta: value,
        },
      } as unknown as OpenCodeEvent)
    const result = coalesceServerEvents([
      { directory: "/repo", payload: current("evt_1", "hello ") },
      { directory: "/repo", payload: current("evt_2", "world") },
    ])

    expect(result).toHaveLength(1)
    expect(result[0]?.payload.current).toMatchObject({ id: "evt_2", data: { delta: "hello world" } })
  })

  test("preserves event boundaries and distinct fields", () => {
    const status = {
      directory: "/repo",
      payload: { type: "session.status", properties: { sessionID: "ses", status: { type: "idle" } } } as Event,
    }
    const result = coalesceServerEvents([delta("a"), delta("b", "metadata"), status, delta("c")])

    expect(result.map((event) => event.payload.type)).toEqual([
      "message.part.delta",
      "message.part.delta",
      "session.status",
      "message.part.delta",
    ])
  })

  test("preserves event ID order across interleaved deltas", () => {
    const first = delta("a")
    const other = delta("b", "text", "other")
    const last = delta("c")
    first.payload.id = "1"
    other.payload.id = "2"
    last.payload.id = "3"

    const result = coalesceServerEvents([first, other, last])

    expect(result.map((event) => event.payload.id)).toEqual(["1", "2", "3"])
  })

  describe("deltas from sessions that stream together", () => {
    const text = (sessionID: string, value: string, messageID = "msg") => ({
      directory: "/repo",
      payload: adaptServerEvent({
        id: `evt_${sessionID}_${value}`,
        created: 1,
        type: "session.text.delta",
        location: { directory: "/repo" },
        data: { sessionID, assistantMessageID: messageID, ordinal: 0, delta: value },
      } as OpenCodeEvent),
    })
    const status = (sessionID?: string) => ({
      directory: "/repo",
      payload: { type: "session.status", properties: { sessionID, status: { type: "idle" } } } as unknown as Event,
    })
    const summary = (events: { payload: Event }[]) =>
      events.map((event) => (event.payload.properties as { delta?: string }).delta ?? event.payload.type)

    const cases: { name: string; events: QueuedServerEvent[]; expected: string[] }[] = [
      {
        name: "merge across each other",
        events: [text("a", "1"), text("b", "2"), text("a", "3"), text("b", "4")],
        expected: ["13", "24"],
      },
      {
        name: "stop at the session's own event",
        events: [text("a", "1"), status("a"), text("a", "2")],
        expected: ["1", "session.status", "2"],
      },
      {
        name: "pass another session's event",
        events: [text("a", "1"), status("b"), text("a", "2")],
        expected: ["12", "session.status"],
      },
      {
        name: "stop at an event with no session",
        events: [text("a", "1"), status(), text("a", "2")],
        expected: ["1", "session.status", "2"],
      },
      {
        name: "stay in order within a session",
        events: [text("a", "1"), text("a", "2", "other"), text("a", "3")],
        expected: ["1", "2", "3"],
      },
    ]
    for (const { name, events, expected } of cases) {
      test(name, () => expect(summary(coalesceServerEvents(events))).toEqual(expected))
    }
  })
})

describe("enqueueServerEvent", () => {
  const partUpdated = (text: string) =>
    ({
      type: "message.part.updated",
      properties: {
        sessionID: "session",
        part: { id: "part", sessionID: "session", messageID: "message", type: "text", text },
      },
    }) as Event

  test("preserves part updates across message remove and re-add barriers", () => {
    const events: Array<{ directory: string; payload: Event }> = []
    const enqueue = (payload: Event) => enqueueServerEvent(events, { directory: "/repo", payload })

    enqueue(partUpdated("old"))
    enqueue({ type: "message.removed", properties: { sessionID: "session", messageID: "message" } } as Event)
    enqueue({
      type: "message.updated",
      properties: {
        sessionID: "session",
        info: {
          id: "message",
          sessionID: "session",
          role: "user",
          time: { created: 1 },
          agent: "build",
          model: { providerID: "provider", modelID: "model" },
        },
      },
    } as Event)
    enqueue(partUpdated("new"))

    expect(events.map((event) => event.payload.type)).toEqual([
      "message.part.updated",
      "message.removed",
      "message.updated",
      "message.part.updated",
    ])
  })

  test("preserves deltas after a replacement snapshot", () => {
    const events: Array<{ directory: string; payload: Event }> = []
    const enqueue = (payload: Event) => enqueueServerEvent(events, { directory: "/repo", payload })

    enqueue(partUpdated("a"))
    enqueue(partUpdated("ab"))
    enqueue({
      type: "message.part.delta",
      properties: { sessionID: "session", messageID: "message", partID: "part", field: "text", delta: "c" },
    } as Event)

    const result = coalesceServerEvents(events)
    expect(result.map((event) => event.payload.type)).toEqual(["message.part.updated", "message.part.delta"])
    expect(result[0]?.payload).toMatchObject({ properties: { part: { text: "ab" } } })
    expect(result[1]?.payload).toMatchObject({ properties: { delta: "c" } })
  })

  test("preserves updates after session deletion", () => {
    const events: Array<{ directory: string; payload: Event }> = []
    const enqueue = (payload: Event) => enqueueServerEvent(events, { directory: "/repo", payload })

    enqueue(partUpdated("old"))
    enqueue({
      type: "session.deleted",
      properties: { sessionID: "session", info: { id: "session" } },
    } as Event)
    enqueue(partUpdated("new"))

    expect(events.map((event) => event.payload.type)).toEqual([
      "message.part.updated",
      "session.deleted",
      "message.part.updated",
    ])
  })

  test("does not coalesce edge-triggered session statuses", () => {
    const events: Array<{ directory: string; payload: Event }> = []
    const enqueue = (status: "retry" | "busy") =>
      enqueueServerEvent(events, {
        directory: "/repo",
        payload: {
          type: "session.status",
          properties: {
            sessionID: "session",
            status: status === "retry" ? { type: "retry", attempt: 1, message: "retry", next: 1 } : { type: "busy" },
          },
        } as Event,
      })

    enqueue("retry")
    enqueue("busy")

    expect(events).toHaveLength(2)
  })
})

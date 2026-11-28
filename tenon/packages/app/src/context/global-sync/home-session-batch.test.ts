import { describe, expect, test } from "bun:test"
import type { Session } from "@opencode-ai/sdk/v2/client"
import { QueryClient } from "@tanstack/solid-query"
import {
  applyHomeSessionEvent,
  applyHomeSessionEvents,
  createHomeSessionIndexCache,
  type HomeSessionEvent,
  type HomeSessionEvents,
  type HomeSessionIndex,
} from "./home-session-index"

const info = (id: string, input: { parentID?: string; archived?: number; updated?: number } = {}) =>
  ({
    id,
    parentID: input.parentID,
    directory: "/project",
    title: id,
    time: { created: 1, updated: input.updated ?? 1, archived: input.archived },
  }) as unknown as Session

const event = (type: HomeSessionEvent["type"], session: Session): HomeSessionEvent => ({
  type,
  properties: { sessionID: session.id, info: session },
})

describe("batched Home session events", () => {
  test("a batch gives the same list as applying each event in turn", () => {
    const sessions = ["a", "b", "c", "d"].map((id) => info(id))
    const events = [
      event("session.updated", info("b", { updated: 5 })),
      event("session.deleted", info("a")),
      event("session.created", info("e")),
      event("session.updated", info("c", { parentID: "b" })),
      event("session.created", info("a", { updated: 9 })),
      event("session.updated", info("e", { updated: 7 })),
      event("session.updated", info("d", { archived: 3 })),
      event("session.deleted", info("missing")),
    ]
    expect(applyHomeSessionEvents(sessions, events)).toEqual(events.reduce(applyHomeSessionEvent, sessions))
  })

  test("a batch that changes nothing keeps the same list", () => {
    const sessions = [info("a")]
    const events = [event("session.deleted", info("x")), event("session.updated", info("y", { parentID: "a" }))]
    expect(applyHomeSessionEvents(sessions, events)).toBe(sessions)
  })

  test("the cache folds a whole batch into one index update", () => {
    const queryClient = new QueryClient()
    const cache = createHomeSessionIndexCache(queryClient, "server")
    queryClient.setQueryData<HomeSessionIndex>(cache.indexKey, { sessions: [info("a")], eventSequence: 0, parents: {} })
    const updates: string[] = []
    const unsubscribe = queryClient.getQueryCache().subscribe((change) => {
      if (change.type === "updated" && change.query.queryHash.includes("session-index")) updates.push(change.type)
    })
    cache.applyAll([
      event("session.created", info("b")),
      event("session.created", info("c", { parentID: "b" })),
      event("session.updated", info("a", { updated: 4 })),
    ])
    unsubscribe()
    const index = queryClient.getQueryData<HomeSessionIndex>(cache.indexKey)!
    expect(updates).toHaveLength(1)
    expect(index.sessions.map((session) => session.id)).toEqual(["a", "b"])
    expect(index.sessions[0]!.time.updated).toBe(4)
    expect(index.parents).toEqual({ c: "b" })
    expect(index.eventSequence).toBe(3)
    expect(queryClient.getQueryData<HomeSessionEvents>(cache.eventsKey)).toEqual({ sequence: 3, entries: [] })
  })
})

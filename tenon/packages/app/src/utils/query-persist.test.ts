import { describe, expect, test } from "bun:test"
import { QueryClient } from "@tanstack/solid-query"
import type { DurableStore } from "./durable-cache"
import { persistQueryClient } from "./query-persist"

const memoryStore = () => {
  const values = new Map<string, unknown>()
  const writes: string[] = []
  const store = {
    entries: () => [...values].map(([key, value]) => ({ key, value })),
    set: (key: string, value: unknown) => {
      writes.push(key)
      values.set(key, value)
    },
    delete: (key: string) => values.delete(key),
  } as unknown as DurableStore
  return { store, writes, values }
}

describe("query cache persistence", () => {
  test("a burst writes the first update at once and the rest once, with the latest data", async () => {
    const client = new QueryClient()
    const memory = memoryStore()
    const stop = persistQueryClient(client, memory.store, 5)
    const key = ["second-brain", "vault-pages", "workspace"]
    const hash = () => client.getQueryCache().find({ queryKey: key })!.queryHash
    const saved = () => (memory.values.get(hash()) as { state: { data: number } }).state.data
    for (const value of [1, 2, 3, 4]) client.setQueryData(key, value)
    expect(memory.writes).toHaveLength(1)
    expect(saved()).toBe(1)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(memory.writes).toHaveLength(2)
    expect(saved()).toBe(4)
    stop()
  })

  test("persisted data stays cached under a finite default lifetime, other data does not", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { gcTime: 5 } } })
    const stop = persistQueryClient(client, memoryStore().store, 1)
    client.setQueryData(["second-brain", "vault-pages", "workspace"], 1)
    client.setQueryData(["home", "session-events", "server"], 2)
    client.setQueryData(["workspace", "agents"], 3)
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(client.getQueryData<number>(["second-brain", "vault-pages", "workspace"])).toBe(1)
    expect(client.getQueryData<number>(["home", "session-events", "server"])).toBe(2)
    expect(client.getQueryData<number>(["workspace", "agents"])).toBeUndefined()
    stop()
  })

  test("stopping writes what is still waiting", () => {
    const client = new QueryClient()
    const memory = memoryStore()
    const stop = persistQueryClient(client, memory.store, 60_000)
    const key = ["second-brain", "project-threads", "workspace"]
    client.setQueryData(key, ["a"])
    client.setQueryData(key, ["a", "b"])
    expect(memory.writes).toHaveLength(1)
    stop()
    expect(memory.writes).toHaveLength(2)
    const saved = memory.values.get(client.getQueryCache().find({ queryKey: key })!.queryHash) as {
      state: { data: string[] }
    }
    expect(saved.state.data).toEqual(["a", "b"])
  })

  test("queries outside the persisted roots are never written", async () => {
    const client = new QueryClient()
    const memory = memoryStore()
    const stop = persistQueryClient(client, memory.store, 1)
    client.setQueryData(["other"], 1)
    await new Promise((resolve) => setTimeout(resolve, 10))
    stop()
    expect(memory.writes).toHaveLength(0)
  })
})

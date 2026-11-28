import { beforeEach, describe, expect, test } from "bun:test"
import { createRoot } from "solid-js"
import { QueryClient } from "@tanstack/solid-query"
import { createDurableStore } from "@/utils/durable-cache"
import { clearPageCache, createCachedResource, PageCacheTesting } from "@/utils/page-cache"
import { persistQueryClient } from "@/utils/query-persist"
import { queryClientOptions } from "@/utils/query-client"
import { projectThreadsQueryKey } from "@/components/sidebar/sidebar-controller"

const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms))

class MemoryStorage {
  items = new Map<string, string>()
  writes = 0
  get length() {
    return this.items.size
  }
  key(index: number) {
    return [...this.items.keys()][index] ?? null
  }
  getItem(key: string) {
    return this.items.get(key) ?? null
  }
  setItem(key: string, value: string) {
    this.writes++
    this.items.set(key, String(value))
  }
  removeItem(key: string) {
    this.items.delete(key)
  }
  clear() {
    this.items.clear()
  }
}

beforeEach(() => clearPageCache())

describe("AC-28 durable store", () => {
  test("values survive a restart (a new store over the same storage)", () => {
    const storage = new MemoryStorage()
    const first = createDurableStore({ name: "t", maxEntries: 10, maxChars: 10_000, storage: () => storage as Storage })
    first.set("a", { pages: [1, 2] })
    first.flush()
    const second = createDurableStore({
      name: "t",
      maxEntries: 10,
      maxChars: 10_000,
      storage: () => storage as Storage,
    })
    expect(second.get("a")?.value).toEqual({ pages: [1, 2] })
  })

  test("writes are throttled: many sets make one storage write", async () => {
    const storage = new MemoryStorage()
    const store = createDurableStore({
      name: "t",
      maxEntries: 10,
      maxChars: 10_000,
      delay: 20,
      storage: () => storage as Storage,
    })
    for (const n of Array.from({ length: 50 }, (_, i) => i)) store.set("k", n)
    expect(storage.writes).toBe(0)
    await tick(60)
    expect(storage.writes).toBe(1)
  })

  test("the entry cap drops the least recently used first", () => {
    const storage = new MemoryStorage()
    const store = createDurableStore({ name: "t", maxEntries: 2, maxChars: 10_000, storage: () => storage as Storage })
    store.set("a", 1)
    store.set("b", 2)
    store.get("a")
    store.set("c", 3)
    store.flush()
    const restarted = createDurableStore({
      name: "t",
      maxEntries: 2,
      maxChars: 10_000,
      storage: () => storage as Storage,
    })
    expect(restarted.get("b")).toBeUndefined()
    expect(restarted.get("a")?.value).toBe(1)
    expect(restarted.get("c")?.value).toBe(3)
  })

  test("the size cap keeps the newest entries that fit", () => {
    const storage = new MemoryStorage()
    const store = createDurableStore({ name: "t", maxEntries: 10, maxChars: 300, storage: () => storage as Storage })
    store.set("old", "x".repeat(150))
    store.set("new", "y".repeat(150))
    store.flush()
    expect((storage.getItem("t") ?? "").length).toBeLessThanOrEqual(300)
    const restarted = createDurableStore({
      name: "t",
      maxEntries: 10,
      maxChars: 300,
      storage: () => storage as Storage,
    })
    expect(restarted.get("new")?.value).toBe("y".repeat(150))
    expect(restarted.get("old")).toBeUndefined()
  })

  test("corrupt data and storage that throws fall back to memory without throwing", () => {
    const storage = new MemoryStorage()
    storage.setItem("t", "{not json")
    const store = createDurableStore({ name: "t", maxEntries: 10, maxChars: 10_000, storage: () => storage as Storage })
    expect(store.get("a")).toBeUndefined()
    const broken = {
      getItem: () => {
        throw new Error("denied")
      },
      setItem: () => {
        throw new DOMException("full", "QuotaExceededError")
      },
      removeItem: () => undefined,
    }
    const memoryOnly = createDurableStore({
      name: "t",
      maxEntries: 10,
      maxChars: 10_000,
      storage: () => broken as unknown as Storage,
    })
    memoryOnly.set("a", 1)
    expect(() => memoryOnly.flush()).not.toThrow()
    expect(memoryOnly.get("a")?.value).toBe(1)
  })
})

describe("AC-28 page cache across a restart", () => {
  test("a resource after a restart is ready at once with the stored value and revalidates", async () => {
    let calls = 0
    const fetcher = async (id: string) => `${id}:${++calls}`
    const first = createRoot((dispose) => ({ dispose, resource: createCachedResource("page", () => "a", fetcher) }))
    await tick()
    expect(first.resource[0]()).toBe("a:1")
    first.dispose()

    PageCacheTesting.restart()

    const gate = Promise.withResolvers<void>()
    const second = createRoot((dispose) => ({
      dispose,
      resource: createCachedResource(
        "page",
        () => "a",
        async (id: string) => {
          await gate.promise
          return fetcher(id)
        },
      ),
    }))
    expect(second.resource[0].loading).toBe(false)
    expect(second.resource[0]()).toBe("a:1")
    gate.resolve()
    await tick()
    expect(second.resource[0]()).toBe("a:2")
    second.dispose()
  })
})

describe("AC-28 shell queries across a restart", () => {
  test("allowlisted successful queries come back stale after a restart; others don't", async () => {
    const storage = new MemoryStorage()
    const store = () =>
      createDurableStore({ name: "q", maxEntries: 50, maxChars: 100_000, storage: () => storage as Storage })
    const before = new QueryClient(queryClientOptions)
    const firstStore = store()
    const stop = persistQueryClient(before, firstStore)
    const threadsKey = projectThreadsQueryKey("server-1", "C:/brain")
    await before.fetchQuery({ queryKey: threadsKey, queryFn: async () => [{ id: "p1" }] })
    await before.fetchQuery({ queryKey: ["session", "messages", "s1"], queryFn: async () => ["secret turn"] })
    await before.fetchQuery({
      queryKey: ["second-brain", "vault-pages", "server-1", "C:/brain"],
      queryFn: async () => ({ pages: [], moved: 0 }),
    })
    await before
      .fetchQuery({
        queryKey: ["second-brain", "vault-pages", "server-1", "C:/other"],
        queryFn: async () => {
          throw new Error("down")
        },
      })
      .catch(() => undefined)
    firstStore.flush()
    stop()

    const after = new QueryClient(queryClientOptions)
    persistQueryClient(after, store())
    expect(after.getQueryData(threadsKey)).toEqual([{ id: "p1" }])
    expect(after.getQueryState(threadsKey)?.status).toBe("success")
    expect(after.getQueryData(["second-brain", "vault-pages", "server-1", "C:/brain"])).toEqual({ pages: [], moved: 0 })
    expect(after.getQueryData(["session", "messages", "s1"])).toBeUndefined()
    expect(after.getQueryState(["second-brain", "vault-pages", "server-1", "C:/other"])).toBeUndefined()
  })
})

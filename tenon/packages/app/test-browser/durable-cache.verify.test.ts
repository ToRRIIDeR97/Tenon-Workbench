import { expect, test } from "bun:test"
import { QueryClient, QueryObserver } from "@tanstack/solid-query"
import { createDurableStore, DURABLE_CACHE_MAX_AGE_MS, DURABLE_CACHE_VERSION } from "@/utils/durable-cache"
import { PERSISTED_QUERY_ROOTS, persistQueryClient } from "@/utils/query-persist"
import { queryClientOptions } from "@/utils/query-client"
import { homeSessionIndexKey, homeSessionIndexQueryOptions } from "@/context/global-sync/home-session-index"

const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms))

const memory = () => {
  const items = new Map<string, string>()
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
    items,
  }
}

test("AC-28 entries older than 30 days are dropped on load", () => {
  const storage = memory()
  const clock = { now: 1_000_000 }
  const options = {
    name: "t",
    maxEntries: 10,
    maxChars: 10_000,
    storage: () => storage as unknown as Storage,
    now: () => clock.now,
  }
  const first = createDurableStore(options)
  first.set("old", 1)
  clock.now += DURABLE_CACHE_MAX_AGE_MS / 2
  first.set("recent", 2)
  first.flush()
  clock.now += DURABLE_CACHE_MAX_AGE_MS / 2 + 1
  const restarted = createDurableStore(options)
  expect(restarted.get("old")).toBeUndefined()
  expect(restarted.get("recent")?.value).toBe(2)
})

test("AC-28 data written under another format version is discarded", () => {
  const storage = memory()
  storage.setItem("t", JSON.stringify({ v: DURABLE_CACHE_VERSION + 1, entries: [["a", Date.now(), 1]] }))
  const store = createDurableStore({
    name: "t",
    maxEntries: 10,
    maxChars: 10_000,
    storage: () => storage as unknown as Storage,
  })
  expect(store.get("a")).toBeUndefined()
})

test("AC-28 an unavailable storage never throws", () => {
  const store = createDurableStore({ name: "t", maxEntries: 10, maxChars: 10_000, storage: () => undefined })
  store.set("a", 1)
  expect(() => store.flush()).not.toThrow()
  expect(store.get("a")?.value).toBe(1)
})

test("AC-28 the allowlist covers the sidebar, vault pages and Home sessions", () => {
  const roots = PERSISTED_QUERY_ROOTS.map((root) => root.join("/"))
  expect(roots).toContain("second-brain/project-threads")
  expect(roots).toContain("second-brain/vault-pages")
  expect(roots).toContain("home/session-index")
})

test("AC-28 a restored query with staleTime Infinity still refetches once something watches it", async () => {
  const storage = memory()
  const store = () =>
    createDurableStore({ name: "q", maxEntries: 50, maxChars: 200_000, storage: () => storage as unknown as Storage })
  const key = homeSessionIndexKey("server-1")
  const before = new QueryClient(queryClientOptions)
  const firstStore = store()
  persistQueryClient(before, firstStore)
  before.setQueryData(key, {
    sessions: [{ id: "s1", time: { created: 1, updated: 2 } }],
    eventSequence: 7,
    parents: {},
  })
  firstStore.flush()

  const after = new QueryClient(queryClientOptions)
  persistQueryClient(after, store())
  expect(after.getQueryData<{ eventSequence: number }>(key)?.eventSequence).toBe(0)
  let calls = 0
  const observer = new QueryObserver(after, {
    ...homeSessionIndexQueryOptions({ indexKey: key, eventSequence: () => 0, complete: () => undefined }, async () => {
      calls++
      return { data: { data: [], cursor: { next: undefined } } } as never
    }),
  })
  const unsubscribe = observer.subscribe(() => undefined)
  await tick(20)
  expect(calls).toBe(1)
  unsubscribe()
})

test("AC-28 the app restores and persists its QueryClient (source check)", async () => {
  const app = await Bun.file(new URL("../src/app.tsx", import.meta.url)).text()
  expect(app).toContain("persistQueryClient(")
  const cache = await Bun.file(new URL("../src/utils/page-cache.ts", import.meta.url)).text()
  expect(cache).toContain("createDurableStore(")
})

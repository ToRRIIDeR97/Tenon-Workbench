import { dehydrate, hydrate, type Query, type QueryClient, type QueryKey } from "@tanstack/solid-query"
import type { HomeSessionIndex } from "@/context/global-sync/home-session-index"
import { createDurableStore, type DurableStore } from "./durable-cache"

export const QUERY_CACHE_STORAGE = "tenon.query-cache"
export const QUERY_CACHE_LIMIT = 200
export const QUERY_CACHE_MAX_CHARS = 1_500_000
export const HOME_SESSIONS_KEPT = 300

export const PERSISTED_QUERY_ROOTS = [
  ["second-brain", "project-threads"],
  ["second-brain", "vault-pages"],
  ["home", "session-index"],
] as const

const RETAINED_QUERY_ROOTS = [...PERSISTED_QUERY_ROOTS, ["home", "session-events"]]

type DehydratedQuery = ReturnType<typeof dehydrate>["queries"][number]

export const PERSIST_DELAY_MS = 1_000

export function persistQueryClient(
  client: QueryClient,
  store: DurableStore = defaultStore(),
  delay = PERSIST_DELAY_MS,
) {
  for (const queryKey of RETAINED_QUERY_ROOTS) client.setQueryDefaults(queryKey, { gcTime: Number.POSITIVE_INFINITY })
  const restored = restore(client, store)
  const cache = client.getQueryCache()
  const windows = new Map<string, { timer: ReturnType<typeof setTimeout>; dirty: boolean }>()
  const refetchRestored = (query: Query) => {
    if (!restored.has(query.queryHash) || query.isDisabled() || query.getObserversCount() === 0) return
    restored.delete(query.queryHash)
    void query.fetch().catch(() => undefined)
  }
  const save = (hash: string) => {
    const dehydrated = dehydrate(client, {
      shouldDehydrateQuery: (query) => query.queryHash === hash && query.state.status === "success",
    }).queries[0]
    if (dehydrated) store.set(hash, forStorage(dehydrated))
  }
  const close = (hash: string) => {
    const open = windows.get(hash)
    windows.delete(hash)
    if (open?.dirty) write(hash)
  }
  const write = (hash: string) => {
    save(hash)
    windows.set(hash, { timer: setTimeout(() => close(hash), delay), dirty: false })
  }
  const forget = (hash: string) => {
    clearTimeout(windows.get(hash)?.timer)
    windows.delete(hash)
  }
  const flush = () =>
    [...windows].forEach(([hash, open]) => {
      forget(hash)
      if (open.dirty) save(hash)
    })
  const flushWhenHidden = () => {
    if (document.visibilityState === "hidden") flush()
  }
  const unsubscribe = cache.subscribe((event) => {
    if (!persisted(event.query.queryKey)) return
    if (event.type === "observerAdded" || event.type === "observerOptionsUpdated") return refetchRestored(event.query)
    if (event.type === "removed") {
      forget(event.query.queryHash)
      return store.delete(event.query.queryHash)
    }
    if (event.type !== "updated" || event.action.type !== "success") return
    const open = windows.get(event.query.queryHash)
    if (open) open.dirty = true
    else write(event.query.queryHash)
  })
  const page = typeof window === "undefined" ? undefined : window
  page?.addEventListener("pagehide", flush)
  page?.document.addEventListener("visibilitychange", flushWhenHidden)
  return () => {
    unsubscribe()
    page?.removeEventListener("pagehide", flush)
    page?.document.removeEventListener("visibilitychange", flushWhenHidden)
    flush()
  }
}

function restore(client: QueryClient, store: DurableStore) {
  const queries = store
    .entries()
    .map((entry) => entry.value as DehydratedQuery)
    .filter(
      (query) =>
        query && Array.isArray(query.queryKey) && persisted(query.queryKey) && query.state?.status === "success",
    )
  hydrate(client, { mutations: [], queries })
  return new Set(queries.map((query) => query.queryHash))
}

function persisted(key: QueryKey) {
  return PERSISTED_QUERY_ROOTS.some((root) => root.every((part, index) => key[index] === part))
}

function forStorage(query: DehydratedQuery): DehydratedQuery {
  if (query.queryKey[0] !== "home" || query.queryKey[1] !== "session-index") return query
  const index = query.state.data as HomeSessionIndex | undefined
  if (!index) return query
  const kept = new Set(
    [...index.sessions]
      .sort((a, b) => (b.time.updated ?? b.time.created) - (a.time.updated ?? a.time.created))
      .slice(0, HOME_SESSIONS_KEPT)
      .map((session) => session.id),
  )
  const sessions = index.sessions.filter((session) => kept.has(session.id))
  const parents = Object.fromEntries(Object.entries(index.parents ?? {}).filter(([id]) => kept.has(id)))
  return {
    ...query,
    state: { ...query.state, data: { sessions, eventSequence: 0, parents } satisfies HomeSessionIndex },
  }
}

function defaultStore() {
  return createDurableStore({
    name: QUERY_CACHE_STORAGE,
    maxEntries: QUERY_CACHE_LIMIT,
    maxChars: QUERY_CACHE_MAX_CHARS,
  })
}

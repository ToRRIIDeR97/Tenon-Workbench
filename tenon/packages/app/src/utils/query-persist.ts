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

type DehydratedQuery = ReturnType<typeof dehydrate>["queries"][number]

export function persistQueryClient(client: QueryClient, store: DurableStore = defaultStore()) {
  const restored = restore(client, store)
  const cache = client.getQueryCache()
  const refetchRestored = (query: Query) => {
    if (!restored.has(query.queryHash) || query.isDisabled() || query.getObserversCount() === 0) return
    restored.delete(query.queryHash)
    void query.fetch().catch(() => undefined)
  }
  return cache.subscribe((event) => {
    if (!persisted(event.query.queryKey)) return
    if (event.type === "observerAdded" || event.type === "observerOptionsUpdated") return refetchRestored(event.query)
    if (event.type === "removed") return store.delete(event.query.queryHash)
    if (event.type !== "updated" || event.action.type !== "success") return
    const dehydrated = dehydrate(client, {
      shouldDehydrateQuery: (query) => query.queryHash === event.query.queryHash && query.state.status === "success",
    }).queries[0]
    if (dehydrated) store.set(event.query.queryHash, forStorage(dehydrated))
  })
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

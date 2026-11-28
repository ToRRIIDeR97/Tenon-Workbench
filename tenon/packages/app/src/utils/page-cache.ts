import { type Accessor, createResource } from "solid-js"
import { createDurableStore } from "./durable-cache"

export const PAGE_CACHE_LIMIT = 300
export const PAGE_CACHE_STORAGE = "tenon.page-cache"
export const PAGE_CACHE_MAX_CHARS = 1_500_000

const entries = new Map<string, unknown>()
const writes = new Map<string, number>()
const durable = createDurableStore({
  name: PAGE_CACHE_STORAGE,
  maxEntries: PAGE_CACHE_LIMIT,
  maxChars: PAGE_CACHE_MAX_CHARS,
})

function remember(key: string, value: unknown) {
  entries.delete(key)
  entries.set(key, value)
  durable.set(key, value)
  for (const oldest of entries.keys()) {
    if (entries.size <= PAGE_CACHE_LIMIT) break
    entries.delete(oldest)
    writes.delete(oldest)
  }
}

function recall(key: string) {
  if (!entries.has(key)) return restore(key)
  const value = entries.get(key)
  entries.delete(key)
  entries.set(key, value)
  return { value }
}

function restore(key: string) {
  const stored = durable.get(key)
  if (!stored) return undefined
  entries.set(key, stored.value)
  return stored
}

export function clearPageCache() {
  entries.clear()
  writes.clear()
  durable.clear()
}

export const PageCacheTesting = {
  restart() {
    durable.flush()
    entries.clear()
    writes.clear()
    durable.reload()
  },
}

export function createCachedResource<S, T>(
  name: string,
  source: Accessor<S | undefined | null | false>,
  fetcher: (source: S) => Promise<T>,
) {
  const keyOf = (value: S) => `${name}\n${JSON.stringify(value)}`
  const currentKey = () => {
    const value = source()
    return value === undefined || value === null || value === false ? undefined : keyOf(value)
  }
  const load = (key: string, value: S) => {
    const written = writes.get(key) ?? 0
    return fetcher(value).then((fresh) => {
      if ((writes.get(key) ?? 0) === written) remember(key, fresh)
      return (recall(key)?.value as T | undefined) ?? fresh
    })
  }
  const [resource, actions] = createResource<T, S>(source as Accessor<S | false>, (value, info) => {
    const key = keyOf(value)
    const cached = recall(key)
    if (!cached) return load(key, value)
    if (info.refetching) return load(key, value).catch(() => (recall(key) ?? cached).value as T)
    load(key, value).then(
      (fresh) => {
        if (currentKey() === key) actions.mutate(() => fresh)
      },
      () => undefined,
    )
    return cached.value as T
  })
  return [
    resource,
    {
      mutate: (value: T) => {
        const key = currentKey()
        if (key) {
          writes.set(key, (writes.get(key) ?? 0) + 1)
          remember(key, value)
        }
        return actions.mutate(() => value)
      },
      refetch: () => actions.refetch(),
    },
  ] as const
}

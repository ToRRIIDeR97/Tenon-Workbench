import { type Accessor, createResource } from "solid-js"

export const PAGE_CACHE_LIMIT = 300

const entries = new Map<string, unknown>()
const writes = new Map<string, number>()

function remember(key: string, value: unknown) {
  entries.delete(key)
  entries.set(key, value)
  for (const oldest of entries.keys()) {
    if (entries.size <= PAGE_CACHE_LIMIT) break
    entries.delete(oldest)
    writes.delete(oldest)
  }
}

function recall(key: string) {
  if (!entries.has(key)) return undefined
  const value = entries.get(key)
  entries.delete(key)
  entries.set(key, value)
  return { value }
}

export function clearPageCache() {
  entries.clear()
  writes.clear()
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

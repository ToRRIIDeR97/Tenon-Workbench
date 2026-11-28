export const DURABLE_CACHE_VERSION = 1
export const DURABLE_CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000
export const DURABLE_CACHE_WRITE_DELAY_MS = 1_500

type StoredEntry = [key: string, usedAt: number, value: unknown]
type Payload = { v: number; entries: StoredEntry[] }

export type DurableStoreOptions = {
  name: string
  maxEntries: number
  maxChars: number
  delay?: number
  storage?: () => Storage | undefined
  now?: () => number
}

export function createDurableStore(options: DurableStoreOptions) {
  const storage = options.storage ?? defaultStorage
  const now = options.now ?? Date.now
  const delay = options.delay ?? DURABLE_CACHE_WRITE_DELAY_MS
  const entries = new Map<string, { usedAt: number; value: unknown }>()
  const state = { loaded: false, disabled: false, timer: undefined as ReturnType<typeof setTimeout> | undefined }

  const load = () => {
    if (state.loaded) return
    state.loaded = true
    const payload = readPayload(storage, options.name)
    if (!payload) return
    const oldest = now() - DURABLE_CACHE_MAX_AGE_MS
    payload.entries
      .filter((entry) => entry[1] >= oldest)
      .sort((a, b) => a[1] - b[1])
      .slice(-options.maxEntries)
      .forEach(([key, usedAt, value]) => entries.set(key, { usedAt, value }))
  }

  const flush = () => {
    if (state.timer !== undefined) clearTimeout(state.timer)
    state.timer = undefined
    if (state.disabled) return
    const target = safeStorage(storage)
    if (!target) return
    const text = serialize(entries, options.maxChars)
    try {
      target.setItem(options.name, text)
    } catch {
      state.disabled = true
      try {
        target.removeItem(options.name)
      } catch {}
    }
  }

  const schedule = () => {
    if (state.disabled || state.timer !== undefined) return
    state.timer = setTimeout(flush, delay)
  }

  const touch = (key: string, value: unknown) => {
    entries.delete(key)
    entries.set(key, { usedAt: now(), value })
    for (const oldest of entries.keys()) {
      if (entries.size <= options.maxEntries) break
      entries.delete(oldest)
    }
  }

  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("pagehide", () => {
      if (state.timer !== undefined) flush()
    })
  }

  return {
    get(key: string) {
      load()
      const entry = entries.get(key)
      if (!entry) return undefined
      touch(key, entry.value)
      schedule()
      return { value: entry.value }
    },
    set(key: string, value: unknown) {
      load()
      touch(key, value)
      schedule()
    },
    delete(key: string) {
      load()
      if (entries.delete(key)) schedule()
    },
    entries() {
      load()
      return [...entries].map(([key, entry]) => ({ key, value: entry.value }))
    },
    clear() {
      if (state.timer !== undefined) clearTimeout(state.timer)
      state.timer = undefined
      entries.clear()
      state.loaded = true
      try {
        safeStorage(storage)?.removeItem(options.name)
      } catch {}
    },
    flush,
    reload() {
      if (state.timer !== undefined) clearTimeout(state.timer)
      state.timer = undefined
      entries.clear()
      state.loaded = false
      state.disabled = false
    },
  }
}

export type DurableStore = ReturnType<typeof createDurableStore>

function defaultStorage() {
  return typeof localStorage === "undefined" ? undefined : localStorage
}

function safeStorage(storage: () => Storage | undefined) {
  try {
    return storage()
  } catch {
    return undefined
  }
}

function readPayload(storage: () => Storage | undefined, name: string) {
  const target = safeStorage(storage)
  if (!target) return undefined
  const raw = (() => {
    try {
      return target.getItem(name)
    } catch {
      return null
    }
  })()
  if (!raw) return undefined
  const payload = parsePayload(raw)
  if (payload) return payload
  try {
    target.removeItem(name)
  } catch {}
  return undefined
}

function parsePayload(raw: string): Payload | undefined {
  const parsed = (() => {
    try {
      return JSON.parse(raw) as unknown
    } catch {
      return undefined
    }
  })()
  if (!parsed || typeof parsed !== "object") return undefined
  const payload = parsed as Partial<Payload>
  if (payload.v !== DURABLE_CACHE_VERSION || !Array.isArray(payload.entries)) return undefined
  return {
    v: payload.v,
    entries: payload.entries.filter(
      (entry): entry is StoredEntry =>
        Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "number",
    ),
  }
}

function serialize(entries: Map<string, { usedAt: number; value: unknown }>, maxChars: number) {
  const head = `{"v":${DURABLE_CACHE_VERSION},"entries":[`
  const budget = { left: maxChars - head.length - 2 }
  const kept = [...entries]
    .reverse()
    .flatMap(([key, entry]) => {
      const text = encode([key, entry.usedAt, entry.value])
      if (!text || text.length + 1 > budget.left) return []
      budget.left -= text.length + 1
      return [text]
    })
    .reverse()
  return `${head}${kept.join(",")}]}`
}

function encode(entry: StoredEntry) {
  try {
    return JSON.stringify(entry)
  } catch {
    return undefined
  }
}

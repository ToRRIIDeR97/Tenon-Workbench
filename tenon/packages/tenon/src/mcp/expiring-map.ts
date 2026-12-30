export function createExpiringMap<V>(ttl: number, onExpire: (value: V) => void) {
  const entries = new Map<string, { value: V; timer: ReturnType<typeof setTimeout> }>()
  const forget = (key: string) => {
    clearTimeout(entries.get(key)?.timer)
    return entries.delete(key)
  }
  return {
    get: (key: string) => entries.get(key)?.value,
    delete: forget,
    set(key: string, value: V) {
      forget(key)
      const timer = setTimeout(() => {
        entries.delete(key)
        onExpire(value)
      }, ttl)
      timer.unref?.()
      entries.set(key, { value, timer })
    },
    clear() {
      for (const key of [...entries.keys()]) forget(key)
    },
  }
}

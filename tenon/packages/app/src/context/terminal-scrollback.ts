export const SCROLLBACK_LINES = 5_000
export const SCROLLBACK_TOTAL_CHARS = 2 * 1024 * 1024

export function createScrollback(limit = SCROLLBACK_TOTAL_CHARS) {
  const saved = new Map<string, string>()
  let total = 0
  const remove = (id: string) => {
    total -= saved.get(id)?.length ?? 0
    saved.delete(id)
  }
  return {
    get: (id: string) => saved.get(id),
    delete: remove,
    set(id: string, buffer: string) {
      remove(id)
      const line = buffer.length > limit ? buffer.indexOf("\n", buffer.length - limit) : -1
      const kept = buffer.length > limit ? buffer.slice(line === -1 ? -limit : line + 1) : buffer
      saved.set(id, kept)
      total += kept.length
      for (const oldest of saved.keys()) {
        if (total <= limit || oldest === id) return
        remove(oldest)
      }
    },
  }
}

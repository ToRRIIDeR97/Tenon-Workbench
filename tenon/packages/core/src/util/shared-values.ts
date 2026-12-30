export function sharedValues() {
  const fields = new Map<string, Map<unknown, unknown>>()
  return <T>(field: string, value: T): T => {
    if (typeof value !== "string" && (typeof value !== "object" || value === null)) return value
    const seen = fields.get(field) ?? new Map<unknown, unknown>()
    if (seen.size === 0) fields.set(field, seen)
    if (seen.has(value)) return seen.get(value) as T
    const key = typeof value === "string" ? value : JSON.stringify(value)
    const existing = seen.get(key)
    if (existing !== undefined) return existing as T
    seen.set(key, value)
    return value
  }
}

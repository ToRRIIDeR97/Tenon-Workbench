import { Context } from "effect"
import { canonicalDirectory } from "./util/directory"

const holds = new Map<string, Set<{ readonly ref: string; readonly release: () => void }>>()

export class Service extends Context.Service<Service, { readonly hold: () => () => void }>()(
  "@tenon/v2/LocationHold",
) {}

export function held(directory: string) {
  return holds.has(canonicalDirectory(directory))
}

export function add(directory: string, ref: string, close: () => void) {
  const key = canonicalDirectory(directory)
  const entries = holds.get(key) ?? new Set()
  holds.set(key, entries)
  const entry = {
    ref,
    release: () => {
      if (!entries.delete(entry)) return
      if (entries.size === 0) holds.delete(key)
      close()
    },
  }
  entries.add(entry)
  return entry.release
}

export function drop(directory: string, ref: string) {
  for (const entry of [...(holds.get(canonicalDirectory(directory)) ?? [])]) if (entry.ref === ref) entry.release()
}

export * as LocationHold from "./location-hold"

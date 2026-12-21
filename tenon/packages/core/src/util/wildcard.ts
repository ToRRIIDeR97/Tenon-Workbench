export * as Wildcard from "./wildcard"
import { Native } from "../native"

export function match(input: string, pattern: string) {
  return Native.engine().wildcardMatch(input, pattern)
}

export function literal(value: string) {
  return value.replace(/[*?]/g, (char) => `[${char}]`)
}

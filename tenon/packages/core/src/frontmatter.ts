export * as Frontmatter from "./frontmatter"

import matter from "gray-matter"
import { Native } from "./native"

export class RejectedError extends Error {
  constructor(readonly reason: "javascript_disabled" | "too_large" | "too_many_aliases") {
    super(`front matter rejected: ${reason}`)
  }
}

export type Parsed = { data: Record<string, any>; content: string }

export class YAMLException extends Error {
  override name = "YAMLException"
}

export function parse(source: string): Parsed {
  const parsed = Native.engine().frontmatterParse(source)
  if ("failure" in parsed) throw failure(source, parsed.failure, parsed.message)
  return { data: revive(parsed.data) as Record<string, any>, content: source.slice(parsed.content) }
}

function failure(source: string, kind: string, message: string) {
  if (kind === "rejected") return new RejectedError(message as RejectedError["reason"])
  if (kind === "shape") return new TypeError(message)
  if (kind === "range") return new RangeError(message)
  if (kind === "yaml") return new YAMLException(message)
  if (kind === "json") {
    const [start, end] = message.split(":").map(Number)
    try {
      JSON.parse(source.slice(start, end))
    } catch (error) {
      return error
    }
  }
  return new Error(message)
}

type Encoded = string | number | boolean | null | Encoded[]

function revive(text: string): unknown {
  const graph = JSON.parse(text) as Encoded[]
  const nodes = graph.slice(1) as Encoded[][]
  const made = nodes.map((node): unknown => {
    if (node[0] === "a") return []
    if (node[0] === "o") return {}
    if (node[0] === "d") return new Date((node[1] as number | null) ?? NaN)
    return Buffer.from(node.slice(1) as number[])
  })
  const joined = (value: Encoded): string =>
    typeof value === "string"
      ? value
      : (value as Encoded[])
          .slice(1)
          .map((part) => (typeof part === "string" ? part : String(new Date((part as number | null) ?? NaN))))
          .join("")
  const value = (encoded: Encoded): unknown => {
    if (!Array.isArray(encoded)) return encoded
    if (typeof encoded[0] === "number") return made[encoded[0]]
    if (encoded[0] === "n") return Number(encoded[1])
    if (encoded[0] === "s") return joined(encoded)
    return undefined
  }
  nodes.forEach((node, index) => {
    const target = made[index] as Record<string, unknown> & unknown[]
    if (node[0] === "a") for (const item of node.slice(1)) target.push(value(item))
    if (node[0] !== "o") return
    for (let at = 1; at < node.length; at += 2) {
      const key = joined(node[at])
      const item = value(node[at + 1])
      if (key === "__proto__") {
        Object.defineProperty(target, key, { value: item, writable: true, enumerable: true, configurable: true })
      } else {
        target[key] = item
      }
    }
  })
  return value(graph[0])
}

export function stringify(body: string, data: Record<string, unknown>) {
  return matter.stringify({ content: body }, data, { engines: { javascript: disabledJavaScript } })
}

function disabledJavaScript(): never {
  throw new RejectedError("javascript_disabled")
}

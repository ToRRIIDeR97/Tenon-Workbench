import { Effect, Layer, References } from "effect"
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { LayerNode } from "@tenon/core/effect/layer-node"
import { Global } from "@tenon/core/global"
import { Config } from "@/config/config"
import { InstanceRef } from "@/effect/instance-ref"
import { EventV2Bridge } from "@/event-v2-bridge"
import { MCP } from "@/mcp"
import { McpBrowser } from "@/mcp/browser"
import { McpCatalog } from "@/mcp/catalog"
import { McpOAuthCallback } from "@/mcp/oauth-callback"
import { HarnessForwardedMcp } from "@tenon/core/harness/forwarded-mcp"
import { randomFrom } from "../../../core/test/lib/generate-thread-steps"
import { TestConfig } from "../fixture/config"
import { playScript, type Rule, type Script } from "./mcp-server"

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
type Fields = { [key: string]: Json }
type Step = {
  do: string
  server?: string
  name?: string
  args?: Json
  config?: Fields
  abort?: number
  wait?: number
}
export type McpCase = {
  scripts: Record<string, Script>
  config: Record<string, Fields>
  timeout?: number
  signed?: Record<string, Fields>
  browser?: "code" | "error" | "broken"
  steps: Step[]
}

const SETTLE_MS = 120
const FAR = 4102444800
const fake = path.join(import.meta.dir, "../fixture/mcp/scripted-mcp-server.js")
const authFile = path.join(Global.Path.data, "mcp-auth.json")

type Random = ReturnType<typeof tools>

function tools(seed: number) {
  const random = randomFrom(seed)
  const chance = (part: number) => random() < part
  const pick = <T>(items: readonly T[]) => items[Math.floor(random() * items.length)]!
  const count = (most: number) => Math.floor(random() * (most + 1))
  const some = <T>(part: number, value: () => T) => (chance(part) ? value() : undefined)
  return { chance, pick, count, some, random }
}

const tidy = <T = Fields>(value: unknown) => JSON.parse(JSON.stringify(value)) as T

function schemaOf(r: Random, depth = 0): Json {
  if (r.chance(0.03)) return r.chance(0.5)
  const kind = r.pick(["string", "number", "integer", "boolean", "null", "array", "object", "object", "mixed"])
  const inner = () => (depth > 2 ? { type: "string" } : schemaOf(r, depth + 1))
  const schema: Fields = {}
  if (r.chance(0.85))
    schema.type =
      kind === "mixed"
        ? r.pick([
            ["string", "null"],
            ["number", "boolean"],
            ["object", "array"],
          ] as Json[])
        : kind
  if (kind === "string" || r.chance(0.05)) {
    if (r.chance(0.2)) schema.maxLength = r.count(5)
    if (r.chance(0.2)) schema.minLength = r.count(4)
    if (r.chance(0.2)) schema.pattern = r.pick(["^a", "b$", "[0-9]+"])
    if (r.chance(0.3))
      schema.format = r.pick(["date-time", "date", "time", "email", "uri", "uuid", "ipv4", "ipv6", "hostname", "odd"])
  }
  if (kind === "number" || kind === "integer" || r.chance(0.05)) {
    if (r.chance(0.2)) schema.maximum = r.count(5)
    if (r.chance(0.2)) schema.minimum = r.count(5)
    if (r.chance(0.1)) schema.exclusiveMaximum = r.count(5) + 0.5
    if (r.chance(0.1)) schema.exclusiveMinimum = r.count(5)
    if (r.chance(0.2)) schema.multipleOf = r.pick([2, 0.5, 3])
  }
  if (kind === "array" || r.chance(0.05)) {
    if (r.chance(0.2)) schema.maxItems = r.count(3)
    if (r.chance(0.2)) schema.minItems = r.count(3)
    if (r.chance(0.2)) schema.uniqueItems = true
    if (r.chance(0.7)) schema.items = r.chance(0.2) ? [inner(), inner()] : inner()
    if (Array.isArray(schema.items) && r.chance(0.5)) schema.additionalItems = r.chance(0.5) ? false : inner()
    if (r.chance(0.1)) schema.contains = inner()
  }
  if (kind === "object" || r.chance(0.05)) {
    if (r.chance(0.8)) schema.properties = { a: inner(), "b/c": inner(), n: inner() }
    if (r.chance(0.4)) schema.required = r.pick([["a"], ["a", "n"], ["z"], []] as Json[])
    if (r.chance(0.3)) schema.additionalProperties = r.chance(0.6) ? false : inner()
    if (r.chance(0.1)) schema.patternProperties = { "^x": inner() }
    if (r.chance(0.1)) schema.propertyNames = { maxLength: 2 }
    if (r.chance(0.1)) schema.maxProperties = r.count(2)
    if (r.chance(0.1)) schema.minProperties = r.count(3)
    if (r.chance(0.1)) schema.dependencies = { a: r.pick([["n"], ["n", "z"]] as Json[]), n: inner() }
  }
  if (r.chance(0.06)) schema.enum = [1, "a", null, { a: 1 }]
  if (r.chance(0.05)) schema.const = r.pick([1, "a", [1]] as Json[])
  if (depth < 2) {
    if (r.chance(0.06)) schema.anyOf = [inner(), inner()]
    if (r.chance(0.06)) schema.oneOf = [inner(), inner()]
    if (r.chance(0.06)) schema.allOf = [inner(), inner()]
    if (r.chance(0.04)) schema.not = inner()
    if (r.chance(0.04)) Object.assign(schema, { if: inner(), then: inner(), else: inner() })
  }
  if (r.chance(0.04) && schema.type) schema.nullable = true
  if (r.chance(0.04)) schema.$ref = "#/$defs/leaf"
  return schema
}

function valueOf(r: Random, depth = 0): Json {
  const kinds = depth > 2 ? 5 : 8
  switch (Math.floor(r.random() * kinds)) {
    case 0:
      return null
    case 1:
      return r.chance(0.5)
    case 2:
      return r.pick([0, 1, 2, 3, 4.5, -1, 6])
    case 3:
    case 4:
      return r.pick([
        "",
        "a",
        "ab",
        "12345678",
        "2024-02-29",
        "2023-02-29",
        "2024-01-01T10:00:00Z",
        "2024-01-01 10:00:60+01:00",
        "10:00:00Z",
        "a@b.co",
        "https://x.test/a?b#c",
        "x y",
        "00000000-0000-0000-0000-000000000000",
        "10.0.0.1",
        "::1",
        "host.test",
        "é😀",
      ])
    case 5:
      return Array.from({ length: r.count(3) }, () => valueOf(r, depth + 1))
    default:
      return Object.fromEntries(
        ["a", "b/c", "n", "x1", "zz9"].filter(() => r.chance(0.5)).map((name) => [name, valueOf(r, depth + 1)]),
      )
  }
}

function toolOf(r: Random, index: number): Fields {
  const name = `${r.pick(["read", "do.it", "läs", "find thing", "x"])}${index}`
  return tidy({
    name,
    title: r.some(0.2, () => "Title"),
    description: r.some(0.8, () => `Tool ${index}`),
    inputSchema: {
      type: "object",
      properties: r.some(0.8, () => ({
        a: { type: "string" },
        b: r.chance(0.02) ? true : { ...(schemaOf(r, 2) as object) },
      })),
      required: r.some(0.3, () => ["a"]),
      additionalProperties: r.some(0.2, () => true),
      $schema: r.some(0.2, () => "http://json-schema.org/draft-07/schema#"),
    },
    annotations: r.some(0.2, () => ({ readOnlyHint: true, title: "T", other: 1 })),
    execution: r.some(0.1, () => ({ taskSupport: r.pick(["required", "optional", "forbidden"]) })),
    icons: r.some(0.1, () => [{ src: "data:,", theme: "dark", extra: 1 }]),
    _meta: r.some(0.1, () => ({ k: [1] })),
    extra: r.some(0.2, () => "dropped"),
  })
}

function badTool(r: Random): Fields {
  const ok = { type: "object" }
  return r.pick([
    { name: "bad", inputSchema: { type: "string" } },
    { name: "bad" },
    { inputSchema: ok },
    { name: "bad", inputSchema: ok, outputSchema: { type: "string" } },
    { name: "bad", inputSchema: ok, outputSchema: { type: "object", properties: { a: { $ref: "#/$defs/none" } } } },
    { name: "bad", inputSchema: ok, description: null },
    { name: "bad", inputSchema: ok, annotations: { readOnlyHint: "yes" } },
  ] as Fields[])
}

function blockOf(r: Random): Json {
  const notes = r.some(0.2, () => ({
    audience: ["user"],
    priority: r.pick([0.5, 1, 2]),
    lastModified: r.pick(["2024-01-01T00:00:00Z", "2024-01-01T00:00Z", "2024-01-01T00:00:00+02:00", "yesterday"]),
  }))
  return tidy(
    r.pick([
      { type: "text", text: "hello", annotations: notes, extra: 1 },
      { type: "text", text: " " },
      { type: "image", data: r.pick(["aGk=", "aGk", "a", "!!"]), mimeType: "image/png", annotations: notes },
      { type: "audio", data: "aGk=", mimeType: "audio/wav" },
      { type: "resource_link", name: "n", uri: "file:///a", size: 3 },
      { type: "resource", resource: { uri: "file:///a", text: "t", blob: "aGk=" } },
      { type: "resource", resource: { uri: "file:///a", blob: r.pick(["aGk=", "*"]) } },
      ...(r.chance(0.1) ? [{ type: "video" }] : []),
    ]),
  ) as Json
}

function resultOf(r: Random): Fields {
  return tidy({
    _meta: r.some(0.1, () => ({ progressToken: r.pick([1, "a", 1.5] as Json[]) })),
    content: r.some(0.85, () => Array.from({ length: r.count(3) }, () => blockOf(r))),
    structuredContent: r.some(0.3, () => r.pick([{ a: 1 }, {}, { b: [1.5, "é"] }, null] as Json[])),
    isError: r.some(0.3, () => r.chance(0.6)),
    other: r.some(0.2, () => ({ kept: true })),
  })
}

const ok = (result: Json) => `{"jsonrpc":"2.0","id":$ID,"result":${JSON.stringify(result)}}`
const refuse = (code: number, message: string) =>
  `{"jsonrpc":"2.0","id":$ID,"error":${JSON.stringify({ code, message, data: { a: 1 } })}}`
const note = (method: string, params?: Json) => JSON.stringify({ jsonrpc: "2.0", method, params })
const event = (data: string, name?: string) => `${name ? `event: ${name}\n` : ""}data: ${data}\n\n`

type Way = "json" | "events" | "stdio" | "older"

function replier(r: Random, way: Way) {
  return (on: string, messages: string[], extra: Partial<Rule> = {}): Rule => {
    if (way === "stdio") return { on, lines: messages, ...extra }
    if (way === "older")
      return {
        on,
        status: 202,
        push: messages.map((message) =>
          event(
            message,
            r.some(0.3, () => "message"),
          ),
        ),
        ...extra,
      }
    if (way === "events" || messages.length > 1)
      return {
        on,
        headers: { "content-type": r.pick(["text/event-stream", "text/event-stream; charset=utf-8"]) },
        body: messages.map((message) => event(message)).join(""),
        ...extra,
      }
    return {
      on,
      headers: { "content-type": r.pick(["application/json", "application/json;charset=utf-8", "Application/JSON"]) },
      body: messages[0],
      ...extra,
    }
  }
}

function initializing(r: Random, abilities: Fields): Json {
  return tidy({
    protocolVersion: r.pick(["2025-11-25", "2025-06-18", "2024-11-05", "2025-03-26"]),
    capabilities: abilities,
    serverInfo: { name: "s", version: "1", extra: 1 },
    instructions: r.some(0.4, () => r.pick([" Use me well. ", "", "  "])),
  }) as Json
}

const accepted = (on: string): Rule => ({ on, status: 202 })

function serverOf(r: Random, way: Way, steps: Step[], server: string): Rule[] {
  const reply = replier(r, way)
  const rules: Rule[] = []
  const has = { tools: r.chance(0.92), prompts: r.chance(0.5), resources: r.chance(0.5) }
  const abilities: Fields = { extra: 1 }
  if (has.tools) abilities.tools = r.chance(0.5) ? { listChanged: true } : {}
  if (has.prompts) abilities.prompts = {}
  if (has.resources) abilities.resources = { subscribe: false }
  if (r.chance(0.2)) abilities.logging = {}
  const opening = r.random()
  const greeting = [ok(initializing(r, abilities))]
  if (opening < 0.03) rules.push(reply("rpc:initialize", [refuse(-32603, "no OAuth here")]))
  else if (opening < 0.05) rules.push(reply("rpc:initialize", [ok({ protocolVersion: "2025-11-25" })]))
  else if (opening < 0.07)
    rules.push(reply("rpc:initialize", [ok({ ...(initializing(r, {}) as Fields), protocolVersion: "1999-01-01" })]))
  else {
    if (r.chance(0.1)) greeting.unshift("not json", note("notifications/message", { level: "info", data: 1 }))
    const session = way !== "stdio" && way !== "older" && r.chance(0.6)
    const rule = reply("rpc:initialize", way === "json" ? greeting.slice(-1) : greeting)
    if (session) rule.headers = { ...rule.headers, "mcp-session-id": "one" }
    rules.push(rule)
  }
  if (way !== "stdio") {
    rules.push(
      accepted("rpc:notifications/initialized"),
      accepted("rpc:notifications/cancelled"),
      accepted("rpc:reply"),
    )
    if (way !== "older") {
      const stream = r.random()
      if (stream < 0.6)
        rules.push({
          on: "GET /mcp",
          headers: { "content-type": "text/event-stream" },
          body: "retry: 20\n\n",
          hold: true,
        })
      else if (stream < 0.7) {
        steps.unshift({ do: "wait" })
        rules.push(
          {
            on: "GET /mcp",
            times: 1,
            headers: { "content-type": "text/event-stream" },
            body: "retry: 20\nid: 7\ndata:\n\n",
          },
          { on: "GET /mcp", times: 1, status: 500 },
          { on: "GET /mcp", headers: { "content-type": "text/event-stream" }, hold: true },
        )
      } else rules.push({ on: "GET /mcp", status: 405 })
    }
  }
  const definitions = Array.from({ length: r.count(4) }, (_, index) => toolOf(r, index))
  if (r.chance(0.12)) definitions.push(badTool(r))
  if (has.tools) {
    if (r.chance(0.2)) {
      const next = r.chance(0.8) ? {} : { nextCursor: "two" }
      rules.push(
        reply("rpc:tools/list", [ok({ tools: definitions.slice(0, 1), nextCursor: "two" })], { times: 1 }),
        reply("rpc:tools/list", [ok(tidy({ tools: definitions.slice(1), ...next }))], { times: 1 }),
      )
    } else rules.push(reply("rpc:tools/list", [ok({ tools: definitions })], { times: 1 }))
    const later = r.random()
    if (later < 0.8)
      rules.push(
        reply("rpc:tools/list", [
          ok({ tools: [{ name: "later", inputSchema: { type: "object" }, description: "New" }] }),
        ]),
      )
    else rules.push(reply("rpc:tools/list", [refuse(-32000, r.pick(["broken", "can't resolve reference #/x"]))]))
  }
  for (const definition of definitions) {
    if (typeof definition.name !== "string" || r.chance(0.3)) continue
    const kind = r.random()
    const key = McpCatalog.toolName(server, definition.name)
    const args = r.pick([{ a: "x" }, {}, null, { b: [1, { c: null }] }] as Json[])
    const progress = note("notifications/progress", { progressToken: 2, progress: 1 })
    if (kind < 0.1) rules.push(reply("rpc:tools/call", [refuse(-32602, "Bad input")], { times: 1 }))
    else if (kind < 0.16 && way !== "older") {
      rules.push(reply("rpc:tools/call", [ok(resultOf(r))], { times: 1, delay: 700 }))
      steps.push({ do: "call", name: key, args, abort: 100 })
      continue
    } else if (kind < 0.24 && way === "json") {
      rules.push(
        r.pick<Rule>([
          { on: "rpc:tools/call", times: 1, status: 500, body: "broken" },
          { on: "rpc:tools/call", times: 1, headers: { "content-type": "text/html" }, body: "<p>" },
          { on: "rpc:tools/call", times: 1, headers: { "content-type": "application/json" }, body: "{oops" },
          { on: "rpc:tools/call", times: 1, status: 302, headers: { location: "https://else.test/x?y=1" } },
          { on: "rpc:tools/call", times: 1, status: 307, headers: { location: "$BASE/moved" } },
        ]),
      )
      rules.push({ on: "POST /moved", headers: { "content-type": "application/json" }, body: ok(resultOf(r)) })
    } else if (kind < 0.3) rules.push(reply("rpc:tools/call", [progress, ok(resultOf(r))], { times: 1 }))
    else rules.push(reply("rpc:tools/call", [ok(resultOf(r))], { times: 1 }))
    steps.push({ do: "call", name: key, args })
  }
  if (has.prompts) {
    const prompts = [
      { name: "ask me", description: "d", arguments: [{ name: "x", required: true, more: 1 }], extra: 2 },
      { name: "other" },
      ...(r.chance(0.1) ? [{ title: "nameless" }] : []),
    ]
    rules.push(reply("rpc:prompts/list", [ok(tidy({ prompts }))]))
    const content = blockOf(r)
    rules.push(reply("rpc:prompts/get", [ok({ messages: [{ role: "user", content }], description: "d" })]))
    steps.push({ do: "prompts" }, { do: "prompt", server, name: "ask me", args: r.pick([{ x: "1" }, undefined]) })
  }
  const pushes = r.random()
  if (has.prompts && pushes < 0.6) {
    const messages = [
      r.pick([
        note("notifications/tools/list_changed"),
        note("notifications/tools/list_changed"),
        note("notifications/message", { level: "warning", logger: "l", data: { a: 1 } }),
        `{"jsonrpc":"2.0","id":"q","method":"roots/list"}`,
        `{"jsonrpc":"2.0","id":5,"method":"ping"}`,
        `{"jsonrpc":"2.0","id":5,"method":"sampling/createMessage","params":{}}`,
        `{"jsonrpc":"2.0","id":5,"method":"ping","extra":1}`,
      ]),
    ]
    const rule = rules.find((rule) => rule.on === "rpc:prompts/get")!
    if (way === "stdio") rule.lines = [...messages, ...rule.lines!]
    else rule.push = [...messages.map((message) => event(message)), ...(rule.push ?? [])]
    steps.push({ do: "wait" }, { do: "tools" })
  }
  if (way === "stdio" && has.prompts && r.chance(0.15)) {
    rules.find((rule) => rule.on === "rpc:prompts/get")!.exit = true
    steps.push({ do: "wait" }, { do: "status" }, { do: "tools" })
  }
  if (has.resources) {
    const resources = [{ name: "r", uri: "file:///r?a:b", mimeType: "text/plain", size: 3, extra: 1 }]
    rules.push(
      r.chance(0.9)
        ? reply("rpc:resources/list", [ok({ resources })])
        : reply("rpc:resources/list", [refuse(-32601, "Method not found")]),
      reply("rpc:resources/templates/list", [ok({ resourceTemplates: [{ name: "t", uriTemplate: "file:///{x}" }] })]),
      reply("rpc:resources/read", [
        ok({ contents: [r.pick<Json>([{ uri: "u", text: "t", x: 1 }, { uri: "u", blob: "aGk=" }, { uri: "u" }])] }),
      ]),
    )
    steps.push({ do: "resources" }, { do: "resources", server }, { do: "templates" }, { do: "read", server, name: "u" })
  }
  return rules
}

function lost(r: Random, rules: Rule[]) {
  const at = rules.findIndex((rule) => rule.on === "rpc:tools/call" || rule.on === "rpc:prompts/list")
  const first = rules.find((rule) => rule.on === "rpc:initialize")
  if (at < 0 || !first?.headers?.["mcp-session-id"]) return
  const next = { ...first, headers: { ...first.headers, "mcp-session-id": "two" } }
  first.times = 1
  rules.splice(rules.indexOf(first) + 1, 0, r.chance(0.85) ? next : { on: "rpc:initialize", status: 500, body: "gone" })
  rules.splice(at, 0, { on: rules[at + 1]!.on, times: 1, status: 404, body: "no session" })
}

function talk(seed: number): McpCase {
  const r = tools(seed)
  const scripts: Record<string, Script> = {}
  const config: Record<string, Fields> = {}
  const steps: Step[] = [{ do: "status" }, { do: "tools" }, { do: "instructions" }]
  const servers = 1 + r.count(2)
  for (let index = 0; index < servers; index++) {
    const name = r.pick([`s${index}`, `my server${index}`, `a:b%${index}`])
    const way = r.pick(["json", "json", "events", "stdio", "stdio", "older"] as const)
    const rules = serverOf(r, way, steps, name)
    if (way !== "stdio" && way !== "older" && r.chance(0.2)) lost(r, rules)
    if (way === "older") {
      const place = r.pick(["/post?s=1", "$BASE/post", "/post", ...(r.chance(0.2) ? ["https://else.test/x"] : [])])
      rules.unshift(
        {
          on: "GET /mcp",
          headers: { "content-type": "text/event-stream" },
          body: `event: endpoint\ndata: ${place}\n\n`,
          hold: true,
        },
        { on: "POST /mcp", status: r.pick([404, 405]), body: "no" },
      )
      for (const rule of rules) if (rule.on.startsWith("rpc:")) rule.needs = undefined
      const posting = rules.filter((rule) => rule.on.startsWith("rpc:"))
      rules.splice(0, rules.length, ...rules.filter((rule) => !posting.includes(rule)), ...posting)
      rules.splice(1, 0, { ...rules[1]!, on: "rpc:initialize", times: 1 })
      rules.splice(2, 1)
    }
    scripts[name] = { stdio: way === "stdio", rules }
    config[name] = tidy(
      way === "stdio"
        ? {
            type: "local",
            command: ["$ROOT/fake", `$ROOT/${index}.json`, "one", "a b"],
            environment: r.some(0.5, () => ({ GIVEN: "yes" })),
            cwd: r.some(0.4, () => r.pick(["inner", "$ROOT/work/inner"])),
          }
        : {
            type: "remote",
            url: `$${index}/mcp${r.pick(["", "", "?key=1#x"])}`,
            headers: r.some(0.4, () => ({ "X-One": "1", ...(r.chance(0.3) ? { Authorization: "Basic abc" } : {}) })),
            oauth: r.some(0.4, () => r.pick([false, {}, { clientId: "cid" }])),
          },
    ) as Fields
    if (r.chance(0.1)) config[name].enabled = false
    config[name].timeout = r.pick([2000, 2500])
    if (r.chance(0.2))
      steps.push(
        { do: "disconnect", server: name },
        { do: "status" },
        { do: "connect", server: name },
        { do: "status" },
      )
  }
  if (r.chance(0.1))
    config.broken = { type: "local", command: [r.pick(["no-such-program", "/no/such", "$ROOT/0.json"])] }
  if (r.chance(0.1)) config.odd = { type: "remote", url: r.pick(["nope", "http://127.0.0.1:1/x"]) }
  if (r.chance(0.1)) config.untyped = { enabled: true }
  if (r.chance(0.2)) steps.push({ do: "connect", server: "missing" }, { do: "prompt", server: "missing", name: "x" })
  if (r.chance(0.2)) {
    const name = Object.keys(scripts)[0]!
    steps.push({ do: "add", server: "added", config: config[name]! }, { do: "tools" }, { do: "status" })
  }
  steps.push({ do: "names" }, { do: "status" })
  return { scripts, config, timeout: r.some(0.2, () => 4000), steps }
}

function checks(seed: number): McpCase {
  const r = tools(seed)
  const definitions: Fields[] = []
  const rules: Rule[] = []
  const steps: Step[] = []
  const reply = replier(r, "stdio")
  for (let index = 0; index < 12; index++) {
    const schema = schemaOf(r)
    const outputSchema: Fields = {
      ...(typeof schema === "object" ? (schema as Fields) : {}),
      type: "object",
      $defs: { leaf: { minProperties: 1, type: ["object", "string", "number"] } },
    }
    if (outputSchema.properties === undefined) outputSchema.properties = { a: schemaOf(r, 1), n: schemaOf(r, 1) }
    for (const [name, value] of Object.entries(outputSchema.properties as Fields))
      if (typeof value !== "object") (outputSchema.properties as Fields)[name] = {}
    definitions.push({ name: `t${index}`, inputSchema: { type: "object" }, outputSchema })
    for (let turn = 0; turn < 5; turn++) {
      const value = valueOf(r)
      const structuredContent =
        value && typeof value === "object" && !Array.isArray(value) ? value : { a: value, n: valueOf(r), "b/c": 1 }
      rules.push(reply("rpc:tools/call", [ok({ structuredContent })], { times: 1 }))
      steps.push({ do: "call", name: `s_t${index}`, args: {} })
    }
    rules.push(reply("rpc:tools/call", [ok({ content: [] })], { times: 1 }))
    steps.push({ do: "call", name: `s_t${index}`, args: {} })
  }
  rules.push(
    reply("rpc:initialize", [
      ok({ protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "s", version: "1" } }),
    ]),
    reply("rpc:tools/list", [ok({ tools: definitions })]),
  )
  return {
    scripts: { s: { stdio: true, rules } },
    config: { s: { type: "local", command: ["$ROOT/fake", "$ROOT/0.json"] } },
    steps,
  }
}

function signing(seed: number): McpCase {
  const r = tools(seed)
  const json = { "content-type": "application/json" }
  const page = (on: string, value: Json, extra: Partial<Rule> = {}): Rule => ({
    on,
    headers: json,
    body: JSON.stringify(value),
    ...extra,
  })
  const rules: Rule[] = []
  const issuer = r.pick(["$BASE", "$BASE/", "$BASE/tenant", "$BASE/tenant/"])
  const issuerPath = issuer.replace("$BASE", "").replace(/\/$/, "")
  const open = r.chance(0.15)
  const resourcePlace = r.pick(["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource"])
  const named = r.chance(0.3)
  const scopes = r.some(0.5, () => ["read", "write"])
  const resource = tidy({
    resource: r.pick(["$BASE/mcp", "$BASE/mcp", "$BASE/", "$BASE", ...(r.chance(0.2) ? ["$BASE/other"] : [])]),
    authorization_servers: r.some(0.95, () => (r.chance(0.95) ? [issuer] : [])),
    scopes_supported: scopes,
  }) as Fields
  if (r.chance(0.9)) rules.push(page(`GET ${named ? "/named" : resourcePlace}`, resource))
  if (r.chance(0.05)) rules.unshift({ on: "GET /.well-known/oauth-protected-resource/mcp", status: 500 })
  const canRegister = r.chance(0.75)
  const server = tidy({
    issuer,
    authorization_endpoint: "$BASE/authorize?x=1",
    token_endpoint: "$BASE/token",
    registration_endpoint: canRegister ? "$BASE/register" : undefined,
    scopes_supported: r.some(0.4, () => ["read", "offline_access"]),
    response_types_supported: r.chance(0.95) ? ["code"] : ["token"],
    token_endpoint_auth_methods_supported: r.some(0.6, () =>
      r.pick([["none"], ["client_secret_basic"], ["client_secret_post"], ["none", "client_secret_basic"], ["other"]]),
    ),
    code_challenge_methods_supported: r.some(0.7, () => (r.chance(0.95) ? ["S256"] : ["plain"])),
  }) as Fields
  const openid = {
    ...server,
    jwks_uri: "$BASE/keys",
    subject_types_supported: [],
    id_token_signing_alg_values_supported: [],
  }
  const placed = r.random()
  if (placed < 0.6) rules.push(page(`GET /.well-known/oauth-authorization-server${issuerPath}`, server))
  else if (placed < 0.75) rules.push(page(`GET /.well-known/openid-configuration${issuerPath}`, openid))
  else if (placed < 0.85 && issuerPath) rules.push(page(`GET ${issuerPath}/.well-known/openid-configuration`, openid))
  else if (placed < 0.9)
    rules.push({ on: `GET /.well-known/oauth-authorization-server${issuerPath}`, status: r.pick([500, 403]) })
  else if (placed < 0.93) rules.push(page(`GET /.well-known/oauth-authorization-server${issuerPath}`, { issuer }))
  const secret = r.chance(0.3)
  rules.push(
    r.chance(0.88)
      ? page(
          "POST /register",
          tidy({
            redirect_uris: ["http://127.0.0.1/x"],
            client_id: "made",
            client_secret: secret ? "hush" : undefined,
            client_secret_expires_at: r.some(0.3, () => r.pick([0, 1, FAR])),
            token_endpoint_auth_method: r.some(0.4, () => r.pick(["none", "client_secret_post", "odd"])),
            logo_uri: r.some(0.2, () => ""),
          }) as Json,
          { status: 201 },
        )
      : r.pick<Rule>([
          page("POST /register", { error: "invalid_client_metadata", error_description: "no OAuth" }, { status: 400 }),
          { on: "POST /register", status: 404, body: "<html>" },
          page("POST /register", { client_id: "x" }),
        ]),
  )
  const granted = tidy({
    access_token: "good",
    token_type: "Bearer",
    expires_in: r.some(0.7, () => r.pick([3600, "3600", 0])),
    refresh_token: r.some(0.5, () => "again"),
    scope: r.some(0.3, () => "read"),
  }) as Json
  const failing = r.random()
  if (failing < 0.25)
    rules.push(
      r.pick<Rule>([
        page("POST /token", { error: "invalid_grant", error_description: "spent" }, { status: 400, times: 1 }),
        page("POST /token", { error: "invalid_client" }, { status: 401, times: 1 }),
        page("POST /token", { error: "server_error", error_description: "later" }, { status: 500, times: 1 }),
        page("POST /token", { error: "strange", error_description: "what" }, { status: 400, times: 1 }),
        page("POST /token", { error: "invalid_scope", error_description: "bad scope" }, { status: 400 }),
        { on: "POST /token", status: 502, body: "down" },
        page("POST /token", { token_type: "Bearer" }),
      ]),
    )
  rules.push(page("POST /token", granted))
  const steps: Step[] = [{ do: "status" }, { do: "signed", server: "s" }]
  const reply = replier(r, "json")
  const challenge = [
    ...(named ? [`resource_metadata="$BASE/named"`] : []),
    ...(r.chance(0.3) ? [`scope="${r.pick(["read", "admin offline_access"])}"`] : []),
    `error="invalid_token"`,
  ]
  if (!open) {
    const refused: Partial<Rule> = {
      status: 401,
      body: "who are you",
      headers: r.chance(0.9) || named ? { "www-authenticate": `Bearer ${challenge.join(", ")}` } : {},
    }
    for (const needs of ["", "Bearer old", ...(r.chance(0.05) ? ["Bearer good"] : [])]) {
      rules.unshift({ on: "POST /mcp", needs, ...refused })
      if (needs !== "Bearer good") rules.unshift({ on: "GET /mcp", needs, ...refused })
    }
  }
  if (r.chance(0.15))
    rules.push({
      on: "rpc:tools/list",
      times: r.pick([1, 5]),
      status: 403,
      headers: { "www-authenticate": `Bearer error="insufficient_scope", scope="more"` },
      body: "more",
    })
  rules.push(
    reply("rpc:initialize", [ok(initializing(r, { tools: {} }))]),
    accepted("rpc:notifications/initialized"),
    { on: "GET /mcp", status: 405 },
    reply("rpc:tools/list", [ok({ tools: [{ name: "t", inputSchema: { type: "object" } }] })]),
  )
  const oauth = tidy({
    clientId: r.some(0.3, () => "cid"),
    clientSecret: r.some(0.3, () => "shh"),
    scope: r.some(0.3, () => "mine"),
    callbackPort: r.some(0.2, () => 19877),
    redirectUri: r.some(0.2, () => "http://127.0.0.1:19878/back"),
  }) as Fields
  const config = tidy({
    type: "remote",
    url: "$0/mcp",
    timeout: 2000,
    headers: r.some(0.2, () => ({ "X-One": "1" })),
    oauth: r.chance(0.05) ? false : r.some(0.6, () => oauth),
  }) as Fields
  const stored = r.some(
    0.5,
    () =>
      tidy({
        tokens: r.some(0.9, () => ({
          accessToken: r.pick(["good", "old"]),
          refreshToken: r.some(0.6, () => "again"),
          expiresAt: r.some(0.6, () => r.pick([1, FAR])),
          issuer: r.some(0.6, () => r.pick([issuer, "https://else.test"])),
        })),
        clientInfo: r.some(0.8, () => ({
          clientId: r.pick(["made", "cid"]),
          clientSecret: r.some(0.3, () => "hush"),
          clientSecretExpiresAt: r.some(0.2, () => r.pick([1, FAR])),
          issuer: r.some(0.6, () => r.pick([issuer, "https://else.test"])),
        })),
        serverUrl: r.pick(["$0/mcp", "$0/mcp", "$0/mcp", "https://else.test/mcp"]),
      }) as Fields,
  )
  if (r.chance(0.2)) steps.push({ do: "header", server: "s" })
  if (r.chance(0.8)) {
    if (r.chance(0.3)) steps.push({ do: "begin", server: "s" }, { do: "finish", server: "s", name: "the code" })
    else steps.push({ do: "signin", server: "s" })
  } else if (r.chance(0.5)) steps.push({ do: "finish", server: "s", name: "the code" })
  steps.push({ do: "status" }, { do: "signed", server: "s" }, { do: "tools" })
  if (r.chance(0.3)) steps.push({ do: "header", server: "s" })
  if (r.chance(0.2)) steps.push({ do: "forget", server: "s" }, { do: "signed", server: "s" })
  return {
    scripts: { s: { rules } },
    config: { s: config },
    signed: stored && { s: stored, other: { tokens: { accessToken: "kept" } } },
    browser: r.pick(["code", "code", "code", "error", "broken"]),
    steps,
  }
}

const INVALID = "$INVALID"

function messageOf(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  const prefix = "OAuth completion failed: "
  if (text.startsWith(prefix)) return prefix + messageOf(text.slice(prefix.length))
  if (/^\[\s*\{/.test(text) || /^(JSON Parse error|Unexpected (end|token|identifier)|Failed to parse JSON)/.test(text))
    return INVALID
  return text.replace(
    /Invalid OAuth error response: [\s\S]*?\. Raw body: /,
    `Invalid OAuth error response: ${INVALID}. Raw body: `,
  )
}

function cleaned(value: unknown, places: [string, string][]): unknown {
  let text = JSON.stringify(value)
  for (const [place, name] of places)
    text = text.replaceAll(encodeURIComponent(place), encodeURIComponent(name)).replaceAll(place, name)
  return JSON.parse(
    text
      .replace(/(code_verifier=)[^&"]+/g, "$1VERIFIER")
      .replace(/(code_challenge=)[A-Za-z0-9\-_]{43}/g, "$1CHALLENGE")
      .replace(/("codeVerifier":")[^"]{43}"/g, '$1VERIFIER"')
      .replace(/\b[0-9a-f]{64}\b/g, "STATE"),
  )
}

const soon = (entries: Record<string, Fields>) => {
  for (const entry of Object.values(entries)) {
    const tokens = entry.tokens as Fields | undefined
    const left = Number(tokens?.expiresAt) - Date.now() / 1000
    if (tokens && left > 0 && left < 1e6) tokens.expiresAt = `in ${Math.round(left / 100) * 100}`
  }
  return entries
}

export async function runMcpCase(input: McpCase, root: string) {
  const work = path.join(root, "work")
  await fs.mkdir(path.join(work, "inner"), { recursive: true })
  await fs.symlink(fake, path.join(root, "fake"))
  const scripts = Object.values(input.scripts)
  const played = scripts.map((script) => (script.stdio ? undefined : playScript(script)))
  for (const [index, script] of scripts.entries())
    if (script.stdio) await fs.writeFile(path.join(root, `${index}.json`), JSON.stringify(script))
  const fill = <T>(value: T): T => {
    let text = JSON.stringify(value).replaceAll("$ROOT", root)
    for (const [index, server] of played.entries())
      if (server) text = text.replaceAll(`$${index}`, server.base).replaceAll("$BASE", server.base)
    return JSON.parse(text) as T
  }
  await fs.rm(authFile, { force: true })
  await fs.mkdir(path.dirname(authFile), { recursive: true })
  if (input.signed) await fs.writeFile(authFile, JSON.stringify(fill(input.signed)))
  const config = fill(input.config)
  const events: unknown[] = []
  const visits: unknown[] = []
  const visit = async (address: string) => {
    const url = new URL(address)
    const back = new URL(url.searchParams.get("redirect_uri")!)
    back.searchParams.set("state", url.searchParams.get("state")!)
    if (input.browser === "error") back.searchParams.set("error", "denied")
    else back.searchParams.set("code", "the code")
    const answer = await fetch(back)
    const page = await answer.text()
    visits.push([address, answer.status, createHash("sha256").update(page).digest("hex").slice(0, 12)])
  }
  const layer = LayerNode.compile(MCP.node, [
    [
      McpBrowser.node,
      Layer.succeed(McpBrowser.Service, {
        open: (url: string) =>
          Effect.gen(function* () {
            setTimeout(() => void visit(url), 20)
            if (input.browser === "broken") return yield* Effect.fail(new Error("no browser"))
          }),
      }),
    ],
    [
      Config.node,
      TestConfig.layer({
        get: () => Effect.succeed({ mcp: config, experimental: { mcp_timeout: input.timeout } } as never),
        getGlobal: () => Effect.succeed({ mcp: config } as never),
      }),
    ],
    [
      EventV2Bridge.node,
      Layer.mock(EventV2Bridge.Service, {
        publish: ((definition: { type: string }, data: unknown) =>
          Effect.sync(() => void events.push([definition.type, data]))) as never,
      }),
    ],
  ] as never) as unknown as Layer.Layer<MCP.Service>
  const run = Effect.fnUntraced(function* (step: Step) {
    const mcp = yield* MCP.Service
    const server = step.server ?? ""
    switch (step.do) {
      case "status":
        return Object.entries(yield* mcp.status()).map(([name, status]) => [
          name,
          status.status === "failed" ? { ...status, error: messageOf(new Error(status.error)) } : status,
        ])
      case "tools":
        return Object.entries(yield* mcp.tools())
          .map(([key, tool]) => {
            const made = McpCatalog.convertTool(tool.def, tool.client, tool.timeout)
            const schema = (made.inputSchema as unknown as { jsonSchema: Json }).jsonSchema
            return [key, tool.server, tool.def, made.description, schema, tool.timeout ?? null, MCP.permission(tool)]
          })
          .toSorted(([a], [b]) => (String(a) < String(b) ? -1 : 1))
      case "instructions":
        return yield* mcp.instructions()
      case "names":
        return Object.keys(yield* mcp.clients()).toSorted()
      case "prompts":
        return Object.entries(yield* mcp.prompts()).toSorted(([a], [b]) => (a < b ? -1 : 1))
      case "resources":
        return Object.entries(yield* mcp.resources(step.server)).toSorted(([a], [b]) => (a < b ? -1 : 1))
      case "templates":
        return Object.entries(yield* mcp.resourceTemplates(step.server)).toSorted(([a], [b]) => (a < b ? -1 : 1))
      case "prompt":
        return (yield* mcp.getPrompt(server, step.name!, step.args as never)) ?? null
      case "read":
        return (yield* mcp.readResource(server, step.name!)) ?? null
      case "call": {
        const tool = (yield* mcp.tools())[step.name!]
        if (!tool) return "no tool"
        const stop = new AbortController()
        const signal = stop.signal
        if (step.abort) setTimeout(() => stop.abort(), step.abort)
        const execute = McpCatalog.convertTool(tool.def, tool.client, tool.timeout).execute!
        return yield* Effect.promise(() =>
          Promise.resolve(execute(step.args, { abortSignal: signal, toolCallId: "c", messages: [] } as never)).catch(
            (error) => (step.abort ? "stopped" : { error: messageOf(error) }),
          ),
        )
      }
      case "wait":
        return yield* Effect.sleep(SETTLE_MS).pipe(Effect.as(null))
      case "add":
        return yield* mcp.add(server, fill(step.config) as never).pipe(Effect.as(null))
      case "connect":
        return yield* mcp.connect(server).pipe(Effect.as(null))
      case "disconnect":
        return yield* mcp.disconnect(server).pipe(Effect.as(null))
      case "begin": {
        const start = yield* mcp.startAuth(server)
        return start.authorizationUrl
      }
      case "signin": {
        const status = yield* mcp.authenticate(server)
        return "error" in status ? { ...status, error: messageOf(new Error(status.error)) } : status
      }
      case "finish": {
        const status = yield* mcp.finishAuth(server, step.name!)
        return "error" in status ? { ...status, error: messageOf(new Error(status.error)) } : status
      }
      case "signed":
        return [yield* mcp.supportsOAuth(server), yield* mcp.hasStoredTokens(server), yield* mcp.getAuthStatus(server)]
      case "header": {
        const url = String(config[server]!.url)
        const [entry] = yield* HarnessForwardedMcp.withSignIn([[server, { type: "remote", url } as never]])
        return (entry![1] as { headers?: Json }).headers ?? null
      }
      case "forget":
        return yield* mcp.removeAuth(server).pipe(Effect.as(null))
    }
    throw new Error(step.do)
  })
  const results = await Effect.runPromise(
    Effect.gen(function* () {
      const results: unknown[] = []
      for (const step of input.steps) {
        const result = yield* run(step).pipe(
          Effect.catchCause((cause) => {
            const error = cause.reasons.map((reason) =>
              "error" in reason ? reason.error : "defect" in reason ? reason.defect : reason,
            )[0]
            const missing = (error as { _tag?: string })._tag === "MCP.NotFoundError"
            return Effect.succeed({ thrown: missing ? "missing" : messageOf(error) })
          }),
        )
        results.push(result)
      }
      yield* Effect.sleep(SETTLE_MS)
      return tidy<unknown[]>(results)
    }).pipe(
      Effect.scoped,
      Effect.provide(layer),
      Effect.provideService(References.MinimumLogLevel, "None"),
      Effect.provideService(InstanceRef, { directory: work, worktree: work, project: { id: "global" } as never }),
    ) as Effect.Effect<unknown[]>,
  )
  await McpOAuthCallback.stop()
  const isStream = (request: unknown) => {
    const { on, headers } = request as { on: string; headers: Record<string, string> }
    return on.startsWith("GET /mcp") && headers["mcp-protocol-version"] !== undefined
  }
  const requests = await Promise.all(
    played.map(async (server, index) => {
      if (server) {
        await server.stop()
        return input.browser ? server.requests.filter((request) => !isStream(request)) : server.requests
      }
      const text = await fs.readFile(path.join(root, `log-${index}.json`), "utf8").catch(() => "")
      return text
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    }),
  )
  const stored = soon(JSON.parse(await fs.readFile(authFile, "utf8").catch(() => "{}")))
  const places = played.flatMap((server, index) => (server ? [[server.base, `$${index}`] as [string, string]] : []))
  const named: [string, string][] = [...places, [root, "$ROOT"]]
  const sorted = (list: unknown[]) => (cleaned(list, named) as unknown[]).toSorted(byText)
  const found = { results: cleaned(results, named), visits: cleaned(visits, named), stored: cleaned(stored, named) }
  return { ...input, found: { ...found, events: sorted(events), requests: requests.map(sorted) } }
}

const byText = (a: unknown, b: unknown) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)

export async function mcpCases(
  seed: number,
  counts: { talks: number; checks: number; signings: number },
  write: (line: string) => void,
) {
  const kinds = [
    [counts.talks, talk],
    [counts.checks, checks],
    [counts.signings, signing],
  ] as const
  for (const [count, make] of kinds)
    for (let index = 0; index < count; index++) {
      const root = await fs.realpath(await fs.mkdtemp("/tmp/tenon-mcp-"))
      try {
        write(JSON.stringify(await runMcpCase(tidy<McpCase>(make(seed + index)), root)))
      } finally {
        await fs.rm(root, { recursive: true, force: true })
      }
    }
}

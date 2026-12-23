import { STATUS_CODES } from "node:http"
import { Effect } from "effect"
import { APICallError, LoadAPIKeyError } from "ai"
import { ModelV2 } from "@tenon/core/model"
import type * as ModelsDev from "@tenon/core/models-dev"
import { ProviderV2 } from "@tenon/core/provider"
import { SessionV1 } from "@tenon/core/v1/session"
import type { Agent } from "@/agent/agent"
import { ProviderError } from "@/provider/error"
import type { Provider } from "@/provider/provider"
import { ProviderTransform } from "@/provider/transform"
import { LLMRequestPrep } from "@/session/llm/request"
import { MessageV2 } from "@/session/message-v2"
import { isOverflow, usable } from "@/session/overflow"
import { SessionRetry } from "@/session/retry"
import { randomFrom } from "../../../core/test/lib/generate-thread-steps"

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
export type Fields = { [key: string]: Json }
export type Random = ReturnType<typeof tools>

const kinds = [
  "@ai-sdk/github-copilot",
  "@ai-sdk/azure",
  "@ai-sdk/openai",
  "@ai-sdk/amazon-bedrock/mantle",
  "@ai-sdk/amazon-bedrock",
  "@ai-sdk/anthropic",
  "@ai-sdk/google-vertex/anthropic",
  "@ai-sdk/google-vertex",
  "@ai-sdk/google",
  "@ai-sdk/alibaba",
  "@ai-sdk/cerebras",
  "@ai-sdk/cohere",
  "@ai-sdk/deepinfra",
  "@ai-sdk/groq",
  "@ai-sdk/mistral",
  "@ai-sdk/perplexity",
  "@ai-sdk/togetherai",
  "@ai-sdk/vercel",
  "@ai-sdk/xai",
  "@ai-sdk/gateway",
  "@ai-sdk/openai-compatible",
  "@openrouter/ai-sdk-provider",
  "@llmgateway/ai-sdk-provider",
  "@jerome-benoit/sap-ai-provider-v2",
  "venice-ai-sdk-provider",
  "merge-gateway-ai-sdk-provider",
  "ai-gateway-provider",
  "someone-elses-provider",
]
const common = ["@ai-sdk/anthropic", "@ai-sdk/openai", "@ai-sdk/openai-compatible", "@ai-sdk/google"]
const providers = [
  "anthropic",
  "openai",
  "opencode",
  "opencode-go",
  "google",
  "google-vertex-anthropic",
  "amazon-bedrock",
  "azure",
  "github-copilot",
  "openrouter",
  "llmgateway",
  "venice",
  "meta",
  "mistral",
  "deepseek",
  "baseten",
  "zai",
  "zhipuai-plan",
  "alibaba-cn",
  "moonshotai",
  "nvidia",
  "gateway",
  "my.provider",
]
const ids = [
  "claude-opus-4-5",
  "claude-opus-4.7",
  "claude-sonnet-4-6",
  "claude-sonnet-4-20250514",
  "claude-3-7-sonnet-20250219",
  "Claude-Next",
  "anthropic/claude-sonnet-4.6",
  "us.anthropic.claude-opus-4-8-v1:0",
  "global.anthropic.claude-haiku-4-5@20251001",
  "anthropic.old",
  "gpt-4o",
  "gpt-4.1-mini",
  "gpt-5",
  "gpt-5-pro",
  "gpt-5-chat-latest",
  "gpt-5-codex",
  "gpt-5.1",
  "gpt-5.1-codex-max",
  "gpt-5.2-pro",
  "gpt-5.2-chat",
  "gpt-5.3-codex",
  "openai/gpt-5.5",
  "openai/gpt-5-mini",
  "GPT-6.1",
  "gpt-oss-120b",
  "o1-mini",
  "o3-deep-research",
  "o4",
  "gemini-2.5-pro",
  "gemini-2.5-flash",
  "google/gemini-2.5-flash",
  "google/gemini-3-pro",
  "gemini-3-flash",
  "gemini-3.1-pro-image",
  "gemini-3.5-flash-lite",
  "gemini-3.5-flash-preview",
  "gemini-3.5-flash",
  "gemini-3-flash-image",
  "gemini-1.5-pro",
  "kimi-k2",
  "kimi-k2-thinking",
  "kimi-k2.5",
  "moonshot-v1",
  "k2p6",
  "glm-4.6",
  "glm-4.7",
  "glm-5.2",
  "accounts/glm-5p2",
  "minimax-m2",
  "MiniMax-M2.1",
  "minimax-m3",
  "deepseek-chat",
  "deepseek-r1",
  "deepseek-v4-flash",
  "deepseek-v4-flash-0731",
  "deepseek-v4-pro",
  "qwen3-coder",
  "grok-3-mini",
  "grok-4",
  "mistral-small-latest",
  "mistral-medium-2604",
  "devstral-2",
  "north-mini-code",
  "muse-glimmer-1",
  "muse-spark",
  "trinity-large",
  "big-pickle",
  "sonar",
  "amazon/nova",
  "/odd",
]
export const words = ["", " ", "\n\t", "plain", 'quote " \\', "é漢字 🧵", "two\nlines", "x".repeat(40)]
const calls = ["call_1", "call:2|fc_é🧵", "toolu_01ABCDEFGH", "a", "call.long-id_1234567890"]

export function tools(seed: number) {
  const random = randomFrom(seed)
  const chance = (part: number) => random() < part
  const pick = <T>(items: readonly T[]) => items[Math.floor(random() * items.length)]!
  const count = (most: number) => Math.floor(random() * (most + 1))
  const some = <T>(part: number, value: () => T) => (chance(part) ? value() : undefined)
  const list = <T>(most: number, value: () => T) => Array.from({ length: count(most) }, value)
  return { chance, pick, count, some, list }
}

export const tidy = <T = Fields>(value: unknown) => JSON.parse(JSON.stringify(value)) as T

export function modelOf(r: Random, npm?: string): Provider.Model {
  const id = r.pick(ids)
  const apiID = r.chance(0.8) ? id : r.pick(ids)
  const modalities = () => ({
    text: true,
    audio: r.chance(0.3),
    image: r.chance(0.6),
    video: r.chance(0.3),
    pdf: r.chance(0.5),
  })
  return tidy<Provider.Model>({
    id: ModelV2.ID.make(id),
    providerID: ProviderV2.ID.make(r.pick(providers)),
    api: {
      id: apiID,
      url: r.pick(["", "https://api.example.com/v1", "https://API.kimi.com/coding", "https://api.moonshot.cn/v1"]),
      npm: npm ?? r.pick(r.chance(0.4) ? common : kinds),
    },
    name: "Model",
    capabilities: {
      temperature: r.chance(0.6),
      reasoning: r.chance(0.8),
      attachment: true,
      toolcall: true,
      input: modalities(),
      output: modalities(),
      interleaved: r.pick([false, true, { field: "reasoning_content" }, { field: "reasoning" }, { field: "" }]),
    },
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: {
      context: r.pick([0, 8000, 128000, 200000, 1000000]),
      input: r.some(0.3, () => r.pick([0, 10000, 272000])),
      output: r.pick([0, 1, 2, 4096, 8191, 32000, 64000, 128000]),
    },
    status: "active",
    options: r.pick([{}, {}, { store: true }, { reasoningEffort: "low", nested: { a: 1 } }, { useCompletionUrls: 1 }]),
    headers: r.pick([{}, { "X-Model": "yes", "User-Agent": "own" }]),
    release_date: r.pick(["2025-06-01", "2025-11-13", "2025-12-04", "2026-05-01", ""]),
    variants: r.some(0.6, () =>
      r.pick([
        {},
        { low: { reasoningEffort: "low", include: ["a"] }, high: { thinking: { type: "enabled" }, nested: { b: 2 } } },
        { none: {} },
      ]),
    ),
  })
}

const media = [
  ["image/png", "data:image/png;base64,iVBORw0KGgo="],
  ["image/svg+xml", "data:image/svg+xml,<svg/>"],
  ["application/pdf", "data:application/pdf;base64,JVBERi0="],
  ["application/pdf", "https://example.com/a.pdf"],
  ["audio/mpeg", "data:audio/mpeg;base64,AAAA"],
  ["video/mp4", "data:broken"],
  ["text/plain", "data:text/plain;base64,aGk="],
  ["application/x-directory", "file:///tmp"],
  ["application/zip", "data:application/zip;base64,"],
] as const

function attachment(r: Random) {
  const [mime, url] = r.pick(media)
  return { type: "file", mime, url, filename: r.some(0.6, () => r.pick(["a.png", "", 'odd "name"'])) }
}

function metadata(r: Random, provider: string) {
  return r.some(0.5, () =>
    r.pick([
      {},
      { providerExecuted: true },
      { providerExecuted: true, openai: { itemId: "it_1" } },
      { [provider]: { itemId: "it_2", other: 1 } },
      { openai: { itemId: "it_3", reasoningEncryptedContent: "enc" }, copilot: { itemId: "c" } },
      { anthropic: { signature: "sig" }, bedrock: { signature: "sig" } },
      { anthropic: { redactedData: "red", signature: null } },
    ]),
  )
}

function toolState(r: Random) {
  const input = r.pick([{}, { filePath: "/a", n: 1.5 }, { nested: { list: [null, true] } }])
  const time = { start: 1, end: 2 }
  switch (r.pick(["completed", "completed", "completed", "error", "running", "pending"])) {
    case "completed":
      return {
        status: "completed",
        input,
        output: r.pick(words),
        title: "Done",
        metadata: {},
        time: { ...time, compacted: r.some(0.15, () => 5) },
        attachments: r.some(0.4, () => r.list(3, () => attachment(r))),
      }
    case "error":
      return {
        status: "error",
        input,
        error: r.pick(words),
        metadata: r.pick([undefined, { interrupted: true, output: r.pick(words) }, { interrupted: true }]),
        time,
      }
    case "running":
      return { status: "running", input, time: { start: 1 } }
    default:
      return { status: "pending", input, raw: "" }
  }
}

export function thread(r: Random, model: Provider.Model) {
  let step = 0
  const next = (prefix: string) => `${prefix}_${String(step++).padStart(4, "0")}`
  const known: string[] = []
  const messages = r.list(9, () => {
    const id = next("msg")
    const user = r.chance(0.45)
    const parentID = known.length > 0 ? r.pick(known) : "msg_none"
    const error = r.some(0.2, () =>
      r.pick([
        { name: "MessageAbortedError", data: { message: "stop" } },
        { name: "APIError", data: { message: "no", isRetryable: false } },
      ]),
    )
    const info = user
      ? { id, role: "user", time: { created: r.count(6) } }
      : {
          id,
          role: "assistant",
          parentID,
          providerID: r.chance(0.8) ? model.providerID : "other",
          modelID: model.id,
          time: { created: r.count(6) },
          summary: r.some(0.3, () => true),
          finish: r.some(0.6, () => r.pick(["stop", "tool-calls"])),
          error,
        }
    if (user) known.push(id)
    const parts = r.list(5, () => {
      const base = { id: next("prt"), sessionID: "ses_1", messageID: id }
      if (user)
        return r.pick([
          () => ({ ...base, type: "text", text: r.pick(words), ignored: r.some(0.2, () => true) }),
          () => ({ ...base, ...attachment(r) }),
          () => ({ ...base, type: "agent", name: "build" }),
          () => ({
            ...base,
            type: "compaction",
            auto: true,
            tail_start_id: r.some(0.6, () => (known.length > 0 ? r.pick(known) : "msg_gone")),
          }),
          () => ({ ...base, type: "subtask", prompt: "p", description: "d", agent: "a" }),
        ])()
      return r.pick([
        () => ({ ...base, type: "text", text: r.pick(words), metadata: metadata(r, model.providerID) }),
        () => ({ ...base, type: "reasoning", text: r.pick(words), metadata: metadata(r, model.providerID) }),
        () => ({ ...base, type: "step-start" }),
        () => ({ ...base, type: "step-finish", reason: "stop" }),
        () => ({
          ...base,
          type: "tool",
          callID: r.pick(calls),
          tool: r.pick(["read", "my-mcp_tool"]),
          state: toolState(r),
          metadata: metadata(r, model.providerID),
        }),
      ])()
    })
    return { info, parts }
  })
  return tidy<SessionV1.WithParts[]>(messages)
}

const schemaKeys = ["a", "b", "10", "2", "type", "items", "$ref"]

function schemaOf(r: Random, depth = 0): Json {
  if (r.chance(0.05)) return r.pick([true, false, null, "odd", 4])
  const inner = () => (depth > 2 ? { type: "string" } : schemaOf(r, depth + 1))
  const record = () => Object.fromEntries(r.list(3, () => [r.pick(schemaKeys), inner()]))
  const parts: Record<string, () => unknown> = {
    type: () =>
      r.pick([
        "string",
        "number",
        "integer",
        "object",
        "array",
        "boolean",
        "null",
        "odd",
        ["string", "null"],
        ["null"],
      ]),
    enum: () => r.pick([["a", "b"], [1, 2.5, null], [true, { a: 1 }, [1, null, "x"]], "odd"]),
    description: () => r.pick(["text", 5]),
    properties: record,
    required: () => r.list(3, () => r.pick(["a", "b", "10", 3])),
    items: () => r.pick([inner(), inner(), [inner(), inner()], [], null]),
    anyOf: () => r.list(2, inner),
    allOf: () => r.list(2, inner),
    oneOf: () => r.pick([r.list(2, inner), "odd"]),
    additionalProperties: () => r.pick([false, true, inner()]),
    const: () => r.pick(["x", 1, null]),
    $ref: () => r.pick(["#/$defs/a", 5]),
    $defs: record,
    definitions: record,
    prefixItems: () => r.list(2, inner),
    minimum: () => 1,
    format: () => "date",
    default: () => r.pick([1, "x", { a: 1 }]),
  }
  const named = Object.keys(parts)
  const chosen = r.list(5, () => r.pick(named))
  if (r.chance(0.7)) chosen.splice(r.count(1), 0, "type")
  return tidy<Json>(Object.fromEntries(chosen.map((key) => [key, parts[key]!()])))
}

const bodies = [
  undefined,
  "",
  "plain body",
  "<!DOCTYPE html><p>no</p>",
  "  <HTML>",
  '{"message":"from body"}',
  '{"error":"as text"}',
  '{"error":{"message":"inner","code":"context_length_exceeded"}}',
  '{"error":{"message":"inner"}}',
  "null",
  "[1]",
  '"text"',
]
const messages = [
  "",
  "Unauthorized",
  "Not Found",
  "Forbidden",
  "Too Many Requests",
  "Overloaded right now",
  "prompt is too long",
  " spaced ",
  "timeout",
  "a request timed out",
  "arequest timed out",
  "please try again later",
  "try again into",
  "network\terror",
  "upstream 503",
  "model temporarily at capacity",
  "RESOURCE_EXHAUSTED",
  "too_many_requests",
  "Service Unavailable",
  "nothing to see",
]
const codes = [
  "context_length_exceeded",
  "insufficient_quota",
  "usage_not_included",
  "invalid_prompt",
  "server_is_overloaded",
  "server_error",
  "other",
  5,
]

function problem(r: Random) {
  const message = r.pick(messages)
  return r.pick<() => [Fields, unknown]>([
    () => [{ kind: "aborted", message }, new DOMException(message, "AbortError")],
    () => [{ kind: "key", message }, new LoadAPIKeyError({ message })],
    () => {
      const error = Object.assign(new Error(message), { code: "ECONNRESET", syscall: "read" })
      return [{ kind: "reset", message, syscall: "read" }, error]
    },
    () => [{ kind: "zlib", message }, Object.assign(new Error(message), { code: "ZlibError" })],
    () => [{ kind: "headers", ms: 1500 }, new ProviderError.HeaderTimeoutError(1500)],
    () => [{ kind: "stream", message }, new ProviderError.ResponseStreamError(message)],
    () => [{ kind: "other", message: message || "Error" }, new Error(message || "Error")],
    ...Array.from({ length: 6 }, () => () => {
      const status = r.pick([undefined, 400, 401, 401, 403, 403, 404, 413, 429, 500, 503, 599])
      const said = r.chance(0.5) ? (STATUS_CODES[status ?? 0] ?? "") : message
      const call = tidy({
        kind: "call",
        message: said,
        url: r.pick(["", "https://api.example.com/v1/messages"]),
        status,
        headers: r.some(0.5, () => ({ "x-id": "1" })),
        body: r.pick(bodies),
        retryable: r.chance(0.5),
      })
      const error = new APICallError({
        message: said,
        url: call.url as string,
        requestBodyValues: {},
        statusCode: call.status as number | undefined,
        responseHeaders: call.headers as Record<string, string> | undefined,
        responseBody: call.body as string | undefined,
        isRetryable: call.retryable as boolean,
      })
      return [call, error] as [Fields, unknown]
    }),
    ...Array.from({ length: 4 }, () => () => {
      const inner = tidy({
        type: r.pick(["error", "error", "error", "message"]),
        error: r.pick([{ code: r.pick(codes), message: r.pick([message, 5, undefined]) }, "text", null]),
      })
      const event = r.pick<Json>([inner, inner, JSON.stringify(inner), { message: JSON.stringify(inner) }, 5, "x", [1]])
      return [{ kind: "event", event }, event] as [Fields, unknown]
    }),
  ])()
}

const waits = ["", "0", "12", "1.5", " 7s", "-3", "abc", ".5", "1e3", "Infinity", "Wed, 21 Oct 2026 07:28:00 GMT"]

function failure(r: Random): [Fields, unknown] {
  const [input, error] = problem(r)
  const provider = r.pick(["openai", "openai-custom", "anthropic"])
  const aborted = r.chance(0.3)
  const stored = MessageV2.fromError(error, { providerID: ProviderV2.ID.make(provider), aborted })
  const data = tidy(stored) as { name: string; data: Fields }
  if (data.name === "APIError" && r.chance(0.7))
    data.data.responseHeaders = tidy({
      "retry-after-ms": r.some(0.4, () => r.pick(waits.slice(0, -1))),
      "retry-after": r.some(0.7, () => r.pick(waits.slice(0, -1))),
    })
  const attempt = r.count(7) + 1
  const random = r.pick([0, 0.25, 0.999])
  const wait = SessionRetry.delay(attempt, data.name === "APIError" ? (data as never) : undefined, random)
  return [
    { ...input, provider, aborted, checked: data, attempt, random },
    { stored, reason: SessionRetry.retryable(data as never, provider)?.message, wait },
  ]
}

const plugin = { trigger: (_: unknown, __: unknown, output: unknown) => Effect.succeed(output) }

async function prepared(r: Random, model: Provider.Model) {
  const provider = r.pick<Fields>([
    {},
    { setCacheKey: true },
    { setCacheKey: false },
    { useCompletionUrls: true },
    { useCompletionUrls: true, setCacheKey: false },
  ])
  const agent = tidy({
    prompt: r.pick([undefined, "", "Be brief."]),
    options: r.pick([{}, { store: true, nested: { c: [1] } }, { thinking: { budgetTokens: 5 }, cacheControl: {} }]),
    temperature: r.pick([undefined, 0, 0.3]),
    topP: r.pick([undefined, 0.5]),
  })
  const ask = tidy({
    provider,
    agent,
    variant: r.pick([undefined, "", "low", "high", "gone"]),
    small: r.chance(0.2),
    system: r.list(3, () => r.pick(words)),
    userSystem: r.pick([undefined, "", "From the user"]),
    parent: r.pick([undefined, "", "ses_parent"]),
    most: r.pick([undefined, 1000, 64000]),
  })
  if (model.providerID.startsWith("opencode")) return { ask, out: undefined }
  const out = await Effect.runPromise(
    LLMRequestPrep.prepare({
      user: { id: "msg_1", system: ask.userSystem, model: { variant: ask.variant } } as never,
      sessionID: "ses_1",
      parentSessionID: ask.parent as string | undefined,
      model,
      agent: { name: "build", permission: [], ...agent } as unknown as Agent.Info,
      system: ask.system as string[],
      messages: [],
      small: ask.small as boolean,
      tools: {},
      provider: { id: model.providerID, options: provider } as unknown as Provider.Info,
      auth: undefined,
      plugin: plugin as never,
      flags: { outputTokenMax: ask.most, client: "app" } as never,
    }),
  )
  return { ask, out: { system: out.system, params: out.params, headers: out.headers } }
}

function catalog(r: Random) {
  return tidy<ModelsDev.Model["reasoning_options"]>(
    r.list(3, () =>
      r.pick([
        () => ({ type: "effort", values: r.list(4, () => r.pick([null, "low", "high", "max", 5])) }),
        () => ({ type: "toggle" }),
        () => ({
          type: "budget_tokens",
          min: r.pick([undefined, 1024, 50000]),
          max: r.pick([undefined, 0, 24576, 99999]),
        }),
      ])(),
    ),
  )
}

export async function turnCases(seed: number, count: number, write: (line: string) => void) {
  const say = (kind: string, input: unknown, output: unknown) =>
    write(JSON.stringify({ kind, input, output: JSON.stringify(output) }))
  for (let index = 0; index < count; index++) {
    const r = tools(seed + index)
    const model = modelOf(r)
    const stored = thread(r, model)
    const options = {
      stripMedia: r.chance(0.2),
      toolOutputMaxChars: r.pick([undefined, undefined, 0, 6]),
    }
    const converted = await MessageV2.toModelMessages(structuredClone(stored), model, options)
    const system = r.list(3, () => ({ role: "system" as const, content: r.pick(words) }))
    const settings = r.pick<Fields>([{}, { store: true }, { store: false }, { cacheControl: { type: "ephemeral" } }])
    say("messages", { model, stored, options }, converted)
    const sent = tidy<typeof converted>([...system, ...converted])
    say(
      "transform",
      { model, messages: sent, settings },
      ProviderTransform.message(structuredClone(sent), model, settings),
    )
    say("history", { stored }, history(stored))
    const { ask, out } = await prepared(r, model)
    if (out) say("prepare", { model, ask }, out)
    const picked = r.pick<Fields>([
      {},
      { reasoningEffort: "low" },
      { gateway: { caching: "auto" }, x: 1 },
      { gateway: 5 },
      { gateway: "a", y: 2 },
      { reasoningSummary: "auto", gateway: { a: 1 } },
    ])
    const config = r.pick<Fields>([{}, { reserved: 100 }, { auto: false }, { reserved: 1e9 }])
    const amount = () => r.pick([0, 1, 5000, 90000, 300000])
    const tokens = tidy<SessionV1.Assistant["tokens"]>({
      total: r.pick([undefined, 0, 200000]),
      input: amount(),
      output: amount(),
      reasoning: 0,
      cache: { read: amount(), write: amount() },
    })
    const reasoning = r.chance(0.1) ? undefined : catalog(r)
    const limits = { cfg: { compaction: config } as never, model, outputTokenMax: ask.most as number | undefined }
    say(
      "model",
      { model, picked, config, tokens, most: ask.most, reasoning, session: "ses_1", provider: ask.provider },
      {
        named: ProviderTransform.variants(model),
        listed: ProviderTransform.reasoningVariants({ reasoning_options: reasoning } as ModelsDev.Model, model),
        sent: ProviderTransform.providerOptions(model, picked),
        defaults: ProviderTransform.options({
          model,
          sessionID: "ses_1",
          providerOptions: ask.provider as Record<string, Json>,
        }),
        usable: usable(limits),
        overflow: isOverflow({ ...limits, tokens }),
      },
    )
    const schema = schemaOf(r)
    say("schema", { model, schema }, ProviderTransform.schema(model, structuredClone(schema) as never))
    say("failure", ...failure(r))
  }
}

function history(stored: SessionV1.WithParts[]) {
  const latest = MessageV2.latest(stored)
  return {
    kept: MessageV2.filterCompacted(stored.toReversed()).map((message) => message.info.id),
    user: latest.user?.id,
    assistant: latest.assistant?.id,
    finished: latest.finished?.id,
    tasks: latest.tasks.map((task) => task.id),
  }
}

import { createAnthropic } from "@ai-sdk/anthropic"
import { createCerebras } from "@ai-sdk/cerebras"
import { createDeepInfra } from "@ai-sdk/deepinfra"
import { createOpenAICompatible } from "@ai-sdk/openai-compatible"
import type { LanguageModelV3 } from "@ai-sdk/provider"
import { createTogetherAI } from "@ai-sdk/togetherai"
import { createVercel } from "@ai-sdk/vercel"
import { jsonSchema, streamText, tool, wrapLanguageModel, type ModelMessage, type Tool } from "ai"
import { Effect, Exit } from "effect"
import type { Provider } from "@/provider/provider"
import { ProviderTransform } from "@/provider/transform"
import { LLMAISDK } from "@/session/llm/ai-sdk"
import { MessageV2 } from "@/session/message-v2"
import { modelOf, thread, tidy, tools as randomTools, words, type Fields, type Json, type Random } from "./turn-cases"

type Settings = { baseURL: string; apiKey: string; headers: Record<string, string>; fetch: typeof fetch }
type Service = {
  create: (model: Provider.Model, settings: Settings, includeUsage: boolean) => LanguageModelV3
  stream: (r: Random) => string
  options?: (r: Random) => Fields
  stop?: string
  ids?: string[]
  weight?: number
}

const texts = ["Hel", "lo", "", "é漢🧵", "\n", '"q"']

function framed(r: Random, chunks: unknown[], tail: (end: string) => string) {
  const end = r.pick(["\n\n", "\r\n\r\n"])
  const lines = chunks.map((item) => `data: ${JSON.stringify(item)}${end}`)
  if (r.chance(0.04)) lines.splice(r.count(lines.length), 0, r.pick([`data: {oops${end}`, `data:${end}`]))
  if (r.chance(0.3)) lines.splice(r.count(lines.length), 0, r.pick([`: ping${end}`, `event: x\nretry: 5\n`]))
  return lines.join("") + r.pick(["", tail(end)])
}

const anthropic = (r: Random) => {
  const usage = () => ({
    input_tokens: r.pick([10, 0]),
    cache_creation_input_tokens: r.pick([undefined, null, 7]),
    cache_read_input_tokens: r.pick([undefined, null, 5]),
    service_tier: r.some(0.5, () => "standard"),
  })
  const start = (id: string | null) => ({
    type: "message_start",
    message: {
      id,
      type: "message",
      model: r.pick(["claude", null]),
      role: "assistant",
      content: r.pick([
        [],
        [],
        [],
        null,
        [{ type: "tool_use", id: "t0", name: "read", input: r.pick([{ a: 1 }, {}]) }],
      ]),
      stop_reason: r.pick([null, null, "end_turn"]),
      usage: usage(),
      container: r.some(0.1, () => ({ expires_at: "soon", id: "box" })),
      input_transformations: r.some(0.1, () => [{ type: "cut", path: "a", reason: "b", more: 1 }]),
    },
  })
  const delta = (index: number, value: unknown) => ({ type: "content_block_delta", index, delta: value })
  const block = (index: number): unknown[] => {
    const begin = (content_block: unknown) => ({ type: "content_block_start", index, content_block })
    const stop = r.chance(0.95) ? [{ type: "content_block_stop", index }] : []
    const id = r.pick([`toolu_${index}`, `toolu_${index}`, "toolu_same"])
    const input = r.pick(['{"path":"a","n":1.50}', "", "{broken", '{"b":[1,{"c":null}]}', '{"path":"é"}'])
    const cut = r.count(input.length)
    return r.pick<() => unknown[]>([
      () => [
        begin({ type: "text", text: r.pick(["", "ignored"]) }),
        ...r.list(3, () => delta(index, { type: "text_delta", text: r.pick(texts) })),
        ...stop,
      ],
      () => [
        begin({ type: "thinking", thinking: "", signature: "" }),
        ...r.list(3, () => delta(index, { type: "thinking_delta", thinking: r.pick(texts) })),
        ...r.list(1, () => delta(index, { type: "signature_delta", signature: r.pick(["sig", ""]) })),
        ...stop,
      ],
      () => [begin({ type: "redacted_thinking", data: "hidden" }), ...stop],
      () => [
        begin({ type: "compaction", content: r.pick([null, "x"]) }),
        delta(index, { type: "compaction_delta", content: r.pick([null, "short", ""]) }),
        ...stop,
      ],
      ...Array.from({ length: 3 }, () => () => [
        begin({
          type: "tool_use",
          id,
          name: r.pick(["read", "Read", "list", "missing"]),
          input: r.pick([{}, {}, undefined, { early: true }]),
        }),
        delta(index, { type: "input_json_delta", partial_json: input.slice(0, cut) }),
        delta(index, { type: "input_json_delta", partial_json: input.slice(cut) }),
        ...stop,
      ]),
      () => [
        begin({ type: "mcp_tool_use", id: `mcp_${index}`, name: "look", input: { q: 1 }, server_name: "docs" }),
        ...stop,
        begin({
          type: "mcp_tool_result",
          tool_use_id: `mcp_${index}`,
          is_error: false,
          content: r.pick([["plain"], [{ type: "text", text: "found", extra: 1 }], []]),
        }),
        ...stop,
      ],
      () => [{ type: "content_block_start", index, content_block: { type: "fallback", from: "x" } }],
    ])()
  }
  const round = (type: string) => ({
    type,
    model: r.pick([undefined, null, "m"]),
    input_tokens: 3,
    output_tokens: 4,
    cache_creation_input_tokens: r.pick([undefined, 0, 2]),
    cache_read_input_tokens: r.pick([undefined, null, 9]),
  })
  const ending = () => ({
    type: "message_delta",
    delta: {
      stop_reason: r.pick([
        "end_turn",
        "end_turn",
        "tool_use",
        "tool_use",
        "max_tokens",
        "stop_sequence",
        "pause_turn",
        "refusal",
        "compaction",
        "model_context_window_exceeded",
        "network_error",
        null,
        undefined,
      ]),
      stop_sequence: r.pick([null, "STOP", undefined]),
      stop_details: r.some(0.2, () => ({ type: "refusal", category: r.pick([null, "c"]), recommended_model: "m2" })),
      safeguard_results: r.some(0.1, () => [{ type: "s", status: { type: "ok", tool_uses: { a: { type: "t" } } } }]),
      container: r.some(0.2, () => ({
        expires_at: "later",
        id: "box",
        skills: r.pick([undefined, null, [{ type: "custom", skill_id: "s", version: "1" }]]),
      })),
    },
    usage: {
      input_tokens: r.pick([undefined, null, 12]),
      output_tokens: 20,
      output_tokens_details: r.pick([undefined, null, { thinking_tokens: 4 }, { thinking_tokens: null }]),
      cache_creation_input_tokens: r.pick([undefined, null, 3]),
      cache_read_input_tokens: r.pick([undefined, null, 100]),
      iterations: r.some(0.3, () =>
        r.list(3, () => round(r.pick(["compaction", "message", "message", "advisor_message", "fallback_message"]))),
      ),
    },
    input_transformations: r.some(0.1, () => [{ type: "cut", path: "p", reason: "r" }]),
    context_management: r.some(0.2, () => ({
      applied_edits: r.list(3, () =>
        r.pick([
          { type: "clear_tool_uses_20250919", cleared_tool_uses: 2, cleared_input_tokens: 50 },
          { type: "clear_thinking_20251015", cleared_thinking_turns: 1, cleared_input_tokens: 5 },
          { type: "compact_20260112" },
        ]),
      ),
    })),
  })
  const chunks: unknown[] = [start(r.pick(["msg_a", "msg_a", null]))]
  if (r.chance(0.3)) chunks.push({ type: "ping" })
  const blocks = r.count(4)
  for (let index = 0; index < blocks; index++) chunks.push(...block(index))
  if (r.chance(0.95)) chunks.push(ending())
  if (r.chance(0.95)) chunks.push({ type: "message_stop" })
  if (r.chance(0.25))
    chunks.splice(
      r.pick([0, 0, r.count(chunks.length)]),
      0,
      r.pick([
        { type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
        { type: "error", error: { type: "api_error", message: "" } },
        { type: "error", error: { type: "invalid_request_error", message: "prompt is too long: 9 tokens" } },
        { type: "ping" },
        { type: "surprise" },
        { type: "content_block_start", index: 0, content_block: { type: "surprise" } },
        delta(9, { type: "text_delta", text: "lost" }),
        delta(9, { type: "thinking_delta", thinking: "lost" }),
        delta(9, { type: "text_delta", text: 5 }),
        start("msg_b"),
        start("msg_a"),
        "odd",
      ]),
    )
  return framed(r, chunks, (end) => `event: message_stop${end}`)
}

const anthropicOptions = (r: Random): Fields =>
  Object.assign(
    {},
    ...r.list(3, () =>
      r.pick<Fields>([
        { thinking: { type: "enabled", budgetTokens: 2000 } },
        { thinking: { type: "enabled" } },
        { thinking: { type: "adaptive", display: r.pick(["summarized", "updates"]) } },
        { thinking: { type: "adaptive", blockBinding: { prefixMismatchBehavior: "drop_block" } } },
        { thinking: { type: "disabled", budgetTokens: 5 } },
        { thinking: { type: "between_tools" } },
        { thinking: { blockBinding: { prefixMismatchBehavior: "error" } } },
        { thinking: r.pick<Json>([{ type: "odd" }, { type: "adaptive", display: "odd" }]) },
        { effort: r.pick(["low", "high", "xhigh", "max"]) },
        { toolStreaming: r.chance(0.5) },
        { sendReasoning: r.chance(0.5) },
        { disableParallelToolUse: r.chance(0.5) },
        { cacheControl: { type: "ephemeral", ttl: "1h" } },
        { metadata: r.pick<Fields>([{}, { userId: "u" }]) },
        { taskBudget: { type: "tokens", total: r.pick([20000, 20000, 5]), remaining: 7 } },
        { speed: r.pick(["fast", "standard"]), inferenceGeo: "us" },
        { fallbacks: r.pick<Json>(["default", [], [{ model: "m", max_tokens: 5, thinking: { a: 1 }, other: 2 }]]) },
        { anthropicBeta: ["Own-Beta", "pdfs-2024-09-25"] },
        { safeguards: r.pick<Json>([[], [{ type: "dangerous_tool_use", classifierContext: { userWords: 1 } }]]) },
        {
          mcpServers: r.pick<Json>([
            [],
            [
              { type: "url", name: "docs", url: "https://x.test", authorizationToken: r.pick([null, "k"]) },
              {
                type: "url",
                name: "b",
                url: "https://y.test",
                toolConfiguration: { enabled: true, allowedTools: ["a"] },
              },
              { type: "url", name: "c", url: "https://z.test", toolConfiguration: r.pick([null, {}]) },
            ],
          ]),
        },
        {
          container: r.pick<Json>([
            {},
            { id: "box" },
            { id: "box", skills: [] },
            { skills: [{ type: "anthropic", skillId: "pdf", version: "1" }] },
          ]),
        },
        {
          contextManagement: {
            edits: r.pick<Json[]>([
              [],
              [
                {
                  type: "clear_tool_uses_20250919",
                  trigger: { type: "tool_uses", value: 4 },
                  clearAtLeast: { type: "input_tokens", value: 9 },
                  excludeTools: ["read"],
                  keep: { type: "tool_uses", value: 1 },
                },
                { type: "clear_thinking_20251015", keep: r.pick(["all", { type: "thinking_turns", value: 2 }]) },
                { type: "compact_20260112", pauseAfterCompaction: false, instructions: "short" },
              ],
            ]),
          },
        },
      ]),
    ),
  )

const compatible = (r: Random) => {
  const maybe = <T>(value: T) => r.some(0.5, () => value)
  const blank = <T>(value: T) => r.pick([value, value, value, null, undefined])
  const index = () => r.pick([0, 0, 1, 1, 2, undefined, null])
  const name = () => r.pick(["read", "Read", "list", "gone", "", " ", undefined, undefined, undefined])
  const input = () => r.pick(["", "{", '{"a":', "1", "}", '{"a":1}', "[]", '"}"', "nope", '{"__proto__":1}', undefined])
  const call = () => ({
    index: index(),
    id: r.pick(["c1", "c1", "c2", "", null, undefined]),
    type: maybe("function"),
    function: { name: name(), arguments: input() },
    extra_content: r.some(0.2, () => r.pick([{ google: { thought_signature: "sig" } }, { google: {} }, null])),
  })
  const tidyCall = (at: number) => {
    const text = r.pick(['{"path":"a","n":1.50}', "", "{broken", '{"b":[1,{"c":null}]}', '{"path":"é"}'])
    const cut = r.count(text.length)
    const named = r.pick(["read", "Read", "list", "missing"])
    return [
      { index: at, id: `call_${at}`, type: "function", function: { name: named, arguments: text.slice(0, cut) } },
      { index: at, function: { arguments: text.slice(cut) } },
    ]
  }
  const usage = () =>
    r.pick([
      null,
      undefined,
      { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      {
        prompt_tokens: 100,
        completion_tokens: 20,
        prompt_tokens_details: { cached_tokens: 64, extra: 1 },
        completion_tokens_details: { reasoning_tokens: r.pick([5, 50, null]), accepted_prediction_tokens: 3 },
      },
      { completion_tokens_details: { rejected_prediction_tokens: 0 } },
      {},
    ])
  const chunk = (delta: unknown, more: Fields = {}) => ({
    id: "x",
    created: 1,
    model: "m",
    choices: [{ delta, ...more }],
  })
  const wild = r.chance(0.35)
  const chunks: unknown[] = r.list(7, () =>
    r.pick([
      () => chunk({ role: "assistant", content: r.pick(texts) }),
      () => chunk({ content: r.pick(texts) }),
      () => chunk({ [r.pick(["reasoning_content", "reasoning"])]: r.pick(texts) }),
      () => chunk({ content: r.pick(texts), reasoning_content: r.pick(texts), refusal: r.some(0.3, () => "no") }),
      () =>
        chunk({
          content: [
            { type: "text", text: r.pick(texts) },
            { type: "thinking", thinking: [{ type: "text", text: r.pick(texts) }, null, { type: "x" }] },
            { type: "other" },
          ],
        }),
      () => chunk(blank({ refusal: r.pick([false, "sorry", ""]) })),
      () => ({ choices: [], usage: usage() }),
    ])(),
  )
  if (wild) for (const item of r.list(8, call)) chunks.push(chunk({ tool_calls: [item] }))
  else
    for (let at = 0; at < r.count(3); at++)
      for (const item of tidyCall(at)) chunks.push(chunk({ content: null, tool_calls: [item] }))
  if (r.chance(0.92))
    chunks.push({
      ...chunk(r.pick([{}, null, { content: "end" }]), {
        finish_reason: r.pick([
          "stop",
          "stop",
          "tool_calls",
          "tool_calls",
          "length",
          "content_filter",
          "function_call",
          "odd",
          "network_error",
        ]),
      }),
      usage: usage(),
    })
  if (r.chance(0.4)) chunks.push({ choices: [], usage: usage() })
  if (r.chance(0.12))
    chunks.splice(
      r.count(chunks.length),
      0,
      r.pick([
        { error: { message: "Overloaded", type: "server_error", code: 500 } },
        { error: { message: "too long", code: "context_length_exceeded" } },
        { type: "error", error: { message: "bad" } },
        { message: "slow down", type: "t", param: "p", code: "c" },
        { choices: [], error: "text" },
        { choices: [{ delta: { content: 5 } }] },
        "odd",
        null,
      ]),
    )
  return framed(r, chunks, (end) => `data: [DONE]${end}`)
}

export const services: Record<string, Service> = {
  "@ai-sdk/anthropic": {
    create: (model, settings) => createAnthropic({ name: model.providerID, ...settings }).languageModel(model.api.id),
    stream: anthropic,
    options: anthropicOptions,
    weight: 6,
    ids: [
      "claude-sonnet-5-5",
      "claude-opus-5-5",
      "claude-haiku-5-5",
      "claude-opus-5",
      "claude-fable-5-2",
      "claude-fable-5",
      "claude-sonnet-5",
      "claude-opus-4-7",
      "claude-opus-4-6",
      "claude-sonnet-4-5-20250929",
      "claude-opus-4-1",
      "claude-sonnet-4-0",
      "claude-opus-4-0",
      "claude-3-haiku-20240307",
      "claude-3-5-sonnet",
      "claude-30",
      "claude-instant-1.2",
      "claude-instantly",
      "claude-v2:1",
      "claude-2",
      "claude-20",
      "claude-later",
    ],
    stop: 'data: {"type":"message_stop"}\n\n',
  },
  "@ai-sdk/openai-compatible": {
    create: (model, settings, includeUsage) =>
      createOpenAICompatible({ name: model.providerID, ...settings, includeUsage }).languageModel(model.api.id),
    stream: compatible,
    weight: 3,
  },
  "@ai-sdk/cerebras": {
    create: (model, settings) => createCerebras(settings).languageModel(model.api.id),
    stream: compatible,
  },
  "@ai-sdk/deepinfra": {
    create: (model, settings) => createDeepInfra(settings).languageModel(model.api.id),
    stream: compatible,
  },
  "@ai-sdk/togetherai": {
    create: (model, settings) => createTogetherAI(settings).languageModel(model.api.id),
    stream: compatible,
  },
  "@ai-sdk/vercel": {
    create: (model, settings) => createVercel(settings).languageModel(model.api.id),
    stream: compatible,
  },
}

const parameters = { type: "object", properties: { path: { type: "string" } } } as const
const schemas: Record<string, Tool> = {
  invalid: tool({ description: "Do not use", inputSchema: jsonSchema(parameters) }),
  list: tool({ description: "", inputSchema: jsonSchema({ type: "object" }), strict: false }),
  read: tool({ description: "Read é", inputSchema: jsonSchema(parameters) }),
}

async function toolsOf(names: string[]) {
  return Promise.all(
    names
      .filter((name) => name !== "invalid")
      .map(async (name) => ({
        name,
        description: schemas[name]!.description,
        inputSchema: await (schemas[name]!.inputSchema as ReturnType<typeof jsonSchema>).jsonSchema,
        strict: schemas[name]!.strict,
      })),
  )
}

function steady(output: Fields) {
  const made: string[] = []
  const text = JSON.stringify(output).replace(/"id":"((?:aitxt-)?[A-Za-z0-9]{16,24})"/g, (_, id: string) => {
    if (!made.includes(id)) made.push(id)
    return `"id":"made-${made.indexOf(id)}"`
  })
  return JSON.parse(text) as Fields
}

export async function wireCases(seed: number, count: number, write: (line: string) => void) {
  const names = process.env.ONLY
    ? [process.env.ONLY]
    : Object.keys(services).flatMap((name) => Array(services[name]!.weight ?? 1).fill(name) as string[])
  for (let index = 0; index < count; index++) {
    const r = randomTools(seed + index)
    const npm = r.pick(names)
    const service = services[npm]!
    const model = modelOf(r, npm)
    if (service.ids && r.chance(0.7)) model.api.id = r.pick(service.ids)
    const stored = JSON.parse(
      JSON.stringify(thread(r, model))
        .replaceAll("https://example.com/a.pdf", "data:application/pdf;base64,JVBERi0=")
        .replaceAll("data:broken", r.chance(0.1) ? "data:broken" : "data:audio/mpeg;base64,AAAA"),
    ) as ReturnType<typeof thread>
    for (const part of stored.flatMap((message) => message.parts))
      if ((part.type === "text" || part.type === "reasoning") && part.metadata) delete part.metadata.providerExecuted
    const converted = await MessageV2.toModelMessages(stored, model, {})
    const system = r.list(2, () => ({ role: "system" as const, content: r.pick(words) }))
    const messages = tidy<ModelMessage[]>([
      ...system,
      ...converted,
      { role: r.pick(["user", "user", "assistant"]), content: " go " },
    ])
    const picked = tidy({
      ...ProviderTransform.options({ model, sessionID: "ses_1", providerOptions: {} }),
      ...r.pick<Fields>([
        {},
        { reasoningEffort: "max" },
        { textVerbosity: "low", user: "u", temperature: 0.1, extra_body: { a: [1] } },
        { strictJsonSchema: false, stream: "x", model: "other" },
        { reasoningEffort: null, enable_thinking: true },
      ]),
      ...(r.chance(0.04) ? { user: 5, effort: 5 } : {}),
      ...service.options?.(r),
    })
    const settings = r.pick<Fields>([{}, { store: true }])
    const available = r.pick([["invalid", "list", "read"], ["invalid", "list", "read"], ["invalid"], [], ["read"]])
    const input: Input = {
      model,
      messages,
      options: ProviderTransform.providerOptions(model, picked),
      settings,
      tools: await toolsOf(available),
      known: available,
      choice: r.pick([undefined, undefined, "required", "none"] as const),
      params: {
        temperature: r.pick([undefined, 0, 0.6, 1.4]),
        topP: r.pick([undefined, 0.95]),
        topK: r.pick([undefined, 40]),
        most: r.pick([32000, 32000, 200000]),
      },
      includeUsage: r.chance(0.8),
      beta: r.pick([undefined, "interleaved-thinking-2025-05-14, Own-Beta"]),
      stream: service.stream(r),
    }
    if (input.choice === "none") input.stream = service.stop ?? 'data: {"choices":[{"finish_reason":"stop"}]}\n\n'
    if (r.chance(0.05)) {
      input.status = r.pick([400, 401, 408, 409, 429, 500, 529])
      input.stream = r.pick([
        '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
        '{"error":{"message":"prompt is too long","code":"context_length_exceeded"}}',
        '{"message":"wrong model","type":"t","param":"p","code":"c"}',
        '{"error":"text"}',
        "<html>gateway</html>",
        " ",
        "",
      ])
    }
    write(JSON.stringify({ npm, input, output: steady(await run(service, input)) }))
  }
}

type Input = {
  model: Provider.Model
  messages: ModelMessage[]
  options: Fields
  settings: Fields
  tools: unknown[]
  known: string[]
  choice?: "required" | "none"
  params: { temperature?: number; topP?: number; topK?: number; most: number }
  includeUsage: boolean
  beta?: string
  stream: string
  status?: number
}

async function run(service: Service, input: Input) {
  const sent: { url?: string; headers?: Fields; body?: unknown } = {}
  const reply = async (url: unknown, init?: RequestInit) => {
    sent.url = String(url)
    sent.headers = Object.fromEntries(new Headers(init?.headers).entries())
    delete sent.headers["user-agent"]
    sent.body = init?.body
    return new Response(input.stream, {
      status: input.status,
      statusText: input.status === undefined ? undefined : "Refused",
      headers: { "content-type": "text/event-stream" },
    })
  }
  const language = service.create(
    input.model,
    {
      baseURL: "https://api.test/v1/",
      apiKey: "key",
      headers: { "X-Own": "1", ...(input.beta && { "anthropic-beta": input.beta }) },
      fetch: Object.assign(reply, { preconnect: () => {} }) as typeof fetch,
    },
    input.includeUsage,
  )
  const result = streamText({
    onError() {},
    includeRawChunks: input.model.providerID.includes("github-copilot"),
    async experimental_repairToolCall(failed) {
      const lower = failed.toolCall.toolName.toLowerCase()
      if (lower !== failed.toolCall.toolName && input.known.includes(lower))
        return { ...failed.toolCall, toolName: lower }
      return {
        ...failed.toolCall,
        input: JSON.stringify({ tool: failed.toolCall.toolName, error: failed.error.message }),
        toolName: "invalid",
      }
    },
    temperature: input.params.temperature,
    topP: input.params.topP,
    topK: input.params.topK,
    providerOptions: input.options as never,
    tools: Object.fromEntries(input.known.map((name) => [name, schemas[name]!])),
    toolChoice: input.choice,
    maxOutputTokens: input.params.most,
    headers: { "x-session": "s" },
    maxRetries: 0,
    allowSystemInMessages: true,
    messages: structuredClone(input.messages),
    model: wrapLanguageModel({
      model: language,
      middleware: [
        {
          specificationVersion: "v3",
          async transformParams({ params }) {
            params.tools = params.tools?.filter((item) => item.name !== "invalid")
            params.prompt = ProviderTransform.message(params.prompt as never, input.model, input.settings) as never
            return params
          },
        },
      ],
    }),
  })
  const state = LLMAISDK.adapterState()
  const events: unknown[] = []
  let error: unknown
  try {
    for await (const event of result.fullStream) {
      const mapped = await Effect.runPromiseExit(LLMAISDK.toLLMEvents(state, event))
      if (Exit.isFailure(mapped)) {
        error = mapped.cause.reasons.map((reason) => ("error" in reason ? reason.error : reason))[0]
        break
      }
      events.push(...mapped.value)
    }
  } catch (cause) {
    error = cause
  }
  const failed = error === undefined ? undefined : MessageV2.fromError(error, { providerID: input.model.providerID })
  return tidy({ ...sent, events, failed })
}

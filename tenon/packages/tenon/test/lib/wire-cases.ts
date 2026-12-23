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
import { modelOf, thread, tidy, tools as randomTools, words, type Fields, type Random } from "./turn-cases"

type Settings = { baseURL: string; apiKey: string; headers: Record<string, string>; fetch: typeof fetch }
type Service = {
  create: (model: Provider.Model, settings: Settings, includeUsage: boolean) => LanguageModelV3
  stream: (r: Random) => string
}

const compatible = (r: Random) => {
  const texts = ["Hel", "lo", "", "é漢🧵", "\n", '"q"']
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
  const end = r.pick(["\n\n", "\r\n\r\n"])
  const lines = chunks.map((item) => `data: ${JSON.stringify(item)}${end}`)
  if (r.chance(0.04)) lines.splice(r.count(lines.length), 0, r.pick([`data: {oops${end}`, `data:${end}`]))
  if (r.chance(0.3)) lines.splice(r.count(lines.length), 0, r.pick([`: ping${end}`, `event: x\nretry: 5\n`]))
  return lines.join("") + r.pick(["", `data: [DONE]${end}`])
}

export const services: Record<string, Service> = {
  "@ai-sdk/openai-compatible": {
    create: (model, settings, includeUsage) =>
      createOpenAICompatible({ name: model.providerID, ...settings, includeUsage }).languageModel(model.api.id),
    stream: compatible,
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

export async function wireCases(seed: number, count: number, write: (line: string) => void) {
  const names = Object.keys(services)
  for (let index = 0; index < count; index++) {
    const r = randomTools(seed + index)
    const npm = r.pick(names)
    const service = services[npm]!
    const model = modelOf(r, npm)
    const stored = JSON.parse(
      JSON.stringify(thread(r, model))
        .replaceAll("https://example.com/a.pdf", "data:application/pdf;base64,JVBERi0=")
        .replaceAll("data:broken", r.chance(0.1) ? "data:broken" : "data:audio/mpeg;base64,AAAA"),
    ) as ReturnType<typeof thread>
    for (const part of stored.flatMap((message) => message.parts))
      if ((part.type === "text" || part.type === "reasoning") && part.metadata) delete part.metadata.providerExecuted
    const converted = await MessageV2.toModelMessages(stored, model, {})
    const system = r.list(2, () => ({ role: "system" as const, content: r.pick(words) }))
    const messages = tidy<ModelMessage[]>([...system, ...converted, { role: "user", content: "go" }])
    const picked = tidy({
      ...ProviderTransform.options({ model, sessionID: "ses_1", providerOptions: {} }),
      ...r.pick<Fields>([
        {},
        { reasoningEffort: "max" },
        { textVerbosity: "low", user: "u", temperature: 0.1, extra_body: { a: [1] } },
        { strictJsonSchema: false, stream: "x", model: "other" },
        { reasoningEffort: null, enable_thinking: true },
      ]),
      ...(r.chance(0.04) ? { user: 5 } : {}),
    })
    const settings = r.pick<Fields>([{}, { store: true }])
    const available = r.pick([["invalid", "list", "read"], ["invalid", "list", "read"], ["invalid"], [], ["read"]])
    const input = {
      model,
      messages,
      options: ProviderTransform.providerOptions(model, picked),
      settings,
      tools: await toolsOf(available),
      known: available,
      choice: r.pick([undefined, undefined, "required", "none"] as const),
      params: { temperature: r.pick([undefined, 0, 0.6]), topP: r.pick([undefined, 0.95]), most: 32000 },
      includeUsage: r.chance(0.8),
      stream: service.stream(r),
    }
    if (input.choice === "none") input.stream = 'data: {"choices":[{"finish_reason":"stop"}]}\n\n'
    write(JSON.stringify({ npm, input, output: await run(service, input) }))
  }
}

type Input = {
  model: Provider.Model
  messages: ModelMessage[]
  options: Fields
  settings: Fields
  known: string[]
  choice?: "required" | "none"
  params: { temperature?: number; topP?: number; most: number }
  includeUsage: boolean
  stream: string
}

async function run(service: Service, input: Input) {
  const sent: { url?: string; headers?: Fields; body?: unknown } = {}
  const reply = async (url: unknown, init?: RequestInit) => {
    sent.url = String(url)
    sent.headers = Object.fromEntries(new Headers(init?.headers).entries())
    delete sent.headers["user-agent"]
    sent.body = init?.body
    return new Response(input.stream, { headers: { "content-type": "text/event-stream" } })
  }
  const language = service.create(
    input.model,
    {
      baseURL: "https://api.test/v1/",
      apiKey: "key",
      headers: { "X-Own": "1" },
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

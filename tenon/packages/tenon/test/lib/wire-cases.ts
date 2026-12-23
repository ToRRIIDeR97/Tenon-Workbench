import { createAnthropic } from "@ai-sdk/anthropic"
import { createAzure } from "@ai-sdk/azure"
import { createCerebras } from "@ai-sdk/cerebras"
import { createDeepInfra } from "@ai-sdk/deepinfra"
import { createGoogleGenerativeAI } from "@ai-sdk/google"
import { createVertex } from "@ai-sdk/google-vertex"
import { createVertexAnthropic } from "@ai-sdk/google-vertex/anthropic"
import { createOpenAI } from "@ai-sdk/openai"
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
  npm?: string
  links?: boolean | ((id: string) => boolean)
  more?: (r: Random) => string[]
  schema?: (r: Random) => Fields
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

const logprobs = [{ token: "a", logprob: -0.5, top_logprobs: [{ token: "b", logprob: -1 }] }]

const chat = (r: Random) => {
  const stream = compatible(r)
  const odd = r.pick([
    { choices: [{ index: 0, delta: { content: "a", refusal: r.pick(["no", ""]) }, logprobs: { content: logprobs } }] },
    { choices: [{ index: 0, delta: { annotations: [{ type: "url_citation", url_citation: {} }] } }] },
    { choices: [{ index: 0, delta: { role: "user" } }] },
    { choices: [], usage: { prompt_tokens: 5, prompt_tokens_details: { cache_write_tokens: 2 } } },
    { error: { message: "slow", type: "rate_limit_error" } },
    { error: { message: "off" } },
  ])
  const flat = stream.replaceAll('"choices":[{', '"choices":[{"index":0,')
  return r.chance(0.3) ? `data: ${JSON.stringify(odd)}\n\n${flat}` : flat
}

const responses = (r: Random) => {
  const blank = <T>(value: T) => r.pick([undefined, null, value])
  const phase = () => r.pick([undefined, null, "commentary", "final_answer"])
  const usage = () =>
    r.pick([
      undefined,
      null,
      { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      {
        input_tokens: 100,
        input_tokens_details: { cached_tokens: blank(60), cache_write_tokens: blank(7), more: 1 },
        output_tokens: 20,
        output_tokens_details: r.pick([null, {}, { reasoning_tokens: 4 }]),
      },
    ])
  const response = () => ({
    usage: usage(),
    incomplete_details: r.pick([undefined, null, null, null, { reason: "max_output_tokens" }]),
    service_tier: blank("default"),
    reasoning: r.pick([undefined, null, { effort: "low" }, { context: "auto" }]),
    prompt_cache_diagnostics: r.some(0.1, () => ({ type: "miss", reason: blank("new"), other: 1 })),
  })
  const event = (type: string, value: Fields | object) => ({ type: `response.${type}`, sequence_number: 3, ...value })
  const item = (output_index: number, added: object, done: object, middle: unknown[]) => [
    ...(r.chance(0.97) ? [event("output_item.added", { output_index, item: added })] : []),
    ...middle,
    ...(r.chance(0.95) ? [event("output_item.done", { output_index, item: { ...added, ...done } })] : []),
  ]
  const call = (index: number, name: string, input: string) => {
    const cut = r.count(input.length)
    const added = {
      type: "function_call",
      id: `fc_${index}`,
      call_id: r.pick([`call_${index}`, `call_${index}`, "call_same"]),
      name,
      arguments: "",
      async: r.some(0.1, () => r.pick([null, true])),
      namespace: r.some(0.1, () => r.pick([null, "space"])),
    }
    const delta = (text: string) =>
      event("function_call_arguments.delta", { item_id: added.id, output_index: index, delta: text })
    const middle = r.chance(0.9) ? [delta(input.slice(0, cut)), delta(input.slice(cut))] : []
    if (r.chance(0.5))
      middle.push(event("function_call_arguments.done", { item_id: added.id, output_index: index, arguments: input }))
    return item(index, added, { status: "completed", arguments: input }, middle)
  }
  const block = (index: number): unknown[] => {
    const id = r.pick([`item_${index}`, `item_${index}`, `item_${index}`, "item_same"])
    return r.pick<() => unknown[]>([
      () =>
        item(
          index,
          { type: "message", id, role: "assistant", content: [], phase: phase() },
          { phase: phase() },
          r.list(4, () =>
            r.pick([
              event("output_text.delta", { item_id: id, delta: r.pick(texts), logprobs: blank(logprobs) }),
              event("output_text.delta", { item_id: id, delta: r.pick(texts) }),
              event("refusal.delta", { item_id: id, delta: r.pick(["no", ""]) }),
              event("refusal.done", { item_id: id, refusal: "no" }),
              event("output_text.done", { item_id: id, text: "x" }),
            ]),
          ),
        ),
      () => {
        const summaries = Array.from({ length: r.count(3) }, (_, summary_index) => [
          event("reasoning_summary_part.added", { item_id: id, summary_index, part: {} }),
          ...r.list(2, () =>
            event("reasoning_summary_text.delta", { item_id: id, summary_index, delta: r.pick(texts) }),
          ),
          ...(r.chance(0.9) ? [event("reasoning_summary_part.done", { item_id: id, summary_index })] : []),
        ]).flat()
        return [
          event("output_item.added", {
            output_index: index,
            item: { type: "reasoning", id, summary: [], encrypted_content: blank("start") },
          }),
          ...summaries,
          ...(r.chance(0.95)
            ? [
                event("output_item.done", {
                  output_index: index,
                  item: { type: "reasoning", id, summary: [], encrypted_content: blank("secret") },
                }),
              ]
            : []),
        ]
      },
      ...Array.from(
        { length: 2 },
        () => () =>
          call(
            index,
            r.pick(["read", "Read", "list", "missing"]),
            r.pick(['{"path":"a","n":1.50}', "", "{broken", '{"b":[1,{"c":null}]}', '{"path":"é"}']),
          ),
      ),
      () =>
        call(
          index,
          "parallel",
          r.pick([
            JSON.stringify({
              tool_uses: [
                { recipient_name: "functions.read", parameters: { path: "a" } },
                { recipient_name: r.pick(["functions.read", "functions.gone", "read"]), parameters: { n: 1 } },
              ],
            }),
            '{"tool_uses":[]}',
            "{broken",
            "",
          ]),
        ),
      () => {
        const id = `ct_${index}`
        const added = {
          type: "custom_tool_call",
          id,
          call_id: `cu_${index}`,
          name: r.pick(["read", "gone"]),
          input: "",
        }
        const delta = event("custom_tool_call_input.delta", { item_id: id, output_index: index, delta: "raw" })
        return item(index, added, { status: "completed", input: "raw" }, [delta])
      },
      () =>
        item(index, { type: "compaction", id, encrypted_content: blank("sum") }, { encrypted_content: "summary" }, []),
      () => item(index, { type: "surprise", id }, {}, []),
    ])()
  }
  const cited = (index: number) => {
    const id = `cited_${index}`
    return item(
      index,
      { type: "message", id, phase: phase() },
      {},
      r.list(4, () =>
        event("output_text.annotation.added", {
          item_id: id,
          annotation: r.pick([
            { type: "url_citation", start_index: 0, end_index: 2, url: "https://a.test", title: "A", extra: 1 },
            { type: "file_citation", file_id: "f", filename: "f.txt", index: 1 },
            {
              type: "container_file_citation",
              container_id: "c",
              file_id: "f",
              filename: "f",
              start_index: 0,
              end_index: 1,
            },
            { type: "file_path", file_id: "f", index: 0 },
          ]),
        }),
      ),
    )
  }
  const chunks: unknown[] = []
  if (r.chance(0.95)) {
    chunks.push(
      event("created", { response: { id: "resp_1", created_at: 1, model: "m", service_tier: blank("auto") } }),
    )
    chunks.push(event("in_progress", { response: {} }))
  }
  const blocks = r.count(4)
  for (let index = 0; index < blocks; index++) chunks.push(...block(index))
  if (r.chance(0.2)) chunks.push(...cited(blocks))
  const failure = () => ({
    code: r.pick([
      undefined,
      null,
      "server_error",
      "rate_limit_exceeded",
      "insufficient_quota",
      "context_length_exceeded",
      "invalid_prompt",
      "429",
      "server_is_overloaded",
    ]),
    message: r.pick(["Went wrong", "", "Your input exceeds the context window of this model"]),
  })
  const broken = () =>
    r.pick<unknown>([
      { type: "error", sequence_number: 2, ...failure(), param: blank("p") },
      { type: "error", sequence_number: 2, error: { type: "invalid_request_error", ...failure() } },
      { type: "error", message: "no number" },
      event("failed", { response: { ...response(), error: failure() } }),
      event("failed", { response: { ...response(), error: null } }),
    ])
  if (r.chance(0.92)) chunks.push(event(r.pick(["completed", "completed", "incomplete"]), { response: response() }))
  else if (r.chance(0.5)) chunks.push(broken())
  if (r.chance(0.2))
    chunks.splice(
      r.pick([0, 1, r.count(chunks.length)]),
      0,
      r.pick([
        broken(),
        broken(),
        broken(),
        event("output_text.delta", { item_id: "lost", delta: "x" }),
        event("output_text.delta", { item_id: "lost", delta: 5 }),
        event("reasoning_summary_text.delta", { item_id: "lost", summary_index: 0, delta: "x" }),
        event("reasoning_summary_part.added", { item_id: "lost", summary_index: 1 }),
        event("output_item.added", { output_index: 0 }),
        event("output_item.done", { output_index: 0, item: { type: "function_call", id: "f" } }),
        event("surprise", {}),
        { choices: [{ index: 0, delta: { content: "chat" } }] },
        "odd",
        null,
      ]),
    )
  return framed(r, chunks, (end) => `data: [DONE]${end}`)
}

const openaiOptions = (r: Random): Fields =>
  Object.assign(
    {},
    ...r.list(4, () =>
      r.pick<Fields>([
        { store: r.pick([true, true, false, null]) },
        { reasoningEffort: r.pick(["none", "minimal", "low", "xhigh", "max"]) },
        { reasoningSummary: r.pick(["auto", null]), reasoningMode: r.pick(["pro", "standard"]) },
        { reasoningContext: "all_turns", reasoningEffortUpdate: "high" },
        { forceReasoning: r.chance(0.5) },
        { include: r.pick<Json>([null, [], ["message.output_text.logprobs"], ["file_search_call.results"], ["odd"]]) },
        { logprobs: r.pick([true, false, 1, 20, 21]) },
        { conversation: r.pick(["conv_1", null]) },
        { previousResponseId: "resp_0" },
        { promptCacheOptions: r.pick<Fields>([{}, { mode: "explicit", ttl: "30m" }]) },
        { promptCacheOptions: { comparisonResponseId: "resp_9", prewarm: true } },
        { promptCacheRetention: r.pick(["24h", null]), promptCacheKey: "k" },
        { serviceTier: r.pick(["flex", "priority", "fast", "auto", null]) },
        { maxToolCalls: 3, parallelToolCalls: r.pick([true, false, null]), instructions: "be brief" },
        { metadata: { a: "b" }, safetyIdentifier: "s", user: "u", truncation: r.pick(["auto", "disabled"]) },
        { textVerbosity: r.pick(["low", "high", null]) },
        { systemMessageMode: r.pick(["system", "developer", "remove"]) },
        { contextManagement: r.pick<Json>([[], null, [{ type: "compaction", compactThreshold: 1000 }]]) },
        { allowedTools: r.pick<Fields>([{ toolNames: ["read"] }, { toolNames: ["gone"], mode: "required" }]) },
        { passThroughUnsupportedFiles: true },
        { logitBias: { "50256": -100 }, maxCompletionTokens: 900, prediction: { type: "content", content: "x" } },
      ]),
    ),
  )

const openaiIds = [
  "gpt-6.1",
  "gpt-6-sol",
  "gpt-6-luna",
  "gpt-5",
  "gpt-5-nano",
  "gpt-5-chat-latest",
  "gpt-5.1",
  "gpt-5.2-codex",
  "gpt-4o",
  "gpt-4o-search-preview",
  "o1",
  "o3-mini",
  "o4-mini",
  "deployment",
]

const signature = (r: Random) => r.pick([undefined, undefined, null, "", "sig"])

const google = (r: Random) => {
  const partial = () => ({
    jsonPath: r.pick(["$.path", "$.path", "$.list[0]", "$.list[1].name", "$.list[]", "$.deep.a.b", "$.deep", "$", "n"]),
    ...r.pick([
      { stringValue: r.pick(texts) },
      { stringValue: r.pick(texts), willContinue: true },
      { numberValue: r.pick([1.5, 0]) },
      { boolValue: false },
      { nullValue: "NULL_VALUE" },
      { willContinue: r.pick([true, false, undefined]) },
    ]),
  })
  const id = () => r.pick([undefined, null, "call_1", "call_2"])
  const part = () => {
    const thoughtSignature = signature(r)
    return r.pick<() => unknown>([
      () => ({ text: r.pick(texts), thoughtSignature }),
      () => ({ text: r.pick(texts), thought: r.pick([true, true, false, null]), thoughtSignature }),
      () => ({
        functionCall: {
          id: id(),
          name: r.pick(["read", "Read", "list", "missing"]),
          args: r.pick([{ path: "a", "2": 1, n: 1.5 }, {}, null, undefined, '{"path":"b"}', "{broken"]),
          willContinue: r.pick([undefined, undefined, null, false, true]),
        },
        thoughtSignature,
      }),
      () => ({
        functionCall: {
          id: id(),
          name: r.pick(["read", "read", null, undefined]),
          partialArgs: r.list(3, partial),
          willContinue: r.pick([undefined, false, true, true]),
        },
        thoughtSignature,
      }),
      () => ({ functionCall: { partialArgs: r.list(3, partial), willContinue: r.pick([undefined, true]) } }),
      () => ({ functionCall: {} }),
      () => ({ inlineData: { mimeType: "image/png", data: "AAAA" }, thought: r.pick([undefined, true]) }),
      () => ({ functionCall: { id: 5 }, text: "odd" }),
      () => ({ somethingNew: 1 }),
    ])()
  }
  const details = () =>
    r.pick([undefined, null, r.list(2, () => ({ modality: r.pick(["TEXT", "IMAGE"]), tokenCount: 3, more: 1 }))])
  const usage = () => ({
    promptTokenCount: r.pick([undefined, null, 10]),
    candidatesTokenCount: r.pick([undefined, 4, 0]),
    thoughtsTokenCount: r.pick([undefined, null, 6]),
    cachedContentTokenCount: r.pick([undefined, 5]),
    totalTokenCount: r.pick([undefined, 20]),
    serviceTier: r.pick([undefined, "flex"]),
    promptTokensDetails: details(),
    candidatesTokensDetails: details(),
    newer: { a: [null] },
  })
  const rating = () => ({ category: "HARM", probability: r.pick([null, "LOW"]), blocked: false, more: 1 })
  const grounding = () => ({
    webSearchQueries: r.pick([null, ["q"]]),
    searchEntryPoint: r.some(0.3, () => ({ renderedContent: "<b>", sdkBlob: "x" })),
    groundingChunks: r.list(3, () =>
      r.pick([
        { web: { uri: "https://a.test", title: null } },
        { maps: { uri: null, placeId: "p" } },
        { retrievedContext: { uri: "gs://a/b.pdf", fileSearchStore: "s" } },
        { image: { sourceUri: "https://b.test", imageUri: "i" } },
      ]),
    ),
    groundingSupports: r.some(0.3, () => [{ segment: { endIndex: 3 }, confidenceScores: [0.5], more: 1 }]),
    retrievalMetadata: r.pick([undefined, null, {}, { webDynamicRetrievalScore: 0.5, more: 1 }]),
  })
  const chunk = (finishReason?: string | null) => ({
    responseId: r.pick([undefined, null, "resp"]),
    candidates: r.pick([
      ...Array.from({ length: 12 }, () => [
        {
          content: r.pick([
            undefined,
            null,
            {},
            { parts: null },
            ...Array.from({ length: 12 }, () => ({ role: "model", parts: r.list(3, part) })),
          ]),
          finishReason,
          finishMessage: r.some(0.1, () => "because"),
          continuationToken: r.some(0.2, () => "more"),
          safetyRatings: r.some(0.2, () => r.list(2, rating)),
          groundingMetadata: r.some(0.1, grounding),
          urlContextMetadata: r.some(0.1, () => ({
            urlMetadata: r.pick([null, [{ retrievedUrl: "u", urlRetrievalStatus: "ok" }]]),
          })),
          index: 0,
        },
      ]),
      undefined,
      null,
      [],
    ]),
    usageMetadata: r.pick([undefined, null, usage(), usage()]),
    promptFeedback: r.some(0.06, () => ({
      blockReason: r.pick([null, "", "BLOCK_REASON_UNSPECIFIED", "SAFETY"]),
      safetyRatings: r.some(0.5, () => [rating()]),
    })),
    modelVersion: "m",
  })
  const problem = () => ({
    error: {
      code: r.pick([503, 429, 400, null, null]),
      message: r.pick(["Overloaded", "The input token count exceeds the maximum number of tokens allowed"]),
      status: r.pick(["UNAVAILABLE", "INVALID_ARGUMENT", "RESOURCE_EXHAUSTED", "ODD"]),
      details: r.some(0.5, () => [{ a: 1 }]),
    },
  })
  const chunks: unknown[] = r.list(6, () => chunk(r.pick([undefined, null])))
  if (r.chance(0.9))
    chunks.push(
      chunk(
        r.pick([
          "STOP",
          "STOP",
          "STOP",
          "STOP",
          "MAX_TOKENS",
          "CONTINUATION",
          "SAFETY",
          "SPII",
          "MALFORMED_FUNCTION_CALL",
          "OTHER",
          "",
        ]),
      ),
    )
  if (r.chance(0.2)) chunks.push(chunk())
  if (r.chance(0.08)) chunks.splice(r.count(chunks.length), 0, problem())
  if (r.chance(0.04))
    chunks.splice(
      r.count(chunks.length),
      0,
      r.pick([{ candidates: 5 }, { error: { message: "no code" } }, "text", null]),
    )
  return framed(r, chunks, () => "")
}

const googleOptions = (r: Random): Fields =>
  Object.fromEntries(
    r.list(3, () =>
      r.pick<[string, Json]>([
        ["responseModalities", ["TEXT", r.pick(["IMAGE", "TEXT"])]],
        ["thinkingConfig", { thinkingBudget: 10, includeThoughts: true, more: 1 }],
        ["thinkingConfig", { thinkingLevel: r.pick(["high", "max"]) }],
        ["cachedContent", "cache/1"],
        ["structuredOutputs", false],
        ["safetySettings", [{ category: "HARM_CATEGORY_HARASSMENT", threshold: "OFF", more: 1 }]],
        ["threshold", r.pick(["BLOCK_NONE", "ODD"])],
        ["audioTimestamp", r.chance(0.5)],
        ["labels", { "2": "b", a: "c" }],
        ["mediaResolution", "MEDIA_RESOLUTION_LOW"],
        ["imageConfig", { imageSize: "2K", aspectRatio: "1:1" }],
        [
          "imageConfig",
          { imageSize: "2K", personGeneration: "ALLOW_ALL", imageOutputOptions: { compressionQuality: 5 } },
        ],
        ["retrievalConfig", { latLng: { latitude: 1, longitude: 2 } }],
        ["retrievalConfig", {}],
        ["streamFunctionCallArguments", r.chance(0.7)],
        ["serviceTier", r.pick(["flex", "priority"])],
        ["continuationToken", "earlier"],
        ["sharedRequestType", "priority"],
        ["requestType", "shared"],
      ]),
    ),
  )

const googleSchema = (r: Random): Fields => {
  const refs = ["#/$defs/a", "#/$defs/a", "#/$defs/b", "#/definitions/c", "#/$defs/x~1y%20z"]
  const node = (depth: number): Json => {
    const inner = () => (depth > 2 ? { type: "string" } : node(depth + 1))
    const enums = r.pick<Json[]>([["a", "b"], ["a", "b"], [1, 2.5], [1, 2], [true], [null], ["a", null], ["a", 1], []])
    const type = r.pick<Json>(["string", "integer", ["string", "null"], ["string", "number"], ["null"], "boolean"])
    return tidy<Json>(
      r.pick<() => unknown>([
        () => ({ type: "string", description: r.pick(["", "d"]), minLength: r.pick([undefined, 1]), format: "date" }),
        () => ({ type: r.pick<Json>([type, "number"]), default: 1 }),
        () => ({
          type: "object",
          description: r.pick([undefined, "d"]),
          additionalProperties: r.pick([undefined, true]),
        }),
        () => ({
          type: "object",
          properties: { "10": inner(), z: inner(), "2": inner() },
          required: r.pick([[], ["z"]]),
        }),
        () => ({ type: "array", items: r.pick<() => unknown>([inner, inner, () => [inner(), inner()]])() }),
        () => ({ anyOf: [inner(), ...r.list(2, inner), ...r.list(1, () => ({ type: "null" }))], description: "any" }),
        () => ({ oneOf: [inner()], allOf: r.some(0.5, () => [inner()]) }),
        () => (r.chance(0.4) ? { $ref: r.pick(refs), description: r.pick([undefined, "beside"]) } : { type: "null" }),
        () => (r.chance(0.6) ? { type, enum: ["a", "b"] } : { enum: ["x", null], type: undefined }),
        () => (r.chance(0.15) ? { type: r.pick([type, undefined]), enum: enums } : { type: "integer", enum: [1, 2] }),
        () => ({ const: r.pick([null, "one", 4, true]) }),
        () => r.pick([true, false, {}]),
      ])(),
    )
  }
  const loop = r.chance(0.05) ? { type: "object", properties: { next: { $ref: "#/$defs/b" } } } : node(1)
  return tidy({
    type: "object",
    properties: r.pick([{}, { path: node(0) }, { path: node(0), "7": node(0) }]),
    required: r.pick([undefined, ["path"]]),
    $defs: r.some(0.95, () => ({
      a: { type: "string", description: "shared" },
      b: loop,
      "x/y z": { type: "array", items: { $ref: "#/$defs/a" } },
    })),
    definitions: { c: r.pick([true, false, { $ref: "#/$defs/a" }]) },
  })
}

const googleAuthOptions = { authClient: { getAccessToken: async () => ({ token: "token" }) } as never }

const googleIds = [
  "gemini-2.0-flash",
  "gemini-2.5-pro",
  "gemini-3-pro-preview",
  "gemini-3.5-flash",
  "Gemini-4-argon",
  "gemini-flash-latest",
  "gemini-pro",
  "gemini-robotics-er-1.5-preview",
  "tuned/gemini-3-flash",
  "tuned/gemini-2",
  "gemma-3-27b-it",
  "Gemma-3n",
  "learnlm",
]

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
  "@ai-sdk/openai": {
    create: (model, settings) => createOpenAI({ name: model.providerID, ...settings }).responses(model.api.id),
    stream: responses,
    options: openaiOptions,
    ids: openaiIds,
    links: true,
    weight: 5,
    stop: 'data: {"type":"response.completed","response":{}}\n\n',
  },
  "@ai-sdk/azure": {
    create: (model, settings) => createAzure(settings).responses(model.api.id),
    stream: responses,
    options: openaiOptions,
    ids: openaiIds,
    links: true,
    weight: 2,
    stop: 'data: {"type":"response.completed","response":{}}\n\n',
  },
  "@ai-sdk/azure chat": {
    npm: "@ai-sdk/azure",
    create: (model, settings) => createAzure(settings).chat(model.api.id),
    stream: chat,
    options: openaiOptions,
    ids: openaiIds,
    weight: 2,
    stop: 'data: {"choices":[{"index":0,"finish_reason":"stop"}]}\n\n',
  },
  "@ai-sdk/google": {
    create: (model, settings) =>
      createGoogleGenerativeAI({ name: model.providerID, ...settings }).languageModel(model.api.id),
    stream: google,
    more: (r) => r.list(2, () => google(r)),
    options: googleOptions,
    ids: googleIds,
    links: (id) => /(^|\/)gemini-/.test(id) && !/(^|\/)gemini-2\.0/.test(id),
    schema: googleSchema,
    weight: 5,
    stop: 'data: {"candidates":[{"finishReason":"STOP"}]}\n\n',
  },
  "@ai-sdk/google-vertex": {
    create: (model, settings) => createVertex(settings).languageModel(model.api.id),
    stream: google,
    more: (r) => r.list(2, () => google(r)),
    options: googleOptions,
    ids: googleIds,
    links: true,
    schema: googleSchema,
    weight: 3,
    stop: 'data: {"candidates":[{"finishReason":"STOP"}]}\n\n',
  },
  "@ai-sdk/google-vertex/anthropic": {
    create: (model, { apiKey: _, ...settings }) =>
      createVertexAnthropic({ ...settings, googleAuthOptions }).languageModel(model.api.id),
    stream: anthropic,
    options: anthropicOptions,
    ids: [
      "claude-sonnet-5-5",
      "claude-opus-4-6",
      "claude-sonnet-4-5@20250929",
      "claude-3-5-sonnet@20240620",
      "claude-later",
    ],
    weight: 2,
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

async function toolsOf(names: string[], schema?: Fields) {
  return Promise.all(
    names
      .filter((name) => name !== "invalid")
      .map(async (name) => ({
        name,
        description: schemas[name]!.description,
        inputSchema:
          name === "read" && schema
            ? schema
            : await (schemas[name]!.inputSchema as ReturnType<typeof jsonSchema>).jsonSchema,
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
    const model = modelOf(r, service.npm ?? npm)
    if (service.ids && r.chance(0.7)) model.api.id = r.pick(service.ids)
    const stored = JSON.parse(
      JSON.stringify(thread(r, model))
        .replaceAll("https://example.com/a.pdf", (link) =>
          (typeof service.links === "function" ? service.links(model.api.id) : service.links)
            ? link
            : "data:application/pdf;base64,JVBERi0=",
        )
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
      tools: [],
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
      more: service.more?.(r),
    }
    input.schema = service.schema?.(r)
    input.tools = await toolsOf(available, input.schema)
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
    const line = JSON.stringify({ npm, input, output: steady(await run(service, input)) })
    write(line.replace(/\\ud[89a-f][0-9a-f]{2}/g, "\ufffd"))
  }
}

type Input = {
  model: Provider.Model
  messages: ModelMessage[]
  options: Fields
  settings: Fields
  schema?: Fields
  tools: unknown[]
  known: string[]
  choice?: "required" | "none"
  params: { temperature?: number; topP?: number; topK?: number; most: number }
  includeUsage: boolean
  beta?: string
  stream: string
  more?: string[]
  status?: number
}

async function run(service: Service, input: Input) {
  const sent: { url?: string; headers?: Fields; body?: unknown; again?: unknown[] } = {}
  const reply = async (url: unknown, init?: RequestInit) => {
    if (sent.body !== undefined) {
      sent.again = [...(sent.again ?? []), init?.body]
      return new Response(input.more?.[sent.again.length - 1] ?? "", {
        headers: { "content-type": "text/event-stream" },
      })
    }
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
    tools: Object.fromEntries(
      input.known.map((name) => [
        name,
        name === "read" && input.schema
          ? tool({ description: "Read é", inputSchema: jsonSchema(input.schema) })
          : schemas[name]!,
      ]),
    ),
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

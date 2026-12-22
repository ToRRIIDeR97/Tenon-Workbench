import type { StreamCase } from "./decode-stream"

export const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let value = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value
  return ((value ^ (value >>> 14)) >>> 0) / 4294967296
}

const TEXTS = ["", "a", "Hi ", "\n", "é", "😀", "\u2028", "<b>", "\ud83d", "0"]
const ARGUMENTS = [
  "",
  "{",
  "}",
  '{"a":1}',
  '"a":',
  "1",
  ',"b":[2.50,1e3]',
  "{}",
  '{"b":1,"2":2,"1":3}',
  '"\\ud83d"',
  " ",
]
const ERRORS = [
  "",
  "prompt is too long",
  "Rate limit: prompt is too long",
  "exceeds the model's maximum context length of 1,000 tokens",
  "exceeds maximum context length (12)",
  "input length and max_tokens exceed context length",
  "Input length 5 exceeds the context length",
  "INPUT TOKEN COUNT (5) exceeds the maximum",
  "input token count\nexceeds the maximum",
  "413 (no body)",
  "400 status code (no body)",
  "x 400 (no body)",
  "service unavailable: too many tokens",
  "too many tokens",
  "context_length_exceeded",
  "busy",
  "request_too_large",
  "Input is too long for requested model",
  "exceeds the context window",
  "tokens in request more than max tokens allowed",
  "maximum prompt length is 9",
  "Please reduce the length of the messages",
  "maximum context length is 9 tokens",
  "exceeds the maximum allowed input length of 1,000 token",
  "input (9 tokens) is longer than the models context length (8 tokens)",
  "exceeds the limit of 9",
  "exceeds the available context size",
  "greater than the context length",
  "context window exceeds limit",
  "exceeded model token limit",
  "context length exceeded",
  "request entity too large",
  "context length is only 9 tokens",
  "prompt too long; exceeded max context length",
  "too large for model with 9 maximum context length",
  "prompt has 9,000 tokens, but the configured context size is 8,000 tokens",
  "model_context_window_exceeded",
  "token limit exceeded",
  "too many requests: token limit exceeded",
  "maximum context length is many tokens",
]
export const generatedStreams = () =>
  ["anthropic-messages", "gemini", "openai-chat", "openai-responses", "bedrock-converse"].flatMap((protocol) =>
    Array.from({ length: 25 }, (_, seed) => generateStream(protocol, seed)),
  )

const summary = (type: string, index: number) => ({
  type: `response.reasoning_summary_part.${type}`,
  item_id: "rs",
  summary_index: index,
})

export const fixedStreams = (): StreamCase[] => [
  ...ERRORS.map((message, index) => ({
    name: `error#${index}`,
    protocol: "openai-responses",
    frames: [JSON.stringify({ type: "error", message })],
  })),
  ...[true, false].flatMap((store) =>
    [[summary("added", 1)], []].map((added, index) => ({
      name: `summaries/${store}#${index}`,
      protocol: "openai-responses",
      store,
      frames: [
        { type: "response.output_item.added", item: { type: "reasoning", id: "rs", encrypted_content: "e" } },
        summary("done", 0),
        ...added,
        { type: "response.output_item.done", item: { type: "reasoning", id: "rs", encrypted_content: "f" } },
        { type: "response.completed", response: { id: "r" } },
      ].map((frame) => JSON.stringify(frame)),
    })),
  ),
  {
    name: "signatures of reused blocks",
    protocol: "bedrock-converse",
    frames: [
      ...["a", "b"].map((signature) => ({
        contentBlockDelta: { contentBlockIndex: 0, delta: { reasoningContent: { text: "Hi", signature } } },
      })),
      { contentBlockStop: { contentBlockIndex: 0 } },
      { contentBlockDelta: { contentBlockIndex: 0, delta: { reasoningContent: { text: "Hi" } } } },
      { contentBlockStop: { contentBlockIndex: 0 } },
    ].map((frame) => JSON.stringify(frame)),
  },
  {
    name: "negative usage",
    protocol: "bedrock-converse",
    frames: [JSON.stringify({ metadata: { usage: { inputTokens: -1 } } })],
  },
  {
    name: "throttled",
    protocol: "bedrock-converse",
    frames: [JSON.stringify({ throttlingException: { message: "prompt is too long" } })],
  },
  {
    name: "tool calls out of order",
    protocol: "openai-chat",
    frames: [
      {
        choices: [
          {
            delta: {
              tool_calls: [2, 0, 1].map((index) => ({
                index,
                id: `call_${index}`,
                function: { name: "tool", arguments: "{}" },
              })),
            },
          },
        ],
      },
      { choices: [{ finish_reason: "tool_calls" }] },
    ].map((frame) => JSON.stringify(frame)),
  },
]

const IDS = ["a", "b", "7", "", "rs_1"]
const NUMBERS = [0, 1, 2, 10, 2.5, -1, 1200]
const JUNK = [null, "", "x", 0, 3, -2.5, true, false, [], {}, [1], { type: "text" }]

export const generateStream = (protocol: string, seed: number): StreamCase => {
  const next = random(seed)
  const pick = <T>(items: ReadonlyArray<T>) => items[Math.floor(next() * items.length)]!
  const some = (chance: number) => next() < chance
  const maybe = (name: string, value: () => unknown, chance = 0.7) => (some(chance) ? { [name]: value() } : {})
  const text = () => pick(TEXTS)
  const usual = pick(IDS.filter((id) => id !== ""))
  const id = () => (some(0.75) ? usual : pick(IDS))
  const focus = pick([undefined, "reasoning", "function_call"])
  const index = () => pick(some(0.9) ? [0, 1, 2] : NUMBERS)
  const count = () => pick(NUMBERS)
  const nullable = (value: () => unknown) => (some(0.15) ? null : value())

  const anthropicUsage = () => ({
    ...maybe("output_tokens", count),
    ...maybe("cache_read_input_tokens", () => nullable(count)),
    ...maybe("input_tokens", count),
    ...maybe("cache_creation_input_tokens", () => nullable(count)),
    ...maybe("service_tier", text, 0.2),
  })
  const anthropic = () =>
    pick([
      () => ({ type: "message_start", message: { ...maybe("usage", anthropicUsage) } }),
      () => ({
        type: "content_block_start",
        ...maybe("index", index, 0.9),
        content_block: {
          type: pick([
            "text",
            "thinking",
            "tool_use",
            "tool_use",
            "server_tool_use",
            "web_search_tool_result",
            "code_execution_tool_result",
            "web_fetch_tool_result",
            "other",
          ]),
          ...maybe("id", id),
          ...maybe("name", id),
          ...maybe("text", text),
          ...maybe("thinking", text),
          ...maybe("tool_use_id", id),
          ...maybe("content", () => pick([...JUNK, { type: "web_search_tool_result_error", code: 1 }])),
        },
      }),
      ...Array(3).fill(() => ({
        type: "content_block_delta",
        ...maybe("index", index, 0.9),
        delta: {
          type: pick(["text_delta", "thinking_delta", "signature_delta", "input_json_delta", "other"]),
          ...maybe("text", text, 0.9),
          ...maybe("thinking", text, 0.9),
          ...maybe("signature", text),
          ...maybe("partial_json", () => pick(ARGUMENTS), 0.9),
        },
      })),
      () => ({ type: "content_block_stop", ...maybe("index", index, 0.9) }),
      () => ({
        type: "message_delta",
        delta: {
          ...maybe("stop_reason", () =>
            nullable(() =>
              pick(["end_turn", "stop_sequence", "pause_turn", "max_tokens", "tool_use", "refusal", "other"]),
            ),
          ),
          ...maybe("stop_sequence", () => nullable(text), 0.4),
        },
        ...maybe("usage", anthropicUsage),
      }),
      () => ({ type: "message_stop" }),
      () => ({
        type: "error",
        ...maybe("error", () => ({ ...maybe("type", id), ...maybe("message", () => pick(ERRORS)) }), 0.9),
      }),
    ])()

  const chat = () => ({
    id: "chunk",
    choices: some(0.1)
      ? []
      : [
          {
            ...maybe(
              "delta",
              () =>
                nullable(() => ({
                  ...maybe("content", () => nullable(text), 0.5),
                  ...maybe("reasoning_content", () => nullable(text), 0.4),
                  ...maybe(
                    "tool_calls",
                    () =>
                      nullable(() =>
                        Array.from({ length: pick([0, 1, 1, 2]) }, () => ({
                          index: index(),
                          ...maybe("id", () => nullable(id), 0.8),
                          ...maybe(
                            "function",
                            () =>
                              nullable(() => ({
                                ...maybe("name", () => nullable(id), 0.8),
                                ...maybe("arguments", () => nullable(() => pick(ARGUMENTS)), 0.8),
                              })),
                            0.95,
                          ),
                        })),
                      ),
                    0.4,
                  ),
                })),
              0.95,
            ),
            ...maybe(
              "finish_reason",
              () => pick([null, "", "stop", "length", "content_filter", "tool_calls", "function_call", "other"]),
              0.3,
            ),
          },
        ],
    ...maybe(
      "usage",
      () =>
        nullable(() => ({
          ...maybe("total_tokens", count),
          ...maybe("prompt_tokens", count),
          ...maybe("completion_tokens", count),
          ...maybe("prompt_tokens_details", () => nullable(() => maybe("cached_tokens", count))),
          ...maybe("completion_tokens_details", () => nullable(() => maybe("reasoning_tokens", count))),
        })),
      0.3,
    ),
  })

  const gemini = () => ({
    ...maybe(
      "candidates",
      () =>
        Array.from({ length: pick([0, 1, 1, 1, 2]) }, () => ({
          ...maybe(
            "content",
            () => ({
              role: some(0.98) ? pick(["user", "model"]) : "other",
              parts: Array.from({ length: pick([0, 1, 2, 3]) }, () => ({
                ...maybe("text", text, 0.6),
                ...maybe("thought", () => some(0.6), 0.5),
                ...maybe("thoughtSignature", text, 0.4),
                ...maybe("functionCall", () => ({ name: id(), ...maybe("args", () => pick(JUNK), 0.97) }), 0.5),
                inlineData: { mimeType: "image/png", data: "AA==" },
              })),
            }),
            0.9,
          ),
          ...maybe(
            "finishReason",
            () => pick(["", "STOP", "MAX_TOKENS", "SAFETY", "SPII", "MALFORMED_FUNCTION_CALL", "other"]),
            0.3,
          ),
        })),
      0.95,
    ),
    ...maybe(
      "usageMetadata",
      () => ({
        ...maybe("promptTokenCount", count),
        ...maybe("candidatesTokenCount", count),
        ...maybe("totalTokenCount", count),
        ...maybe("thoughtsTokenCount", count),
        ...maybe("cachedContentTokenCount", count),
      }),
      0.3,
    ),
  })

  const responses = () => {
    const type = pick([
      "response.created",
      ...Array(3).fill("response.output_text.delta"),
      "response.reasoning_text.delta",
      "response.reasoning_summary.delta",
      ...Array(3).fill("response.reasoning_summary_text.delta"),
      "response.reasoning_summary_text.done",
      ...Array(focus === "reasoning" ? 9 : 2).fill("response.reasoning_summary_part.added"),
      ...Array(focus === "reasoning" ? 9 : 2).fill("response.reasoning_summary_part.done"),
      ...Array(5).fill("response.output_item.added"),
      ...Array(focus === "function_call" ? 9 : focus === "reasoning" ? 0 : 1).fill(
        "response.function_call_arguments.delta",
      ),
      ...Array(5).fill("response.output_item.done"),
      "error",
      ...(some(0.3) ? ["response.completed", "response.incomplete", "response.failed"] : []),
    ])
    return {
      type,
      ...maybe("delta", () => pick(type.includes("arguments") ? ARGUMENTS : TEXTS), 0.95),
      ...maybe("item_id", id, 0.9),
      ...maybe("summary_index", index),
      ...maybe(
        "item",
        () => ({
          type: pick([
            ...Array(focus === "reasoning" ? 1 : 6).fill("function_call"),
            ...Array(focus === "function_call" ? 1 : 6).fill("reasoning"),
            "message",
            "web_search_call",
            "web_search_preview_call",
            "file_search_call",
            "code_interpreter_call",
            "computer_use_call",
            "image_generation_call",
            "mcp_call",
            "local_shell_call",
          ]),
          ...maybe("arguments", () => pick(ARGUMENTS), 0.6),
          ...maybe("id", id, 0.95),
          ...maybe("call_id", id, 0.95),
          ...maybe("name", id, 0.95),
          ...maybe("action", () => pick(JUNK)),
          ...maybe("queries", () => pick(JUNK)),
          ...maybe("error", () => pick(JUNK), 0.3),
          ...maybe("code", text),
          ...maybe("server_label", text),
          ...maybe("output", () => pick(JUNK)),
          ...maybe("encrypted_content", () => nullable(text)),
          extra: 1,
        }),
        0.95,
      ),
      ...maybe("response", () => ({
        ...maybe("id", id),
        ...maybe("service_tier", () => nullable(text)),
        ...maybe("incomplete_details", () =>
          nullable(() => ({ reason: pick(["max_output_tokens", "content_filter", "other", ""]) })),
        ),
        ...maybe("usage", () =>
          nullable(() => ({
            ...maybe("total_tokens", count),
            ...maybe("input_tokens", count),
            ...maybe("output_tokens", count),
            ...maybe("input_tokens_details", () => nullable(() => maybe("cached_tokens", count))),
            ...maybe("output_tokens_details", () => nullable(() => maybe("reasoning_tokens", count))),
          })),
        ),
        ...maybe("error", () =>
          nullable(() => ({
            ...maybe("code", () => nullable(() => pick(["x", "", "context_length_exceeded"]))),
            ...maybe("message", () => nullable(() => pick(ERRORS))),
          })),
        ),
        extra: 1,
      })),
      ...maybe("code", id, 0.2),
      ...maybe("message", () => pick(ERRORS), 0.4),
    }
  }

  const failure = () => ({ message: pick(ERRORS) })
  const bedrock = () =>
    pick([
      () => ({ messageStart: { role: "assistant" } }),
      ...Array(3).fill(() => ({
        contentBlockStart: {
          contentBlockIndex: index(),
          ...maybe("start", () => maybe("toolUse", () => ({ toolUseId: id(), name: id() }), 0.9), 0.95),
        },
      })),
      ...Array(8).fill(() => ({
        contentBlockDelta: {
          contentBlockIndex: index(),
          ...maybe(
            "delta",
            () =>
              pick([
                () => ({ text: text() }),
                () => ({ toolUse: { input: pick(ARGUMENTS) } }),
                () => ({ reasoningContent: { ...maybe("text", text), ...maybe("signature", text, 0.4) } }),
                () => ({ ...maybe("text", text), toolUse: { input: pick(ARGUMENTS) } }),
              ])(),
            0.98,
          ),
        },
      })),
      ...Array(3).fill(() => ({ contentBlockStop: { contentBlockIndex: index() } })),
      () => ({
        messageStop: {
          stopReason: pick([
            "end_turn",
            "stop_sequence",
            "max_tokens",
            "tool_use",
            "content_filtered",
            "guardrail_intervened",
            "other",
          ]),
          ...maybe("additionalModelResponseFields", () => pick(JUNK)),
        },
      }),
      () => ({
        metadata: {
          ...maybe(
            "usage",
            () => ({
              ...maybe("cacheReadInputTokens", count),
              ...maybe("totalTokens", count),
              ...maybe("inputTokens", count),
              ...maybe("outputTokens", count),
              ...maybe("cacheWriteInputTokens", count),
              extra: 1,
            }),
            0.9,
          ),
          metrics: { latencyMs: 1 },
        },
      }),
      ...(some(0.3)
        ? [
            () => ({ internalServerException: failure() }),
            () => ({ modelStreamErrorException: failure() }),
            () => ({ validationException: failure() }),
            () => ({ throttlingException: failure() }),
            () => ({ serviceUnavailableException: failure() }),
            () => ({ validationException: failure(), throttlingException: failure() }),
            () => ({ other: 1 }),
          ]
        : []),
    ])()

  const damage = (value: unknown): unknown => {
    if (some(0.15)) return pick(JUNK)
    if (Array.isArray(value)) return value.map((item) => (some(0.5) ? damage(item) : item))
    if (typeof value !== "object" || value === null) return value
    const entries = Object.entries(value)
    const chosen = Math.floor(next() * entries.length)
    return Object.fromEntries(
      entries.flatMap(([key, item], at) => (at !== chosen ? [[key, item]] : some(0.3) ? [] : [[key, damage(item)]])),
    )
  }

  const events: Record<string, () => unknown> = {
    "anthropic-messages": anthropic,
    "bedrock-converse": bedrock,
    gemini,
    "openai-chat": chat,
    "openai-responses": responses,
  }
  const frames = Array.from({ length: 1 + Math.floor(next() * 20) }, () => {
    const event = events[protocol]!()
    const frame = JSON.stringify(some(0.02) ? damage(event) : event)
    return protocol !== "bedrock-converse" && some(0.003) ? frame.slice(0, -1) : frame
  })
  const store = pick([undefined, true, false])
  return {
    name: `generated/${protocol}#${seed}`,
    protocol,
    ...(protocol === "openai-responses" && store !== undefined ? { store } : {}),
    frames,
  }
}

import type { RequestCase } from "./encode-request"
import { random } from "./generate-streams"

const TEXTS = ["", "Hi", "a & <b>", "é 😀\n", "\u2028\u0007", '"quoted" \\', "0"]
const JUNK = [
  null,
  "",
  "x",
  0,
  3,
  -2.5,
  1e21,
  true,
  false,
  [],
  {},
  [1, null, [2, "a"], {}],
  { b: 1, "2": 2, "1": null },
]
const PNG = "iVBORw0KGgo="
const MEDIA: ReadonlyArray<readonly [string, string]> = [
  ["image/png", PNG],
  ["image/png", PNG],
  ["image/png", `data:image/png;base64,${PNG}`],
  ["IMAGE/PNG", "AAAA"],
  ["image/jpeg", "data:IMAGE/JPEG;base64,AA=="],
]
const BAD_MEDIA: ReadonlyArray<readonly [string, string]> = [
  ["image/svg+xml", PNG],
  ["video/mp4", "AAAA"],
  ["audio/wav", "AAAA"],
  ["image/png", ""],
  ["image/png", "AAA"],
  ["image/png", "AB=="],
  ["image/png", "AAB="],
  ["image/png", "AA-A"],
  ["image/png", "AAAA===="],
  ["image/png", "data:image/gif;base64,AAAA"],
  ["image/png", "data:image/png;charset=x;base64,AAAA"],
  ["image/png", "data:;base64,AAAA"],
  ["image/png", "data:image/png,AAAA"],
  ["image/png", "data:image/png;base64,A\nAA"],
]
const DOCUMENTS: ReadonlyArray<readonly [string, string]> = [
  ["application/pdf", "AAAA"],
  ["Text/CSV", "data:text/csv;base64,AAAA"],
  ["application/msword", "AAAA"],
  ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "AAAA"],
  ["application/vnd.ms-excel", "AAAA"],
  ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "AAAA"],
  ["text/html", "AAAA"],
  ["text/plain", "AAAA"],
  ["text/markdown", "AAAA"],
  ["image/jpg", "AAAA"],
  ["image/gif", "AAAA"],
  ["image/webp", "AAAA"],
  ["text/plain", "data:text/csv;base64,AAAA"],
  ["text/plain", "AAA"],
]
const TYPES = ["string", "number", "integer", "boolean", "null", "array", "object"]
const NAMES = ["a", "b", "1", "0"]

export const generateRequest = (protocol: string, seed: number): RequestCase => {
  const next = random(seed)
  const pick = <T>(items: ReadonlyArray<T>) => items[Math.floor(next() * items.length)]!
  const some = (chance: number) => next() < chance
  const maybe = (name: string, value: () => unknown, chance = 0.5) => (some(chance) ? { [name]: value() } : {})
  const many = <T>(max: number, make: () => T) => Array.from({ length: Math.floor(next() * (max + 1)) }, make)
  const text = () => pick(TEXTS)
  const odd = some(0.12)
  const cache = () =>
    maybe(
      "cache",
      () => ({ type: pick(["ephemeral", "persistent"]), ...maybe("ttlSeconds", () => pick([60, 3600])) }),
      0.2,
    )
  const id = () => pick(["call_1", "call_2", "ws_1"])
  const metadata = () =>
    maybe(
      "providerMetadata",
      () => ({
        ...maybe("anthropic", () => ({ signature: pick(["sig", "", 1]) })),
        ...maybe("google", () => ({ thoughtSignature: pick(["sig", "", 1]) })),
        ...(protocol === "bedrock-converse" ? { bedrock: { signature: pick(["sig", "", 1]) } } : {}),
        ...maybe("openai", () => ({
          itemId: pick(["rs_1", "rs_1", "rs_2", "", 1]),
          ...maybe("reasoningEncryptedContent", () => pick(["enc", "enc2", "", null, 1])),
        })),
      }),
      0.8,
    )

  const schema = (depth: number): any => {
    if (some(0.05)) return pick(JUNK)
    const nested = () => (depth > 0 ? schema(depth - 1) : {})
    return {
      ...maybe("type", () => (some(0.8) ? pick(TYPES) : many(3, () => pick(TYPES))), 0.8),
      ...maybe("description", text, 0.3),
      ...maybe("properties", () => Object.fromEntries(many(3, () => [pick(NAMES), nested()])), 0.4),
      ...maybe("required", () => many(3, () => pick([...NAMES, 1])), 0.3),
      ...maybe("anyOf", () => (some(0.9) ? many(3, nested) : pick(JUNK)), 0.25),
      ...maybe("oneOf", () => many(2, nested), 0.1),
      ...maybe("allOf", () => many(2, nested), 0.1),
      ...maybe("items", () => (some(0.6) ? nested() : some(0.8) ? many(3, nested) : null), 0.3),
      ...maybe("prefixItems", () => (some(0.9) ? many(2, nested) : 1), 0.1),
      ...maybe("unevaluatedItems", nested, 0.05),
      ...maybe("enum", () => many(3, () => pick(JUNK)), 0.15),
      ...maybe("const", () => pick(JUNK), 0.05),
      ...maybe("$ref", () => pick(["#/$defs/A", 1]), 0.05),
      ...maybe("additionalProperties", () => pick<unknown>([true, false, 0, "", {}, null]), 0.3),
      ...maybe("format", () => "date", 0.1),
      ...maybe("minLength", () => 1, 0.1),
    }
  }

  const media = () =>
    pick(odd && some(0.5) ? BAD_MEDIA : protocol === "bedrock-converse" && some(0.4) ? DOCUMENTS : MEDIA)
  const textPart = () => ({ type: "text", text: text(), ...cache() })
  const mediaPart = () => {
    const [mediaType, data] = media()
    return { type: "media", mediaType, data, ...(protocol === "bedrock-converse" ? maybe("filename", text) : {}) }
  }
  const reasoningPart = () => ({ type: "reasoning", text: text(), ...maybe("encrypted", text, 0.2), ...metadata() })
  const callPart = (callID = id()) => ({
    type: "tool-call",
    id: callID,
    name: pick(["read", "web_search"]),
    input: pick(JUNK),
    ...maybe("providerExecuted", () => some(0.6), 0.4),
    ...metadata(),
  })
  const resultPart = (hosted: boolean, callID = id()) => {
    const type = pick(["text", "json", "error", "content"])
    return {
      type: "tool-result",
      id: callID,
      name: hosted ? pick(["web_search", "code_execution", "web_fetch", ...(odd ? ["other"] : [])]) : "read",
      result: {
        type,
        value:
          type === "content"
            ? many(3, () => {
                if (some(0.6)) return { type: "text", text: text() }
                const [mime, uri] = media()
                return { type: "file", uri, mime, ...maybe("name", text) }
              })
            : pick(JUNK),
      },
      ...(hosted ? { providerExecuted: true } : {}),
      ...cache(),
      ...metadata(),
    }
  }
  const anyPart = () => pick([textPart, mediaPart, reasoningPart, callPart, () => resultPart(some(0.5))])()
  const parts = (make: () => unknown) => many(3, () => (odd && some(0.1) ? anyPart() : make()))

  const messages: unknown[] = []
  for (let turn = Math.floor(next() * 5); turn >= 0; turn--) {
    const kind = pick(["user", "assistant", "tool", "tool", "system"])
    if (kind === "user") messages.push({ role: "user", content: parts(pick([textPart, mediaPart, textPart])) })
    if (kind === "system") messages.push({ role: "system", content: parts(textPart) })
    if (kind === "assistant")
      messages.push({
        role: "assistant",
        content: parts(() =>
          pick([
            textPart,
            reasoningPart,
            reasoningPart,
            callPart,
            ...(["anthropic-messages", "openai-responses"].includes(protocol) === false
              ? []
              : [() => resultPart(true)]),
          ])(),
        ),
        ...maybe(
          "native",
          () => ({ openaiCompatible: pick<unknown>([{ reasoning_content: text() }, { reasoning_content: 1 }, null]) }),
          0.3,
        ),
      })
    if (kind === "tool") {
      const callID = id()
      messages.push({ role: "assistant", content: [textPart(), callPart(callID)] })
      if (some(0.1)) messages.push({ role: "system", content: [textPart()] })
      messages.push({ role: "tool", content: [resultPart(false, callID), ...parts(() => resultPart(false))] })
    }
  }

  return {
    name: `generated/${protocol}#${seed}`,
    protocol,
    request: {
      model: {
        id: pick(["claude-opus-4-8", "model"]),
        route: some(0.9) ? protocol : "custom",
        ...maybe("outputLimit", () => 32000),
        ...maybe("toolSchema", () => pick(["gemini", "moonshot"]), 0.4),
      },
      system: many(2, textPart),
      messages,
      tools: many(3, () => ({
        name: pick(["read", "write"]),
        description: text(),
        inputSchema: { ...schema(3) },
        ...cache(),
      })),
      ...maybe("toolChoice", () =>
        pick([
          { type: "auto" },
          { type: "none" },
          { type: "required" },
          { type: "tool", name: "read" },
          ...(odd ? [{ type: "tool" }, { type: "tool", name: "" }] : []),
        ]),
      ),
      ...maybe("generation", () => ({
        ...maybe("stop", () => many(2, text)),
        ...maybe("maxTokens", () => 100),
        ...maybe("temperature", () => pick([0, 0.7, 1])),
        ...maybe("topP", () => 0.95),
        ...maybe("topK", () => 40),
        ...maybe("frequencyPenalty", () => 0.1),
        ...maybe("presencePenalty", () => -0.1),
        ...maybe("seed", () => 7),
      })),
      ...maybe(
        "providerOptions",
        () => ({
          ...maybe("anthropic", () => ({
            thinking: {
              type: pick(["enabled", "disabled"]),
              ...maybe("budgetTokens", () => pick([1024, 1024, "x"]), odd ? 0.5 : 0.9),
              ...maybe("budget_tokens", () => 2048),
            },
          })),
          ...maybe("gemini", () => ({
            thinkingConfig: pick<unknown>([
              { thinkingBudget: 5, includeThoughts: true },
              { thinkingBudget: "5", includeThoughts: false },
              { thinkingBudget: "5" },
              [],
            ]),
          })),
          ...maybe(
            "openai",
            () => ({
              ...maybe("store", () => pick([true, false, "x"])),
              ...maybe("reasoningEffort", () =>
                pick(["none", "minimal", "low", "xhigh", "other", ...(odd ? ["max"] : [])]),
              ),
              ...maybe("reasoningSummary", () => pick(["auto", "none"])),
              ...maybe("include", () => pick<unknown>([["reasoning.encrypted_content", "x", 1], ["x"], "x"])),
              ...maybe("promptCacheKey", text),
              ...maybe("textVerbosity", () => pick(["low", "x"])),
              ...maybe("serviceTier", () => pick(["flex", "x"])),
              ...maybe("instructions", text),
            }),
            0.8,
          ),
          ...(protocol === "openrouter-chat"
            ? {
                openrouter: {
                  ...maybe("usage", () => pick<unknown>([true, false, { include: false, b: 1 }, [], "x"])),
                  ...maybe("reasoning", () => pick(JUNK)),
                  ...maybe("promptCacheKey", () => pick(["key", "", 1])),
                },
              }
            : {}),
        }),
        0.8,
      ),
      ...(["bedrock-converse", "openrouter-chat"].includes(protocol)
        ? maybe(
            "http",
            () =>
              maybe(
                "body",
                () => ({
                  ...maybe("additionalModelRequestFields", () => pick([{}, { top_k: 5, x: [1] }, 3]), 0.4),
                  ...maybe("provider", () => pick(JUNK)),
                  ...maybe("reasoning", () => pick<unknown>([{}, { b: { c: 1 }, "2": null }, null]), 0.4),
                  ...maybe("1", text, 0.1),
                  ...(odd ? maybe("top_p", () => 1) : {}),
                  ...(odd ? maybe("messages", () => []) : {}),
                }),
                0.9,
              ),
            0.4,
          )
        : {}),
      ...maybe("cache", () =>
        pick<unknown>([
          "auto",
          "none",
          {},
          { tools: true, messages: "latest-assistant", ttlSeconds: 3600 },
          { system: true, messages: "latest-user-message", ttlSeconds: 60 },
          { messages: { tail: 2 } },
          { messages: { tail: 100 } },
        ]),
      ),
    },
  }
}

const mediaRequests = (): RequestCase[] =>
  [...MEDIA, ...BAD_MEDIA].map(([mediaType, data], index) => ({
    name: `media#${index}`,
    protocol: "gemini",
    request: {
      model: { id: "model", route: "gemini" },
      system: [],
      messages: [{ role: "user", content: [{ type: "media", mediaType, data }] }],
      tools: [],
    },
  }))

const repeatedReferences = (): RequestCase[] =>
  [true, false].map((store) => {
    const openai = { itemId: "item", reasoningEncryptedContent: "enc" }
    const reasoning = { type: "reasoning", text: "Hi", providerMetadata: { openai } }
    const result = {
      type: "tool-result",
      id: "ws",
      name: "web_search",
      result: { type: "json", value: {} },
      providerExecuted: true,
      providerMetadata: { openai },
    }
    return {
      name: `repeated references/${store}`,
      protocol: "openai-responses",
      request: {
        model: { id: "model", route: "openai-responses" },
        system: [],
        messages: [{ role: "assistant", content: [reasoning, reasoning, result, result] }],
        tools: [],
        providerOptions: { openai: { store } },
      },
    }
  })

const bodyRequests = (): RequestCase[] =>
  [
    { protocol: "bedrock-converse", generation: { stop: [] } },
    {
      protocol: "bedrock-converse",
      generation: { topK: 5 },
      http: { body: { additionalModelRequestFields: { x: { a: 1 } } } },
    },
    {
      protocol: "openrouter-chat",
      providerOptions: { openrouter: { reasoning: { a: 1, b: {} } } },
      http: { body: { reasoning: { b: {}, c: 1 } } },
    },
  ].map(({ protocol, ...rest }, index) => ({
    name: `body#${index}`,
    protocol,
    request: {
      model: { id: "model", route: protocol },
      system: [],
      messages: [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      tools: [],
      ...rest,
    },
  }))

export const sharedRequests = () => [
  ...bodyRequests(),
  ...mediaRequests(),
  ...repeatedReferences(),
  ...DOCUMENTS.map(
    ([mediaType, data], index): RequestCase => ({
      name: `document#${index}`,
      protocol: "bedrock-converse",
      request: {
        model: { id: "model", route: "bedrock-converse" },
        system: [],
        messages: [{ role: "user", content: [{ type: "media", mediaType, data }] }],
        tools: [],
      },
    }),
  ),
  ...["anthropic-messages", "gemini", "openai-chat", "openai-responses", "bedrock-converse", "openrouter-chat"].flatMap(
    (protocol) => Array.from({ length: 40 }, (_, seed) => generateRequest(protocol, seed)),
  ),
]

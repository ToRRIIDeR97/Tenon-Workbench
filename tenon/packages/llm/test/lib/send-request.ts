import { Cause, Effect, Exit, Layer, Stream } from "effect"
import { HttpClient, HttpClientResponse, type HttpClientRequest } from "effect/http"
import { AnthropicMessages, BedrockConverse, Gemini, OpenAIChat, OpenAIResponses } from "../../src/protocols"
import type { Credentials } from "../../src/protocols/utils/bedrock-auth"
import { OpenRouter } from "../../src/providers"
import { withOpenAIOptions } from "../../src/providers/openai-options"
import { Auth, LLMClient, RequestExecutor } from "../../src/route"
import type { AnyRoute } from "../../src/route/client"
import { LLMError, LLMRequest, Message, type HttpOptions } from "../../src/schema"
import { random } from "./generate-streams"
import { atFixedTime } from "./provider-http"

interface Options {
  readonly generation?: Record<string, any>
  readonly providerOptions?: Record<string, Record<string, unknown>>
  readonly http?: Omit<HttpOptions, "body"> & { readonly body?: any }
}

export interface SendCase {
  readonly name: string
  readonly protocol: string
  readonly model: string
  readonly baseURL: string
  readonly query: Record<string, string>
  readonly openaiVerbosity?: boolean
  readonly auth: { readonly headers?: Record<string, string | null>; readonly aws?: Credentials }
  readonly layers: readonly [Options, Options, Options]
}

const ROUTES: Record<string, AnyRoute> = {
  "anthropic-messages": AnthropicMessages.route,
  "bedrock-converse": BedrockConverse.route,
  gemini: Gemini.route,
  "openai-chat": OpenAIChat.route,
  "openai-responses": OpenAIResponses.route,
  "openrouter-chat": OpenRouter.route,
}

const auth = (input: SendCase["auth"]) =>
  input.aws
    ? BedrockConverse.sigV4Auth(input.aws)
    : Object.entries(input.headers ?? {}).reduce(
        (all, [name, value]) => all.andThen(value === null ? Auth.remove(name) : Auth.headers({ [name]: value })),
        Auth.none,
      )

export const sendRequest = (input: SendCase) =>
  atFixedTime(async () => {
    const [route, model, request] = input.layers
    let sent: HttpClientRequest.HttpClientRequest | undefined
    const client = HttpClient.make((request) => {
      sent = request
      return Effect.succeed(HttpClientResponse.fromWeb(request, new Response("")))
    })
    const llmRequest = new LLMRequest({
      ...request,
      model: ROUTES[input.protocol]!.with({
        ...(input.openaiVerbosity === undefined
          ? route
          : withOpenAIOptions(input.model, route, { textVerbosity: input.openaiVerbosity })),
        id: input.protocol,
        endpoint: { baseURL: input.baseURL, query: input.query },
        auth: auth(input.auth),
      }).model({ id: input.model, provider: "test", defaults: model }),
      system: [],
      messages: [Message.user("Hi")],
      tools: [],
      cache: "none",
    })
    const result = await Effect.runPromiseExit(
      Stream.runDrain(LLMClient.stream(llmRequest)).pipe(
        Effect.provide(
          LLMClient.layer.pipe(
            Layer.provide(RequestExecutor.layer),
            Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
          ),
        ),
      ),
    )
    if (!sent) {
      const error = Exit.isFailure(result) ? Cause.squash(result.cause) : undefined
      if (!(error instanceof LLMError)) throw error
      return { ...input, error: error.reason.message }
    }
    if (sent.body._tag !== "Uint8Array") throw new Error("Expected a text body")
    const { b3: _, traceparent: _trace, "content-length": _length, ...headers } = sent.headers
    return { ...input, url: sent.url, headers, body: new TextDecoder().decode(sent.body.body) }
  })

const JSON_VALUES = [{}, { a: 1 }, { a: { b: {} }, "2": 1 }, { a: { c: [1] } }, 1, null, "x"]

export const generateSend = (seed: number): SendCase => {
  const next = random(seed)
  const pick = <T>(items: ReadonlyArray<T>) => items[Math.floor(next() * items.length)]!
  const maybe = (name: string, value: () => unknown, chance = 0.5) => (next() < chance ? { [name]: value() } : {})
  const protocol = pick(Object.keys(ROUTES))
  const strings = (names: ReadonlyArray<string>) =>
    Object.assign({}, ...names.map((name) => maybe(name, () => pick(["", "1", "a b", "é&="]), 0.3)))
  const options = (): Options => ({
    ...maybe("generation", () => ({
      ...maybe("maxTokens", () => pick([1, 100])),
      ...maybe("temperature", () => pick([0, 0.7])),
      ...maybe("topP", () => pick([0.5, 1])),
      ...maybe("topK", () => pick([5, 40])),
      ...maybe("frequencyPenalty", () => 0.1, 0.2),
      ...maybe("presencePenalty", () => 0.1, 0.2),
      ...maybe("seed", () => pick([1, 2])),
      ...maybe("stop", () => pick([[], ["a"], ["b", "c"]])),
    })),
    ...maybe("providerOptions", () => ({
      ...maybe("openai", () => ({
        ...maybe("store", () => pick([true, false])),
        ...maybe("serviceTier", () => pick(["flex", "priority"])),
      })),
      ...maybe("openrouter", () => ({
        ...maybe("reasoning", () => pick(JSON_VALUES)),
        ...maybe("usage", () => pick([true, { a: 1 }, {}])),
      })),
      ...maybe("gemini", () => ({
        thinkingConfig: { ...maybe("thinkingBudget", () => 5), ...maybe("includeThoughts", () => true) },
      })),
    })),
    ...maybe("http", () => ({
      ...maybe("body", () => ({
        ...maybe("a", () => pick(JSON_VALUES)),
        ...maybe("b", () => pick(JSON_VALUES)),
        ...maybe("1", () => pick(JSON_VALUES), 0.2),
        ...maybe("top_p", () => 1, 0.03),
      })),
      ...maybe("headers", () => strings(["x-a", "X-A", "anthropic-version", "authorization", "content-type", "x-b"])),
      ...maybe("query", () => strings(["alt", "api-version", "q", "é"])),
    })),
  })
  return {
    name: `sent#${seed}`,
    protocol,
    ...(protocol.startsWith("openai") ? maybe("openaiVerbosity", () => next() < 0.6, 0.6) : {}),
    model: protocol.startsWith("openai")
      ? pick(["model", "GPT-5", "gpt-5.2", "gpt-5.2-codex", "gpt-5.1-chat-latest", "gpt-5-chat", "gpt-5-pro"])
      : pick(["model", "vendor/model:1", "a b"]),
    baseURL: pick([
      "https://provider.test/v1",
      "https://provider.test/v1//",
      "HTTP://Provider.test:80/a/../b c",
      "https://provider.test",
    ]),
    query: strings(["api-version", "alt", "q"]),
    auth:
      protocol === "bedrock-converse" && next() < 0.7
        ? {
            aws: {
              region: "us-east-1",
              accessKeyId: "AKID",
              secretAccessKey: "secret",
              ...maybe("sessionToken", () => "token"),
            },
          }
        : {
            headers: pick<Record<string, string | null>>([
              {},
              { "X-Api-Key": "k" },
              { authorization: null, "api-key": "k" },
            ]),
          },
    layers: [options(), options(), options()],
  }
}

export const sharedSends = (): SendCase[] => [
  ...["gpt-5", "gpt-5.2", "gpt-5.2-codex", "gpt-5.2-chat", "gpt-5-chat", "gpt-5-pro"].flatMap((model) =>
    [true, false].map((openaiVerbosity) => ({
      name: `defaults/${model}/${openaiVerbosity}`,
      protocol: "openai-responses",
      model,
      baseURL: "https://provider.test/v1",
      query: {},
      openaiVerbosity,
      auth: { headers: {} },
      layers: [{}, {}, {}] as const,
    })),
  ),
  ...Array.from({ length: 200 }, (_, seed) => generateSend(seed)),
]

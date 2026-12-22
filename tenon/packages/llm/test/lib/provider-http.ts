import { Cause, Effect, Exit, Layer } from "effect"
import { Headers, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { BedrockAuth, type Credentials } from "../../src/protocols/utils/bedrock-auth"
import { RequestExecutor } from "../../src/route"
import { LLMError, type LLMRequest } from "../../src/schema"
import { random } from "./generate-streams"

const NOW = Date.UTC(2026, 10, 2, 10, 0, 0)

export interface HttpCase {
  readonly name: string
  readonly url: string
  readonly headers: Record<string, string>
  readonly body?: string
  readonly status?: number
  readonly response?: Record<string, string>
  readonly credentials?: Credentials
}

export const atFixedTime = async <A>(run: () => Promise<A>) => {
  const RealDate = globalThis.Date
  globalThis.Date = class extends RealDate {
    constructor(...input: ReadonlyArray<number>) {
      super(...((input.length === 0 ? [NOW] : input) as [number]))
    }
    static override now() {
      return NOW
    }
  } as DateConstructor
  try {
    return await run()
  } finally {
    globalThis.Date = RealDate
  }
}

const failure = async (input: HttpCase) => {
  const client = HttpClient.make((request) =>
    Effect.succeed(
      HttpClientResponse.fromWeb(request, new Response(input.body, { status: input.status, headers: input.response })),
    ),
  )
  const request = HttpClientRequest.post(input.url).pipe(HttpClientRequest.setHeaders(input.headers))
  const result = await Effect.runPromiseExit(
    RequestExecutor.Service.use((executor) => executor.execute(request)).pipe(
      Effect.provideService(RequestExecutor.MaxRetries, 0),
      Effect.provide(RequestExecutor.layer.pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, client)))),
    ),
  )
  if (Exit.isSuccess(result)) throw new Error("Expected a failure")
  const error = Cause.squash(result.cause)
  if (!(error instanceof LLMError)) throw error
  return { reason: error.reason, retryable: error.retryable, retryAfterMs: error.retryAfterMs }
}

const signature = async (input: HttpCase) => ({
  ...(await Effect.runPromise(
    BedrockAuth.sigV4(input.credentials).apply({
      request: {} as LLMRequest,
      method: "POST",
      url: input.url,
      body: input.body ?? "",
      headers: Headers.fromInput(input.headers),
    }),
  )),
})

const wellFormed = (value: unknown) =>
  JSON.parse(JSON.stringify(value), (_key, item) => (typeof item === "string" ? item.toWellFormed() : item))

export const providerHttp = async (input: HttpCase) => ({
  ...input,
  expected: wellFormed(await atFixedTime(async () => (input.credentials ? signature(input) : failure(input)))),
})

const SECRETS = ["sk-secret 1/2", "abc", "topsecret", "é-key-9"]
const NAMES = ["key", "sig", "api_key", "X-Amz-Signature", "debug", "q", "KEY", "monkey"]
const VALUES = ["1", "", "a b", "é", "x~y*z", ...SECRETS]
const STATUSES = [400, 401, 402, 403, 404, 409, 413, 418, 422, 429, 429, 429, 500, 502, 503, 504, 529, 599]
const BODIES = [
  "",
  "Slow down",
  '{"error":{"message":"prompt is too long"}}',
  '{"error":{"code":"insufficient_quota"}}',
  "Quota Exceeded",
  "quotas",
  "content policy",
  "content_filter",
  "SAFETY",
  '{"api_key":"abcdef","X-Api-Key" : "q\\"r","name":"n","monkey":"b","access_token":""}',
  'url?key=abc&sig=1&token=a&debug=1 credential=x"',
  "Your key topsecret and sk-secret 1/2 or sk-secret%201%2F2 failed",
  "Bearer topsecret",
  "é😀".repeat(130),
  "x".repeat(500),
  "x".repeat(501),
]
const DELAYS = [
  "1",
  "0",
  "-1",
  "1.5",
  "1e3",
  "0x10",
  "20000",
  "Infinity",
  "soon",
  ".5",
  "Mon, 02 Nov 2026 10:00:07 GMT",
  "Mon, 02 Nov 2026 09:00:00 GMT",
  "2026-11-02T10:01:00Z",
]
const RESPONSE_HEADERS = [
  "x-request-id",
  "request-id",
  "x-amzn-requestid",
  "x-amz-request-id",
  "x-goog-request-id",
  "cf-ray",
  "x-ratelimit-limit-requests",
  "x-ratelimit-remaining-tokens",
  "x-ratelimit-reset-requests",
  "anthropic-ratelimit-tokens-limit",
  "anthropic-ratelimit-input-tokens-remaining",
  "anthropic-ratelimit-requests-reset",
  "anthropic-ratelimit-limit",
  "x-ratelimit-limit-",
  "set-cookie",
  "x-auth-token",
  "content-type",
]

export const generateHttp = (kind: "failure" | "signature", seed: number): HttpCase => {
  const next = random(seed)
  const pick = <T>(items: ReadonlyArray<T>) => items[Math.floor(next() * items.length)]!
  const some = (chance: number) => next() < chance
  const many = <T>(max: number, make: () => T) => Array.from({ length: Math.floor(next() * (max + 1)) }, make)
  const url = new URL(
    kind === "signature"
      ? `https://bedrock-runtime.us-east-1.amazonaws.com/model/${encodeURIComponent(pick(["anthropic.claude-v1:0", "arn:aws:bedrock/x (1)", "model"]))}/converse-stream`
      : pick(["https://provider.test/v1/chat", "http://localhost:8080/v1"]),
  )
  for (const [name, value] of many(3, () => [pick(NAMES), pick(VALUES)] as const)) url.searchParams.append(name, value)
  const headers = {
    ...(some(0.5) ? { authorization: pick(["Bearer topsecret", "bearer  sk-secret 1/2", "abc", "Bearer abc"]) } : {}),
    ...(some(0.3) ? { "x-api-key": pick(["topsecret", "abc", "sk-secret 1/2"]) } : {}),
    ...(some(0.3) ? { "x-safe": pick(["visible", "two  spaces"]) } : {}),
    ...(some(0.2) ? { cookie: "topsecret" } : {}),
    ...(some(0.2) ? { "content-type": "text/plain" } : {}),
  }
  const base = { name: `${kind}#${seed}`, url: url.toString(), headers }
  if (kind === "signature")
    return {
      ...base,
      body: pick(["", "{}", '{"a":"é"}']),
      credentials: {
        region: pick(["us-east-1", "eu-west-2"]),
        accessKeyId: "AKID",
        secretAccessKey: pick(["secret", "s".repeat(80)]),
        ...(some(0.5) ? { sessionToken: pick(["token/+=", ""]) } : {}),
      },
    }
  return {
    ...base,
    status: pick(STATUSES),
    ...(some(0.9) ? { body: pick(BODIES) } : {}),
    response: Object.fromEntries(
      Object.entries({
        ...(some(0.3) ? { "retry-after": pick(DELAYS) } : {}),
        ...(some(0.2) ? { "retry-after-ms": pick(DELAYS) } : {}),
        ...Object.fromEntries(many(5, () => [pick(RESPONSE_HEADERS), pick(["1", "abc", "x y"])])),
      }).sort(([a], [b]) => (a < b ? -1 : 1)),
    ),
  }
}

const fixedHttp = (): HttpCase[] => [
  ...["y".repeat(16384), "x" + "😀".repeat(8192), "Keys abc, sk-1/2 and sk-1%2F2"].map((body, index) => ({
    name: `body#${index}`,
    url: "https://provider.test/v1?sig=abc",
    headers: { authorization: "Bearer sk-1/2" },
    body,
    status: 400,
    response: {},
  })),
  {
    name: "unnamed query value",
    url: "https://bedrock-runtime.us-east-1.amazonaws.com/model/m/converse-stream?=1&a=2",
    headers: {},
    body: "{}",
    credentials: { region: "us-east-1", accessKeyId: "AKID", secretAccessKey: "secret" },
  },
]

export const sharedHttp = () => [
  ...fixedHttp(),
  ...Array.from({ length: 150 }, (_, seed) => generateHttp("failure", seed)),
  ...Array.from({ length: 50 }, (_, seed) => generateHttp("signature", seed)),
]

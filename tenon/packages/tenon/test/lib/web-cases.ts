import { Agent } from "@/agent/agent"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { MessageID, SessionID } from "@/session/schema"
import { Tool } from "@/tool/tool"
import { Truncate } from "@/tool/truncate"
import { WebFetchTool } from "@/tool/webfetch"
import { selectWebSearchProvider, WebSearchTool } from "@/tool/websearch"
import { InstallationVersion } from "@tenon/core/installation/version"
import { PermissionV1 } from "@tenon/core/v1/permission"
import { Cause, Effect, Exit, Layer } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"

type Reply = {
  status?: number
  headers?: Record<string, string>
  body?: string
  hex?: string
  size?: number
  chunked?: true
  stall?: true
}
type Case = {
  tool: "webfetch" | "websearch"
  args: Record<string, unknown>
  replies: Reply[]
  thread?: string
  model?: string
  refuse?: true
}

const page = { "content-type": "text/html; charset=utf-8" }
const html = "\ufeff<html><head><title>T</title></head><body><h1>Hi</h1><p>a &amp; b</p></body></html>"
const image = { "content-type": "Image/PNG; x=1" }
const found = (text: string) => JSON.stringify({ result: { content: [{ type: "text", text }] } })
const events = { "content-type": "text/event-stream" }
const exa = "ses_a"
const parallel = "ses_b"

const pages: (Reply & { format?: string; timeout?: number })[] = [
  ...[undefined, "markdown", "text", "html"].map((format) => ({ format, headers: page, body: html })),
  ...["markdown", "text"].map((format) => ({ format, headers: { "content-type": "text/plain" }, body: "<b>x</b>" })),
  { headers: {}, body: "none" },
  { headers: image, hex: "89504e47ff00" },
  { headers: { "content-type": "image/svg+xml" }, body: "<svg/>" },
  { headers: page, body: "" },
  { headers: { "content-type": "TEXT/HTML" }, body: "<b>x</b>" },
  { headers: { "content-type": "text/plain" }, hex: "61ff62" },
  { status: 404, headers: page, body: "no" },
  { status: 403, headers: page, body: "no" },
  { status: 204 },
  { size: 5 * 1024 * 1024 + 1 },
  { size: 5 * 1024 * 1024 },
  { size: 5 * 1024 * 1024 + 1, chunked: true },
  { size: 5 * 1024 * 1024, chunked: true },
  { stall: true as const, timeout: 0.05 },
  { stall: true as const, timeout: 0 },
  { stall: true as const, timeout: -5 },
]
const fetches = pages.map(
  ({ format, timeout, ...reply }): Case => ({
    tool: "webfetch",
    args: { url: "$HOST/page?q=a b", format, timeout },
    replies: [reply],
  }),
)

const challenge = { status: 403, headers: { "cf-mitigated": "challenge" } }
const cases: Case[] = [
  ...fetches,
  { tool: "webfetch", args: { url: "$HOST/a" }, replies: [challenge, { body: "ok" }] },
  { tool: "webfetch", args: { url: "$HOST/a" }, replies: [challenge, challenge] },
  {
    tool: "webfetch",
    args: { url: "$HOST/a" },
    replies: [
      { status: 302, headers: { location: "/b" } },
      { headers: page, body: html },
    ],
  },
  {
    tool: "webfetch",
    args: { url: "$HOST/a" },
    replies: Array.from({ length: 25 }, () => ({ status: 302, headers: { location: "/a" } })),
  },
  { tool: "webfetch", args: { url: "$HOST/a", timeout: 5 }, replies: [], refuse: true },
  ...["ftp://x", "", "http://", "https://a b/"].map((url) => ({
    tool: "webfetch" as const,
    args: { url },
    replies: [],
  })),
  ...[{ format: "pdf" }, { format: 3 }, { format: null }, { timeout: "3" }, { url: 4 }].map((args) => ({
    tool: "webfetch" as const,
    args: { url: "$HOST/a", ...args },
    replies: [],
  })),
  ...[exa, parallel].flatMap((thread) => [
    ...[
      { body: found("one") },
      { headers: events, body: `event: message\ndata: ${found("two")}\n\n` },
      { headers: events, body: `data: ping\r\ndata: ${found("")}\r\ndata: ${found("three")}\r\n` },
      { body: JSON.stringify({ result: { content: [] } }) },
      { body: "" },
      { body: "nothing" },
      { status: 500, body: "no" },
    ].map((reply) => ({ tool: "websearch" as const, thread, args: { query: "who's é?" }, replies: [reply] })),
    {
      tool: "websearch" as const,
      thread,
      args: { query: "" },
      replies: [{ body: found("x") }],
      model: "m".repeat(130),
    },
    {
      tool: "websearch" as const,
      thread,
      args: { query: "q", numResults: 0, livecrawl: "preferred", type: "deep", contextMaxCharacters: 0 },
      replies: [{ body: found("x") }],
      model: "gpt",
    },
    { tool: "websearch" as const, thread, args: { query: "q", numResults: 2.5 }, replies: [], refuse: true as const },
  ]),
  ...[{}, { type: "slow" }, { type: 1 }, { livecrawl: "x" }, { numResults: "2" }].map((args) => ({
    tool: "websearch" as const,
    args: { query: "q", ...args, ...(Object.keys(args).length ? {} : { query: undefined }) },
    replies: [],
  })),
]

const run = (input: Case) =>
  Effect.gen(function* () {
    const replies = input.replies.values()
    const requests: unknown[] = []
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.serve({
          port: 0,
          hostname: "127.0.0.1",
          async fetch(request) {
            const url = new URL(request.url)
            const names = ["accept", "accept-language", "authorization", "content-type", "user-agent"]
            const headers = names.flatMap((name) => {
              const value = request.headers.get(name)
              return value && value !== "*/*" && !value.startsWith("Bun/") ? [[name, value]] : []
            })
            requests.push([
              request.method,
              url.pathname + url.search,
              Object.fromEntries(headers),
              await request.text(),
            ])
            const reply = replies.next().value ?? { status: 500 }
            if (reply.stall) return new Promise<Response>(() => {})
            const body = reply.size ? "x".repeat(reply.size) : reply.hex ? Buffer.from(reply.hex, "hex") : reply.body
            const sent = body === undefined ? null : Buffer.from(body as string)
            return new Response(reply.chunked ? new Blob([sent!]).stream() : sent, {
              status: reply.status,
              headers: reply.headers,
            })
          },
        }),
      ),
      (server) => Effect.promise(() => server.stop(true)),
    )
    const host = `http://127.0.0.1:${server.port}`
    const log = { asks: [] as unknown[], progress: [] as unknown[] }
    const moved = HttpClient.mapRequest((request: HttpClientRequest.HttpClientRequest) =>
      HttpClientRequest.setUrl(
        request,
        request.url
          .replace("https://mcp.exa.ai/mcp", `${host}/exa`)
          .replace("https://search.parallel.ai/mcp", `${host}/parallel`),
      ),
    )
    const layer = Layer.mergeAll(
      Layer.effect(HttpClient.HttpClient, Effect.map(HttpClient.HttpClient, moved)).pipe(
        Layer.provide(FetchHttpClient.layer),
      ),
      RuntimeFlags.layer({}),
      Layer.mock(Truncate.Service, {
        output: (content) => Effect.succeed({ content, truncated: false as const }),
      }),
      Layer.mock(Agent.Service, { get: () => Effect.succeed({} as Agent.Info) }),
    )
    const args = JSON.parse(JSON.stringify(input.args).replaceAll("$HOST", host))
    const exit = yield* Effect.gen(function* () {
      const info = input.tool === "webfetch" ? yield* WebFetchTool : yield* WebSearchTool
      const tool = (yield* info.init()) as unknown as Tool.DefWithoutID
      return yield* tool.execute(args, {
        sessionID: SessionID.make(input.thread ?? exa),
        messageID: MessageID.make("msg_one"),
        agent: "build",
        abort: new AbortController().signal,
        messages: [],
        extra: input.model ? { model: { api: { id: input.model }, id: "other" } } : {},
        metadata: (value) => Effect.sync(() => void log.progress.push([value.title ?? null, value.metadata])),
        ask: (value) =>
          Effect.suspend(() => {
            log.asks.push(value)
            return input.refuse ? Effect.die(new PermissionV1.RejectedError()) : Effect.void
          }),
      })
    }).pipe(Effect.provide(layer), Effect.exit)
    const result = Exit.isSuccess(exit)
      ? {
          title: exit.value.title,
          output: exit.value.output.length > 10_000 ? exit.value.output.length : exit.value.output,
          attachments: (exit.value.attachments ?? []).map(({ mime, url }) => ({ mime, url })),
        }
      : { error: (Cause.squash(exit.cause) as Error).message }
    const provider = selectWebSearchProvider(input.thread ?? exa)
    return JSON.stringify({ ...input, provider, result, requests, ...log })
      .replaceAll(host, "$HOST")
      .replaceAll(`opencode/${InstallationVersion}`, "opencode/$VERSION")
  }).pipe(Effect.scoped)

export async function webCases(write: (line: string) => void) {
  for (const input of cases) write(await Effect.runPromise(run(input)))
}

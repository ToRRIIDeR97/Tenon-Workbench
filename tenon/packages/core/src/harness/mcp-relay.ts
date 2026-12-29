import { randomBytes } from "node:crypto"
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http"
import { request as httpsRequest } from "node:https"
import { Effect } from "effect"
import type { McpServer } from "./acp"
import type { HttpMcpServer } from "./mcp-stdio-bridge"

const PASSED_HEADERS = ["content-type", "accept", "content-length"]

const carriesHeaders = (server: McpServer): server is HttpMcpServer => "type" in server && server.headers.length > 0

export const relayMcpServers = Effect.fnUntraced(function* (servers: ReadonlyArray<McpServer>) {
  if (!servers.some(carriesHeaders)) return servers
  const targets = new Map<string, HttpMcpServer>()
  const origin = yield* listen((request, response) => {
    const target = targets.get(request.url ?? "")
    if (request.method !== "POST" || !target) {
      response.writeHead(404).end()
      return
    }
    Promise.resolve()
      .then(() => forward(target, request, response))
      .catch(() => response.destroy())
  })
  return servers.map((server) => {
    if (!carriesHeaders(server)) return server
    const path = `/${randomBytes(32).toString("base64url")}`
    targets.set(path, server)
    return { ...server, url: `${origin}${path}`, headers: [] }
  })
})

const listen = (handle: (request: IncomingMessage, response: ServerResponse) => void) =>
  Effect.acquireRelease(
    Effect.callback<{ readonly origin: string; readonly close: () => void }>((resume) => {
      const server = createServer({ requestTimeout: 0 }, handle)
      server.once("error", (error) => resume(Effect.die(error)))
      server.listen(0, "127.0.0.1", () => {
        const address = server.address()
        if (!address || typeof address === "string") {
          resume(Effect.die(new Error("The MCP relay has no port")))
          return
        }
        resume(
          Effect.succeed({
            origin: `http://127.0.0.1:${address.port}`,
            close: () => {
              server.close()
              server.closeAllConnections()
            },
          }),
        )
      })
    }),
    (relay) => Effect.sync(relay.close),
  ).pipe(Effect.map((relay) => relay.origin))

function forward(target: HttpMcpServer, request: IncomingMessage, response: ServerResponse) {
  const url = new URL(target.url)
  const upstream = (url.protocol === "https:" ? httpsRequest : httpRequest)(
    url,
    {
      method: "POST",
      headers: {
        ...Object.fromEntries(
          PASSED_HEADERS.flatMap((name) => (request.headers[name] ? [[name, request.headers[name]]] : [])),
        ),
        ...Object.fromEntries(target.headers.map((header) => [header.name, header.value])),
      },
    },
    (answer) => {
      response.writeHead(answer.statusCode ?? 502, {
        "content-type": answer.headers["content-type"] ?? "application/json",
      })
      answer.on("error", () => response.destroy())
      answer.pipe(response)
    },
  )
  upstream.on("error", () => response.destroy())
  response.on("close", () => {
    if (!response.writableFinished) upstream.destroy()
  })
  request.pipe(upstream)
}

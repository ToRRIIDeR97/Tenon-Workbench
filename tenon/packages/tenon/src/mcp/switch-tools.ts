export * as McpSwitchTools from "./switch-tools"

import type { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { jsonSchema, tool, type Tool } from "ai"
import { Effect } from "effect"
import type { MCP } from "."
import { McpCatalog } from "./catalog"

const running = new WeakMap<Client, number>()

export async function whileRunning<A>(client: Client, run: () => PromiseLike<A> | A) {
  running.set(client, (running.get(client) ?? 0) + 1)
  try {
    return await run()
  } finally {
    running.set(client, (running.get(client) ?? 1) - 1)
  }
}

export function make(input: {
  readonly mcp: Pick<MCP.Interface, "clients" | "connect" | "disconnect" | "status" | "toolNames">
  readonly servers: ReadonlyArray<{ readonly name: string; readonly on: boolean }>
  readonly run: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>
}): Record<string, Tool> {
  const names = input.servers.map((item) => item.name)
  const listed = input.servers.map((item) => `${item.name} (${item.on ? "on" : "off"})`).join(", ")
  const inputSchema = jsonSchema<{ server: string }>({
    type: "object",
    properties: { server: { type: "string", enum: names, description: "MCP server name." } },
    required: ["server"],
    additionalProperties: false,
  })
  const known = (server: string) => {
    if (!names.includes(server)) throw new Error(`No MCP server is named "${server}". Available: ${names.join(", ")}.`)
  }
  const done = (title: string, output: string) => ({ title, output, metadata: {} })
  return {
    mcp_on: tool({
      description: `Turn on one of the user's MCP servers. Servers stay off until you need them; turn one on when it fits the task and its tools become available in your next step. Servers: ${listed}.`,
      inputSchema,
      execute: ({ server }) => {
        known(server)
        return input.run(
          Effect.gen(function* () {
            if (!(yield* input.mcp.clients())[server]) yield* input.mcp.connect(server)
            const status = (yield* input.mcp.status())[server]
            if (status?.status === "connected") {
              const tools = (yield* input.mcp.toolNames())[server] ?? []
              return done(
                `${server} on`,
                `${server} is on. Its tools are available from your next step: ${tools.map((name) => McpCatalog.toolName(server, name)).join(", ")}. Turn it off with mcp_off when you no longer need it.`,
              )
            }
            if (status?.status === "needs_auth" || status?.status === "needs_client_registration")
              return yield* Effect.fail(new Error(`${server} needs the user to sign in under Settings › MCP servers.`))
            return yield* Effect.fail(
              new Error(`${server} did not start${status?.status === "failed" ? `: ${status.error}` : "."}`),
            )
          }),
        )
      },
    }),
    mcp_off: tool({
      description: `Turn off an MCP server to free its memory once you no longer need it. Servers: ${listed}.`,
      inputSchema,
      execute: ({ server }) => {
        known(server)
        return input.run(
          Effect.gen(function* () {
            const client = (yield* input.mcp.clients())[server]
            if (!client) return done(`${server} off`, `${server} is already off.`)
            if ((running.get(client) ?? 0) > 0)
              return done(`${server} in use`, `${server} is still running a tool, so it stays on. Try again later.`)
            yield* input.mcp.disconnect(server)
            return done(`${server} off`, `${server} is off.`)
          }),
        )
      },
    }),
  }
}

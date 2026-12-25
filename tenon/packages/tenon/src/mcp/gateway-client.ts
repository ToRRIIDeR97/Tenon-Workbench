export * as McpGatewayClient from "./gateway-client"

import path from "node:path"
import { pathToFileURL } from "node:url"
import type { Client } from "@modelcontextprotocol/sdk/client/index.js"
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js"
import { ChildEnv } from "@tenon/core/child-env"
import type { HarnessMcpGateway } from "@tenon/core/harness/mcp-gateway"
import { InstallationVersion } from "@tenon/core/installation/version"
import { spawnTarget } from "@tenon/core/util/which"
import { Effect } from "effect"
import { withTimeout } from "@/util/timeout"
import { McpCatalog } from "./catalog"

const STARTUP_TIMEOUT = 30_000
const REQUEST_TIMEOUT = 10 * 60_000

export const connect: HarnessMcpGateway.Connect = async (name, server, directory) => {
  const sdk = await import("./sdk")
  const attach = async (transport: Transport) => {
    const client = new sdk.Client({ name: "tenon", version: InstallationVersion }, { capabilities: { roots: {} } })
    client.setRequestHandler(sdk.ListRootsRequestSchema, () =>
      Promise.resolve({ roots: [{ uri: pathToFileURL(directory).href }] }),
    )
    await withTimeout(client.connect(transport), server.timeout?.startup ?? STARTUP_TIMEOUT).catch(async (cause) => {
      await transport.close().catch(() => undefined)
      throw cause
    })
    return client
  }
  if (server.type === "local") {
    const [program, ...args] = server.command
    const env = { ...ChildEnv.from(), ...server.environment }
    const command = program ? spawnTarget(program, env) : undefined
    if (!command) throw new Error(`${name} can't start: ${program ?? "its command"} was not found on PATH.`)
    const transport = new sdk.StdioClientTransport({
      command,
      args,
      env: Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
      cwd: server.cwd ? path.resolve(directory, server.cwd) : directory,
      stderr: "ignore",
    })
    return wrap(name, await attach(transport), server.timeout?.request)
  }
  const url = new URL(server.url)
  const options = { requestInit: server.headers ? { headers: server.headers } : undefined }
  const client = await attach(new sdk.StreamableHTTPClientTransport(url, options)).catch((cause) => {
    if (cause instanceof sdk.UnauthorizedError)
      throw new Error(`${name} needs the user to sign in under Settings › MCP servers.`)
    return attach(new sdk.SSEClientTransport(url, options)).catch(() => Promise.reject(cause))
  })
  return wrap(name, client, server.timeout?.request)
}

async function wrap(name: string, client: Client, timeout = REQUEST_TIMEOUT): Promise<HarnessMcpGateway.Connection> {
  const sdk = await import("./sdk")
  const list = async () =>
    client.getServerCapabilities()?.tools
      ? await Effect.runPromise(McpCatalog.defs(client, Math.min(timeout, STARTUP_TIMEOUT)))
      : []
  let closed = false
  client.onclose = () => {
    closed = true
  }
  let tools = await list()
  if (!tools) {
    await client.close().catch(() => undefined)
    throw new Error(`${name} started but did not list its tools.`)
  }
  client.setNotificationHandler(sdk.ToolListChangedNotificationSchema, async () => {
    tools = (await list()) ?? tools
  })
  return {
    tools: () =>
      (tools ?? []).map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema })),
    instructions: client.getInstructions()?.trim() || undefined,
    closed: () => closed,
    call: async (tool, args) => {
      const result = await client.callTool({ name: tool, arguments: args }, sdk.CallToolResultSchema, {
        timeout,
        resetTimeoutOnProgress: true,
        onprogress: () => {},
      })
      const content = Array.isArray(result.content) ? result.content : []
      return {
        content:
          content.length > 0 || result.structuredContent == null
            ? content
            : [{ type: "text", text: JSON.stringify(result.structuredContent) }],
        isError: result.isError === true,
      }
    },
    close: () => client.close(),
  }
}

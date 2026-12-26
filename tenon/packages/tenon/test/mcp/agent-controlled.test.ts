import path from "node:path"
import { expect, test } from "bun:test"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"
import { LayerNode } from "@tenon/core/effect/layer-node"
import { Effect } from "effect"
import { RuntimeFlags } from "../../src/effect/runtime-flags"
import { McpGatewayClient } from "../../src/mcp/gateway-client"
import { MCP } from "../../src/mcp/index"
import { McpSwitchTools } from "../../src/mcp/switch-tools"
import { pollWithTimeout, testEffect } from "../lib/effect"

const fixture = path.join(import.meta.dir, "../fixture/mcp-lifecycle-stdio.ts")
const command = [process.execPath, fixture]
const it = testEffect(LayerNode.compile(MCP.node, [[RuntimeFlags.node, RuntimeFlags.layer({ client: "desktop" })]]))

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
const stopped = (pid: number) =>
  pollWithTimeout(
    Effect.sync(() => (alive(pid) ? undefined : true)),
    "MCP server process kept running",
  )

test("a local server runs in the thread's folder and its process ends when turned off", async () => {
  const connection = await McpGatewayClient.connect("local", { type: "local", command }, import.meta.dir)
  expect(connection.tools()).toMatchObject([{ name: "current_directory", description: import.meta.dir }])
  const pid = Number((await connection.call("current_directory", {})).content[0]?.text)
  expect(alive(pid)).toBe(true)
  await connection.close()
  await Effect.runPromise(stopped(pid))
  expect(connection.closed()).toBe(true)
})

test("a missing command is reported by name", async () => {
  await expect(
    McpGatewayClient.connect("gone", { type: "local", command: ["tenon-no-such-command"] }, import.meta.dir),
  ).rejects.toThrow("gone can't start")
})

test("a remote server gets its headers", async () => {
  const seen = new Set<string | null>()
  const server = new McpServer({ name: "remote", version: "1" })
  server.registerTool("ping", { description: "Ping" }, () => ({ content: [{ type: "text", text: "pong" }] }))
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: () => crypto.randomUUID(),
    enableJsonResponse: true,
  })
  await server.connect(transport)
  const http = Bun.serve({
    port: 0,
    fetch(request) {
      seen.add(request.headers.get("authorization"))
      return transport.handleRequest(request)
    },
  })
  try {
    const connection = await McpGatewayClient.connect(
      "remote",
      { type: "remote", url: http.url.toString(), headers: { Authorization: "Bearer t" } },
      import.meta.dir,
    )
    expect(await connection.call("ping", {})).toEqual({ content: [{ type: "text", text: "pong" }], isError: false })
    await connection.close()
    expect([...seen]).toEqual(["Bearer t"])
  } finally {
    await server.close()
    http.stop(true)
  }
})

it.instance(
  "the Default agent sees enabled servers, starts none itself, and can switch them",
  () =>
    Effect.gen(function* () {
      const mcp = yield* MCP.Service
      expect(yield* mcp.clients()).toEqual({})
      expect(yield* mcp.options()).toEqual([{ name: "local", on: false }])

      const tools = McpSwitchTools.make({ mcp, servers: yield* mcp.options(), run: yield* runner })
      expect(tools.mcp_on?.description).toContain("local (off)")
      const use = (name: "mcp_on" | "mcp_off") =>
        Effect.promise(async () => tools[name]!.execute!({ server: "local" }, { toolCallId: "call", messages: [] }))

      expect(yield* use("mcp_on")).toMatchObject({ output: expect.stringContaining("local_current_directory") })
      const entry = (yield* mcp.tools())["local_current_directory"]
      if (!entry) throw new Error("tool missing after turning the server on")
      const reply = yield* Effect.promise(() => entry.client.callTool({ name: "current_directory" }))
      const pid = Number((reply.content as { text: string }[])[0]?.text)

      let finish = () => {}
      const call = McpSwitchTools.whileRunning(entry.client, () => new Promise<void>((resolve) => (finish = resolve)))
      expect(yield* use("mcp_off")).toMatchObject({ output: expect.stringContaining("stays on") })
      expect(alive(pid)).toBe(true)
      finish()
      yield* Effect.promise(() => call)

      yield* use("mcp_off")
      yield* stopped(pid)
      expect(yield* mcp.tools()).toEqual({})
      expect(yield* mcp.options()).toEqual([{ name: "local", on: false }])
    }),
  {
    config: {
      mcp: { local: { type: "local", command }, switched_off: { type: "local", command, enabled: false } },
    },
  },
)

const runner = Effect.map(
  Effect.context<never>(),
  (context) =>
    <A, E>(effect: Effect.Effect<A, E>) =>
      Effect.runPromiseWith(context)(effect),
)

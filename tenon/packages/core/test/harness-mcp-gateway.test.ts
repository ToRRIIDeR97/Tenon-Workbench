import { describe, expect, test } from "bun:test"
import { HarnessDelegation } from "@tenon/core/harness/delegation"
import { HarnessMcpGateway } from "@tenon/core/harness/mcp-gateway"

function setup(input: { allow?: boolean; fail?: boolean } = {}) {
  const log: string[] = []
  const connections: Array<{ closed: boolean }> = []
  const gateway = HarnessMcpGateway.make({
    servers: [
      ["blender", { type: "local", command: ["blender-mcp"] }],
      ["docs", { type: "remote", url: "https://mcp.example.com/mcp" }],
    ],
    directory: "/work",
    approve: async (server, tool) => {
      log.push(`ask ${server} ${tool}`)
      return input.allow ?? true
    },
    connect: async (name) => {
      log.push(`start ${name}`)
      await Bun.sleep(5)
      if (input.fail) throw new Error(`${name} crashed`)
      const connection = { closed: false }
      connections.push(connection)
      return {
        tools: () => [{ name: "render", description: "Render the scene", inputSchema: { type: "object" } }],
        instructions: "Save first.",
        closed: () => connection.closed,
        call: async (tool, args) => {
          log.push(`run ${name} ${tool} ${JSON.stringify(args)}`)
          return { content: [{ type: "text", text: "rendered" }], isError: false }
        },
        close: async () => {
          connection.closed = true
          log.push(`stop ${name}`)
        },
      }
    },
  })
  const send = async (method: string, params: Record<string, unknown> = {}) =>
    (await HarnessDelegation.handleMessage(
      { jsonrpc: "2.0", id: 1, method, params },
      { sessionID: "ses_a", mcp: gateway },
      undefined,
    )) as {
      result: {
        instructions?: string
        tools?: { name: string; description?: string }[]
        content?: { text: string }[]
        isError?: boolean
      }
    }
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const { result } = await send("tools/call", { name, arguments: args })
    return { text: result.content?.[0]?.text ?? "", isError: result.isError }
  }
  return { gateway, log, connections, send, call }
}

const render = { server: "blender", tool: "render", arguments: { frames: 2 } }

describe("agent-controlled MCP servers", () => {
  test("every server is offered by name without starting any", async () => {
    const { log, send, call } = setup()
    const init = await send("initialize")
    expect(init.result.instructions).toContain("blender, docs")
    const tools = (await send("tools/list")).result.tools ?? []
    expect(tools.filter((tool) => tool.name.startsWith("mcp_")).map((tool) => tool.name)).toEqual([
      "mcp_list",
      "mcp_on",
      "mcp_off",
      "mcp_call",
    ])
    expect(tools.find((tool) => tool.name === "mcp_on")?.description).toContain("blender, docs")
    expect(JSON.parse((await call("mcp_list")).text)).toEqual([
      { server: "blender", on: false },
      { server: "docs", on: false },
    ])
    expect(log).toEqual([])
  })

  test("on, call and off start, use and stop only the named server", async () => {
    const { log, call } = setup()
    const on = await call("mcp_on", { server: "blender" })
    expect(on.text).toContain("Render the scene")
    expect(on.text).toContain("Save first.")
    expect(JSON.parse((await call("mcp_list")).text)[0]).toEqual({ server: "blender", on: true })
    expect(await call("mcp_call", render)).toEqual({ text: "rendered", isError: false })
    expect((await call("mcp_off", { server: "blender" })).text).toBe("blender is off.")
    expect(log).toEqual(["start blender", "ask blender render", 'run blender render {"frames":2}', "stop blender"])
    expect(await call("mcp_call", render)).toMatchObject({ isError: true, text: expect.stringContaining("mcp_on") })
  })

  test("a refused call never reaches the server", async () => {
    const { log, call } = setup({ allow: false })
    await call("mcp_on", { server: "blender" })
    expect((await call("mcp_call", render)).isError).toBe(true)
    expect(log).toEqual(["start blender", "ask blender render"])
  })

  test("two turn-ons at once start one process", async () => {
    const { log, call } = setup()
    await Promise.all([call("mcp_on", { server: "blender" }), call("mcp_on", { server: "blender" })])
    expect(log).toEqual(["start blender"])
  })

  test("a server that crashed can be turned on again", async () => {
    const { log, connections, call } = setup()
    await call("mcp_on", { server: "blender" })
    connections[0]!.closed = true
    expect((await call("mcp_call", render)).isError).toBe(true)
    await call("mcp_on", { server: "blender" })
    expect((await call("mcp_call", render)).isError).toBe(false)
    expect(log.filter((line) => line === "start blender")).toHaveLength(2)
  })

  test("a failed start is reported and leaves the server off", async () => {
    const { call } = setup({ fail: true })
    expect(await call("mcp_on", { server: "docs" })).toEqual({ text: "docs crashed", isError: true })
    expect(JSON.parse((await call("mcp_list")).text)[1]).toEqual({ server: "docs", on: false })
  })

  test("closing the thread stops servers, even one still starting, and none start after", async () => {
    const { gateway, log, call } = setup()
    const starting = call("mcp_on", { server: "blender" })
    while (log.length === 0) await Bun.sleep(1)
    await gateway.close()
    await starting
    expect(log).toEqual(["start blender", "stop blender"])
    expect((await call("mcp_on", { server: "docs" })).isError).toBe(true)
  })

  test("closing the thread just as a server is turned on starts nothing", async () => {
    const { gateway, log, call } = setup()
    const starting = call("mcp_on", { server: "blender" })
    await gateway.close()
    expect((await starting).isError).toBe(true)
    expect(log).toEqual([])
  })

  test("unknown servers and tools are refused", async () => {
    const { call } = setup()
    expect((await call("mcp_on", { server: "nope" })).isError).toBe(true)
    await call("mcp_on", { server: "blender" })
    expect((await call("mcp_call", { server: "blender", tool: "nope" })).isError).toBe(true)
  })
})

export * as HarnessMcpGateway from "./mcp-gateway"

import { Effect } from "effect"
import type { ConfigMCP } from "../config/mcp"
import { HarnessForwardedMcp } from "./forwarded-mcp"

type Server = ConfigMCP.Local | ConfigMCP.Remote

export interface Tool {
  readonly name: string
  readonly description?: string
  readonly inputSchema: Record<string, unknown>
}

export interface Result {
  readonly content: ReadonlyArray<Record<string, unknown>>
  readonly isError: boolean
}

export interface Connection {
  readonly tools: () => ReadonlyArray<Tool>
  readonly instructions?: string
  readonly closed: () => boolean
  readonly call: (name: string, args: Record<string, unknown>) => Promise<Result>
  readonly close: () => Promise<void>
}

export type Connect = (name: string, server: Server, directory: string) => Promise<Connection>
export type Approve = (server: string, tool: string) => Promise<boolean>

export interface Gateway {
  readonly tools: () => ReadonlyArray<Tool>
  readonly instructions: () => string | undefined
  readonly call: (name: string, args: Record<string, unknown>) => Promise<Result | undefined>
  readonly close: () => Promise<void>
}

const installed: { connect?: Connect } = {}

export function provideConnect(connect: Connect | undefined) {
  installed.connect = connect
}

export function available() {
  return installed.connect !== undefined
}

const LIST = "mcp_list"
const ON = "mcp_on"
const OFF = "mcp_off"
const CALL = "mcp_call"

const text = (value: string, isError = false): Result => ({ content: [{ type: "text", text: value }], isError })

export function make(input: {
  readonly servers: ReadonlyArray<readonly [string, Server]>
  readonly directory: string
  readonly approve: Approve
  readonly connect?: Connect
}): Gateway {
  const servers = new Map(input.servers)
  const names = [...servers.keys()]
  const open = new Map<string, Promise<Connection>>()
  const running = new Set<string>()
  let ended = false

  const release = (name: string, pending: Promise<Connection>) => {
    if (open.get(name) !== pending) return
    open.delete(name)
    running.delete(name)
  }

  const start = (name: string, server: Server) => {
    if (ended) throw new Error("This thread's MCP servers were shut down.")
    const pending = (async () => {
      const connect = input.connect ?? installed.connect
      if (!connect) throw new Error("MCP servers are not available in this app process.")
      const [signedIn] = await Effect.runPromise(HarnessForwardedMcp.withSignIn([[name, server]]))
      return connect(name, signedIn?.[1] ?? server, input.directory)
    })()
    open.set(name, pending)
    pending.then(
      () => {
        if (open.get(name) === pending) running.add(name)
      },
      () => release(name, pending),
    )
    return pending
  }

  const live = async (name: string) => {
    const pending = open.get(name)
    if (!pending) return undefined
    const connection = await pending
    if (!connection.closed()) return connection
    release(name, pending)
    return undefined
  }

  const turnOn = async (name: string, server: Server) => {
    const connection = (await live(name)) ?? (await (open.get(name) ?? start(name, server)))
    return [
      `${name} is on. Run its tools with ${CALL}. Turn it off with ${OFF} when you no longer need it.`,
      ...(connection.instructions ? [connection.instructions] : []),
      JSON.stringify(connection.tools(), null, 2),
    ].join("\n\n")
  }

  const turnOff = async (name: string) => {
    const pending = open.get(name)
    if (!pending) return `${name} is already off.`
    release(name, pending)
    await pending.then(
      (connection) => connection.close(),
      () => undefined,
    )
    return `${name} is off.`
  }

  const callTool = async (name: string, args: Record<string, unknown>) => {
    const connection = await live(name)
    if (!connection) return text(`${name} is off. Turn it on with ${ON} first.`, true)
    const tool = typeof args.tool === "string" ? args.tool : ""
    if (!connection.tools().some((item) => item.name === tool))
      return text(`${name} has no tool named "${tool}". ${ON} lists its tools.`, true)
    if (!(await input.approve(name, tool))) return text(`The user didn't allow ${name} to run ${tool}.`, true)
    if (connection.closed()) return text(`${name} was turned off before ${tool} ran.`, true)
    return connection.call(tool, isRecord(args.arguments) ? args.arguments : {})
  }

  return {
    tools: () => {
      if (names.length === 0) return []
      const server = { type: "string", enum: names, description: "MCP server name." }
      const only = {
        type: "object",
        properties: { server },
        required: ["server"],
        additionalProperties: false,
      }
      return [
        {
          name: LIST,
          description: `List the MCP servers the user set up and whether each is on. Available: ${names.join(", ")}.`,
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
        },
        {
          name: ON,
          description: `Turn on one of the user's MCP servers and get its tools. Servers stay off until you need them. Available: ${names.join(", ")}.`,
          inputSchema: only,
        },
        {
          name: OFF,
          description: "Turn off an MCP server you turned on, to free its memory once you no longer need it.",
          inputSchema: only,
        },
        {
          name: CALL,
          description: `Run a tool of an MCP server that is on. ${ON} returns each tool's name and input schema.`,
          inputSchema: {
            type: "object",
            properties: {
              server,
              tool: { type: "string", description: `Tool name from ${ON}.` },
              arguments: { type: "object", description: "The tool's arguments, matching its input schema." },
            },
            required: ["server", "tool"],
            additionalProperties: false,
          },
        },
      ]
    },
    instructions: () =>
      names.length === 0
        ? undefined
        : `The user set up these MCP servers: ${names.join(", ")}. They are off until you turn one on. When one fits the task, turn it on with ${ON}, run its tools with ${CALL}, and turn it off with ${OFF} when you are done.`,
    call: async (name, args) => {
      if (names.length === 0 || ![LIST, ON, OFF, CALL].includes(name)) return undefined
      if (name === LIST) return text(JSON.stringify(names.map((server) => ({ server, on: running.has(server) }))))
      const server = typeof args.server === "string" ? args.server : ""
      const config = servers.get(server)
      if (!config) return text(`No MCP server is named "${server}". Available: ${names.join(", ")}.`, true)
      return (
        name === ON
          ? turnOn(server, config).then((value) => text(value))
          : name === OFF
            ? turnOff(server).then((value) => text(value))
            : callTool(server, args)
      ).catch((cause) => text(cause instanceof Error ? cause.message : String(cause), true))
    },
    close: async () => {
      ended = true
      await Promise.all([...open.keys()].map((name) => turnOff(name).catch(() => undefined)))
    },
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

import "@tenon/core/legacy-env"
import { createInterface } from "node:readline"
import path from "node:path"

type StartCommand = {
  type: "start"
  hostname: string
  port: number
  password: string
  userDataPath: string
}

type SidecarMessage =
  | { type: "ready" }
  | { type: "stopped" }
  | { type: "error"; error: { message: string; stack?: string } }

type Listener = { stop(close?: boolean): void | Promise<void> }

const marker = "\u0000tenon-sidecar\u0000"
process.env.TENON_DESKTOP_SIDECAR = "1"
const state: { listener?: Listener; starting?: Promise<void> } = {}

createInterface({ input: process.stdin }).on("line", (line) => {
  const command = parseCommand(line)
  if (!command) return
  if (command.type === "stop") {
    void stop()
    return
  }
  state.starting ??= start(command)
})

process.stdin.on("end", () => void stop())

async function start(command: StartCommand) {
  try {
    Object.assign(process.env, {
      TENON_SERVER_USERNAME: "opencode",
      TENON_SERVER_PASSWORD: command.password,
      XDG_STATE_HOME: process.env.XDG_STATE_HOME ?? command.userDataPath,
    })
    ensureLoopbackNoProxy()
    const { Server } = await import("./server/server")
    state.listener = await Server.listen({
      port: command.port,
      hostname: command.hostname,
      username: "opencode",
      password: command.password,
      cors: ["oc://renderer", "http://oc.renderer", "https://oc.renderer"],
    })
    send({ type: "ready" })
  } catch (error) {
    send({ type: "error", error: serializeError(error) })
    setImmediate(() => process.exit(1))
  }
}

async function stop() {
  try {
    await state.starting?.catch(() => undefined)
    await state.listener?.stop()
  } finally {
    state.listener = undefined
    send({ type: "stopped" })
    setImmediate(() => process.exit(0))
  }
}

function send(message: SidecarMessage) {
  process.stdout.write(`${marker}${JSON.stringify(message)}\n`)
}

function ensureLoopbackNoProxy() {
  const loopback = ["127.0.0.1", "localhost", "::1"]
  for (const key of ["NO_PROXY", "no_proxy"]) {
    const items = (process.env[key] ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean)
    process.env[key] = [
      ...items,
      ...loopback.filter((host) => !items.some((value) => value.toLowerCase() === host)),
    ].join(",")
  }
}

function parseCommand(line: string): StartCommand | { type: "stop" } | undefined {
  const value = (() => {
    try {
      return JSON.parse(line) as Partial<StartCommand> | { type?: unknown }
    } catch {
      return undefined
    }
  })()
  if (!value || typeof value !== "object") return
  if (value.type === "stop") return { type: "stop" }
  const command = value as Partial<StartCommand>
  if (command.type !== "start") return
  if (typeof command.hostname !== "string" || typeof command.port !== "number") return
  if (typeof command.password !== "string" || typeof command.userDataPath !== "string") return
  if (!path.isAbsolute(command.userDataPath)) return
  return {
    type: "start",
    hostname: command.hostname,
    port: command.port,
    password: command.password,
    userDataPath: command.userDataPath,
  }
}

function serializeError(error: unknown) {
  if (error instanceof Error) return { message: error.message, stack: error.stack }
  return { message: String(error) }
}

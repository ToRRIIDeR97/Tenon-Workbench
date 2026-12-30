import "./legacy-env"
import * as http from "node:http"
import { join } from "node:path"
import * as tls from "node:tls"
import { loadServerScript, type LoadedScript } from "./server-script"

type NodeHttpWithEnvProxy = typeof http & {
  setGlobalProxyFromEnv: () => void
}

type NodeTlsWithSystemCertificates = typeof tls & {
  getCACertificates: (type: "default" | "system") => string[]
  setDefaultCACertificates: (certificates: string[]) => void
}

type StartCommand = {
  type: "start"
  hostname: string
  port: number
  password: string
  userDataPath: string
  cors: string[]
}

type StopCommand = { type: "stop" }
type UnpackCommand = { type: "unpack"; userDataPath: string }
type SidecarCommand = StartCommand | StopCommand | UnpackCommand

type SidecarMessage =
  | { type: "ready" }
  | { type: "stopped" }
  | { type: "unpacked"; threads: number }
  | { type: "error"; error: { message: string; stack?: string } }

type ParentPort = {
  postMessage(message: SidecarMessage): void
  on(event: "message", listener: (event: { data: unknown }) => void): void
}

type Listener = {
  stop(close?: boolean): void | Promise<void>
}

const SAVE_CODE_DELAY = 10_000

const parentPort = getParentPort()
let listener: Listener | undefined

parentPort.on("message", (event) => {
  const command = parseCommand(event.data)
  if (!command) return
  if (command.type === "stop") {
    void stop()
    return
  }
  if (command.type === "unpack") {
    void unpack(command)
    return
  }
  void start(command)
})

const loadServer = (userDataPath: string) =>
  loadServerScript<typeof import("virtual:tenon-server")>(
    join(import.meta.dirname, "chunks", "server.js"),
    join(userDataPath, "compile-cache"),
  )

function fail(error: unknown) {
  parentPort.postMessage({ type: "error", error: serializeError(error) })
  setImmediate(() => process.exit(1))
}

async function unpack(command: UnpackCommand) {
  try {
    const script = await loadServer(command.userDataPath)
    const threads = await script.exports.OlderVersion.prepareDefault()
    parentPort.postMessage({ type: "unpacked", threads })
    setImmediate(() => process.exit(0))
  } catch (error) {
    fail(error)
  }
}

async function start(command: StartCommand) {
  try {
    prepareSidecarEnv(command.password, command.userDataPath)
    ensureLoopbackNoProxy()
    useSystemCertificates()
    useEnvProxy()
    const script = await loadServer(command.userDataPath)

    listener = await script.exports.Server.listen({
      port: command.port,
      hostname: command.hostname,
      username: "opencode",
      password: command.password,
      cors: command.cors,
    })
    parentPort.postMessage({ type: "ready" })
    saveCodeLater(script)
  } catch (error) {
    fail(error)
  }
}

async function stop() {
  try {
    await listener?.stop()
  } finally {
    listener = undefined
    parentPort.postMessage({ type: "stopped" })
    setImmediate(() => process.exit(0))
  }
}

function prepareSidecarEnv(password: string, userDataPath: string) {
  Object.assign(process.env, {
    TENON_SERVER_USERNAME: "opencode",
    TENON_SERVER_PASSWORD: password,
    XDG_STATE_HOME: process.env.XDG_STATE_HOME ?? userDataPath,
  })
}

function ensureLoopbackNoProxy() {
  const loopback = ["127.0.0.1", "localhost", "::1"]
  const upsert = (key: string) => {
    const items = (process.env[key] ?? "")
      .split(",")
      .map((value: string) => value.trim())
      .filter((value: string) => Boolean(value))

    for (const host of loopback) {
      if (items.some((value: string) => value.toLowerCase() === host)) continue
      items.push(host)
    }

    process.env[key] = items.join(",")
  }

  upsert("NO_PROXY")
  upsert("no_proxy")
}

function useSystemCertificates() {
  try {
    const nodeTls = tls as NodeTlsWithSystemCertificates
    nodeTls.setDefaultCACertificates([
      ...new Set([...nodeTls.getCACertificates("default"), ...nodeTls.getCACertificates("system")]),
    ])
  } catch (error) {
    console.warn("failed to load system certificates", error)
  }
}

function useEnvProxy() {
  try {
    ;(http as NodeHttpWithEnvProxy).setGlobalProxyFromEnv()
  } catch (error) {
    console.warn("failed to load proxy environment", error)
  }
}

function saveCodeLater(script: LoadedScript<unknown>) {
  if (script.reusedCode) return
  setTimeout(() => {
    script.saveCode().catch((error) => console.warn("failed to save compiled server code", error))
  }, SAVE_CODE_DELAY).unref()
}

function parseCommand(value: unknown): SidecarCommand | undefined {
  if (!value || typeof value !== "object") return
  const command = value as Partial<StartCommand | StopCommand | UnpackCommand>
  if (command.type === "stop") return { type: "stop" }
  if (command.type === "unpack")
    return typeof command.userDataPath === "string" ? { type: "unpack", userDataPath: command.userDataPath } : undefined
  if (command.type !== "start") return
  if (typeof command.hostname !== "string") return
  if (typeof command.port !== "number") return
  if (typeof command.password !== "string") return
  if (typeof command.userDataPath !== "string") return
  return {
    type: "start",
    hostname: command.hostname,
    port: command.port,
    password: command.password,
    userDataPath: command.userDataPath,
    cors: Array.isArray(command.cors) ? command.cors.filter((item) => typeof item === "string") : [],
  }
}

function serializeError(error: unknown) {
  if (error instanceof Error) return { message: error.message, stack: error.stack }
  return { message: String(error) }
}

function getParentPort() {
  const port = process.parentPort as ParentPort | undefined
  if (!port) throw new Error("Sidecar parent port unavailable")
  return port
}

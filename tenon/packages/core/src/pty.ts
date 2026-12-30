export * as Pty from "./pty"

import { stat } from "fs/promises"
import { makeLocationNode } from "./effect/app-node"
import type { Disp, Proc } from "#pty"
import { Context, Effect, Layer, Option, Schema, Types } from "effect"
import { Pty } from "@tenon/schema/pty"
import { ChildEnv } from "./child-env"
import { Config } from "./config"
import { EventV2 } from "./event"
import { Location } from "./location"
import { LocationHold } from "./location-hold"
import { PtyID } from "./pty/schema"
import { Shell } from "./shell"
import { lazy } from "./util/lazy"
import { which } from "./util/which"

const BUFFER_LIMIT = 1024 * 1024 * 2
const BUFFER_TRIM_AT = BUFFER_LIMIT + BUFFER_LIMIT / 4
const EXITED_BUFFER_LIMIT = 64 * 1024
const TRIM_LINE_SEARCH = 4 * 1024
const EXITED_LIMIT = 25
const pty = lazy(() => import("#pty"))

type Subscriber = {
  readonly onData: (chunk: string) => void
  readonly onEnd: (event: { exitCode?: number }) => void
  active: boolean
  detached: boolean
  start: number
  end?: { exitCode?: number }
}

type Active = {
  info: Info
  process: Proc
  buffer: string
  bufferCursor: number
  cursor: number
  subscribers: Map<object, Subscriber>
  listeners: Disp[]
  release?: () => void
}

export const Info = Pty.Info
export type Info = Types.DeepMutable<typeof Info.Type>

export const CreateInput = Pty.CreateInput

export type CreateInput = Types.DeepMutable<typeof CreateInput.Type>

export const UpdateInput = Pty.UpdateInput

export type UpdateInput = Types.DeepMutable<typeof UpdateInput.Type>

export const Event = Pty.Event

export type AttachInput = {
  readonly cursor?: number
  readonly onData: (chunk: string) => void
  readonly onEnd: (event: { exitCode?: number }) => void
}

export type Attachment = {
  readonly replay: string
  readonly cursor: number
  readonly write: (data: string) => void
  readonly activate: () => void
  readonly detach: () => void
}

export class NotFoundError extends Schema.TaggedError<NotFoundError>()("Pty.NotFoundError", {
  ptyID: PtyID,
}) {}

export class ExitedError extends Schema.TaggedError<ExitedError>()("Pty.ExitedError", {
  ptyID: PtyID,
}) {}

export class SpawnError extends Schema.TaggedError<SpawnError>()("Pty.SpawnError", {
  command: Schema.String,
  field: Schema.Literals(["command", "cwd"]),
  message: Schema.String,
}) {}

export type CreateOptions = CreateInput & { readonly sessionID?: string }

export interface Interface {
  readonly list: () => Effect.Effect<Info[]>
  readonly get: (id: PtyID) => Effect.Effect<Info, NotFoundError>
  readonly create: (input: CreateOptions) => Effect.Effect<Info, SpawnError>
  readonly output: (id: PtyID) => Effect.Effect<{ info: Info; output: string }, NotFoundError>
  readonly update: (id: PtyID, input: UpdateInput) => Effect.Effect<Info, NotFoundError>
  readonly kill: (id: PtyID) => Effect.Effect<void, NotFoundError>
  readonly remove: (id: PtyID) => Effect.Effect<void, NotFoundError>
  readonly write: (id: PtyID, data: string) => Effect.Effect<void, NotFoundError>
  readonly attach: (id: PtyID, input: AttachInput) => Effect.Effect<Attachment, NotFoundError | ExitedError>
}

export class Service extends Context.Service<Service, Interface>()("@tenon/v2/Pty") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const events = yield* EventV2.Service
    const location = yield* Location.Service
    const config = yield* Config.Service
    const context = yield* Effect.context()
    const runFork = Effect.runForkWith(context)
    const lease = yield* Effect.serviceOption(LocationHold.Service)
    const sessions = new Map<PtyID, Active>()
    const exitOrder: PtyID[] = []

    function notifyEnd(session: Active, event: { exitCode?: number }) {
      for (const subscriber of session.subscribers.values()) {
        if (!subscriber.active) {
          subscriber.end = event
          continue
        }
        try {
          subscriber.onEnd(event)
        } catch {}
      }
      session.subscribers.clear()
    }

    function teardown(session: Active) {
      for (const listener of session.listeners) listener.dispose()
      session.listeners.length = 0
      if (session.info.status === "running") {
        try {
          session.process.kill()
        } catch {}
      }
      notifyEnd(session, {})
      session.release?.()
    }

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        for (const session of sessions.values()) teardown(session)
        sessions.clear()
        exitOrder.length = 0
      }),
    )

    const requireSession = Effect.fn("Pty.requireSession")(function* (id: PtyID) {
      const session = sessions.get(id)
      if (!session) return yield* new NotFoundError({ ptyID: id })
      return session
    })

    const removeSession = Effect.fnUntraced(function* (id: PtyID) {
      const session = sessions.get(id)
      if (!session) return
      sessions.delete(id)
      const index = exitOrder.indexOf(id)
      if (index !== -1) exitOrder.splice(index, 1)
      yield* Effect.logInfo("removing session", { id })
      teardown(session)
      yield* events.publish(Event.Deleted, { id: session.info.id })
    })

    const kill = Effect.fn("Pty.kill")(function* (id: PtyID) {
      const session = yield* requireSession(id)
      if (session.info.status === "running") {
        try {
          session.process.kill()
        } catch {}
      }
    })

    const remove = Effect.fn("Pty.remove")(function* (id: PtyID) {
      yield* requireSession(id)
      yield* removeSession(id)
    })

    const list = Effect.fn("Pty.list")(function* () {
      return Array.from(sessions.values()).map((session) => session.info)
    })

    const get = Effect.fn("Pty.get")(function* (id: PtyID) {
      return (yield* requireSession(id)).info
    })

    const output = Effect.fn("Pty.output")(function* (id: PtyID) {
      const session = yield* requireSession(id)
      return { info: session.info, output: session.buffer }
    })

    const create = Effect.fn("Pty.create")(function* (input: CreateOptions) {
      const id = PtyID.ascending()
      const command = input.command || Shell.preferred(Config.latest(yield* config.entries(), "shell"))
      const args = Shell.login(command) ? [...(input.args ?? []), "-l"] : [...(input.args ?? [])]
      const cwd = input.cwd || location.directory
      const env = {
        ...ChildEnv.from(),
        ...input.env,
        TERM: "xterm-256color",
        TENON_TERMINAL: "1",
      } as Record<string, string>
      if (process.platform === "win32") {
        env.LC_ALL = "C.UTF-8"
        env.LC_CTYPE = "C.UTF-8"
        env.LANG = "C.UTF-8"
      }
      const folder = yield* Effect.promise(() =>
        stat(cwd).then(
          (info) => info.isDirectory(),
          () => false,
        ),
      )
      if (!folder)
        return yield* new SpawnError({
          command,
          field: "cwd",
          message: `Can't start a terminal in "${cwd}": the folder doesn't exist.`,
        })
      const target = yield* spawnTarget(command, args, env)
      yield* Effect.logInfo("creating session", { id, cmd: command, args, cwd })
      const { spawn } = yield* Effect.promise(() => pty())
      const info = yield* Effect.try({
        try: () => {
          const proc = spawn(target.file, target.args, { name: "xterm-256color", cwd, env })
          const info: Info = {
            id,
            title: input.title || `Terminal ${id.slice(-4)}`,
            command,
            args,
            cwd,
            status: "running",
            pid: proc.pid,
            ...(input.sessionID ? { sessionID: input.sessionID } : {}),
          }
          const session: Active = {
            info,
            process: proc,
            buffer: "",
            bufferCursor: 0,
            cursor: 0,
            subscribers: new Map(),
            listeners: [],
          }
          sessions.set(id, session)
          if (Option.isSome(lease)) session.release = lease.value.hold()
          session.listeners.push(
            proc.onData((chunk) => {
              session.cursor += chunk.length
              for (const [token, subscriber] of session.subscribers.entries()) {
                if (!subscriber.active) continue
                try {
                  subscriber.onData(chunk)
                } catch {
                  session.subscribers.delete(token)
                }
              }
              session.buffer += chunk
              if (session.buffer.length > BUFFER_TRIM_AT) trimBuffer(session, BUFFER_LIMIT)
            }),
            proc.onExit(({ exitCode }) => {
              if (session.info.status === "exited") return
              session.info.status = "exited"
              session.info.exitCode = exitCode
              session.release?.()
              notifyEnd(session, { exitCode })
              trimBuffer(session, EXITED_BUFFER_LIMIT)
              exitOrder.push(id)
              runFork(
                Effect.gen(function* () {
                  yield* Effect.logInfo("session exited", { id, exitCode })
                  yield* events.publish(Event.Exited, { id, exitCode })
                  while (exitOrder.length > EXITED_LIMIT) {
                    const oldest = exitOrder[0]
                    if (!oldest) break
                    yield* removeSession(oldest)
                  }
                }),
              )
            }),
          )
          return info
        },
        catch: (cause) =>
          new SpawnError({
            command,
            field: "command",
            message: `Can't start "${command}": ${cause instanceof Error ? cause.message : String(cause)}`,
          }),
      })
      yield* events.publish(Event.Created, { info })
      return info
    })

    const update = Effect.fn("Pty.update")(function* (id: PtyID, input: UpdateInput) {
      const session = yield* requireSession(id)
      if (input.title) session.info.title = input.title
      if (input.size && session.info.status === "running") session.process.resize(input.size.cols, input.size.rows)
      yield* events.publish(Event.Updated, { info: session.info })
      return session.info
    })

    const write = Effect.fn("Pty.write")(function* (id: PtyID, data: string) {
      const session = yield* requireSession(id)
      if (session.info.status === "running") session.process.write(data)
    })

    const attach = Effect.fn("Pty.attach")(function* (id: PtyID, input: AttachInput) {
      const session = yield* requireSession(id)
      if (session.info.status !== "running") return yield* new ExitedError({ ptyID: id })
      yield* Effect.logInfo("client attached to session", { id, directory: location.directory })
      const token = {}
      const subscriber: Subscriber = {
        onData: input.onData,
        onEnd: input.onEnd,
        active: false,
        detached: false,
        start: session.cursor,
      }
      session.subscribers.set(token, subscriber)
      const start = session.bufferCursor
      const end = session.cursor
      const from =
        input.cursor === -1
          ? end
          : typeof input.cursor === "number" && Number.isSafeInteger(input.cursor)
            ? Math.max(0, input.cursor)
            : 0
      const replay = (() => {
        if (!session.buffer || from >= end) return ""
        const offset = Math.max(0, from - start)
        if (offset >= session.buffer.length) return ""
        return session.buffer.slice(offset)
      })()
      return {
        replay,
        cursor: end,
        write: (data: string) => {
          if (session.info.status === "running") session.process.write(data)
        },
        activate: () => {
          if (subscriber.active || subscriber.detached) return
          subscriber.active = true
          try {
            const missed = session.buffer.slice(Math.max(0, subscriber.start - session.bufferCursor))
            if (missed) subscriber.onData(missed)
            if (subscriber.end) subscriber.onEnd(subscriber.end)
          } catch {
            session.subscribers.delete(token)
          }
        },
        detach: () => {
          subscriber.detached = true
          subscriber.end = undefined
          session.subscribers.delete(token)
        },
      }
    })

    return Service.of({ list, get, create, output, update, kill, remove, write, attach })
  }),
)

function trimBuffer(session: Active, limit: number) {
  const excess = session.buffer.length - limit
  if (excess <= 0) return
  const newline = session.buffer.slice(excess, excess + TRIM_LINE_SEARCH).indexOf("\n")
  const code = session.buffer.charCodeAt(excess)
  const cut = newline !== -1 ? excess + newline + 1 : code >= 0xdc00 && code <= 0xdfff ? excess + 1 : excess
  session.buffer = session.buffer.slice(cut)
  session.bufferCursor += cut
}

export const locationLayer = layer.pipe(Layer.provide(Config.locationLayer))

export const node = makeLocationNode({ service: Service, layer, deps: [EventV2.node, Location.node, Config.node] })

function spawnTarget(command: string, args: string[], env: Record<string, string>) {
  const file = which(command, env)
  if (!file)
    return Effect.fail(
      new SpawnError({ command, field: "command", message: `Can't start "${command}": it was not found on PATH.` }),
    )
  if (process.platform === "win32" && isBatchFile(file)) {
    if ([file, ...args].some(breaksOutOfCmd))
      return Effect.fail(
        new SpawnError({
          command,
          field: "command",
          message: `Can't start "${command}": a batch file argument can't contain ", % or a line break, or an unspaced & | < > ^.`,
        }),
      )
    return Effect.succeed(batchTarget(file, args, process.env))
  }
  return Effect.succeed({ file, args })
}

export const isBatchFile = (file: string) => /\.(cmd|bat)$/i.test(file)

export const breaksOutOfCmd = (value: string) =>
  /["%\r\n]/.test(value) || (!/[ \t]/.test(value) && /[&|<>^]/.test(value))

export function batchTarget(file: string, args: string[], env: Record<string, string | undefined>) {
  return { file: env.ComSpec || env.COMSPEC || "cmd.exe", args: ["/d", "/c", "call", file, ...args] }
}

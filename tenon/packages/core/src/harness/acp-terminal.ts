export * as AcpTerminal from "./acp-terminal"

import { Deferred, Effect, Option, Schema } from "effect"
import type { Pty } from "../pty"
import { PtyID } from "../pty/schema"
import { ProtocolError } from "./codex-app-server"

export const MAX_TERMINALS = 12
const TITLE_LIMIT = 48

export interface ExitStatus {
  readonly exitCode: number | null
  readonly signal: string | null
}

export interface Handler {
  readonly handle: (method: string, params: unknown) => Effect.Effect<unknown, ProtocolError> | undefined
  readonly releaseAll: () => Effect.Effect<void>
}

interface Tracked {
  readonly id: PtyID
  readonly outputByteLimit?: number
  readonly exited: Deferred.Deferred<ExitStatus>
  detach?: () => void
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined)

const stringArray = (value: unknown) =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : undefined

const parseEnv = (value: unknown) => {
  if (!Array.isArray(value)) return undefined
  const env: Record<string, string> = {}
  for (const item of value) {
    if (!isRecord(item)) continue
    if (typeof item.name === "string" && typeof item.value === "string") env[item.name] = item.value
  }
  return Object.keys(env).length > 0 ? env : undefined
}

const byteLimit = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined

const titleOf = (command: string, args: ReadonlyArray<string> | undefined) => {
  const full = [command, ...(args ?? [])].join(" ").trim()
  return full.length > TITLE_LIMIT ? full.slice(0, TITLE_LIMIT) : full
}

export function truncateOutput(output: string, limit: number | undefined): { output: string; truncated: boolean } {
  if (limit === undefined) return { output, truncated: false }
  const buffer = Buffer.from(output, "utf8")
  if (buffer.byteLength <= limit) return { output, truncated: false }
  let start = buffer.byteLength - limit
  while (start < buffer.byteLength && (buffer[start]! & 0xc0) === 0x80) start += 1
  return { output: buffer.subarray(start).toString("utf8"), truncated: true }
}

const invalid = (message: string) => new ProtocolError(message, { code: -32602 })

export const make = Effect.fn("AcpTerminal.make")(function* (input: {
  readonly pty: Pty.Interface
  readonly sessionID: string
  readonly directory: string
  readonly limit?: number
}) {
  const limit = input.limit ?? MAX_TERMINALS
  const terminals = new Map<PtyID, Tracked>()

  const resolveOwned = (params: unknown) => {
    const record = isRecord(params) ? params : {}
    const raw = text(record.terminalId)
    if (!raw) return Effect.fail(invalid("terminalId is required."))
    const id = Option.getOrUndefined(Schema.decodeUnknownOption(PtyID)(raw))
    if (!id) return Effect.fail(invalid(`Unknown terminal: ${raw}`))
    const tracked = terminals.get(id)
    if (!tracked) return Effect.fail(invalid(`Unknown terminal: ${raw}`))
    return Effect.succeed(tracked)
  }

  const releaseOne = (id: PtyID) =>
    Effect.gen(function* () {
      const tracked = terminals.get(id)
      if (!tracked) return
      terminals.delete(id)
      tracked.detach?.()
      yield* Deferred.succeed(tracked.exited, { exitCode: null, signal: null })
      yield* input.pty.remove(id).pipe(Effect.catchTag("Pty.NotFoundError", () => Effect.void))
    })

  const releaseAll = () => Effect.forEach([...terminals.keys()], (id) => releaseOne(id), { discard: true })

  yield* Effect.addFinalizer(() => releaseAll().pipe(Effect.ignore))

  const create = (params: unknown) =>
    Effect.gen(function* () {
      const record = isRecord(params) ? params : {}
      const command = text(record.command)
      if (!command) return yield* Effect.fail(invalid("terminal/create requires a command."))
      const args = stringArray(record.args)
      const env = parseEnv(record.env)
      const cwd = text(record.cwd) ?? input.directory
      const outputByteLimit = byteLimit(record.outputByteLimit)
      if (terminals.size >= limit)
        return yield* Effect.fail(invalid(`This session already has ${limit} active ACP terminals.`))
      const info = yield* input.pty
        .create({
          command,
          ...(args ? { args } : {}),
          cwd,
          ...(env ? { env } : {}),
          title: titleOf(command, args),
          sessionID: input.sessionID,
        })
        .pipe(Effect.mapError((error) => new ProtocolError(error.message)))
      const exited = yield* Deferred.make<ExitStatus>()
      const tracked: Tracked = { id: info.id, outputByteLimit, exited }
      terminals.set(info.id, tracked)
      yield* input.pty
        .attach(info.id, {
          cursor: -1,
          onData: () => {},
          onEnd: ({ exitCode }) => {
            Effect.runSync(Deferred.succeed(exited, { exitCode: exitCode ?? null, signal: null }))
          },
        })
        .pipe(
          Effect.tap((attached) =>
            Effect.sync(() => {
              tracked.detach = attached.detach
              attached.activate()
            }),
          ),
          Effect.catchTag("Pty.ExitedError", () =>
            input.pty.get(info.id).pipe(
              Effect.tap((latest) => Deferred.succeed(exited, { exitCode: latest.exitCode ?? null, signal: null })),
              Effect.asVoid,
              Effect.catchTag("Pty.NotFoundError", () =>
                Deferred.succeed(exited, { exitCode: null, signal: null }).pipe(Effect.asVoid),
              ),
            ),
          ),
          Effect.catchTag("Pty.NotFoundError", () =>
            Deferred.succeed(exited, { exitCode: null, signal: null }).pipe(Effect.asVoid),
          ),
        )
      return { terminalId: info.id }
    })

  const output = (params: unknown) =>
    Effect.gen(function* () {
      const tracked = yield* resolveOwned(params)
      const current = yield* input.pty
        .output(tracked.id)
        .pipe(Effect.mapError(() => invalid(`Unknown terminal: ${tracked.id}`)))
      const clipped = truncateOutput(current.output, tracked.outputByteLimit)
      return {
        output: clipped.output,
        truncated: clipped.truncated,
        ...(current.info.status === "exited"
          ? { exitStatus: { exitCode: current.info.exitCode ?? null, signal: null } }
          : {}),
      }
    })

  const waitForExit = (params: unknown) =>
    Effect.gen(function* () {
      const tracked = yield* resolveOwned(params)
      return yield* Deferred.await(tracked.exited)
    })

  const kill = (params: unknown) =>
    Effect.gen(function* () {
      const tracked = yield* resolveOwned(params)
      yield* input.pty.kill(tracked.id).pipe(Effect.catchTag("Pty.NotFoundError", () => Effect.void))
      return {}
    })

  const release = (params: unknown) =>
    Effect.gen(function* () {
      const tracked = yield* resolveOwned(params)
      yield* releaseOne(tracked.id)
      return {}
    })

  const handle: Handler["handle"] = (method, params) => {
    if (method === "terminal/create") return create(params)
    if (method === "terminal/output") return output(params)
    if (method === "terminal/wait_for_exit") return waitForExit(params)
    if (method === "terminal/kill") return kill(params)
    if (method === "terminal/release") return release(params)
    return undefined
  }

  return { handle, releaseAll } satisfies Handler
})

export * as FileMutation from "./file-mutation"

import { makeLocationNode } from "./effect/app-node"
import { Context, Effect, Layer, Schema } from "effect"
import type { FSUtil } from "./fs-util"
import { Native } from "./native"

export interface Target {
  readonly canonical: string
  readonly resource: string
}

export interface WriteInput {
  readonly target: Target
  readonly content: string | Uint8Array
}

export interface TextWriteInput {
  readonly target: Target
  readonly content: string
}

export interface ConditionalWriteInput extends WriteInput {
  readonly expected: Uint8Array
}

export interface RemoveInput {
  readonly target: Target
}

export class StaleContentError extends Schema.TaggedError<StaleContentError>()("FileMutation.StaleContentError", {
  path: Schema.String,
}) {}

export class TargetExistsError extends Schema.TaggedError<TargetExistsError>()("FileMutation.TargetExistsError", {
  path: Schema.String,
}) {}

export interface WriteResult {
  readonly operation: "write"
  readonly target: string
  readonly resource: string
  readonly existed: boolean
}

export interface RemoveResult {
  readonly operation: "remove"
  readonly target: string
  readonly resource: string
  readonly existed: boolean
}

export interface Interface {
  readonly create: (input: WriteInput) => Effect.Effect<WriteResult, TargetExistsError | FSUtil.Error>
  readonly write: (input: WriteInput) => Effect.Effect<WriteResult, FSUtil.Error>
  readonly writeTextPreservingBom: (input: TextWriteInput) => Effect.Effect<WriteResult, FSUtil.Error>
  readonly writeIfUnchanged: (
    input: ConditionalWriteInput,
  ) => Effect.Effect<WriteResult, StaleContentError | FSUtil.Error>
  readonly remove: (input: RemoveInput) => Effect.Effect<RemoveResult, FSUtil.Error>
}

export class Service extends Context.Service<Service, Interface>()("@tenon/v2/FileMutation") {}

const layer = Layer.succeed(
  Service,
  Service.of({
    create: Effect.fn("FileMutation.create")(function* (input: WriteInput) {
      const written = yield* engineCall((engine) =>
        engine.fileMutationCreate(input.target.canonical, bufferOf(input.content)),
      )
      if (!written.done) return yield* new TargetExistsError({ path: input.target.canonical })
      return writeResult(input.target, false)
    }),
    write: Effect.fn("FileMutation.write")(function* (input: WriteInput) {
      const written = yield* engineCall((engine) =>
        engine.fileMutationWrite(input.target.canonical, bufferOf(input.content)),
      )
      return writeResult(input.target, written.done)
    }),
    writeTextPreservingBom: Effect.fn("FileMutation.writeTextPreservingBom")(function* (input: TextWriteInput) {
      const written = yield* engineCall((engine) =>
        engine.fileMutationWritePreservingBom(input.target.canonical, input.content),
      )
      return writeResult(input.target, written.done)
    }),
    writeIfUnchanged: Effect.fn("FileMutation.writeIfUnchanged")(function* (input: ConditionalWriteInput) {
      const written = yield* engineCall((engine) =>
        engine.fileMutationWriteIfUnchanged(input.target.canonical, bufferOf(input.content), bufferOf(input.expected)),
      )
      if (!written.done) return yield* new StaleContentError({ path: input.target.canonical })
      return writeResult(input.target, true)
    }),
    remove: Effect.fn("FileMutation.remove")(function* (input: RemoveInput) {
      const removed = yield* engineCall((engine) => engine.fileMutationRemove(input.target.canonical))
      return {
        operation: "remove",
        target: input.target.canonical,
        resource: input.target.resource,
        existed: removed.done,
      } satisfies RemoveResult
    }),
  }),
)

const engineCall = <A>(run: (engine: Native.NativeEngine) => Promise<A>) =>
  Effect.tryPromise({ try: () => run(Native.engine()), catch: (error) => error }).pipe(
    Effect.catch((error) => {
      const code = Native.engineReason(error)
      return code === undefined ? Effect.die(error) : Effect.fail(Native.engineSystemError(code))
    }),
    Effect.uninterruptible,
  )

function writeResult(target: Target, existed: boolean): WriteResult {
  return { operation: "write", target: target.canonical, resource: target.resource, existed }
}

function bufferOf(content: string | Uint8Array) {
  return typeof content === "string"
    ? Buffer.from(content, "utf8")
    : Buffer.from(content.buffer, content.byteOffset, content.byteLength)
}

export const locationLayer = layer

export const node = makeLocationNode({ service: Service, layer, deps: [] })

import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { Cause, Effect, Exit, Schema, Stream } from "effect"
import { AnthropicMessages, BedrockConverse, Gemini, OpenAIChat, OpenAIResponses } from "../../src/protocols"
import { BedrockEventStream } from "../../src/protocols/bedrock-event-stream"
import { sseFraming } from "../../src/protocols/shared"
import type { Protocol } from "../../src/route/protocol"
import { LLMError, type LLMEvent, type LLMRequest } from "../../src/schema"

export interface StreamCase {
  readonly name: string
  readonly protocol: string
  readonly store?: boolean
  readonly frames: ReadonlyArray<string>
}

const RECORDINGS = path.join(import.meta.dir, "../fixtures/recordings")

const DIRECTORIES: Record<string, string> = {
  "anthropic-messages": "anthropic-messages",
  "anthropic-messages-cache": "anthropic-messages",
  "bedrock-converse": "bedrock-converse",
  "cloudflare-ai-gateway": "openai-chat",
  "cloudflare-workers-ai": "openai-chat",
  gemini: "gemini",
  "openai-chat": "openai-chat",
  "openai-compatible-chat": "openai-chat",
  "openai-responses": "openai-responses",
  "openai-responses-cache": "openai-responses",
}

export const frameChunks = async (protocol: string, chunks: ReadonlyArray<Uint8Array>) => {
  const frames: string[] = []
  const bytes = Stream.fromIterable(chunks).pipe(Stream.rechunk(1))
  const framed: Stream.Stream<string | object, LLMError> =
    protocol === "bedrock-converse" ? BedrockEventStream.framing(protocol).frame(bytes) : sseFraming(bytes)
  const result = await Effect.runPromiseExit(
    Stream.runForEach(framed, (frame) =>
      Effect.sync(() => {
        frames.push(typeof frame === "string" ? frame : JSON.stringify(frame))
      }),
    ),
  )
  if (Exit.isSuccess(result)) return { frames }
  const error = Cause.squash(result.cause)
  if (!(error instanceof LLMError) || error.reason._tag !== "InvalidProviderOutput") throw error
  return { frames, fault: error.reason.message }
}

const run = <State>(
  protocol: Protocol<any, any, any, State>,
  input: StreamCase,
  open: (frame: string) => unknown = (frame) => frame,
): { readonly events: ReadonlyArray<LLMEvent>; readonly fault?: unknown } => {
  const decode = Schema.decodeUnknownExit(protocol.stream.event)
  const events: LLMEvent[] = []
  const request = { providerOptions: { openai: { store: input.store } } } as unknown as LLMRequest
  let state = protocol.stream.initial(request)
  for (const frame of input.frames) {
    const event = decode(open(frame))
    if (Exit.isFailure(event)) return { events, fault: "event" }
    const stepped = Effect.runSyncExit(protocol.stream.step(state, event.value))
    if (Exit.isFailure(stepped)) {
      const error = Cause.squash(stepped.cause)
      if (!(error instanceof LLMError) || error.reason._tag !== "InvalidProviderOutput") throw error
      return { events, fault: { message: error.reason.message, raw: error.reason.raw } }
    }
    state = stepped.value[0]
    events.push(...stepped.value[1])
    if (protocol.stream.terminal?.(event.value)) break
  }
  events.push(...(protocol.stream.onHalt?.(state) ?? []))
  return { events }
}

export const decodeStream = (input: StreamCase) => {
  const result = (() => {
    switch (input.protocol) {
      case "anthropic-messages":
        return run(AnthropicMessages.protocol, input)
      case "bedrock-converse":
        return run(BedrockConverse.protocol, input, JSON.parse)
      case "gemini":
        return run(Gemini.protocol, input)
      case "openai-chat":
        return run(OpenAIChat.protocol, input)
      case "openai-responses":
        return run(OpenAIResponses.protocol, input)
      default:
        throw new Error(`Unknown protocol ${input.protocol}`)
    }
  })()
  return JSON.parse(JSON.stringify(result), (_key, value) => (typeof value === "string" ? value.toWellFormed() : value))
}

export const recordedStreams = async (): Promise<StreamCase[]> => {
  const cases: StreamCase[] = []
  for (const [directory, protocol] of Object.entries(DIRECTORIES)) {
    for (const file of readdirSync(path.join(RECORDINGS, directory)).sort()) {
      const recording = JSON.parse(readFileSync(path.join(RECORDINGS, directory, file), "utf8"))
      for (const [index, interaction] of recording.interactions.entries()) {
        if (interaction.transport !== "http") continue
        const { body, bodyEncoding } = interaction.response
        const { frames } = await frameChunks(protocol, [Buffer.from(body, bodyEncoding ?? "utf8")])
        cases.push({
          name: `${directory}/${path.basename(file, ".json")}#${index}`,
          protocol,
          ...(protocol === "openai-responses" ? { store: false } : {}),
          frames,
        })
      }
    }
  }
  return cases
}

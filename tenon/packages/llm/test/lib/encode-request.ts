import { Cause, Effect, Exit, Schema } from "effect"
import { applyCachePolicy } from "../../src/cache-policy"
import { AnthropicMessages, Gemini, OpenAIChat, OpenAIResponses } from "../../src/protocols"
import { validateWith } from "../../src/protocols/shared"
import type { ProtocolBody } from "../../src/route/protocol"
import {
  GenerationOptions,
  LLMError,
  LLMRequest,
  Message,
  ToolChoice,
  ToolDefinition,
  type ModelToolSchemaCompatibility,
} from "../../src/schema"

export interface RequestCase {
  readonly name: string
  readonly protocol: string
  readonly request: {
    readonly model: {
      readonly id: string
      readonly route: string
      readonly outputLimit?: number
      readonly toolSchema?: ModelToolSchemaCompatibility
    }
    readonly system: ReadonlyArray<any>
    readonly messages: ReadonlyArray<any>
    readonly tools: ReadonlyArray<any>
    readonly toolChoice?: any
    readonly generation?: any
    readonly providerOptions?: any
    readonly cache?: any
  }
}

const PROTOCOLS = {
  "anthropic-messages": AnthropicMessages,
  gemini: Gemini,
  "openai-chat": OpenAIChat,
  "openai-responses": OpenAIResponses,
}

const run = <Body>(body: ProtocolBody<Body>, request: LLMRequest) => {
  const encode = Schema.encodeSync(Schema.fromJsonString(body.schema))
  const result = Effect.runSyncExit(
    body.from(applyCachePolicy(request)).pipe(Effect.flatMap(validateWith(Schema.decodeUnknownEffect(body.schema)))),
  )
  if (Exit.isSuccess(result)) return { body: encode(result.value) }
  const error = Cause.squash(result.cause)
  if (!(error instanceof LLMError) || error.reason._tag !== "InvalidRequest") throw error
  return { error: error.reason.message }
}

export const encodeRequest = (input: RequestCase): { readonly body?: string; readonly error?: string } => {
  const { model, messages, tools, toolChoice, generation, ...rest } = input.request
  const { route, protocol } = PROTOCOLS[input.protocol as keyof typeof PROTOCOLS]
  const request = new LLMRequest({
    ...rest,
    model: route.with({ id: model.route }).model({
      id: model.id,
      ...(model.outputLimit === undefined ? {} : { defaults: { limits: { output: model.outputLimit } } }),
      ...(model.toolSchema === undefined ? {} : { compatibility: { toolSchema: model.toolSchema } }),
    }),
    messages: messages.map((message) => new Message(message)),
    tools: tools.map((tool) => new ToolDefinition(tool)),
    ...(toolChoice === undefined ? {} : { toolChoice: new ToolChoice(toolChoice) }),
    ...(generation === undefined ? {} : { generation: new GenerationOptions(generation) }),
  })
  return run(protocol.body as ProtocolBody<unknown>, request)
}

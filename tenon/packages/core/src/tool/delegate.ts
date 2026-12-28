export * as DelegateTool from "./delegate"

import { ToolFailure } from "@tenon/llm"
import { Effect, Layer, Schema } from "effect"
import { makeLocationNode } from "../effect/app-node"
import { HarnessDelegation } from "../harness/delegation"
import { PermissionV2 } from "../permission"
import { ToolRegistry } from "./registry"
import { Tool } from "./tool"
import { Tools } from "./tools"

const wait = Schema.optional(Schema.Number.annotate({ description: "Seconds to wait for the result." }))

const task = {
  agent: Schema.String.annotate({ description: "Agent ID from list_agents." }),
  task: Schema.String.annotate({ description: "Complete instructions for the delegated agent." }),
  model: Schema.optional(Schema.String.annotate({ description: "Model ID from list_agents." })),
  reasoning_effort: Schema.optional(Schema.String),
  title: Schema.optional(Schema.String),
  wait_seconds: wait,
}

const inputs = {
  list_agents: Schema.Struct({
    agent: Schema.optional(Schema.String.annotate({ description: "Agent ID, to list more of that agent's models." })),
    query: Schema.optional(Schema.String.annotate({ description: "Only models whose ID or name contains this text." })),
  }),
  list_tasks: Schema.Struct({}),
  delegate_task: Schema.Struct(task),
  delegate_to_project: Schema.Struct({
    project_id: Schema.String.annotate({
      description: "Project ID from threads_overview's projects (or the Project's exact name).",
    }),
    ...task,
  }),
  project_lead: Schema.Struct({
    project_id: Schema.String.annotate({
      description: "Project ID from threads_overview's projects (or the Project's exact name).",
    }),
    goal: Schema.String.annotate({ description: "The outcome, the context the lead needs and what to report." }),
    agent: Schema.optional(
      Schema.String.annotate({
        description: "Agent ID from list_agents for the lead's orchestrator; overrides a setup chosen in the composer.",
      }),
    ),
    model: Schema.optional(
      Schema.String.annotate({
        description: "Model ID from list_agents for the lead's orchestrator; overrides a setup chosen in the composer.",
      }),
    ),
    reasoning_effort: Schema.optional(Schema.String),
    title: Schema.optional(Schema.String),
    wait_seconds: wait,
  }),
  task_result: Schema.Struct({ task_id: Schema.String, wait_seconds: wait }),
  cancel_task: Schema.Struct({ task_id: Schema.String }),
  message_task: Schema.Struct({
    task_id: Schema.String,
    text: Schema.String.annotate({ description: "What the agent should change or know." }),
  }),
  ask_orchestrator: Schema.Struct({
    question: Schema.String.annotate({ description: "The question, with the context needed to answer it." }),
    wait_seconds: wait,
  }),
}

const Output = Schema.Struct({ output: Schema.String })

const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const tools = yield* Tools.Service
    const permission = yield* PermissionV2.Service

    yield* tools
      .register(
        Object.fromEntries(
          HarnessDelegation.TOOLS.map((tool) => [
            tool.name,
            Tool.make({
              description: tool.description,
              input: inputs[tool.name],
              output: Output,
              toModelOutput: ({ output }) => [{ type: "text", text: output.output }],
              execute: (input, context) =>
                Effect.gen(function* () {
                  if (!["list_agents", "list_tasks", "task_result", "ask_orchestrator"].includes(tool.name))
                    yield* permission.assert({
                      action: "delegate",
                      resources: [
                        ("agent" in input ? input.agent : undefined) ?? "*",
                        ...("project_id" in input && input.project_id ? [`project:${input.project_id}`] : []),
                      ],
                      save: ["*"],
                      metadata: { tool: tool.name, ...input },
                      sessionID: context.sessionID,
                      agent: context.agent,
                      source: { type: "tool", messageID: context.assistantMessageID, callID: context.toolCallID },
                    })
                  const result = yield* Effect.tryPromise({
                    try: () => HarnessDelegation.invoke(tool.name, input, context.sessionID),
                    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
                  })
                  return { output: JSON.stringify(result, null, 2) }
                }).pipe(
                  Tool.mapError(
                    (error) =>
                      new ToolFailure({ message: error instanceof Error ? error.message : "Delegation failed" }),
                  ),
                ),
            }),
          ]),
        ),
      )
      .pipe(Effect.orDie)
  }),
)

export const node = makeLocationNode({
  name: "tool/delegate",
  layer,
  deps: [ToolRegistry.node, PermissionV2.node],
})

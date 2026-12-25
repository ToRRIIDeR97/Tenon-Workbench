import { LayerNode } from "@tenon/core/effect/layer-node"
import { SessionProjector } from "@tenon/core/session/projector"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Database } from "@tenon/core/database/database"
import { expect } from "bun:test"
import { Effect, Layer, Option, Schema } from "effect"
import { TenonEvent } from "@tenon/protocol/groups/event"
import { createHash } from "crypto"
import { mkdir, writeFile } from "fs/promises"
import path from "path"
import { Agent as AgentSvc } from "../../src/agent/agent"
import { BackgroundJob } from "@/background/job"
import { Command } from "../../src/command"
import { Config } from "@/config/config"
import { LSP } from "@/lsp/lsp"
import { MCP } from "../../src/mcp"
import { Permission } from "../../src/permission"
import { Plugin } from "../../src/plugin"
import { Provider as ProviderSvc } from "@/provider/provider"
import { Env } from "../../src/env"
import { Git } from "../../src/git"
import { Image } from "../../src/image/image"
import { Question } from "../../src/question"
import { Todo } from "../../src/session/todo"
import { Session } from "@/session/session"
import { LLM } from "../../src/session/llm"
import { MessageV2 } from "../../src/session/message-v2"
import { FSUtil } from "@tenon/core/fs-util"
import { SessionCompaction } from "../../src/session/compaction"
import { SessionSummary } from "../../src/session/summary"
import { Instruction } from "../../src/session/instruction"
import { SessionProcessor } from "../../src/session/processor"
import { SessionPrompt } from "../../src/session/prompt"
import { SessionRevert } from "../../src/session/revert"
import { SessionRunState } from "../../src/session/run-state"
import { SessionStatus } from "../../src/session/status"
import { Skill } from "../../src/skill"
import { SystemPrompt } from "../../src/session/system"
import { Snapshot } from "../../src/snapshot"
import { ToolRegistry } from "@/tool/registry"
import { Truncate } from "@/tool/truncate"
import { CrossSpawnSpawner } from "@tenon/core/cross-spawn-spawner"
import { Ripgrep } from "@tenon/core/ripgrep"
import { Format } from "../../src/format"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { reply, TestLLMServer } from "../lib/llm-server"
import { RuntimeFlags } from "@/effect/runtime-flags"

const steps = Number(process.env.AGENT_LOOP_STEPS ?? 120)
const files = Number(process.env.AGENT_LOOP_FILES ?? 3000)
const deltas = Number(process.env.AGENT_LOOP_DELTAS ?? 40)
const runs = Number(process.env.AGENT_LOOP_RUNS ?? 3)

const summary = Layer.succeed(
  SessionSummary.Service,
  SessionSummary.Service.of({
    summarize: () => Effect.void,
    diff: () => Effect.succeed([]),
    computeDiff: () => Effect.succeed([]),
  }),
)

const mcp = Layer.succeed(
  MCP.Service,
  MCP.Service.of({
    status: () => Effect.succeed({}),
    clients: () => Effect.succeed({}),
    instructions: () => Effect.succeed([]),
    tools: () => Effect.succeed({}),
    options: () => Effect.succeed([]),
    toolNames: () => Effect.succeed({}),
    prompts: () => Effect.succeed({}),
    resources: () => Effect.succeed({}),
    resourceTemplates: () => Effect.succeed({}),
    add: () => Effect.succeed({ status: { status: "disabled" as const } }),
    connect: () => Effect.void,
    disconnect: () => Effect.void,
    getPrompt: () => Effect.succeed(undefined),
    readResource: () => Effect.succeed(undefined),
    startAuth: () => Effect.die("unexpected"),
    authenticate: () => Effect.die("unexpected"),
    finishAuth: () => Effect.die("unexpected"),
    removeAuth: () => Effect.void,
    supportsOAuth: () => Effect.succeed(false),
    hasStoredTokens: () => Effect.succeed(false),
    getAuthStatus: () => Effect.succeed("not_authenticated" as const),
  }),
)

const lsp = Layer.succeed(
  LSP.Service,
  LSP.Service.of({
    init: () => Effect.void,
    status: () => Effect.succeed([]),
    hasClients: () => Effect.succeed(false),
    touchFile: () => Effect.void,
    diagnostics: () => Effect.succeed({}),
    hover: () => Effect.succeed(undefined),
    definition: () => Effect.succeed([]),
    references: () => Effect.succeed([]),
    implementation: () => Effect.succeed([]),
    documentSymbol: () => Effect.succeed([]),
    workspaceSymbol: () => Effect.succeed([]),
    prepareCallHierarchy: () => Effect.succeed([]),
    incomingCalls: () => Effect.succeed([]),
    outgoingCalls: () => Effect.succeed([]),
  }),
)

const root = LayerNode.group([
  SessionPrompt.node,
  Session.node,
  SessionProjector.node,
  MessageV2.node,
  Snapshot.node,
  LLM.node,
  Env.node,
  AgentSvc.node,
  Command.node,
  Permission.node,
  Plugin.node,
  Config.node,
  ProviderSvc.node,
  LSP.node,
  MCP.node,
  FSUtil.node,
  BackgroundJob.node,
  SessionStatus.node,
  SessionRunState.node,
  Database.node,
  EventV2Bridge.node,
  Question.node,
  Todo.node,
  ToolRegistry.node,
  Skill.node,
  Git.node,
  Ripgrep.node,
  Format.node,
  Truncate.node,
  SessionProcessor.node,
  Image.node,
  SessionCompaction.node,
  SessionRevert.node,
  Instruction.node,
  SystemPrompt.node,
  CrossSpawnSpawner.node,
  RuntimeFlags.node,
  LayerNode.make({ service: TestLLMServer, layer: TestLLMServer.layer, deps: [] }),
])

const it = testEffect(
  LayerNode.compile(root, [
    [SessionSummary.node, summary],
    [LSP.node, lsp],
    [MCP.node, mcp],
    [RuntimeFlags.node, RuntimeFlags.layer({ experimentalEventSystem: true })],
  ] as const),
)

function config(url: string) {
  return {
    $schema: "https://opencode.ai/config.json",
    provider: {
      test: {
        name: "Test",
        id: "test",
        env: [],
        npm: "@ai-sdk/openai-compatible",
        models: {
          "test-model": {
            id: "test-model",
            name: "Test Model",
            attachment: false,
            reasoning: false,
            temperature: false,
            tool_call: true,
            release_date: "2025-01-01",
            limit: { context: 10_000_000, output: 10000 },
            cost: { input: 0, output: 0 },
            options: {},
          },
        },
        options: { apiKey: "test-key", baseURL: url },
      },
    },
  }
}

async function populate(dir: string) {
  for (let i = 0; i < files; i += 100) {
    const sub = path.join(dir, "src", `pkg${Math.floor(i / 100)}`)
    await mkdir(sub, { recursive: true })
    await Promise.all(
      Array.from({ length: Math.min(100, files - i) }, (_, j) =>
        writeFile(path.join(sub, `file${i + j}.ts`), `export const value${i + j} = ${i + j}\n`.repeat(20)),
      ),
    )
  }
}

function toolFor(run: number, step: number, dir: string) {
  if (step % 10 === 9)
    return {
      name: "write",
      input: { filePath: path.join(dir, "out", `note${step}.md`), content: `run ${run} step ${step}\n` },
    }
  if (step % 2 === 0)
    return {
      name: "read",
      input: { filePath: path.join(dir, "src", `pkg${step % 30}`, `file${(step % 30) * 100}.ts`) },
    }
  return { name: "glob", input: { pattern: `src/pkg${step % 30}/file${(step % 30) * 100}*.ts` } }
}

function normalize(input: unknown) {
  return JSON.stringify(input)
    .replace(/\/tmp\/[^"\\/]+/g, "<tmp>")
    .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, "<date>")
    .replace(/(Today's date|date)[^"\\]*/g, "<date-line>")
}

it.instance(
  "agent loop benchmark",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const llm = yield* TestLLMServer
      yield* Effect.promise(() => writeFile(path.join(dir, "opencode.json"), JSON.stringify(config(llm.url))))
      yield* Effect.promise(() => populate(dir))
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const events = yield* EventV2Bridge.Service
      const encode = Schema.encodeUnknownOption(TenonEvent)
      let published = 0
      let sseMs = 0
      const off = yield* events.listen((event) =>
        Effect.sync(() => {
          published += 1
          const start = performance.now()
          Option.map(encode(event), (value) => `data: ${JSON.stringify(value)}\n\n`)
          sseMs += performance.now() - start
        }),
      )
      const samples: number[] = []
      const digests: string[] = []
      for (let run = 0; run < runs; run++) {
        const session = yield* sessions.create({
          title: `bench ${run}`,
          permission: [{ permission: "*", pattern: "*", action: "allow" }],
        })
        yield* prompt.prompt({
          sessionID: session.id,
          agent: "build",
          noReply: true,
          parts: [{ type: "text", text: "explore the repository" }],
        })
        const before = yield* llm.calls
        for (let step = 0; step < steps; step++) {
          let item = reply()
          for (let d = 0; d < deltas; d++) item = item.text(`token${d} `)
          const tool = toolFor(run, step, dir)
          yield* llm.push(item.tool(tool.name, tool.input))
        }
        yield* llm.text("finished")
        published = 0
        sseMs = 0
        const start = performance.now()
        yield* prompt.loop({ sessionID: session.id })
        const elapsed = performance.now() - start
        samples.push(elapsed)
        expect((yield* llm.calls) - before).toBe(steps + 1)
        const inputs = (yield* llm.inputs).slice(before)
        const msgs = yield* MessageV2.filterCompactedEffect(session.id)
        const snapshots = msgs.flatMap((msg) =>
          msg.parts.flatMap((part) =>
            part.type === "step-start" || part.type === "step-finish"
              ? [part.snapshot ?? ""]
              : part.type === "patch"
                ? [`${part.hash}:${part.files.map((f) => path.relative(dir, f)).join(",")}`]
                : [],
          ),
        )
        const ordinal = new Map<string, number>()
        const label = (hash: string) => {
          if (!ordinal.has(hash)) ordinal.set(hash, ordinal.size)
          return `#${ordinal.get(hash)}`
        }
        for (let i = 0; i < snapshots.length; i++) snapshots[i] = snapshots[i]!.replace(/[0-9a-f]{40}/g, label)
        const tools = msgs.flatMap((msg) =>
          msg.parts.flatMap((part) =>
            part.type === "tool" && part.state.status === "completed"
              ? [`${part.tool}:${part.state.output.replaceAll(dir, "<dir>")}`]
              : [],
          ),
        )
        if (process.env.AGENT_LOOP_DUMP)
          yield* Effect.promise(() =>
            writeFile(
              `${process.env.AGENT_LOOP_DUMP}.${run}.json`,
              JSON.stringify(
                { inputs: JSON.parse(normalize(inputs.map((body) => body.messages))), snapshots, tools },
                null,
                1,
              ),
            ),
          )
        digests.push(
          createHash("sha256")
            .update(normalize(inputs.map((body) => body.messages)))
            .update(JSON.stringify(snapshots))
            .update(JSON.stringify(tools))
            .digest("hex")
            .slice(0, 16),
        )
        console.log(
          `AGENT_LOOP_RUN ${JSON.stringify({ run, ms: Math.round(elapsed), perStepMs: +(elapsed / (steps + 1)).toFixed(2), published, sseMs: Math.round(sseMs), snapshots: new Set(snapshots).size })}`,
        )
      }
      yield* off
      const sorted = samples.toSorted((a, b) => a - b)
      console.log(
        `AGENT_LOOP_RESULT ${JSON.stringify({ steps, files, deltas, runs, medianMs: Math.round(sorted[Math.floor(sorted.length / 2)]), minMs: Math.round(sorted[0]), digest: digests })}`,
      )
    }),
  { git: true },
  600_000,
)

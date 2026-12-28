import { afterEach, describe, expect, test } from "bun:test"
import { NodeHttpServer, NodeServices } from "@effect/platform-node"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { Config, Effect, Layer } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse, HttpRouter, HttpServer } from "effect/http"
import { layerWebSocketConstructorGlobal } from "effect/socket/Socket"
import { AppNodeBuilder } from "@tenon/core/effect/app-node-builder"
import { LayerNode } from "@tenon/core/effect/layer-node"
import { CrossSpawnSpawner } from "@tenon/core/cross-spawn-spawner"
import { Database } from "@tenon/core/database/database"
import { Ripgrep } from "@tenon/core/ripgrep"
import { Workspace } from "../../src/control-plane/workspace"
import { InstanceBootstrap as InstanceBootstrapService } from "../../src/project/bootstrap-service"
import { InstanceStore } from "../../src/project/instance-store"
import { Project } from "../../src/project/project"
import { HttpApiApp } from "../../src/server/routes/instance/httpapi/server"
import { AgentAppTools } from "../../src/agents/app-tools"
import { CommandActionLog } from "../../src/agents/command-action-log"
import { CommandMemory } from "../../src/agents/command-memory"
import COMMAND_AGENT from "../../src/agents/command-agent.md" with { type: "text" }
import { MessageID, PartID, type SessionID } from "@/session/schema"
import { Session } from "@/session/session"
import { resetDatabase } from "../fixture/db"
import { disposeAllInstances, provideInstanceEffect, TestInstance, tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const appLayer = AppNodeBuilder.build(
  LayerNode.group([InstanceStore.node, Project.node, Session.node, Workspace.node, Database.node, Ripgrep.node]),
  [
    [
      InstanceStore.bootstrapNode,
      Layer.succeed(InstanceBootstrapService.Service, InstanceBootstrapService.Service.of({ run: Effect.void })),
    ],
  ],
)
const servedRoutes: Layer.Layer<never, Config.ConfigError, HttpServer.HttpServer> = HttpRouter.serve(
  HttpApiApp.routes,
  { disableListenLog: true, disableLogger: true },
)
const it = testEffect(
  Layer.mergeAll(
    appLayer,
    servedRoutes.pipe(
      Layer.provide(layerWebSocketConstructorGlobal),
      Layer.provideMerge(NodeHttpServer.layerTest),
      Layer.provideMerge(NodeServices.layer),
    ),
    AppNodeBuilder.build(CrossSpawnSpawner.node),
  ),
)
const request = (route: string, init?: RequestInit) => {
  const url = new URL(route, "http://localhost")
  return HttpClientRequest.fromWeb(new Request(url, init)).pipe(
    HttpClientRequest.setUrl(url.pathname),
    HttpClient.execute,
  )
}
const json = <T>(response: HttpClientResponse.HttpClientResponse) =>
  response.status >= 200 && response.status < 300
    ? response.json.pipe(Effect.map((value) => value as T))
    : response.text.pipe(Effect.flatMap((text) => Effect.die(new Error(`${response.status} ${text}`))))

type Result = { isError: boolean; value: unknown }

const say = (sessionID: SessionID, role: "user" | "assistant", text: string) =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const id = MessageID.ascending()
    yield* sessions.updateMessage(
      (role === "user"
        ? {
            id,
            sessionID,
            role,
            time: { created: Date.now() },
            agent: "test",
            model: { providerID: "test", modelID: "test" },
            tools: {},
            mode: "",
          }
        : {
            id,
            sessionID,
            role,
            time: { created: Date.now() },
            parentID: id,
            modelID: "test",
            providerID: "test",
            mode: "",
            agent: "default",
            path: { cwd: "/", root: "/" },
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          }) as never,
    )
    yield* sessions.updatePart({ id: PartID.ascending(), sessionID, messageID: id, type: "text", text })
  })

const setup = Effect.gen(function* () {
  const test = yield* TestInstance
  const root = yield* tmpdirScoped()
  process.env.TENON_VAULT_DIR = root
  const headers = { "x-opencode-directory": test.directory, "content-type": "application/json" }
  const commandDirectory = yield* CommandMemory.directory()
  const project = yield* request("/second-brain/projects", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Alpha", outcome: "x" }),
  }).pipe(Effect.flatMap(json<{ id: string; location?: { path?: string } }>))
  const folder = path.join(test.directory, project.location?.path ?? "projects/Alpha")
  yield* Effect.promise(() => mkdir(folder, { recursive: true }))
  const command = yield* Session.use.create({ title: "Command" }).pipe(provideInstanceEffect(commandDirectory))
  const other = yield* Session.use.create({ title: "Other command" }).pipe(provideInstanceEffect(commandDirectory))
  const alpha = yield* Session.use.create({ title: "Alpha sync" }).pipe(provideInstanceEffect(folder))
  const general = yield* Session.use.create({ title: "General notes" }).pipe(provideInstanceEffect(test.directory))
  const elsewhere = yield* tmpdirScoped()
  const stray = yield* Session.use.create({ title: "Stray" }).pipe(provideInstanceEffect(elsewhere))
  const call = (name: string, args: Record<string, unknown>, caller = command.id) =>
    AgentAppTools.call(name, { workspace: test.directory, ...args }, { sessionID: caller }) as Effect.Effect<
      Result,
      never,
      never
    >
  return { test, root, headers, project, command, other, alpha, general, stray, call }
})

afterEach(async () => {
  delete process.env.TENON_VAULT_DIR
  await disposeAllInstances()
  await resetDatabase()
})

describe("Command Centre assistant", () => {
  it.instance("AC-2 and AC-4 setups are saved, read back and refused when malformed", () =>
    Effect.gen(function* () {
      const { headers } = yield* setup
      const empty = yield* request("/command-centre/setups", { headers }).pipe(Effect.flatMap(json<unknown>))
      expect(empty).toEqual({ setups: [] })
      const value = {
        active: "a",
        setups: [
          {
            id: "a",
            name: "",
            lead: { agent: "antigravity", model: "gemini-4-neon" },
            workers: [{ agent: "claude-code", model: "sonnet-5.6" }],
          },
        ],
      }
      const put = (body: unknown) =>
        request("/command-centre/setups", { method: "PUT", headers, body: JSON.stringify(body) })
      expect(yield* put(value).pipe(Effect.flatMap(json<unknown>))).toEqual(value)
      expect((yield* put({ setups: [{ id: "a", name: "x", lead: {}, workers: [] }] })).status).toBe(400)
      expect((yield* put({ setups: [...value.setups, ...value.setups] })).status).toBe(400)
      expect(yield* request("/command-centre/setups", { headers }).pipe(Effect.flatMap(json<unknown>))).toEqual(value)
    }),
  )

  it.instance("AC-8 recent_messages gives the user's own words, newest first, without notices", () =>
    Effect.gen(function* () {
      const { command, call } = yield* setup
      const folder = yield* CommandMemory.directory()
      for (const text of [
        "Ship the player first.",
        "[Tenon] Check-in on task_id ses_1",
        "/compact",
        "Keep the HUD small.",
      ])
        yield* say(command.id, "user", text).pipe(provideInstanceEffect(folder))
      const result = yield* call("recent_messages", {})
      expect(result.isError).toBe(false)
      expect((result.value as { messages: { text: string }[] }).messages.map((message) => message.text)).toEqual([
        "Keep the HUD small.",
        "Ship the player first.",
      ])
    }),
  )

  it.instance("AC-8 recent_messages stays within 12,000 characters and never cuts a message", () =>
    Effect.gen(function* () {
      const { command, call } = yield* setup
      const folder = yield* CommandMemory.directory()
      for (const letter of ["a", "b", "c"])
        yield* say(command.id, "user", letter.repeat(5_000)).pipe(provideInstanceEffect(folder))
      const { messages } = (yield* call("recent_messages", {})).value as { messages: { text: string }[] }
      expect(messages.map((message) => message.text[0])).toEqual(["c", "b"])
      expect(messages.every((message) => message.text.length === 5_000)).toBe(true)
    }),
  )

  it.instance("AC-8 only the Command Centre writes its memory pages", () =>
    Effect.gen(function* () {
      const { general, call } = yield* setup
      const page = { path: "Command Centre/You.md", body: "Prefers short updates." }
      expect((yield* call("notes_write", page, general.id)).isError).toBe(true)
      expect((yield* call("notes_write", { ...page, path: "command centre/you.md" }, general.id)).isError).toBe(true)
      expect((yield* call("notes_write", page)).isError).toBe(false)
      expect((yield* call("notes_read", { path: page.path })).isError).toBe(false)
    }),
  )

  it.instance("AC-10 an answer is logged with its question and reason", () =>
    Effect.gen(function* () {
      const { command } = yield* setup
      yield* AgentAppTools.answered(
        { sessionID: command.id },
        {
          taskID: "ses_lead",
          title: "Project lead",
          question: "Dash or slide?",
          answer: "Dash.",
          reason: "Picked on Tuesday.",
        },
      ) as Effect.Effect<void>
      const [entry] = yield* CommandActionLog.read
      expect(entry).toMatchObject({
        kind: "answer",
        sessionID: "ses_lead",
        title: "Project lead",
        question: "Dash or slide?",
        text: "Dash.",
        reason: "Picked on Tuesday.",
        by: command.id,
      })
    }),
  )
})

describe("AC-9 her instructions", () => {
  test("say when she answers, what goes to the user, and how to stay quiet", () => {
    for (const phrase of [
      "[quiet]",
      "hard to undo",
      "decided_by",
      "recent_messages",
      "Command Centre/You.md",
      "Command Centre/Projects.md",
      "Command Centre/Decisions.md",
      "spoken",
      "permission_reply",
    ])
      expect(COMMAND_AGENT).toContain(phrase)
  })
})

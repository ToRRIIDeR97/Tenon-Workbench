import { expect } from "bun:test"
import { Deferred, Effect, Exit, Fiber, Scope, Stream } from "effect"
import { LayerNode } from "@tenon/core/effect/layer-node"
import { AcpHarness } from "@tenon/core/harness/acp"
import { AppProcess } from "@tenon/core/process"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { testEffect } from "./lib/effect"

const it = testEffect(LayerNode.compile(AppProcess.node))

const agent = `
let buffer = ""
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n")
let prompt
process.stdin.on("data", (chunk) => {
  buffer += chunk
  const lines = buffer.split("\\n")
  buffer = lines.pop()
  for (const line of lines.filter(Boolean)) {
    const message = JSON.parse(line)
    if (message.method === "initialize") send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: {} } })
    if (message.method === "session/new") send({ id: message.id, result: { sessionId: "s1" } })
    if (message.method === "session/prompt") {
      prompt = message.id
      send({
        method: "session/update",
        params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Working" } } },
      })
    }
    if (message.method === "session/cancel") {
      if (process.argv[2]) require("fs").writeFileSync(process.argv[2], message.params.sessionId)
      send({ id: prompt, result: { stopReason: "cancelled" } })
    }
  }
})
`

it.live("a waiting steer ends a harness turn through session/cancel, and the turn finishes normally", () =>
  Effect.gen(function* () {
    const dir = yield* Effect.promise(() => fs.mkdtemp(path.join(os.tmpdir(), "tenon-acp-steer-")))
    const script = path.join(dir, "agent.cjs")
    yield* Effect.promise(() => Bun.write(script, agent))
    const process = yield* AppProcess.Service
    const session = yield* AcpHarness.open(process, {
      settings: { command: globalThis.process.execPath, args: [script], env: {}, models: [] },
      directory: dir,
      approve: () => Effect.succeed(false),
    })
    const steer = yield* Deferred.make<void>()
    const turn = yield* session
      .turn({ text: "Long task", steer: Deferred.await(steer) })
      .pipe(Stream.runCollect, Effect.forkChild)

    yield* Effect.sleep("200 millis")
    expect(turn.pollUnsafe()).toBeUndefined()

    yield* Deferred.succeed(steer, undefined)
    const events = yield* Fiber.join(turn).pipe(Effect.timeout("5 seconds"))
    expect(events.map((event) => event.type)).toEqual([
      "step-start",
      "text-start",
      "text-delta",
      "text-end",
      "step-finish",
      "finish",
    ])
    expect(events.at(-1)).toMatchObject({ reason: "stop" })
  }).pipe(Effect.scoped),
)

const slowToStop = `
let buffer = ""
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n")
const chunk = (text) =>
  send({
    method: "session/update",
    params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } },
  })
let live
process.stdin.on("data", (data) => {
  buffer += data
  const lines = buffer.split("\\n")
  buffer = lines.pop()
  for (const line of lines.filter(Boolean)) {
    const message = JSON.parse(line)
    if (message.method === "initialize") send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: {} } })
    if (message.method === "session/new") send({ id: message.id, result: { sessionId: "s1" } })
    if (message.method === "session/prompt") {
      if (live === undefined && message.params.prompt[0].text === "First") {
        live = message.id
        continue
      }
      chunk(live === undefined ? "Fresh" : "Overlap")
      send({ id: message.id, result: { stopReason: "end_turn" } })
    }
    if (message.method === "session/cancel")
      setTimeout(() => {
        chunk("Stale")
        const id = live
        live = undefined
        send({ id, result: { stopReason: "cancelled" } })
      }, 300)
  }
})
`

it.live("the turn after Stop waits for the old prompt, and none of its late output reaches the new reply", () =>
  Effect.gen(function* () {
    const dir = yield* Effect.promise(() => fs.mkdtemp(path.join(os.tmpdir(), "tenon-acp-stop-")))
    const script = path.join(dir, "agent.cjs")
    yield* Effect.promise(() => Bun.write(script, slowToStop))
    const process = yield* AppProcess.Service
    const session = yield* AcpHarness.open(process, {
      settings: { command: globalThis.process.execPath, args: [script], env: {}, models: [] },
      directory: dir,
      approve: () => Effect.succeed(false),
    })
    const first = yield* session.turn({ text: "First" }).pipe(Stream.runDrain, Effect.forkChild)
    yield* Effect.sleep("100 millis")
    yield* Fiber.interrupt(first)

    const events = yield* session.turn({ text: "Second" }).pipe(Stream.runCollect, Effect.timeout("5 seconds"))
    expect(events.flatMap((event) => (event.type === "text-delta" ? [event.text] : []))).toEqual(["Fresh"])
  }).pipe(Effect.scoped),
)

it.effect("a turn with no steer signal is left alone", () =>
  Effect.gen(function* () {
    let stopped = 0
    const stop = Effect.sync(() => stopped++)
    expect(yield* AcpHarness.stopOnSteer(Stream.make(1, 2), undefined, stop).pipe(Stream.runCollect)).toEqual([1, 2])
    expect(yield* AcpHarness.stopOnSteer(Stream.make(1, 2), Effect.never, stop).pipe(Stream.runCollect)).toEqual([1, 2])
    expect(stopped).toBe(0)
  }),
)

it.live("closing the runtime mid-turn cancels the turn on the agent instead of abandoning it", () =>
  Effect.gen(function* () {
    const dir = yield* Effect.promise(() => fs.mkdtemp(path.join(os.tmpdir(), "tenon-acp-close-")))
    const script = path.join(dir, "agent.cjs")
    const cancelled = path.join(dir, "cancelled.txt")
    yield* Effect.promise(() => Bun.write(script, agent))
    const process = yield* AppProcess.Service
    const scope = yield* Scope.make()
    const session = yield* AcpHarness.open(process, {
      settings: { command: globalThis.process.execPath, args: [script, cancelled], env: {}, models: [] },
      directory: dir,
      approve: () => Effect.succeed(false),
    }).pipe(Effect.provideService(Scope.Scope, scope))
    const turn = yield* session.turn({ text: "Long task" }).pipe(Stream.runCollect, Effect.forkChild)

    yield* Effect.sleep("200 millis")
    yield* Scope.close(scope, Exit.void)
    const events = yield* Fiber.join(turn).pipe(Effect.timeout("5 seconds"))
    expect(events.at(-1)).toMatchObject({ type: "finish", reason: "stop" })
    expect(yield* Effect.promise(() => fs.readFile(cancelled, "utf8"))).toBe("s1")
  }).pipe(Effect.scoped),
)

const backgroundAgent = `
let buffer = ""
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n")
let prompt
process.stdin.on("data", (chunk) => {
  buffer += chunk
  const lines = buffer.split("\\n")
  buffer = lines.pop()
  for (const line of lines.filter(Boolean)) {
    const message = JSON.parse(line)
    if (message.method === "initialize") send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: {} } })
    if (message.method === "session/new") send({ id: message.id, result: { sessionId: "s1" } })
    if (message.method === "session/prompt") {
      prompt = message.id
      send({
        method: "session/update",
        params: {
          sessionId: "s1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "toolu_bg",
            kind: "execute",
            title: "bun run dev",
            status: "pending",
            rawInput: { command: "bun run dev", run_in_background: true },
            content: [{ type: "terminal", terminalId: "toolu_bg" }],
            _meta: { terminal_info: { terminal_id: "toolu_bg" } },
          },
        },
      })
      send({
        method: "session/update",
        params: {
          sessionId: "s1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "toolu_bg",
            status: "completed",
            content: [{ type: "terminal", terminalId: "toolu_bg" }],
            _meta: { terminal_info: { terminal_id: "toolu_bg" } },
          },
        },
      })
      setTimeout(() => {
        send({
          method: "session/update",
          params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done" } } },
        })
        send({ id: prompt, result: { stopReason: "end_turn" } })
      }, 300)
    }
    if (message.method === "session/cancel") {
      if (process.argv[2]) require("fs").writeFileSync(process.argv[2], "cancelled")
      send({ id: prompt, result: { stopReason: "cancelled" } })
    }
  }
})
`

it.live("steering while an ACP background command is running does not send session/cancel", () =>
  Effect.gen(function* () {
    const dir = yield* Effect.promise(() => fs.mkdtemp(path.join(os.tmpdir(), "tenon-acp-steer-bg-")))
    const script = path.join(dir, "agent.cjs")
    const cancelled = path.join(dir, "cancelled.txt")
    yield* Effect.promise(() => Bun.write(script, backgroundAgent))
    const process = yield* AppProcess.Service
    const session = yield* AcpHarness.open(process, {
      settings: { command: globalThis.process.execPath, args: [script, cancelled], env: {}, models: [] },
      directory: dir,
      approve: () => Effect.succeed(false),
    })
    const steer = yield* Deferred.make<void>()
    const turn = yield* session
      .turn({ text: "Start dev server", steer: Deferred.await(steer) })
      .pipe(Stream.runCollect, Effect.forkChild)

    yield* Effect.sleep("120 millis")
    expect(session.backgroundWorking()).toBe(true)
    yield* Deferred.succeed(steer, undefined)

    const events = yield* Fiber.join(turn).pipe(Effect.timeout("5 seconds"))
    expect(events.flatMap((event) => (event.type === "text-delta" ? [event.text] : []))).toEqual(["Done"])
    expect(
      yield* Effect.promise(() =>
        fs.access(cancelled).then(
          () => true,
          () => false,
        ),
      ),
    ).toBe(false)
  }).pipe(Effect.scoped),
)

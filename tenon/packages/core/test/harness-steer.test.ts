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

const steeringAgent = `
let buffer = ""
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n")
let prompt
const mode = process.argv[2] || "inject"
const logFile = process.argv[3]
const record = (entry) => {
  if (logFile) require("fs").appendFileSync(logFile, JSON.stringify(entry) + "\\n")
}
process.stdin.on("data", (chunk) => {
  buffer += chunk
  const lines = buffer.split("\\n")
  buffer = lines.pop()
  for (const line of lines.filter(Boolean)) {
    const message = JSON.parse(line)
    if (message.method === "initialize")
      send({
        id: message.id,
        result: { protocolVersion: 1, agentCapabilities: {}, _meta: { steering: { supported: true } } },
      })
    if (message.method === "session/new") send({ id: message.id, result: { sessionId: "s1" } })
    if (message.method === "session/prompt") {
      prompt = message.id
      send({
        method: "session/update",
        params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Before" } } },
      })
      if (mode !== "inject") {
        setTimeout(() => {
          send({
            method: "session/update",
            params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Finished" } } },
          })
          send({ id: prompt, result: { stopReason: "end_turn" } })
        }, 250)
      }
    }
    if (message.method === "_session/steering") {
      record({ method: message.method, params: message.params })
      if (mode === "promptRequired") {
        send({ id: message.id, result: { outcome: "promptRequired", reason: "noRunningTurn" } })
        continue
      }
      if (mode === "reject") {
        send({ id: message.id, error: { code: -32603, message: "busy" } })
        continue
      }
      send({ id: message.id, result: { outcome: "injected" } })
      send({
        method: "session/update",
        params: {
          sessionId: "s1",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: message.params.prompt[0].text } },
        },
      })
      if (mode !== "multi" || message.params.prompt[0].text === "Second steer") {
        send({ id: prompt, result: { stopReason: "end_turn" } })
      }
    }
    if (message.method === "session/cancel") {
      record({ method: message.method, params: message.params })
      send({ id: prompt, result: { stopReason: "cancelled" } })
    }
  }
})
`

const nonSteeringAgent = `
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
      setTimeout(() => {
        send({
          method: "session/update",
          params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: " Done" } } },
        })
        send({ id: prompt, result: { stopReason: "end_turn" } })
      }, 250)
    }
    if (message.method === "session/cancel" || message.method === "_session/steering") {
      if (process.argv[2]) require("fs").writeFileSync(process.argv[2], message.method)
      send({ id: prompt, result: { stopReason: "cancelled" } })
    }
  }
})
`

it.live("steers a steering-capable ACP agent via _session/steering without sending session/cancel", () =>
  Effect.gen(function* () {
    const dir = yield* Effect.promise(() => fs.mkdtemp(path.join(os.tmpdir(), "tenon-acp-live-steer-")))
    const script = path.join(dir, "agent.cjs")
    const log = path.join(dir, "log.jsonl")
    yield* Effect.promise(() => Bun.write(script, steeringAgent))
    const process = yield* AppProcess.Service
    const session = yield* AcpHarness.open(process, {
      settings: { command: globalThis.process.execPath, args: [script, "inject", log], env: {}, models: [] },
      directory: dir,
      approve: () => Effect.succeed(false),
    })
    const steer = yield* Deferred.make<void>()
    let steered = false
    let promoted = 0
    const turn = yield* session
      .turn({
        text: "Long task",
        liveSteer: {
          wait: Effect.suspend(() => (steered ? Effect.never : Deferred.await(steer))),
          accept: (deliver) =>
            Effect.gen(function* () {
              steered = true
              const ok = yield* deliver({ text: "Change course", media: [] })
              if (ok) promoted += 1
              return ok
            }),
        },
      })
      .pipe(Stream.runCollect, Effect.forkChild)

    yield* Effect.sleep("120 millis")
    expect(turn.pollUnsafe()).toBeUndefined()

    yield* Deferred.succeed(steer, undefined)
    const events = yield* Fiber.join(turn).pipe(Effect.timeout("5 seconds"))
    expect(promoted).toBe(1)
    expect(events.flatMap((event) => (event.type === "text-delta" ? [event.text] : []))).toEqual([
      "Before",
      "Change course",
    ])
    const starts = events.flatMap((event) => (event.type === "text-start" ? [event.id] : []))
    expect(starts).toHaveLength(2)
    expect(starts[0]).not.toBe(starts[1])
    expect(events.at(-1)).toMatchObject({ type: "finish", reason: "stop" })
    const logged = (yield* Effect.promise(() => fs.readFile(log, "utf8")))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
    expect(logged).toEqual([
      {
        method: "_session/steering",
        params: {
          sessionId: "s1",
          prompt: [{ type: "text", text: "Change course" }],
          _meta: { steering: { idleBehavior: "promptRequired" } },
        },
      },
    ])
  }).pipe(Effect.scoped),
)

it.live("handles multiple live steers in one ACP turn and opens a fresh text block after each", () =>
  Effect.gen(function* () {
    const dir = yield* Effect.promise(() => fs.mkdtemp(path.join(os.tmpdir(), "tenon-acp-multi-steer-")))
    const script = path.join(dir, "agent.cjs")
    const log = path.join(dir, "log.jsonl")
    yield* Effect.promise(() => Bun.write(script, steeringAgent))
    const process = yield* AppProcess.Service
    const session = yield* AcpHarness.open(process, {
      settings: { command: globalThis.process.execPath, args: [script, "multi", log], env: {}, models: [] },
      directory: dir,
      approve: () => Effect.succeed(false),
    })
    const first = yield* Deferred.make<void>()
    const second = yield* Deferred.make<void>()
    const prompts = ["First steer", "Second steer"]
    let index = 0
    const turn = yield* session
      .turn({
        text: "Long task",
        liveSteer: {
          wait: Effect.suspend(() =>
            index === 0 ? Deferred.await(first) : index === 1 ? Deferred.await(second) : Effect.never,
          ),
          accept: (deliver) =>
            Effect.gen(function* () {
              const text = prompts[index]!
              index += 1
              return yield* deliver({ text, media: [] })
            }),
        },
      })
      .pipe(Stream.runCollect, Effect.forkChild)

    yield* Effect.sleep("80 millis")
    yield* Deferred.succeed(first, undefined)
    yield* Effect.sleep("80 millis")
    yield* Deferred.succeed(second, undefined)
    const events = yield* Fiber.join(turn).pipe(Effect.timeout("5 seconds"))
    expect(events.flatMap((event) => (event.type === "text-delta" ? [event.text] : []))).toEqual([
      "Before",
      "First steer",
      "Second steer",
    ])
    const starts = events.flatMap((event) => (event.type === "text-start" ? [event.id] : []))
    expect(new Set(starts).size).toBe(3)
    const logged = (yield* Effect.promise(() => fs.readFile(log, "utf8")))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
    expect(logged.map((entry) => entry.method)).toEqual(["_session/steering", "_session/steering"])
  }).pipe(Effect.scoped),
)

it.live("lets the turn finish without cancelling when _session/steering returns promptRequired", () =>
  Effect.gen(function* () {
    const dir = yield* Effect.promise(() => fs.mkdtemp(path.join(os.tmpdir(), "tenon-acp-steer-idle-")))
    const script = path.join(dir, "agent.cjs")
    const log = path.join(dir, "log.jsonl")
    yield* Effect.promise(() => Bun.write(script, steeringAgent))
    const process = yield* AppProcess.Service
    const session = yield* AcpHarness.open(process, {
      settings: { command: globalThis.process.execPath, args: [script, "promptRequired", log], env: {}, models: [] },
      directory: dir,
      approve: () => Effect.succeed(false),
    })
    const steer = yield* Deferred.make<void>()
    let promoted = 0
    const turn = yield* session
      .turn({
        text: "Long task",
        liveSteer: {
          wait: Deferred.await(steer),
          accept: (deliver) =>
            deliver({ text: "Change course", media: [] }).pipe(
              Effect.tap((ok) => (ok ? Effect.sync(() => void (promoted += 1)) : Effect.void)),
            ),
        },
      })
      .pipe(Stream.runCollect, Effect.forkChild)

    yield* Effect.sleep("80 millis")
    yield* Deferred.succeed(steer, undefined)
    const events = yield* Fiber.join(turn).pipe(Effect.timeout("5 seconds"))
    expect(promoted).toBe(0)
    expect(events.flatMap((event) => (event.type === "text-delta" ? [event.text] : []))).toEqual(["Before", "Finished"])
    const logged = (yield* Effect.promise(() => fs.readFile(log, "utf8")))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
    expect(logged.map((entry) => entry.method)).toEqual(["_session/steering"])
  }).pipe(Effect.scoped),
)

it.live("does not cancel an ACP agent without steering support when a steer arrives mid-turn", () =>
  Effect.gen(function* () {
    const dir = yield* Effect.promise(() => fs.mkdtemp(path.join(os.tmpdir(), "tenon-acp-steer-no-cancel-")))
    const script = path.join(dir, "agent.cjs")
    const sent = path.join(dir, "sent.txt")
    yield* Effect.promise(() => Bun.write(script, nonSteeringAgent))
    const process = yield* AppProcess.Service
    const session = yield* AcpHarness.open(process, {
      settings: { command: globalThis.process.execPath, args: [script, sent], env: {}, models: [] },
      directory: dir,
      approve: () => Effect.succeed(false),
    })
    const steer = yield* Deferred.make<void>()
    let accepted = 0
    const turn = yield* session
      .turn({
        text: "Long task",
        steer: Deferred.await(steer),
        liveSteer: {
          wait: Deferred.await(steer),
          accept: () =>
            Effect.sync(() => {
              accepted += 1
              return false
            }),
        },
      })
      .pipe(Stream.runCollect, Effect.forkChild)

    yield* Effect.sleep("80 millis")
    yield* Deferred.succeed(steer, undefined)
    const events = yield* Fiber.join(turn).pipe(Effect.timeout("5 seconds"))
    expect(accepted).toBe(0)
    expect(events.flatMap((event) => (event.type === "text-delta" ? [event.text] : []))).toEqual(["Working", " Done"])
    expect(events.at(-1)).toMatchObject({ type: "finish", reason: "stop" })
    expect(
      yield* Effect.promise(() =>
        fs.access(sent).then(
          () => true,
          () => false,
        ),
      ),
    ).toBe(false)
  }).pipe(Effect.scoped),
)

it.effect("detects steering capability from initialize _meta", () =>
  Effect.sync(() => {
    expect(AcpHarness.supportsSteering({ _meta: { steering: { supported: true } } })).toBe(true)
    expect(AcpHarness.supportsSteering({ _meta: { steering: { supported: false } } })).toBe(false)
    expect(AcpHarness.supportsSteering({})).toBe(false)
  }),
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

import { describe, expect, test } from "bun:test"
import { Effect, Fiber, Scope } from "effect"
import { AcpHarness } from "../src/harness/acp"
import { AcpTerminal } from "../src/harness/acp-terminal"
import { Pty } from "../src/pty"
import { PtyID } from "../src/pty/schema"

function makeFakePty() {
  let seq = 0
  const sessions = new Map<
    PtyID,
    {
      info: Pty.Info
      output: string
      killed: boolean
      removed: boolean
      onEnd?: (event: { exitCode?: number }) => void
    }
  >()
  const created: Pty.CreateOptions[] = []
  const killed: PtyID[] = []
  const removed: PtyID[] = []

  const service: Pty.Interface = {
    list: () => Effect.sync(() => [...sessions.values()].map((entry) => entry.info)),
    get: (id) =>
      Effect.suspend(() => {
        const entry = sessions.get(id)
        return entry ? Effect.succeed(entry.info) : Effect.fail(new Pty.NotFoundError({ ptyID: id }))
      }),
    create: (input) =>
      Effect.sync(() => {
        seq += 1
        created.push(input)
        const id = PtyID.make(`pty_test_${seq}`)
        const info: Pty.Info = {
          id,
          title: input.title ?? `Terminal ${seq}`,
          command: input.command ?? "sh",
          args: [...(input.args ?? [])],
          cwd: input.cwd ?? "/workspace",
          status: "running",
          pid: 1000 + seq,
          ...(input.sessionID ? { sessionID: input.sessionID } : {}),
        }
        sessions.set(id, { info, output: "", killed: false, removed: false })
        return info
      }),
    output: (id) =>
      Effect.suspend(() => {
        const entry = sessions.get(id)
        return entry
          ? Effect.succeed({ info: entry.info, output: entry.output })
          : Effect.fail(new Pty.NotFoundError({ ptyID: id }))
      }),
    update: (id, input) =>
      Effect.suspend(() => {
        const entry = sessions.get(id)
        if (!entry) return Effect.fail(new Pty.NotFoundError({ ptyID: id }))
        if (input.title) entry.info.title = input.title
        return Effect.succeed(entry.info)
      }),
    kill: (id) =>
      Effect.suspend(() => {
        const entry = sessions.get(id)
        if (!entry) return Effect.fail(new Pty.NotFoundError({ ptyID: id }))
        entry.killed = true
        killed.push(id)
        return Effect.void
      }),
    remove: (id) =>
      Effect.suspend(() => {
        const entry = sessions.get(id)
        if (!entry) return Effect.fail(new Pty.NotFoundError({ ptyID: id }))
        entry.removed = true
        removed.push(id)
        sessions.delete(id)
        return Effect.void
      }),
    write: (id) =>
      Effect.suspend(() => (sessions.has(id) ? Effect.void : Effect.fail(new Pty.NotFoundError({ ptyID: id })))),
    attach: (id, input) =>
      Effect.suspend<Pty.Attachment, Pty.NotFoundError | Pty.ExitedError, never>(() => {
        const entry = sessions.get(id)
        if (!entry) return Effect.fail(new Pty.NotFoundError({ ptyID: id }))
        if (entry.info.status !== "running") return Effect.fail(new Pty.ExitedError({ ptyID: id }))
        entry.onEnd = input.onEnd
        return Effect.succeed({
          replay: "",
          cursor: 0,
          write: () => {},
          activate: () => {},
          detach: () => {
            entry.onEnd = undefined
          },
        })
      }),
  }

  return {
    service,
    created,
    killed,
    removed,
    appendOutput(id: PtyID, chunk: string) {
      const entry = sessions.get(id)
      if (entry) entry.output += chunk
    },
    finish(id: PtyID, exitCode: number) {
      const entry = sessions.get(id)
      if (!entry) return
      entry.info.status = "exited"
      entry.info.exitCode = exitCode
      entry.onEnd?.({ exitCode })
    },
  }
}

describe("AcpTerminal", () => {
  test("truncateOutput keeps the tail within UTF-8 byte limits without splitting multi-byte chars", () => {
    expect(AcpTerminal.truncateOutput("hello", undefined)).toEqual({ output: "hello", truncated: false })
    expect(AcpTerminal.truncateOutput("hello", 10)).toEqual({ output: "hello", truncated: false })
    expect(AcpTerminal.truncateOutput("abcdef", 3)).toEqual({ output: "def", truncated: true })
    const multi = "a😀b"
    const clipped = AcpTerminal.truncateOutput(multi, 3)
    expect(clipped.truncated).toBe(true)
    expect(Buffer.byteLength(clipped.output, "utf8")).toBeLessThanOrEqual(3)
    expect(clipped.output).toBe("b")
  })

  test("handles terminal/create, output, wait_for_exit, kill, release and scope cleanup", async () => {
    const fake = makeFakePty()
    await Effect.runPromise(
      Effect.gen(function* () {
        const scope = yield* Scope.make()
        const handler = yield* AcpTerminal.make({
          pty: fake.service,
          sessionID: "ses_1",
          directory: "/repo",
          limit: 2,
        }).pipe(Effect.provideService(Scope.Scope, scope))

        const created = (yield* AcpHarness.handleRequest(
          {
            id: 1,
            method: "terminal/create",
            params: {
              sessionId: "acp_1",
              command: "bun",
              args: ["test"],
              env: [{ name: "CI", value: "1" }],
              outputByteLimit: 8,
            },
          },
          () => Effect.succeed(true),
          undefined,
          handler,
        )) as { terminalId: string }

        expect(created.terminalId).toBe("pty_test_1")
        expect(fake.created[0]).toMatchObject({
          command: "bun",
          args: ["test"],
          cwd: "/repo",
          env: { CI: "1" },
          sessionID: "ses_1",
        })

        fake.appendOutput(PtyID.make("pty_test_1"), "0123456789")
        const runningOut = yield* handler.handle("terminal/output", { terminalId: "pty_test_1" })!
        expect(runningOut).toEqual({ output: "23456789", truncated: true })

        const waitFiber = yield* Effect.forkChild(
          handler.handle("terminal/wait_for_exit", { terminalId: "pty_test_1" })!,
        )
        yield* Effect.yieldNow
        yield* handler.handle("terminal/kill", { terminalId: "pty_test_1" })!
        expect(fake.killed).toEqual([PtyID.make("pty_test_1")])
        expect(fake.removed).toEqual([])

        fake.finish(PtyID.make("pty_test_1"), 137)
        const exitStatus = yield* Fiber.join(waitFiber)
        expect(exitStatus).toEqual({ exitCode: 137, signal: null })

        const exitedOut = yield* handler.handle("terminal/output", { terminalId: "pty_test_1" })!
        expect(exitedOut).toEqual({
          output: "23456789",
          truncated: true,
          exitStatus: { exitCode: 137, signal: null },
        })

        yield* handler.handle("terminal/release", { terminalId: "pty_test_1" })!
        expect(fake.removed).toEqual([PtyID.make("pty_test_1")])

        const second = (yield* handler.handle("terminal/create", { command: "echo", args: ["hi"] })!) as {
          terminalId: string
        }
        expect(second.terminalId).toBe("pty_test_2")

        yield* Scope.close(scope, { _tag: "Success", value: undefined } as never)
        expect(fake.removed).toEqual([PtyID.make("pty_test_1"), PtyID.make("pty_test_2")])
      }),
    )
  })

  test("parseAcpNotification links ACP terminal content blocks onto tool input and result metadata", () => {
    const state = AcpHarness.acpState()
    const started = AcpHarness.parseAcpNotification(
      {
        method: "session/update",
        params: {
          sessionId: "s1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc_1",
            kind: "execute",
            title: "bun test",
            status: "in_progress",
            content: [{ type: "terminal", terminalId: "pty_acp_1" }],
          },
        },
      },
      "s1",
      state,
    )
    expect(started).toHaveLength(1)
    expect(started[0]).toMatchObject({
      type: "tool-call",
      name: "acp_execute",
      input: { terminalId: "pty_acp_1" },
    })

    const finished = AcpHarness.parseAcpNotification(
      {
        method: "session/update",
        params: {
          sessionId: "s1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc_1",
            status: "completed",
            content: [{ type: "terminal", terminalId: "pty_acp_1" }],
          },
        },
      },
      "s1",
      state,
    )
    expect(finished).toHaveLength(1)
    expect(finished[0]).toMatchObject({
      type: "tool-result",
      name: "acp_execute",
      providerMetadata: { acp: { terminalId: "pty_acp_1" } },
    })
  })
})

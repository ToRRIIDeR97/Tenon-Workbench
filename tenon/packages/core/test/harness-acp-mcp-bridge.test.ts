import { describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { createServer } from "node:http"
import type { McpServer } from "@tenon/core/harness/acp"
import { relayMcpServers } from "@tenon/core/harness/mcp-relay"
import { toStdioMcpServers } from "@tenon/core/harness/mcp-stdio-bridge"
import { Effect, Exit, Scope } from "effect"

describe("universal ACP stdio MCP bridge", () => {
  const httpServer: McpServer = {
    type: "http",
    name: "tenon",
    url: "http://127.0.0.1:43210/mcp",
    headers: [{ name: "Authorization", value: "Bearer secret-token" }],
  }

  const stdioServer: McpServer = {
    name: "local",
    command: "node",
    args: ["server.js"],
    env: [],
  }

  test("converts HTTP MCP servers to stdio without leaking headers into args and preserves stdio servers", () => {
    const resolved = toStdioMcpServers([httpServer, stdioServer], "/usr/bin/bun")
    expect(resolved).toHaveLength(2)
    expect(resolved[1]).toEqual(stdioServer)
    const bridged = resolved[0]!
    expect(bridged.name).toBe("tenon")
    expect(bridged.command).toBe("/usr/bin/bun")
    expect(bridged.args[0]).toBe("-e")
    expect(bridged.args.join(" ")).not.toContain("secret-token")
    expect(bridged.env).toEqual([
      { name: "BUN_BE_BUN", value: "1" },
      { name: "TENON_MCP_URL", value: "http://127.0.0.1:43210/mcp" },
    ])
  })

  test("forwards JSON-RPC requests and auth headers from stdio to the HTTP MCP endpoint", async () => {
    let seenAuth = ""
    const server = createServer((req, res) => {
      seenAuth = req.headers.authorization ?? ""
      let body = ""
      req.setEncoding("utf8")
      req.on("data", (chunk) => {
        body += chunk
      })
      req.on("end", () => {
        const msg = JSON.parse(body) as { id?: number; method?: string }
        if (msg.id === undefined) {
          res.writeHead(202).end()
          return
        }
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { method: msg.method, ok: true } }))
      })
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const address = server.address()
    if (!address || typeof address === "string") throw new Error("failed to bind test server")

    const scope = Effect.runSync(Scope.make())
    try {
      const relayed = await Effect.runPromise(
        relayMcpServers([
          {
            type: "http",
            name: "tenon",
            url: `http://127.0.0.1:${address.port}/mcp`,
            headers: [{ name: "Authorization", value: "Bearer bridge-test-token" }],
          },
        ]).pipe(Scope.provide(scope)),
      )
      const [bridged] = toStdioMcpServers(relayed)
      if (!bridged) throw new Error("expected stdio bridge")

      expect(JSON.stringify(bridged)).not.toContain("bridge-test-token")
      const relay = bridged.env.find((entry) => entry.name === "TENON_MCP_URL")!.value
      expect((await fetch(new URL("/guess", relay), { method: "POST", body: "{}" })).status).toBe(404)

      const env = { ...process.env }
      for (const entry of bridged.env) env[entry.name] = entry.value

      const child = spawn(bridged.command, [...bridged.args], { env, stdio: ["pipe", "pipe", "pipe"] })
      try {
        const reply = new Promise<string>((resolve, reject) => {
          let out = ""
          child.stdout.setEncoding("utf8")
          child.stdout.on("data", (chunk) => {
            out += chunk
            const idx = out.indexOf("\n")
            if (idx !== -1) resolve(out.slice(0, idx))
          })
          child.once("error", reject)
          child.once("exit", (code) => {
            if (!out.includes("\n")) reject(new Error(`bridge exited early with ${code}`))
          })
        })

        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n")
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list" }) + "\n")

        const line = await reply
        expect(JSON.parse(line)).toEqual({ jsonrpc: "2.0", id: 7, result: { method: "tools/list", ok: true } })
        expect(seenAuth).toBe("Bearer bridge-test-token")
      } finally {
        child.kill()
      }
      await Effect.runPromise(Scope.close(scope, Exit.void))
      expect(
        await fetch(relay, { method: "POST", body: "{}" }).then(
          () => "open",
          () => "closed",
        ),
      ).toBe("closed")
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void))
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  test("drops the call when a configured header can't be sent", async () => {
    const answered = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const [server] = yield* relayMcpServers([{ ...httpServer, headers: [{ name: "X-Key", value: "a\nb" }] }])
          if (!server || !("type" in server)) throw new Error("expected a relayed server")
          return yield* Effect.promise(() =>
            fetch(server.url, { method: "POST", body: "{}" }).then(
              () => true,
              () => false,
            ),
          )
        }),
      ),
    )
    expect(answered).toBe(false)
  })
})

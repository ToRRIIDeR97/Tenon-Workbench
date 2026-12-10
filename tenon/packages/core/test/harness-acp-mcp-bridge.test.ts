import { describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { createServer } from "node:http"
import type { McpServer } from "@tenon/core/harness/acp"
import { toStdioMcpServers } from "@tenon/core/harness/mcp-stdio-bridge"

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
      { name: "TENON_MCP_HEADERS", value: JSON.stringify(httpServer.headers) },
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

    try {
      const [bridged] = toStdioMcpServers([
        {
          type: "http",
          name: "tenon",
          url: `http://127.0.0.1:${address.port}/mcp`,
          headers: [{ name: "Authorization", value: "Bearer bridge-test-token" }],
        },
      ])
      if (!bridged) throw new Error("expected stdio bridge")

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
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})

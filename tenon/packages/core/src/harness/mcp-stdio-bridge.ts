import { which } from "../util/which"
import type { McpServer } from "./acp"

export type HttpMcpServer = Extract<McpServer, { readonly type: "http" }>
export type StdioMcpServer = Exclude<McpServer, { readonly type: "http" }>

export interface BridgeRuntimeOptions {
  readonly execPath?: string
  readonly isElectron?: boolean
  readonly find?: (command: string) => string | null
}

function isNativeBinary(candidate: string | null): candidate is string {
  return Boolean(candidate && !/\.(cmd|bat|ps1)$/i.test(candidate))
}

export function resolveBridgeRuntime(options?: BridgeRuntimeOptions): string {
  const execPath = options?.execPath ?? process.execPath
  const isElectron = options?.isElectron ?? Boolean(process.versions?.electron)
  if (!isElectron) return execPath
  const find = options?.find ?? which
  const candidates = [find("node"), find("bun")]
  return candidates.find(isNativeBinary) ?? candidates.find(Boolean) ?? "node"
}

const BRIDGE_SCRIPT = [
  'const url = process.env.TENON_MCP_URL ?? ""',
  'const headers = Object.fromEntries(JSON.parse(process.env.TENON_MCP_HEADERS ?? "[]").map((h) => [h.name, h.value]))',
  'let buffer = ""',
  'process.stdin.setEncoding("utf8")',
  'process.stdin.on("data", (chunk) => {',
  "  buffer += chunk",
  "  for (;;) {",
  '    const idx = buffer.indexOf("\\n")',
  "    if (idx === -1) break",
  "    const line = buffer.slice(0, idx).trim()",
  "    buffer = buffer.slice(idx + 1)",
  "    if (!line) continue",
  "    fetch(url, {",
  '      method: "POST",',
  '      headers: { "Content-Type": "application/json", Accept: "application/json", ...headers },',
  "      body: line,",
  "    })",
  "      .then(async (res) => {",
  "        const text = await res.text()",
  '        if (text.trim()) process.stdout.write(text.trim() + "\\n")',
  "      })",
  "      .catch((err) => {",
  "        try {",
  "          const req = JSON.parse(line)",
  "          if (req && req.id !== undefined) {",
  '            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32603, message: String(err) } }) + "\\n")',
  "          }",
  "        } catch {}",
  "      })",
  "  }",
  "})",
  "process.stdin.resume()",
].join("\n")

export function toStdioMcpServer(server: McpServer, execPath = resolveBridgeRuntime()): StdioMcpServer {
  if (!("type" in server)) return server
  return {
    name: server.name,
    command: execPath,
    args: ["-e", BRIDGE_SCRIPT],
    env: [
      { name: "BUN_BE_BUN", value: "1" },
      { name: "TENON_MCP_URL", value: server.url },
      { name: "TENON_MCP_HEADERS", value: JSON.stringify(server.headers) },
    ],
  }
}

export function toStdioMcpServers(
  servers: ReadonlyArray<McpServer>,
  execPath = resolveBridgeRuntime(),
): ReadonlyArray<StdioMcpServer> {
  return servers.map((server) => toStdioMcpServer(server, execPath))
}

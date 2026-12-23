import { expect, test } from "bun:test"
import path from "node:path"
import { mcpCases } from "../lib/mcp-cases"

const fixture = path.join(import.meta.dir, "../../../agent/tests/fixtures/mcp-cases.jsonl")

test.skipIf(process.platform !== "linux")(
  "MCP servers match the Rust agent",
  async () => {
    const lines: string[] = []
    await mcpCases(1, { talks: 12, checks: 3, signings: 14 }, (line) => lines.push(line + "\n"))
    if (process.env.UPDATE_MCP_CASES === "true") await Bun.write(fixture, lines.join(""))
    const expected = (await Bun.file(fixture).text()).split("\n")
    for (const [index, line] of lines.join("").split("\n").entries())
      if (line !== expected[index]) expect(JSON.parse(line)).toEqual(JSON.parse(expected[index] ?? "{}"))
    expect(lines).toHaveLength(expected.length - 1)
  },
  120_000,
)

import { expect, test } from "bun:test"
import path from "node:path"
import { lspCases } from "../lib/lsp-cases"

const fixture = path.join(import.meta.dir, "../../../agent/tests/fixtures/lsp-cases.jsonl")

test.skipIf(process.platform !== "linux" || process.arch !== "x64")(
  "language servers match the Rust agent",
  async () => {
    const lines: string[] = []
    await lspCases(1, 40, 48, (line) => lines.push(line + "\n"))
    if (process.env.UPDATE_LSP_CASES === "true") await Bun.write(fixture, lines.join(""))
    expect(lines.join("") === (await Bun.file(fixture).text())).toBe(true)
  },
  120_000,
)

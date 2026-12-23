import { expect, test } from "bun:test"
import path from "node:path"
import { formatCases } from "../lib/format-cases"

const fixture = path.join(import.meta.dir, "../../../agent/tests/fixtures/format-cases.jsonl")

test.skipIf(process.platform === "win32")(
  "formatters match the Rust agent",
  async () => {
    const lines: string[] = []
    await formatCases(1, 60, (line) => lines.push(line + "\n"))
    if (process.env.UPDATE_FORMAT_CASES === "true") await Bun.write(fixture, lines.join(""))
    expect(lines.join("") === (await Bun.file(fixture).text())).toBe(true)
  },
  60_000,
)

import { expect, test } from "bun:test"
import path from "node:path"
import { skillCases } from "../lib/skill-cases"

const fixture = path.join(import.meta.dir, "../../../agent/tests/fixtures/skill-cases.jsonl")

test.skipIf(process.platform === "win32")(
  "skills match the Rust agent",
  async () => {
    const lines: string[] = []
    await skillCases(1, 80, (line) => lines.push(line + "\n"))
    if (process.env.UPDATE_SKILL_CASES === "true") await Bun.write(fixture, lines.join(""))
    expect(lines.join("") === (await Bun.file(fixture).text())).toBe(true)
  },
  60_000,
)

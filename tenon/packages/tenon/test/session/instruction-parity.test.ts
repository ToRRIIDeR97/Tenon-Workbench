import { expect, test } from "bun:test"
import path from "node:path"
import { instructionCases } from "../lib/instruction-steps"

const fixture = path.join(import.meta.dir, "../../../agent/tests/fixtures/instruction-steps.jsonl")

test.skipIf(process.platform === "win32")("instruction files match the cases shared with the Rust agent", async () => {
  const lines: string[] = []
  await instructionCases(1000, 100, 4, (line) => lines.push(line + "\n"))
  if (process.env.UPDATE_INSTRUCTION_STEPS === "true") await Bun.write(fixture, lines.join(""))
  expect(lines.join("") === (await Bun.file(fixture).text())).toBe(true)
})

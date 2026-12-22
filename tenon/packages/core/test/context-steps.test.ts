import { expect, test } from "bun:test"
import path from "node:path"
import { contextCases } from "./lib/context-steps"

const FILE = path.join(import.meta.dir, "fixtures/context-steps.jsonl")

test.skipIf(process.platform === "win32")("system context matches the cases shared with the Rust agent", async () => {
  const lines: string[] = []
  await contextCases(100, 40, 8, (line) => lines.push(line + "\n"))
  const source = lines.join("")
  if (process.env.UPDATE_CONTEXT_STEPS === "true") await Bun.write(FILE, source)
  expect(source === (await Bun.file(FILE).text())).toBe(true)
})

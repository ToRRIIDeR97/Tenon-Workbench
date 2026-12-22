import { expect, test } from "bun:test"
import path from "node:path"
import { threadCases } from "./lib/run-thread-steps"

const FILE = path.join(import.meta.dir, "fixtures/thread-events.jsonl")

test("thread events store the rows shared with the Rust agent", async () => {
  const lines: string[] = []
  await threadCases(1, 12, 60, (line) => lines.push(line + "\n"))
  const source = lines.join("")
  if (process.env.UPDATE_THREAD_EVENTS === "true") await Bun.write(FILE, source)
  expect(source === (await Bun.file(FILE).text())).toBe(true)
})

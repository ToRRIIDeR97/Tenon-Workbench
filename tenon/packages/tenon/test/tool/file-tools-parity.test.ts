import { expect, test } from "bun:test"
import path from "node:path"
import { toolCases, toolDefinitions } from "../lib/file-tool-steps"

const AGENT = path.join(import.meta.dir, "../../../agent")
const update = process.env.UPDATE_FILE_TOOLS === "true"

async function same(file: string, source: string) {
  if (update) await Bun.write(file, source)
  expect(source === (await Bun.file(file).text())).toBe(true)
}

test.skipIf(process.platform === "win32")("file tools match the cases shared with the Rust agent", async () => {
  const lines: string[] = []
  await toolCases(1000, 40, 10, (line) => lines.push(line + "\n"))
  await same(path.join(AGENT, "tests/fixtures/file-tools.jsonl"), lines.join(""))
})

test("tool descriptions match the Rust agent", async () => {
  await same(path.join(AGENT, "src/tools/definitions.json"), await toolDefinitions())
})

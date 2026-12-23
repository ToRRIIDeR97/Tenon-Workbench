import { expect, test } from "bun:test"
import path from "node:path"
import { shellDescriptions, shellRuns, shellScans } from "../lib/shell-cases"

const agent = path.join(import.meta.dir, "../../../agent")
const update = process.env.UPDATE_SHELL_CASES === "true"

async function same(file: string, source: string) {
  const target = path.join(agent, file)
  if (update) await Bun.write(target, source)
  expect(source === (await Bun.file(target).text())).toBe(true)
}

test.skipIf(process.platform !== "linux")(
  "shell permission checks match the Rust agent",
  async () => {
    const lines: string[] = []
    await shellScans(1000, 500, (line) => lines.push(line + "\n"))
    await same("tests/fixtures/shell-scans.jsonl", lines.join(""))
  },
  60_000,
)

test.skipIf(process.platform !== "linux")(
  "shell runs match the Rust agent",
  async () => {
    const lines: string[] = []
    await shellRuns((line) => lines.push(line + "\n"))
    await same("tests/fixtures/shell-runs.jsonl", lines.join(""))
  },
  60_000,
)

test("shell descriptions match the Rust agent", async () => {
  await same("src/shell/descriptions.json", shellDescriptions())
})

import { expect, test } from "bun:test"
import path from "node:path"
import { turnCases } from "../lib/turn-cases"

const engine = path.join(import.meta.dir, "../../../engine")
const fixture = path.join(engine, "tests/fixtures/turn-cases.jsonl")
const update = process.env.UPDATE_TURN_CASES === "true"

test("model requests match the cases shared with the Rust engine", async () => {
  const lines: string[] = []
  await turnCases(2361, 40, (line) => lines.push(line + "\n"))
  if (update) await Bun.write(fixture, lines.join(""))
  const expected = (await Bun.file(fixture).text()).split("\n")
  for (const [index, line] of lines.join("").split("\n").entries())
    if (line !== expected[index]) expect(JSON.parse(line)).toEqual(JSON.parse(expected[index] ?? "{}"))
  expect(lines).toHaveLength(expected.length - 1)
})

test("system prompts match the ones the Rust engine embeds", async () => {
  const names = ["anthropic", "beast", "codex", "default", "gemini", "gpt", "kimi", "meta", "trinity"]
  for (const name of names) {
    const own = await Bun.file(path.join(import.meta.dir, `../../src/session/prompt/${name}.txt`)).text()
    const embedded = path.join(engine, `src/turn/prompts/${name}.txt`)
    if (update) await Bun.write(embedded, own)
    expect(await Bun.file(embedded).text()).toBe(own)
  }
})

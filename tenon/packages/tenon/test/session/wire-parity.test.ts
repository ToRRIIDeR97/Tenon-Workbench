import { expect, test } from "bun:test"
import path from "node:path"
import { wireCases } from "../lib/wire-cases"

const fixture = path.join(import.meta.dir, "../../../engine/tests/fixtures/wire-cases.jsonl")

test("provider requests and replies match the cases shared with the Rust engine", async () => {
  const lines: string[] = []
  await wireCases(7058, 120, (line) => lines.push(line + "\n"))
  if (process.env.UPDATE_WIRE_CASES === "true") await Bun.write(fixture, lines.join(""))
  const expected = (await Bun.file(fixture).text()).split("\n")
  for (const [index, line] of lines.join("").split("\n").entries())
    if (line !== expected[index]) expect(JSON.parse(line || "{}")).toEqual(JSON.parse(expected[index] || "{}"))
  expect(lines).toHaveLength(expected.length - 1)
})

import { expect, test } from "bun:test"
import path from "node:path"
import { webCases } from "../lib/web-cases"

const fixture = path.join(import.meta.dir, "../../../agent/tests/fixtures/web-cases.jsonl")

test("web tools match the cases shared with the Rust agent", async () => {
  const keys = ["EXA_API_KEY", "PARALLEL_API_KEY", "TENON_WEBSEARCH_PROVIDER"]
  expect(keys.filter((key) => process.env[key])).toEqual([])
  const lines: string[] = []
  await webCases((line) => lines.push(line + "\n"))
  if (process.env.UPDATE_WEB_CASES === "true") await Bun.write(fixture, lines.join(""))
  expect(lines.join("") === (await Bun.file(fixture).text())).toBe(true)
})

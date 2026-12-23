import { expect, test } from "bun:test"
import path from "node:path"
import { htmlCases } from "../lib/html-cases"

const fixture = path.join(import.meta.dir, "../../../agent/tests/fixtures/html-cases.jsonl")

test("pages convert to the text and Markdown shared with the Rust agent", async () => {
  const lines: string[] = []
  htmlCases(1000, 400, (line) => lines.push(line + "\n"))
  if (process.env.UPDATE_HTML_CASES === "true") await Bun.write(fixture, lines.join(""))
  expect(lines.join("") === (await Bun.file(fixture).text())).toBe(true)
})

import { expect, test } from "bun:test"
import path from "node:path"
import { frameChunks } from "./lib/decode-stream"
import { sharedChunks } from "./lib/generate-chunks"

const FILE = path.join(import.meta.dir, "fixtures/framed-streams.jsonl")

test("framed streams match the cases shared with the Rust engine", async () => {
  const lines = []
  for (const item of sharedChunks()) {
    const framed = await frameChunks(
      item.protocol,
      item.chunks.map((chunk) => Buffer.from(chunk, "hex")),
    )
    lines.push(JSON.stringify({ ...item, ...framed }) + "\n")
  }
  const source = lines.join("")
  if (process.env.UPDATE_FRAMED_STREAMS === "true") await Bun.write(FILE, source)
  expect(source === (await Bun.file(FILE).text())).toBe(true)
})

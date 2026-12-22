import { expect, test } from "bun:test"
import path from "node:path"
import { decodeStream, recordedStreams } from "./lib/decode-stream"
import { fixedStreams, generatedStreams } from "./lib/generate-streams"

const FILE = path.join(import.meta.dir, "fixtures/decoded-streams.jsonl")

test("decoded streams match the cases shared with the Rust engine", async () => {
  const cases = [...(await recordedStreams()), ...fixedStreams(), ...generatedStreams()]
  const source = cases.map((item) => JSON.stringify({ ...item, ...decodeStream(item) }) + "\n").join("")
  if (process.env.UPDATE_DECODED_STREAMS === "true") await Bun.write(FILE, source)
  expect(source === (await Bun.file(FILE).text())).toBe(true)
})

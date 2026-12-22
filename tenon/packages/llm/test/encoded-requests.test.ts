import { expect, test } from "bun:test"
import path from "node:path"
import { encodeRequest } from "./lib/encode-request"
import { sharedRequests } from "./lib/generate-requests"

const FILE = path.join(import.meta.dir, "fixtures/encoded-requests.jsonl")

test("request bodies match the cases shared with the Rust engine", async () => {
  const source = sharedRequests()
    .map((item) => JSON.stringify({ ...item, ...encodeRequest(item) }) + "\n")
    .join("")
  if (process.env.UPDATE_ENCODED_REQUESTS === "true") await Bun.write(FILE, source)
  expect(source === (await Bun.file(FILE).text())).toBe(true)
})

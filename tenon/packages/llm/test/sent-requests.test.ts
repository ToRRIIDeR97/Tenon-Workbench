import { expect, test } from "bun:test"
import path from "node:path"
import { sendRequest, sharedSends } from "./lib/send-request"

const FILE = path.join(import.meta.dir, "fixtures/sent-requests.jsonl")

test("sent requests match the cases shared with the Rust agent", async () => {
  const lines = []
  for (const item of sharedSends()) lines.push(JSON.stringify(await sendRequest(item)) + "\n")
  const source = lines.join("")
  if (process.env.UPDATE_SENT_REQUESTS === "true") await Bun.write(FILE, source)
  expect(source === (await Bun.file(FILE).text())).toBe(true)
})

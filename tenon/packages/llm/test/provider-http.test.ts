import { expect, test } from "bun:test"
import path from "node:path"
import { providerHttp, sharedHttp } from "./lib/provider-http"

const FILE = path.join(import.meta.dir, "fixtures/provider-http.jsonl")

test("provider failures and signatures match the cases shared with the Rust engine", async () => {
  const lines = []
  for (const item of sharedHttp()) lines.push(JSON.stringify(await providerHttp(item)) + "\n")
  const source = lines.join("")
  if (process.env.UPDATE_PROVIDER_HTTP === "true") await Bun.write(FILE, source)
  expect(source === (await Bun.file(FILE).text())).toBe(true)
})

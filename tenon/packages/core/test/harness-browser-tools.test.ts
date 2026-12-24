import { afterAll, expect, test } from "bun:test"
import { HarnessBrowserTools } from "../src/harness/browser-tools"

const bodies: Record<string, unknown>[] = []
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    if (new URL(request.url).pathname === "/browser_navigate") {
      bodies.push((await request.json()) as Record<string, unknown>)
      return Response.json({ text: "ok" })
    }
    return new Promise<Response>(() => {})
  },
})
process.env[HarnessBrowserTools.URL_ENV] = `http://127.0.0.1:${server.port}`
process.env[HarnessBrowserTools.TOKEN_ENV] = "test"

afterAll(() => {
  delete process.env[HarnessBrowserTools.URL_ENV]
  delete process.env[HarnessBrowserTools.TOKEN_ENV]
  void server.stop(true)
})

test("a tool past its time says it is still running, not that the request aborted", async () => {
  await expect(HarnessBrowserTools.call("device_install", {}, "ses_1", 0.05)).rejects.toThrow(
    "device_install is still running after 0.05 seconds.",
  )
})

test("forwards sessionID and project directory to the browser bridge", async () => {
  bodies.length = 0
  const result = await HarnessBrowserTools.call(
    "browser_navigate",
    { url: "http://127.0.0.1:3000" },
    "ses_darkhorse",
    5,
    "C:\\Projects\\Darkhorse",
  )
  expect(result).toEqual({ text: "ok" })
  expect(bodies.at(-1)).toEqual({
    url: "http://127.0.0.1:3000",
    sessionID: "ses_darkhorse",
    directory: "C:\\Projects\\Darkhorse",
  })
})

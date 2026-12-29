import { describe, expect, test } from "bun:test"
import { chmod, writeFile } from "node:fs/promises"
import path from "node:path"
import { HarnessComputerProxy } from "@tenon/core/harness/computer-proxy"
import { tmpdir } from "./fixture/tmpdir"

const driver = `#!${process.execPath}
process.stderr.write("x".repeat(4 * 1024 * 1024), () => {
  let buffer = ""
  process.stdin.on("data", (chunk) => {
    buffer += chunk
    for (let at = buffer.indexOf("\\n"); at >= 0; at = buffer.indexOf("\\n")) {
      const message = JSON.parse(buffer.slice(0, at))
      buffer = buffer.slice(at + 1)
      if (message.id) process.stdout.write(JSON.stringify({ id: message.id, result: { tools: [] } }) + "\\n")
    }
  })
})
`

describe("computer use driver client", () => {
  test.skipIf(process.platform === "win32")("drains a chatty driver's error output", async () => {
    await using dir = await tmpdir()
    const file = path.join(dir.path, "driver")
    await writeFile(file, driver)
    await chmod(file, 0o755)
    const client = HarnessComputerProxy.driverClient(() => file, 10_000)
    expect(await client.tools()).toEqual([])
    client.stop()
  })
})

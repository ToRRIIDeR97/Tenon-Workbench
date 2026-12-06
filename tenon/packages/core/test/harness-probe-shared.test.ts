import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { AcpHarness } from "@tenon/core/harness/acp"
import { Harness } from "@tenon/schema/harness"

const instance = { id: Harness.InstanceID.make("claude-code"), driver: Harness.AcpDriver, name: "Claude Code" }
const settings = { command: "claude-agent-acp", args: [], env: {}, models: [] }
const unusedProcess = {} as Parameters<typeof AcpHarness.probe>[0]

describe("a probe reuses the handshake of a model discovery", () => {
  test("the discovery's agent info makes the harness available without a second process", async () => {
    const result = await Effect.runPromise(
      AcpHarness.probe(
        unusedProcess,
        instance,
        settings,
        "/",
        undefined,
        Effect.succeed({ name: "Claude Code", version: "1.2.3" }),
      ),
    )
    expect(result.instance.status).toBe("available")
    expect(result.instance.version).toBe("1.2.3")
  })

  test("a discovery that can't start reports the same failure as a handshake", async () => {
    const result = await Effect.runPromise(
      AcpHarness.probe(
        unusedProcess,
        instance,
        settings,
        "/",
        undefined,
        Effect.fail(new Error("claude-agent-acp isn't installed or isn't on PATH.")),
      ),
    )
    expect(result.instance.status).toBe("unavailable")
    expect(result.instance.error).toBe("claude-agent-acp isn't installed or isn't on PATH.")
  })
})

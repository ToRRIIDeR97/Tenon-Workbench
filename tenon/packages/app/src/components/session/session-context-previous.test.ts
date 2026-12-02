import { describe, expect, test } from "bun:test"
import type { Message } from "@opencode-ai/sdk/v2/client"
import { getSessionContext } from "./session-context-metrics"

const assistant = (id: string, input: { harness?: string; contextUsed?: number; contextWindow?: number }) =>
  ({
    id,
    role: "assistant",
    providerID: "opencode",
    modelID: "deepseek-v4.1-flash-free",
    harnessInstanceID: input.harness,
    contextUsed: input.contextUsed,
    contextWindow: input.contextWindow,
    cost: 0,
    tokens: { input: 2_457, output: 169, reasoning: 17, cache: { read: 16_512, write: 0 } },
    time: { created: 1 },
  }) as unknown as Message

describe("AC-9 running external turn", () => {
  test("uses the context the same harness reported at the end of its last turn", () => {
    const context = getSessionContext(
      [
        assistant("a1", { harness: "opencode-acp", contextUsed: 30_416, contextWindow: 200_000 }),
        assistant("a2", { harness: "opencode-acp" }),
      ],
      [],
    )
    expect(context?.reported).toBe(true)
    expect(context?.total).toBe(30_416)
    expect(context?.limit).toBe(200_000)
    expect(context?.usage).toBe(15)
  })

  test("a mid-turn report without a window size inherits the harness's previous window", () => {
    const context = getSessionContext(
      [
        assistant("a1", { harness: "antigravity", contextUsed: 173_022, contextWindow: 1_048_576 }),
        assistant("a2", { harness: "antigravity", contextUsed: 185_000 }),
      ],
      [],
    )
    expect(context?.reported).toBe(true)
    expect(context?.total).toBe(185_000)
    expect(context?.limit).toBe(1_048_576)
    expect(context?.usage).toBe(18)
  })

  test("a first turn with no report yet stays not reported", () => {
    const context = getSessionContext([assistant("a1", { harness: "opencode-acp" })], [])
    expect(context?.reported).toBe(false)
  })
})

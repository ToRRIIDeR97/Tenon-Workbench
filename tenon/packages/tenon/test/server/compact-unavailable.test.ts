import { describe, expect, test } from "bun:test"
import { SessionV2 } from "@tenon/core/session"
import { compactUnavailable } from "@tenon/server/handlers/session"

describe("AC-4 compact refusals", () => {
  test("only a running or compacting session answers session.compact.busy", () => {
    expect(
      compactUnavailable(new SessionV2.OperationUnavailableError({ operation: "compact", busy: true })).service,
    ).toBe("session.compact.busy")
  })

  test("an unavailable outcome (nothing to compact, no summary, a harness that can't) keeps session.compact", () => {
    const refusal = compactUnavailable(new SessionV2.OperationUnavailableError({ operation: "compact" }))
    expect(refusal.service).toBe("session.compact")
    expect(refusal.service).not.toBe("session.compact.busy")
  })
})

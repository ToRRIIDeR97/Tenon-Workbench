import { describe, expect, test } from "bun:test"
import { createExpiringMap } from "../../src/mcp/expiring-map"

describe("pending OAuth entries", () => {
  test("expire once, and are kept while renewed or removed quietly", async () => {
    const expired: string[] = []
    const map = createExpiringMap<string>(40, (value) => expired.push(value))
    map.set("a", "first")
    map.set("b", "other")
    map.delete("b")
    await Bun.sleep(20)
    map.set("a", "second")
    await Bun.sleep(30)
    expect(map.get("a")).toBe("second")
    await Bun.sleep(40)
    expect(map.get("a")).toBeUndefined()
    expect(expired).toEqual(["second"])
  })
})

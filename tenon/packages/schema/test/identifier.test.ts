import { describe, expect, test } from "bun:test"
import { ascending, create, descending } from "../src/identifier"

describe("identifier", () => {
  test("ids keep their format and order across random pool refills", () => {
    const ids = Array.from({ length: 2_000 }, () => ascending())
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids.every((id) => /^[0-9a-f]{12}[0-9A-Za-z]{14}$/.test(id))).toBe(true)
    expect(ids.toSorted()).toEqual(ids)
  })

  test("descending ids sort newest first", () => {
    const older = create(true, 1_000)
    const newer = create(true, 2_000)
    expect([older, newer].toSorted()).toEqual([newer, older])
    expect(descending()).toHaveLength(26)
  })
})

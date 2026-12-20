import { describe, expect, test } from "bun:test"
import { Frontmatter } from "../src/frontmatter"

describe("Frontmatter", () => {
  test("reads front matter behind a UTF-8 byte order mark", () => {
    expect(Frontmatter.parse("﻿---\ntitle: Kept\n---\nbody").data).toEqual({ title: "Kept" })
  })

  test("refuses YAML alias bombs before expanding them", () => {
    const lines = ["a: &a [x, x, x, x, x, x, x, x, x, x]"]
    for (let i = 0; i < 30; i++) lines.push(`k${i}: [*a, *a]`)
    expect(() => Frontmatter.parse(`---\n${lines.join("\n")}\n---\nbody`)).toThrow("too_many_aliases")
    expect(Frontmatter.parse("---\nbase: &b 1\ncopy: *b\nnote: '5 * 3'\n---\n*emphasis*").data).toEqual({
      base: 1,
      copy: 1,
      note: "5 * 3",
    })
  })

  test("never evaluates JavaScript front matter, when reading or writing", () => {
    const code = "---js\nglobalThis.__tenonFrontmatterRan = true; ({ a: 1 })\n---\nbody"
    expect(() => Frontmatter.parse(code)).toThrow("javascript_disabled")
    const written = Frontmatter.stringify(code, { title: "T" })
    expect((globalThis as { __tenonFrontmatterRan?: boolean }).__tenonFrontmatterRan).toBeUndefined()
    expect(written).toBe(`---\ntitle: T\n---\n${code}\n`)
  })

  test("rebuilds dates, binaries, shared nodes and special numbers", () => {
    const parsed = Frontmatter.parse(
      "---\nwhen: 2024-01-02\nblob: !!binary aGk=\nnums: [.nan, -.inf, -0.0]\nkey: &k [1]\nsame: *k\n2024-01-02: dated\n---\r\nbody",
    )
    const data = parsed.data as Record<string, unknown>
    expect(data.when).toEqual(new Date(Date.UTC(2024, 0, 2)))
    expect(Buffer.isBuffer(data.blob) && data.blob.toString()).toBe("hi")
    expect(Object.is((data.nums as number[])[2], -0)).toBe(true)
    expect(Number.isNaN((data.nums as number[])[0])).toBe(true)
    expect(data.same).toBe(data.key)
    expect(data[String(new Date(Date.UTC(2024, 0, 2)))]).toBe("dated")
    expect(parsed.content).toBe("body")
  })

  test("reports YAML errors the way js-yaml words them", () => {
    const error = (() => {
      try {
        Frontmatter.parse("---\na: 1\na: 2\n---\n")
      } catch (caught) {
        return caught as Error
      }
    })()
    expect(error).toBeInstanceOf(Frontmatter.YAMLException)
    expect(error?.name).toBe("YAMLException")
    expect(error?.message).toBe("duplicated mapping key at line 3, column 1:\n    a: 2\n    ^")
    expect(() => Frontmatter.parse("---json\n{bad}\n---\n")).toThrow(SyntaxError)
    expect(() => Frontmatter.parse("---toml\nx = 1\n---\n")).toThrow('gray-matter engine "toml" is not registered')
  })
})

import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"

const packages = join(import.meta.dir, "..", "..")
const roots = ["app/src", "ui/src", "session-ui/src"].map((path) => join(packages, path))

function cssFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : cssFiles(path)
    return entry.name.endsWith(".css") ? [path] : []
  })
}

function universalSiblingSelectors(css: string) {
  return css
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /[{,]$/.test(line) && /[+~]\s*(\*|:(?!:))/.test(line))
}

describe("css selector cost", () => {
  test("flags sibling combinators whose right side has no tag, class, id or attribute", () => {
    expect(universalSiblingSelectors('[data-component="list"] > * + * {')).toHaveLength(1)
    expect(universalSiblingSelectors('  > *:not([role="presentation"]) + *:not([role="presentation"]) {')).toHaveLength(
      1,
    )
    expect(universalSiblingSelectors("a ~ :not(.x),")).toHaveLength(1)
    expect(universalSiblingSelectors('> [role="option"] + [role="option"] {')).toHaveLength(0)
    expect(universalSiblingSelectors('[data-component="list"] > :not(:first-child) {')).toHaveLength(0)
    expect(universalSiblingSelectors("  width: calc(100% + 2px);")).toHaveLength(0)
  })

  test("no stylesheet uses a universal sibling selector, which restyles whole timeline rows as they mount", () => {
    const offenders = roots
      .flatMap(cssFiles)
      .flatMap((path) =>
        universalSiblingSelectors(readFileSync(path, "utf8")).map((line) => `${relative(packages, path)}: ${line}`),
      )
    expect(offenders).toEqual([])
  })
})

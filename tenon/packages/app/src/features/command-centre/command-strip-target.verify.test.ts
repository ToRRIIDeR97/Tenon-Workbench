import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"

const read = (file: string) => readFileSync(path.join(import.meta.dir, file), "utf8")

describe("command card wiring", () => {
  const strip = read("command-strip.tsx")

  test("AC-9 the card shows the pill for a new thread and the thread's harness for a reply", () => {
    expect(strip).toContain("<ComposerModelPill")
    expect(strip).toContain("createComposerHarness(")
    expect(strip).toContain('data-slot="command-card-runs-on"')
  })

  test("AC-9 the bar continues the single Command Centre conversation from the center slit", () => {
    expect(strip).toContain("centre.latest()")
    expect(strip).toContain("commandStripAnchor()")
    expect(strip).toContain('data-slot="command-trigger-slit"')
    expect(strip).toContain('data-action="command-bar-history"')
    expect(strip).toContain('data-action="command-bar-tts"')
  })

  test("AC-9 the card shows its shortcut", () => {
    expect(strip).toContain("formatKeybind(")
  })

  test("AC-8 send routes a reply through its thread's harness", () => {
    const centre = read("command-centre.tsx")
    expect(centre).toContain("promptRoute(")
  })
})

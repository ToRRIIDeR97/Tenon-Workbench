import { beforeAll, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { islands, loadIslands, type UsageParts } from "../src"
import golden from "./usage-composition.golden.json"

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const sorted = (markup: string) =>
  markup
    .replace(/<!--.*?-->/g, "")
    .replace(/(?:width: max|background: color-mix)\([^;]*\);\s?/g, "")
    .replace(/ style=""/g, "")
    .replace(/<([a-z][\w-]*)((?:\s[\w:-]+(?:="[^"]*")?)*)\s*>/gi, (_, tag: string, attributes: string) => {
      const list = (attributes.match(/\s[\w:-]+(?:="[^"]*")?/g) ?? []).map((item) => item.trim()).sort()
      return `<${tag}${list.map((item) => ` ${item}`).join("")}>`
    })

const fills = {
  input: "var(--v2-background-bg-accent)",
  output: "color-mix(in srgb, var(--v2-background-bg-accent) 62%, var(--v2-background-bg-base))",
  reasoning: "color-mix(in srgb, var(--v2-background-bg-accent) 34%, var(--v2-background-bg-base))",
  cacheWrite: "var(--v2-background-bg-layer-04)",
  cacheRead: "var(--v2-background-bg-layer-03)",
}
const labels = {
  input: "Input",
  output: "Output",
  reasoning: "Reasoning",
  cacheWrite: "Cache write",
  cacheRead: "Cache read",
}
const note = "As each harness reports it. Plan sign-ins aren't billed per token."
const part = (kind: keyof typeof fills, value: string, width: string) => ({
  kind,
  label: labels[kind],
  value,
  width,
  fill: fills[kind],
  shown: value !== "0",
})
const month: UsageParts = {
  total: "7,400",
  summary: "tokens in the last 30 days",
  cost: "$3.25 reported cost",
  note,
  revealed: true,
  parts: [
    part("input", "1,200", "max(3px, 16.2162% - 2px)"),
    part("output", "800", "max(3px, 10.8108% - 2px)"),
    part("reasoning", "100", "max(3px, 1.35135% - 2px)"),
    part("cacheWrite", "300", "max(3px, 4.05405% - 2px)"),
    part("cacheRead", "5,000", "max(3px, 67.5676% - 2px)"),
  ],
}
const week: UsageParts = {
  total: "900",
  summary: "tokens in the last 7 days",
  cost: "$0.00 reported cost",
  note,
  revealed: true,
  parts: [
    part("input", "0", "max(3px, 0% - 2px)"),
    part("output", "0", "max(3px, 0% - 2px)"),
    part("reasoning", "0", "max(3px, 0% - 2px)"),
    part("cacheWrite", "0", "max(3px, 0% - 2px)"),
    part("cacheRead", "900", "max(3px, 100% - 2px)"),
  ],
}

beforeAll(async () => {
  if (!(globalThis instanceof Window)) Object.setPrototypeOf(globalThis, Window.prototype)
  await loadIslands(readFileSync(path.join(import.meta.dir, "..", "pkg", "tenon_ui_leptos_bg.wasm")))
})

test("renders the same composition as the Solid usage section", async () => {
  const host = document.createElement("section")
  const island = new (islands()!.UsageComposition)(host, { ...month, revealed: false })
  expect(host.innerHTML).toContain("scaleX(0)")
  island.update(month)
  await settle()
  expect(sorted(host.innerHTML)).toBe(sorted(golden.month.join("")))
  island.update(week)
  await settle()
  expect(sorted(host.innerHTML)).toBe(sorted(golden.week.join("")))
  island.update(month)
  await settle()
  expect(sorted(host.innerHTML)).toBe(sorted(golden.month.join("")))
  island.unmount()
  island.free()
})

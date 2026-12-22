import { beforeAll, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { islands, loadIslands, type UsageDays } from "../src"
import golden from "./usage-days.golden.json"

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const sorted = (markup: string) =>
  markup
    .replace(/<!--.*?-->/g, "")
    .replace(/<([a-z][\w-]*)((?:\s[\w:-]+(?:="[^"]*")?)*)\s*>/gi, (_, tag: string, attributes: string) => {
      const list = (attributes.match(/\s[\w:-]+(?:="[^"]*")?/g) ?? []).map((item) => item.trim()).sort()
      return `<${tag}${list.map((item) => ` ${item}`).join("")}>`
    })

const view = (hovered: number, revealed = true): UsageDays => ({
  bars: golden.bars.map((bar) => ({ ...bar, day: bar.label.split(":")[0]! })),
  revealed,
  hovered,
  fresh: "var(--v2-background-bg-accent)",
  cached: "var(--v2-background-bg-layer-03)",
})

beforeAll(async () => {
  if (!(globalThis instanceof Window)) Object.setPrototypeOf(globalThis, Window.prototype)
  await loadIslands(readFileSync(path.join(import.meta.dir, "..", "pkg", "tenon_ui_leptos_bg.wasm")))
})

test("renders the same bars as the Solid usage chart", async () => {
  const host = document.createElement("ol")
  const island = new (islands()!.UsageDayBars)(
    host,
    view(-1, false),
    () => {},
    () => {},
  )
  expect(host.innerHTML).toContain("scaleY(0)")
  island.update(view(-1))
  await settle()
  expect(sorted(host.innerHTML)).toBe(sorted(golden.plain.join("")))
  island.update(view(9))
  await settle()
  expect(sorted(host.innerHTML)).toBe(sorted(golden.hovered.join("")))
  island.unmount()
  island.free()
})

test("reports hovering, focusing and picking a day by its index", () => {
  const host = document.createElement("ol")
  document.body.append(host)
  const hovered: number[] = []
  const picked: number[] = []
  const island = new (islands()!.UsageDayBars)(
    host,
    view(-1),
    (index) => hovered.push(index),
    (index) => picked.push(index),
  )
  const items = host.querySelectorAll("li")
  items[4]!.dispatchEvent(new MouseEvent("mouseenter"))
  items[7]!.querySelector("button")!.dispatchEvent(new FocusEvent("focus"))
  items[9]!.querySelector("button")!.click()
  expect(hovered).toEqual([4, 7])
  expect(picked).toEqual([9])
  island.unmount()
  island.free()
  host.remove()
})

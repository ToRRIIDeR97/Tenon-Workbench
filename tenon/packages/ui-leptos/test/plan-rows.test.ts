import { beforeAll, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { islands, loadIslands, type PlanRow } from "../src"
import golden from "./plan-rows.golden.json"

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const sorted = (markup: string) =>
  markup
    .replace(/<!--.*?-->/g, "")
    .replace(/<([a-z][\w-]*)((?:\s[\w:-]+(?:="[^"]*")?)*)\s*>/gi, (_, tag: string, attributes: string) => {
      const list = (attributes.match(/\s[\w:-]+(?:="[^"]*")?/g) ?? [])
        .map((item) => item.trim())
        .map((item) => (item.startsWith("class=") ? `class="${item.slice(7, -1).split(" ").sort().join(" ")}"` : item))
        .sort()
      return `<${tag}${list.map((item) => ` ${item}`).join("")}>`
    })

const rows: PlanRow[] = [
  { text: "Read the webhook handler", status: "completed" },
  { text: "Write the migration", status: "in_progress" },
  {
    text: "Run the tests and a very long step that has to wrap onto another line in the narrow panel column",
    status: "pending",
  },
  { text: "Dropped idea", status: "cancelled" },
]

beforeAll(async () => {
  if (!(globalThis instanceof Window)) Object.setPrototypeOf(globalThis, Window.prototype)
  await loadIslands(readFileSync(path.join(import.meta.dir, "..", "pkg", "tenon_ui_leptos_bg.wasm")))
})

test("renders the same plan as the Solid hub", async () => {
  const host = document.createElement("ul")
  const island = new (islands()!.PlanRows)(host, rows.slice(0, 1))
  island.update(rows)
  await settle()
  expect(sorted(host.innerHTML)).toBe(sorted(golden.rows.join("")))
  const text = host.querySelectorAll("li span")[1]
  island.update(rows.map((row, index) => (index === 1 ? { ...row, status: "completed" } : row)))
  await settle()
  expect(host.querySelectorAll("li span")[1]).toBe(text)
  expect(host.querySelectorAll('[data-component="loader-v2"]')).toHaveLength(0)
  expect(text?.className).toBe("type-body text-v2-text-text-muted")
  island.unmount()
  island.free()
})

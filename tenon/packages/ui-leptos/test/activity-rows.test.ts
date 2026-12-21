import { beforeAll, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { islands, loadIslands, type HubActivityRow } from "../src"
import golden from "./activity-rows.golden.json"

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

const rows: HubActivityRow[] = [
  { id: "act_stop", title: "Migrate the billing webhook", text: "", ago: "1m ago" },
  { id: "act_message", title: "Rotate the API keys", text: "Use the staging vault only.", ago: "10m ago" },
  {
    id: "act_start",
    title: "A very long title for a started thread that keeps going until it wraps onto a second line of the side card",
    text: "",
    ago: "1h ago",
  },
]

beforeAll(async () => {
  if (!(globalThis instanceof Window)) Object.setPrototypeOf(globalThis, Window.prototype)
  await loadIslands(readFileSync(path.join(import.meta.dir, "..", "pkg", "tenon_ui_leptos_bg.wasm")))
})

test("renders the same rows as the Solid hub activity list", async () => {
  const host = document.createElement("ul")
  const island = new (islands()!.HubActivityRows)(host, rows.slice(1))
  island.update(rows)
  await settle()
  expect(sorted(host.innerHTML)).toBe(sorted(golden.rows.join("")))
  const first = host.querySelector("li")
  island.update(rows.map((row) => (row.id === "act_stop" ? { ...row, text: "Stopped by you" } : row)))
  await settle()
  expect(host.querySelector("li")).toBe(first)
  expect(host.querySelector("li")?.textContent).toBe("Migrate the billing webhook: Stopped by you1m ago")
  island.unmount()
  island.free()
})

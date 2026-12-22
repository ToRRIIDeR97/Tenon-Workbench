import { beforeAll, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { islands, loadIslands } from "../src"
import golden from "./overview-rows.golden.json"

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const sorted = (markup: string) =>
  markup
    .replace(/<!--.*?-->/g, "")
    .replace(/<([a-z][\w-]*)((?:\s[\w:-]+(?:="[^"]*")?)*)\s*>/gi, (_, tag: string, attributes: string) => {
      const list = (attributes.match(/\s[\w:-]+(?:="[^"]*")?/g) ?? []).map((item) => item.trim()).sort()
      return `<${tag}${list.map((item) => ` ${item}`).join("")}>`
    })

beforeAll(async () => {
  if (!(globalThis instanceof Window)) Object.setPrototypeOf(globalThis, Window.prototype)
  await loadIslands(readFileSync(path.join(import.meta.dir, "..", "pkg", "tenon_ui_leptos_bg.wasm")))
})

test("renders the same upcoming and note rows as the Solid project overview", () => {
  const items = document.createElement("ul")
  const upcoming = new (islands()!.OverviewRows)(
    items,
    false,
    [
      { id: "event:ev_1", title: "Kickoff", date: "Dec 24" },
      { id: "task:tk_1", title: "Unscheduled task", date: "Unscheduled" },
    ],
    () => {},
  )
  expect(sorted(items.innerHTML)).toBe(sorted(golden.items.join("")))
  upcoming.unmount()
  upcoming.free()
  const host = document.createElement("ul")
  const notes = new (islands()!.OverviewRows)(
    host,
    true,
    [
      { id: "Notes/Linked.md", title: "Linked to project 1" },
      { id: "Notes/Second.md", title: "Second for project 1" },
    ],
    () => {},
  )
  expect(sorted(host.innerHTML)).toBe(sorted(golden.notes.join("")))
  notes.unmount()
  notes.free()
})

test("keeps a note row while its title changes, and opens by path", async () => {
  const host = document.createElement("ul")
  const opened: string[] = []
  const rows = [
    { id: "a.md", title: "A" },
    { id: "b.md", title: "B" },
  ]
  const list = new (islands()!.OverviewRows)(host, true, rows, (id) => opened.push(id))
  const first = host.querySelector("li")!
  list.update([rows[1]!, { id: "a.md", title: "Renamed" }])
  await settle()
  expect(host.querySelectorAll("li")[1]).toBe(first)
  expect(host.textContent).toBe("BRenamed")
  first.querySelector("button")!.click()
  expect(opened).toEqual(["a.md"])
  list.unmount()
  list.free()
})

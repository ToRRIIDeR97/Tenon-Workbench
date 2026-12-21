import { beforeAll, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { islands, loadIslands, type TodayRow } from "../src"
import golden from "./today-rows.golden.json"

const english: Record<string, string> = {
  "secondBrain.home.nothingToday": "Nothing scheduled today",
  "secondBrain.home.more": "{{count}} more",
  "secondBrain.home.allDay": "All day",
  "secondBrain.tasks.toggle": "Change completion for {{title}}",
  "secondBrain.tasks.overdue": "Overdue",
}
const translate = (key: string, params: Record<string, string>) =>
  (english[key] ?? key).replace(/{{(\w+)}}/g, (_, name: string) => params[name] ?? "")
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

const rows: TodayRow[] = [
  { kind: "task", id: "tk_6", title: "Alpha first" },
  { kind: "task", id: "tk_4", title: "Due today" },
  { kind: "event", id: "ev_4", title: "Empty start", start: "" },
  { kind: "event", id: "ev_2", title: "Offsite" },
  {
    kind: "task",
    id: "tk_1",
    title: "Send report",
    overdue: true,
    project: "A very long project name that keeps going and going past the card width",
  },
  { kind: "event", id: "ev_1", title: "Standup", start: "09:00", project: "Project 1" },
  { kind: "task", id: "tk_2", title: "Plan sprint" },
  {
    kind: "event",
    id: "ev_3",
    title: "Ünïcode review 😀 with a very long title that keeps going past the row",
    start: "14:30",
  },
]

beforeAll(async () => {
  if (!(globalThis instanceof Window)) Object.setPrototypeOf(globalThis, Window.prototype)
  await loadIslands(readFileSync(path.join(import.meta.dir, "..", "pkg", "tenon_ui_leptos_bg.wasm")))
})

test("renders the same rows as the Solid home page Today list", async () => {
  const host = document.createElement("ul")
  const list = new (islands()!.TodayRows)(
    host,
    rows,
    1,
    translate,
    () => {},
    () => {},
  )
  expect(sorted(host.innerHTML)).toBe(sorted(golden.rows.join("")))
  list.update([], 0, translate)
  await settle()
  expect(sorted(host.innerHTML)).toBe(sorted(golden.none))
  list.unmount()
  list.free()
})

test("keeps rows by kind and id, opens rows, and resets a toggled check", async () => {
  const host = document.body.appendChild(document.createElement("ul"))
  const opened: string[] = []
  const toggled: string[] = []
  const list = new (islands()!.TodayRows)(
    host,
    rows.slice(0, 3),
    0,
    translate,
    (kind, id) => opened.push(`${kind}:${id}`),
    (kind, id) => toggled.push(`${kind}:${id}`),
  )
  const first = host.querySelector("li")!
  const check = first.querySelector("input")!
  check.click()
  expect(toggled).toEqual(["task:tk_6"])
  expect(check.checked).toBe(true)
  list.update([rows[2]!, { ...rows[0]!, title: "Renamed" }], 2, translate)
  await settle()
  expect(host.querySelectorAll("li")[1]).toBe(first)
  expect(check.checked).toBe(false)
  expect(check.getAttribute("aria-label")).toBe("Change completion for Renamed")
  expect(host.textContent).toBe("All dayEmpty startRenamed2 more")
  host.querySelectorAll("button")[0]!.click()
  host.querySelectorAll("button")[2]!.click()
  expect(opened).toEqual(["event:ev_4", ":"])
  list.unmount()
  list.free()
  host.remove()
})

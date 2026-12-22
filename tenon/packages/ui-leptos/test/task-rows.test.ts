import { beforeAll, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { islands, loadIslands, type CalendarTaskRow } from "../src"
import golden from "./task-rows.golden.json"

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

const row = (id: string, title: string, meta: string[], extra: Partial<CalendarTaskRow> = {}): CalendarTaskRow => ({
  id,
  title,
  meta,
  overdue: "",
  source: "Local",
  selected: false,
  done: false,
  label: `Change completion for ${title}`,
  ...extra,
})
const long = "Overdue chore with a very long title that has to be truncated in the task row so it does"
const today = (selected: boolean) => [
  row("tk_late", long, ["Fri, Dec 18"], { overdue: "Overdue" }),
  row("tk_g", "Google errand", ["Mon, Dec 21", " · ", "My Tasks"], { source: "Google · Pending", selected }),
  row("tk_write", "Write the spec", ["Mon, Dec 21", " ", "11:00", " · No project"]),
]
const unscheduled = [
  row("tk_due", "Rotate signing secret", ["Wed, Dec 23"]),
  row("tk_gs", "Synced google errand", ["Fri, Dec 25", " · ", "Work"], { source: "Google" }),
  row("tk_none", "Someday idea", ["Unscheduled"]),
]
const completed = [
  row("tk_late", long, ["Fri, Dec 18"], { done: true }),
  row("tk_done", "Ship the webhook", ["Tue, Dec 22"], { done: true }),
]

beforeAll(async () => {
  if (!(globalThis instanceof Window)) Object.setPrototypeOf(globalThis, Window.prototype)
  await loadIslands(readFileSync(path.join(import.meta.dir, "..", "pkg", "tenon_ui_leptos_bg.wasm")))
})

test("renders the same rows as the Solid task list", async () => {
  const host = document.createElement("div")
  const island = new (islands()!.CalendarTaskRows)(host, today(false), () => {}, () => {})
  expect(sorted(host.innerHTML)).toBe(sorted(golden.today.join("")))
  const input = host.querySelector("input")
  island.update(today(true))
  await settle()
  expect(sorted(host.innerHTML)).toBe(sorted(golden.selected.join("")))
  expect(host.querySelector("input")).toBe(input)
  island.update(unscheduled)
  await settle()
  expect(sorted(host.innerHTML)).toBe(sorted(golden.unscheduled.join("")))
  island.update(completed)
  await settle()
  expect(sorted(host.innerHTML)).toBe(sorted(golden.completed.join("")))
  expect([...host.querySelectorAll("input")].map((item) => item.checked)).toEqual([true, true])
  island.unmount()
  island.free()
})

test("opens rows and toggles tasks by id", () => {
  const host = document.createElement("div")
  document.body.append(host)
  const calls: string[] = []
  const island = new (islands()!.CalendarTaskRows)(
    host,
    today(false),
    (id) => calls.push(`open ${id}`),
    (id) => calls.push(`toggle ${id}`),
  )
  host.querySelectorAll("button").forEach((button) => button.click())
  host.querySelectorAll("input").forEach((input) => input.dispatchEvent(new Event("change")))
  expect(calls).toEqual([
    "open tk_late",
    "open tk_g",
    "open tk_write",
    "toggle tk_late",
    "toggle tk_g",
    "toggle tk_write",
  ])
  island.unmount()
  island.free()
  host.remove()
})

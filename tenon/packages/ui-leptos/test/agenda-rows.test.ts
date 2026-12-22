import { beforeAll, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { islands, loadIslands, type CalendarAgendaDay } from "../src"
import golden from "./agenda-rows.golden.json"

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

const event = { task: false, project: "", label: "", checked: false, selected: false, source: "Local" }
const task = (key: string, title: string, time: string) => ({
  ...event,
  key,
  task: true,
  title,
  time,
  label: `Change completion for ${title}`,
})
const days = (selected: boolean): CalendarAgendaDay[] => [
  {
    key: "2026-12-21",
    weekday: "Mon",
    day: "21",
    today: true,
    items: [
      task("task:tk_late", "Overdue chore", ""),
      { ...event, key: "ev_standup", title: "Standup", time: "10:00 – 10:30" },
      task("task:tk_write", "Write the spec", "11:00 – 12:00"),
    ],
  },
  {
    key: "2026-12-22",
    weekday: "Tue",
    day: "22",
    today: false,
    items: [
      {
        ...event,
        key: "ev_offsite",
        title: "All day offsite with a very long title that has to be truncated in the agenda row",
        time: "All day",
        source: "Google",
      },
    ],
  },
  { key: "2026-12-23", weekday: "Wed", day: "23", today: false, items: [task("task:tk_due", "Rotate signing secret", "")] },
  {
    key: "2026-12-24",
    weekday: "Thu",
    day: "24",
    today: false,
    items: [{ ...event, key: "ev_review", title: "Billing review", time: "14:00 – 15:00", project: "proj_unknown", selected }],
  },
]

beforeAll(async () => {
  if (!(globalThis instanceof Window)) Object.setPrototypeOf(globalThis, Window.prototype)
  await loadIslands(readFileSync(path.join(import.meta.dir, "..", "pkg", "tenon_ui_leptos_bg.wasm")))
})

test("renders the same agenda as the Solid calendar", async () => {
  const host = document.createElement("div")
  const island = new (islands()!.CalendarAgenda)(host, days(false), () => {}, () => {})
  expect(sorted(host.innerHTML)).toBe(sorted(golden.initial.join("")))
  const input = host.querySelector("input")
  island.update(days(true))
  await settle()
  expect(sorted(host.innerHTML)).toBe(sorted(golden.selected.join("")))
  expect(host.querySelector("input")).toBe(input)
  island.unmount()
  island.free()
})

test("opens rows and toggles tasks by key", () => {
  const host = document.createElement("div")
  document.body.append(host)
  const calls: string[] = []
  const island = new (islands()!.CalendarAgenda)(
    host,
    days(false),
    (key) => calls.push(`open ${key}`),
    (key) => calls.push(`toggle ${key}`),
  )
  host.querySelectorAll("button").forEach((button) => button.click())
  host.querySelectorAll("input").forEach((input) => input.dispatchEvent(new Event("change")))
  expect(calls).toEqual([
    "open task:tk_late",
    "open ev_standup",
    "open task:tk_write",
    "open ev_offsite",
    "open task:tk_due",
    "open ev_review",
    "toggle task:tk_late",
    "toggle task:tk_write",
    "toggle task:tk_due",
  ])
  island.unmount()
  island.free()
  host.remove()
})

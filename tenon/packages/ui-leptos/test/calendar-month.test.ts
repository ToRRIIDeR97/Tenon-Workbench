import { beforeAll, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { islands, loadIslands, type CalendarMonthDay } from "../src"
import golden from "./calendar-month.golden.json"

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const sorted = (markup: string) =>
  markup
    .replace(/<!--.*?-->/g, "")
    .replaceAll("&amp;", "&")
    .replace(/<([a-z][\w-]*)((?:\s[\w:-]+(?:="[^"]*")?)*)\s*>/gi, (_, tag: string, attributes: string) => {
      const list = (attributes.match(/\s[\w:-]+(?:="[^"]*")?/g) ?? [])
        .map((item) => item.trim())
        .map((item) =>
          item.startsWith('class="') ? `class="${item.slice(7, -1).split(/\s+/).sort().join(" ")}"` : item,
        )
        .sort()
      return `<${tag}${list.map((item) => ` ${item}`).join("")}>`
    })

const day = (date: string, number: string, label: string, extra: Partial<CalendarMonthDay> = {}): CalendarMonthDay => ({
  date,
  day: number,
  today: false,
  inMonth: true,
  open: `Open ${label}`,
  new: `New event on ${label}`,
  items: [],
  moreLabel: "",
  ...extra,
})
const offsite = {
  kind: "event",
  id: "ev_offsite",
  title: "Offsite with a very long title that has to be truncated in the month cell",
} as const
const days = [
  day("2026-12-21", "21", "Monday, December 21, 2026", {
    today: true,
    items: [{ kind: "event", id: "ev_standup", time: "10:00", title: "Standup" }],
    more: "+5 more",
    moreLabel: "5 more items on Monday, December 21, 2026",
  }),
  day("2026-12-22", "22", "Tuesday, December 22, 2026", { items: [offsite] }),
  day("2026-12-23", "23", "Wednesday, December 23, 2026", {
    items: [offsite, { kind: "task", id: "tk_due", title: "Rotate signing secret" }],
  }),
  day("2027-01-04", "4", "Monday, January 4, 2027", {
    inMonth: false,
    items: [{ kind: "task", id: "tk_next", title: "Next month chore" }],
  }),
]

beforeAll(async () => {
  if (!(globalThis instanceof Window)) Object.setPrototypeOf(globalThis, Window.prototype)
  await loadIslands(readFileSync(path.join(import.meta.dir, "..", "pkg", "tenon_ui_leptos_bg.wasm")))
})

test("renders the same day cells as the Solid month grid", async () => {
  const host = document.createElement("div")
  const acts: string[][] = []
  const island = new (islands()!.CalendarMonth)(host, days, (...input) => acts.push(input))
  expect(sorted(host.innerHTML)).toBe(sorted(golden.cells.join("")))
  island.update(days.slice(1))
  await settle()
  expect(sorted(host.innerHTML)).toBe(sorted(golden.cells.slice(1).join("")))
  island.update(days)
  await settle()
  expect(sorted(host.innerHTML)).toBe(sorted(golden.cells.join("")))
  const tips = [...host.children[0]!.querySelectorAll('[data-component="tooltip-v2-trigger"]')]
  expect(tips.map((tip) => Reflect.get(tip, "tenonTooltip"))).toEqual([
    "New event on Monday, December 21, 2026",
    "Standup",
  ])
  host.children[0]!.querySelectorAll("button").forEach((button) => button.click())
  host.children[3]!.querySelectorAll("button")[2]!.click()
  expect(acts).toEqual([
    ["day", "2026-12-21", ""],
    ["new", "2026-12-21", ""],
    ["event", "2026-12-21", "ev_standup"],
    ["day", "2026-12-21", ""],
    ["task", "2027-01-04", "tk_next"],
  ])
  island.unmount()
  island.free()
})

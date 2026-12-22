import { beforeAll, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { islands, loadIslands, type RoutineRow } from "../src"
import golden from "./routine-rows.golden.json"

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const sorted = (markup: string) =>
  markup
    .replace(/<!--.*?-->/g, "")
    .replace(/switch-tenon-\d+/g, "switch-ID")
    .replace(/<([a-z][\w-]*)((?:\s[\w:-]+(?:="[^"]*")?)*)\s*>/gi, (_, tag: string, attributes: string) => {
      const list = (attributes.match(/\s[\w:-]+(?:="[^"]*")?/g) ?? []).map((item) => item.trim()).sort()
      return `<${tag}${list.map((item) => ` ${item}`).join("")}>`
    })

const base = {
  review: "Review page",
  critical: false,
  enabled: true,
  toggling: false,
  variant: "ghost",
  action: "Run now",
  busy: false,
}
const rows: RoutineRow[] = [
  {
    ...base,
    id: "r_brief",
    name: "Morning brief",
    href: "/projects?page=Routines%2FMorning%20brief.md&from=routines",
    schedule: "weekdays 08:30",
    last: "Nov 2, 2026, 8:30 AM",
    next: "Nov 3, 2026, 8:30 AM",
    toggleLabel: "Run Morning brief on its schedule",
  },
  {
    ...base,
    id: "r_review",
    name: "Weekly review",
    href: "/projects?page=Routines%2FWeekly%20review.md&from=routines",
    off: "Off",
    schedule: "weekly fri 16:00",
    last: "Never",
    next: "—",
    toggleLabel: "Run Weekly review on its schedule",
    enabled: false,
  },
  {
    ...base,
    id: "r_fail",
    name: "Inbox sweep",
    href: "/projects?page=Routines%2FInbox%20sweep.md&from=routines",
    unsupported: "Not supported yet, ignored: model, tools",
    schedule: "daily 07:00",
    last: "Nov 2, 2026, 7:00 AM",
    status: "Failed",
    critical: true,
    next: "Nov 3, 2026, 7:00 AM",
    toggleLabel: "Run Inbox sweep on its schedule",
  },
  {
    ...base,
    id: "r_new",
    name: "Repo digest",
    href: "/projects?page=Routines%2FRepo%20digest.md&from=routines",
    approval: "Needs approval",
    denied: "Last run couldn't use these, as nobody was there to approve: bash",
    schedule: "hourly",
    last: "Nov 2, 2026, 9:00 AM",
    status: "Running",
    next: "Nov 3, 2026, 9:00 AM",
    toggleLabel: "Run Repo digest on its schedule",
    action: "Approve",
    variant: "tonal",
  },
  {
    ...base,
    id: "r_unf",
    name: "Notes filer",
    href: "/projects?page=Routines%2FNotes%20filer.md&from=routines",
    schedule: "daily 22:00",
    last: "Nov 2, 2026, 10:00 PM",
    status: "Reply not filed in the Inbox; it is in the thread",
    critical: true,
    next: "Nov 3, 2026, 10:00 PM",
    toggleLabel: "Run Notes filer on its schedule",
  },
]
const during = rows.map((row) =>
  row.id === "r_review"
    ? { ...row, toggling: true }
    : row.id === "r_brief" || row.id === "r_new"
      ? { ...row, busy: true }
      : row,
)

beforeAll(async () => {
  if (!(globalThis instanceof Window)) Object.setPrototypeOf(globalThis, Window.prototype)
  await loadIslands(readFileSync(path.join(import.meta.dir, "..", "pkg", "tenon_ui_leptos_bg.wasm")))
})

test("renders the same rows as the Solid routines table", async () => {
  const host = document.createElement("tbody")
  const toggled: [string, boolean][] = []
  const acted: string[] = []
  const island = new (islands()!.RoutineRows)(
    host,
    rows,
    (id, enabled) => toggled.push([id, enabled]),
    (id) => acted.push(id),
  )
  expect(sorted(host.innerHTML)).toBe(sorted(golden.rows.join("")))
  island.update(during)
  await settle()
  expect(sorted(host.innerHTML)).toBe(sorted(golden.during.join("")))
  island.update(rows)
  await settle()
  expect(sorted(host.innerHTML)).toBe(sorted(golden.rows.join("")))
  const input = host.querySelector<HTMLInputElement>('tr[data-routine="r_review"] input')!
  input.checked = true
  input.dispatchEvent(new Event("change", { bubbles: true }))
  expect(toggled).toEqual([["r_review", true]])
  expect(input.checked).toBe(false)
  host.querySelector<HTMLButtonElement>('tr[data-routine="r_new"] button')!.click()
  expect(acted).toEqual(["r_new"])
  island.unmount()
  island.free()
})

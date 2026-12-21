import { beforeAll, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { islands, loadIslands, type SessionRow } from "../src"

const translate = (key: string, params: Record<string, string>) =>
  key === "secondBrain.activity.approvals" ? `${params.count} approvals waiting` : key
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const sorted = (markup: string) =>
  markup
    .replace(/<!--.*?-->/g, "")
    .replace(/<([a-z][\w-]*)((?:\s[\w:-]+(?:="[^"]*")?)*)\s*>/gi, (_, tag: string, attributes: string) => {
      const list = (attributes.match(/\s[\w:-]+(?:="[^"]*")?/g) ?? []).map((item) => item.trim()).sort()
      return `<${tag}${list.map((item) => ` ${item}`).join("")}>`
    })

const pageRowClass =
  "flex w-full min-w-0 items-center gap-3 rounded-[8px] px-3 py-2 text-left transition-colors duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover active:bg-v2-overlay-simple-overlay-pressed focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-v2-border-border-focus motion-reduce:transition-none"
const title = (text: string) =>
  `<span class="min-w-0 flex-1 truncate type-row-title text-v2-text-text-base">${text}</span>`
const project = (text: string) =>
  `<span class="max-w-40 shrink-0 truncate type-meta text-v2-text-text-muted">${text}</span>`
const running = (row: SessionRow) =>
  `<li${row.enter ? ' class="animate-enter"' : ""}><button type="button" class="${pageRowClass}"><span class="size-2 shrink-0 rounded-full bg-v2-icon-icon-accent running-pulse"></span>${title(row.title)}${
    (row.approvals ?? 0) > 0
      ? `<span class="shrink-0 rounded-full bg-v2-state-bg-warning px-2 py-0.5 type-caption text-v2-state-fg-warning">${row.approvals} approvals waiting</span>`
      : ""
  }${project(row.project)}</button></li>`
const resume = (row: SessionRow) =>
  `<li><button type="button" class="${pageRowClass}">${title(row.title)}${project(row.project)}<span class="shrink-0 type-meta text-v2-text-text-muted">${row.when}</span></button></li>`

const rows: SessionRow[] = [
  { id: "ses_1", title: "Fix the build", project: "Alpha", approvals: 2, enter: true },
  { id: "ses_2", title: "Ünïcode 😀", project: "", approvals: 0 },
]

beforeAll(async () => {
  if (!(globalThis instanceof Window)) Object.setPrototypeOf(globalThis, Window.prototype)
  await loadIslands(readFileSync(path.join(import.meta.dir, "..", "pkg", "tenon_ui_leptos_bg.wasm")))
})

test("renders the same running and resume rows as the Solid home page", () => {
  const host = document.createElement("ul")
  const list = new (islands()!.SessionRows)(host, false, rows, translate, () => {})
  expect(sorted(host.innerHTML)).toBe(sorted(rows.map(running).join("")))
  list.unmount()
  list.free()
  const resumed = rows.map((row) => ({ ...row, when: "3 minutes ago" }))
  const other = document.createElement("ul")
  const second = new (islands()!.SessionRows)(other, true, resumed, translate, () => {})
  expect(sorted(other.innerHTML)).toBe(sorted(resumed.map(resume).join("")))
  second.unmount()
  second.free()
})

test("keeps a row's element while its fields change, and opens by id", async () => {
  const host = document.createElement("ul")
  const opened: string[] = []
  const list = new (islands()!.SessionRows)(host, false, rows, translate, (id) => opened.push(id))
  const first = host.querySelector("li")!
  first.querySelector("button")!.focus()
  list.update([{ ...rows[0]!, title: "Renamed", approvals: 0, enter: false }, rows[1]!], translate)
  await settle()
  expect(host.querySelector("li")).toBe(first)
  expect(first.className).toBe("animate-enter")
  expect(host.textContent).toBe("RenamedAlphaÜnïcode 😀")
  list.update([rows[1]!, { ...rows[0]!, approvals: 5 }], translate)
  await settle()
  expect(host.querySelectorAll("li")[1]).toBe(first)
  expect(host.textContent).toBe("Ünïcode 😀Fix the build5 approvals waitingAlpha")
  host.querySelectorAll("button")[1]!.click()
  expect(opened).toEqual(["ses_1"])
  list.unmount()
  list.free()
})

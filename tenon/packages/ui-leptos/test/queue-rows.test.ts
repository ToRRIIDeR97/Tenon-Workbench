import { beforeAll, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { islands, loadIslands, type ApprovalQueueView } from "../src"
import golden from "./queue-rows.golden.json"

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const sorted = (markup: string) =>
  markup
    .replace(/<!--.*?-->/g, "")
    .replace(/<([a-z][\w-]*)((?:\s[\w:-]+(?:="[^"]*")?)*)\s*>/gi, (_, tag: string, attributes: string) => {
      const list = (attributes.match(/\s[\w:-]+(?:="[^"]*")?/g) ?? []).map((item) => item.trim()).sort()
      return `<${tag}${list.map((item) => ` ${item}`).join("")}>`
    })

const files = [
  "src/a.ts",
  "src/b.ts",
  "src/c.ts",
  "src/d/very/long/path/that/keeps/going/and/going/until/it/has/to/break/somewhere/e.ts",
  "src/f.ts",
  "src/g.ts",
  "src/h.ts",
]
const base = { ago: "Just now", project: "Repo project", busy: false, failed: false, more: "", question: undefined }
const rows = (expanded: boolean, busy: boolean, failed: boolean): ApprovalQueueView["rows"] => [
  {
    ...base,
    id: "per_board_need",
    kind: "permission",
    risky: false,
    title: "Rotate the API keys wants permission",
    summary: "Run 1 command",
    patterns: ["git status"],
  },
  {
    ...base,
    id: "per_many",
    kind: "permission",
    risky: false,
    title: "Rotate the API keys wants permission",
    summary: "Edit 7 files",
    patterns: expanded ? files : files.slice(0, 3),
    more: expanded ? "" : "Show 4 more",
  },
  {
    ...base,
    id: "per_risky",
    kind: "permission",
    risky: true,
    title: "Migrate the billing webhook wants permission",
    summary: "Reach 1 place outside this folder",
    patterns: ["/etc/hosts"],
    busy,
    failed,
  },
  {
    ...base,
    id: "que_board_run",
    kind: "question",
    risky: false,
    title: "Migrate the billing webhook has a question",
    summary: "",
    patterns: [],
    question: "Which environment should the webhook migration use?",
  },
]
const labels = { once: "Allow once", always: "Always allow this", deny: "Deny", open: "Open thread", failed: "Request failed" }
const view = (expanded: boolean, busy = false, failed = false): ApprovalQueueView => ({
  rows: rows(expanded, busy, failed),
  labels,
})

beforeAll(async () => {
  if (!(globalThis instanceof Window)) Object.setPrototypeOf(globalThis, Window.prototype)
  await loadIslands(readFileSync(path.join(import.meta.dir, "..", "pkg", "tenon_ui_leptos_bg.wasm")))
})

test("renders the same cards as the Solid approval queue", async () => {
  const host = document.createElement("ul")
  const island = new (islands()!.ApprovalQueueRows)(host, view(false), () => {}, () => {}, () => {})
  expect(sorted(host.innerHTML)).toBe(sorted(golden.initial.join("")))
  island.update(view(true))
  await settle()
  expect(sorted(host.innerHTML)).toBe(sorted(golden.expanded.join("")))
  island.update(view(true, true))
  await settle()
  expect(sorted(host.innerHTML)).toBe(sorted(golden.busy.join("")))
  island.update(view(true, false, true))
  await settle()
  expect(sorted(host.innerHTML)).toBe(sorted(golden.failed.join("")))
  island.unmount()
  island.free()
})

test("answers, opens and expands by request", () => {
  const host = document.createElement("ul")
  document.body.append(host)
  const calls: string[] = []
  const island = new (islands()!.ApprovalQueueRows)(
    host,
    view(false),
    (id, reply) => calls.push(`${reply} ${id}`),
    (id) => calls.push(`open ${id}`),
    (id) => calls.push(`more ${id}`),
  )
  host.querySelectorAll("button").forEach((button) => button.click())
  expect(calls).toEqual([
    "once per_board_need",
    "always per_board_need",
    "reject per_board_need",
    "open per_board_need",
    "more per_many",
    "once per_many",
    "always per_many",
    "reject per_many",
    "open per_many",
    "once per_risky",
    "reject per_risky",
    "open per_risky",
    "open que_board_run",
  ])
  island.unmount()
  island.free()
  host.remove()
})

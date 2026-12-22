import { beforeAll, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { islands, loadIslands, type UsageSubRow, type UsageThreadRow } from "../src"
import golden from "./usage-rows.golden.json"

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const sorted = (markup: string) =>
  markup
    .replace(/<!--.*?-->/g, "")
    .replace(/<([a-z][\w-]*)((?:\s[\w:-]+(?:="[^"]*")?)*)\s*>/gi, (_, tag: string, attributes: string) => {
      const list = (attributes.match(/\s[\w:-]+(?:="[^"]*")?/g) ?? []).map((item) => item.trim()).sort()
      return `<${tag}${list.map((item) => ` ${item}`).join("")}>`
    })

const sub = (label: string, value: string, source = "", detail = "", session = ""): UsageSubRow => ({
  label,
  detail,
  source,
  value,
  session,
})
const main = (value: string) => sub("Main thread", value)
const row = (
  input: Partial<UsageThreadRow> & Pick<UsageThreadRow, "id" | "title" | "meta" | "total">,
): UsageThreadRow => ({
  tip: "Open thread",
  badge: "",
  toggle: "",
  open: false,
  main: main(input.total),
  subs: [],
  more: "",
  unreported: "",
  ...input,
})

const rows = [
  row({
    id: "ses_a",
    title: "Plan the billing webhook",
    badge: "6 subagents",
    meta: "ses_a · Tenon Workbench · gpt-5",
    total: "1.3M",
    toggle: "Show subagents for Plan the billing webhook",
    main: main("900K"),
    subs: [
      sub("explore", "200K", "Reported by Tenon Workbench", "Find the webhook handlers"),
      sub("Child thread", "100K", "Delegated thread", "", "ses_child"),
      sub("review", "40K", "Read from the OpenCode session"),
      sub("transcript", "10K", "Read from the Claude Code transcript"),
    ],
    more: "2 more subagents",
    unreported: "2 subagents didn't report tokens",
  }),
  row({ id: "ses_b", title: "Untitled thread", meta: "Claude Code", total: "640K" }),
  row({
    id: "ses_c",
    title: "A very long thread title that keeps going so the row must truncate it somewhere on the way",
    meta: "ses_c · Tenon Workbench",
    total: "52K",
    toggle:
      "Show subagents for A very long thread title that keeps going so the row must truncate it somewhere on the way",
    unreported: "1 subagent didn't report tokens",
  }),
  row({
    id: "ses_d",
    title: "Single",
    badge: "1 subagent",
    meta: "ses_d · Codex · o4",
    total: "900",
    toggle: "Show subagents for Single",
    subs: [sub("x", "100", "Reported by Codex")],
  }),
]

beforeAll(async () => {
  if (!(globalThis instanceof Window)) Object.setPrototypeOf(globalThis, Window.prototype)
  await loadIslands(readFileSync(path.join(import.meta.dir, "..", "pkg", "tenon_ui_leptos_bg.wasm")))
})

test("renders the same rows as the Solid heaviest threads list", async () => {
  const host = document.createElement("ul")
  const island = new (islands()!.UsageThreadRows)(
    host,
    rows,
    () => {},
    () => {},
  )
  expect(sorted(host.innerHTML)).toBe(sorted(golden.closed.join("")))
  island.update([{ ...rows[0]!, open: true }, ...rows.slice(1)])
  await settle()
  expect(sorted(host.innerHTML)).toBe(sorted(golden.open.join("")))
  island.update(rows)
  await settle()
  expect(sorted(host.innerHTML)).toBe(sorted(golden.closed.join("")))
  island.unmount()
  island.free()
})

test("opens threads and toggles the subagents", async () => {
  const host = document.createElement("ul")
  document.body.append(host)
  const opened: string[] = []
  const toggled: string[] = []
  const island = new (islands()!.UsageThreadRows)(
    host,
    rows,
    (id) => opened.push(id),
    (id) => toggled.push(id),
  )
  const first = host.querySelector("li")!
  ;(first.querySelector("button[aria-expanded]") as HTMLButtonElement).click()
  ;(host.querySelectorAll(":scope > li")[1]!.querySelector("button") as HTMLButtonElement).click()
  const child = [...first.querySelectorAll("button")].find((item) => item.textContent === "Child thread")!
  child.click()
  expect(toggled).toEqual(["ses_a"])
  expect(opened).toEqual(["ses_b", "ses_child"])
  island.update([{ ...rows[0]!, open: true }, ...rows.slice(1)])
  await settle()
  expect(host.querySelector("li")).toBe(first)
  expect(first.querySelector("[inert]")).toBeNull()
  island.unmount()
  island.free()
  host.remove()
})

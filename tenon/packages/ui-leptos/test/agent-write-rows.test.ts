import { beforeAll, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { islands, loadIslands, type AgentWriteRow } from "../src"
import golden from "./agent-write-rows.golden.json"

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const sorted = (markup: string) =>
  markup
    .replace(/<!--.*?-->/g, "")
    .replace(/<([a-z][\w-]*)((?:\s[\w:-]+(?:="[^"]*")?)*)\s*>/gi, (_, tag: string, attributes: string) => {
      const list = (attributes.match(/\s[\w:-]+(?:="[^"]*")?/g) ?? []).map((item) => item.trim()).sort()
      return `<${tag}${list.map((item) => ` ${item}`).join("")}>`
    })

const row = (id: string, kind: string, headline: string, extra: Partial<AgentWriteRow> = {}): AgentWriteRow => ({
  id,
  kind,
  headline,
  writing: false,
  pending: false,
  ...extra,
})
const rows = [
  row("a", "note", "Note saved to Acme API", { open: "Open", undo: "Undo" }),
  row("b", "tasks", "Tasks saved to Acme API", { open: "Open", undo: "Undo" }),
  row("c", "project", "Created Project Acme API", { open: "Open" }),
  row("d", "email", "Writing to Acme API", { writing: true }),
  row("e", "calendar", "Calendar events not saved", { open: "Open" }),
  row("f", "timeline", "Timeline saved to Acme API", { undo: "Undo" }),
]
const during = rows.map((item) => (["a", "b", "f"].includes(item.id) ? { ...item, pending: true } : item))
const after = rows.map((item) =>
  item.id === "a"
    ? { ...item, undo: undefined, status: "Undone" }
    : item.id === "b"
      ? { ...item, undo: undefined, status: "Already changed" }
      : item.id === "f"
        ? { ...item, status: "Couldn't undo" }
        : item,
)

beforeAll(async () => {
  if (!(globalThis instanceof Window)) Object.setPrototypeOf(globalThis, Window.prototype)
  await loadIslands(readFileSync(path.join(import.meta.dir, "..", "pkg", "tenon_ui_leptos_bg.wasm")))
})

test("renders the same rows as the Solid Done for you list", async () => {
  const host = document.createElement("ul")
  const opened: string[] = []
  const undone: string[] = []
  const island = new (islands()!.AgentWriteRows)(
    host,
    rows,
    (id) => opened.push(id),
    (id) => undone.push(id),
  )
  expect(sorted(host.innerHTML)).toBe(sorted(golden.html.join("")))
  island.update(during)
  await settle()
  expect(sorted(host.innerHTML)).toBe(sorted(golden.during.join("")))
  island.update(after)
  await settle()
  expect(sorted(host.innerHTML)).toBe(sorted(golden.after.join("")))
  host.querySelectorAll<HTMLButtonElement>('li[data-kind="project"] button')[0]!.click()
  host.querySelectorAll<HTMLButtonElement>('li[data-kind="timeline"] button')[0]!.click()
  expect(opened).toEqual(["c"])
  expect(undone).toEqual(["f"])
  island.unmount()
  island.free()
})

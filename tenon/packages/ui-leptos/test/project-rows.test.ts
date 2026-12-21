import { beforeAll, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { islands, loadIslands, type ProjectRow } from "../src"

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
const row = (project: ProjectRow, width: number) =>
  `<li><button type="button" class="${pageRowClass}"><span class="min-w-0 flex-1 truncate type-row-title text-v2-text-text-base">${project.name}</span><span class="h-1.5 min-w-0 overflow-hidden rounded-full bg-v2-background-bg-layer-02 w-16 shrink-0" aria-hidden="true"><span class="block h-full rounded-full bg-v2-icon-icon-accent transition-[width] duration-medium ease-standard motion-reduce:transition-none" style="width: ${width}%;"></span></span><span class="w-9 shrink-0 text-right type-meta tabular-nums text-v2-text-text-muted">${project.progressPercent}%</span></button></li>`

const rows: ProjectRow[] = [
  { id: "alpha", name: "Alpha", progressPercent: 42 },
  { id: "beta", name: "Ünïcode 😀", progressPercent: 0 },
  { id: "gamma", name: "Gamma", progressPercent: 150 },
  { id: "delta", name: "Delta", progressPercent: 12.5 },
]

beforeAll(async () => {
  if (!(globalThis instanceof Window)) Object.setPrototypeOf(globalThis, Window.prototype)
  await loadIslands(readFileSync(path.join(import.meta.dir, "..", "pkg", "tenon_ui_leptos_bg.wasm")))
})

test("renders the same project rows as the Solid home page", () => {
  const host = document.createElement("ul")
  const list = new (islands()!.ProjectRows)(host, rows, () => {})
  expect(sorted(host.innerHTML)).toBe(
    sorted([row(rows[0]!, 42), row(rows[1]!, 2), row(rows[2]!, 100), row(rows[3]!, 13)].join("")),
  )
  list.unmount()
  list.free()
})

test("keeps a row's element while its fields change, and opens by id", async () => {
  const host = document.createElement("ul")
  const opened: string[] = []
  const list = new (islands()!.ProjectRows)(host, rows.slice(0, 2), (id) => opened.push(id))
  const first = host.querySelector("li")!
  list.update([rows[1]!, { ...rows[0]!, name: "Renamed", progressPercent: 80 }])
  await settle()
  expect(host.querySelectorAll("li")[1]).toBe(first)
  expect(host.textContent).toBe("Ünïcode 😀0%Renamed80%")
  expect(first.querySelector("[style]")!.getAttribute("style")).toBe("width: 80%;")
  host.querySelectorAll("button")[1]!.click()
  expect(opened).toEqual(["alpha"])
  list.unmount()
  list.free()
})

import { beforeAll, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { islands, loadIslands, type VaultRow } from "../src"

const translate = (key: string) => (key === "secondBrain.projects.filter.paused" ? "Paused" : key)
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const sorted = (markup: string) =>
  markup
    .replace(/<!--.*?-->/g, "")
    .replace(/<([a-z][\w-]*)((?:\s[\w:-]+(?:="[^"]*")?)*)\s*>/gi, (_, tag: string, attributes: string) => {
      const list = (attributes.match(/\s[\w:-]+(?:="[^"]*")?/g) ?? []).map((item) => item.trim()).sort()
      return `<${tag}${list.map((item) => ` ${item}`).join("")}>`
    })

const solid =
  '<li><button type="button" class="relative flex w-full min-w-0 rounded-[10px] px-3 py-2.5 text-left transition-colors duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover active:bg-v2-overlay-simple-overlay-pressed focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-v2-border-border-focus motion-reduce:transition-none flex-col gap-1.5" data-project-row="project_02PARITY"><span class="flex w-full min-w-0 items-center gap-2"><span class="min-w-0 flex-1 truncate type-row-title text-v2-text-text-base">Beta</span><span class="shrink-0 type-meta text-v2-text-text-muted">Paused</span><span class="shrink-0 type-meta tabular-nums text-v2-text-text-muted">42.5%</span></span><span class="block h-1 w-full overflow-hidden rounded-full bg-v2-background-bg-layer-03" aria-hidden="true"><span class="block h-full rounded-full bg-v2-background-bg-accent" style="width: 42.5%;"></span></span></button></li><li><button type="button" class="relative flex w-full min-w-0 rounded-[10px] px-3 py-2.5 text-left transition-colors duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover active:bg-v2-overlay-simple-overlay-pressed focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-v2-border-border-focus motion-reduce:transition-none flex-col gap-1.5" data-project-row="project_01PARITY"><span class="flex w-full min-w-0 items-center gap-2"><span class="min-w-0 flex-1 truncate type-row-title text-v2-text-text-base">Project 1</span><span class="shrink-0 type-meta tabular-nums text-v2-text-text-muted">0%</span></span><span class="block h-1 w-full overflow-hidden rounded-full bg-v2-background-bg-layer-03" aria-hidden="true"><span class="block h-full rounded-full bg-v2-background-bg-accent" style="width: 0%;"></span></span></button></li><li><button type="button" class="relative flex w-full min-w-0 rounded-[10px] px-3 py-2.5 text-left transition-colors duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover active:bg-v2-overlay-simple-overlay-pressed focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-v2-border-border-focus motion-reduce:transition-none items-center gap-2.5 type-row-title"><svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" class="shrink-0 text-v2-icon-icon-muted"><path d="M4 1.5h5.5L12.5 4.5v10H4z" stroke="currentColor"></path></svg><span class="min-w-0 flex-1 truncate text-v2-text-text-base">Linked to beta</span><span class="shrink-0 truncate type-meta text-v2-text-text-muted">Beta</span></button></li><li><button type="button" class="relative flex w-full min-w-0 rounded-[10px] px-3 py-2.5 text-left transition-colors duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover active:bg-v2-overlay-simple-overlay-pressed focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-v2-border-border-focus motion-reduce:transition-none items-center gap-2.5 type-row-title"><svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" class="shrink-0 text-v2-icon-icon-muted"><path d="M4 1.5h5.5L12.5 4.5v10H4z" stroke="currentColor"></path></svg><span class="min-w-0 flex-1 truncate text-v2-text-text-base">Orphan page</span></button></li>'

const rows: VaultRow[] = [
  { kind: "project", id: "project_02PARITY", name: "Beta", paused: true, progressPercent: 42.5 },
  { kind: "project", id: "project_01PARITY", name: "Project 1", paused: false, progressPercent: 0 },
  { kind: "page", id: "Notes/Linked.md", name: "Linked to beta", project: "Beta" },
  { kind: "page", id: "Notes/Orphan.md", name: "Orphan page" },
]

beforeAll(async () => {
  if (!(globalThis instanceof Window)) Object.setPrototypeOf(globalThis, Window.prototype)
  await loadIslands(readFileSync(path.join(import.meta.dir, "..", "pkg", "tenon_ui_leptos_bg.wasm")))
})

test("renders the same rows as the Solid vault list", () => {
  const host = document.createElement("ul")
  const list = new (islands()!.VaultRows)(host, rows, translate, () => {})
  expect(sorted(host.innerHTML)).toBe(sorted(solid))
  list.unmount()
  list.free()
})

test("opens rows by kind and id, and keeps unchanged rows on update", async () => {
  const host = document.createElement("ul")
  const opened: string[] = []
  const list = new (islands()!.VaultRows)(host, rows, translate, (kind, id) => opened.push(`${kind}:${id}`))
  for (const button of host.querySelectorAll("button")) button.click()
  expect(opened).toEqual([
    "project:project_02PARITY",
    "project:project_01PARITY",
    "page:Notes/Linked.md",
    "page:Notes/Orphan.md",
  ])
  const kept = host.querySelectorAll("li")[3]
  list.update(
    [{ kind: "project", id: "project_02PARITY", name: "Beta", paused: true, progressPercent: 50 }, rows[3]],
    translate,
  )
  await settle()
  expect(host.querySelectorAll("li").length).toBe(2)
  expect(host.querySelectorAll("li")[1]).toBe(kept)
  expect(host.querySelector(".tabular-nums")?.textContent).toBe("50%")
  list.unmount()
  list.free()
  expect(host.querySelectorAll("li").length).toBe(0)
})

test("relabels rows when the language changes", async () => {
  const host = document.createElement("ul")
  const list = new (islands()!.VaultRows)(host, rows, translate, () => {})
  const kept = host.querySelectorAll("li")[2]
  list.update(rows, (key) => (key === "secondBrain.projects.filter.paused" ? "En pause" : key))
  await settle()
  expect(host.querySelector("li")?.textContent).toBe("BetaEn pause42.5%")
  expect(host.querySelectorAll("li")[2]).toBe(kept)
  list.unmount()
  list.free()
})

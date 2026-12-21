import { beforeAll, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { islands, loadIslands, type Backlink } from "../src"

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const sorted = (markup: string) =>
  markup
    .replace(/<!--.*?-->/g, "")
    .replace(/<([a-z][\w-]*)((?:\s[\w:-]+(?:="[^"]*")?)*)\s*>/gi, (_, tag: string, attributes: string) => {
      const list = (attributes.match(/\s[\w:-]+(?:="[^"]*")?/g) ?? []).map((item) => item.trim()).sort()
      return `<${tag}${list.map((item) => ` ${item}`).join("")}>`
    })

const listRowClass =
  "flex min-h-9 w-full min-w-0 items-center gap-3 rounded-[8px] px-3 py-2 text-left text-[13px] text-v2-text-text-base transition-colors duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover active:bg-v2-overlay-simple-overlay-pressed focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-v2-border-border-focus aria-selected:bg-v2-overlay-simple-overlay-pressed aria-selected:[font-weight:600] motion-reduce:transition-none"
const solidRow = (link: Backlink) =>
  `<li><button type="button" class="${listRowClass} flex-col !items-start !gap-0.5"><span class="truncate text-[13px] [font-weight:500]">${link.title}</span><span class="line-clamp-2 type-meta text-v2-text-text-muted">${link.snippet}</span></button></li>`

const links: Backlink[] = [
  { path: "Notes/A.md", title: "Alpha", snippet: "Links to [[Beta]] here" },
  { path: "Projects/Beta/B.md", title: "Ünïcode 😀", snippet: "" },
]

beforeAll(async () => {
  if (!(globalThis instanceof Window)) Object.setPrototypeOf(globalThis, Window.prototype)
  await loadIslands(readFileSync(path.join(import.meta.dir, "..", "pkg", "tenon_ui_leptos_bg.wasm")))
})

test("renders the same rows as the Solid backlink list", () => {
  const host = document.createElement("ul")
  const list = new (islands()!.BacklinkRows)(host, links, () => {})
  expect(sorted(host.innerHTML)).toBe(sorted(links.map(solidRow).join("")))
  list.unmount()
  list.free()
  expect(host.innerHTML.replace(/<!--.*?-->/g, "")).toBe("")
})

test("opens a row by path and keeps unchanged rows on update", async () => {
  const host = document.createElement("ul")
  const opened: string[] = []
  const list = new (islands()!.BacklinkRows)(host, links, (path) => opened.push(path))
  const second = host.querySelectorAll("li")[1]
  host.querySelectorAll("button")[1]!.click()
  expect(opened).toEqual(["Projects/Beta/B.md"])
  list.update([{ path: "Notes/C.md", title: "Gamma", snippet: "x" }, links[1]!])
  await settle()
  expect(host.querySelectorAll("li")[1]).toBe(second)
  expect(host.textContent).toBe("GammaxÜnïcode 😀")
  list.unmount()
  list.free()
})

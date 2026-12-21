import { beforeAll, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { islands, loadIslands } from "../src"
import golden from "./page-tiles.golden.json"

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const sorted = (markup: string) =>
  markup
    .replace(/<!--.*?-->/g, "")
    .replace(/<([a-z][\w-]*)((?:\s[\w:-]+(?:="[^"]*")?)*)\s*>/gi, (_, tag: string, attributes: string) => {
      const list = (attributes.match(/\s[\w:-]+(?:="[^"]*")?/g) ?? []).map((item) => item.trim()).sort()
      return `<${tag}${list.map((item) => ` ${item}`).join("")}>`
    })

const tiles = [
  {
    path: "Home Project/Notes.md",
    title: "Design notes",
    href: "/projects?page=Home%20Project%2FNotes.md",
    date: "Dec 21",
  },
  {
    path: "Home Project/Plan.md",
    title: "A rather long plan title that should clamp across two lines in the tile grid",
    href: "/projects?page=Home%20Project%2FPlan.md",
    date: "Nov 2",
  },
  { path: "Home Project/Undated.md", title: "Undated", href: "/projects?page=Home%20Project%2FUndated.md", date: "" },
]

beforeAll(async () => {
  if (!(globalThis instanceof Window)) Object.setPrototypeOf(globalThis, Window.prototype)
  await loadIslands(readFileSync(path.join(import.meta.dir, "..", "pkg", "tenon_ui_leptos_bg.wasm")))
})

test("renders the same tiles as the Solid pages grid", () => {
  const host = document.createElement("ul")
  const island = new (islands()!.PageTiles)(
    host,
    tiles,
    "New page",
    false,
    () => {},
    () => {},
  )
  expect(sorted(host.innerHTML)).toBe(sorted(golden.tiles.join("")))
  island.unmount()
  island.free()
})

test("opens on a plain click, leaves modified clicks to the link, and creates", async () => {
  const host = document.createElement("ul")
  document.body.append(host)
  const opened: string[] = []
  let created = 0
  const island = new (islands()!.PageTiles)(
    host,
    tiles,
    "New page",
    false,
    (path) => opened.push(path),
    () => created++,
  )
  const link = host.querySelectorAll("a")[1]!
  const plain = new MouseEvent("click", { bubbles: true, cancelable: true })
  link.dispatchEvent(plain)
  const modified = new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true })
  link.dispatchEvent(modified)
  expect(opened).toEqual(["Home Project/Plan.md"])
  expect(plain.defaultPrevented).toBe(true)
  expect(modified.defaultPrevented).toBe(false)
  host.querySelector("button")!.click()
  expect(created).toBe(1)
  island.update([{ ...tiles[1]!, title: "Renamed" }], "Nouvelle page", true)
  await settle()
  expect(host.querySelectorAll("a")).toHaveLength(1)
  expect(host.querySelector("a span")!.textContent).toBe("Renamed")
  expect(host.querySelector("a")!.querySelectorAll("span")).toHaveLength(2)
  expect(host.querySelector("button")!.disabled).toBe(true)
  expect(host.querySelector("button")!.textContent).toBe("Nouvelle page")
  island.unmount()
  island.free()
  host.remove()
})

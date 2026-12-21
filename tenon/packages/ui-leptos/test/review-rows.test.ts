import { beforeAll, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { islands, loadIslands } from "../src"
import golden from "./review-rows.golden.json"

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const sorted = (markup: string) =>
  markup
    .replace(/<!--.*?-->/g, "")
    .replace(/<([a-z][\w-]*)((?:\s[\w:-]+(?:="[^"]*")?)*)\s*>/gi, (_, tag: string, attributes: string) => {
      const list = (attributes.match(/\s[\w:-]+(?:="[^"]*")?/g) ?? []).map((item) => item.trim()).sort()
      return `<${tag}${list.map((item) => ` ${item}`).join("")}>`
    })

const attention = [
  { key: "task:t2", icon: "warning", title: "File expense report", note: "", detail: "4 days late" },
  { key: "task:t3", icon: "warning", title: "Reply to Sam", note: "", detail: "1 day late" },
  { key: "project:prj_book", icon: "folder", title: "Reading list", note: "", detail: "Quiet for 14 days" },
]

beforeAll(async () => {
  if (!(globalThis instanceof Window)) Object.setPrototypeOf(globalThis, Window.prototype)
  await loadIslands(readFileSync(path.join(import.meta.dir, "..", "pkg", "tenon_ui_leptos_bg.wasm")))
})

test("renders the same rows as the Solid weekly review", () => {
  const host = document.createElement("ul")
  const island = new (islands()!.ReviewRows)(host, attention, () => {})
  expect(sorted(host.innerHTML)).toBe(sorted(golden.attention))
  island.unmount()
  island.free()
  const pages = document.createElement("ul")
  const list = new (islands()!.ReviewRows)(
    pages,
    [
      {
        key: "page:Notes/Pricing.md",
        icon: "document",
        title: "Pricing ideas",
        note: "Marketing site",
        detail: "Fri, Nov 27",
      },
    ],
    () => {},
  )
  expect(sorted(pages.innerHTML)).toBe(sorted(golden.pages))
  list.unmount()
  list.free()
})

test("opens by key and keeps rows across updates", async () => {
  const host = document.createElement("ul")
  const opened: string[] = []
  const island = new (islands()!.ReviewRows)(host, attention, (key) => opened.push(key))
  const last = host.querySelectorAll("li")[2]!
  last.querySelector("button")!.click()
  expect(opened).toEqual(["project:prj_book"])
  island.update([{ ...attention[2]!, icon: "check", detail: "" }])
  await settle()
  expect(host.querySelectorAll("li")).toHaveLength(1)
  expect(host.querySelector("li")).toBe(last)
  expect(host.querySelector("use")!.getAttribute("href")).toBe("#tenon-v2-icon-check")
  expect(host.querySelectorAll("span")).toHaveLength(1)
  island.unmount()
  island.free()
})

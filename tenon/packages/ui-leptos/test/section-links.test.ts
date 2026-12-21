import { beforeAll, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { islands, loadIslands } from "../src"
import golden from "./section-links.golden.json"

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const sections = [
  { id: "tasks", label: "Tasks" },
  { id: "story", label: "Story" },
  { id: "pages", label: "Pages" },
  { id: "settings", label: "Settings" },
]

beforeAll(async () => {
  if (!(globalThis instanceof Window)) Object.setPrototypeOf(globalThis, Window.prototype)
  await loadIslands(readFileSync(path.join(import.meta.dir, "..", "pkg", "tenon_ui_leptos_bg.wasm")))
})

test("renders the same section links as the Solid Project page", () => {
  const nav = document.createElement("nav")
  const links = new (islands()!.SectionLinks)(nav, sections, "tasks", () => {})
  expect(nav.innerHTML.replace(/<!--.*?-->/g, "")).toBe(golden.links.join(""))
  links.unmount()
  links.free()
})

test("moves aria-current, keeps links, and selects without following the link", async () => {
  const nav = document.body.appendChild(document.createElement("nav"))
  const selected: string[] = []
  const links = new (islands()!.SectionLinks)(nav, sections, "tasks", (id) => selected.push(id))
  const story = nav.querySelectorAll("a")[1]!
  const event = new MouseEvent("click", { bubbles: true, cancelable: true })
  story.dispatchEvent(event)
  expect(event.defaultPrevented).toBe(true)
  expect(selected).toEqual(["story"])
  links.update(sections, "story")
  await settle()
  expect(nav.querySelectorAll("a")[1]).toBe(story)
  expect(story.getAttribute("aria-current")).toBe("location")
  expect(nav.querySelectorAll("a")[0]!.hasAttribute("aria-current")).toBe(false)
  links.unmount()
  links.free()
  nav.remove()
})

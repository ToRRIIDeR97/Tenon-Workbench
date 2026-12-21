import { beforeAll, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { islands, loadIslands, type Grants } from "../src"
import golden from "./grant-rows.golden.json"

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const sorted = (markup: string) =>
  markup
    .replace(/<!--.*?-->/g, "")
    .replace(/<([a-z][\w-]*)((?:\s[\w:-]+(?:="[^"]*")?)*)\s*>/gi, (_, tag: string, attributes: string) => {
      const list = (attributes.match(/\s[\w:-]+(?:="[^"]*")?/g) ?? []).map((item) => item.trim()).sort()
      return `<${tag}${list.map((item) => ` ${item}`).join("")}>`
    })

const view = (screen: boolean, accessibility: boolean): Grants => ({
  rows: [
    { label: "Screen Recording", granted: screen, settings: "privacy-screen" },
    { label: "Accessibility", granted: accessibility, settings: "privacy-accessibility" },
  ],
  granted: "Granted",
  open: "Open Privacy settings",
})

beforeAll(async () => {
  if (!(globalThis instanceof Window)) Object.setPrototypeOf(globalThis, Window.prototype)
  await loadIslands(readFileSync(path.join(import.meta.dir, "..", "pkg", "tenon_ui_leptos_bg.wasm")))
})

test("renders the same grant rows as the Solid computer use card", () => {
  const host = document.createElement("div")
  const island = new (islands()!.GrantRows)(host, view(true, false), () => {})
  expect(sorted(host.innerHTML)).toBe(sorted(golden.rows))
  island.unmount()
  island.free()
})

test("opens the settings for a missing grant and follows updates", async () => {
  const host = document.createElement("div")
  document.body.append(host)
  const opened: string[] = []
  const island = new (islands()!.GrantRows)(host, view(false, false), (settings) => opened.push(settings))
  const buttons = host.querySelectorAll("button")
  expect(buttons).toHaveLength(2)
  buttons[1]!.click()
  expect(opened).toEqual(["privacy-accessibility"])
  island.update(view(true, false))
  await settle()
  expect(sorted(host.innerHTML)).toBe(sorted(golden.rows))
  island.unmount()
  island.free()
  host.remove()
})

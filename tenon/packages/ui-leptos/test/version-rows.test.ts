import { beforeAll, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { islands, loadIslands, type Version } from "../src"

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const sorted = (markup: string) =>
  markup
    .replace(/<!--.*?-->/g, "")
    .replace(/<([a-z][\w-]*)((?:\s[\w:-]+(?:="[^"]*")?)*)\s*>/gi, (_, tag: string, attributes: string) => {
      const list = (attributes.match(/\s[\w:-]+(?:="[^"]*")?/g) ?? []).map((item) => item.trim()).sort()
      return `<${tag}${list.map((item) => ` ${item}`).join("")}>`
    })

const base =
  "w-full rounded-[12px] px-2.5 py-1.5 text-left text-[13px] tabular-nums transition-colors duration-short ease-standard motion-reduce:transition-none"
const solidRow = (version: Version, selected: string) => {
  const pressed = version.revision === selected
  const extra = pressed
    ? "bg-v2-background-bg-layer-02 text-v2-text-text-base"
    : "text-v2-text-text-muted hover:bg-v2-overlay-simple-overlay-hover"
  return `<li><button type="button" aria-pressed="${pressed}" class="${base} ${extra}">${version.label}</button></li>`
}

const versions: Version[] = [
  { revision: "r2", label: "3 Dec, 10:15" },
  { revision: "r1", label: "1 Dec, 09:00" },
]

beforeAll(async () => {
  if (!(globalThis instanceof Window)) Object.setPrototypeOf(globalThis, Window.prototype)
  await loadIslands(readFileSync(path.join(import.meta.dir, "..", "pkg", "tenon_ui_leptos_bg.wasm")))
})

test("renders the same rows as the Solid version list, with and without a selection", () => {
  for (const selected of ["", "r1"]) {
    const host = document.createElement("ul")
    const list = new (islands()!.VersionRows)(host, versions, selected, () => {})
    expect(sorted(host.innerHTML)).toBe(sorted(versions.map((version) => solidRow(version, selected)).join("")))
    list.unmount()
    list.free()
  }
})

test("selects by revision and moves the selection in place", async () => {
  const host = document.createElement("ul")
  const picked: string[] = []
  const list = new (islands()!.VersionRows)(host, versions, "", (revision) => picked.push(revision))
  const buttons = host.querySelectorAll("button")
  buttons[1]!.click()
  expect(picked).toEqual(["r1"])
  list.update(versions, "r1")
  await settle()
  expect(host.querySelectorAll("button")[1]).toBe(buttons[1])
  expect(sorted(host.innerHTML)).toBe(sorted(versions.map((version) => solidRow(version, "r1")).join("")))
  list.unmount()
  list.free()
})

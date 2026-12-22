import { beforeAll, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { islands, loadIslands } from "../src"
import golden from "./run-rows.golden.json"

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const sorted = (markup: string) =>
  markup
    .replace(/<!--.*?-->/g, "")
    .replace(/<([a-z][\w-]*)((?:\s[\w:-]+(?:="[^"]*")?)*)\s*>/gi, (_, tag: string, attributes: string) => {
      const list = (attributes.match(/\s[\w:-]+(?:="[^"]*")?/g) ?? []).map((item) => item.trim()).sort()
      return `<${tag}${list.map((item) => ` ${item}`).join("")}>`
    })

const runs = [
  { id: "run_a", status: "running", name: "Build and review", state: "Running", project: "Repo project" },
  { id: "run_b", status: "done", name: "Build and review", state: "Done", project: "Repo project" },
  { id: "run_c", status: "over-budget", name: "Deleted workflow", state: "Over budget", project: "Unknown Project" },
  { id: "run_d", status: "paused", name: "Build and review", state: "Paused", project: "Repo project" },
]

beforeAll(async () => {
  if (!(globalThis instanceof Window)) Object.setPrototypeOf(globalThis, Window.prototype)
  await loadIslands(readFileSync(path.join(import.meta.dir, "..", "pkg", "tenon_ui_leptos_bg.wasm")))
})

test("renders the same runs as the Solid workflow run list", () => {
  const host = document.createElement("ul")
  const island = new (islands()!.RunRows)(host, runs, "run_b", () => {})
  expect(sorted(host.innerHTML)).toBe(sorted(golden.selected))
  island.unmount()
  island.free()
})

test("selects by id and moves the current run", async () => {
  const host = document.createElement("ul")
  const picked: string[] = []
  const island = new (islands()!.RunRows)(host, runs, "", (id) => picked.push(id))
  expect(host.querySelector("[aria-current]")).toBeNull()
  host.querySelectorAll("button")[2]!.click()
  expect(picked).toEqual(["run_c"])
  island.update(runs, "run_c")
  await settle()
  expect(host.querySelector("[aria-current]")!.getAttribute("data-run")).toBe("run_c")
  island.unmount()
  island.free()
})

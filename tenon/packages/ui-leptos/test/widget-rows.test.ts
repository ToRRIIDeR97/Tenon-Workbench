import { beforeAll, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { islands, loadIslands, type WidgetStatus } from "../src"
import golden from "./widget-rows.golden.json"

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const sorted = (markup: string) =>
  markup
    .replace(/<!--.*?-->/g, "")
    .replace(/<([a-z][\w-]*)((?:\s[\w:-]+(?:="[^"]*")?)*)\s*>/gi, (_, tag: string, attributes: string) => {
      const list = (attributes.match(/\s[\w:-]+(?:="[^"]*")?/g) ?? []).map((item) => item.trim()).sort()
      return `<${tag}${list.map((item) => ` ${item}`).join("")}>`
    })

const long = "A very long thread title that keeps going so that it has to be truncated somewhere"
const words = {
  empty: "Nothing running. New updates show up here.",
  review: "Review",
  finished: "Done",
}
const run = (id: string, title: string, approval = false) => ({ id, title, project: "smoke-project", approval })
const asking: WidgetStatus = {
  ...words,
  runs: [
    run("ses_ask", "Deploy the new API", true),
    run("ses_end", long),
    run("ses_end2", "ses_end2"),
    run("ses_run", "Refactor the billing module"),
  ],
  done: [],
}
const done: WidgetStatus = {
  ...words,
  runs: [run("ses_ask", "Deploy the new API", true), run("ses_run", "Refactor the billing module")],
  done: [
    { id: "ses_end2", title: "ses_end2" },
    { id: "ses_end", title: long },
  ],
}
const empty: WidgetStatus = { ...words, runs: [], done: [] }

beforeAll(async () => {
  if (!(globalThis instanceof Window)) Object.setPrototypeOf(globalThis, Window.prototype)
  await loadIslands(readFileSync(path.join(import.meta.dir, "..", "pkg", "tenon_ui_leptos_bg.wasm")))
})

test("renders the same rows as the Solid widget status face", async () => {
  const host = document.createElement("div")
  const island = new (islands()!.WidgetStatusRows)(host, asking, () => {})
  expect(sorted(host.innerHTML)).toBe(sorted(golden.asking.join("")))
  island.update(done)
  await settle()
  expect(sorted(host.innerHTML)).toBe(sorted(golden.done.join("")))
  island.update(empty)
  await settle()
  expect(sorted(host.innerHTML)).toBe(sorted(golden.empty.join("")))
  island.update(asking)
  await settle()
  expect(sorted(host.innerHTML)).toBe(sorted(golden.asking.join("")))
  island.unmount()
  island.free()
})

test("opens running, waiting and finished threads", () => {
  const host = document.createElement("div")
  document.body.append(host)
  const opened: string[] = []
  const island = new (islands()!.WidgetStatusRows)(host, done, (id) => opened.push(id))
  const buttons = [...host.querySelectorAll("button")]
  buttons.forEach((button) => button.click())
  expect(opened).toEqual(["ses_ask", "ses_run", "ses_end2", "ses_end"])
  island.unmount()
  island.free()
  host.remove()
})

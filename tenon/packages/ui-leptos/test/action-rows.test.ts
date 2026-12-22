import { beforeAll, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { islands, loadIslands, type CommandActionView } from "../src"
import golden from "./action-rows.golden.json"

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const sorted = (markup: string) =>
  markup
    .replace(/<!--.*?-->/g, "")
    .replace(/<([a-z][\w-]*)((?:\s[\w:-]+(?:="[^"]*")?)*)\s*>/gi, (_, tag: string, attributes: string) => {
      const list = (attributes.match(/\s[\w:-]+(?:="[^"]*")?/g) ?? []).map((item) => item.trim()).sort()
      return `<${tag}${list.map((item) => ` ${item}`).join("")}>`
    })

const rows = [
  {
    id: "act_stop",
    time: "5:59 PM",
    verb: "Stopped",
    title: "Migrate the billing webhook",
    text: "",
    session: "ses_board_run",
  },
  {
    id: "act_message",
    time: "5:50 PM",
    verb: "Steered",
    title: "Rotate the API keys",
    text: "Use the staging vault only.\nAnd then a second line that is long enough to wrap and clamp after two lines of text in the narrow column so we can see it.",
    session: "ses_board_need",
  },
  {
    id: "act_start",
    time: "5:00 PM",
    verb: "Started",
    title: "A very long title for a started thread that keeps going until it truncates",
    text: "",
    session: "ses_board_run",
  },
]
const view: CommandActionView = { rows, open: "Open" }

beforeAll(async () => {
  if (!(globalThis instanceof Window)) Object.setPrototypeOf(globalThis, Window.prototype)
  await loadIslands(readFileSync(path.join(import.meta.dir, "..", "pkg", "tenon_ui_leptos_bg.wasm")))
})

test("renders the same rows as the Solid action log", async () => {
  const host = document.createElement("ul")
  const island = new (islands()!.CommandActionRows)(host, view, () => {})
  expect(sorted(host.innerHTML)).toBe(sorted(golden.rows.join("")))
  island.update({ ...view, rows: rows.slice(1) })
  await settle()
  expect(sorted(host.innerHTML)).toBe(sorted(golden.rows.slice(1).join("")))
  island.update(view)
  await settle()
  expect(sorted(host.innerHTML)).toBe(sorted(golden.rows.join("")))
  island.unmount()
  island.free()
})

test("opens the thread of each action", () => {
  const host = document.createElement("ul")
  document.body.append(host)
  const opened: string[] = []
  const island = new (islands()!.CommandActionRows)(host, view, (session) => opened.push(session))
  host.querySelectorAll("button").forEach((button) => button.click())
  expect(opened).toEqual(["ses_board_run", "ses_board_need", "ses_board_run"])
  island.unmount()
  island.free()
  host.remove()
})

import { beforeAll, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { islands, loadIslands, type HubNeedView } from "../src"
import golden from "./need-rows.golden.json"

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const sorted = (markup: string) =>
  markup
    .replace(/<!--.*?-->/g, "")
    .replace(/<([a-z][\w-]*)((?:\s[\w:-]+(?:="[^"]*")?)*)\s*>/gi, (_, tag: string, attributes: string) => {
      const list = (attributes.match(/\s[\w:-]+(?:="[^"]*")?/g) ?? [])
        .map((item) => item.trim())
        .map((item) => (item.startsWith("class=") ? `class="${item.slice(7, -1).split(" ").sort().join(" ")}"` : item))
        .sort()
      return `<${tag}${list.map((item) => ` ${item}`).join("")}>`
    })

const need = (id: string, session: string, title: string, asks: string, permission = true) => ({
  id,
  session,
  project: "Repo project",
  title,
  asks,
  permission,
  busy: false,
  failed: false,
})
const risky = need("per_risky", "ses_board_run", "Migrate the billing webhook", "Reach 1 place outside this folder: /etc/hosts")
const board = need("per_board_need", "ses_board_need", "Rotate the API keys", "Run 1 command: git status")
const many = need(
  "per_many",
  "ses_board_need",
  "Rotate the API keys",
  "Edit 4 files: src/a.ts · src/b.ts · src/c.ts · src/d/very/long/path/that/keeps/going/and/going/until/it/has/to/break/somewhere/e.ts",
)
const question = need(
  "que_board_run",
  "ses_board_run",
  "Migrate the billing webhook",
  "Which environment should the webhook migration use?",
  false,
)
const labels = { allow: "Allow", deny: "Deny", open: "Open", failed: "Request failed" }
const view = (rows: HubNeedView["rows"]): HubNeedView => ({ rows, labels })

beforeAll(async () => {
  if (!(globalThis instanceof Window)) Object.setPrototypeOf(globalThis, Window.prototype)
  await loadIslands(readFileSync(path.join(import.meta.dir, "..", "pkg", "tenon_ui_leptos_bg.wasm")))
})

test("renders the same rows as the Solid hub needs list", async () => {
  const host = document.createElement("ul")
  const island = new (islands()!.HubNeedRows)(host, view([risky, board, many]), () => {}, () => {})
  expect(sorted(host.innerHTML)).toBe(sorted(golden.initial.join("")))
  island.update(view([{ ...risky, busy: true }, board, many]))
  await settle()
  expect(sorted(host.innerHTML)).toBe(sorted(golden.busy.join("")))
  island.update(view([{ ...risky, failed: true }, board, many]))
  await settle()
  expect(sorted(host.innerHTML)).toBe(sorted(golden.failed.join("")))
  island.update(view([risky, board, question]))
  await settle()
  expect(sorted(host.innerHTML)).toBe(sorted(golden.question.join("")))
  island.unmount()
  island.free()
})

test("answers by request and opens by thread", () => {
  const host = document.createElement("ul")
  document.body.append(host)
  const calls: string[] = []
  const island = new (islands()!.HubNeedRows)(
    host,
    view([risky, question]),
    (id, reply) => calls.push(`${reply} ${id}`),
    (session) => calls.push(`open ${session}`),
  )
  host.querySelectorAll("button").forEach((button) => button.click())
  expect(calls).toEqual(["once per_risky", "reject per_risky", "open ses_board_run", "open ses_board_run"])
  island.unmount()
  island.free()
  host.remove()
})

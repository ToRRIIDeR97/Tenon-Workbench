import { beforeAll, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { islands, loadIslands, type HarnessLogoView, type HubCrewView } from "../src"
import golden from "./crew-cards.golden.json"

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

const tenon: HarnessLogoView = { kind: "tenon", href: "", letter: "", color: "" }
type Card = HubCrewView["cards"][number]
const card = (id: string, title: string, extra: Partial<Card>): Card => ({
  id,
  logo: tenon,
  name: "Tenon Workbench",
  sub: "Tenon Workbench",
  title,
  state: "done",
  status: "Finished",
  step: "",
  ago: "Just now",
  progress: "100%",
  delay: "0ms",
  selected: false,
  started: "",
  ...extra,
})
const run = (selected: boolean) =>
  card("ses_board_run", "Migrate the billing webhook", {
    state: "running",
    status: "Write the migration",
    step: "2 of 3",
    ago: "",
    progress: "33%",
    selected,
  })
const done = (selected: boolean) => [
  card("ses_board_need", "Rotate the API keys", { selected }),
  card("ses_board_old", "Archive the 2025 invoices", { delay: "40ms" }),
]
const crew = (cards: Card[]): HubCrewView => ({ cards, running: "Running" })

beforeAll(async () => {
  if (!(globalThis instanceof Window)) Object.setPrototypeOf(globalThis, Window.prototype)
  await loadIslands(readFileSync(path.join(import.meta.dir, "..", "pkg", "tenon_ui_leptos_bg.wasm")))
})

test("renders the same crew cards as the Solid hub", async () => {
  const working = document.createElement("div")
  const finished = document.createElement("div")
  const workingIsland = new (islands()!.HubCrewCards)(working, crew([run(false)]), () => {})
  const finishedIsland = new (islands()!.HubCrewCards)(finished, crew(done(false)), () => {})
  expect(sorted(working.innerHTML)).toBe(sorted(golden.working.join("")))
  expect(sorted(finished.innerHTML)).toBe(sorted(golden.finished.join("")))
  const button = working.querySelector("button")
  workingIsland.update(crew([run(true)]))
  finishedIsland.update(crew(done(true)))
  await settle()
  expect(sorted(working.innerHTML)).toBe(sorted(golden.workingSelected.join("")))
  expect(sorted(finished.innerHTML)).toBe(sorted(golden.finishedSelected.join("")))
  expect(working.querySelector("button")).toBe(button)
  workingIsland.unmount()
  workingIsland.free()
  finishedIsland.unmount()
  finishedIsland.free()
})

test("draws a waiting card started by the Command Centre as the Solid AgentCard does", () => {
  const host = document.createElement("div")
  const island = new (islands()!.HubCrewCards)(
    host,
    crew([
      card("ses_wait", "Wait", {
        state: "needs",
        status: "Needs you",
        ago: "",
        progress: "0%",
        started: "Started by the Command Centre",
        selected: true,
      }),
    ]),
    () => {},
  )
  const button = host.querySelector("button")!
  expect(button.className.split(" ").filter((name) => name.startsWith("bg-") || name.startsWith("shadow-"))).toEqual([
    "bg-v2-background-bg-layer-02",
    "bg-v2-background-bg-layer-01",
    "shadow-[inset_0_0_0_1.5px_var(--v2-border-border-focus)]",
  ])
  expect(sorted(button.children[0]!.children[1]!.outerHTML)).toBe(
    sorted(
      '<span class="ml-auto flex shrink-0 items-center text-v2-icon-icon-muted" role="img" aria-label="Started by the Command Centre" title="Started by the Command Centre"><svg data-slot="icon-svg" width="14" height="14" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><use href="#tenon-v2-icon-command-centre"></use></svg></span>',
    ),
  )
  expect(sorted(button.children[2]!.innerHTML)).toBe(
    sorted(
      '<span class="flex shrink-0 text-v2-state-fg-warning" aria-hidden="true"><svg data-slot="icon-svg" width="14" height="14" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><use href="#tenon-v2-icon-warning"></use></svg></span><span class="truncate type-meta text-v2-state-fg-warning">Needs you</span>',
    ),
  )
  island.unmount()
  island.free()
})

test("selects cards by id", () => {
  const host = document.createElement("div")
  const calls: string[] = []
  const island = new (islands()!.HubCrewCards)(host, crew(done(false)), (id) => calls.push(id))
  host.querySelectorAll("button").forEach((button) => button.click())
  expect(calls).toEqual(["ses_board_need", "ses_board_old"])
  island.unmount()
  island.free()
})

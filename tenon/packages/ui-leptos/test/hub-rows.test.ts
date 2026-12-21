import { beforeAll, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { islands, loadIslands, type HarnessLogoView, type HubAgentView, type HubProjectView } from "../src"
import golden from "./hub-rows.golden.json"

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
const agent = (id: string, title: string, needs: boolean, delay: string) => ({
  id,
  logo: tenon,
  name: "Tenon Workbench",
  meta: "Repo project",
  title,
  needs,
  status: needs ? "Needs you" : "Running",
  progress: "0%",
  delay,
})
const agents = (rows: HubAgentView["rows"]): HubAgentView => ({ rows, running: "Running" })
const project = (state: "needs" | "running"): HubProjectView => ({
  rows: [
    {
      id: "prj_repo",
      name: "Repo project",
      outcome: "Ship it",
      next: "",
      harnesses: [{ logo: tenon, name: "Tenon Workbench" }],
      label: "Tenon Workbench",
      state,
      status: state === "needs" ? "Needs you" : "Running",
      progress: "0",
      delay: "0ms",
    },
  ],
  running: "Running",
})

beforeAll(async () => {
  if (!(globalThis instanceof Window)) Object.setPrototypeOf(globalThis, Window.prototype)
  await loadIslands(readFileSync(path.join(import.meta.dir, "..", "pkg", "tenon_ui_leptos_bg.wasm")))
})

test("renders the same At work rows as the Solid hub", async () => {
  const host = document.createElement("ul")
  const island = new (islands()!.HubAgentRows)(
    host,
    agents([agent("ses_board_run", "Migrate the billing webhook", false, "0ms")]),
    () => {},
  )
  expect(sorted(host.innerHTML)).toBe(sorted(golden.agentsRunning.join("")))
  const button = host.querySelector("button")
  island.update(
    agents([
      agent("ses_board_run", "Migrate the billing webhook", true, "0ms"),
      agent("ses_board_need", "Rotate the API keys", true, "40ms"),
    ]),
  )
  await settle()
  expect(sorted(host.innerHTML)).toBe(sorted(golden.agentsNeeds.join("")))
  expect(host.querySelector("button")).toBe(button)
  island.unmount()
  island.free()
})

test("renders the same Project rows as the Solid hub", async () => {
  const host = document.createElement("ul")
  const island = new (islands()!.HubProjectRows)(host, project("running"), () => {})
  expect(sorted(host.innerHTML)).toBe(sorted(golden.projectsRunning.join("")))
  island.update(project("needs"))
  await settle()
  expect(sorted(host.innerHTML)).toBe(sorted(golden.projectsNeeds.join("")))
  island.unmount()
  island.free()
})

test("draws each harness logo kind as the Solid HarnessIcon does", () => {
  const host = document.createElement("ul")
  const logos: HarnessLogoView[] = [
    { kind: "provider", href: "/sprite.svg#anthropic", letter: "", color: "" },
    { kind: "provider", href: "/sprite.svg#google", letter: "", color: "#3186FF" },
    { kind: "brand", href: "/antigravity.png", letter: "", color: "" },
    { kind: "letter", href: "", letter: "Z", color: "" },
  ]
  const view = project("running")
  const island = new (islands()!.HubProjectRows)(
    host,
    { ...view, rows: [{ ...view.rows[0]!, harnesses: logos.map((logo) => ({ logo, name: "H" })) }] },
    () => {},
  )
  const marks = [...host.querySelectorAll('[title="H"]')].map((node) => sorted(node.innerHTML))
  expect(marks).toEqual(
    [
      '<svg data-component="provider-icon" aria-hidden="true" class="size-3.5 shrink-0 text-v2-icon-icon-base"><use href="/sprite.svg#anthropic"></use></svg>',
      '<svg data-component="provider-icon" aria-hidden="true" class="size-3.5 shrink-0 text-v2-icon-icon-base" style="color: #3186FF;"><use href="/sprite.svg#google"></use></svg>',
      '<img src="/antigravity.png" alt="" aria-hidden="true" class="size-3.5 shrink-0 rounded-[4px] object-contain">',
      '<span aria-hidden="true" class="size-3.5 flex shrink-0 items-center justify-center rounded-[5px] bg-v2-background-bg-layer-02 text-[10px] leading-none text-v2-text-text-muted [font-weight:600]">Z</span>',
    ].map(sorted),
  )
  island.unmount()
  island.free()
})

test("opens agents and selects Projects by id", () => {
  const calls: string[] = []
  const work = document.createElement("ul")
  const list = document.createElement("ul")
  const agentIsland = new (islands()!.HubAgentRows)(
    work,
    agents([agent("ses_board_run", "Migrate the billing webhook", false, "0ms")]),
    (id) => calls.push(`open ${id}`),
  )
  const projectIsland = new (islands()!.HubProjectRows)(list, project("idle" as never), (id) => calls.push(`select ${id}`))
  work.querySelector("button")!.click()
  list.querySelector("button")!.click()
  expect(calls).toEqual(["open ses_board_run", "select prj_repo"])
  agentIsland.unmount()
  agentIsland.free()
  projectIsland.unmount()
  projectIsland.free()
})

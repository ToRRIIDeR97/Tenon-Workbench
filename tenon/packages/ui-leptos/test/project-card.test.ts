import { beforeAll, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { islands, loadIslands, type ProjectCard } from "../src"

const english: Record<string, string> = {
  "secondBrain.projects.filter.paused": "Paused",
  "secondBrain.projects.filter.archived": "Archived",
  "secondBrain.projects.card.next": "Next: {{milestone}}",
}
const translate = (key: string, params: Record<string, string>) =>
  (english[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_, name: string) => params[name] ?? "")
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const html = (host: HTMLElement) => host.innerHTML.replace(/<!--.*?-->/g, "")

const solid = {
  paused:
    '<span class="flex min-w-0 flex-col gap-1.5 px-1 pb-1"><span class="flex min-w-0 items-center gap-2"><span class="min-w-0 flex-1 truncate type-row-title text-v2-text-text-base">Beta</span><span class="shrink-0 type-meta text-v2-text-text-muted">Paused</span></span><span class="flex items-center gap-2.5"><span class="block h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-v2-background-bg-layer-03" aria-hidden="true"><span class="block h-full rounded-full bg-v2-background-bg-accent" style="width: 42.5%;"></span></span><span class="shrink-0 type-meta tabular-nums text-v2-text-text-muted">42.5%</span></span><span class="truncate type-meta text-v2-text-text-faint">Next: Launch</span></span>',
  unicode:
    '<span class="flex min-w-0 flex-col gap-1.5 px-1 pb-1"><span class="flex min-w-0 items-center gap-2"><span class="min-w-0 flex-1 truncate type-row-title text-v2-text-text-base">Ünïcode 😀</span><span class="shrink-0 type-meta text-v2-text-text-muted">Paused</span></span><span class="truncate type-meta text-v2-text-text-muted">x</span><span class="flex items-center gap-2.5"><span class="block h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-v2-background-bg-layer-03" aria-hidden="true"><span class="block h-full rounded-full bg-v2-background-bg-accent" style="width: 7.25%;"></span></span><span class="shrink-0 type-meta tabular-nums text-v2-text-text-muted">7.25%</span></span><span class="truncate type-meta text-v2-text-text-faint">Next: Q4</span></span>',
  archived:
    '<span class="flex min-w-0 flex-col gap-1.5 px-1 pb-1"><span class="flex min-w-0 items-center gap-2"><span class="min-w-0 flex-1 truncate type-row-title text-v2-text-text-base">Project 3</span><span class="shrink-0 type-meta text-v2-text-text-muted">Archived</span></span><span class="flex items-center gap-2.5"><span class="block h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-v2-background-bg-layer-03" aria-hidden="true"><span class="block h-full rounded-full bg-v2-background-bg-accent" style="width: 100%;"></span></span><span class="shrink-0 type-meta tabular-nums text-v2-text-text-muted">100%</span></span></span>',
}

const cards: Record<keyof typeof solid, ProjectCard> = {
  paused: { name: "Beta", status: "paused", outcome: "Beta", progressPercent: 42.5, nextMilestone: "  Launch  " },
  unicode: {
    name: "Ünïcode 😀",
    status: "paused",
    outcome: "x",
    progressPercent: 7.25,
    nextMilestone: "\u3000Q4\u3000",
  },
  archived: { name: "Project 3", status: "archived", outcome: "   ", progressPercent: 150, nextMilestone: "   " },
}

beforeAll(async () => {
  if (!(globalThis instanceof Window)) Object.setPrototypeOf(globalThis, Window.prototype)
  await loadIslands(readFileSync(path.join(import.meta.dir, "..", "pkg", "tenon_ui_leptos_bg.wasm")))
})

test("renders the same markup as the Solid project card", () => {
  for (const [name, card] of Object.entries(cards) as [keyof typeof solid, ProjectCard][]) {
    const host = document.createElement("button")
    const details = new (islands()!.ProjectCardDetails)(host, card, translate)
    expect(html(host)).toBe(solid[name])
    details.unmount()
    details.free()
  }
})

test("updates in place and unmounts cleanly", async () => {
  const host = document.createElement("button")
  const cover = document.createElement("div")
  host.append(cover)
  const details = new (islands()!.ProjectCardDetails)(host, cards.archived, translate)
  expect(host.firstChild).toBe(cover)
  details.update({ ...cards.paused, progressPercent: -3, nextMilestone: null }, translate)
  await settle()
  expect(host.textContent).toBe("BetaPaused0%")
  details.update(cards.paused, (key, params) => `fr:${translate(key, params)}`)
  await settle()
  expect(host.textContent).toBe("Betafr:Paused42.5%fr:Next: Launch")
  details.unmount()
  details.free()
  expect(host.childNodes.length).toBe(1)
  expect(host.firstChild).toBe(cover)
})

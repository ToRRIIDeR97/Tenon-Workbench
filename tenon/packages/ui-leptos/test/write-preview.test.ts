import { beforeAll, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { islands, loadIslands, type AgentWritePreviewView } from "../src"
import golden from "./write-preview.golden.json"

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const sorted = (markup: string) =>
  markup
    .replace(/<!--.*?-->/g, "")
    .replace(/<([a-z][\w-]*)((?:\s[\w:-]+(?:="[^"]*")?)*)\s*>/gi, (_, tag: string, attributes: string) => {
      const list = (attributes.match(/\s[\w:-]+(?:="[^"]*")?/g) ?? []).map((item) => item.trim()).sort()
      return `<${tag}${list.map((item) => ` ${item}`).join("")}>`
    })

const empty: AgentWritePreviewView = {
  kind: "note",
  text: "",
  tasks: [],
  events: [],
  bars: [],
  to: "",
  subject: "",
  labels: { tasks: "Tasks", to: "To", subject: "Subject", draft: "Saved as a draft. Tenon never sends email." },
}
const views: Record<keyof typeof golden, AgentWritePreviewView> = {
  note: {
    ...empty,
    kind: "note",
    title: "Week 45 progress with a title that is long enough to truncate inside the card",
    text: "Done: rate limiting.\nNext: retries\n\nAnd a much longer paragraph that keeps going so that it wraps over several lines of the preview and eventually gets clamped after six lines of text in the card body, which is the limit.",
  },
  tasks: {
    ...empty,
    kind: "tasks",
    tasks: [
      { title: "Webhook retries", due: "2026-11-09" },
      { title: "Rotate signing secret" },
      {
        title: "A very long task title that keeps going and going until it has to be truncated somewhere",
        due: "2026-12-01",
      },
    ],
  },
  calendar: {
    ...empty,
    kind: "calendar",
    events: [
      { title: "Billing review", meta: "2026-11-02 · 14:00–15:00" },
      { title: "All day offsite", meta: "2026-11-03" },
      { title: "No date at all", meta: "" },
    ],
  },
  timeline: {
    ...empty,
    kind: "timeline",
    bars: [
      { title: "Auth redesign", status: "done", left: "0%", width: "20.8333%" },
      { title: "Payments", status: "todo", left: "16.6667%", width: "83.3333%" },
      { title: "Launch", left: "96%", width: "4%" },
      { title: "Undated work item with a long name", left: "0%", width: "100%" },
    ],
  },
  email: {
    ...empty,
    kind: "email",
    to: "billing-team@acme.dev",
    subject: "Webhook retries from Monday",
    text: "Hi team,\n\nRetries start Monday.\nThanks",
  },
}
const normal = (markup: string) => sorted(markup.replace(/style="([^"]*)"/g, (_, value: string) => `style="${value.replace(/;\s*$/, "").replace(/;\s*/g, "; ")}"`))

beforeAll(async () => {
  if (!(globalThis instanceof Window)) Object.setPrototypeOf(globalThis, Window.prototype)
  await loadIslands(readFileSync(path.join(import.meta.dir, "..", "pkg", "tenon_ui_leptos_bg.wasm")))
})

test("renders the same preview as the Solid agent write preview for each kind", async () => {
  const host = document.createElement("div")
  const island = new (islands()!.AgentWritePreview)(host, views.note)
  for (const kind of Object.keys(golden) as (keyof typeof golden)[]) {
    island.update(views[kind])
    await settle()
    expect(normal(host.innerHTML)).toBe(normal(golden[kind]))
  }
  island.unmount()
  island.free()
})

test("shows typed text as it arrives", async () => {
  const host = document.createElement("div")
  const island = new (islands()!.AgentWritePreview)(host, { ...views.note, text: "Do" })
  expect(host.querySelector("p")?.textContent).toBe("Do")
  island.update({ ...views.note, text: "Done" })
  await settle()
  expect(host.querySelector("p")?.textContent).toBe("Done")
  island.unmount()
  island.free()
})

test("keeps the note element while text is typed", async () => {
  const host = document.createElement("div")
  const island = new (islands()!.AgentWritePreview)(host, { ...views.note, text: "D" })
  const first = host.querySelector("p")
  island.update({ ...views.note, text: "Don" })
  await settle()
  expect(host.querySelector("p")).toBe(first)
  island.unmount()
  island.free()
})

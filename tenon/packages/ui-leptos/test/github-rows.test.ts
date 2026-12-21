import { beforeAll, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { islands, loadIslands, type GithubTaskRow } from "../src"
import golden from "./github-rows.golden.json"

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const sorted = (markup: string) =>
  markup
    .replace(/<!--.*?-->/g, "")
    .replace(/<([a-z][\w-]*)((?:\s[\w:-]+(?:="[^"]*")?)*)\s*>/gi, (_, tag: string, attributes: string) => {
      const list = (attributes.match(/\s[\w:-]+(?:="[^"]*")?/g) ?? []).map((item) => item.trim()).sort()
      return `<${tag}${list.map((item) => ` ${item}`).join("")}>`
    })

const row = (
  pull: boolean,
  number: number,
  title: string,
  detail: string,
  badge = "",
  tone: GithubTaskRow["tone"] = "muted",
  done = false,
  thread: GithubTaskRow["thread"] = null,
): GithubTaskRow => ({
  key: `${pull ? "pull" : "issue"}:${number}`,
  pull,
  number,
  url: `https://github.com/acme/app/${pull ? "pull" : "issues"}/${number}`,
  done,
  title,
  detail,
  badge,
  tone,
  thread,
})

const all = [
  row(false, 12, "Crash when opening settings", "#12 · filed by alice", "Issue", "issue"),
  row(
    false,
    14,
    "A very long issue title that keeps going so that the row has to truncate it somewhere along the way",
    "#14",
    "Issue",
    "issue",
  ),
  row(false, 15, "Ship dark mode", "#15 · PR #30 · filed by bob", "Checks fail", "warn", false, {
    id: "ses_thread",
    title: "Dark mode thread",
    label: "From Dark mode thread",
  }),
  row(true, 33, "Bump deps", "PR #33", "In review"),
  row(true, 32, "WIP: new sidebar", "PR #32", "Draft"),
  row(true, 31, "Refactor settings", "PR #31", "Changes requested", "warn"),
  row(false, 13, "Old bug, fixed", "#13 · done when PR #20 merged · filed by carol", "Merged", "muted", true),
  row(true, 29, "Closed experiment", "PR #29", "", "muted", true),
]

beforeAll(async () => {
  if (!(globalThis instanceof Window)) Object.setPrototypeOf(globalThis, Window.prototype)
  await loadIslands(readFileSync(path.join(import.meta.dir, "..", "pkg", "tenon_ui_leptos_bg.wasm")))
})

test("renders the same rows as the Solid GitHub task list", async () => {
  const host = document.createElement("ul")
  const island = new (islands()!.GithubTaskRows)(
    host,
    all.slice(0, 6),
    () => {},
    () => {},
  )
  expect(sorted(host.innerHTML)).toBe(sorted(golden.open.join("")))
  island.update(all)
  await settle()
  expect(sorted(host.innerHTML)).toBe(sorted(golden.all.join("")))
  island.update(all.slice(0, 6))
  await settle()
  expect(sorted(host.innerHTML)).toBe(sorted(golden.open.join("")))
  island.unmount()
  island.free()
})

test("opens the row link and the thread", async () => {
  const host = document.createElement("ul")
  document.body.append(host)
  const opened: string[] = []
  const threads: string[] = []
  const island = new (islands()!.GithubTaskRows)(
    host,
    all,
    (url) => opened.push(url),
    (id) => threads.push(id),
  )
  const first = host.querySelector("li")!
  host
    .querySelectorAll("li")[2]!
    .querySelector('[data-action="github-task-thread"]')!
    .dispatchEvent(new MouseEvent("click", { bubbles: true }))
  ;(host.querySelector('[data-github-pull="33"]') as HTMLButtonElement).click()
  expect(threads).toEqual(["ses_thread"])
  expect(opened).toEqual(["https://github.com/acme/app/pull/33"])
  island.update([{ ...all[0]!, done: true, title: "Fixed now", badge: "" }, ...all.slice(1)])
  await settle()
  expect(host.querySelector("li")).toBe(first)
  expect(first.querySelector("svg")).not.toBeNull()
  expect(first.textContent).toContain("Fixed now")
  island.unmount()
  island.free()
  host.remove()
})

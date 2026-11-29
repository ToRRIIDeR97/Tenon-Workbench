import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"

const read = (file: string) => readFileSync(path.join(import.meta.dir, file), "utf8")

test("AC-6 the auto-compact watcher runs app-wide and Settings › Harnesses edits the limits", () => {
  expect(read("app.tsx")).toContain("<AutoCompactWatcher")
  const harnesses = read("components/settings-v2/harnesses.tsx")
  expect(harnesses).toContain('data-component="harness-auto-compact"')
  expect(harnesses).toContain("parseAutoCompactLimit")
  expect(harnesses).toContain("setAutoCompact")
})

test("AC-10 the page loaders read through the page cache", () => {
  for (const file of [
    "pages/projects.tsx",
    "pages/routines.tsx",
    "pages/usage.tsx",
    "pages/brain-home.tsx",
    "features/command-centre/command-centre.tsx",
    "features/command-centre/hub-view.tsx",
    "features/second-brain/project-github-tasks.tsx",
  ])
    expect(read(file)).toContain("createCachedResource(")
  expect(read("pages/routines.tsx")).not.toContain("lastRoutines")
  expect(read("pages/usage.tsx")).not.toContain("lastSummary")
  expect(read("app.tsx")).toContain("queryClientOptions")
})

test("AC-15 the sidebar has no scan button and offers new folders on its own", () => {
  const sidebar = read("components/second-brain-sidebar.tsx")
  expect(sidebar).not.toContain("scanFolders")
  expect(sidebar).not.toContain("secondBrain.sidebar.scanProjects")
  expect(sidebar).not.toContain('name="refresh"')
  const controller = read("components/sidebar/sidebar-controller.ts")
  expect(controller).toContain("newFolderPrompts(")
  expect(controller).toContain("createVisibleInterval(")
  expect(controller).toContain("adoptProjectFolders")
  expect(controller).toContain("ignoreProjectFolders")
})

test("AC-27 the page, the card and the tile apply frames and the Project picture", () => {
  const home = read("features/second-brain/project-home.tsx")
  expect(home).toContain("frameStyle(")
  expect(home).toMatch(/export function ProjectTile\(props: \{[^}]*image\?: string/)
  const view = read("features/second-brain/project-view.tsx")
  expect(view).toContain("ProjectImageEditor")
  expect(view).toContain("useProjectIconImage")
  expect(read("features/second-brain/project-cover-card.tsx")).toContain("coverFrame")
})

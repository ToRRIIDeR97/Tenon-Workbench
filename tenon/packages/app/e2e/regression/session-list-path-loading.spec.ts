import { test } from "@playwright/test"
import { fixture, pageMessages } from "../smoke/session-timeline.fixture"
import { mockTenonServer } from "../utils/mock-server"
import { expectAppVisible } from "../utils/waits"

// The workspace's own thread group is labelled with the workspace's name.
const brainLabel = fixture.project.name

test("shows loaded sessions before the directory path request resolves", async ({ page }) => {
  await mockTenonServer(page, {
    sessions: fixture.sessions,
    provider: fixture.provider,
    directory: fixture.directory,
    project: fixture.project,
    pageMessages,
  })

  let releasePath!: () => void
  const pathBlocked = new Promise<void>((resolve) => {
    releasePath = resolve
  })
  await page.route("**/api/path?*", async (route) => {
    if (!new URL(route.request().url()).searchParams.has("location[directory]")) return route.fallback()
    await pathBlocked
    return route.fallback()
  })

  await page.addInitScript((directory) => {
    localStorage.setItem(
      "tenon.global.dat:server",
      JSON.stringify({
        projects: { local: [{ worktree: directory, expanded: true }] },
        lastProject: { local: directory },
      }),
    )
  }, fixture.directory)

  await page.goto("/")
  try {
    const brain = page.locator('[data-component="second-brain-sidebar"] [data-sidebar-group="__brain__"]')
    await brain.getByRole("button", { name: brainLabel, exact: true }).click()
    await expectAppVisible(brain.getByText(fixture.expected.sourceTitle, { exact: true }))
  } finally {
    releasePath()
  }
})

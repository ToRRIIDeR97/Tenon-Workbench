import { expect, test, type Page } from "@playwright/test"
import { brain, openApp } from "./open-app"

const DAY = 86_400_000
const NOW = new Date(2026, 10, 29, 9, 0)
const iso = (offset: number) => new Date(NOW.getTime() + offset * DAY).toISOString()
const date = (offset: number) => {
  const value = new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate() + offset, 12)
  return value.toLocaleDateString("en-CA")
}
const project = (id: string, name: string, directory: string) => ({
  project: {
    id,
    folder: `projects/${id}`,
    name,
    outcome: "",
    instructions: "",
    status: "active",
    progressPercent: 0,
    tags: [],
    location: { workspaceId: id, displayPath: directory },
    createdAt: iso(-60),
    updatedAt: iso(-20),
  },
  threadDirectory: directory,
  threadDirectoryKind: "workspace",
  workspace: { id, worktree: directory },
  rootSessionCount: 1,
  lastActivityAt: null,
})
const task = (id: string, title: string, extra: Record<string, string>) => ({
  id,
  title,
  createdAt: iso(-10),
  updatedAt: iso(-1),
  source: "local",
  syncState: "synced",
  ...extra,
})
const session = (id: string, title: string, directory: string, age: number) => ({
  id,
  slug: id,
  projectID: "p",
  directory,
  title,
  version: "dev",
  time: { created: NOW.getTime() - age * DAY - 3_600_000, updated: NOW.getTime() - age * DAY },
})

async function openReview(page: Page) {
  await page.clock.setFixedTime(NOW)
  const site = `${brain}/projects/site`
  await openApp(page, {
    projectThreads: [project("prj_site", "Marketing site", site), project("prj_book", "Reading list", `${brain}/b`)],
    sessions: [session("ses_hero", "Fix the hero image", site, 1)] as never,
  })
  await page.route(
    (url) => url.pathname === "/second-brain/calendar",
    (route) =>
      route.fulfill({
        json: {
          version: 2,
          revision: "r",
          events: [
            { id: "e1", title: "Design review", date: date(0), start: "10:00", source: "local", syncState: "synced" },
            { id: "e2", title: "Team offsite", date: date(4), source: "local", syncState: "synced" },
          ],
          tasks: [
            task("t1", "Send invoice", { completedAt: iso(-1) }),
            task("t2", "File expense report", { dueDate: date(-4) }),
            task("t3", "Reply to Sam", { dueDate: date(-1) }),
            task("t4", "Ship onboarding checklist", { dueDate: date(1) }),
          ],
        },
      }),
  )
  await page.route(
    (url) => url.pathname === "/second-brain/vault/pages",
    (route) =>
      route.fulfill({
        json: [{ path: "Notes/Pricing.md", title: "Pricing ideas", projectId: "prj_site", updatedAt: iso(-2) }],
      }),
  )
  await page.goto("/review")
}

test.use({ viewport: { width: 1360, height: 900 } })

test("AC-9.6 the weekly review leads with numbers, then what needs attention beside what's coming up", async ({
  page,
}, testInfo) => {
  await openReview(page)
  const numbers = page.locator("[data-review-numbers]")
  await expect(numbers.locator('[data-review-number="done"] [data-count-value]')).toHaveText("1")
  await expect(numbers.locator('[data-review-number="overdue"] [data-count-value]')).toHaveText("2")
  await expect(numbers.locator('[data-review-number="upcoming"] [data-count-value]')).toHaveText("3")
  await expect(numbers.locator('[data-review-number="touched"] [data-count-value]')).toHaveText("2")

  const attention = page.getByRole("region", { name: "Needs attention" })
  await expect(attention.getByRole("button", { name: /File expense report/ })).toContainText("4 days late")
  await expect(attention.getByRole("button", { name: /Reply to Sam/ })).toContainText("1 day late")
  await expect(attention.getByRole("button", { name: /Reading list/ })).toContainText("Quiet for 14 days")

  const coming = page.getByRole("region", { name: "Coming up" })
  await expect(coming.locator(`[data-review-day="${date(0)}"]`)).toContainText("Today")
  await expect(coming.locator(`[data-review-day="${date(0)}"]`)).toContainText("Design review10:00")
  await expect(coming.locator(`[data-review-day="${date(1)}"]`)).toContainText("Tomorrow")
  await expect(coming.locator(`[data-review-day="${date(1)}"]`)).toContainText("Ship onboarding checklistDue")
  await expect(coming.locator(`[data-review-day="${date(4)}"]`)).toContainText("Team offsiteAll day")
  await page.screenshot({ path: testInfo.outputPath("weekly-review.png") })
})

test("AC-9.6 This week switches between done tasks, threads and pages", async ({ page }) => {
  await openReview(page)
  const week = page.getByRole("region", { name: "This week" })
  await expect(week.locator('[data-review-pane="done"]')).toContainText("Send invoice")
  await week.locator('[data-review-tab="threads"]').click()
  await expect(week.locator('[data-review-pane="threads"]').getByRole("button")).toHaveText(
    /Fix the hero image\s*Marketing site/,
  )
  await expect(week.locator('[data-review-pane="done"]')).toHaveCount(0)
  await week.locator('[data-review-tab="pages"]').click()
  await expect(week.locator('[data-review-pane="pages"]')).toContainText("Pricing ideas")
  await week
    .locator('[data-review-pane="pages"]')
    .getByRole("button", { name: /Pricing ideas/ })
    .click()
  await expect(page).toHaveURL(/\/projects\?page=Notes%2FPricing\.md$/)
})

import { expect, test } from "@playwright/test"
import { openApp, sidebar } from "../acceptance/open-app"

const missingProject = {
  project: {
    id: "project_missing_01",
    folder: ".tenon/projects/project_missing_01",
    name: "Algo_Trading",
    outcome: "Algo trading project",
    instructions: "",
    status: "active",
    progressPercent: 0,
    tags: [],
    location: { displayPath: "projects/Algo_Trading", path: "projects/Algo_Trading" },
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
  },
  threadDirectory: "C:/OpenCode/Brain/projects/Algo_Trading",
  threadDirectoryKind: "project",
  workspace: null,
  rootSessionCount: 0,
  lastActivityAt: null,
  folderMissing: true,
}

test("missing project folder renders warning icon, Resolve pill, and resolve dialog", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" })
  await openApp(page, {
    projectThreads: [missingProject],
  })
  await page.goto("/")

  const row = sidebar(page).locator('[data-sidebar-project="project_missing_01"]')
  await expect(row).toBeVisible()
  await expect(row.locator("[data-sidebar-project-missing]")).toBeVisible()
  await expect(row.locator("[data-sidebar-project-resolve]")).toHaveText("Resolve")

  const badgeColors = await row.locator("[data-sidebar-project-missing]").evaluate((el) => {
    const style = getComputedStyle(el)
    return { bg: style.backgroundColor, fg: style.color }
  })
  expect(badgeColors.bg).not.toBe(badgeColors.fg)

  const pillColors = await row.locator("[data-sidebar-project-resolve]").evaluate((el) => {
    const style = getComputedStyle(el)
    return { bg: style.backgroundColor, fg: style.color }
  })
  expect(pillColors.bg).not.toBe(pillColors.fg)

  if (process.env.CAPTURE_DIR) {
    await row.screenshot({ path: `${process.env.CAPTURE_DIR}/missing-row-dark.png` })
  }

  await row.locator("[data-sidebar-project-resolve]").click()
  const dialog = page.getByRole("dialog")
  await expect(dialog).toBeVisible()
  await expect(dialog).toContainText("Algo_Trading")
  await expect(dialog).toContainText("projects/Algo_Trading")

  if (process.env.CAPTURE_DIR) {
    await dialog.screenshot({ path: `${process.env.CAPTURE_DIR}/missing-dialog-dark.png` })
  }
})

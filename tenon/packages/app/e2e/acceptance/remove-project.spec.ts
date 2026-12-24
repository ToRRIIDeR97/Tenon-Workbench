import { expect, test, type Page } from "@playwright/test"
import { openApp, sidebar } from "./open-app"

const folder = "C:/OpenCode/Repo"
const entry = {
  project: {
    id: "prj_repo",
    folder: "projects/prj_repo",
    name: "Repo project",
    outcome: "Ship it",
    instructions: "",
    status: "active",
    progressPercent: 0,
    tags: [],
    location: { displayPath: folder, path: folder },
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
  },
  threadDirectory: folder,
  threadDirectoryKind: "project",
  workspace: null,
  rootSessionCount: 0,
  lastActivityAt: null,
}

const openDialog = async (page: Page, respond: () => { status: number; json: unknown }) => {
  const requests: string[] = []
  await openApp(page, { sessions: [], projectThreads: [entry] })
  await page.route("**/second-brain/project?*", (route) => {
    if (route.request().method() !== "DELETE") return route.fallback()
    requests.push(new URL(route.request().url()).searchParams.get("files") ?? "")
    return route.fulfill({ ...respond(), headers: { "access-control-allow-origin": "*" } })
  })
  await page.goto("/")
  const card = sidebar(page).locator('[data-sidebar-project="prj_repo"]')
  await card.getByRole("button", { name: "Repo project", exact: true }).click({ button: "right" })
  await page.getByRole("menuitem", { name: "Remove from workspace…" }).click()
  return { requests, dialog: page.getByRole("dialog") }
}

test.use({ viewport: { width: 1280, height: 800 } })

test("Remove from workspace archives by default and can delete with or without files", async ({ page }) => {
  const { requests, dialog } = await openDialog(page, () => ({ status: 200, json: { removed: true } }))
  await expect(dialog.getByRole("radio", { name: /Archive project/ })).toBeChecked()
  await dialog.getByText("Delete project, keep files", { exact: true }).click()
  await expect(dialog.getByText(folder)).toBeHidden()
  await dialog.locator('[data-slot="radio-v2-item-label-text"]', { hasText: "Delete project and files" }).click()
  await expect(dialog.getByText(folder)).toBeVisible()
  await page.screenshot({ path: test.info().outputPath("dialog.png") })
  expect(requests).toEqual([])
  await dialog.getByRole("button", { name: "Delete project and files" }).click()
  await expect(dialog).toBeHidden()
  expect(requests).toEqual(["true"])
})

test("a refused deletion explains why and keeps the dialog open", async ({ page }) => {
  const { requests, dialog } = await openDialog(page, () => ({
    status: 400,
    json: { name: "SecondBrainInvalidError", data: { message: "threads_running" } },
  }))
  await dialog.getByText("Delete project, keep files", { exact: true }).click()
  await dialog.getByRole("button", { name: "Delete project", exact: true }).click()
  await expect(dialog.getByRole("alert")).toContainText("still working")
  expect(requests).toEqual(["false"])
})

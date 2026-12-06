import { expect, test, type Page } from "@playwright/test"
import { openApp } from "../acceptance/open-app"

const visibleTooltip = (page: Page) => page.locator('[role="tooltip"]:not([data-closed])')

test.use({ viewport: { width: 1360, height: 860 } })

async function railButton(page: Page, name: string) {
  await openApp(page)
  await page.goto("/")
  const button = page.getByRole("navigation", { name: "Tenon" }).getByRole("button", { name, exact: true })
  await expect(button).toBeVisible()
  await page.mouse.move(700, 500)
  return button
}

test("a tooltip opens on hover beside its trigger and closes when the pointer leaves", async ({ page }) => {
  const button = await railButton(page, "Projects")
  const trigger = button.locator('xpath=ancestor::*[@data-component="tooltip-v2-trigger"][1]')
  await expect(trigger).not.toHaveAttribute("aria-describedby")

  await button.hover()
  const tooltip = visibleTooltip(page)
  await expect(tooltip).toBeVisible()
  await expect(tooltip).toHaveText("Projects")
  await expect(trigger).toHaveAttribute("aria-describedby", (await tooltip.getAttribute("id"))!)
  const anchor = (await button.boundingBox())!
  const box = (await tooltip.boundingBox())!
  expect(box.x).toBeGreaterThanOrEqual(anchor.x + anchor.width)
  expect(box.x).toBeLessThan(anchor.x + anchor.width + 24)
  expect(box.y + box.height).toBeGreaterThan(anchor.y)
  expect(box.y).toBeLessThan(anchor.y + anchor.height)

  await page.mouse.move(700, 500)
  await expect(tooltip).toHaveCount(0)
  await expect(trigger).not.toHaveAttribute("aria-describedby")
})

test("moving to the next trigger shows only its tooltip", async ({ page }) => {
  const projects = await railButton(page, "Projects")
  await projects.hover()
  const tooltip = visibleTooltip(page)
  await expect(tooltip).toHaveText("Projects")

  await page.getByRole("navigation", { name: "Tenon" }).getByRole("button", { name: "Calendar", exact: true }).hover()
  await expect(tooltip).toHaveText("Calendar")
})

test("pressing a trigger closes its tooltip until the pointer comes back", async ({ page }) => {
  const button = await railButton(page, "Projects")
  await button.hover()
  const tooltip = visibleTooltip(page)
  await expect(tooltip).toBeVisible()

  await page.mouse.down()
  await expect(tooltip).toHaveCount(0)
  await page.mouse.up()
  await expect(page).toHaveURL(/\/projects$/)
  await expect(tooltip).toHaveCount(0)
})

test("Escape closes an open tooltip", async ({ page }) => {
  await (await railButton(page, "Projects")).hover()
  const tooltip = visibleTooltip(page)
  await expect(tooltip).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(tooltip).toHaveCount(0)
})

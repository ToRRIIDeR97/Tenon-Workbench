import { expect, test } from "@playwright/test"
import { assistantMessage, setupTimeline, textPart, userMessage } from "../performance/timeline-stability/fixture"

test.use({ permissions: ["clipboard-read", "clipboard-write"] })

test("code block copy buttons share one handler and tooltip", async ({ page }) => {
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await setupTimeline(page, {
    messages: [
      userMessage(),
      assistantMessage([textPart("prt_copy", "Code:\n\n```ts\nconst a = 1\n```\n\n```sh\nls\n```")]),
    ],
  })
  const block = page.locator('[data-component="markdown-code"]').first()
  await expect(block).toBeVisible()
  await block.hover()
  const button = block.getByRole("button", { name: "Copy" })
  await button.hover()
  await expect(page.locator('[data-component="tooltip-v2"]')).toHaveText("Copy")
  await button.click()
  await expect(block.getByRole("button", { name: "Copied" })).toBeVisible()
  await expect(page.locator('[data-component="tooltip-v2"]')).toHaveCount(0)
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain("const a = 1")
  expect(await page.locator('[data-slot="markdown-copy-button"]').count()).toBe(2)
  expect(errors).toEqual([])
})

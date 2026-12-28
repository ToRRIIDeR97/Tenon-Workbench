import { expect, test } from "@playwright/test"
import { base64Encode } from "@tenon/core/util/encode"
import { mockTenonServer } from "../utils/mock-server"

const directory = "C:/OpenCode/ContextLimitDisplay"
const projectID = "proj_context_limit_display"
const sessionID = "ses_context_limit_display"
const time = { created: 1700000000000, updated: 1700000000000 }

test("every context display measures against the harness compaction limit", async ({ page }) => {
  await mockTenonServer(page, {
    directory,
    project: { id: projectID, worktree: directory, vcs: "git", name: "context-limit-display", time, sandboxes: [] },
    provider: {
      all: [{ id: "opencode", name: "OpenCode", models: {} }],
      connected: ["opencode"],
      default: { providerID: "opencode", modelID: "none" },
    },
    sessions: [
      { id: sessionID, slug: "context-limit", projectID, directory, title: "Context limit", version: "dev", time },
    ],
    pageMessages: () => ({
      items: [
        {
          info: {
            id: "msg_1",
            sessionID,
            role: "user",
            time: { created: 1700000000000 },
            agent: "build",
            model: { providerID: "antigravity", modelID: "gemini-4-neon" },
          },
          parts: [{ id: "prt_1", sessionID, messageID: "msg_1", type: "text", text: "Hello" }],
        },
        {
          info: {
            id: "msg_2",
            sessionID,
            role: "assistant",
            parentID: "msg_1",
            time: { created: 1700000001000, completed: 1700000002000 },
            harnessInstanceID: "antigravity",
            providerID: "antigravity",
            modelID: "gemini-4-neon",
            contextUsed: 266_121,
            contextWindow: 1_048_576,
            mode: "build",
            agent: "build",
            path: { cwd: directory, root: directory },
            cost: 0,
            tokens: { input: 266_000, output: 121, reasoning: 0, cache: { read: 0, write: 0 } },
          },
          parts: [{ id: "prt_2", sessionID, messageID: "msg_2", type: "text", text: "Done." }],
        },
      ],
    }),
  })
  await page.addInitScript(() => {
    localStorage.setItem(
      "settings.v3",
      JSON.stringify({ general: {}, harnesses: { autoCompact: { antigravity: { default: { percent: 40 } } } } }),
    )
  })
  await page.goto(`/${base64Encode(directory)}/session/${sessionID}`)

  await page.locator('[data-action="context-ring"]').click()
  const menu = page.locator('[data-component="context-menu"]')
  await expect(menu).toContainText("266,121 of 419,430 tokens")
  await expect(menu).toContainText(/Compacts at\s*419,430/)
  await expect(menu).toContainText(/Window size\s*1,048,576/)
  await page.screenshot({ path: test.info().outputPath("menu.png") })

  await menu.getByRole("button", { name: "View context usage" }).click()
  const context = page.locator('[data-slot="session-tab-context"]')
  await expect(context).toContainText("/ 419.4K · 63%")
  await page.getByRole("button", { name: "Usage and cost" }).click()
  await expect(page.getByText("Compacts at", { exact: true })).toBeVisible()
  await expect(page.getByText("1,048,576", { exact: true })).toBeVisible()
  await page.screenshot({ path: test.info().outputPath("tab.png") })
  const environment = page.locator('[data-component="thread-environment"]')
  const toggle = page.getByRole("button", { name: "Environment" }).first()
  if (!(await environment.isVisible())) await toggle.click()
  await expect(environment).toContainText("63% used")
  await expect(environment).toContainText("266,121 / 419,430")
  await expect(environment).toContainText("Window size")
  await expect(environment).toContainText("1,048,576")
})

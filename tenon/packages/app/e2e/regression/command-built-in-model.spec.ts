import { expect, test } from "@playwright/test"
import { openApp } from "../acceptance/open-app"

const root = "C:/Users/me/Documents/Tenon"
const directory = `${root}/.command-centre`
const thread = {
  id: "ses_command_1",
  slug: "ses_command_1",
  projectID: "global",
  directory,
  title: "Plan the day",
  version: "dev",
  harnessInstanceID: "opencode",
  time: { created: 1762000000000, updated: 1762000300000 },
}
const model = (id: string, name: string) => ({
  id,
  name,
  family: id,
  release_date: new Date().toISOString().slice(0, 10),
  attachment: true,
  reasoning: false,
  temperature: true,
  tool_call: true,
  cost: { input: 1, output: 1 },
  limit: { context: 200_000, output: 8_000 },
  options: {},
})

test("the Ctrl+J bar keeps the saved built-in model and saves a new pick", async ({ page }) => {
  await openApp(page, {
    sessions: [thread],
    provider: {
      all: [
        {
          id: "acme",
          name: "Acme",
          env: [],
          options: {},
          models: { x: model("x", "Model X"), y: model("y", "Model Y") },
        },
      ],
      connected: ["acme"],
      default: { acme: "y" },
    },
  } as never)
  await page.addInitScript(() => {
    if (!localStorage.getItem("settings.v3"))
      localStorage.setItem(
        "settings.v3",
        JSON.stringify({ commandCentre: { harnessID: "opencode", modelID: "acme/x" } }),
      )
  })
  await page.route("**/second-brain/vault", (route) =>
    route.fulfill({ json: { root, workspace: { id: "ws", name: "brain", folder: root } } }),
  )
  await page.route("**/api/harness?**", (route) =>
    route.fulfill({
      json: {
        location: { directory, project: { id: "global", directory } },
        data: [{ id: "opencode", driver: "opencode", name: "Default", status: "available", models: [] }],
      },
    }),
  )
  await page.goto("/calendar")
  await page.keyboard.press("Control+j")
  const pill = page.locator('[data-command-strip-card] [data-action="prompt-model-pill"]')
  await expect(pill).toContainText("Model X")
  await pill.click()
  await page.locator('[data-step="model"]').click()
  await page.getByText("Choose from your providers").click()
  await page.getByText("Model Y").last().click()
  await expect(pill).toContainText("Model Y")
  await expect
    .poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("settings.v3") ?? "{}").commandCentre?.modelID))
    .toBe("acme/y")
})

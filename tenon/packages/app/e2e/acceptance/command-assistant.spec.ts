import { expect, test, type Page } from "@playwright/test"
import { brain, openApp } from "./open-app"

const vaultRoot = "C:/Users/me/Documents/Tenon"
const commandDirectory = `${vaultRoot}/.command-centre`
const thread = {
  id: "ses_command_1",
  slug: "ses_command_1",
  projectID: "global",
  directory: commandDirectory,
  title: "Plan the day",
  version: "dev",
  harnessInstanceID: "claude-code",
  harnessModel: { id: "opus" },
  time: { created: 1762000000000, updated: 1762000300000 },
}
const model = (id: string, name: string) => ({
  id,
  name,
  isDefault: id === "opus",
  reasoningEfforts: [],
  serviceTiers: [],
})
const harnesses = [
  {
    id: "claude-code",
    driver: "acp",
    name: "Claude Code",
    status: "available",
    models: [model("opus", "Opus 5.6"), model("sonnet-5.6", "Sonnet 5.6")],
  },
  {
    id: "antigravity",
    driver: "acp",
    name: "Antigravity",
    status: "available",
    models: [model("gemini-4-neon", "Gemini 4 Neon")],
  },
]
type Setups = { active?: string; setups: { name: string; lead: unknown; workers: unknown[] }[] }

const message = (id: string, role: "user" | "assistant", text: string, at: number, parentID?: string) => ({
  info: {
    id,
    sessionID: thread.id,
    role,
    time: role === "user" ? { created: at } : { created: at, completed: at + 1 },
    agent: "build",
    ...(role === "user"
      ? { model: { providerID: "claude-code", modelID: "opus" } }
      : {
          parentID,
          providerID: "claude-code",
          modelID: "opus",
          mode: "build",
          path: { cwd: commandDirectory, root: commandDirectory },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        }),
  },
  parts: [{ id: `prt_${id}`, sessionID: thread.id, messageID: id, type: "text", text }],
})

async function start(page: Page, input: { items?: unknown[]; saved?: Setups } = {}) {
  const seen = { setups: input.saved ?? ({ setups: [] } as Setups), switched: [] as unknown[] }
  await openApp(page, {
    sessions: [thread],
    pageMessages: () => ({ items: (input.items ?? []) as never }),
  } as never)
  await page.route("**/second-brain/vault", (route) =>
    route.fulfill({
      json: { root: vaultRoot, workspace: { id: "ws", name: "brain", folder: brain } },
    }),
  )
  await page.route("**/api/harness?**", (route) =>
    route.fulfill({
      json: {
        location: { directory: commandDirectory, project: { id: "global", directory: commandDirectory } },
        data: harnesses,
      },
    }),
  )
  await page.route("**/command-centre/setups**", (route) => {
    if (route.request().method() === "PUT") seen.setups = route.request().postDataJSON() as Setups
    return route.fulfill({ json: seen.setups })
  })
  await page.route(`**/api/session/${thread.id}/harness`, (route) => {
    seen.switched.push(route.request().postDataJSON())
    return route.fulfill({ status: 204, body: "" })
  })
  return seen
}
const openThread = async (page: Page) => {
  await page.goto(`/command?thread=${thread.id}`)
  await expect(page).toHaveURL(new RegExp(`/session/${thread.id}$`))
}
const pill = (page: Page) => page.locator('[data-action="command-setup-pill"]:visible')

test.use({ viewport: { width: 1360, height: 860 } })

test("AC-2 a setup is made and chosen from the Command Centre composer", async ({ page }) => {
  const seen = await start(page)
  await openThread(page)
  await expect(pill(page)).toContainText("Same as Command Centre")
  await pill(page).click()
  await page.locator('[data-action="command-setup-new"]').click()
  const editor = page.locator('[data-component="command-setup-editor"]')
  await editor.getByRole("button", { name: "Orchestrator agent" }).click()
  await page.getByRole("option", { name: "Antigravity" }).click()
  await editor.getByRole("button", { name: "Orchestrator model" }).click()
  await page.getByRole("option", { name: "Gemini 4 Neon" }).click()
  await editor.getByRole("button", { name: "Worker 1 agent" }).click()
  await page.getByRole("option", { name: "Claude Code" }).click()
  await editor.getByRole("button", { name: "Worker 1 model" }).click()
  await page.getByRole("option", { name: "Sonnet 5.6" }).click()
  await editor.locator('[data-action="command-setup-save"]').click()
  await expect(pill(page)).toContainText("Gemini 4 Neon + Sonnet 5.6")
  expect(seen.setups.setups).toEqual([
    expect.objectContaining({
      lead: { agent: "antigravity", model: "gemini-4-neon" },
      workers: [{ agent: "claude-code", model: "sonnet-5.6" }],
    }),
  ])
  expect(seen.setups.active).toBeTruthy()
})

test("AC-2 a saved setup can be switched off and deleted", async ({ page }) => {
  const seen = await start(page, {
    saved: {
      active: "a",
      setups: [{ id: "a", name: "Fast team", lead: { agent: "antigravity" }, workers: [] } as never],
    },
  })
  await openThread(page)
  await expect(pill(page)).toContainText("Fast team")
  await pill(page).click()
  await page.getByRole("menuitemradio", { name: "Same as Command Centre" }).click()
  await expect(pill(page)).toContainText("Same as Command Centre")
  expect(seen.setups.active).toBeUndefined()
  await pill(page).click()
  await page.getByRole("button", { name: "Edit Fast team" }).click()
  await page.locator('[data-action="command-setup-delete"]').click()
  await expect.poll(() => seen.setups.setups.length).toBe(0)
})

test("AC-1 the Ctrl+J bar changes the conversation's model", async ({ page }) => {
  const seen = await start(page)
  await page.goto("/calendar")
  await page.keyboard.press("Control+j")
  const strip = page.locator("[data-command-strip-card]")
  await strip.locator('[data-action="prompt-model-pill"]').click()
  await page.locator('[data-step="model"]').click()
  await page.locator('[data-component="prompt-model-pill-panel"]').getByText("Sonnet 5.6").click()
  await expect.poll(() => seen.switched).toEqual([{ instanceID: "claude-code", model: { id: "sonnet-5.6" } }])
  await expect(strip.locator('[data-action="prompt-model-pill"]')).toContainText("Sonnet 5.6")
  await expect(strip.locator('[data-action="command-setup-pill"]')).toBeVisible()
})

test("AC-5 agents' notices stay out of the thread", async ({ page }) => {
  await start(page, {
    items: [
      message("msg_1", "user", "Plan the day", 1762000000000),
      message("msg_2", "assistant", "Player first, then the HUD.", 1762000001000, "msg_1"),
      message("msg_3", "user", '[Tenon] Your delegated task "Player" has finished.', 1762000002000),
      message("msg_4", "assistant", "[quiet]", 1762000003000, "msg_3"),
      message("msg_5", "user", '[Tenon] Your delegated task "HUD" has failed.', 1762000004000),
      message("msg_6", "assistant", "The HUD build broke; I restarted it.", 1762000005000, "msg_5"),
    ],
  })
  await openThread(page)
  await expect(page.getByText("The HUD build broke; I restarted it.")).toBeVisible()
  await expect(page.getByText("Player first, then the HUD.")).toBeVisible()
  await expect(page.getByText("Your delegated task")).toHaveCount(0)
  await expect(page.getByText("[quiet]")).toHaveCount(0)
})

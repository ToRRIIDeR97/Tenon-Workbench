import { base64Encode } from "@tenon/core/util/encode"
import { expect, test, type Locator, type Page } from "@playwright/test"
import { mockTenonServer } from "../utils/mock-server"
import { expectSessionTitle } from "../utils/waits"

const directory = "C:/OpenCode/ComposerDockCards"
const projectID = "proj_composer_dock_cards"
const sessionID = "ses_composer_dock_cards"
const title = "Composer dock cards"

const queued = [
  { id: "msg_queued_1", prompt: { text: "Also add a test for the retry backoff." } },
  { id: "msg_queued_2", prompt: { text: "Keep the timeout configurable in settings." } },
]

test.use({ viewport: { width: 1440, height: 900 } })

test("stacks queued and rolled-back dock cards with disclosure and pending rows", async ({ page }) => {
  const steer = Promise.withResolvers<void>()
  let steerRequests = 0

  await mockServer(page)
  await page.route(/\/api\/session\/[^/]+\/queued/, async (route) => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    const headers = { "access-control-allow-origin": "*" }
    if (request.method() === "OPTIONS")
      return route.fulfill({
        status: 204,
        headers: {
          ...headers,
          "access-control-allow-methods": "GET,POST,DELETE,OPTIONS",
          "access-control-allow-headers": "*",
        },
      })
    if (request.method() === "GET" && path === `/api/session/${sessionID}/queued`)
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        headers,
        body: JSON.stringify({ data: queued }),
      })
    if (request.method() === "POST" && path === `/api/session/${sessionID}/queued/msg_queued_1/steer`) {
      steerRequests++
      await steer.promise
      return route.fulfill({ status: 204, headers })
    }
    if (request.method() === "DELETE" && path === `/api/session/${sessionID}/queued/msg_queued_1`)
      return route.fulfill({ status: 204, headers })
    return route.fallback()
  })

  await page.goto(`/${base64Encode(directory)}/session/${sessionID}`)
  await expectSessionTitle(page, title)

  const queuedDock = page.locator('[data-component="session-followup-dock"]')
  const revertDock = page.locator('[data-component="session-revert-dock"]')
  const whereRow = page.locator('[data-slot="prompt-input-header"]')
  await expect(queuedDock).toBeVisible()
  await expect(revertDock).toBeVisible()
  await expect(whereRow).toBeVisible()

  const queuedToggle = queuedDock.locator("button[aria-expanded]")
  const revertToggle = revertDock.locator("button[aria-expanded]")
  await expect(queuedToggle).toHaveAttribute("aria-expanded", "true")
  await expect(revertToggle).toHaveAttribute("aria-expanded", "false")
  await expect(queuedToggle).toContainText("2 queued messages")
  await expect(revertToggle).toContainText("2 rolled back messages")
  const queuedBody = await queuedToggle.getAttribute("aria-controls")
  const revertBody = await revertToggle.getAttribute("aria-controls")
  expect(queuedBody).toBeTruthy()
  expect(revertBody).toBeTruthy()
  await expect(page.locator(`#${queuedBody}`)).toContainText("Also add a test for the retry backoff.")
  await expect(page.locator(`#${queuedBody}`)).toContainText("Keep the timeout configurable in settings.")
  await expect(page.locator(`#${revertBody}`)).toBeEmpty()

  await expect(queuedDock.getByRole("button", { name: "Send now" })).toHaveCount(2)
  await expect(queuedDock.getByRole("button", { name: "Remove" })).toHaveCount(2)
  await expect(revertDock.getByRole("button", { name: "Restore message" })).toHaveCount(0)
  await expect(revertToggle.locator("span.truncate")).toHaveText("Rewrite the timeout helper.")
  await expect(whereRow.locator("svg")).not.toHaveCount(0)

  for (const card of [queuedDock, revertDock]) {
    const style = await card.evaluate((element) => {
      const computed = getComputedStyle(element)
      return {
        radius: computed.borderRadius,
        shadow: computed.boxShadow,
        marginBottom: computed.marginBottom,
        className: element.className,
      }
    })
    expect(style.radius).toBe("24px")
    expect(style.shadow).toContain("inset")
    expect(style.marginBottom).toBe("0px")
    expect(style.className).toContain("bg-v2-background-bg-base")
    expect(style.className).not.toContain("bg-v2-background-bg-layer-01")
  }

  await expectGap(queuedDock, revertDock, 8)
  await expectGap(revertDock, whereRow, 8)
  await expectNoOverlap(revertDock, whereRow)

  await queuedToggle.click()
  await expect(queuedToggle).toHaveAttribute("aria-expanded", "false")
  await expect(queuedDock.getByRole("button", { name: "Send now" })).toHaveCount(0)
  await expect(queuedToggle.locator("span.truncate")).toHaveText("Also add a test for the retry backoff.")
  await expectGap(queuedDock, revertDock, 8)

  await queuedToggle.click()
  await expect(queuedToggle).toHaveAttribute("aria-expanded", "true")
  await expect(queuedDock.getByRole("button", { name: "Send now" })).toHaveCount(2)

  await revertToggle.click()
  await expect(revertToggle).toHaveAttribute("aria-expanded", "true")
  await expect(revertDock.getByRole("button", { name: "Restore message" })).toHaveCount(2)
  await expect(page.locator(`#${revertBody}`)).toContainText("Rewrite the timeout helper.")
  await expect(revertDock.getByText("Keep the retry backoff configurable.")).toBeVisible()
  await expectGap(revertDock, whereRow, 8)
  await expectNoOverlap(revertDock, whereRow)

  const firstRow = queuedDock.locator('[data-queued-id="msg_queued_1"]')
  const secondRow = queuedDock.locator('[data-queued-id="msg_queued_2"]')
  const send = queuedDock.getByRole("button", { name: "Send now" })
  await send.first().click()
  await expect.poll(() => steerRequests).toBe(1)
  await expect(firstRow).toHaveAttribute("data-pending", "true")
  await expect(firstRow.locator('[data-component="loader-v2"]')).toBeVisible()
  await expect(secondRow.locator('[data-component="loader-v2"]')).toHaveCount(0)
  for (const button of await queuedDock.getByRole("button", { name: /Send now|Remove/ }).all())
    await expect(button).toBeDisabled()
  await expect(firstRow.getByRole("button", { name: "Send now" })).toContainText("Send now")

  steer.resolve()
  await expect(queuedDock.locator('[data-pending="true"]')).toHaveCount(0)
  await expect(firstRow.locator('[data-component="loader-v2"]')).toHaveCount(0)
  for (const button of await queuedDock.getByRole("button", { name: /Send now|Remove/ }).all())
    await expect(button).toBeEnabled()
})

async function expectGap(upper: Locator, lower: Locator, gap: number) {
  await expect
    .poll(async () => {
      const a = await upper.boundingBox()
      const b = await lower.boundingBox()
      if (!a || !b) return undefined
      return Math.round(b.y - (a.y + a.height))
    })
    .toBe(gap)
}

async function expectNoOverlap(upper: Locator, lower: Locator) {
  const a = await upper.boundingBox()
  const b = await lower.boundingBox()
  expect(a).toBeTruthy()
  expect(b).toBeTruthy()
  expect(a!.y + a!.height).toBeLessThanOrEqual(b!.y)
}

async function mockServer(page: Page) {
  const message = (id: string, role: "user" | "assistant", text: string, created: number) => ({
    info: {
      id,
      sessionID,
      role,
      time: { created, completed: role === "assistant" ? created + 100 : undefined },
      agent: "build",
      model: { providerID: "opencode", modelID: "claude-opus-4-6" },
    },
    parts: [{ id: `part_${id}`, sessionID, messageID: id, type: "text", text }],
  })
  await mockTenonServer(page, {
    protocol: "v2",
    directory,
    project: {
      id: projectID,
      worktree: directory,
      vcs: "git",
      name: "composer-dock-cards",
      time: { created: 1700000000000, updated: 1700000000000 },
      sandboxes: [],
    },
    provider: {
      all: [
        {
          id: "opencode",
          name: "OpenCode",
          models: {
            "claude-opus-4-6": {
              id: "claude-opus-4-6",
              name: "Claude Opus 4.6",
              limit: { context: 200_000 },
            },
          },
        },
      ],
      connected: ["opencode"],
      default: { providerID: "opencode", modelID: "claude-opus-4-6" },
    },
    sessions: [
      {
        id: sessionID,
        slug: "composer-dock-cards",
        projectID,
        directory,
        title,
        version: "dev",
        time: { created: 1700000000000, updated: 1700000000000 },
        revert: { messageID: "msg_rolled_1" },
      },
    ],
    pageMessages: () => ({
      items: [
        message("msg_seed", "user", "Seed the conversation.", 1700000001000),
        message("msg_seed_reply", "assistant", "Seeded.", 1700000002000),
        message("msg_rolled_1", "user", "Rewrite the timeout helper.", 1700000003000),
        message("msg_rolled_2", "user", "Keep the retry backoff configurable.", 1700000004000),
      ],
    }),
  })
  await page.addInitScript(() => {
    localStorage.setItem("settings.v3", JSON.stringify({ general: {} }))
  })
}

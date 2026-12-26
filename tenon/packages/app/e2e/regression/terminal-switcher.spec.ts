import { base64Encode } from "@tenon/core/util/encode"
import { expect, test, type Page } from "@playwright/test"
import { currentSession, mockTenonServer } from "../utils/mock-server"
import { expectSessionTitle } from "../utils/waits"

const directory = "C:/OpenCode/TerminalSwitcher"
const projectID = "proj_terminal_switcher"
const threadID = "ses_terminal_switcher"
const threadTitle = "Terminal switcher thread"
const shellID = "pty_shell"
const devID = "pty_dev"

test.use({ viewport: { width: 1440, height: 900 } })

test("switches between shells, running and finished agent commands from the header", async ({ page }, testInfo) => {
  await setup(page)
  await page.goto(sessionHref())
  await expectSessionTitle(page, threadTitle)
  await expect(page.locator('[data-component="session-side-rail"]').getByLabel("Running: 1")).toBeVisible()
  await page.keyboard.press("Control+Backquote")

  const panel = page.locator("#terminal-panel")
  const switcher = panel.locator('[data-action="terminal-switcher"]')
  const terminal = panel.locator('[data-component="terminal"]')
  const running = panel.locator('[data-action="terminal-running"]')
  const status = panel.locator('[data-slot="terminal-command-status"]')
  const menu = page.locator('[data-slot="terminal-switcher-menu"]')

  await expect(switcher).toHaveText("bun run dev")
  await panel.getByRole("button", { name: "New terminal" }).click()
  await expect(switcher).toHaveText("Terminal 1")
  await expect(terminal.locator("textarea")).toHaveCount(1)
  await expect.poll(() => terminal.evaluate((element) => element.contains(document.activeElement))).toBe(true)
  await expect(running).toHaveText("1 running")
  const header = (await panel.locator('[data-slot="terminal-header"]').boundingBox())!
  const output = (await terminal.boundingBox())!
  expect(output.y - header.y).toBe(44)
  await page.screenshot({ path: testInfo.outputPath("shell.png") })

  await switcher.click()
  await expect(menu.getByRole("group")).toHaveCount(3)
  const finished = menu.getByRole("menuitem", { name: /bun run watch/ })
  await expect(finished).toContainText("Failed · 9s")
  await page.screenshot({ path: testInfo.outputPath("menu.png") })
  await finished.click()

  await expect(switcher).toHaveText("bun run watch")
  await expect(panel).toContainText("Folder not found")
  await expect(status).toHaveText("Tenon · Failed · 9s")
  await expect(panel.locator('[data-action="terminal-stop"]')).toHaveCount(0)
  await page.screenshot({ path: testInfo.outputPath("command.png") })

  await switcher.click()
  await menu.getByRole("menuitem", { name: "Terminal 1" }).click()
  await running.click()
  await expect(switcher).toHaveText("bun run dev")
  await expect(running).toHaveCount(0)
  await expect(panel.locator('[data-action="terminal-stop"]')).toHaveAccessibleName("Stop")

  await switcher.click()
  await menu.getByRole("menuitem", { name: "Terminal 1" }).click()
  await switcher.click()
  await menu.getByRole("menuitem", { name: "Close Terminal 1" }).click()
  await expect(switcher).toHaveText("bun run dev")

  await page.setViewportSize({ width: 390, height: 844 })
  await expect(panel).toBeVisible()
  expect(
    await panel
      .locator('[data-slot="terminal-header"]')
      .evaluate((element) => element.scrollWidth <= element.clientWidth),
  ).toBe(true)
  await page.screenshot({ path: testInfo.outputPath("phone.png") })
})

async function setup(page: Page) {
  await mockTenonServer(page, {
    protocol: "v2",
    directory,
    project: {
      id: projectID,
      worktree: directory,
      vcs: "git",
      name: "terminal-switcher",
      time: { created: 1700000000000, updated: 1700000000000 },
      sandboxes: [],
    },
    provider: {
      all: [
        {
          id: "opencode",
          name: "OpenCode",
          models: { test: { id: "test", name: "Test", limit: { context: 200_000 } } },
        },
      ],
      connected: ["opencode"],
      default: { providerID: "opencode", modelID: "test" },
    },
    sessions: [session()],
    pageMessages: () => ({ items: messages() }),
  })
  const port = process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"
  const location = { directory, project: { id: projectID, directory } }
  const pty = (id: string) => ({
    id,
    title: id === devID ? "Dev server" : "Terminal 1",
    command: "cmd.exe",
    args: [],
    cwd: directory,
    status: "running",
    pid: 1,
    ...(id === devID ? { sessionID: threadID } : {}),
  })
  const json = (body: unknown) => ({
    status: 200,
    contentType: "application/json",
    headers: { "access-control-allow-origin": "*" },
    body: JSON.stringify(body),
  })
  await page.route(
    (url) => url.pathname === "/api/session" && url.port === port,
    (route) => route.fulfill(json({ data: [currentSession(session())], cursor: {} })),
  )
  await page.route("**/api/pty*", (route) =>
    route.fulfill(json({ location, data: route.request().method() === "POST" ? pty(shellID) : [pty(devID)] })),
  )
  for (const id of [shellID, devID]) {
    await page.route(`**/api/pty/${id}*`, (route) => route.fulfill(json({ location, data: pty(id) })))
    await page.route(`**/api/pty/${id}/connect-token*`, (route) =>
      route.fulfill(json({ location, data: { ticket: "e2e-ticket", expires_in: 60 } })),
    )
  }
  await page.routeWebSocket(new RegExp(`/pty/${shellID}/connect`), (ws) => ws.send("PS C:\\Shop> "))
  await page.routeWebSocket(new RegExp(`/pty/${devID}/connect`), (ws) => ws.send("Local: http://localhost:4444/\r\n"))
  await page.addInitScript(() => localStorage.setItem("settings.v3", JSON.stringify({ general: {} })))
}

function session() {
  return {
    id: threadID,
    slug: threadID,
    projectID,
    directory,
    title: threadTitle,
    version: "dev",
    time: { created: 1700000000000, updated: 1700000000000 },
  }
}

function messages() {
  const userID = "msg_0001_user"
  const assistantID = "msg_0002_assistant"
  const tool = (id: string, name: string, state: object) => ({
    id,
    sessionID: threadID,
    messageID: assistantID,
    type: "tool",
    callID: `call_${id}`,
    tool: name,
    state,
  })
  return [
    {
      info: {
        id: userID,
        sessionID: threadID,
        role: "user",
        time: { created: 1700000000000 },
        agent: "build",
        model: { providerID: "opencode", modelID: "test" },
      },
      parts: [{ id: "prt_0001", sessionID: threadID, messageID: userID, type: "text", text: "Start it" }],
    },
    {
      info: {
        id: assistantID,
        sessionID: threadID,
        role: "assistant",
        time: { created: 1700000001000, completed: 1700000030000 },
        parentID: userID,
        modelID: "test",
        providerID: "opencode",
        mode: "build",
        agent: "build",
        path: { cwd: directory, root: directory },
        cost: 0,
        tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
        finish: "stop",
      },
      parts: [
        tool("prt_0002", "terminal_start", {
          status: "completed",
          input: { command: "bun run dev" },
          output: JSON.stringify({ terminalId: devID }),
          title: "Dev server",
          metadata: { terminalId: devID },
          time: { created: Date.now() - 134_000, completed: Date.now() - 133_000 },
        }),
        tool("prt_0003", "terminal_start", {
          status: "error",
          input: { command: "bun run watch" },
          error: "Folder not found",
          time: { created: 1700000002000, completed: 1700000011000 },
        }),
      ],
    },
  ]
}

function sessionHref() {
  const server = `http://${process.env.PLAYWRIGHT_SERVER_HOST ?? "127.0.0.1"}:${process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"}`
  return `/server/${base64Encode(server)}/session/${threadID}`
}

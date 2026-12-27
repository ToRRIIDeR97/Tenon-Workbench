import { expect, test, type Page } from "@playwright/test"
import { fixture } from "../smoke/session-timeline.fixture"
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
type Fake = {
  level: number
  recording: boolean
  microphone: boolean
  calls: string[]
  said: string[]
  wakeSet: unknown[]
  cards: ({ phase: string } | null)[]
  focused: boolean
  heard?: (value: { quietMs: number; more: boolean }) => void
  partial?: (text: string) => void
}
const fake = <T>(page: Page, read: (value: Fake) => T) =>
  page.evaluate(`(${read.toString()})(window.__fake)`) as Promise<T>

async function start(page: Page, input: { settings?: Record<string, unknown>; focused?: boolean } = {}) {
  const prompts: { sessionID: string; body: unknown }[] = []
  await openApp(page, {
    sessions: [thread, ...(fixture.sessions as never[])],
    onPrompt: (prompt: { sessionID: string; body: unknown }) => prompts.push(prompt),
  } as never)
  await page.route("**/second-brain/vault", (route) =>
    route.fulfill({ json: { root: vaultRoot, workspace: { id: "ws", name: "brain", folder: brain } } }),
  )
  await page.route("**/api/harness?**", (route) =>
    route.fulfill({
      json: {
        location: { directory: commandDirectory, project: { id: "global", directory: commandDirectory } },
        data: [
          {
            id: "claude-code",
            driver: "acp",
            name: "Claude Code",
            status: "available",
            models: [{ id: "opus", name: "Opus 5.6", isDefault: true, reasoningEfforts: [], serviceTiers: [] }],
          },
        ],
      },
    }),
  )
  await page.route("**/src/entry.tsx*", async (route) => {
    const response = await route.fetch()
    const body = (await response.text()).replace('platform: "web",', 'platform: "web", ...window.__platform,')
    await route.fulfill({ response, body })
  })
  await page.addInitScript(
    ({ settings, focused }) => {
      if (settings) localStorage.setItem("settings.v3", JSON.stringify({ commandCentre: settings }))
      const levels = new Set<(rms: number) => void>()
      const partials = new Set<(text: string) => void>()
      const state = {
        level: 0,
        recording: false,
        microphone: false,
        calls: [],
        said: [],
        wakeSet: [],
        cards: [],
        focused,
        partial: (text: string) => partials.forEach((listener) => listener(text)),
      } as unknown as Fake
      setInterval(() => state.recording && levels.forEach((listener) => listener(state.level)), 50)
      const listen =
        <T>(set: Set<T>) =>
        (listener: T) => {
          set.add(listener)
          return () => void set.delete(listener)
        }
      const off = () => () => undefined
      const status = {
        supported: true,
        ready: true,
        downloading: false,
        received: 0,
        total: 17_626_723,
        state: "listening",
        voice: { learnt: false, teaching: false, needed: 5, total: 28_281_165 },
      }
      const statuses = new Set<(value: typeof status) => void>()
      const changeVoice = (voice: Partial<typeof status.voice>) => {
        Object.assign(status.voice, voice)
        statuses.forEach((listener) => listener({ ...status, voice: { ...status.voice } }))
      }
      const answers = [{ learnt: 1 }, { learnt: 1, error: "different" }, { learnt: 2 }, { learnt: 3 }, { learnt: 4 }]
      Object.assign(window, {
        __fake: state,
        __platform: {
          microphone: {
            open: async (onChunk: (samples: Int16Array, rms: number) => void) => {
              state.microphone = true
              const timer = setInterval(() => onChunk(new Int16Array(480), state.level), 30)
              return {
                close: () => {
                  state.microphone = false
                  clearInterval(timer)
                },
              }
            },
          },
          dictation: {
            feed: async () => undefined,
            start: async () => {
              state.calls.push("start")
              state.recording = true
              return {}
            },
            stop: async () => {
              state.calls.push("stop")
              state.recording = false
              return { text: "move the meeting to Friday" }
            },
            cancel: async () => {
              state.calls.push("cancel")
              state.recording = false
            },
            onLevel: listen(levels),
            onPartial: listen(partials),
            onLimit: off,
            onDownloadProgress: off,
            models: async () => ({ models: [{ id: "whisper-small", downloaded: true }], active: "whisper-small" }),
          },
          speech: {
            status: async () => ({ supported: true, ready: true, downloading: false }),
            prepare: async () => ({ supported: true, ready: true, downloading: false }),
            say: async (text: string) => {
              state.said.push(text)
              return { error: "stopped" }
            },
            stop: async () => undefined,
            onStatus: off,
          },
          wake: {
            status: async () => status,
            set: async (options: unknown) => {
              state.wakeSet.push(options)
              return status
            },
            voice: {
              teach: async () => {
                state.calls.push("teach")
                return {}
              },
              phrase: async () => {
                state.calls.push("phrase")
                state.recording = false
                const answer = answers.shift() ?? { learnt: 5 }
                if (answer.learnt === 5) changeVoice({ learnt: true })
                return answer
              },
              stop: async () => undefined,
              forget: async () => changeVoice({ learnt: false }),
            },
            onStatus: listen(statuses),
            onHeard: (listener: Fake["heard"]) => {
              state.heard = (value) => {
                state.recording = true
                listener?.(value)
              }
              return () => undefined
            },
          },
          reach: {
            idle: async () => 0,
            presence: async () => ({
              idleSeconds: 0,
              screen: "clear",
              game: false,
              micBusy: false,
              focused: state.focused,
            }),
            claim: async () => true,
            pending: async () => undefined,
            card: async (card: Fake["cards"][number]) => void state.cards.push(card),
            currentCard: async () => null,
            cardAction: async () => undefined,
            onCard: off,
            onCardAction: off,
            onAnswerKey: off,
          },
        },
      })
    },
    { settings: input.settings, focused: input.focused ?? true },
  )
  return prompts
}

const bar = (page: Page) => page.locator('[data-component="dictation-bar"]')
const commandBar = (page: Page) => page.locator('[data-slot="command-bar-input"]:visible')
const mic = (page: Page) => page.locator('[data-action="prompt-dictate"]:visible')

test.use({ viewport: { width: 1360, height: 860 } })

test("a Command Centre thread's composer has labelled Stop and Send", async ({ page }) => {
  const prompts = await start(page)
  await page.goto(`/command?thread=${thread.id}`)
  await expect(page).toHaveURL(new RegExp(`/session/${thread.id}$`))
  const editor = page.locator('[data-component="prompt-input"]:visible, [contenteditable="true"]:visible').first()

  await mic(page).first().click()
  await expect(bar(page)).toBeVisible()
  await expect(bar(page).getByText("Stop", { exact: true })).toBeVisible()
  await expect(bar(page).getByText("Send", { exact: true })).toBeVisible()
  await fake(page, (value) => value.partial!("move the meeting"))
  await fake(page, (value) => void (value.level = 0.2))
  const tallest = () =>
    bar(page)
      .locator('[data-slot="dictation-meter"] > span')
      .evaluateAll((spans) => Math.max(...spans.map((span) => new DOMMatrix(getComputedStyle(span).transform).d)))
  await expect.poll(tallest).toBeGreaterThan(0.5)
  await page.screenshot({ path: test.info().outputPath("thread-recording.png") })
  await bar(page).getByText("Stop", { exact: true }).click()
  await expect(editor).toContainText("move the meeting to Friday")
  await expect(bar(page)).toHaveCount(0)
  await expect(page.locator('[data-slot="dictation-ghost"]')).toHaveCount(0)
  expect(prompts).toHaveLength(0)

  await mic(page).first().click()
  await page.keyboard.press("Escape")
  await expect(bar(page)).toHaveCount(0)
  expect(await fake(page, (value) => value.calls)).toEqual(["start", "stop", "start", "cancel"])
  expect(prompts).toHaveLength(0)

  await mic(page).first().click()
  await bar(page).getByText("Send", { exact: true }).click()
  await expect.poll(() => prompts.length).toBe(1)
  expect(JSON.stringify(prompts[0]!.body)).toContain("move the meeting to Friday")
})

test("the Ctrl+J bar sends with Enter and keeps the text on Stop", async ({ page }) => {
  const prompts = await start(page)
  await page.goto("/")
  await expect(page.getByRole("textbox").first()).toBeVisible()
  await page.keyboard.press("Control+j")
  await expect(commandBar(page)).toBeVisible()
  const dialog = page.getByRole("dialog").filter({ has: commandBar(page) })
  await dialog.locator('[data-action="prompt-dictate"]').click()
  await expect(bar(page)).toBeVisible()
  await page.screenshot({ path: test.info().outputPath("strip-recording.png") })
  await bar(page).locator('[data-action="dictation-stop"]').click()
  await expect(commandBar(page)).toHaveValue("move the meeting to Friday")
  expect(prompts).toHaveLength(0)
  await commandBar(page).fill("")
  await dialog.locator('[data-action="prompt-dictate"]').click()
  await expect(bar(page)).toBeVisible()
  await page.keyboard.press("Enter")
  await expect.poll(() => prompts.length).toBe(1)
  expect(JSON.stringify(prompts[0]!.body)).toContain("move the meeting to Friday")
})

test("Live switches the conversation between spoken and typed", async ({ page }) => {
  await start(page, { settings: { voice: true } })
  await page.goto(`/command?thread=${thread.id}`)
  const live = page.locator('[data-action="command-live"]:visible')
  await expect(live).toHaveAttribute("aria-checked", "false")
  expect(await fake(page, (value) => value.microphone)).toBe(false)
  await live.click()
  await expect(live).toHaveAttribute("aria-checked", "true")
  await expect.poll(() => fake(page, (value) => value.microphone)).toBe(true)
  await page.screenshot({ path: test.info().outputPath("thread-live.png") })
  await live.click()
  await expect(live).toHaveAttribute("aria-checked", "false")
  await expect.poll(() => fake(page, (value) => value.microphone)).toBe(false)
  const saved = await page.evaluate(() => Object.values(localStorage).find((value) => value.includes('"live":false')))
  expect(saved).toContain('"voice":true')
})

test("Hey Tenon then silence opens the bar and asks what is needed", async ({ page }) => {
  const prompts = await start(page, { settings: { voice: true, wake: true } })
  await page.goto("/")
  await expect(page.getByRole("textbox").first()).toBeVisible()
  await expect.poll(() => fake(page, (value) => value.wakeSet.length)).toBeGreaterThan(0)
  expect(await fake(page, (value) => value.wakeSet.at(-1))).toMatchObject({ on: true })
  await fake(page, (value) => value.heard!({ quietMs: 300, more: false }))
  await expect(commandBar(page)).toBeVisible()
  await expect.poll(() => fake(page, (value) => value.said)).toContain("Yes? What do you need?")
  await expect(page.locator('[data-action="command-live"]:visible')).toHaveAttribute("aria-checked", "true")
  await expect.poll(() => fake(page, (value) => value.microphone)).toBe(true)
  await expect.poll(() => fake(page, (value) => value.wakeSet.at(-1))).toMatchObject({ on: false })
  await page.waitForTimeout(300)
  await page.screenshot({ path: test.info().outputPath("wake-listening.png") })
  await fake(page, (value) => void (value.level = 0.3))
  await page.waitForTimeout(600)
  await fake(page, (value) => void (value.level = 0))
  await expect.poll(() => prompts.length).toBe(1)
  expect(JSON.stringify(prompts[0]!.body)).toContain("(spoken) move the meeting to Friday")
})

test("with Live on, talking shows the words and sends them without a click", async ({ page }) => {
  const prompts = await start(page, { settings: { voice: true, live: true } })
  await page.goto("/")
  await expect(page.getByRole("textbox").first()).toBeVisible()
  await expect.poll(() => fake(page, (value) => value.microphone)).toBe(true)
  await page.waitForTimeout(300)
  const words = page.locator('[data-slot="command-live-words"]')
  await expect(words).toHaveCount(0)
  await fake(page, (value) => void (value.level = 0.3))
  await expect.poll(() => fake(page, (value) => value.calls)).toContain("start")
  await fake(page, (value) => value.partial!("move the"))
  await expect(words).toContainText("move the")
  await fake(page, (value) => value.partial!("move the meeting to"))
  await expect(words).toContainText("move the meeting to")
  await page.screenshot({ path: test.info().outputPath("live-words.png") })
  await page.keyboard.press("Control+j")
  await expect(page.locator('[data-slot="command-bar-voice"]')).toContainText("move the meeting to")
  await page.waitForTimeout(400)
  await page.screenshot({ path: test.info().outputPath("live-words-bar.png") })
  await fake(page, (value) => void (value.level = 0))
  await expect.poll(() => prompts.length).toBe(1)
  expect(JSON.stringify(prompts[0]!.body)).toContain("(spoken) move the meeting to Friday")
  expect(await fake(page, (value) => value.microphone)).toBe(true)
})

test("the manual microphone takes over from Live and hands it back", async ({ page }) => {
  await start(page, { settings: { voice: true, live: true } })
  await page.goto(`/command?thread=${thread.id}`)
  await expect.poll(() => fake(page, (value) => value.microphone)).toBe(true)
  await mic(page).first().click()
  await expect(bar(page)).toBeVisible()
  expect(await fake(page, (value) => value.microphone)).toBe(false)
  await page.keyboard.press("Escape")
  await expect.poll(() => fake(page, (value) => value.microphone)).toBe(true)
})

test("Hey Tenon from another app shows the corner card, and saying nothing clears it", async ({ page }) => {
  await start(page, { settings: { voice: true, wake: true }, focused: false })
  await page.goto("/")
  await expect(page.getByRole("textbox").first()).toBeVisible()
  await expect.poll(() => fake(page, (value) => value.wakeSet.length)).toBeGreaterThan(0)
  await fake(page, (value) => value.heard!({ quietMs: 900, more: false }))
  await expect.poll(() => fake(page, (value) => value.cards.at(-1)?.phase)).toBe("listening")
  await expect(commandBar(page)).toHaveCount(0)
  await expect.poll(() => fake(page, (value) => value.cards.at(-1)), { timeout: 15_000 }).toBeNull()
})

test("Settings turns Hey Tenon on together with Speak to me", async ({ page }) => {
  await start(page)
  await page.goto("/")
  await page.getByRole("button", { name: "Settings", exact: true }).click()
  const dialog = page.locator(".settings-v2-dialog")
  await dialog.getByRole("tab", { name: "Command Centre" }).click()
  const row = dialog.locator('[data-action="command-centre-wake"]')
  await expect(row).toBeVisible()
  await page.screenshot({ path: test.info().outputPath("settings.png") })
  await row.getByRole("switch").click({ force: true })
  await expect.poll(() => fake(page, (value) => value.wakeSet.at(-1))).toMatchObject({ on: true })
  await expect(page.locator('[data-action="command-centre-voice"]').getByRole("switch")).toBeChecked()
})

test("Settings teaches Tenon the user's voice phrase by phrase, and forgets it", async ({ page }) => {
  await start(page)
  await page.goto("/")
  await page.getByRole("button", { name: "Settings", exact: true }).click()
  const dialog = page.locator(".settings-v2-dialog")
  await dialog.getByRole("tab", { name: "Command Centre" }).click()
  const row = dialog.locator('[data-action="command-centre-my-voice"]')
  await expect(dialog.getByText("Only answer to my voice")).toBeVisible()
  await row.getByRole("button", { name: "Teach my voice" }).click()
  await expect(dialog.getByText("Say “Hey Tenon” (1 of 5)")).toBeVisible()
  await page.screenshot({ path: test.info().outputPath("teaching.png") })
  const count = (name: string) =>
    fake(page, (value) => value.calls).then((calls) => calls.filter((call) => call === name).length)
  let spoken = 0
  const say = async () => {
    spoken += 1
    await expect.poll(() => count("start")).toBe(spoken)
    await page.waitForTimeout(150)
    await fake(page, (value) => void (value.level = 0.3))
    await page.waitForTimeout(500)
    await fake(page, (value) => void (value.level = 0))
    await expect.poll(() => count("phrase")).toBe(spoken)
  }
  await say()
  await expect(dialog.getByText("Say “Hey Tenon” (2 of 5)")).toBeVisible()
  await say()
  await expect(dialog.getByText("That sounded like a different voice.", { exact: false })).toBeVisible()
  await say()
  await say()
  await expect(dialog.getByText("what's on my calendar today?” (4 of 5)", { exact: false })).toBeVisible()
  await say()
  await say()
  await expect(dialog.getByText("Tenon knows your voice", { exact: false })).toBeVisible()
  await page.screenshot({ path: test.info().outputPath("learnt.png") })
  await row.getByRole("button", { name: "Forget" }).click()
  await expect(row.getByRole("button", { name: "Teach my voice" })).toBeVisible()
})

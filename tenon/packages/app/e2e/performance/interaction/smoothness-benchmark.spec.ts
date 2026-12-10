import type { Page } from "@playwright/test"
import { mockTenonServer } from "../../utils/mock-server"
import { expectSessionTitle } from "../../utils/waits"
import { benchmark, expect } from "../benchmark"
import { waitForStableTimeline } from "../timeline/session-tab-switch-probe"
import { fixture, pageMessages } from "../timeline/session-timeline-stress.fixture"
import {
  installStressSessionTabs,
  installTimelineSettings,
  mockStressTimeline,
  stressSessionHref,
} from "../timeline/timeline-test-helpers"

type Sample = {
  longTasks: number
  blockingMs: number
  longestTaskMs: number
  frames: number
  maxFrameGapMs: number
  p95FrameGapMs: number
  framesOver50Ms: number
}

const pages = ["Home", "Projects", "Calendar", "Command Centre", "Weekly review", "Usage"]
const cpuThrottle = Number(process.env.SMOOTHNESS_CPU_THROTTLE ?? 4)

async function installRecorder(page: Page) {
  await page.addInitScript(() => {
    const state = { tasks: [] as { start: number; duration: number }[], frames: [] as number[] }
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) state.tasks.push({ start: entry.startTime, duration: entry.duration })
    }).observe({ type: "longtask", buffered: true })
    const frame = (time: number) => {
      state.frames.push(time)
      requestAnimationFrame(frame)
    }
    requestAnimationFrame(frame)
    Object.assign(window, { __smoothness: state })
  })
}

const now = (page: Page) => page.evaluate(() => performance.now())

function measureWindow(page: Page, from: number) {
  return page.evaluate((from): Sample => {
    const state = (
      window as unknown as { __smoothness: { tasks: { start: number; duration: number }[]; frames: number[] } }
    ).__smoothness
    const tasks = state.tasks.filter((task) => task.start + task.duration >= from).map((task) => task.duration)
    const frames = state.frames.filter((time) => time >= from)
    const gaps = frames.slice(1).map((time, index) => time - frames[index]!)
    const sorted = gaps.toSorted((a, b) => a - b)
    return {
      longTasks: tasks.length,
      blockingMs: Math.round(tasks.reduce((sum, value) => sum + Math.max(0, value - 50), 0)),
      longestTaskMs: Math.round(Math.max(0, ...tasks)),
      frames: frames.length,
      maxFrameGapMs: Math.round(Math.max(0, ...gaps)),
      p95FrameGapMs: Math.round(sorted[Math.floor(sorted.length * 0.95)] ?? 0),
      framesOver50Ms: gaps.filter((gap) => gap > 50).length,
    }
  }, from)
}

async function openTarget(page: Page) {
  await installRecorder(page)
  const cdp = await page.context().newCDPSession(page)
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpuThrottle })
  await installTimelineSettings(page)
  await installStressSessionTabs(page)
  await page.goto(stressSessionHref(fixture.targetID))
  await expectSessionTitle(page, fixture.expected.targetTitle)
  await waitForStableTimeline(page, fixture.expected.targetMessageIDs.at(-1)!)
}

async function startProfile(page: Page) {
  const dir = process.env.SMOOTHNESS_PROFILE_DIR
  if (!dir) return async (_name: string) => {}
  const cdp = await page.context().newCDPSession(page)
  await cdp.send("Profiler.enable")
  await cdp.send("Profiler.setSamplingInterval", { interval: 200 })
  await cdp.send("Profiler.start")
  return async (name: string) => {
    const { profile } = await cdp.send("Profiler.stop")
    const { writeFile, mkdir } = await import("node:fs/promises")
    await mkdir(dir, { recursive: true })
    await writeFile(`${dir}/${name}.cpuprofile`, JSON.stringify(profile))
  }
}

const viewport = (page: Page) =>
  page.locator(".scroll-view__viewport").filter({ has: page.locator("[data-timeline-row]") })

async function wheelUntil(page: Page, deltaY: number, done: () => Promise<boolean>) {
  let steps = 0
  while (!(await done())) {
    for (let index = 0; index < 5; index++) await page.mouse.wheel(0, deltaY)
    steps += 5
    if (steps > 2_000) throw new Error("Scrolling did not reach its target")
  }
  return steps
}

benchmark.describe("performance: interaction smoothness", () => {
  benchmark("scrolls a long thread to its first turn and back", async ({ page, report }) => {
    benchmark.setTimeout(120_000)
    const pagesLoaded: string[] = []
    await mockStressTimeline(page, {
      onMessages: (input) => {
        if (input.phase === "end" && input.sessionID === fixture.targetID) pagesLoaded.push(input.before ?? "latest")
      },
    })
    await openTarget(page)
    const scroller = viewport(page)
    const box = (await scroller.boundingBox())!
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    const first = page.locator(`[data-message-id="${fixture.expected.targetMessageIDs[0]}"]`)

    const profile = await startProfile(page)
    const upStart = await now(page)
    const started = Date.now()
    const upSteps = await wheelUntil(
      page,
      -400,
      async () => (await first.count()) > 0 && (await scroller.evaluate((element) => element.scrollTop <= 0)),
    )
    const upMs = Date.now() - started
    const up = await measureWindow(page, upStart)
    await profile("scroll-up")

    const downStart = await now(page)
    const downStarted = Date.now()
    const downSteps = await wheelUntil(page, 400, () =>
      scroller.evaluate((element) => element.scrollTop + element.clientHeight >= element.scrollHeight - 2),
    )
    const downMs = Date.now() - downStarted
    const down = await measureWindow(page, downStart)

    report(
      { upMs, up, downMs, down },
      {
        turns: fixture.expected.targetMessageIDs.length,
        upSteps,
        downSteps,
        pagesLoaded: pagesLoaded.length,
        cpuThrottle,
      },
    )
  })

  benchmark("switches between pages and back to a thread", async ({ page, report }) => {
    benchmark.setTimeout(120_000)
    await mockStressTimeline(page)
    await openTarget(page)
    const nav = page.getByRole("navigation", { name: "Tenon" })
    const thread = page.locator(`[data-sidebar-thread="${fixture.targetID}"] [data-sidebar-thread-open]`)
    const visits: Record<string, { ms: number } & Sample>[] = []
    for (const round of [0, 1]) {
      const visit: Record<string, { ms: number } & Sample> = {}
      for (const name of [...pages, "thread"]) {
        const from = await now(page)
        const started = Date.now()
        if (name === "thread") {
          const profile = round === 1 ? await startProfile(page) : async () => {}
          await thread.click()
          await expectSessionTitle(page, fixture.expected.targetTitle)
          await waitForStableTimeline(page, fixture.expected.targetMessageIDs.at(-1)!)
          await profile("thread-return")
        } else {
          await nav.getByRole("button", { name, exact: true }).click()
          await expect(page.locator("main").getByRole("heading", { name, exact: true, level: 1 })).toBeVisible()
        }
        visit[name] = { ms: Date.now() - started, ...(await measureWindow(page, from)) }
      }
      visits[round] = visit
    }
    const total = (visit: Record<string, { ms: number } & Sample>) => ({
      ms: Object.values(visit).reduce((sum, item) => sum + item.ms, 0),
      blockingMs: Object.values(visit).reduce((sum, item) => sum + item.blockingMs, 0),
      longestTaskMs: Math.max(...Object.values(visit).map((item) => item.longestTaskMs)),
    })
    report({ first: total(visits[0]!), second: total(visits[1]!), visits }, { cpuThrottle })
  })

  benchmark("starts a thread from Home and shows the sent message", async ({ page, report }) => {
    benchmark.setTimeout(120_000)
    const created: string[] = []
    await mockTenonServer(page, {
      sessions: fixture.sessions,
      provider: fixture.provider,
      directory: fixture.directory,
      project: fixture.project,
      pageMessages,
      onSessionCreate: (input) => created.push(input.sessionID),
    })
    await openTarget(page)
    const composer = page.locator('main [data-component="prompt-input-v2"]')
    const editor = composer.locator('[contenteditable="true"]')

    const homeFrom = await now(page)
    const homeStarted = Date.now()
    await page.getByRole("navigation", { name: "Tenon" }).getByRole("button", { name: "Home", exact: true }).click()
    await expect(editor).toBeVisible()
    const homeMs = Date.now() - homeStarted
    const home = await measureWindow(page, homeFrom)

    await editor.click()
    const text = "Plan the release notes for the smoothness pass"
    const typeFrom = await now(page)
    await page.keyboard.type(text)
    await expect(editor).toContainText(text)
    const typing = await measureWindow(page, typeFrom)

    const sendFrom = await now(page)
    const sendStarted = Date.now()
    const profile = await startProfile(page)
    await page.keyboard.press("Enter")
    await expect(page).toHaveURL(/\/session\/[^/]+$/)
    await expect(page.locator('main [data-component="user-message"]').getByText(text, { exact: true })).toBeVisible()
    const sendMs = Date.now() - sendStarted
    const send = await measureWindow(page, sendFrom)
    await profile("send")
    expect(created).toHaveLength(1)

    report({ homeMs, home, typing, sendMs, send }, { cpuThrottle })
  })
})

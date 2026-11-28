import type { Page } from "@playwright/test"
import { mockTenonServer } from "../../utils/mock-server"
import { benchmark, expect } from "../benchmark"
import { fixture } from "../timeline/session-timeline-stress.fixture"

const sessionCount = Number(process.env.COLD_START_SESSIONS ?? 2_000)
const burstCount = Number(process.env.COLD_START_EVENT_BURST ?? 3_000)
const quietMs = 2_000

const sessions = Array.from({ length: sessionCount }, (_, index) => ({
  id: `ses_cold_${String(index).padStart(5, "0")}`,
  slug: `cold-${index}`,
  projectID: fixture.project.id,
  directory: fixture.directory,
  title: `Cold start thread ${index}`,
  version: "dev",
  time: { created: 1700000000000 + index * 1_000, updated: 1700000000000 + index * 1_000 },
}))

const burstOnce = () => {
  const state = { sent: false }
  return () => {
    if (state.sent) return []
    state.sent = true
    return burst()
  }
}

const burst = () =>
  Array.from({ length: burstCount }, (_, index) => {
    const session = sessions[index % sessions.length]!
    return {
      directory: fixture.directory,
      payload: {
        type: "session.updated",
        properties: { info: { ...session, time: { ...session.time, updated: session.time.updated + index + 1 } } },
      },
    }
  })

async function observeLongTasks(page: Page) {
  await page.addInitScript(() => {
    const state = { tasks: [] as { start: number; duration: number }[], lastEnd: 0 }
    Object.assign(window, { __coldStart: state })
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        state.tasks.push({ start: entry.startTime, duration: entry.duration })
        state.lastEnd = Math.max(state.lastEnd, entry.startTime + entry.duration)
      }
    }).observe({ type: "longtask", buffered: true })
  })
}

async function settle(page: Page) {
  await expect(page.locator("#root > *").first()).toBeAttached()
  await page.waitForFunction(
    (quiet) => {
      const state = (window as unknown as { __coldStart: { lastEnd: number } }).__coldStart
      return document.readyState === "complete" && performance.now() - state.lastEnd > quiet
    },
    quietMs,
    { polling: 250, timeout: 60_000 },
  )
  return page.evaluate(() => {
    const state = (window as unknown as { __coldStart: { tasks: { start: number; duration: number }[] } }).__coldStart
    const durations = state.tasks.map((task) => task.duration).sort((a, b) => b - a)
    return {
      longTasks: durations.length,
      longTaskTotalMs: Math.round(durations.reduce((sum, value) => sum + value, 0)),
      longestTaskMs: Math.round(durations[0] ?? 0),
      tasksOver100Ms: durations.filter((value) => value > 100).length,
      blockingMs: Math.round(durations.reduce((sum, value) => sum + Math.max(0, value - 50), 0)),
    }
  })
}

benchmark("cold start with a large thread history", async ({ page, report }) => {
  benchmark.setTimeout(120_000)
  await observeLongTasks(page)
  await mockTenonServer(page, {
    sessions,
    provider: fixture.provider,
    directory: fixture.directory,
    project: fixture.project,
    pageMessages: () => ({ items: [] }),
  })
  await page.goto("/")
  report(await settle(page), { sessions: sessionCount })
})

benchmark("event burst after a long idle", async ({ page, report }) => {
  benchmark.setTimeout(120_000)
  await observeLongTasks(page)
  await mockTenonServer(page, {
    sessions,
    provider: fixture.provider,
    directory: fixture.directory,
    project: fixture.project,
    pageMessages: () => ({ items: [] }),
    events: burstOnce(),
  })
  await page.goto("/")
  report(await settle(page), { sessions: sessionCount, events: burstCount })
})

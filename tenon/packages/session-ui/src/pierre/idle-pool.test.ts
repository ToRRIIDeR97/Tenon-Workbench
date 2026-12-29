import { describe, expect, test } from "bun:test"
import { terminateWhenIdle } from "./idle-pool"

function fakePool() {
  const stats = { totalWorkers: 1, busyWorkers: 0, queuedTasks: 0, activeTasks: 0, themeSubscribers: 1 }
  let listener = (_: typeof stats) => {}
  let terminated = 0
  return {
    stats,
    terminated: () => terminated,
    change: (next: Partial<typeof stats>) => {
      Object.assign(stats, next)
      listener(stats)
    },
    pool: {
      getStats: () => stats,
      subscribeToStatChanges: (callback: (value: typeof stats) => void) => {
        listener = callback
        callback(stats)
        return () => {}
      },
      terminate: () => void terminated++,
    },
  }
}

describe("terminateWhenIdle", () => {
  test("terminates only after the pool stays idle with no mounted diff", async () => {
    const fake = fakePool()
    fake.stats.busyWorkers = 1
    terminateWhenIdle(fake.pool, 20)
    await Bun.sleep(50)
    expect(fake.terminated()).toBe(0)
    fake.change({ busyWorkers: 0 })
    await Bun.sleep(50)
    expect(fake.terminated()).toBe(0)
    fake.change({ themeSubscribers: 0 })
    fake.change({ queuedTasks: 1 })
    await Bun.sleep(50)
    expect(fake.terminated()).toBe(0)
    fake.change({ queuedTasks: 0 })
    await Bun.sleep(50)
    expect(fake.terminated()).toBe(1)
  })

  test("leaves a pool with work that has not been reported yet", async () => {
    const fake = fakePool()
    fake.stats.themeSubscribers = 0
    terminateWhenIdle(fake.pool, 20)
    fake.stats.activeTasks = 1
    await Bun.sleep(50)
    expect(fake.terminated()).toBe(0)
  })
})

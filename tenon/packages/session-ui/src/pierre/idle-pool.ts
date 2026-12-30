export const IDLE_WORKERS_MS = 2 * 60_000

type Stats = {
  readonly totalWorkers: number
  readonly busyWorkers: number
  readonly queuedTasks: number
  readonly activeTasks: number
  readonly themeSubscribers: number
}

type Pool = {
  getStats(): Stats
  subscribeToStatChanges(callback: (stats: Stats) => unknown): () => unknown
  terminate(): void
}

const idle = (stats: Stats) =>
  stats.themeSubscribers === 0 && stats.busyWorkers === 0 && stats.queuedTasks === 0 && stats.activeTasks === 0

export function terminateWhenIdle(pool: Pool, after = IDLE_WORKERS_MS) {
  let timer: ReturnType<typeof setTimeout> | undefined
  return pool.subscribeToStatChanges((stats) => {
    clearTimeout(timer)
    if (!idle(stats) || stats.totalWorkers === 0) return
    timer = setTimeout(() => {
      if (idle(pool.getStats())) pool.terminate()
    }, after)
  })
}

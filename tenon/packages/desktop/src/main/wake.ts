export type WakeState = "off" | "listening" | "paused"

const CHECK_MS = 5_000
const SOON_MS = 250
const RETRY_MS = 60_000

export function createWake(input: {
  start: () => Promise<{ error?: string }>
  stop: () => void
  waiting: () => boolean
  busy: () => boolean
  microphoneTaken: () => Promise<boolean>
  locked: () => boolean
  away: () => boolean
  onState: (state: WakeState, error?: string) => void
  now?: () => number
}) {
  const now = input.now ?? Date.now
  let wanted = false
  let checking: Promise<void> | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  let soon: ReturnType<typeof setTimeout> | undefined
  let state: WakeState = "off"
  let error: string | undefined
  let retryAt = 0

  const report = (next: WakeState, code?: string) => {
    if (next === state && code === error) return
    state = next
    error = code
    input.onState(next, code)
  }

  const look = async () => {
    if (!wanted) return
    const taken = input.locked() || input.away() || (await input.microphoneTaken().catch(() => true))
    if (!wanted) return
    if (taken) {
      input.stop()
      return report("paused")
    }
    if (input.busy()) return
    if (input.waiting()) return report("listening")
    if (now() < retryAt) return
    const result = await input.start().catch(() => ({ error: "wake_failed" }))
    if (!wanted) return input.stop()
    if (result.error) {
      retryAt = now() + RETRY_MS
      return report("paused", result.error)
    }
    if (input.waiting()) report("listening")
  }

  const check = () => {
    checking ??= look().finally(() => (checking = undefined))
    return checking
  }

  return {
    check,
    state: () => ({ state, ...(error ? { error } : {}) }),
    set(on: boolean) {
      if (on) {
        retryAt = 0
        if (!wanted) {
          wanted = true
          timer = setInterval(() => void check(), CHECK_MS)
          timer.unref?.()
        }
        return check()
      }
      wanted = false
      clearInterval(timer)
      clearTimeout(soon)
      input.stop()
      report("off")
      return Promise.resolve()
    },
    ended(code: string) {
      if (!wanted) return
      retryAt = now() + RETRY_MS
      report("paused", code)
    },
    released() {
      if (!wanted) return
      clearTimeout(soon)
      soon = setTimeout(() => void check(), SOON_MS)
      soon.unref?.()
    },
    found() {
      if (!wanted) return
      retryAt = 0
      clearTimeout(soon)
      soon = setTimeout(() => void check(), SOON_MS)
      soon.unref?.()
    },
  }
}

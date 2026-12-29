const disposers = new Set<(directory: string) => Promise<void>>()
const busyChecks = new Set<(directory: string) => Promise<boolean>>()
const holds = new Map<string, number>()

export function registerDisposer(disposer: (directory: string) => Promise<void>) {
  disposers.add(disposer)
  return () => {
    disposers.delete(disposer)
  }
}

export function registerBusyCheck(check: (directory: string) => Promise<boolean>) {
  busyChecks.add(check)
  return () => {
    busyChecks.delete(check)
  }
}

export function holdInstance(directory: string) {
  holds.set(directory, (holds.get(directory) ?? 0) + 1)
  let released = false
  return () => {
    if (released) return
    released = true
    const next = (holds.get(directory) ?? 1) - 1
    if (next > 0) return void holds.set(directory, next)
    holds.delete(directory)
  }
}

export async function instanceBusy(directory: string) {
  if (holds.has(directory)) return true
  const checks = await Promise.all([...busyChecks].map((check) => check(directory).catch(() => true)))
  return checks.includes(true)
}

export async function disposeInstance(directory: string) {
  await Promise.allSettled([...disposers].map((disposer) => disposer(directory)))
}

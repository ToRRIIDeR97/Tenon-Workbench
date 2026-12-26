export type OlderVersionSteps = {
  ask: () => Promise<boolean>
  confirmQuit: () => boolean
  busy: (busy: boolean) => void
  stop: () => Promise<void>
  unpack: () => Promise<number>
  done: () => Promise<void>
  failed: () => Promise<void>
  quit: () => void
  relaunch: () => void
  log: (message: string, data?: object) => void
}

export function createOlderVersionPreparation(steps: OlderVersionSteps) {
  let running = false

  const convert = async () => {
    steps.busy(true)
    try {
      await steps.stop()
      steps.log("threads converted for an older version", { threads: await steps.unpack() })
      return true
    } catch (error) {
      steps.log("thread conversion failed", { error: error instanceof Error ? error.message : String(error) })
      return false
    } finally {
      steps.busy(false)
    }
  }

  return async () => {
    if (running) return
    running = true
    try {
      if (!(await steps.ask()) || !steps.confirmQuit()) return
      if (await convert()) {
        await steps.done()
        steps.quit()
        return
      }
      await steps.failed()
      steps.relaunch()
    } finally {
      running = false
    }
  }
}

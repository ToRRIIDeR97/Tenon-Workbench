export function createIdleStop(input: { idle: () => boolean; stop: () => void; after: number }) {
  let timer: ReturnType<typeof setTimeout> | undefined
  const check = () => {
    if (input.idle()) {
      timer = undefined
      input.stop()
      return
    }
    touch()
  }
  const touch = () => {
    clearTimeout(timer)
    timer = setTimeout(check, input.after)
  }
  return {
    touch,
    cancel: () => {
      clearTimeout(timer)
      timer = undefined
    },
  }
}

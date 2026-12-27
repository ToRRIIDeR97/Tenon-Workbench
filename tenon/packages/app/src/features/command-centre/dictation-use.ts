import { createSignal } from "solid-js"

const [uses, setUses] = createSignal(0)

export const dictationInUse = () => uses() > 0

export function useMicrophone() {
  let held = true
  setUses((count) => count + 1)
  return () => {
    if (!held) return
    held = false
    setUses((count) => count - 1)
  }
}

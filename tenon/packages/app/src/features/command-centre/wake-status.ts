import { createSignal, onCleanup } from "solid-js"
import type { WakePlatform, WakeStatus } from "@/context/platform"

export function createWakeStatus(wake: WakePlatform | undefined) {
  const [status, setStatus] = createSignal<WakeStatus>()
  if (!wake) return status
  onCleanup(wake.onStatus(setStatus))
  void wake.status().then(setStatus, () => undefined)
  return status
}

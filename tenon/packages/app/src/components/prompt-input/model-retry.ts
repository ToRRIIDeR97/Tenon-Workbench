import { createEffect, createSignal, on, onCleanup, type Accessor } from "solid-js"
import { Harness } from "@tenon/schema/harness"

const FIRST_DELAYS_MS = [500, 1_000, 2_000]
export const MODEL_RETRY_MS = 3_000
export const MODEL_RETRIES = 17

export const modelRetryDelay = (tries: number) => FIRST_DELAYS_MS[tries] ?? MODEL_RETRY_MS

export const awaitingModels = (instance: Harness.Instance | undefined) =>
  !!instance &&
  instance.driver !== Harness.OpenCodeDriver &&
  instance.status === "available" &&
  instance.models.length === 0

export function createModelRetry(input: {
  selected: Accessor<string>
  waiting: Accessor<boolean>
  loading: Accessor<boolean>
  refetch: () => void
}) {
  const [tries, setTries] = createSignal(0)
  createEffect(on([input.selected, input.waiting], () => setTries(0), { defer: true }))
  createEffect(() => {
    if (!input.waiting() || input.loading() || tries() >= MODEL_RETRIES) return
    const timer = setTimeout(() => {
      input.refetch()
      setTries((count) => count + 1)
    }, modelRetryDelay(tries()))
    onCleanup(() => clearTimeout(timer))
  })
  return { checking: () => input.waiting() && tries() < MODEL_RETRIES }
}

import { afterEach, beforeEach, expect, jest, test } from "bun:test"
import { createRoot, createSignal } from "solid-js"
import { createModelRetry, MODEL_RETRIES } from "../src/components/prompt-input/model-retry"

beforeEach(() => void jest.useFakeTimers())
afterEach(() => void jest.useRealTimers())

function setup() {
  return createRoot((dispose) => {
    const [selected, setSelected] = createSignal("claude-code")
    const [waiting, setWaiting] = createSignal(true)
    const asked = { count: 0 }
    const retry = createModelRetry({ selected, waiting, loading: () => false, refetch: () => asked.count++ })
    return { retry, setSelected, setWaiting, asked, dispose }
  })
}

test("a harness without models is asked again soon, then less often, then left alone", () => {
  const { retry, asked, dispose } = setup()
  const after = (ms: number) => {
    jest.advanceTimersByTime(ms)
    return asked.count
  }
  expect([after(499), after(1), after(1_000), after(2_000), after(3_000)]).toEqual([0, 1, 2, 3, 4])
  expect(retry.checking()).toBe(true)
  expect(after(60_000)).toBe(MODEL_RETRIES)
  expect(retry.checking()).toBe(false)
  dispose()
})

test("choosing another harness starts over, and arriving models stop the asking", () => {
  const { retry, setSelected, setWaiting, asked, dispose } = setup()
  jest.advanceTimersByTime(60_000)
  setSelected("codex")
  expect(retry.checking()).toBe(true)
  jest.advanceTimersByTime(500)
  expect(asked.count).toBe(MODEL_RETRIES + 1)
  setWaiting(false)
  jest.advanceTimersByTime(60_000)
  expect(asked.count).toBe(MODEL_RETRIES + 1)
  dispose()
})

import { expect, test } from "bun:test"
import { createIdleStop } from "./idle-stop"

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

test("stops once after the last use", async () => {
  const stops: number[] = []
  const idle = createIdleStop({ idle: () => true, stop: () => stops.push(1), after: 40 })
  idle.touch()
  await pause(20)
  idle.touch()
  await pause(25)
  expect(stops).toHaveLength(0)
  await pause(60)
  expect(stops).toHaveLength(1)
})

test("waits while work is still open, and can be cancelled", async () => {
  const state = { busy: true, stops: 0 }
  const idle = createIdleStop({ idle: () => !state.busy, stop: () => state.stops++, after: 10 })
  idle.touch()
  await pause(35)
  expect(state.stops).toBe(0)
  state.busy = false
  await pause(30)
  expect(state.stops).toBe(1)

  idle.touch()
  idle.cancel()
  await pause(30)
  expect(state.stops).toBe(1)
})

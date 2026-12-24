import { expect, test } from "bun:test"
import { createThreadWarmer, warmThread } from "./warm-thread"

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

test("a pointer passing over rows warms only the one it rests on", async () => {
  const warmed: string[] = []
  const warmer = createThreadWarmer(async (id) => warmed.push(id), 10)
  warmer.hover("one")
  warmer.hover("two")
  warmer.hover("three")
  await pause(25)
  expect(warmed).toEqual(["three"])

  warmer.hover("four")
  warmer.cancel()
  await pause(25)
  expect(warmed).toEqual(["three"])
})

test("pressing warms at once and never twice while it is loading", async () => {
  const warmed: string[] = []
  const warmer = createThreadWarmer(async (id) => {
    warmed.push(id)
    await pause(20)
    throw new Error("offline")
  }, 10)
  warmer.start("one")
  warmer.hover("one")
  expect(warmed).toEqual(["one"])
  await pause(15)
  expect(warmed).toEqual(["one"])
  await pause(20)
  warmer.start("one")
  expect(warmed).toEqual(["one", "one"])
})

test("warming loads the thread and prepares only its text", async () => {
  const prepared: string[] = []
  const store = {
    data: { message: {} as Record<string, { id: string }[]>, part: {} as Record<string, any[]> },
    sync: async (id: string) => {
      store.data.message[id] = [{ id: "m1" }, { id: "m2" }]
      store.data.part.m1 = [
        { id: "p1", type: "text", text: "hello" },
        { id: "p2", type: "tool" },
      ]
    },
  }
  await warmThread(store, "one", async (text, key) => void prepared.push(`${key}:${text}`))
  expect(prepared).toEqual(["p1:hello"])
})

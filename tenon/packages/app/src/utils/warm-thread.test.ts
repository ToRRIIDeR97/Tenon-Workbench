import { expect, test } from "bun:test"
import { createThreadWarmer, warmLatestText, warmThread } from "./warm-thread"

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

test("prepares the same trimmed text the timeline draws", async () => {
  const prepared: string[] = []
  const data = {
    message: { one: [{ id: "m1" }] },
    part: { m1: [{ id: "p1", type: "text", text: "\n## Done\n\n" }] as any[] },
  }
  await warmLatestText(data, "one", async (text) => void prepared.push(text))
  expect(prepared).toEqual(["## Done"])
})

test("opening a thread waits for its latest text, but never for long", async () => {
  const prepared: string[] = []
  const ids = Array.from({ length: 20 }, (_, index) => `m${index}`)
  const data = {
    message: { one: ids.map((id) => ({ id })) },
    part: Object.fromEntries(ids.map((id) => [id, [{ id: `p-${id}`, type: "text", text: id }] as any[]])),
  }
  await warmLatestText(data, "one", async (text) => void prepared.push(text))
  expect(prepared).toEqual(ids.slice(-6))

  const started = performance.now()
  await warmLatestText(data, "one", () => new Promise(() => {}), 20)
  expect(performance.now() - started).toBeLessThan(500)
  await warmLatestText(data, "missing", () => new Promise(() => {}))
})

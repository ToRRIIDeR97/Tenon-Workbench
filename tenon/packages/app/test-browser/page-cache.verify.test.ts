import { beforeEach, expect, test } from "bun:test"
import { createRoot, createSignal } from "solid-js"
import { clearPageCache, createCachedResource, PAGE_CACHE_LIMIT } from "@/utils/page-cache"

const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms))

beforeEach(() => clearPageCache())

test("AC-9 a revalidation that lands after the source changed doesn't overwrite the new key", async () => {
  const gates = new Map<string, PromiseWithResolvers<void>>()
  const seeded = createRoot((dispose) => ({
    dispose,
    resource: createCachedResource(
      "usage",
      () => "old",
      async () => "old v1",
    ),
  }))
  await tick()
  seeded.dispose()

  const owned = createRoot((dispose) => {
    const [key, setKey] = createSignal("old")
    return {
      dispose,
      setKey,
      resource: createCachedResource("usage", key, async (value) => {
        const gate = Promise.withResolvers<void>()
        gates.set(value, gate)
        await gate.promise
        return `${value} v2`
      }),
    }
  })
  expect(owned.resource[0]()).toBe("old v1")
  owned.setKey("new")
  await tick()
  gates.get("new")?.resolve()
  await tick()
  expect(owned.resource[0]()).toBe("new v2")
  gates.get("old")?.resolve()
  await tick()
  expect(owned.resource[0]()).toBe("new v2")
  owned.dispose()
})

test("AC-9 a failed revalidation keeps the cached value", async () => {
  const seeded = createRoot((dispose) => ({
    dispose,
    resource: createCachedResource(
      "hub",
      () => "w",
      async () => ["action"],
    ),
  }))
  await tick()
  seeded.dispose()
  const again = createRoot((dispose) => ({
    dispose,
    resource: createCachedResource(
      "hub",
      () => "w",
      async (): Promise<string[]> => {
        throw new Error("offline")
      },
    ),
  }))
  await tick()
  expect(again.resource[0]()).toEqual(["action"])
  again.dispose()
})

test("AC-9 a disabled source fetches nothing", async () => {
  let calls = 0
  const owned = createRoot((dispose) => ({
    dispose,
    resource: createCachedResource(
      "none",
      () => undefined as string | undefined,
      async () => ++calls,
    ),
  }))
  await tick()
  expect(calls).toBe(0)
  expect(owned.resource[0]()).toBeUndefined()
  owned.dispose()
})

test("AC-9 the cache is bounded and drops the least recently used entry", async () => {
  for (let index = 0; index <= PAGE_CACHE_LIMIT; index += 1) {
    const owned = createRoot((dispose) => ({
      dispose,
      resource: createCachedResource(
        "bulk",
        () => index,
        async (value) => value,
      ),
    }))
    await tick(0)
    owned.dispose()
  }
  const first = createRoot((dispose) => ({
    dispose,
    resource: createCachedResource(
      "bulk",
      () => 0,
      () => new Promise<number>(() => {}),
    ),
  }))
  expect(first.resource[0].loading).toBe(true)
  first.dispose()
  const last = createRoot((dispose) => ({
    dispose,
    resource: createCachedResource(
      "bulk",
      () => PAGE_CACHE_LIMIT,
      () => new Promise<number>(() => {}),
    ),
  }))
  expect(last.resource[0]()).toBe(PAGE_CACHE_LIMIT)
  last.dispose()
})

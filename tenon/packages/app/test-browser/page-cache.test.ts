import { beforeEach, describe, expect, test } from "bun:test"
import { createRoot, createSignal } from "solid-js"
import { clearPageCache, createCachedResource, PAGE_CACHE_LIMIT } from "@/utils/page-cache"

const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms))

beforeEach(() => clearPageCache())

describe("AC-9 createCachedResource", () => {
  test("the first load fetches, a remount is ready at once and then shows the fresh value", async () => {
    let calls = 0
    const fetcher = async (id: string) => `${id}:${++calls}`
    const first = createRoot((dispose) => ({ dispose, resource: createCachedResource("page", () => "a", fetcher) }))
    expect(first.resource[0].loading).toBe(true)
    await tick()
    expect(first.resource[0]()).toBe("a:1")
    first.dispose()

    const gate = Promise.withResolvers<void>()
    const slow = async (id: string) => {
      await gate.promise
      return fetcher(id)
    }
    const second = createRoot((dispose) => ({ dispose, resource: createCachedResource("page", () => "a", slow) }))
    expect(second.resource[0].loading).toBe(false)
    expect(second.resource[0]()).toBe("a:1")
    gate.resolve()
    await tick()
    expect(second.resource[0]()).toBe("a:2")
    second.dispose()
  })

  test("mutate writes through to the cache", async () => {
    const one = createRoot((dispose) => ({
      dispose,
      resource: createCachedResource(
        "timeline",
        () => "p1",
        async () => "loaded",
      ),
    }))
    await tick()
    one.resource[1].mutate("edited")
    expect(one.resource[0]()).toBe("edited")
    one.dispose()
    const never = () => new Promise<string>(() => {})
    const two = createRoot((dispose) => ({ dispose, resource: createCachedResource("timeline", () => "p1", never) }))
    expect(two.resource[0]()).toBe("edited")
    two.dispose()
  })

  test("refetch fetches again", async () => {
    let calls = 0
    const owned = createRoot((dispose) => ({
      dispose,
      resource: createCachedResource(
        "routines",
        () => "w",
        async () => ++calls,
      ),
    }))
    await tick()
    expect(owned.resource[0]()).toBe(1)
    await owned.resource[1].refetch()
    await tick()
    expect(owned.resource[0]()).toBe(2)
    owned.dispose()
  })

  test("names and sources keep separate entries", async () => {
    const owned = createRoot((dispose) => {
      const [id, setId] = createSignal("x")
      return {
        dispose,
        setId,
        log: createCachedResource("log", id, async (value) => `log ${value}`),
        timeline: createCachedResource("timeline", id, async (value) => `timeline ${value}`),
      }
    })
    await tick()
    expect(owned.log[0]()).toBe("log x")
    expect(owned.timeline[0]()).toBe("timeline x")
    owned.setId("y")
    await tick()
    expect(owned.log[0]()).toBe("log y")
    owned.dispose()
  })

  test("a revalidation that lands after the source changed doesn't overwrite the new key", async () => {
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

  test("a failed revalidation keeps the cached value", async () => {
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

  test("a disabled source fetches nothing", async () => {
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

  test("the cache is bounded and drops the least recently used entry", async () => {
    for (let index = 0; index <= PAGE_CACHE_LIMIT; index += 1) {
      const owned = createRoot((dispose) => ({
        dispose,
        resource: createCachedResource(
          "bulk",
          () => index,
          async (value) => value,
        ),
      }))
      await Promise.resolve()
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
})

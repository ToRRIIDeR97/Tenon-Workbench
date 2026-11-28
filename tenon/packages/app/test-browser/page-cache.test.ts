import { beforeEach, describe, expect, test } from "bun:test"
import { createRoot, createSignal } from "solid-js"
import { clearPageCache, createCachedResource } from "@/utils/page-cache"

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
})

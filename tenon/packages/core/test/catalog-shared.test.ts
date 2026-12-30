import { describe, expect, test } from "bun:test"
import { Catalog } from "@tenon/core/catalog"
import { ModelV2 } from "@tenon/core/model"
import { ModelsDev } from "@tenon/core/models-dev"
import { sharedCatalog } from "@tenon/core/plugin/models-dev"
import { ProviderV2 } from "@tenon/core/provider"

const provider = ProviderV2.ID.make("acme")
const first = ModelV2.ID.make("first")
const second = ModelV2.ID.make("second")

const data = {
  acme: {
    id: "acme",
    name: "Acme",
    env: [],
    models: Object.fromEntries(
      ["first", "second"].map((id) => [
        id,
        {
          id,
          name: id,
          release_date: "2026-01-01",
          attachment: false,
          reasoning: false,
          temperature: false,
          tool_call: true,
          limit: { context: 1000, output: 100 },
        },
      ]),
    ),
  },
}

describe("shared model catalog", () => {
  test("builds once per data and copies only what a location changes", () => {
    const [entry] = sharedCatalog(data)
    expect(sharedCatalog(data)[0]).toBe(entry!)

    const location = () => {
      const kept: Catalog.ProviderRecord[] = []
      const records = Catalog.baseRecords((draft) => {
        draft.provider.adopt(entry!.record)
        draft.model.update(provider, first, (model) => {
          model.name = "renamed"
        })
        draft.model.remove(provider, second)
        kept.push(draft.provider.get(provider)!)
      })
      expect(records).toHaveLength(1)
      return kept[0]!
    }

    const changed = location()
    expect(changed).not.toBe(entry!.record)
    expect(changed.models.get(first)!.name).toBe("renamed")
    expect(changed.models.has(second)).toBe(false)
    expect(entry!.record.models.get(first)!.name).toBe("first")
    expect(entry!.record.models.has(second)).toBe(true)

    Catalog.baseRecords((draft) => {
      draft.provider.adopt(entry!.record)
      draft.provider.update(provider, (item) => {
        item.name = "Local"
      })
      expect(draft.model.get(provider, first)).toBe(entry!.record.models.get(first)!)
    })
    expect(entry!.record.provider.name).toBe("Acme")
  })
})

describe("compact catalog", () => {
  const model = (id: string, input = 1) => ({
    id,
    name: id,
    release_date: "2026-01-01",
    attachment: false,
    reasoning: false,
    temperature: false,
    tool_call: true,
    cost: { input, output: 2 },
    limit: { context: 1000, output: 100 },
    modalities: { input: ["text" as const], output: ["text" as const] },
    description: "never read",
  })
  const catalog = (input = 1): Record<string, ModelsDev.Provider> =>
    structuredClone({
      acme: { id: "acme", name: "Acme", env: [], models: { a: model("a"), b: model("b", input) } },
      beta: { id: "beta", name: "Beta", env: [], models: { a: model("a") } },
    })

  test("keeps the fields that are read and stores equal values once", () => {
    const { acme, beta } = ModelsDev.compact(catalog())
    const { description: _, ...kept } = model("a")
    expect(acme!.models.a).toEqual(kept)
    expect(acme!.models.a!.cost).toBe(beta!.models.a!.cost!)

    const records = sharedCatalog({ acme: acme!, beta: beta! }).map((entry) => [...entry.record.models.values()][0]!)
    expect(records[0]!.cost).toBe(records[1]!.cost)
    expect(records[0]!.capabilities.input).not.toBe(records[0]!.capabilities.output)
  })

  test("a refresh keeps everything that did not change", () => {
    const before = ModelsDev.compact(catalog())
    expect(ModelsDev.compact(catalog(), before)).toBe(before)

    const after = ModelsDev.compact(catalog(5), before)
    expect(after.beta).toBe(before.beta!)
    expect(after.acme).not.toBe(before.acme!)
    expect(after.acme!.models.a).toBe(before.acme!.models.a!)
    expect(after.acme!.models.b!.cost).toEqual({ input: 5, output: 2 })
    expect(before.acme!.models.b!.cost).toEqual({ input: 1, output: 2 })
    expect(sharedCatalog(after)[1]).toBe(sharedCatalog(before)[1]!)
  })

  test("a refresh follows removed models, removed fields and a new order", () => {
    const before = ModelsDev.compact(catalog())
    const { a, b } = catalog().acme!.models
    const { cost: _, ...free } = a!
    const next = { acme: { ...catalog().acme!, models: { b: b!, a: free } } }
    const after = ModelsDev.compact(next, before)
    expect(Object.keys(after)).toEqual(["acme"])
    expect(Object.keys(after.acme!.models)).toEqual(["b", "a"])
    expect(after.acme!.models.a).not.toHaveProperty("cost")
  })
})

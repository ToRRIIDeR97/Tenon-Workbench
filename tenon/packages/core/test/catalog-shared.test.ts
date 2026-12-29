import { describe, expect, test } from "bun:test"
import { Catalog } from "@tenon/core/catalog"
import { ModelV2 } from "@tenon/core/model"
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

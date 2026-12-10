import { describe, expect, test } from "bun:test"
import { Model } from "../src/model"
import { Provider } from "../src/provider"

describe("empty catalog entries", () => {
  test("an empty model is a valid ModelV2.Info", () => {
    const empty = Model.Info.empty(Provider.ID.make("acme"), Model.ID.make("m1"))
    expect(Model.Info.make(empty)).toEqual(empty)
  })

  test("an empty provider is a valid ProviderV2.Info", () => {
    const empty = Provider.Info.empty(Provider.ID.make("acme"))
    expect(Provider.Info.make(empty)).toEqual(empty)
  })

  test("each call returns fresh nested objects", () => {
    const first = Model.Info.empty(Provider.ID.make("acme"), Model.ID.make("m1"))
    const second = Model.Info.empty(Provider.ID.make("acme"), Model.ID.make("m1"))
    expect(first.request.headers).not.toBe(second.request.headers)
    expect(first.cost).not.toBe(second.cost)
  })
})

import { expect, test } from "bun:test"
import { rendererOrigins } from "./renderer-origins"

test("only the packaged renderer and, unpackaged, the dev server origin may call local content", () => {
  expect(rendererOrigins(true, "http://localhost:5173/")).toEqual(["oc://renderer"])
  expect(rendererOrigins(false, "http://localhost:5173/index.html")).toEqual(["oc://renderer", "http://localhost:5173"])
  expect(rendererOrigins(false, undefined)).toEqual(["oc://renderer"])
})

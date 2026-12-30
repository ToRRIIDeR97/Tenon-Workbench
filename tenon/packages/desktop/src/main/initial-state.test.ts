import { expect, test } from "bun:test"
import { readLanguage } from "./initial-state"

const from = (values: Record<string, unknown>) => (store: string, key: string) => values[`${store}/${key}`]

test("reads the saved language, falling back to the legacy key", () => {
  expect(readLanguage(from({}))).toBeNull()
  expect(readLanguage(from({ "default.dat/language.v1": '{"locale":"de"}' }))).toBe('{"locale":"de"}')
  expect(readLanguage(from({ "tenon.global.dat/language": { locale: "fr" }, "default.dat/language.v1": "old" }))).toBe(
    '{"locale":"fr"}',
  )
})

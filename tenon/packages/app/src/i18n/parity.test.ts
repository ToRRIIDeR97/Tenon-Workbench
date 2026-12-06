import { describe, expect, test } from "bun:test"
import { dict } from "@tenon/ui/i18n/en"

describe("i18n English copy", () => {
  test("changed-file summary keys render complete phrases", () => {
    expect(dict["ui.sessionTurn.diffs.changed.one"].replace("{{count}}", "1")).toBe("1 Changed file")
    expect(dict["ui.sessionTurn.diffs.changed.other"].replace("{{count}}", "2")).toBe("2 Changed files")
    expect("ui.sessionTurn.diffs.changed" in dict).toBe(false)
  })
})

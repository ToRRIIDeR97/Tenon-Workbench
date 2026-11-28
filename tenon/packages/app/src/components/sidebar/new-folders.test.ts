import { expect, test } from "bun:test"
import { folderName, newFolderPrompts } from "./new-folders"

test("AC-15 offers each pending folder once per app session", () => {
  const offered = new Set<string>()
  expect(newFolderPrompts("C:\\Brain", ["projects/Beta", "projects/Gamma"], offered)).toEqual([
    "projects/Beta",
    "projects/Gamma",
  ])
  expect(newFolderPrompts("C:\\Brain", ["projects/Beta", "projects/Gamma"], offered)).toEqual([])
  expect(newFolderPrompts("C:\\Brain", ["projects/Beta", "projects/Delta"], offered)).toEqual(["projects/Delta"])
  expect(newFolderPrompts("/other", ["projects/Beta"], offered)).toEqual(["projects/Beta"])
})

test("AC-15 a folder that stopped being pending can be offered again if it comes back", () => {
  const offered = new Set<string>()
  newFolderPrompts("/w", ["projects/A"], offered)
  newFolderPrompts("/w", [], offered)
  expect(newFolderPrompts("/w", ["projects/A"], offered)).toEqual(["projects/A"])
})

test("folderName shows the last segment on either platform", () => {
  expect(folderName("projects/Gamma")).toBe("Gamma")
  expect(folderName("Projects\\Gamma")).toBe("Gamma")
})

import { describe, expect, test } from "bun:test"
import { isAbsoluteFolder, relocatedLocation } from "./missing-project"

describe("missing-project path helpers", () => {
  test("detects absolute folders on Windows and POSIX", () => {
    expect(isAbsoluteFolder("C:\\Users\\me\\repo")).toBe(true)
    expect(isAbsoluteFolder("\\\\server\\share\\repo")).toBe(true)
    expect(isAbsoluteFolder("/Users/me/repo")).toBe(true)
    expect(isAbsoluteFolder("projects/MainApp")).toBe(false)
    expect(isAbsoluteFolder(undefined)).toBe(false)
  })

  test("relocates relative pending folders inside the workspace", () => {
    expect(relocatedLocation("/Users/me/Brain", "projects/MainApp")).toEqual({
      displayPath: "projects/MainApp",
      path: "projects/MainApp",
      external: false,
    })
    expect(relocatedLocation("C:\\Users\\me\\Brain", "projects\\MainApp\\")).toEqual({
      displayPath: "projects/MainApp",
      path: "projects/MainApp",
      external: false,
    })
  })

  test("relocates absolute paths inside the workspace to relative POSIX paths", () => {
    expect(relocatedLocation("/Users/me/Brain", "/Users/me/Brain/projects/MainApp/")).toEqual({
      displayPath: "projects/MainApp",
      path: "projects/MainApp",
      external: false,
    })
    expect(relocatedLocation("C:\\Users\\me\\Brain", "c:\\users\\me\\brain\\projects\\MainApp\\")).toEqual({
      displayPath: "projects/MainApp",
      path: "projects/MainApp",
      external: false,
    })
  })

  test("relocates absolute paths outside the workspace as external linked folders", () => {
    expect(relocatedLocation("/Users/me/Brain", "/Users/me/OtherRepo/")).toEqual({
      displayPath: "/Users/me/OtherRepo",
      path: "/Users/me/OtherRepo",
      external: true,
    })
    expect(relocatedLocation("C:\\Users\\me\\Brain", "D:\\Repos\\OtherRepo\\")).toEqual({
      displayPath: "D:\\Repos\\OtherRepo",
      path: "D:\\Repos\\OtherRepo",
      external: true,
    })
  })

  test("rejects parent-traversal relative inputs", () => {
    expect(relocatedLocation("/Users/me/Brain", "../elsewhere")).toBeUndefined()
    expect(relocatedLocation("/Users/me/Brain", "   ")).toBeUndefined()
  })
})

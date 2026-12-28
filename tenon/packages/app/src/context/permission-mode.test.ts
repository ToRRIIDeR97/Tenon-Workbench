import { describe, expect, test } from "bun:test"
import {
  acceptKey,
  directoryAcceptKey,
  directoryPermissionMode,
  modeAllows,
  normalizePermissionMode,
  permissionMode,
  permissionModes,
} from "./permission-auto-respond"

describe("permission modes", () => {
  const sessions = [{ id: "ses_child", parentID: "ses_main" }, { id: "ses_main" }]
  const directory = "/dir"
  const directoryKey = directoryAcceptKey(directory)

  test("full auto allows everything inside the folder but asks for outside folders", () => {
    expect(modeAllows("full", { permission: "bash" })).toBe(true)
    expect(modeAllows("full", { permission: "edit" })).toBe(true)
    expect(modeAllows("full", { permission: "external_directory" })).toBe(false)
  })

  test("auto-edit allows only file edits", () => {
    expect(modeAllows("edit", { permission: "edit" })).toBe(true)
    expect(modeAllows("edit", { permission: "bash" })).toBe(false)
    expect(modeAllows("ask", { permission: "edit" })).toBe(false)
  })

  test("a subagent inherits its thread's mode, and the folder mode is the fallback", () => {
    const full = { [acceptKey("ses_main", directory)]: true }
    expect(permissionMode({ full, edit: {} }, sessions, "ses_child", directory)).toBe("full")
    expect(
      permissionMode({ full: {}, edit: { [directoryAcceptKey(directory)]: true } }, sessions, "ses_child", directory),
    ).toBe("edit")
    expect(permissionMode({ full: {}, edit: {} }, sessions, "ses_child", directory)).toBe("ask")
  })

  test("falls back to the default mode when no override exists", () => {
    expect(permissionMode({ full: {}, edit: {} }, sessions, "ses_child", directory, "full")).toBe("full")
    expect(permissionMode({ full: {}, edit: {} }, sessions, "ses_child", directory, "edit")).toBe("edit")
    expect(permissionMode({ full: {}, edit: {} }, sessions, "ses_child", directory, "ask")).toBe("ask")
  })

  test("an explicit ask overrides the default mode", () => {
    expect(
      permissionMode(
        { full: { [acceptKey("ses_main", directory)]: false }, edit: {} },
        sessions,
        "ses_child",
        directory,
        "full",
      ),
    ).toBe("ask")
    expect(
      permissionMode({ full: { [directoryKey]: false }, edit: {} }, sessions, "ses_child", directory, "edit"),
    ).toBe("ask")
    expect(
      permissionMode(
        { full: {}, edit: { [acceptKey("ses_main", directory)]: false } },
        sessions,
        "ses_child",
        directory,
        "full",
      ),
    ).toBe("ask")
  })

  test("folder mode falls back to the default mode", () => {
    expect(directoryPermissionMode({ full: {}, edit: {} }, directory, "full")).toBe("full")
    expect(directoryPermissionMode({ full: {}, edit: {} }, directory, "edit")).toBe("edit")
    expect(directoryPermissionMode({ full: { [directoryKey]: true }, edit: {} }, directory, "ask")).toBe("full")
    expect(directoryPermissionMode({ full: {}, edit: { [directoryKey]: true } }, directory, "ask")).toBe("edit")
    expect(directoryPermissionMode({ full: { [directoryKey]: false }, edit: {} }, directory, "full")).toBe("ask")
  })

  test("normalizes saved permission modes", () => {
    expect(permissionModes).toEqual(["ask", "edit", "full"])
    expect(normalizePermissionMode("full")).toBe("full")
    expect(normalizePermissionMode("edit")).toBe("edit")
    expect(normalizePermissionMode("ask")).toBe("ask")
    expect(normalizePermissionMode("unknown")).toBe("ask")
    expect(normalizePermissionMode(undefined)).toBe("ask")
  })
})

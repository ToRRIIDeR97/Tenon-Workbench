import { describe, expect, test } from "bun:test"
import {
  hasExistingWebState,
  initialAgentVisibility,
  migratePermissions,
  migrateSounds,
  modelProvider,
  newThreadChoice,
  withVisibleModels,
} from "./settings"

describe("agent visibility", () => {
  test("shows the picker for existing profiles and hides it for first-time installs", () => {
    expect(initialAgentVisibility(undefined, true)).toBe(true)
    expect(initialAgentVisibility(undefined, false)).toBe(false)
  })

  test("shows the picker when updating from a recent release", () => {
    expect(initialAgentVisibility(undefined, false, "1.18.8")).toBe(true)
  })

  test("preserves the preference after initialization", () => {
    expect(initialAgentVisibility(true, true, "1.18.8")).toBeUndefined()
    expect(initialAgentVisibility(true, false)).toBeUndefined()
  })
})

describe("web profile classification", () => {
  test("classifies web profiles from existing settings or a recorded version", () => {
    expect(hasExistingWebState("{}", undefined)).toBe(true)
    expect(hasExistingWebState(null, "1.17.19")).toBe(true)
    expect(hasExistingWebState(null, undefined)).toBe(false)
  })
})

describe("harness model visibility", () => {
  test("leaves out hidden models and keeps new ones visible", () => {
    const instance = { id: "codex", models: [{ id: "a" }, { id: "b" }, { id: "new" }] }
    expect(withVisibleModels(instance, ["b"]).models.map((model) => model.id)).toEqual(["a", "new"])
    expect(withVisibleModels(instance, undefined)).toBe(instance)
  })

  test("leaves out every model of a hidden provider, including ones added later", () => {
    const instance = {
      id: "opencode-acp",
      models: [{ id: "anthropic/claude" }, { id: "openrouter/openai/gpt" }, { id: "openrouter/new" }, { id: "plain" }],
    }
    expect(withVisibleModels(instance, [], ["openrouter"]).models.map((model) => model.id)).toEqual([
      "anthropic/claude",
      "plain",
    ])
    expect(modelProvider("openrouter/openai/gpt")).toBe("openrouter")
    expect(modelProvider("plain")).toBeUndefined()
  })
})

describe("newThreadChoice", () => {
  const lastUsed = { harnessID: "opencode-acp", model: { id: "nemotron" } }
  const fixed = { mode: "fixed" as const, harnessID: "codex" }

  test("starts from the last harness used until a default is saved", () => {
    expect(newThreadChoice(undefined)).toBeUndefined()
    expect(newThreadChoice({ lastUsed })).toEqual(lastUsed)
  })

  test("follows the saved default", () => {
    expect(newThreadChoice({ defaults: fixed, lastUsed })).toEqual(fixed)
    expect(newThreadChoice({ defaults: { ...fixed, mode: "last" }, lastUsed })).toEqual(lastUsed)
    const last = { ...fixed, mode: "last" as const }
    expect(newThreadChoice({ defaults: last })).toEqual(last)
  })

  test("prefers the choice made on a new thread during this run over the saved default", () => {
    const thisRun = { harnessID: "claude-code", model: { id: "opus-5.5", reasoningEffort: "medium" } }
    expect(newThreadChoice({ defaults: fixed, lastUsed }, thisRun)).toEqual(thisRun)
    expect(newThreadChoice(undefined, thisRun)).toEqual(thisRun)
    expect(newThreadChoice({ defaults: fixed, lastUsed }, undefined)).toEqual(fixed)
  })
})

describe("sound defaults", () => {
  const earlier = {
    agentEnabled: false,
    agent: "tenon-done",
    permissionsEnabled: true,
    permissions: "alert-02",
    errorsEnabled: true,
    errors: "tenon-error",
  }

  test("a profile from before the Soft set moves its untouched sounds to Soft and keeps its own picks", () => {
    expect(migrateSounds({ general: {}, sounds: earlier })).toEqual({
      general: {},
      sounds: { ...earlier, agent: "tenon-soft-done", errors: "tenon-soft-error", defaults: 2 },
    })
  })

  test("runs once: a profile already moved keeps the earlier sound when picked again", () => {
    const moved = { sounds: { ...earlier, defaults: 2 } }
    expect(migrateSounds(moved)).toBe(moved)
    expect(migrateSounds({ general: {} })).toEqual({ general: {} })
    expect(migrateSounds(null)).toBe(null)
  })
})

describe("permission settings migration", () => {
  test("moves the earlier auto-approve flag to a permission mode", () => {
    expect(migratePermissions({ permissions: { autoApprove: true } })).toEqual({ permissions: { mode: "full" } })
    expect(migratePermissions({ permissions: { autoApprove: false } })).toEqual({ permissions: { mode: "ask" } })
  })

  test("keeps a saved mode and drops the earlier flag", () => {
    expect(migratePermissions({ permissions: { autoApprove: true, mode: "edit" } })).toEqual({
      permissions: { mode: "edit" },
    })
    expect(migratePermissions({ permissions: { mode: "full" } })).toEqual({ permissions: { mode: "full" } })
    expect(migratePermissions({ permissions: { mode: "unknown" } })).toEqual({ permissions: { mode: "ask" } })
  })

  test("leaves profiles without permissions untouched", () => {
    const profile = { general: {} }
    expect(migratePermissions(profile)).toBe(profile)
    expect(migratePermissions(null)).toBe(null)
    expect(migratePermissions({ permissions: "allow" })).toEqual({ permissions: "allow" })
  })
})

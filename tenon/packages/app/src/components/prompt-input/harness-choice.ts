import { Harness } from "@tenon/schema/harness"
import { matchesModelSearch, normalizeModelSearch } from "@/components/dialog-select-model-search"
import type { PromptInputHarnessController } from "./harness-controls"

export const searchableModelCount = 8

/**
 * The harness a new thread should use when the user has no saved preference
 * (PR B4): CodeTonomy — shown as `Default agent (CodeTonomy)` — whenever it is
 * available, then the legacy built-in loop (`Harness.OpenCode`, shown as
 * `Default agent (Legacy)`) when the CodeTonomy binary isn't installed/staged
 * yet, then any other available harness. Availability comes from the server
 * probe, so dev/test flows without a `Codetonomy` binary keep working.
 */
export function preferredDefaultHarness<T extends { readonly id: Harness.InstanceID; readonly status: string }>(
  instances: ReadonlyArray<T>,
): T | undefined {
  return (
    instances.find((instance) => instance.id === Harness.CodeTonomy && instance.status === "available") ??
    instances.find((instance) => instance.id === Harness.OpenCode && instance.status === "available") ??
    instances.find((instance) => instance.status === "available")
  )
}

export function preferredDefaultHarnessID(
  instances: ReadonlyArray<{ readonly id: Harness.InstanceID; readonly status: string }>,
): Harness.InstanceID | undefined {
  return preferredDefaultHarness(instances)?.id
}

export function filterHarnessModels<T extends { id: string; name?: string }>(models: ReadonlyArray<T>, query: string) {
  const words = normalizeModelSearch(query).split(" ").filter(Boolean)
  return models.filter((model) => words.every((word) => matchesModelSearch(word, [model.name ?? "", model.id])))
}

export function rememberingHarness(
  controller: PromptInputHarnessController,
  remember: (choice: { harnessID: string; model?: Harness.ModelSelection }) => void,
): PromptInputHarnessController {
  return {
    ...controller,
    select: (instanceID) => {
      controller.select(instanceID)
      remember({ harnessID: instanceID, model: controller.model.current() })
    },
    model: {
      current: controller.model.current,
      set: (model) => {
        controller.model.set(model)
        remember({ harnessID: controller.current(), model })
      },
    },
  }
}

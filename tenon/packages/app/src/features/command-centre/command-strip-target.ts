import { Harness } from "@tenon/schema/harness"
import type { CommandChoice } from "./command-centre"

type ModelChoice = { providerID: string; modelID: string; variant?: string | null }

export function stripTarget(
  chosen: string | null | undefined,
  threads: ReadonlyArray<{ id: string }>,
  newest: string | undefined,
): string | null {
  if (chosen === null) return null
  if (chosen && threads.some((thread) => thread.id === chosen)) return chosen
  return newest ?? null
}

export function promptRoute(input: {
  choice?: CommandChoice
  defaults: { harnessID: Harness.InstanceID; model?: ModelChoice }
  thread?: { harnessID: Harness.InstanceID }
}): { harnessID: Harness.InstanceID; harness: boolean; model?: ModelChoice } {
  const harnessID = input.thread?.harnessID ?? input.choice?.harnessID ?? input.defaults.harnessID
  if (harnessID !== Harness.OpenCode) return { harnessID, harness: true }
  const pillBuiltIn = input.choice?.harnessID === Harness.OpenCode
  const model = input.choice && (pillBuiltIn || !input.thread) ? input.choice.model : input.defaults.model
  return model ? { harnessID, harness: false, model } : { harnessID, harness: false }
}

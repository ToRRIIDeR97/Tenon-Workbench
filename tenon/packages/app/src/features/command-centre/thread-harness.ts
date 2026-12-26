import { Harness } from "@tenon/schema/harness"
import { createSignal } from "solid-js"
import { createHarnessSwitchQueue } from "@/components/prompt-input/harness-switch"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"
import { useServerSDK } from "@/context/server-sdk"
import { useServerSync } from "@/context/server-sync"
import { useSettings } from "@/context/settings"
import { switchHarnessForServer } from "@/utils/server"
import { formatServerError } from "@/utils/server-errors"
import type { HarnessSession } from "@/utils/session"
import { showToast } from "@/utils/toast"
import type { CommandThread } from "./command-centre"

export const rememberBuiltInModel = (
  settings: Parameters<typeof rememberCommandHarness>[0],
  model: { providerID: string; modelID: string },
) =>
  rememberCommandHarness(settings, Harness.OpenCode, {
    id: `${model.providerID}/${model.modelID}`,
  } as Harness.ModelSelection)

type HarnessPick = { sessionID: string; instanceID: Harness.InstanceID; model?: Harness.ModelSelection }

export function rememberCommandHarness(
  settings: { commandCentre: ReturnType<typeof useSettings>["commandCentre"] },
  instanceID: Harness.InstanceID,
  model: Harness.ModelSelection | undefined,
) {
  settings.commandCentre.set({
    harnessID: instanceID,
    modelID: model?.id,
    reasoningEffort: model?.reasoningEffort,
  })
}

export function createThreadHarness(input: { thread: () => CommandThread | undefined; working: () => boolean }) {
  const language = useLanguage()
  const platform = usePlatform()
  const serverSDK = useServerSDK()
  const serverSync = useServerSync()
  const settings = useSettings()
  const [pending, setPending] = createSignal<HarnessPick>()
  const queue = createHarnessSwitchQueue<HarnessPick>({
    onPending: setPending,
    onError: (error) =>
      showToast({
        variant: "error",
        title: language.t("common.requestFailed"),
        description: formatServerError(error, language.t),
      }),
    send: async (choice) => {
      await switchHarnessForServer({ server: serverSDK().server.http, fetch: platform.fetch }, choice.sessionID, {
        instanceID: choice.instanceID,
        model: choice.model,
      })
      const current = serverSync().session.get(choice.sessionID) as HarnessSession | undefined
      if (!current) return
      serverSync().session.remember({
        ...current,
        harnessInstanceID: choice.instanceID,
        harnessModel: choice.model,
        harnessRevision:
          (current.harnessRevision ?? 0) +
          ((current.harnessInstanceID ?? Harness.OpenCode) === choice.instanceID ? 0 : 1),
      } as HarnessSession)
    },
  })
  return {
    settled: queue.settled,
    bound: () => {
      const thread = input.thread()
      if (!thread) return undefined
      const waiting = pending()?.sessionID === thread.id ? pending() : undefined
      return {
        instanceID: waiting?.instanceID ?? thread.session.harnessInstanceID ?? Harness.OpenCode,
        model: waiting ? waiting.model : thread.session.harnessModel,
        locked: input.working(),
        set: (instanceID: Harness.InstanceID, model?: Harness.ModelSelection) => {
          queue.switch({ sessionID: thread.id, instanceID, model })
          rememberCommandHarness(settings, instanceID, model)
        },
      }
    },
  }
}

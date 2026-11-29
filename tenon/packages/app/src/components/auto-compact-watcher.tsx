import { onCleanup } from "solid-js"
import {
  claimAutoCompact,
  createAutoCompactTracker,
  effectiveAutoCompactLimit,
  releaseAutoCompact,
} from "@/context/auto-compact"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"
import { useServerSDK } from "@/context/server-sdk"
import { useSettings } from "@/context/settings"
import { compactHarnessForServer } from "@/utils/server"
import { showToast } from "@/utils/toast"

export function AutoCompactWatcher() {
  const language = useLanguage()
  const platform = usePlatform()
  const serverSDK = useServerSDK()
  const settings = useSettings()
  const owner = crypto.randomUUID()
  const storage = () => (typeof localStorage === "undefined" ? undefined : localStorage)
  const tracker = createAutoCompactTracker({
    claim: (sessionID) => claimAutoCompact(storage(), owner, sessionID, Date.now()),
    release: (sessionID) => releaseAutoCompact(storage(), owner, sessionID),
    limitFor: (harness, model) => effectiveAutoCompactLimit(settings.harnesses.autoCompact(harness), model)?.limit,
    compact: (sessionID) =>
      compactHarnessForServer({ server: serverSDK().server.http, fetch: platform.fetch }, sessionID),
    onError: (_sessionID, error) =>
      showToast({
        variant: "error",
        title: language.t("harness.settings.autoCompact.failed"),
        description: error instanceof Error ? error.message : language.t("common.requestFailed"),
      }),
  })
  const unsubscribe = serverSDK().event.listen((event) => tracker.observe(event.details))
  onCleanup(() => {
    unsubscribe()
    tracker.dispose()
  })
  return null
}

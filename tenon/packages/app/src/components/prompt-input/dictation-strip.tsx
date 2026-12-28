import { ButtonV2 } from "@tenon/ui/v2/button-v2"
import { Icon } from "@tenon/ui/v2/icon"
import { Show, createSignal, onCleanup } from "solid-js"
import { useSettingsDialog } from "@/components/settings-dialog"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"

type StripMode = "lost" | "back" | "wedged"

export function DictationStrip() {
  const platform = usePlatform()
  const language = useLanguage()
  const openSettings = useSettingsDialog("dictation")
  const [mode, setMode] = createSignal<StripMode | undefined>()
  const [name, setName] = createSignal<string | undefined>()
  let resetting = false

  const offDevice = platform.dictation?.onDevice?.((change) => {
    if (change.state === "lost") {
      setName(change.name)
      setMode("lost")
      return
    }
    setName(change.name)
    setMode("back")
  })
  const offError = platform.dictation?.onError?.((error) => {
    if (error.code === "already_recording" || error.code === "microphone_failed") setMode("wedged")
  })
  const offLevel = platform.dictation?.onLevel(() => {
    if (mode() === "wedged" && !resetting) setMode(undefined)
  })
  onCleanup(() => {
    offDevice?.()
    offError?.()
    offLevel?.()
  })

  const reset = async () => {
    resetting = true
    await platform.dictation?.reset?.().catch(() => undefined)
    resetting = false
    setMode(undefined)
  }

  const backText = () => {
    const device = name()
    return device ? language.t("dictation.strip.back", { device }) : language.t("dictation.strip.backNoName")
  }

  return (
    <Show when={platform.dictation && mode()}>
      <div
        data-component="dictation-strip"
        data-state={mode()}
        role={mode() === "back" ? "status" : "alert"}
        class="mb-2 flex min-h-10 w-full items-center gap-2 rounded-[12px] bg-v2-background-bg-raised px-3 py-2 shadow-[0_0_0_1px_var(--v2-border-border-base)]"
      >
        <Show
          when={mode() !== "back"}
          fallback={<Icon name="mic" size="small" class="shrink-0 text-v2-icon-icon-muted" />}
        >
          <Icon name="warning" size="small" class="shrink-0 text-v2-state-fg-warning" />
        </Show>
        <span class="type-meta min-w-0 flex-1 text-v2-text-text-base">
          <Show when={mode() === "lost"}>{language.t("dictation.strip.lost")}</Show>
          <Show when={mode() === "back"}>{backText()}</Show>
          <Show when={mode() === "wedged"}>{language.t("dictation.strip.wedged")}</Show>
        </span>
        <Show when={mode() === "lost"}>
          <button
            type="button"
            data-action="dictation-strip-settings"
            class="type-meta shrink-0 rounded-full px-2 py-1 text-v2-text-text-accent transition-colors duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover motion-reduce:transition-none focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-v2-border-border-focus"
            onClick={() => openSettings()}
          >
            {language.t("dictation.strip.openSettings")}
          </button>
        </Show>
        <Show when={mode() === "back"}>
          <button
            type="button"
            data-action="dictation-strip-dismiss"
            class="type-meta shrink-0 rounded-full px-2 py-1 text-v2-text-text-muted transition-colors duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover motion-reduce:transition-none focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-v2-border-border-focus"
            onClick={() => setMode(undefined)}
          >
            {language.t("common.dismiss")}
          </button>
        </Show>
        <Show when={mode() === "wedged"}>
          <ButtonV2 size="small" variant="contrast" data-action="dictation-strip-reset" onClick={() => void reset()}>
            {language.t("dictation.strip.reset")}
          </ButtonV2>
        </Show>
      </div>
    </Show>
  )
}

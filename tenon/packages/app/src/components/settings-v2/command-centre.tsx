import { ButtonV2 } from "@tenon/ui/v2/button-v2"
import { SelectV2 } from "@tenon/ui/v2/select-v2"
import { Switch } from "@tenon/ui/v2/switch-v2"
import { Harness } from "@tenon/schema/harness"
import { createMemo, createResource, createSignal, onCleanup, Show } from "solid-js"
import { useLanguage } from "@/context/language"
import { useLayout } from "@/context/layout"
import { usePlatform, type SpeechStatus } from "@/context/platform"
import { useServerSDK } from "@/context/server-sdk"
import { useServerSync } from "@/context/server-sync"
import { canListen } from "@/features/command-centre/voice"
import { createWakeStatus } from "@/features/command-centre/wake-status"
import { memoryDays, useSettings } from "@/context/settings"
import { listHarnessesForServer } from "@/utils/server"
import { SettingsListV2 } from "./parts/list"
import { SettingsRowV2 } from "./parts/row"
import "./settings-v2.css"

export function SettingsCommandCentreV2() {
  const language = useLanguage()
  const layout = useLayout()
  const platform = usePlatform()
  const serverSDK = useServerSDK()
  const serverSync = useServerSync()
  const settings = useSettings()
  const current = () => settings.commandCentre.current()
  const [saved] = createSignal(current().memoryDays)
  const [draft, setDraft] = createSignal(String(current().memoryDays))
  const directory = () =>
    layout.home.workspace() || layout.projects.list()[0]?.worktree || serverSync().data.path.home || undefined
  const [instances] = createResource(directory, (dir) =>
    listHarnessesForServer({ server: serverSDK().server.http, fetch: platform.fetch }, dir).catch(() => []),
  )
  const harnessID = () => {
    const stored = current().harnessID
    return !stored || stored === Harness.OpenCode ? Harness.CodeTonomy : stored
  }
  const harnessOptions = createMemo(() => [
    {
      value: Harness.CodeTonomy as string,
      label:
        (instances.latest ?? []).find((instance) => instance.id === Harness.CodeTonomy)?.name ??
        Harness.DefaultAgentName,
    },
    ...(instances.latest ?? [])
      .filter((instance) => instance.id !== Harness.OpenCode && instance.id !== Harness.CodeTonomy)
      .map((instance) => ({ value: instance.id, label: instance.name })),
  ])
  const modelOptions = createMemo(() => [
    { value: "", label: language.t("harness.settings.defaults.modelDefault") },
    ...((instances.latest ?? []).find((instance) => instance.id === harnessID())?.models ?? []).map((model) => ({
      value: model.id,
      label: model.name,
    })),
  ])
  const lowered = () => {
    const value = Number(draft())
    return Number.isFinite(value) && draft().trim() !== "" && value < saved()
  }

  return (
    <>
      <div class="settings-v2-tab-header">
        <h2 class="settings-v2-tab-title">{language.t("secondBrain.commandCentre.settings.title")}</h2>
      </div>
      <div class="settings-v2-tab-body" data-component="command-centre-settings">
        <div class="settings-v2-section">
          <SettingsListV2>
            <SettingsRowV2
              title={language.t("secondBrain.commandCentre.settings.harness")}
              description={language.t("secondBrain.commandCentre.settings.harness.description")}
            >
              <SelectV2
                appearance="inline"
                data-action="command-centre-harness"
                options={harnessOptions()}
                current={harnessOptions().find((option) => option.value === harnessID()) ?? harnessOptions()[0]}
                placement="bottom-end"
                gutter={6}
                value={(option) => option.value}
                label={(option) => option.label}
                onSelect={(option) =>
                  option &&
                  settings.commandCentre.set({
                    harnessID: option.value,
                    modelID: undefined,
                    reasoningEffort: undefined,
                  })
                }
              />
            </SettingsRowV2>
            <Show when={modelOptions().length > 1}>
              <SettingsRowV2
                title={language.t("secondBrain.commandCentre.settings.model")}
                description={language.t("secondBrain.commandCentre.settings.model.description")}
              >
                <SelectV2
                  appearance="inline"
                  data-action="command-centre-model"
                  options={modelOptions()}
                  current={
                    modelOptions().find((option) => option.value === (current().modelID ?? "")) ?? modelOptions()[0]
                  }
                  placement="bottom-end"
                  gutter={6}
                  value={(option) => option.value}
                  label={(option) => option.label}
                  onSelect={(option) =>
                    option &&
                    settings.commandCentre.set({ modelID: option.value || undefined, reasoningEffort: undefined })
                  }
                />
              </SettingsRowV2>
            </Show>
            <VoiceRow />
            <WakeRow />
            <SettingsRowV2
              title={language.t("secondBrain.commandCentre.settings.memoryDays")}
              description={language.t("secondBrain.commandCentre.settings.memoryDays.description")}
            >
              <input
                type="number"
                min="1"
                max="365"
                step="1"
                class="h-8 w-20 rounded-full bg-v2-background-bg-layer-01 px-3 text-right text-[13px] font-[450] leading-5 text-v2-text-text-base shadow-[inset_0_0_0_1px_var(--v2-border-border-base)] outline-none transition-shadow duration-short ease-standard hover:shadow-[inset_0_0_0_1px_var(--v2-border-border-strong)] focus:shadow-[inset_0_0_0_2px_var(--v2-border-border-focus)]"
                aria-label={language.t("secondBrain.commandCentre.settings.memoryDays")}
                value={draft()}
                onInput={(event) => setDraft(event.currentTarget.value)}
                onChange={(event) => {
                  if (event.currentTarget.value.trim() === "") return setDraft(String(current().memoryDays))
                  const days = memoryDays(event.currentTarget.value)
                  settings.commandCentre.set({ memoryDays: days })
                  setDraft(String(days))
                }}
                onBlur={() => setDraft(String(current().memoryDays))}
              />
            </SettingsRowV2>
          </SettingsListV2>
          <Show when={lowered()}>
            <p role="status" class="type-meta text-v2-text-text-critical">
              {language.t("secondBrain.commandCentre.settings.memoryDays.warning")}
            </p>
          </Show>
        </div>
      </div>
    </>
  )
}

function WakeRow() {
  const language = useLanguage()
  const platform = usePlatform()
  const settings = useSettings()
  const status = createWakeStatus(platform.wake)
  const [microphone] = createResource(() => canListen(platform.dictation))
  const blocked = () => !status()?.supported || microphone.latest === false
  const on = () =>
    !blocked() && settings.commandCentre.current().voice === true && settings.commandCentre.current().wake === true
  const text = (key: string, params?: Record<string, string | number>) =>
    language.t(`secondBrain.commandCentre.settings.wake.${key}` as Parameters<typeof language.t>[0], params as never)
  const description = () => {
    const current = status()
    if (!current?.supported)
      return text("platform", { shortcut: platform.os === "macos" ? "⌘⌥Space" : "Ctrl+Alt+Space" })
    if (microphone.latest === false) return text("noModel")
    if (current.downloading) return text("progress", { percent: Math.floor((current.received / current.total) * 100) })
    if (!on())
      return current.ready ? text("description") : text("size", { size: Math.round(current.total / 1_000_000) })
    if (current.error === "permission_denied") return language.t("dictation.permission.windows")
    if (current.error && !current.ready) return text("downloadFailed")
    if (current.error) return text("failed")
    return current.state === "paused" ? text("paused") : text("listening")
  }
  return (
    <SettingsRowV2 title={language.t("secondBrain.commandCentre.settings.wake")} description={description()}>
      <div data-action="command-centre-wake">
        <Switch
          checked={on()}
          disabled={blocked()}
          onChange={(wake) => settings.commandCentre.set(wake ? { wake, voice: true } : { wake })}
          hideLabel
        >
          {language.t("secondBrain.commandCentre.settings.wake")}
        </Switch>
      </div>
    </SettingsRowV2>
  )
}

function VoiceRow() {
  const language = useLanguage()
  const platform = usePlatform()
  const settings = useSettings()
  const [status, setStatus] = createSignal<SpeechStatus>()
  const [microphone] = createResource(() => canListen(platform.dictation))
  const on = () => settings.commandCentre.current().voice === true
  void platform.speech?.status().then(setStatus, () => undefined)
  onCleanup(platform.speech?.onStatus(setStatus) ?? (() => undefined))
  const description = () => {
    const current = status()
    if (!platform.speech) return language.t("secondBrain.commandCentre.settings.voice.platform")
    if (current?.reason === "macos_version") return language.t("secondBrain.commandCentre.settings.voice.macos")
    if (current?.reason) return language.t("secondBrain.commandCentre.settings.voice.platform")
    if (current?.downloading)
      return language.t("secondBrain.commandCentre.settings.voice.progress", {
        percent: Math.floor((current.received / current.total) * 100),
      })
    if (current?.error && on()) return language.t("secondBrain.commandCentre.settings.voice.failed")
    if (current && !current.ready)
      return language.t("secondBrain.commandCentre.settings.voice.size", {
        size: Math.round(current.total / 1_000_000),
      })
    if (microphone.latest === false) return language.t("secondBrain.commandCentre.settings.voice.noMicrophone")
    return language.t("secondBrain.commandCentre.settings.voice.description")
  }
  return (
    <SettingsRowV2 title={language.t("secondBrain.commandCentre.settings.voice")} description={description()}>
      <div class="flex items-center gap-2" data-action="command-centre-voice">
        <Show when={on() && status()?.error && !status()?.downloading}>
          <ButtonV2 size="small" variant="ghost-muted" onClick={() => void platform.speech?.prepare()}>
            {language.t("secondBrain.commandCentre.settings.voice.retry")}
          </ButtonV2>
        </Show>
        <Switch checked={on()} onChange={(voice) => settings.commandCentre.set({ voice })} hideLabel>
          {language.t("secondBrain.commandCentre.settings.voice")}
        </Switch>
      </div>
    </SettingsRowV2>
  )
}

import { SelectV2 } from "@tenon/ui/v2/select-v2"
import { Harness } from "@tenon/schema/harness"
import { createMemo, createResource, createSignal, Show } from "solid-js"
import { useLanguage } from "@/context/language"
import { useLayout } from "@/context/layout"
import { usePlatform } from "@/context/platform"
import { useServerSDK } from "@/context/server-sdk"
import { useServerSync } from "@/context/server-sync"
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
  // A stored legacy (`opencode`) choice migrates to the CodeTonomy Default agent.
  const harnessID = () => {
    const stored = current().harnessID
    return !stored || stored === Harness.OpenCode ? Harness.CodeTonomy : stored
  }
  // The Default agent (CodeTonomy) lists first, then the remaining harnesses.
  // The legacy built-in loop is never offered (also filtered out defensively
  // in case an older server still lists it).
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
                  onSelect={(option) => option && settings.commandCentre.set({ modelID: option.value || undefined })}
                />
              </SettingsRowV2>
            </Show>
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

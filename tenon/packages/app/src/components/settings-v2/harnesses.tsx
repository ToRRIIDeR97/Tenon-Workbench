import { ButtonV2 } from "@tenon/ui/v2/button-v2"
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from "@tenon/ui/v2/dialog-v2"
import { DividerV2 } from "@tenon/ui/v2/divider-v2"
import { Icon } from "@tenon/ui/v2/icon"
import { IconButtonV2 } from "@tenon/ui/v2/icon-button-v2"
import { MenuV2 } from "@tenon/ui/v2/menu-v2"
import { Tag } from "@tenon/ui/v2/badge-v2"
import { SelectV2 } from "@tenon/ui/v2/select-v2"
import { Switch } from "@tenon/ui/v2/switch-v2"
import { TextInputV2 } from "@tenon/ui/v2/text-input-v2"
import { TooltipV2 } from "@tenon/ui/v2/tooltip-v2"
import { useDialog } from "@tenon/ui/context/dialog"
import { Reveal } from "@tenon/ui/v2/reveal"
import { Presence } from "@tenon/ui/v2/presence"
import { ViewSwitch } from "@tenon/ui/v2/view-switch"
import { Harness } from "@tenon/schema/harness"
import { useQueryClient } from "@tanstack/solid-query"
import { createStore } from "solid-js/store"
import { type Accessor, type Component, For, Show, createMemo, createResource, createSignal } from "solid-js"
import { useLanguage } from "@/context/language"
import { useLayout } from "@/context/layout"
import { usePlatform } from "@/context/platform"
import { useServerSDK } from "@/context/server-sdk"
import { useServerSync } from "@/context/server-sync"
import { DEFAULT_COLD_MINUTES, modelProvider, useSettings, withVisibleModels } from "@/context/settings"
import { useModels } from "@/context/models"
import { type AutoCompactLimit, formatAutoCompactLimit, parseAutoCompactLimit } from "@/context/auto-compact"
import { harnessSettingsChanged } from "@/components/prompt-input/harness-controller"
import { createActionLocks, harnessUpgrades } from "@/components/harness-upgrades"
import { HarnessUsageWindows, cachedUsage, fullestWindow, rememberUsage } from "@/components/harness-usage"
import {
  addHarness,
  discoverHarness,
  getTitleAgent,
  harnessAssistantDirectory,
  listHarnessSettings,
  listHarnessUpdates,
  listHarnessUsage,
  listHarnessesForServer,
  refreshHarnesses,
  removeHarness,
  setHarnessEnabled,
  setTitleAgent,
  verifyHarness,
} from "@/utils/server"
import { type CheckStatus, checklistPassed, harnessChecklist } from "./harness-checklist"
import { showToast } from "@/utils/toast"
import { SettingsListV2 } from "./parts/list"
import { SettingsRowV2 } from "./parts/row"
import { DialogHarnessAssistant } from "./harness-assistant"
import { DialogHarnessSetup } from "./harness-setup"
import "./settings-v2.css"

const splitArgs = (value: string) => value.split(/\s+/).filter(Boolean)

export const SettingsHarnessesV2: Component<{
  directory: Accessor<string | undefined>
  onBack: () => void
}> = (props) => {
  const dialog = useDialog()
  const language = useLanguage()
  const platform = usePlatform()
  const serverSdk = useServerSDK()
  const serverSync = useServerSync()
  const queryClient = useQueryClient()
  const layout = useLayout()
  const directory = createMemo(
    () => props.directory() || layout.home.workspace() || serverSync().data.path.home || undefined,
  )
  const server = () => ({ server: serverSdk().server.http, fetch: platform.fetch })
  const [entries, { refetch }] = createResource(directory, (dir) => listHarnessSettings(server(), dir))
  const [instances, { mutate: setInstances }] = createResource(directory, (dir) =>
    listHarnessesForServer(server(), dir).catch(() => []),
  )
  const [updates, { mutate: setUpdates }] = createResource(directory, (dir) =>
    listHarnessUpdates(server(), dir).catch(() => []),
  )
  const [usage] = createResource(
    directory,
    (dir) =>
      listHarnessUsage(server(), dir).then(
        (reports) => rememberUsage(reports, Date.now()),
        () => cachedUsage() ?? { reports: [], now: Date.now() },
      ),
    { initialValue: cachedUsage() },
  )
  const [titleAgent, { mutate: setTitleAgentValue }] = createResource(directory, (dir) =>
    getTitleAgent(server(), dir).catch(() => undefined),
  )
  const [state, setState] = createStore({
    view: undefined as string | undefined,
    confirming: undefined as string | undefined,
  })
  const settings = useSettings()
  const locks = createActionLocks()
  const upgrades = () => harnessUpgrades(server(), directory()!)
  const busy = (id: string) => locks.busy(id) || (!!directory() && upgrades().running(id))

  const builtIn = createMemo(() => (entries.latest ?? []).filter((entry) => entry.source !== "registry"))
  const registered = createMemo(() => (entries.latest ?? []).filter((entry) => entry.source === "registry"))

  const changed = () => {
    void refetch()
    harnessSettingsChanged()
    void queryClient.invalidateQueries({ queryKey: ["home", "harnesses"] })
  }

  const failed = (error: unknown) =>
    showToast({
      title: language.t("common.requestFailed"),
      description: error instanceof Error ? error.message : String(error),
    })

  const run = (id: string, action: () => Promise<unknown>) => {
    if (!directory()) return
    locks.run(id, () =>
      action()
        .then(changed, failed)
        .finally(() => state.confirming === id && setState("confirming", undefined)),
    )
  }

  const openAdd = () => {
    const dir = directory()
    if (!dir) return
    void dialog.push(() => (
      <DialogAddHarness directory={dir} server={server()} onClose={props.onBack} onSaved={saved} />
    ))
  }

  const saved = (entry: Harness.SettingsEntry) => {
    changed()
    setState("view", entry.id)
    refreshModels(entry.id)
    showToast({
      variant: "success",
      icon: "circle-check",
      title: language.t("harness.settings.added", { name: entry.name }),
    })
  }

  const openAssistant = () => {
    const dir = directory()
    if (!dir) return
    void harnessAssistantDirectory(server(), dir).then(
      (assistantDir) =>
        dialog.push(() => <DialogHarnessAssistant directory={assistantDir} onClose={props.onBack} onSaved={saved} />),
      failed,
    )
  }

  const openSetup = () => {
    const dir = directory()
    if (!dir) return
    void dialog.push(() => (
      <DialogHarnessSetup
        directory={dir}
        onClose={() => {
          changed()
          props.onBack()
        }}
      />
    ))
  }

  const refreshModels = (id: string) =>
    run(id, () => refreshHarnesses(server(), directory()!, id).then((next) => setInstances(next)))

  const upgrade = (entry: Harness.SettingsEntry) =>
    run(entry.id, async () => {
      const result = await upgrades().start(entry.id)
      setUpdates((current) => current?.map((item) => (item.id === result.id ? result : item)))
      setInstances(await refreshHarnesses(server(), directory()!, entry.id))
      showToast({
        variant: "success",
        icon: "circle-check",
        title: language.t("harness.settings.updated", { name: result.name, version: result.version ?? "" }),
      })
    })

  const entryList = createMemo(() => [...builtIn(), ...registered()])
  const titleOptions = createMemo(() => [
    { value: "", label: language.t("harness.settings.titleAgent.thread") },
    ...entryList()
      .filter((entry) => entry.enabled)
      .map((entry) => ({ value: entry.id as string, label: entry.name })),
  ])
  const chooseTitleAgent = (value: string) =>
    run("title-agent", () =>
      setTitleAgent(server(), directory()!, value || undefined).then((id) => setTitleAgentValue(id)),
    )
  const instance = (id: string) => instances.latest?.find((item) => item.id === id)
  const update = (id: string) =>
    (directory() ? upgrades().status(id) : undefined) ?? updates.latest?.find((item) => item.id === id)
  const usageReport = (id: string) => usage.latest?.reports.find((item) => item.instanceID === id)
  const percent = (value: number) =>
    new Intl.NumberFormat(language.intl(), { style: "percent", maximumFractionDigits: 0 }).format(value / 100)

  const view = createMemo(() => {
    if (state.view === "defaults") return "defaults" as const
    return state.view ? entryList().find((entry) => entry.id === state.view) : undefined
  })
  const open = (id: string) => setState({ view: id, confirming: undefined })
  const back = () => setState({ view: undefined, confirming: undefined })
  const defaultsSummary = () => {
    const current = settings.harnesses.defaults()
    if ((current?.mode ?? "last") === "last") return language.t("harness.settings.defaults.last")
    // A stored legacy (`opencode`) default migrates to the CodeTonomy Default agent.
    const stored = current?.harnessID
    const id = !stored || stored === Harness.OpenCode ? Harness.CodeTonomy : stored
    return entryList().find((entry) => entry.id === id)?.name ?? Harness.DefaultAgentName
  }
  const [addOpen, setAddOpen] = createSignal(false)

  return (
    <>
      <div class="settings-v2-tab-header">
        <ViewSwitch key={state.view ?? "list"}>
          <Show
            when={view()}
            fallback={
              <div class="settings-v2-harness-title-row">
                <h2 class="settings-v2-tab-title">{language.t("harness.settings.title")}</h2>
                <MenuV2 gutter={6} modal={false} placement="bottom-end" open={addOpen()} onOpenChange={setAddOpen}>
                  <MenuV2.Trigger
                    as={ButtonV2}
                    size="normal"
                    variant="ghost"
                    icon="plus"
                    data-action="harness-add"
                    disabled={!directory()}
                  >
                    {language.t("harness.settings.add")}
                  </MenuV2.Trigger>
                  <MenuV2.Portal>
                    <MenuV2.Content>
                      <MenuV2.Item onSelect={openSetup}>{language.t("harness.settings.setup")}</MenuV2.Item>
                      <MenuV2.Item onSelect={openAssistant}>{language.t("harness.settings.assistant")}</MenuV2.Item>
                      <MenuV2.Item onSelect={openAdd}>{language.t("harness.settings.addManually")}</MenuV2.Item>
                    </MenuV2.Content>
                  </MenuV2.Portal>
                </MenuV2>
              </div>
            }
          >
            {(current) => (
              <div class="settings-v2-harness-back">
                <TooltipV2 placement="bottom" value={language.t("common.goBack")}>
                  <IconButtonV2
                    variant="ghost-muted"
                    size="small"
                    icon={<Icon name="chevron-left" />}
                    aria-label={language.t("common.goBack")}
                    data-action="harness-back"
                    onClick={back}
                  />
                </TooltipV2>
                <h2 class="settings-v2-tab-title">
                  {current() === "defaults"
                    ? language.t("harness.settings.defaults.title")
                    : (current() as Harness.SettingsEntry).name}
                </h2>
              </div>
            )}
          </Show>
        </ViewSwitch>
      </div>

      <div class="settings-v2-tab-body" data-component="harness-settings" data-view={state.view ? "detail" : "list"}>
        <Show when={!directory()}>
          <div class="settings-v2-provider-empty" role="alert">
            {language.t("harness.settings.noLocation")}
          </div>
        </Show>
        <Show when={entries.error}>
          <div class="settings-v2-provider-empty" role="alert">
            {entries.error instanceof Error ? entries.error.message : language.t("harness.probeFailed")}
          </div>
        </Show>

        <ViewSwitch key={state.view ?? "list"} class="settings-v2-harness-view">
          <Show when={!view()}>
            <button
              type="button"
              class="settings-v2-harness-summary"
              data-action="harness-defaults"
              onClick={() => open("defaults")}
            >
              <Icon name="settings-gear" size="small" />
              <span class="settings-v2-harness-row-copy">
                <span class="settings-v2-harness-row-name">{language.t("harness.settings.defaults.title")}</span>
                <span class="settings-v2-harness-row-meta">{defaultsSummary()}</span>
              </span>
              <Icon name="chevron-right" size="small" />
            </button>

            <div class="settings-v2-section">
              <h4 class="settings-v2-section-title">{language.t("harness.settings.installed")}</h4>
              <Show
                when={entryList().length > 0}
                fallback={<div class="settings-v2-provider-empty">{language.t("harness.settings.empty")}</div>}
              >
                <div class="settings-v2-harness-list" role="list">
                  <For each={entryList()}>
                    {(entry) => {
                      const window = () => (entry.enabled ? fullestWindow(usageReport(entry.id)) : undefined)
                      return (
                        <div role="listitem">
                          <button
                            type="button"
                            class="settings-v2-harness-row"
                            data-harness={entry.id}
                            onClick={() => open(entry.id)}
                          >
                            <span
                              class="settings-v2-harness-dot"
                              data-state={harnessState(entry, instance(entry.id))}
                            />
                            <span class="settings-v2-harness-row-copy">
                              <span class="settings-v2-harness-row-name">{entry.name}</span>
                              <span class="settings-v2-harness-row-meta">
                                {harnessMeta(language, entry, instance(entry.id), update(entry.id))}
                              </span>
                            </span>
                            <span class="settings-v2-harness-row-usage">
                              <Show when={window()}>
                                {(current) => (
                                  <>
                                    <span
                                      class="settings-v2-harness-meter"
                                      role="meter"
                                      aria-label={language.t("harness.settings.usage.meter", {
                                        window: current().label,
                                        percent: percent(current().usedPercent),
                                      })}
                                      aria-valuemin={0}
                                      aria-valuemax={100}
                                      aria-valuenow={current().usedPercent}
                                    >
                                      <span style={{ width: `max(2px, ${current().usedPercent}%)` }} />
                                    </span>
                                    <span class="tabular-nums">{percent(current().usedPercent)}</span>
                                  </>
                                )}
                              </Show>
                            </span>
                            <span class="settings-v2-harness-row-badge">
                              <Show when={update(entry.id)?.updateAvailable}>
                                <Tag>{language.t("harness.settings.update")}</Tag>
                              </Show>
                            </span>
                            <Icon name="chevron-right" size="small" />
                          </button>
                        </div>
                      )
                    }}
                  </For>
                </div>
              </Show>
            </div>
          </Show>

          <Show when={view() === "defaults"}>
            <HarnessDefaults entries={entryList().filter((entry) => entry.enabled)} instance={instance} />
            <SettingsListV2>
              <SettingsRowV2
                title={language.t("harness.settings.titleAgent")}
                description={language.t("harness.settings.titleAgent.description")}
              >
                <SelectV2
                  appearance="inline"
                  data-action="settings-title-agent"
                  options={titleOptions()}
                  current={
                    titleOptions().find((option) => option.value === (titleAgent.latest ?? "")) ?? titleOptions()[0]
                  }
                  placement="bottom-end"
                  gutter={6}
                  disabled={!directory() || locks.busy("title-agent")}
                  value={(option) => option.value}
                  label={(option) => option.label}
                  onSelect={(option) => option && chooseTitleAgent(option.value)}
                />
              </SettingsRowV2>
            </SettingsListV2>
          </Show>

          <Show when={typeof view() === "object" && (view() as Harness.SettingsEntry)} keyed>
            {(entry) => (
              <HarnessDetails
                entry={entry}
                instance={instance(entry.id)}
                update={update(entry.id)}
                usage={usageReport(entry.id)}
                usageNow={usage.latest?.now ?? Date.now()}
                busy={busy(entry.id)}
                confirming={state.confirming === entry.id}
                onToggle={(checked) =>
                  run(entry.id, () => setHarnessEnabled(server(), directory()!, entry.id, checked))
                }
                onRemove={() =>
                  state.confirming === entry.id
                    ? run(entry.id, () => removeHarness(server(), directory()!, entry.id).then(back))
                    : setState("confirming", entry.id)
                }
                onRefresh={() => refreshModels(entry.id)}
                onUpgrade={() => upgrade(entry)}
              />
            )}
          </Show>
        </ViewSwitch>
      </div>
    </>
  )
}

const harnessState = (entry: Harness.SettingsEntry, instance?: Harness.Instance) => {
  if (!entry.enabled) return "off"
  if (instance?.status === "unavailable") return "error"
  return "on"
}

const installerName: Record<NonNullable<Harness.UpdateStatus["method"]>, string> = {
  npm: "npm",
  bun: "Bun",
  pnpm: "pnpm",
  brew: "Homebrew",
  winget: "WinGet",
  scoop: "Scoop",
  choco: "Chocolatey",
  pipx: "pipx",
  uv: "uv",
  self: "",
}

const harnessMeta = (
  language: ReturnType<typeof useLanguage>,
  entry: Harness.SettingsEntry,
  instance: Harness.Instance | undefined,
  update: Harness.UpdateStatus | undefined,
) => {
  const version = update?.version ?? instance?.version
  return [
    entry.source === "registry"
      ? undefined
      : entry.source === "built-in"
        ? language.t("harness.settings.source.builtIn")
        : language.t("harness.settings.source.config"),
    version ? language.t("harness.settings.version", { version }) : undefined,
    update?.method === "self"
      ? language.t("harness.settings.installedSelf")
      : update?.method
        ? language.t("harness.settings.installedWith", { method: installerName[update.method] })
        : undefined,
    entry.enabled ? undefined : language.t("harness.settings.disabled"),
  ]
    .filter(Boolean)
    .join(" · ")
}

const HarnessDetails: Component<{
  entry: Harness.SettingsEntry
  instance?: Harness.Instance
  update?: Harness.UpdateStatus
  usage?: Harness.UsageReport
  usageNow: number
  busy: boolean
  confirming: boolean
  onToggle: (enabled: boolean) => void
  onRemove: () => void
  onRefresh: () => void
  onUpgrade: () => void
}> = (props) => {
  const language = useLanguage()
  const editable = () => props.entry.source === "registry"
  const host = () => props.entry.driver === Harness.OpenCodeDriver
  const meta = () => harnessMeta(language, props.entry, props.instance, props.update)

  return (
    <section class="settings-v2-harness-detail-pane" data-component="harness-details" data-harness={props.entry.id}>
      <header class="settings-v2-harness-head">
        <div class="settings-v2-provider-copy">
          <Show when={meta()}>
            <span class="settings-v2-provider-description">{meta()}</span>
          </Show>
        </div>
        <div class="settings-v2-harness-controls">
          <Show when={props.entry.enabled && !host()}>
            <ButtonV2 size="normal" variant="ghost" icon="reset" disabled={props.busy} onClick={props.onRefresh}>
              {language.t("harness.settings.models.refresh")}
            </ButtonV2>
          </Show>
          <Show when={editable()}>
            <Switch checked={props.entry.enabled} disabled={props.busy} hideLabel onChange={props.onToggle}>
              {language.t("harness.settings.enabled")}
            </Switch>
          </Show>
        </div>
      </header>

      <Show when={editable()}>
        <span class="settings-v2-harness-command">{[props.entry.command, ...(props.entry.args ?? [])].join(" ")}</span>
      </Show>
      <Show when={props.entry.enabled && props.instance?.status === "unavailable"}>
        <span class="settings-v2-harness-detail" role="alert">
          {props.instance?.error ?? language.t("harness.unavailable")}
        </span>
      </Show>

      <Show when={props.update?.updateAvailable}>
        <div class="settings-v2-harness-banner" data-component="harness-update-banner">
          <span class="min-w-0 flex-1">
            <Show
              when={props.update?.latest}
              fallback={language.t("harness.settings.selfUpdate.description", { command: props.update?.command ?? "" })}
            >
              {language.t("harness.settings.updateAvailable", { latest: props.update?.latest ?? "" })}
              {" · "}
              {props.update?.manual
                ? language.t("harness.settings.updateNeedsAdmin")
                : props.update?.method
                  ? language.t("harness.settings.updateRestart")
                  : language.t("harness.settings.updateManual")}
            </Show>
          </span>
          <Show when={props.update?.method && !props.update?.manual}>
            <TooltipV2 placement="top" inactive={!props.update?.command} value={props.update?.command}>
              <ButtonV2 size="normal" variant="neutral" disabled={props.busy} onClick={props.onUpgrade}>
                {props.busy
                  ? language.t("harness.settings.updating")
                  : props.update?.latest
                    ? language.t("harness.settings.update")
                    : language.t("harness.settings.selfUpdate")}
              </ButtonV2>
            </TooltipV2>
          </Show>
        </div>
        <Show when={props.update?.manual && props.update?.command}>
          <div class="settings-v2-harness-command flex items-center gap-2">
            <code class="min-w-0 flex-1 truncate">{props.update?.command}</code>
            <ButtonV2
              size="small"
              variant="ghost"
              onClick={() =>
                void navigator.clipboard
                  .writeText(props.update?.command ?? "")
                  .then(() => showToast({ title: language.t("harness.settings.commandCopied") }))
              }
            >
              {language.t("harness.settings.copyCommand")}
            </ButtonV2>
          </div>
        </Show>
      </Show>

      <Show when={host()}>
        <span class="settings-v2-harness-detail">{language.t("harness.settings.hostModels")}</span>
      </Show>
      <Show when={props.entry.enabled && props.usage?.status !== "unsupported" && props.usage}>
        {(report) => (
          <div class="settings-v2-section" data-component="harness-usage">
            <h4 class="settings-v2-section-title">{language.t("secondBrain.contextStrip.usage.title")}</h4>
            <div class="flex flex-col gap-2 type-meta text-v2-text-text-muted">
              <HarnessUsageWindows report={report()} now={props.usageNow} />
            </div>
          </div>
        )}
      </Show>
      <Show when={props.entry.enabled}>
        <HarnessAutoCompact entry={props.entry} models={props.instance?.models ?? []} host={host()} />
      </Show>
      <Show when={props.entry.enabled && !host()}>
        <HarnessModels entry={props.entry} models={props.instance?.models ?? []} />
      </Show>
      <Show when={props.entry.enabled && !host() && props.entry.id !== Harness.Codex}>
        <HarnessCompaction entry={props.entry} models={props.instance?.models ?? []} />
      </Show>

      <Show when={editable()}>
        <div class="settings-v2-harness-footer">
          <ButtonV2
            size="normal"
            variant={props.confirming ? "danger" : "ghost"}
            class={props.confirming ? undefined : "settings-v2-danger-text"}
            disabled={props.busy}
            onClick={props.onRemove}
          >
            {props.confirming ? language.t("harness.settings.removeConfirm") : language.t("harness.settings.remove")}
          </ButtonV2>
        </div>
      </Show>
    </section>
  )
}

const OWN_MODEL = "own"

const HarnessAutoCompact: Component<{
  entry: Harness.SettingsEntry
  models: ReadonlyArray<Harness.Model>
  host: boolean
}> = (props) => {
  const language = useLanguage()
  const settings = useSettings()
  const catalog = useModels()
  const [state, setState] = createStore({ open: false })
  const setting = () => settings.harnesses.autoCompact(props.entry.id)
  const models = createMemo(() => {
    if (props.host)
      return catalog
        .list()
        .filter((model) => catalog.visible({ providerID: model.provider.id, modelID: model.id }))
        .map((model) => ({ id: `${model.provider.id}/${model.id}`, name: model.name }))
    return withVisibleModels(
      { id: props.entry.id, models: props.models },
      settings.harnesses.hiddenModels(props.entry.id),
      settings.harnesses.hiddenProviders(props.entry.id),
    ).models.map((model) => ({ id: model.id, name: model.name }))
  })
  const setCount = () => Object.keys(setting()?.models ?? {}).length
  return (
    <div class="settings-v2-section" data-component="harness-auto-compact">
      <h4 class="settings-v2-section-title">{language.t("harness.settings.autoCompact")}</h4>
      <SettingsListV2>
        <AutoCompactRow
          title={language.t("harness.settings.autoCompact.default")}
          description={language.t("harness.settings.autoCompact.default.description")}
          placeholder={language.t("harness.settings.autoCompact.harness")}
          action="harness-auto-compact-default"
          value={setting()?.default}
          onSave={(limit) => settings.harnesses.setAutoCompact(props.entry.id, undefined, limit)}
        />
        <Show when={models().length > 0}>
          <button
            type="button"
            class="settings-v2-fold-trigger"
            data-action="harness-auto-compact-models"
            aria-expanded={state.open}
            onClick={() => setState("open", !state.open)}
          >
            <span data-slot="settings-v2-row-copy">
              <span data-slot="settings-v2-row-title">{language.t("harness.settings.autoCompact.models")}</span>
              <span data-slot="settings-v2-row-description">
                {setCount() > 0
                  ? language.plural("harness.settings.autoCompact.models.count", setCount(), { count: setCount() })
                  : language.t("harness.settings.autoCompact.models.description")}
              </span>
            </span>
            <Icon name="chevron-down" class="settings-v2-fold-chevron" />
          </button>
          <Reveal open={state.open}>
            <For each={models()}>
              {(model, index) => (
                <div class="settings-v2-fold-row" style={{ "--fold-index": index() }}>
                  <AutoCompactRow
                    title={model.name}
                    placeholder={language.t("harness.settings.autoCompact.inherit")}
                    action="harness-auto-compact-model"
                    value={setting()?.models?.[model.id]}
                    onSave={(limit) => settings.harnesses.setAutoCompact(props.entry.id, model.id, limit)}
                  />
                </div>
              )}
            </For>
          </Reveal>
        </Show>
      </SettingsListV2>
    </div>
  )
}

const AUTO_COMPACT_PERCENTS = [25, 50, 75, 95]
const AUTO_COMPACT_CUSTOM = "custom"

const AutoCompactRow: Component<{
  title: string
  description?: string
  placeholder: string
  action: string
  value: AutoCompactLimit | undefined
  onSave: (limit: AutoCompactLimit | undefined) => void
}> = (props) => {
  const language = useLanguage()
  const current = () => formatAutoCompactLimit(props.value)
  const options = createMemo(() => [
    { value: "", label: props.placeholder },
    ...AUTO_COMPACT_PERCENTS.map((percent) => ({
      value: `${percent}%`,
      label: new Intl.NumberFormat(language.intl(), { style: "percent" }).format(percent / 100),
    })),
    { value: "off", label: language.t("harness.settings.autoCompact.off") },
    { value: AUTO_COMPACT_CUSTOM, label: language.t("harness.settings.autoCompact.custom") },
  ])
  const preset = (text: string) => options().some((option) => option.value === text && text !== AUTO_COMPACT_CUSTOM)
  const [state, setState] = createStore({ custom: !preset(current()), draft: current(), invalid: false })
  const select = (value: string) => {
    if (value === AUTO_COMPACT_CUSTOM) return setState({ custom: true, invalid: false, draft: current() })
    setState({ custom: false, invalid: false, draft: value })
    props.onSave(parseAutoCompactLimit(value) ?? undefined)
  }
  const commit = (text: string) => {
    const limit = parseAutoCompactLimit(text)
    if (limit === null) return setState("invalid", true)
    const formatted = formatAutoCompactLimit(limit)
    setState({ invalid: false, draft: formatted, custom: !!limit && !preset(formatted) })
    props.onSave(limit)
  }
  return (
    <SettingsRowV2
      title={props.title}
      description={
        state.invalid ? (
          <span role="alert" class="text-v2-text-text-critical">
            {language.t("harness.settings.autoCompact.invalid")}
          </span>
        ) : (
          props.description
        )
      }
    >
      <div class="flex items-center gap-2">
        <Presence when={state.custom}>
          <input
            type="text"
            data-action={`${props.action}-custom`}
            class={limitClass}
            aria-label={props.title}
            aria-invalid={state.invalid || undefined}
            placeholder={language.t("harness.settings.autoCompact.customPlaceholder")}
            value={state.draft}
            onInput={(event) => setState("draft", event.currentTarget.value)}
            onChange={(event) => commit(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") event.currentTarget.blur()
            }}
          />
        </Presence>
        <SelectV2
          appearance="inline"
          data-action={props.action}
          options={options()}
          current={
            options().find((option) => option.value === (state.custom ? AUTO_COMPACT_CUSTOM : current())) ??
            options()[0]
          }
          placement="bottom-end"
          gutter={6}
          value={(option) => option.value}
          label={(option) => option.label}
          onSelect={(option) => option && select(option.value)}
        />
      </div>
    </SettingsRowV2>
  )
}

const limitClass =
  "h-8 w-28 rounded-full bg-v2-background-bg-layer-01 px-3 text-right text-[13px] font-[450] leading-5 text-v2-text-text-base shadow-[inset_0_0_0_1px_var(--v2-border-border-base)] outline-none transition-shadow duration-short ease-standard placeholder:text-v2-text-text-muted hover:shadow-[inset_0_0_0_1px_var(--v2-border-border-strong)] focus:shadow-[inset_0_0_0_2px_var(--v2-border-border-focus)]"

const numberClass =
  "h-8 w-20 rounded-full bg-v2-background-bg-layer-01 px-3 text-right text-[13px] font-[450] leading-5 text-v2-text-text-base shadow-[inset_0_0_0_1px_var(--v2-border-border-base)] outline-none transition-shadow duration-short ease-standard hover:shadow-[inset_0_0_0_1px_var(--v2-border-border-strong)] focus:shadow-[inset_0_0_0_2px_var(--v2-border-border-focus)]"

const HarnessCompaction: Component<{ entry: Harness.SettingsEntry; models: ReadonlyArray<Harness.Model> }> = (
  props,
) => {
  const language = useLanguage()
  const settings = useSettings()
  const current = () => settings.harnesses.compaction(props.entry.id)
  const minutes = () => current()?.coldMinutes ?? DEFAULT_COLD_MINUTES
  const options = createMemo(() => [
    { value: OWN_MODEL, label: language.t("harness.settings.compaction.ownModel") },
    ...props.models.map((model) => ({ value: model.id, label: model.name })),
  ])
  const [draft, setDraft] = createSignal(String(minutes()))
  return (
    <div class="settings-v2-section" data-component="harness-compaction">
      <h4 class="settings-v2-section-title">{language.t("harness.settings.compaction")}</h4>
      <SettingsListV2>
        <SettingsRowV2
          title={language.t("harness.settings.compaction.model")}
          description={language.t("harness.settings.compaction.model.description")}
        >
          <SelectV2
            appearance="inline"
            data-action="harness-compaction-model"
            options={options()}
            current={options().find((option) => option.value === (current()?.model ?? OWN_MODEL)) ?? options()[0]}
            placement="bottom-end"
            gutter={6}
            value={(option) => option.value}
            label={(option) => option.label}
            onSelect={(option) =>
              option &&
              settings.harnesses.setCompaction(
                props.entry.id,
                option.value !== OWN_MODEL ? { model: option.value, coldMinutes: minutes() } : undefined,
              )
            }
          />
        </SettingsRowV2>
        <Show when={current()?.model}>
          <SettingsRowV2
            title={language.t("harness.settings.compaction.cold")}
            description={language.t("harness.settings.compaction.cold.description")}
          >
            <input
              type="number"
              min="1"
              max="1440"
              step="1"
              data-action="harness-compaction-cold"
              class={numberClass}
              aria-label={language.t("harness.settings.compaction.cold")}
              value={draft()}
              onInput={(event) => setDraft(event.currentTarget.value)}
              onChange={(event) => {
                const value = Math.round(Number(event.currentTarget.value))
                const next = Number.isFinite(value) && value > 0 ? Math.min(value, 1440) : minutes()
                const setting = current()
                if (setting) settings.harnesses.setCompaction(props.entry.id, { ...setting, coldMinutes: next })
                setDraft(String(next))
              }}
              onBlur={() => setDraft(String(minutes()))}
            />
          </SettingsRowV2>
        </Show>
      </SettingsListV2>
    </div>
  )
}

const HarnessModels: Component<{ entry: Harness.SettingsEntry; models: ReadonlyArray<Harness.Model> }> = (props) => {
  const language = useLanguage()
  const settings = useSettings()
  const [state, setState] = createStore({ query: "", open: undefined as string | undefined })
  const hidden = createMemo(() => new Set(settings.harnesses.hiddenModels(props.entry.id)))
  const hiddenProviders = createMemo(() => new Set(settings.harnesses.hiddenProviders(props.entry.id)))
  const visible = (model: Harness.Model) =>
    !hidden().has(model.id) && !hiddenProviders().has(modelProvider(model.id) ?? "")
  const groups = createMemo(() =>
    Object.entries(Object.groupBy(props.models, (model) => modelProvider(model.id) ?? "")).map(([id, models]) => ({
      id,
      name: models?.[0]?.name.includes("/") ? models[0].name.split("/")[0] : id,
      models: models ?? [],
    })),
  )
  const grouped = () => groups().some((group) => group.id)
  const matches = createMemo(() => {
    const query = state.query.trim().toLowerCase()
    if (!query) return []
    return props.models.filter((model) => `${model.id} ${model.name}`.toLowerCase().includes(query))
  })

  const modelSwitch = (model: Harness.Model, inGroup = false) => (
    <Switch
      size="small"
      checked={!hidden().has(model.id)}
      disabled={hiddenProviders().has(modelProvider(model.id) ?? "")}
      onChange={(checked) => settings.harnesses.setModelHidden(props.entry.id, model.id, !checked)}
    >
      <TooltipV2 placement="top" inactive={!model.description} value={model.description}>
        <span>{inGroup ? model.name.slice(model.name.indexOf("/") + 1) : model.name}</span>
      </TooltipV2>
    </Switch>
  )

  return (
    <div class="settings-v2-section">
      <div class="flex items-center justify-between gap-3">
        <h4 class="settings-v2-section-title">
          {language.t("harness.settings.models", {
            shown: props.models.filter(visible).length,
            total: props.models.length,
          })}
        </h4>
        <Show when={props.models.length > 8}>
          <TextInputV2
            type="search"
            class="settings-v2-harness-search"
            value={state.query}
            placeholder={language.t("harness.settings.models.search")}
            aria-label={language.t("harness.settings.models.search")}
            onInput={(event) => setState("query", event.currentTarget.value)}
          />
        </Show>
      </div>
      <Show
        when={props.models.length > 0}
        fallback={<span class="settings-v2-harness-detail">{language.t("harness.settings.models.empty")}</span>}
      >
        <Show
          when={!state.query.trim()}
          fallback={
            <Show
              when={matches().length > 0}
              fallback={<span class="settings-v2-harness-detail">{language.t("harness.settings.models.noMatch")}</span>}
            >
              <div class="settings-v2-harness-models">
                <For each={matches()}>{(model) => modelSwitch(model)}</For>
              </div>
            </Show>
          }
        >
          <Show
            when={grouped()}
            fallback={
              <div class="settings-v2-harness-models">
                <For each={props.models}>{(model) => modelSwitch(model)}</For>
              </div>
            }
          >
            <SettingsListV2>
              <For each={groups()}>
                {(group) => (
                  <div class="settings-v2-harness-group" data-provider={group.id}>
                    <div class="settings-v2-harness-group-row">
                      <button
                        type="button"
                        class="settings-v2-harness-group-toggle"
                        aria-expanded={state.open === group.id}
                        onClick={() => setState("open", state.open === group.id ? undefined : group.id)}
                      >
                        <Icon name="chevron-down" class="settings-v2-harness-group-chevron" />
                        <span class="settings-v2-provider-name truncate">{group.name || group.id}</span>
                        <span class="settings-v2-provider-description">
                          {language.t("harness.settings.models.count", {
                            shown: group.models.filter(visible).length,
                            total: group.models.length,
                          })}
                        </span>
                      </button>
                      <Show when={group.id}>
                        <Switch
                          checked={!hiddenProviders().has(group.id)}
                          hideLabel
                          onChange={(checked) =>
                            settings.harnesses.setProviderHidden(props.entry.id, group.id, !checked)
                          }
                        >
                          {group.name}
                        </Switch>
                      </Show>
                    </div>
                    <Reveal open={state.open === group.id}>
                      <div class="settings-v2-harness-models settings-v2-harness-group-models">
                        <For each={group.models}>{(model) => modelSwitch(model, true)}</For>
                      </div>
                    </Reveal>
                  </div>
                )}
              </For>
            </SettingsListV2>
          </Show>
        </Show>
      </Show>
    </div>
  )
}

const DialogAddHarness: Component<{
  directory: string
  server: Parameters<typeof addHarness>[0]
  onSaved: (entry: Harness.SettingsEntry) => void
  onClose: () => void
}> = (props) => {
  const language = useLanguage()
  const [id, setID] = createSignal("")
  const [name, setName] = createSignal("")
  const [command, setCommand] = createSignal("")
  const [args, setArgs] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string>()
  const platform = usePlatform()
  const [check, setCheck] = createStore<{
    key?: string
    stage: "idle" | "discover" | "verify" | "done"
    failedAt?: "discover" | "verify"
    discovery?: Harness.Discovery
    verification?: Harness.Verification
  }>({ stage: "idle" })
  const key = () => JSON.stringify([command().trim(), splitArgs(args())])
  const rows = createMemo(() =>
    harnessChecklist({
      stage: check.key === key() ? check.stage : "idle",
      failedAt: check.key === key() ? check.failedAt : undefined,
      error: error(),
      discovery: check.key === key() ? check.discovery : undefined,
      verification: check.key === key() ? check.verification : undefined,
      platform: osName(platform.os),
      emptyReply: language.t("harness.check.prompt.empty"),
    }),
  )
  const discovery = () =>
    check.key === key() && check.stage === "done" && checklistPassed(rows()) ? check.discovery : undefined

  const test = () => {
    if (!command().trim() || busy()) return
    setBusy(true)
    setError(undefined)
    const input = { command: command().trim(), args: splitArgs(args()) }
    setCheck({ key: key(), stage: "discover", failedAt: undefined, discovery: undefined, verification: undefined })
    const failed = (at: "discover" | "verify") => (err: unknown) => {
      setError(err instanceof Error ? err.message : String(err))
      setCheck({ stage: "done", failedAt: at })
    }
    void discoverHarness(props.server, props.directory, input)
      .then((result) => {
        setCheck({ discovery: result, stage: "verify" })
        return verifyHarness(props.server, props.directory, input).then(
          (verification) => setCheck({ verification, stage: "done" }),
          failed("verify"),
        )
      }, failed("discover"))
      .finally(() => setBusy(false))
  }

  const save = () => {
    const result = discovery()
    if (!result || !id().trim() || busy()) return
    setBusy(true)
    setError(undefined)
    void addHarness(props.server, props.directory, {
      id: id().trim(),
      name: name().trim() || undefined,
      command: result.command,
      args: [...result.args],
    })
      .then((entry) => {
        props.onSaved(entry)
        props.onClose()
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setBusy(false))
  }

  const field = (
    label: string,
    fieldID: string,
    value: Accessor<string>,
    set: (value: string) => void,
    hint?: string,
  ) => (
    <div class="flex w-full min-w-0 flex-col gap-2">
      <label class="settings-v2-server-dialog-label" for={fieldID}>
        {label}
      </label>
      <TextInputV2
        type="text"
        appearance="large"
        class="!w-full self-stretch"
        id={fieldID}
        value={value()}
        placeholder={hint}
        disabled={busy()}
        onInput={(event) => set(event.currentTarget.value)}
      />
    </div>
  )

  return (
    <Dialog fit class="settings-v2-server-dialog">
      <DialogHeader hideClose={true}>
        <DialogTitle>{language.t("harness.settings.add.title")}</DialogTitle>
      </DialogHeader>
      <DividerV2 />
      <DialogBody class="flex w-full min-w-0 flex-1 flex-col px-6 pt-6 pb-0">
        <div class="flex w-full min-w-0 flex-col gap-4">
          {field(language.t("harness.settings.add.id"), "harness-id", id, setID, "opencode-cli")}
          {field(language.t("harness.settings.add.name"), "harness-name", name, setName, "OpenCode CLI")}
          {field(language.t("harness.settings.add.command"), "harness-command", command, setCommand, "opencode")}
          {field(language.t("harness.settings.add.args"), "harness-args", args, setArgs, "acp")}
          <Show when={check.key === key() && check.stage !== "idle"}>
            <ul
              data-component="harness-checklist"
              class="flex flex-col gap-0.5 overflow-hidden rounded-[16px]"
              aria-live="polite"
            >
              <For each={rows()}>
                {(row) => (
                  <li class="flex items-start gap-2.5 bg-v2-background-bg-layer-01 px-3 py-2 text-[13px] first:rounded-t-[16px] last:rounded-b-[16px] rounded-[4px]">
                    <span
                      class="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full text-[11px] [font-weight:600]"
                      classList={{
                        "bg-v2-background-bg-accent-container text-v2-text-text-on-accent-container":
                          row.status === "pass",
                        "bg-v2-state-bg-danger text-v2-state-fg-danger": row.status === "fail",
                        "bg-v2-state-bg-warning text-v2-state-fg-warning": row.status === "warn",
                        "bg-v2-background-bg-layer-02 text-v2-text-text-muted":
                          row.status === "waiting" || row.status === "running",
                      }}
                      aria-label={language.t(`harness.check.status.${row.status}`)}
                    >
                      {CHECK_MARK[row.status]}
                    </span>
                    <span class="flex min-w-0 flex-1 flex-col">
                      <span class="text-v2-text-text-base">{language.t(`harness.check.${row.id}`)}</span>
                      <Show when={row.detail}>
                        {(detail) => (
                          <span class="break-all font-mono text-[11.5px] leading-4 text-v2-text-text-muted">
                            {detail()}
                          </span>
                        )}
                      </Show>
                      <Show when={row.status === "warn"}>
                        <span class="text-[12px] leading-4 text-v2-text-text-muted">
                          {language.t(`harness.check.${row.id}.warn`)}
                        </span>
                      </Show>
                    </span>
                    <span class="shrink-0 text-[11px] text-v2-text-text-muted">
                      {language.t(row.required ? "harness.check.required" : "harness.check.optional")}
                    </span>
                  </li>
                )}
              </For>
            </ul>
          </Show>
          <Show when={error() && check.key !== key()}>
            <span role="alert" class="settings-v2-server-dialog-error">
              {error()}
            </span>
          </Show>
        </div>
      </DialogBody>
      <DialogFooter>
        <ButtonV2 variant="neutral" disabled={busy()} onClick={props.onClose}>
          {language.t("common.cancel")}
        </ButtonV2>
        <ButtonV2 variant="neutral" disabled={busy() || !command().trim()} onClick={test}>
          {busy() && !discovery()
            ? language.t("harness.settings.add.testing")
            : language.t("harness.settings.add.test")}
        </ButtonV2>
        <ButtonV2 variant="contrast" disabled={busy() || !discovery() || !id().trim()} onClick={save}>
          {language.t("common.save")}
        </ButtonV2>
      </DialogFooter>
    </Dialog>
  )
}

function osName(os: string | undefined) {
  const value =
    os ?? (/Windows/i.test(navigator.userAgent) ? "windows" : /Mac OS/i.test(navigator.userAgent) ? "macos" : "linux")
  return value === "macos" ? "macOS" : value === "windows" ? "Windows" : "Linux"
}

const CHECK_MARK: Record<CheckStatus, string> = { pass: "✓", fail: "✕", warn: "!", waiting: "·", running: "…" }

function HarnessDefaults(props: {
  entries: ReadonlyArray<{ id: string; name: string }>
  instance: (id: string) => Harness.Instance | undefined
}) {
  const language = useLanguage()
  const settings = useSettings()
  const defaults = () => settings.harnesses.defaults()
  // A stored legacy (`opencode`) default migrates to the CodeTonomy Default agent.
  const harnessID = () => {
    const stored = defaults()?.harnessID
    return !stored || stored === Harness.OpenCode ? Harness.CodeTonomy : stored
  }
  const last = () => (defaults()?.mode ?? "last") === "last"
  const save = (next: Partial<NonNullable<ReturnType<typeof defaults>>>) =>
    settings.harnesses.setDefaults({ ...defaults(), mode: "fixed", harnessID: harnessID(), ...next })
  // The Default agent (CodeTonomy) lists first, then the remaining harnesses.
  // The legacy built-in loop is never offered (also filtered out defensively
  // in case an older server still lists it).
  const harnessOptions = createMemo(() => [
    {
      value: Harness.CodeTonomy as string,
      label: props.entries.find((entry) => entry.id === Harness.CodeTonomy)?.name ?? Harness.DefaultAgentName,
    },
    ...props.entries
      .filter((entry) => entry.id !== Harness.OpenCode && entry.id !== Harness.CodeTonomy)
      .map((entry) => ({ value: entry.id, label: entry.name })),
  ])
  const models = createMemo(() => {
    const instance = props.instance(harnessID())
    return instance && instance.driver !== Harness.OpenCodeDriver
      ? withVisibleModels(
          instance,
          settings.harnesses.hiddenModels(instance.id),
          settings.harnesses.hiddenProviders(instance.id),
        ).models
      : []
  })
  const modelOptions = createMemo(() => [
    { value: "", label: language.t("harness.settings.defaults.modelDefault") },
    ...models().map((model) => ({ value: model.id, label: model.name })),
  ])
  const model = () => models().find((item) => item.id === defaults()?.model?.id)
  const effortOptions = createMemo(() => [
    { value: "", label: language.t("harness.settings.defaults.modelDefault") },
    ...(model()?.reasoningEfforts ?? []).map((effort) => ({ value: effort, label: effort })),
  ])
  return (
    <div class="settings-v2-section" data-component="harness-defaults">
      <SettingsListV2>
        <SettingsRowV2
          title={language.t("harness.settings.defaults.harness")}
          description={language.t("harness.settings.defaults.harness.description")}
        >
          <SelectV2
            appearance="inline"
            data-action="settings-default-harness"
            options={harnessOptions()}
            current={harnessOptions().find((option) => option.value === harnessID()) ?? harnessOptions()[0]}
            placement="bottom-end"
            gutter={6}
            value={(option) => option.value}
            label={(option) => option.label}
            onSelect={(option) => option && save({ mode: "fixed", harnessID: option.value, model: undefined })}
          />
        </SettingsRowV2>
        <Show when={models().length > 0}>
          <SettingsRowV2
            title={language.t("harness.settings.defaults.model")}
            description={language.t("harness.settings.defaults.model.description")}
          >
            <SelectV2
              appearance="inline"
              data-action="settings-default-model"
              options={modelOptions()}
              current={
                modelOptions().find((option) => option.value === (defaults()?.model?.id ?? "")) ?? modelOptions()[0]
              }
              placement="bottom-end"
              gutter={6}
              value={(option) => option.value}
              label={(option) => option.label}
              onSelect={(option) => {
                if (!option) return
                const next = models().find((item) => item.id === option.value)
                save({
                  mode: "fixed",
                  model: next ? { id: next.id, reasoningEffort: next.defaultReasoningEffort } : undefined,
                })
              }}
            />
          </SettingsRowV2>
        </Show>
        <Show when={(model()?.reasoningEfforts.length ?? 0) > 0}>
          <SettingsRowV2
            title={language.t("harness.settings.defaults.reasoning")}
            description={language.t("harness.settings.defaults.reasoning.description")}
          >
            <SelectV2
              appearance="inline"
              data-action="settings-default-reasoning"
              options={effortOptions()}
              current={
                effortOptions().find((option) => option.value === (defaults()?.model?.reasoningEffort ?? "")) ??
                effortOptions()[0]
              }
              placement="bottom-end"
              gutter={6}
              value={(option) => option.value}
              label={(option) => option.label}
              onSelect={(option) =>
                option &&
                model() &&
                save({ mode: "fixed", model: { id: model()!.id, reasoningEffort: option.value || undefined } })
              }
            />
          </SettingsRowV2>
        </Show>
        <SettingsRowV2
          title={language.t("harness.settings.defaults.last")}
          description={language.t("harness.settings.defaults.last.description")}
        >
          <Switch checked={last()} hideLabel onChange={(value: boolean) => save({ mode: value ? "last" : "fixed" })}>
            {language.t("harness.settings.defaults.last")}
          </Switch>
        </SettingsRowV2>
      </SettingsListV2>
    </div>
  )
}

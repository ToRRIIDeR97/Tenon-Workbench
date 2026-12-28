import { ButtonV2 } from "@tenon/ui/v2/button-v2"
import { SelectV2 } from "@tenon/ui/v2/select-v2"
import { TextInputV2 } from "@tenon/ui/v2/text-input-v2"
import { For, Show, createMemo, createResource, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import { DICTATION_LANGUAGES, dictationLanguage } from "@/components/prompt-input/dictation-language"
import { useLanguage } from "@/context/language"
import { usePlatform, type DictationHfLookup, type DictationModelID } from "@/context/platform"
import { useSettings } from "@/context/settings"
import { DictationMicrophone } from "./dictation-microphone"
import { SettingsListV2 } from "./parts/list"
import { SettingsRowV2 } from "./parts/row"
import "./settings-v2.css"

const HANDY_URL = "https://github.com/cjpais/Handy"

export function SettingsDictationV2() {
  const language = useLanguage()
  const platform = usePlatform()
  const settings = useSettings()
  const languageOptions = createMemo(() => {
    const names = new Intl.DisplayNames([language.intl()], { type: "language" })
    const app = dictationLanguage("app", language.intl())
    const resolved = dictationLanguage(undefined, language.intl())
    return [
      {
        value: "",
        label: language.t("dictation.settings.language.default", {
          choice: resolved ? (names.of(resolved) ?? resolved) : language.t("dictation.settings.language.detectShort"),
        }),
      },
      {
        value: "app",
        label: language.t("dictation.settings.language.app", { language: (app && names.of(app)) || "" }),
      },
      { value: "auto", label: language.t("dictation.settings.language.auto") },
      ...DICTATION_LANGUAGES.map((code) => ({ value: code, label: names.of(code) ?? code })),
    ]
  })
  const [state, { refetch }] = createResource(() => platform.dictation?.models())
  const [view, setView] = createStore({
    progress: {} as Partial<Record<DictationModelID, number>>,
    failed: undefined as { id: DictationModelID; code?: string } | undefined,
  })
  const [custom, setCustom] = createStore({
    repository: "",
    name: "",
    file: "",
    busy: false,
    error: undefined as "failed" | "noFiles" | undefined,
    lookup: undefined as DictationHfLookup | undefined,
  })
  const offProgress = platform.dictation?.onDownloadProgress((progress) =>
    setView("progress", progress.id, Math.floor((progress.received / progress.total) * 100)),
  )
  onCleanup(() => offProgress?.())

  const download = async (id: DictationModelID) => {
    const dictation = platform.dictation
    if (!dictation) return
    setView({ failed: undefined })
    setView("progress", id, 0)
    const result = await dictation.download(id).catch(() => ({ error: "failed" }))
    if (result.error && result.error !== "cancelled") setView({ failed: { id, code: result.error } })
    setView("progress", id, undefined)
    void refetch()
  }
  const use = async (id: DictationModelID) => {
    await platform.dictation?.setActive(id)
    void refetch()
  }
  const remove = async (id: DictationModelID) => {
    await platform.dictation?.remove(id)
    void refetch()
  }
  const fetchFiles = async () => {
    const dictation = platform.dictation
    if (!dictation?.lookupHf || !custom.repository.trim()) return
    setCustom({ busy: true, error: undefined, lookup: undefined, file: "" })
    try {
      const lookup = await dictation.lookupHf(custom.repository.trim())
      setCustom({ lookup, file: lookup.files[0]?.file ?? "" })
      if (lookup.files.length === 0) setCustom({ error: "noFiles" })
    } catch {
      setCustom({ error: "failed" })
    } finally {
      setCustom({ busy: false })
    }
  }
  const addCustom = async () => {
    const dictation = platform.dictation
    const lookup = custom.lookup
    const file = lookup?.files.find((entry) => entry.file === custom.file)
    if (!dictation?.addCustom || !lookup || !file) return
    setCustom({ busy: true, error: undefined })
    try {
      await dictation.addCustom({
        name: custom.name.trim() || undefined,
        repository: lookup.repository,
        revision: lookup.revision,
        file: file.file,
        size: file.size,
        sha256: file.sha256,
      })
      setCustom({ repository: "", name: "", file: "", lookup: undefined })
      void refetch()
    } catch {
      setCustom({ error: "failed" })
    } finally {
      setCustom({ busy: false })
    }
  }
  const importLocal = async () => {
    const dictation = platform.dictation
    if (!dictation?.importLocal) return
    setCustom({ busy: true, error: undefined })
    try {
      const added = await dictation.importLocal()
      if (added) void refetch()
    } catch {
      setCustom({ error: "failed" })
    } finally {
      setCustom({ busy: false })
    }
  }
  const customRepository = (value: string) => {
    setCustom("repository", value)
    if (custom.lookup && value.trim() !== custom.lookup.repository) {
      setCustom({ lookup: undefined, file: "", error: undefined })
    }
  }
  const fileOptions = createMemo(() =>
    (custom.lookup?.files ?? []).map((entry) => ({
      value: entry.file,
      label: `${entry.file} · ${language.t("dictation.settings.size", { size: Math.round(entry.size / 1_000_000) })}`,
    })),
  )

  return (
    <>
      <div class="settings-v2-tab-header">
        <h2 class="settings-v2-tab-title">{language.t("dictation.settings.title")}</h2>
      </div>
      <div class="settings-v2-tab-body" data-component="dictation-settings">
        <Show
          when={platform.dictation}
          fallback={<div class="settings-v2-provider-empty">{language.t("dictation.settings.desktopOnly")}</div>}
        >
          <DictationMicrophone />
          <div class="settings-v2-section">
            <SettingsListV2>
              <SettingsRowV2
                title={language.t("dictation.settings.language")}
                description={language.t("dictation.settings.language.description")}
              >
                <SelectV2
                  appearance="inline"
                  data-action="dictation-language"
                  options={languageOptions()}
                  current={
                    languageOptions().find((option) => option.value === (settings.dictation.language() ?? "")) ??
                    languageOptions()[0]
                  }
                  placement="bottom-end"
                  gutter={6}
                  value={(option) => option.value}
                  label={(option) => option.label}
                  onSelect={(option) => option && settings.dictation.setLanguage(option.value)}
                />
              </SettingsRowV2>
            </SettingsListV2>
          </div>
          <div class="settings-v2-section">
            <h4 class="settings-v2-section-title">{language.t("dictation.settings.models")}</h4>
            <p class="type-meta text-v2-text-text-muted">{language.t("dictation.settings.description")}</p>
            <SettingsListV2>
              <For each={state.latest?.models ?? []}>
                {(model) => {
                  const downloading = () => view.progress[model.id] !== undefined
                  const active = () => state.latest?.active === model.id && model.downloaded
                  const failure = () => {
                    const code = view.failed?.id === model.id ? view.failed.code : undefined
                    if (!code) return
                    return ["checksum", "disk_space", "network", "server"].includes(code)
                      ? language.t(`dictation.settings.downloadFailed.${code}` as Parameters<typeof language.t>[0])
                      : language.t("dictation.settings.downloadFailed")
                  }
                  return (
                    <SettingsRowV2
                      title={model.name}
                      description={
                        <>
                          {model.custom
                            ? model.local
                              ? language.t("dictation.settings.custom.local")
                              : (model.repository ?? language.t("dictation.settings.custom.badge"))
                            : language.t(`dictation.settings.model.${model.id}` as Parameters<typeof language.t>[0])}
                          {" · "}
                          {language.t("dictation.settings.size", { size: Math.round(model.size / 1_000_000) })}
                          <Show when={model.custom}>
                            {" · "}
                            {language.t("dictation.settings.custom.badge")}
                          </Show>
                        </>
                      }
                    >
                      <div class="flex items-center gap-2" data-model={model.id}>
                        <Show when={failure()}>
                          <span class="type-meta text-v2-text-text-critical" role="alert">
                            {failure()}
                          </span>
                        </Show>
                        <Show when={downloading()}>
                          <ButtonV2
                            size="small"
                            variant="ghost"
                            data-action="dictation-download-cancel"
                            onClick={() => void platform.dictation?.cancelDownload(model.id)}
                          >
                            {language.t("common.cancel")}
                          </ButtonV2>
                        </Show>
                        <Show
                          when={model.downloaded}
                          fallback={
                            <ButtonV2
                              size="small"
                              variant="tonal"
                              data-action="dictation-download"
                              disabled={downloading()}
                              onClick={() => void download(model.id)}
                            >
                              {downloading()
                                ? language.t("dictation.settings.downloading", {
                                    percent: view.progress[model.id] ?? 0,
                                  })
                                : language.t("dictation.settings.download")}
                            </ButtonV2>
                          }
                        >
                          <ButtonV2
                            size="small"
                            variant="ghost"
                            data-action="dictation-remove"
                            disabled={active()}
                            onClick={() => void remove(model.id)}
                          >
                            {language.t("dictation.settings.remove")}
                          </ButtonV2>
                          <ButtonV2
                            size="small"
                            variant="tonal"
                            data-action="dictation-use"
                            aria-pressed={active()}
                            disabled={active()}
                            onClick={() => void use(model.id)}
                          >
                            {active() ? language.t("dictation.settings.active") : language.t("dictation.settings.use")}
                          </ButtonV2>
                        </Show>
                      </div>
                    </SettingsRowV2>
                  )
                }}
              </For>
            </SettingsListV2>
            <Show when={state.latest?.folder}>
              {(folder) => (
                <p class="type-meta text-v2-text-text-muted">
                  {language.t("dictation.settings.folder", { folder: folder() })}
                </p>
              )}
            </Show>
          </div>
          <div class="settings-v2-section">
            <h4 class="settings-v2-section-title">{language.t("dictation.settings.custom.title")}</h4>
            <p class="type-meta text-v2-text-text-muted">{language.t("dictation.settings.custom.description")}</p>
            <SettingsListV2>
              <SettingsRowV2
                title={language.t("dictation.settings.custom.repository")}
                description={language.t("dictation.settings.custom.repositoryPlaceholder")}
              >
                <div class="flex items-center gap-2">
                  <TextInputV2
                    value={custom.repository}
                    placeholder={language.t("dictation.settings.custom.repositoryPlaceholder")}
                    disabled={custom.busy}
                    data-action="dictation-custom-repository"
                    onInput={(event) => customRepository(event.currentTarget.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") void fetchFiles()
                    }}
                  />
                  <ButtonV2
                    size="small"
                    variant="tonal"
                    data-action="dictation-custom-fetch"
                    disabled={custom.busy || !custom.repository.trim()}
                    onClick={() => void fetchFiles()}
                  >
                    {language.t("dictation.settings.custom.fetch")}
                  </ButtonV2>
                </div>
              </SettingsRowV2>
              <Show when={custom.lookup}>
                {(lookup) => (
                  <>
                    <Show when={fileOptions().length > 0}>
                      <SettingsRowV2 title={language.t("dictation.settings.custom.file")}>
                        <SelectV2
                          appearance="inline"
                          data-action="dictation-custom-file"
                          options={fileOptions()}
                          current={fileOptions().find((option) => option.value === custom.file) ?? fileOptions()[0]}
                          placement="bottom-end"
                          gutter={6}
                          value={(option) => option.value}
                          label={(option) => option.label}
                          onSelect={(option) => option && setCustom("file", option.value)}
                        />
                      </SettingsRowV2>
                    </Show>
                    <SettingsRowV2 title={language.t("dictation.settings.custom.name")}>
                      <TextInputV2
                        value={custom.name}
                        placeholder={lookup().repository}
                        disabled={custom.busy}
                        data-action="dictation-custom-name"
                        onInput={(event) => setCustom("name", event.currentTarget.value)}
                      />
                    </SettingsRowV2>
                    <SettingsRowV2 title={lookup().repository}>
                      <ButtonV2
                        size="small"
                        variant="tonal"
                        data-action="dictation-custom-add"
                        disabled={custom.busy || !custom.file}
                        onClick={() => void addCustom()}
                      >
                        {language.t("dictation.settings.custom.add")}
                      </ButtonV2>
                    </SettingsRowV2>
                  </>
                )}
              </Show>
              <SettingsRowV2 title={language.t("dictation.settings.custom.importLocal")}>
                <ButtonV2
                  size="small"
                  variant="tonal"
                  data-action="dictation-custom-import-local"
                  disabled={custom.busy}
                  onClick={() => void importLocal()}
                >
                  {language.t("dictation.settings.custom.importLocal")}
                </ButtonV2>
              </SettingsRowV2>
            </SettingsListV2>
            <Show when={custom.error}>
              <p class="type-meta text-v2-text-text-critical" role="alert">
                {custom.error === "noFiles"
                  ? language.t("dictation.settings.custom.noFiles")
                  : language.t("dictation.settings.custom.failed")}
              </p>
            </Show>
          </div>
        </Show>
        <div class="settings-v2-section">
          <a
            class="type-meta text-v2-text-text-muted underline"
            href={HANDY_URL}
            data-action="dictation-credit"
            onClick={(event) => {
              event.preventDefault()
              platform.openExternal(HANDY_URL)
            }}
          >
            {language.t("dictation.settings.credit")}
          </a>
        </div>
      </div>
    </>
  )
}

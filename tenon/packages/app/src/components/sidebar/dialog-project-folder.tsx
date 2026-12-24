import { ButtonV2 } from "@tenon/ui/v2/button-v2"
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from "@tenon/ui/v2/dialog-v2"
import { Icon } from "@tenon/ui/v2/icon"
import { RadioGroupV2, RadioItemV2 } from "@tenon/ui/v2/radio-v2"
import { TextInputV2 } from "@tenon/ui/v2/text-input-v2"
import { PathTooltip } from "@tenon/ui/v2/tooltip-v2"
import { useDialog } from "@tenon/ui/context/dialog"
import { createResource, For, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { getFilename } from "@tenon/core/util/path"
import { useDirectoryPicker } from "@/components/directory-picker"
import { createDirectorySearch } from "@/components/directory-picker-domain"
import { directoryPickerKind } from "@/components/directory-picker-policy"
import { useGlobal } from "@/context/global"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"
import type { ServerConnection } from "@/context/server"
import { homeProjectDirectories } from "@/pages/layout/helpers"
import { deleteProjectErrorKey, linkFolderErrorKey } from "./project-folder-error"

export function DialogAddProject(props: { server: ServerConnection.Any; onAdd: (folder: string) => Promise<unknown> }) {
  const dialog = useDialog()
  const language = useLanguage()
  const platform = usePlatform()
  const global = useGlobal()
  const ctx = global.ensureServerCtx(props.server)
  const [state, setState] = createStore({ path: "", busy: false, error: "" })
  const home = () => ctx.sync.data.path.home || ""
  const search = createDirectorySearch({ sdk: ctx.sdk, home, base: () => home() || ctx.sync.data.path.directory })
  const [suggestions] = createResource(
    () => ({ value: state.path.trim() }),
    async (input) => (await search(input.value)).slice(0, 6),
    { initialValue: [] },
  )
  const nativeBrowse = () => directoryPickerKind(platform.platform, props.server) === "native"

  const browse = () => {
    if (platform.platform !== "desktop") return
    void platform
      .openDirectoryPickerDialog({ title: language.t("secondBrain.sidebar.addProject.title") })
      .then((result) => {
        const folder = Array.isArray(result) ? result[0] : result
        if (folder) setState({ path: folder, error: "" })
      })
  }

  const submit = () => {
    const folder = state.path.trim()
    if (!folder || state.busy) return
    setState({ busy: true, error: "" })
    void props
      .onAdd(folder)
      .then(() => dialog.close())
      .catch((cause: unknown) => setState("error", language.t(linkFolderErrorKey(cause))))
      .finally(() => setState("busy", false))
  }

  return (
    <Dialog fit>
      <DialogHeader>
        <DialogTitle>{language.t("secondBrain.sidebar.addProject.title")}</DialogTitle>
      </DialogHeader>
      <DialogBody class="flex w-[min(520px,calc(100vw-32px))] flex-col gap-3 px-4 pb-2">
        <p class="text-[13px] text-v2-text-text-muted">{language.t("secondBrain.sidebar.addProject.description")}</p>
        <form
          class="flex min-w-0 items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault()
            submit()
          }}
        >
          <div class="min-w-0 flex-1">
            <TextInputV2
              autofocus
              class="!w-full"
              value={state.path}
              spellcheck={false}
              autocomplete="off"
              aria-label={language.t("secondBrain.sidebar.addProject.path")}
              placeholder={language.t("secondBrain.sidebar.addProject.placeholder")}
              invalid={!!state.error}
              onInput={(event) => setState({ path: event.currentTarget.value, error: "" })}
            />
          </div>
          <Show when={nativeBrowse()}>
            <ButtonV2 type="button" variant="neutral" disabled={state.busy} onClick={browse}>
              {language.t("secondBrain.sidebar.addProject.browse")}
            </ButtonV2>
          </Show>
        </form>
        <Show when={suggestions.latest.length > 0}>
          <ul
            class="flex max-h-48 flex-col overflow-auto"
            aria-label={language.t("secondBrain.sidebar.addProject.suggestions")}
          >
            <For each={suggestions.latest}>
              {(folder) => (
                <li>
                  <PathTooltip placement="top" name={getFilename(folder)} path={folder}>
                    <button
                      type="button"
                      class="flex h-8 w-full min-w-0 items-center gap-2 rounded-[10px] px-2 text-left text-[13px] text-v2-text-text-muted transition-colors duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover hover:text-v2-text-text-base focus-visible:bg-v2-overlay-simple-overlay-hover focus-visible:outline-none motion-reduce:transition-none"
                      onClick={() => setState({ path: folder, error: "" })}
                    >
                      <Icon name="folder" size="small" class="shrink-0 text-v2-icon-icon-muted" />
                      <span class="shrink-0 text-v2-text-text-base">{getFilename(folder)}</span>
                      <span class="min-w-0 flex-1 truncate text-right font-mono text-[11px] text-v2-text-text-muted [direction:rtl]">
                        <bdi>{folder}</bdi>
                      </span>
                    </button>
                  </PathTooltip>
                </li>
              )}
            </For>
          </ul>
        </Show>
        <Show when={state.error}>
          <p role="alert" class="text-[12px] text-v2-text-text-critical">
            {state.error}
          </p>
        </Show>
      </DialogBody>
      <DialogFooter>
        <ButtonV2 variant="neutral" disabled={state.busy} onClick={() => dialog.close()}>
          {language.t("common.cancel")}
        </ButtonV2>
        <ButtonV2 variant="contrast" disabled={state.busy || !state.path.trim()} onClick={submit}>
          {language.t("secondBrain.sidebar.addProject.submit")}
        </ButtonV2>
      </DialogFooter>
    </Dialog>
  )
}

type RemoveChoice = "archive" | "keepFiles" | "withFiles"

export function DialogRemoveProject(props: {
  name: string
  path?: string
  onRemove: () => Promise<unknown>
  onDelete: (files: boolean) => Promise<unknown>
}) {
  const dialog = useDialog()
  const language = useLanguage()
  const platform = usePlatform()
  const [state, setState] = createStore({ choice: "archive" as RemoveChoice, busy: false, error: "" })
  const trash = () =>
    language.t(
      platform.os === "windows"
        ? "secondBrain.sidebar.removeProject.trash.windows"
        : "secondBrain.sidebar.removeProject.trash.other",
    )
  const submit = () => {
    if (state.busy) return
    setState({ busy: true, error: "" })
    void (state.choice === "archive" ? props.onRemove() : props.onDelete(state.choice === "withFiles"))
      .then(() => dialog.close())
      .catch((cause: unknown) => setState("error", language.t(deleteProjectErrorKey(cause))))
      .finally(() => setState("busy", false))
  }

  return (
    <Dialog fit>
      <DialogHeader>
        <DialogTitle>{language.t("secondBrain.sidebar.removeProject.title", { name: props.name })}</DialogTitle>
      </DialogHeader>
      <DialogBody class="flex w-[min(440px,calc(100vw-32px))] flex-col gap-3 px-4 pb-2">
        <RadioGroupV2
          hideLabel
          label={language.t("secondBrain.sidebar.removeProject.choice")}
          value={state.choice}
          disabled={state.busy}
          onChange={(choice) => setState({ choice: choice as RemoveChoice, error: "" })}
        >
          <RadioItemV2
            value="archive"
            label={language.t("secondBrain.sidebar.removeProject.archive")}
            description={language.t("secondBrain.sidebar.removeProject.archive.description")}
          />
          <Show when={props.path}>
            <RadioItemV2
              value="keepFiles"
              label={language.t("secondBrain.sidebar.removeProject.keepFiles")}
              description={language.t("secondBrain.sidebar.removeProject.keepFiles.description", { trash: trash() })}
            />
          </Show>
          <RadioItemV2
            value="withFiles"
            label={language.t("secondBrain.sidebar.removeProject.withFiles")}
            description={language.t("secondBrain.sidebar.removeProject.withFiles.description", { trash: trash() })}
          />
        </RadioGroupV2>
        <Show when={state.choice === "withFiles" && props.path}>
          <p class="break-all font-mono text-[11px] text-v2-text-text-muted">{props.path}</p>
        </Show>
        <Show when={state.error}>
          <p role="alert" class="text-[12px] text-v2-text-text-critical">
            {state.error}
          </p>
        </Show>
      </DialogBody>
      <DialogFooter>
        <ButtonV2 variant="neutral" disabled={state.busy} onClick={() => dialog.close()}>
          {language.t("common.cancel")}
        </ButtonV2>
        <ButtonV2 variant={state.choice === "archive" ? "contrast" : "danger"} disabled={state.busy} onClick={submit}>
          {language.t(
            state.choice === "archive"
              ? "secondBrain.sidebar.removeProject.confirm"
              : state.choice === "withFiles"
                ? "secondBrain.sidebar.removeProject.deleteWithFiles"
                : "secondBrain.sidebar.removeProject.delete",
          )}
        </ButtonV2>
      </DialogFooter>
    </Dialog>
  )
}

export function DialogResolveMissingProject(props: {
  server: ServerConnection.Any
  name: string
  missingPath: string
  suggestions: () => ReadonlyArray<string>
  onRefresh: () => Promise<unknown>
  onRelocate: (folder: string) => Promise<unknown>
  onArchive: () => Promise<unknown>
}) {
  const dialog = useDialog()
  const language = useLanguage()
  const pickDirectory = useDirectoryPicker()
  const [state, setState] = createStore({ busy: false, error: "" })

  onMount(() => {
    void props.onRefresh().catch(() => undefined)
  })

  const run = (work: () => Promise<unknown>) => {
    if (state.busy) return
    setState({ busy: true, error: "" })
    void work()
      .then(() => dialog.close())
      .catch((cause: unknown) => setState("error", language.t(linkFolderErrorKey(cause))))
      .finally(() => setState("busy", false))
  }

  const locate = () => {
    if (state.busy) return
    pickDirectory({
      server: props.server,
      title: language.t("secondBrain.sidebar.locateFolder"),
      onSelect: (result) => {
        const [folder] = homeProjectDirectories(result)
        if (folder) run(() => props.onRelocate(folder))
      },
    })
  }

  return (
    <Dialog fit>
      <DialogHeader>
        <div class="flex items-center gap-2.5">
          <span class="flex size-7 shrink-0 items-center justify-center rounded-[8px] bg-v2-state-bg-warning text-v2-state-fg-warning">
            <Icon name="folder-missing" size="small" />
          </span>
          <div class="min-w-0">
            <DialogTitle>{language.t("secondBrain.sidebar.missingProject.title", { name: props.name })}</DialogTitle>
            <p class="truncate font-mono text-[11px] text-v2-text-text-muted">
              {language.t("secondBrain.sidebar.missingProject.path", { path: props.missingPath })}
            </p>
          </div>
        </div>
      </DialogHeader>
      <DialogBody class="flex w-[min(460px,calc(100vw-32px))] flex-col gap-3 px-4 pb-2">
        <Show when={props.suggestions().length > 0}>
          <div class="flex flex-col gap-2">
            <For each={props.suggestions()}>
              {(folder) => (
                <div class="flex items-center justify-between gap-2 rounded-[10px] bg-v2-background-bg-accent-container px-3 py-2">
                  <span class="min-w-0 truncate type-body-compact text-v2-text-text-base">
                    {language.t("secondBrain.sidebar.missingProject.movedTo", { path: folder })}
                  </span>
                  <ButtonV2
                    type="button"
                    variant="contrast"
                    size="small"
                    disabled={state.busy}
                    onClick={() => run(() => props.onRelocate(folder))}
                  >
                    {language.t("secondBrain.sidebar.missingProject.use")}
                  </ButtonV2>
                </div>
              )}
            </For>
          </div>
        </Show>
        <Show when={state.error}>
          <p role="alert" class="type-meta text-v2-text-text-critical">
            {state.error}
          </p>
        </Show>
      </DialogBody>
      <DialogFooter>
        <div class="flex w-full items-center justify-between gap-2">
          <ButtonV2 variant="danger" disabled={state.busy} onClick={() => run(props.onArchive)}>
            {language.t("secondBrain.sidebar.missingProject.archive")}
          </ButtonV2>
          <div class="flex items-center gap-2">
            <ButtonV2 variant="neutral" disabled={state.busy} onClick={locate}>
              {language.t("secondBrain.sidebar.missingProject.locate")}
            </ButtonV2>
            <ButtonV2 variant="neutral" disabled={state.busy} onClick={() => dialog.close()}>
              {language.t("common.cancel")}
            </ButtonV2>
          </div>
        </div>
      </DialogFooter>
    </Dialog>
  )
}
